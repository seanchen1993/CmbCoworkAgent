import assert from "node:assert/strict"
import { existsSync, readFileSync } from "node:fs"
import { resolve } from "node:path"
import { build } from "esbuild"
import { chromium } from "playwright"

declare global {
  interface Window {
    panelFixture: {
      records: Array<{ threadId: string; files: string[] }>
      previews: string[]
      pagedPreviewOffsets: number[]
      requests: { catalogs: number; lsp: number; fileScans: number; ensureWatching: number }
      activeAgentTimers: number
      lspListenerCount: number
      restartWatcherOnNextCheck?: boolean
      completeWrite: (name: string) => void
      addReportedFile: () => void
      reportedFileTreeReady: () => boolean
      finishClose: (success: boolean, id?: string) => void
      switchThread: (threadId?: string) => void
      setModalOpen: (open: boolean) => void
      openSideFile: (threadId: string, filePath: string, diffId?: number) => void
      requestBrowserPanel: (threadId: string) => void
      setBrowserOpen: (open: boolean) => void
      setBtwVisible: (visible: boolean) => void
      setCompactSideTools: (enabled: boolean) => void
      setSideWorkspacePath: (path: string | null) => void
      setMainComposerVisible: (visible: boolean) => void
      runFilePreviewFixture: () => void
      runDockedPreviewLayoutFixture: () => void
      launchedModel?: string
    }
  }
}

async function main(): Promise<void> {
  const { outputFiles } = await build({
    stdin: {
      resolveDir: resolve("."),
      loader: "tsx",
      contents: `
import { useDeferredValue, useState } from "react"
import { createRoot } from "react-dom/client"
import { RightPanel } from "./src/renderer/src/components/panels/RightPanel"
import { BtwPane } from "./src/renderer/src/components/panels/BtwPane"
import { useMainComposerActionsRef } from "./src/renderer/src/components/chat/use-floating-chat-layout"
import { ResourcePanelOverlay } from "./src/renderer/src/components/panels/ResourcePanelOverlay"
import { useRightPanelLayout } from "./src/renderer/src/components/panels/useRightPanelLayout"
import { useRightPanelModule } from "./src/renderer/src/components/panels/useRightPanelModule"
import { ResizeHandle } from "./src/renderer/src/components/ui/resizable"
import { closeResourcePanelOverlay, openResourcePanelOverlay } from "./src/renderer/src/lib/resource-panel-overlay-events"
import { emitOpenResourcePreview, openToolFilePreview, SIDE_TAB_PREVIEW_EVENT } from "./src/renderer/src/lib/resource-preview-events"
import { openBtw, useBtwChat } from "@/lib/btw-chat"
import { useAppStore } from "@/lib/store"
import { setFixtureStream, addReportedFile, reportedFileTreeReady, setFixtureWorkspace } from "@/lib/thread-context"

const records = []
const previews = []
const pagedPreviewOffsets = []
const pagedPreviewText = [1, 2].map(page =>
  Array.from({ length: 24 }, (_, index) => "Page " + page + " line " + (index + 1)).join("\\n") + "\\n"
)
const requests = { catalogs: 0, lsp: 0, fileScans: 0, ensureWatching: 0 }
const unsubscribe = () => () => {}
const browserListeners = new Set()
const lspListeners = new Set()
const agentTimers = new Set()
const setInterval = window.setInterval.bind(window)
const clearInterval = window.clearInterval.bind(window)
window.setInterval = (callback, delay, ...args) => {
  const timer = setInterval(callback, delay, ...args)
  if (delay === 1000) agentTimers.add(timer)
  return timer
}
window.clearInterval = timer => {
  agentTimers.delete(timer)
  clearInterval(timer)
}
window.electron = { process: { platform: "linux" } }
window.api = {
  browser: {
    onPanelRequest: listener => {
      browserListeners.add(listener)
      return () => browserListeners.delete(listener)
    },
    setBounds: async () => {},
    disposeAllForRendererUnload: () => {}
  },
  skills: { onChanged: unsubscribe },
  harnessBoard: { revealRunArtifact: async () => ({ success: true }) },
  turnFiles: {
    patch: async (threadId, turn, id) => ["@@ -1 +1 @@", "-old " + threadId, "+updated " + threadId + (turn === "side-turn" ? " " + id : "")].join("\\n")
  },
  hooks: {
    onChanged: unsubscribe,
    workspace: { onChanged: unsubscribe },
    catalog: { read: async () => { requests.catalogs++; return { relatedSummary: {} } }, cancel: async () => {} }
  },
  lsp: {
    getConfig: async () => { requests.lsp++; return { enabled: false } },
    onChanged: listener => {
      lspListeners.add(listener)
      return () => lspListeners.delete(listener)
    }
  },
  workspace: {
    readFilePreview: async ({ source, offset = 0 }) => {
      const secondPageOffset = pagedPreviewText[0].length
      const index = offset === 0 ? 0 : offset === secondPageOffset ? 1 : -1
      if (!["paged.md", "/external/paged.md"].includes(source.filePath) || index < 0) {
        return { success: false, error: "Unexpected fixture file or byte offset" }
      }
      pagedPreviewOffsets.push(offset)
      const content = pagedPreviewText[index]
      return {
        success: true, content, offset, contentBytes: content.length, lineCount: 24,
        size: secondPageOffset + pagedPreviewText[1].length, modified_at: "2026-01-01T00:00:00Z",
        truncated: true, hasMore: index === 0, hasPrevious: index === 1,
        nextOffset: index === 0 ? secondPageOffset : null
      }
    },
    cancelFilePreview: async () => {},
    loadFromDisk: async (threadId, workspacePath) => {
      requests.fileScans++
      return {
        success: true,
        files: [
          { path: "notes.txt", is_dir: false },
          ...Array.from({ length: 240 }, (_, i) => ({
            path: "/large/file-" + String(i).padStart(3, "0") + ".txt",
            is_dir: false
          }))
        ],
        workspacePath
      }
    },
    ensureWatching: async () => {
      requests.ensureWatching++
      const restarted = window.panelFixture.restartWatcherOnNextCheck
      window.panelFixture.restartWatcherOnNextCheck = false
      return { success: true, restarted }
    },
    recordLlmModifiedFiles: async (threadId, files) => records.push({ threadId, files }),
    authorizeToolFilePreview: async ({ threadId, toolCallId }) => {
      previews.push(toolCallId)
      if (toolCallId === "external-file") return {
        success: true, external: true, filePath: "/external/trusted.md",
        grant: threadId + "-grant-" + previews.length, expiresAt: Date.now() + 60_000
      }
      if (toolCallId === "external-paged-file") return {
        success: true, external: true, filePath: "/external/paged.md",
        grant: threadId + "-grant-" + previews.length, expiresAt: Date.now() + 60_000
      }
      return { success: false }
    }
  }
}
window.panelFixture = {
  records, previews, pagedPreviewOffsets, requests, completeWrite, addReportedFile, reportedFileTreeReady,
  setSideWorkspacePath: window.fixtureSideWorkspace,
  get activeAgentTimers() { return agentTimers.size },
  get lspListenerCount() { return lspListeners.size },
  openSideFile: (threadId, filePath, diffId) => emitOpenResourcePreview({
    threadId, filePath, ...(diffId ? { turnFile: { turn: "side-turn", id: diffId, currentPath: "/side-workspace/" + filePath } } : {})
  }, SIDE_TAB_PREVIEW_EVENT),
  requestBrowserPanel: threadId => {
    for (const listener of browserListeners) listener({ threadId })
  }
}
function completeWrite(name) {
  setFixtureStream(false, [
    { id: "assistant-" + name, role: "assistant", tool_calls: [
      { id: "call-" + name, name: "write_file", args: { path: name, content: "updated" } }
    ] },
    { id: "tool-" + name, role: "tool", tool_call_id: "call-" + name }
  ])
}
function App() {
  const [sideOpen, setSideOpen] = useState(false)
  const [compactSideTools, setCompactSideTools] = useState(true)
  const [full, setFull] = useState(false)
  const [mainTabVisible, setMainTabVisible] = useState(false)
  const [modal, setModal] = useState(false)
  const [browserOpen, setBrowserOpen] = useState(false)
  const [btwVisible, setBtwVisible] = useState(true)
  const [mainComposerVisible, setMainComposerVisible] = useState(true)
  const mainComposerActionsRef = useMainComposerActionsRef("main", true)
  const focusTab = useBtwChat(state => state.selected.main)
  const visibleBtw = Boolean(btwVisible && focusTab && !browserOpen)
  window.panelFixture.switchThread = (threadId = "other") => { useAppStore.getState().currentThreadId = threadId }
  window.panelFixture.setModalOpen = setModal
  window.panelFixture.setBrowserOpen = setBrowserOpen
  window.panelFixture.setBtwVisible = setBtwVisible
  window.panelFixture.setCompactSideTools = setCompactSideTools
  window.panelFixture.setMainComposerVisible = setMainComposerVisible
  return <>
    <button onClick={() => setSideOpen(!sideOpen)}>{sideOpen ? "Close side" : "Open side"}</button>
    <button onClick={() => setFixtureStream(true, [])}>Start write</button>
    <button onClick={() => openResourcePanelOverlay("browser")}>Open parent browser</button>
    <button onClick={() => openResourcePanelOverlay("preview")}>Open parent preview</button>
    <button onClick={() => emitOpenResourcePreview({
      threadId: "main", filePath: "parent-review.txt",
      turnFile: { turn: "parent-turn", id: 1, currentPath: "/parent-workspace/parent-review.txt" }
    })}>Review parent file</button>
    <RightPanel threadId="main" moduleMode={browserOpen ? "browser" : sideOpen ? "btw" : "work"}
      listenForResourcePreview={!visibleBtw} />
    {sideOpen && <textarea aria-label="Side composer" />}
    <button onClick={() => { setFull(false); setMainTabVisible(false); void openBtw() }}>Open focus fixture</button>
    <button onClick={() => { void openBtw() }}>Append focus fixture</button>
    <button>Other control</button>
    <div data-testid="preview-shell" style={{ display: "flex", position: "relative" }}>
      {mainComposerVisible && <div data-chat-surface="default" data-chat-thread-id="main"
        style={{ flex: 1, minWidth: 0, display: focusTab && full && !mainTabVisible ? "none" : undefined }}>
        <textarea aria-label="Main composer" className="composer-textarea" />
        <div ref={mainComposerActionsRef} data-composer-actions style={{ height: 40 }} />
      </div>}
      {visibleBtw && <div data-side-chat-panel={!full ? "" : undefined} style={full ? undefined : { width: 420 }}>
        <BtwPane parentId="main" full={full} restoreThreadPreview={compactSideTools} mainTabVisible={full && mainTabVisible}
          showMainTab={setMainTabVisible} toggleFull={() => setFull(!full)} />
      </div>}
      <ResourcePanelOverlay renderedMainView="thread" renderedPanelThreadId="main" isAgentFocusActive={false}
        restoreThreadPreview={compactSideTools}
        btwTabsVisible={visibleBtw} btwPaneVisible={visibleBtw && !(full && mainTabVisible)}
        sideChatSplit={visibleBtw && !full} />
    </div>
    {modal && <div role="dialog" data-cmb-modal-dialog="true" data-state="open">Fixture modal</div>}
  </>
}
function FilePreviewFixture() {
  const [threadId, setThreadId] = useState("preview-A")
  const [rightModule, setRightModule] = useState("work")
  const [collapsed, setCollapsed] = useState(false)
  const [restoreThreadPreview, setRestoreThreadPreview] = useState(true)
  const [overlayMounted, setOverlayMounted] = useState(true)
  const renderedThreadId = useDeferredValue(threadId)
  const { panelModule } = useRightPanelModule({
    mainView: "thread", threadId, renderedMainView: "thread",
    renderedThreadId, rightModule, setRightModule, hasSelectedBtw: () => false, restoreThreadPreview
  })
  const { previewFullscreen, setPreviewFullscreen } = useRightPanelLayout({
    rightModule: panelModule,
    previewFullscreenScope: restoreThreadPreview || !collapsed
      ? JSON.stringify([renderedThreadId, collapsed]) : undefined
  })
  useAppStore.getState().currentThreadId = threadId
  useAppStore.getState().rightPanelCollapsed = collapsed
  const openDiff = () => emitOpenResourcePreview({
    threadId, filePath: "notes.md",
    turnFile: { turn: "turn-" + threadId, id: 1, currentPath: "/parent-workspace/notes.md" }
  })
  return <>
    <div>
      <button onClick={() => setThreadId("preview-A")}>Chat A</button>
      <button onClick={() => setThreadId("preview-B")}>Chat B</button>
      <button onClick={() => setFixtureWorkspace(threadId)}>Change workspace</button>
      <button onClick={() => setFixtureWorkspace(threadId, true)}>Await workspace</button>
      <button onClick={() => setOverlayMounted(!overlayMounted)}>Toggle overlay route</button>
      <button onClick={openDiff}>Open diff</button>
      <button onClick={() => closeResourcePanelOverlay("preview")}>Close preview for navigation</button>
      <button onClick={() => setRestoreThreadPreview(false)}>Use detailed tools</button>
      <button onClick={() => setRestoreThreadPreview(true)}>Use compact tools</button>
      <button onClick={() => setRightModule("preview")}>Show preview panel</button>
      <button onClick={() => emitOpenResourcePreview({ threadId, filePath: "plain.md" })}>Open file</button>
      <button onClick={() => emitOpenResourcePreview({ threadId, filePath: "another.md" })}>Open another file</button>
      <button onClick={() => emitOpenResourcePreview({ threadId, filePath: "paged.md" })}>Open paged file</button>
      <button onClick={() => openToolFilePreview(threadId, "external-file", "/external/trusted.md")}>Open trusted file</button>
      <button onClick={() => openToolFilePreview(threadId, "external-paged-file", "/external/paged.md")}>Open trusted paged file</button>
      <button onClick={() => emitOpenResourcePreview({ threadId, filePath: "/external/SKILL.md",
        externalPreviewGrant: "skill-initial"
      })}>Open skill file</button>
      <button onClick={() => setCollapsed(!collapsed)}>{collapsed ? "Expand right panel" : "Collapse right panel"}</button>
      <output data-testid="rendered-chat" data-preview-fullscreen={previewFullscreen}>{renderedThreadId}</output>
    </div>
    {!collapsed && <RightPanel threadId={renderedThreadId} moduleMode={panelModule} observeCompletedResources={false}
      restoreThreadPreview={restoreThreadPreview} onPreviewFullscreenChange={setPreviewFullscreen}
      onRequestPreviewMode={() => setRightModule("preview")} onRequestWorkMode={() => setRightModule("work")} />}
    {overlayMounted && <ResourcePanelOverlay renderedMainView="thread" renderedPanelThreadId={renderedThreadId}
      isAgentFocusActive={false} restoreThreadPreview={restoreThreadPreview}
      previewFullscreen={previewFullscreen} onPreviewFullscreenChange={setPreviewFullscreen} />}
  </>
}
function DockedPreviewLayoutFixture() {
  const [rightModule, setRightModule] = useState("work")
  const layout = useRightPanelLayout({ rightModule, sidebarWidth: 280, threadPreviewSidebarWidth: 286 })
  return <>
    <button onClick={() => setRightModule("preview")}>Open docked preview</button>
    <div ref={layout.rightPanelSplitRef} style={{ display: "flex", height: 300 }}>
      <div style={{ width: 280, flexShrink: 0 }} />
      <main ref={layout.rightPanelMainRef} data-testid="docked-chat" style={{ flex: 1, minWidth: 0 }} />
      <ResizeHandle onDragStart={layout.handleRightResizeStart} onDrag={layout.handleRightResize} onDragEnd={layout.handleRightResizeEnd} />
      <div ref={layout.rightPanelContainerRef} className={layout.panelClassName}
        style={{ flexShrink: 0, ...layout.panelStyle }} data-testid="docked-preview">
        {rightModule === "preview" && <button onClick={() => setRightModule("work")}>Close docked preview</button>}
      </div>
    </div>
  </>
}
const root = createRoot(document.getElementById("root"))
window.panelFixture.runFilePreviewFixture = () => root.render(<FilePreviewFixture />)
window.panelFixture.runDockedPreviewLayoutFixture = () => root.render(<DockedPreviewLayoutFixture />)
root.render(<App />)
`
    },
    loader: { ".svg": "dataurl" },
    alias: { "@": resolve("src/renderer/src") },
    plugins: [{
      name: "stub-right-panel-data",
      setup(builder) {
        builder.onResolve({ filter: /^\.\/code-highlight-worker\?worker$/ }, () => ({
          path: "code-highlight-worker", namespace: "right-panel-highlight-worker"
        }))
        builder.onLoad({ filter: /.*/, namespace: "right-panel-highlight-worker" }, () => ({
          contents: `export default class {
            postMessage({ type, requestId }) {
              if (type === "highlight") queueMicrotask(() => this.onmessage({ data: { requestId, ok: false } }));
            }
          }`
        }))
        builder.onResolve({
          filter: /^(?:\.\.\/chat\/ChatContainer|@\/(?:lib\/(?:btw-chat|btw-composer-focus|store|thread-context)|components\/(?:tabs\/FileViewer|panels\/(?:GitPanelView|SubagentPanel|SystemConstraintsPanel)|browser\/BrowserPanel|customize\/(?:LspPanel|ProjectPluginDevelopmentGuide))))$/
        }, ({ path }) => ({ path, namespace: "right-panel-data" }))
        builder.onLoad({ filter: /.*/, namespace: "right-panel-data" }, ({ path }) => ({
          contents: path.endsWith("/btw-chat") ? `
import { create } from "zustand"
export const useBtwChat = create(() => ({ selected: {}, tabs: [] }))
export async function openBtw(parentId, modelId) {
  if (parentId) window.panelFixture.launchedModel = modelId
  const number = useBtwChat.getState().tabs.length + 1
  const id = "side-" + number
  useBtwChat.setState(({ tabs }) => {
    return { selected: { main: id }, tabs: [...tabs, { id, parentId: "main", number }] }
  })
  return id
}
const pendingCloses = new Map()
export async function closeBtw(id) {
  if (pendingCloses.has(id)) return
  window.panelFixture.finishClose = (success, target) => {
    if (target) pendingCloses.get(target)?.(success)
    else pendingCloses.forEach(resolve => resolve(success))
  }
  useBtwChat.setState(({ tabs }) => ({ tabs: tabs.map(tab => tab.id === id ? { ...tab, closeState: "closing" } : tab) }))
  const success = await new Promise(resolve => { pendingCloses.set(id, resolve) })
  pendingCloses.delete(id)
  useBtwChat.setState(({ selected, tabs }) => {
    if (!success) return { tabs: tabs.map(tab => tab.id === id ? { ...tab, closeState: "failed" } : tab) }
    const remaining = tabs.filter(tab => tab.id !== id)
    const active = selected.main === id ? remaining.at(-1)?.id : selected.main
    return { selected: active ? { main: active } : {}, tabs: remaining }
  })
}
export const loadBtwThread = async () => null
export const retryBtwSkillGeneration = async () => {}
` : path.endsWith("/store") ? `
const state = { currentThreadId: "main", mainView: "thread", threads: [], sideThreads: new Map([["side-1", {}], ["side-2", {}]]), skillGenerationByThread: new Map(),
  setRightModule: mode => {
    window.panelFixture.setBrowserOpen(mode === "browser")
  } }
export const useAppStore = select => select(state)
useAppStore.getState = () => state
useAppStore.setState = patch => Object.assign(state, patch)
export const selectSkillGenerationAgent = () => ({ phase: null })
export const selectSkillRetryContext = () => null
export const selectThreadSummary = (_state, id) => id === "main" ? { title: "Main conversation" } : undefined
export const workflowInspectorTabId = () => undefined
` : path.endsWith("/thread-context") ? `
import { useSyncExternalStore } from "react"
import { discardStaleThreadFilePreview } from "./src/renderer/src/components/panels/thread-preview-memory"
import { mergeWorkspaceStreamFiles } from "./src/renderer/src/lib/workspace-file-load"
import { getWorkspaceFileTreeProjection } from "./src/renderer/src/lib/workspace-file-tree-projection"
const listeners = new Set()
let state = {
  currentModel: "custom:parent-model", workspacePath: "/parent-workspace", workspaceFiles: [],
  coordinatorWorkers: [{
    worker_id: "worker-1", worker_thread_id: "worker-thread", parent_thread_id: "main", role: "implementer",
    workload: "write", owned_files: ["notes.txt"], description: "Running fixture worker", status: "running",
    turns: 1, created_at: new Date().toISOString(), tool_call_count: 0, last_event: "running"
  }]
}
let stream = { isLoading: false, messages: [] }
let sideWorkspacePath = "/side-workspace"
const fixtureWorkspaces = new Map()
export function setFixtureWorkspace(threadId, pending = false) {
  const workspace = pending ? null : fixtureWorkspaces.get(threadId) === "/alternate-workspace" ? state.workspacePath : "/alternate-workspace"
  fixtureWorkspaces.set(threadId, workspace)
  discardStaleThreadFilePreview(threadId, workspace)
  state = { ...state }
  for (const listener of listeners) listener()
}
window.fixtureSideWorkspace = path => {
  sideWorkspacePath = path
  state = { ...state }
  for (const listener of listeners) listener()
}
const subscribe = listener => { listeners.add(listener); return () => listeners.delete(listener) }
export const useThreadStream = () => useSyncExternalStore(subscribe, () => stream)
export const useThreadStateSelector = (id, selector) => {
  const snapshot = useSyncExternalStore(subscribe, () => state)
  return selector(id?.startsWith("side-") ? { ...snapshot, workspacePath: sideWorkspacePath } :
    fixtureWorkspaces.has(id) ? { ...snapshot, workspacePath: fixtureWorkspaces.get(id) } : snapshot)
}
export const useThreadContext = () => ({ getThreadState: () => state, subscribeToThreadState: (_, notify) => subscribe(notify) })
export const useCurrentThread = id => useThreadStateSelector(id, snapshot => snapshot)
const actions = {
  setWorkspacePath: () => {},
  setWorkspaceFiles: workspaceFiles => {
    if (state.workspaceFiles === workspaceFiles) return
    state = { ...state, workspaceFiles }
    for (const listener of listeners) listener()
  }
}
const actionsByThread = new Map()
export const useThreadActions = threadId => {
  if (!threadId) return null
  if (!actionsByThread.has(threadId)) actionsByThread.set(threadId, { ...actions })
  return actionsByThread.get(threadId)
}
let reportedFiles
export function addReportedFile() {
  reportedFiles = mergeWorkspaceStreamFiles(state.workspaceFiles, [{path: "/reported.txt", is_dir: false}])
  actions.setWorkspaceFiles(reportedFiles)
}
export function reportedFileTreeReady() {
  return Boolean(reportedFiles && getWorkspaceFileTreeProjection(reportedFiles))
}
export function setFixtureStream(isLoading, messages) {
  stream = { isLoading, messages }
  for (const listener of listeners) listener()
}
` : `
import { createElement, useEffect, useState } from "react"
import { createPortal } from "react-dom"
import { FileViewer as RealFileViewer } from "./src/renderer/src/components/tabs/FileViewer"
export const ChatContainer = () => null
export const focusBtwPaneComposer = () => {}
export const prepareBtwComposerFocus = () => () => {}
export function FileViewer(props) {
  return createElement(["paged.md", "/external/paged.md"].includes(props.filePath) ? RealFileViewer : FileViewerFixture, props)
}
function FileViewerFixture({ threadId, filePath, previewMode, readingPosition, resolveExternalPreviewGrant }) {
  const [grant, setGrant] = useState("")
  useEffect(() => {
    if (!resolveExternalPreviewGrant) return
    let active = true
    void resolveExternalPreviewGrant().then(value => { if (active) setGrant(value) })
    return () => { active = false }
  }, [resolveExternalPreviewGrant])
  return createElement("div", {
    "data-testid": "file-viewer-fixture", "data-thread-id": threadId, "data-preview-mode": previewMode,
    "data-grant": grant, "data-restored-top": readingPosition?.scroll.top
  }, filePath, (filePath === "plain.md" || filePath === "another.md") && createElement("button", {
    onClick: () => { if (readingPosition) readingPosition.scroll.top = 200 }
  }, "Scroll file fixture"))
}
export const GitPanelView = () => null
export const SubagentCard = () => null
export const SystemConstraintsPanel = () => null
export const getSystemConstraintsLoadCounts = () => ({})
export const BrowserPanel = ({ threadId, workspacePath }) => createElement("div", {
  "data-testid": "browser-panel-ready", "data-thread-id": threadId, "data-workspace-path": workspacePath
})
export function LspPanel() {
  useEffect(() => window.api.lsp.onChanged(() => {}), [])
  return createElement("div", { "data-testid": "lsp-panel-fixture" })
}
export function ProjectPluginDevelopmentGuide() {
  const [open, setOpen] = useState(false)
  return createElement("div", null,
    createElement("button", { onClick: () => setOpen(true) }, "Guide"),
    open && createPortal(createElement("div", { role: "dialog" }, "Workspace guide"), document.body)
  )
}
`,
          resolveDir: resolve(".")
        }))
      }
    }],
    bundle: true,
    write: false,
    jsx: "automatic",
    define: { "process.env.NODE_ENV": '"production"', "import.meta.env": "{}" }
  })
  const browser = await chromium.launch({
    headless: true,
    ...(existsSync(chromium.executablePath()) ? {} : { channel: "chrome" })
  })
  try {
    const page = await browser.newPage()
    const errors: Error[] = []
    page.on("pageerror", error => errors.push(error))
    // Match the desktop renderer's secure context, including crypto.randomUUID for new tabs.
    const fixtureUrl = "http://127.0.0.1/panel-fixture"
    await page.route(fixtureUrl, route => route.fulfill({ contentType: "text/html", body: "" }))
    await page.goto(fixtureUrl)
    const styles = readFileSync(resolve("src/renderer/src/index.css"), "utf8")
    const previewLayout = styles.slice(styles.indexOf("/* A file opened"), styles.indexOf("@keyframes pulse"))
    await page.setContent(`<style>
      [data-testid="workspace-info-panel"] { height: 720px }
      header[aria-label="辅助对话标签页"], header[aria-label="辅助对话标签页"] > div, [data-sortable-btw-tab] { display: flex }
      :where([data-testid="preview-shell"] > [role="dialog"]) { position: absolute; inset: 0; }
      ${previewLayout}
    </style><div id="root"></div>`)
    await page.addScriptTag({ content: outputFiles[0].text })
    await page.getByRole("button", { name: "任务" }).click()
    await page.getByText("暂无任务").waitFor()
    await page.waitForFunction(() => window.panelFixture.requests.catalogs === 2 && window.panelFixture.requests.lsp === 1)
    const workPanel = page.getByTestId("workspace-info-panel")
    const workPanelNode = await workPanel.elementHandle()
    const assertSameWorkPanel = async () => {
      assert.equal(await workPanel.evaluate((node, original) => node === original, workPanelNode), true)
    }
    await page.getByRole("button", { name: "Guide" }).dispatchEvent("click")
    const guideDialog = page.getByRole("dialog").filter({ hasText: "Workspace guide" })
    await guideDialog.waitFor()
    await page.getByRole("button", { name: "Open side" }).click()
    await workPanel.waitFor({ state: "hidden" })
    await assertSameWorkPanel()
    await guideDialog.waitFor({ state: "detached" })
    const composer = page.getByRole("textbox", { name: "Side composer" })
    for (const [index, name] of ["first.md", "second.md"].entries()) {
      await page.getByRole("button", { name: "Start write" }).click()
      await composer.focus()
      await page.evaluate(file => window.panelFixture.completeWrite(file), name)
      await page.waitForFunction(count => window.panelFixture.records.length === count, index + 1)
      assert.equal(await composer.evaluate(element => document.activeElement === element), true)
    }
    await page.getByRole("button", { name: "Close side" }).click()
    await page.getByText("暂无任务").waitFor()
    await assertSameWorkPanel()
    const { records, previews } = await page.evaluate(() => {
      const { records, previews } = window.panelFixture
      return { records, previews }
    })
    assert.deepEqual(records, [
      { threadId: "main", files: ["first.md"] },
      { threadId: "main", files: ["second.md"] }
    ])
    assert.deepEqual(previews, [])

    await page.getByRole("button", { name: "文件", exact: false }).click()
    const file = workPanel.getByText("notes.txt", { exact: true })
    await file.waitFor()
    const fileNode = await file.elementHandle()
    await page.getByRole("button", { name: "Open side" }).click()
    await workPanel.waitFor({ state: "hidden" })
    await page.getByRole("button", { name: "Close side" }).click()
    await file.waitFor()
    assert.equal(await file.evaluate((node, original) => node === original, fileNode), true)
    await page.waitForFunction(() => window.panelFixture.requests.ensureWatching >= 1)
    assert.deepEqual(await page.evaluate(() => window.panelFixture.requests), {
      catalogs: 2, lsp: 1, fileScans: 1, ensureWatching: 1
    })

    await workPanel.getByText("large", { exact: true }).click()
    await workPanel.getByRole("button", { name: "下一页" }).click()
    const secondPageRow = workPanel.getByText("file-220.txt", { exact: true })
    const secondPageNode = await secondPageRow.elementHandle()
    assert.ok(secondPageNode)
    await page.getByRole("button", { name: "Open side" }).click()
    await workPanel.waitFor({ state: "hidden" })
    await page.evaluate(async () => {
      window.panelFixture.addReportedFile()
      await new Promise<void>(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve())))
    })
    assert.equal(await page.evaluate(() => window.panelFixture.reportedFileTreeReady()), false)
    assert.equal(await secondPageNode.evaluate((node) => node.isConnected), true)
    await page.getByRole("button", { name: "Close side" }).click()
    await workPanel.getByText("reported.txt", { exact: true }).waitFor()
    assert.equal(await page.evaluate(() => window.panelFixture.reportedFileTreeReady()), true)
    assert.equal(await secondPageRow.evaluate((node, original) => node === original, secondPageNode), true)
    await page.getByRole("button", { name: "Open side" }).click()
    await workPanel.waitFor({ state: "hidden" })
    await page.evaluate(() => { window.panelFixture.restartWatcherOnNextCheck = true })
    assert.equal(await page.evaluate(() => window.panelFixture.requests.fileScans), 1)
    await page.getByRole("button", { name: "Close side" }).click()
    await page.waitForFunction(() => window.panelFixture.requests.fileScans === 2)
    await file.waitFor()

    await workPanel.getByRole("button", { name: /^代理/ }).click()
    await workPanel.getByRole("button", { name: "更多信息" }).click()
    await page.waitForFunction(() => window.panelFixture.activeAgentTimers === 1)
    await page.getByRole("button", { name: "Open side" }).click()
    await workPanel.waitFor({ state: "hidden" })
    await page.waitForFunction(() => window.panelFixture.activeAgentTimers === 0, undefined, { timeout: 2000 })
    await page.getByRole("button", { name: "Close side" }).click()
    await workPanel.getByRole("button", { name: "收起细节" }).waitFor()
    await page.waitForFunction(() => window.panelFixture.activeAgentTimers === 1)

    await workPanel.getByRole("button", { name: /^LSP/ }).click()
    const lspPanel = workPanel.getByTestId("lsp-panel-fixture")
    await lspPanel.waitFor({ state: "attached" })
    await page.waitForFunction(() => window.panelFixture.lspListenerCount === 2)
    await page.getByRole("button", { name: "Open side" }).click()
    await lspPanel.waitFor({ state: "detached" })
    await page.waitForFunction(() => window.panelFixture.lspListenerCount === 1)
    await page.getByRole("button", { name: "Close side" }).click()
    await lspPanel.waitFor({ state: "attached" })
    await page.waitForFunction(() => window.panelFixture.lspListenerCount === 2)

    const mainComposer = page.getByRole("textbox", { name: "Main composer" })
    const otherControl = page.getByRole("button", { name: "Other control" })
    const openFocusFixture = async () => {
      await page.getByRole("button", { name: "Open focus fixture" }).click()
      const close = page.getByRole("button", { name: "关闭 辅助对话 1" })
      await close.waitFor()
      return close
    }
    const settleClose = async () => {
      await page.evaluate(() => window.panelFixture.finishClose(true))
      await page.locator("[data-btw-pane]").waitFor({ state: "detached" })
      await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))))
    }

    const mainActions = page.locator('[data-chat-surface="default"] [data-composer-actions]')
    const waitForToolbarHeight = (height: string) => page.waitForFunction(expected =>
      document.querySelector<HTMLElement>("[data-btw-pane]")?.style.getPropertyValue("--btw-toolbar-height") === expected,
      height
    )
    await page.evaluate(() => window.panelFixture.setMainComposerVisible(false))
    await mainActions.waitFor({ state: "detached" })
    let close = await openFocusFixture()
    await waitForToolbarHeight("")
    await page.evaluate(() => window.panelFixture.setMainComposerVisible(true))
    await waitForToolbarHeight("40px")
    for (const height of [46, 40]) {
      await mainActions.evaluate((el, size) => { el.style.height = size + "px" }, height)
      await waitForToolbarHeight(height + "px")
    }
    await page.evaluate(() => window.panelFixture.setMainComposerVisible(false))
    await waitForToolbarHeight("")
    await page.evaluate(() => window.panelFixture.setMainComposerVisible(true))
    await waitForToolbarHeight("40px")
    await page.getByRole("button", { name: "进入完整视图" }).click()
    assert.equal(await mainComposer.isVisible(), false)
    await waitForToolbarHeight("")
    await close.press("Enter")
    await settleClose()
    assert.equal(await mainComposer.evaluate(element => document.activeElement === element), true)

    close = await openFocusFixture()
    const tabHeader = page.locator('header[aria-label="辅助对话标签页"]')
    await page.getByRole("button", { name: "进入完整视图" }).click()
    await page.getByRole("button", { name: "Main conversation" }).click()
    await mainComposer.waitFor()
    await close.press("Enter")
    await page.evaluate(() => window.panelFixture.finishClose(true))
    await tabHeader.waitFor({ state: "detached" })
    await page.waitForFunction(() => document.activeElement?.getAttribute("aria-label") === "Main composer")

    await openFocusFixture()
    const appendFocusFixture = page.getByRole("button", { name: "Append focus fixture" })
    await appendFocusFixture.click()
    await appendFocusFixture.click()
    const firstTab = page.getByRole("button", { name: "辅助对话 1", exact: true })
    const secondTab = page.getByRole("button", { name: "辅助对话 2", exact: true })
    const thirdTab = page.getByRole("button", { name: "辅助对话 3", exact: true })
    await firstTab.scrollIntoViewIfNeeded()
    const source = await firstTab.boundingBox()
    const target = await secondTab.boundingBox()
    assert.ok(source && target)
    const sourceY = source.y + source.height / 2
    await page.mouse.move(source.x + source.width / 4, sourceY)
    await page.mouse.down()
    await page.mouse.move(source.x + source.width / 2, sourceY, { steps: 5 })
    await page.mouse.up()
    assert.equal(await thirdTab.getAttribute("aria-pressed"), "true", "a drag ending on its source preserves the active tab")
    await firstTab.press("Enter")
    assert.equal(await firstTab.getAttribute("aria-pressed"), "true", "keyboard selection still selects a tab")
    await thirdTab.press("Enter")
    const awayY = source.y > 25 ? source.y - 25 : source.y + source.height + 25
    await page.mouse.move(source.x + source.width / 2, sourceY)
    await page.mouse.down()
    await page.mouse.move(source.x + source.width / 2, awayY)
    await page.mouse.move(target.x + target.width / 2, target.y + target.height / 2, { steps: 5 })
    await page.mouse.up()
    assert.deepEqual(await page.locator("[data-sortable-btw-tab]").evaluateAll(tabs =>
      tabs.map(tab => tab.getAttribute("data-sortable-btw-tab"))), ["side-2", "side-1", "side-3"])
    assert.equal(await thirdTab.getAttribute("aria-pressed"), "true", "reordering preserves the active tab")
    await firstTab.click()
    assert.equal(await firstTab.getAttribute("aria-pressed"), "true", "clicking still selects a tab")
    // Narrow split view: hold a stationary pointer at each edge to reach offscreen tabs.
    for (let i = 0; i < 3; i++) await appendFocusFixture.click()
    const strip = tabHeader.locator("div:has(> [data-sortable-btw-tab])")
    const narrowLayout = await page.addStyleTag({ content: `
      header > div:has(> [data-sortable-btw-tab]) { width: 340px; overflow-x: auto; scrollbar-width: none }
      [data-sortable-btw-tab] { flex: 0 0 156px }
    ` })
    await secondTab.click()
    await firstTab.scrollIntoViewIfNeeded()
    for (const edge of ["right", "left"] as const) {
      const rect = await strip.boundingBox()
      const start = await firstTab.boundingBox()
      assert.ok(rect && start)
      await page.mouse.move(start.x + start.width / 2, start.y + start.height / 2)
      await page.mouse.down()
      await page.mouse.move(edge === "right" ? rect.x + rect.width - 3 : rect.x + 3, rect.y + rect.height / 2)
      await page.waitForFunction(direction => {
        const el = document.querySelector("[data-sortable-btw-tab]")!.parentElement!
        return direction === "right" ? el.scrollLeft >= el.scrollWidth - el.clientWidth - 1 : el.scrollLeft <= 1
      }, edge, { timeout: 3000 })
      await page.mouse.up()
      const ordered = await page.locator("[data-sortable-btw-tab]").evaluateAll(nodes => nodes.map(node => node.getAttribute("data-sortable-btw-tab")))
      assert.equal(edge === "right" ? ordered.at(-1) : ordered[0], "side-1")
      assert.equal(await secondTab.getAttribute("aria-pressed"), "true", "dragging a background tab does not select it")
    }
    await narrowLayout.evaluate(node => node.remove())
    await firstTab.click({ button: "right" })
    await page.getByRole("menuitem", { name: "关闭所有标签页", exact: true }).click()
    await settleClose()

    close = await openFocusFixture()
    await page.getByRole("button", { name: "Append focus fixture" }).click()
    await close.click()
    await page.getByRole("button", { name: "辅助对话 2", exact: true }).click({ button: "right" })
    await page.getByRole("menuitem", { name: "关闭所有标签页", exact: true }).click()
    await page.evaluate(() => window.panelFixture.finishClose(true, "side-2"))
    await page.locator('[data-btw-pane="side-1"]').waitFor()
    await settleClose()
    assert.equal(await mainComposer.evaluate(element => document.activeElement === element), true)

    // Two separate close clicks can overlap, and either acknowledgement can arrive first.
    for (const activeFirst of [false, true]) {
      for (const firstAck of ["side-1", "side-2"]) {
        const background = await openFocusFixture()
        await page.getByRole("button", { name: "Append focus fixture" }).click()
        const active = page.getByRole("button", { name: "关闭 辅助对话 2" })
        for (const button of activeFirst ? [active, background] : [background, active]) {
          await button.click()
        }
        await page.evaluate(id => window.panelFixture.finishClose(true, id), firstAck)
        await settleClose()
        assert.equal(await mainComposer.evaluate(el => document.activeElement === el), true)
      }
    }

    close = await openFocusFixture()
    await page.getByRole("button", { name: "搜索标签页" }).click()
    const tabSearch = page.locator("[data-btw-tab-search]")
    await tabSearch.getByRole("button", { name: "关闭 辅助对话 1" }).click()
    await settleClose()
    assert.equal(await mainComposer.evaluate(element => document.activeElement === element), true)

    close = await openFocusFixture()
    await page.getByRole("button", { name: "辅助对话 1", exact: true }).click({ button: "right" })
    await page.getByRole("menuitem", { name: "关闭标签页", exact: true }).click()
    await settleClose()
    assert.equal(await mainComposer.evaluate(element => document.activeElement === element), true)

    close = await openFocusFixture()
    await page.getByRole("button", { name: "Append focus fixture" }).click()
    await page.getByRole("button", { name: "辅助对话 2", exact: true }).click({ button: "right" })
    await page.getByRole("menuitem", { name: "关闭所有标签页", exact: true }).click()
    await settleClose()
    assert.equal(await mainComposer.evaluate(element => document.activeElement === element), true)

    close = await openFocusFixture()
    await close.press("Enter")
    await otherControl.focus()
    await settleClose()
    assert.equal(await otherControl.evaluate(element => document.activeElement === element), true)

    close = await openFocusFixture()
    await close.press("Enter")
    await page.evaluate(() => window.panelFixture.finishClose(false))
    const retry = page.getByRole("button", { name: "重试关闭" })
    await retry.waitFor()
    assert.equal(await mainComposer.evaluate(element => document.activeElement === element), false)
    await retry.press("Enter")
    await settleClose()
    assert.equal(await mainComposer.evaluate(element => document.activeElement === element), true)

    close = await openFocusFixture()
    await close.press("Enter")
    await page.evaluate(() => window.panelFixture.setModalOpen(true))
    const modal = page.locator("[data-cmb-modal-dialog]")
    await modal.waitFor()
    await settleClose()
    assert.equal(await mainComposer.evaluate(element => document.activeElement === element), false)

    await page.evaluate(() => window.panelFixture.setModalOpen(false))
    close = await openFocusFixture()
    await close.press("Enter")
    await page.evaluate(() => window.panelFixture.switchThread())
    await settleClose()
    assert.equal(await mainComposer.evaluate(element => document.activeElement === element), false)

    await page.evaluate(() => window.panelFixture.switchThread("main"))
    await openFocusFixture()
    const addSideTab = page.getByRole("button", { name: "新增标签" })
    const launcherTab = tabHeader.getByRole("button", { name: "新标签页", exact: true })
    const ordinarySideTab = tabHeader.getByRole("button", { name: "辅助对话 1", exact: true })
    for (const mainVisible of [false, true]) {
      await addSideTab.click()
      await launcherTab.waitFor()
      if (mainVisible) {
        await page.getByRole("button", { name: "进入完整视图" }).click()
        await page.getByRole("button", { name: "Main conversation" }).click()
      }
      await ordinarySideTab.click({ button: "right" })
      const closeOthers = page.getByRole("menuitem", { name: "关闭其他标签页", exact: true })
      assert.equal(await closeOthers.isEnabled(), true, "a chat can close the launcher even without any file tabs")
      await closeOthers.click()
      await launcherTab.waitFor({ state: "detached" })
      assert.equal(await ordinarySideTab.getAttribute("aria-pressed"), String(!mainVisible))
    }
    assert.equal(await mainComposer.isVisible(), true, "the tab menu keeps the full-size main conversation visible")
    await ordinarySideTab.click()
    await page.evaluate(() => window.panelFixture.openSideFile("side-1", "background.txt"))
    const backgroundFile = tabHeader.getByRole("button", { name: "background.txt", exact: true })
    await backgroundFile.waitFor()
    await addSideTab.click()
    await launcherTab.waitFor()
    await backgroundFile.click({ button: "right" })
    await page.getByRole("menuitem", { name: "关闭其他标签页", exact: true }).click()
    await launcherTab.waitFor({ state: "detached" })
    assert.equal(await backgroundFile.getAttribute("aria-pressed"), "true")
    await page.getByRole("button", { name: "Main conversation" }).click()
    await ordinarySideTab.click({ button: "right" })
    await page.getByRole("menuitem", { name: "关闭其他标签页", exact: true }).click()
    await backgroundFile.waitFor({ state: "detached" })
    assert.equal(await mainComposer.isVisible(), true, "closing a background file also preserves the main conversation")
    await ordinarySideTab.click()
    await page.getByRole("button", { name: "退出完整视图" }).click()
    await addSideTab.click()
    await page.getByText("在侧边面板中继续对话。", { exact: true }).click()
    await page.waitForFunction(() => window.panelFixture.launchedModel === "custom:parent-model")
    const browserReady = page.getByTestId("browser-panel-ready")
    const requestBrowser = (id: string) => page.evaluate(threadId => window.panelFixture.requestBrowserPanel(threadId), id)
    const browserOwner = () => browserReady.evaluate(element => [element.dataset.threadId, element.dataset.workspacePath])
    const sidePane = page.locator('[data-btw-pane="side-2"]')
    await sidePane.waitFor()
    await page.evaluate(() => {
      Object.assign(window.electron.process, { platform: "win32" })
      window.panelFixture.openSideFile("side-2", "C:/repo/win-case.txt")
    })
    const windowsFile = sidePane.getByRole("button", { name: "win-case.txt", exact: true })
    await windowsFile.waitFor()
    await page.evaluate(() => window.panelFixture.openSideFile("side-2", "C:\\repo\\win-case.txt"))
    await tabHeader.getByTitle("C:\\repo\\win-case.txt", { exact: true }).waitFor()
    assert.equal(await windowsFile.count(), 1, "opening the same Windows path keeps its file tab")
    await sidePane.getByRole("button", { name: "关闭 win-case.txt", exact: true }).click()
    await page.evaluate(() => { Object.assign(window.electron.process, { platform: "linux" }) })
    await page.evaluate(() => window.panelFixture.openSideFile("side-2", "notes.txt"))
    const sideFile = sidePane.getByRole("button", { name: "notes.txt", exact: true })
    await sideFile.waitFor()
    await page.evaluate(() => window.panelFixture.setBtwVisible(false))
    await sidePane.waitFor({ state: "detached" })
    await page.evaluate(() => window.panelFixture.setBtwVisible(true))
    await sideFile.waitFor()
    assert.equal(await sidePane.getByRole("button", { name: "隐藏预览并切换到工作目录" }).count(), 0)
    assert.equal(await sideFile.getAttribute("aria-pressed"), "true")
    assert.equal(await page.getByRole("dialog", { name: "文件预览" }).count(), 0)
    await page.getByRole("button", { name: "Review parent file" }).click()
    const parentReview = page.getByRole("dialog", { name: "文件预览" })
    await parentReview.getByText("updated main", { exact: true }).waitFor()
    const matchesSideColumn = () => parentReview.evaluate(element => {
      const sidePanel = element.parentElement!.querySelector("[data-side-chat-panel]")!
      const side = sidePanel.getBoundingClientRect()
      const drawer = element.getBoundingClientRect()
      return drawer.width === side.width && drawer.left === side.left
    })
    assert.equal(await matchesSideColumn(), true)
    await page.locator("[data-side-chat-panel]").evaluate(element => { (element as HTMLElement).style.width = "480px" })
    assert.equal(await matchesSideColumn(), true)
    await page.evaluate(() => window.panelFixture.setCompactSideTools(false))
    const resize = parentReview.getByRole("separator", { name: "调整右侧面板宽度" })
    const drawerPanel = parentReview.locator("[data-overlay-drawer-panel]")
    const widthBeforeDrag = await drawerPanel.evaluate(element => element.getBoundingClientRect().width)
    await resize.dispatchEvent("mousedown", { clientX: 540 })
    await page.mouse.move(600, 100)
    await page.mouse.up()
    await page.waitForFunction(({ before }) =>
      document.querySelector('[aria-label="文件预览"] [data-overlay-drawer-panel]')!.getBoundingClientRect().width < before,
      { before: widthBeforeDrag })
    await page.evaluate(() => window.panelFixture.setCompactSideTools(true))
    await parentReview.getByRole("separator", { name: "调整右侧面板宽度" }).waitFor({ state: "detached" })
    await parentReview.getByRole("button", { name: "关闭面板" }).click()
    await parentReview.waitFor({ state: "hidden" })
    assert.equal(await sideFile.getAttribute("aria-pressed"), "true")
    await page.getByRole("button", { name: "Open parent preview" }).click()
    await parentReview.getByText("updated main", { exact: true }).waitFor()
    assert.equal(await matchesSideColumn(), true)
    await parentReview.getByRole("button", { name: "关闭面板" }).click()
    await sidePane.getByRole("button", { name: "新增标签" }).click()
    const launcherPane = page.locator('[data-btw-pane="new-tab"]')
    const sideLauncher = launcherPane.getByRole("heading", { name: "新标签页" })
    await sideLauncher.waitFor()
    await launcherPane.getByRole("button", { name: "notes.txt", exact: true }).click()
    assert.equal(await sideLauncher.isVisible(), false, "selecting a file shows only the file, even with the launcher open")
    await launcherPane.getByRole("button", { name: "关闭 新标签页" }).click()
    await sidePane.waitFor()
    assert.equal(await sideFile.getAttribute("aria-pressed"), "true", "closing the launcher keeps the selected file")
    await sidePane.getByRole("button", { name: "辅助对话 2", exact: true }).click()
    await page.evaluate(() => window.panelFixture.openSideFile("side-2", "first.txt", 1))
    await sidePane.getByText("updated side-2 1", { exact: true }).waitFor()
    await sidePane.getByRole("button", { name: "辅助对话 2", exact: true }).click()
    await page.evaluate(() => window.panelFixture.openSideFile("side-2", "second.md", 2))
    await sidePane.getByText("updated side-2 2", { exact: true }).waitFor()
    assert.equal(await sidePane.getByRole("tablist", { name: "文件预览标签" }).count(), 0, "side diffs use the same tab strip as chats and files")
    await page.evaluate(() => window.panelFixture.setBtwVisible(false))
    await sidePane.waitFor({ state: "detached" })
    await page.evaluate(() => window.panelFixture.setSideWorkspacePath(null))
    await page.evaluate(() => window.panelFixture.setBtwVisible(true))
    await sidePane.getByText("updated side-2 2", { exact: true }).waitFor()
    await page.evaluate(() => window.panelFixture.setSideWorkspacePath("/side-workspace"))
    await sidePane.getByRole("region", { name: "本轮差异" }).getByRole("button", { name: /文件导航/ }).waitFor()
    await sidePane.getByText("updated side-2 2", { exact: true }).waitFor()
    await sidePane.getByRole("button", { name: "first.txt · 差异", exact: true }).click()
    await sidePane.getByText("updated side-2 1", { exact: true }).waitFor()
    const secondDiff = sidePane.getByRole("button", { name: "second.md · 差异", exact: true })
    await secondDiff.click()
    await sidePane.getByText("updated side-2 2", { exact: true }).waitFor()
    await sidePane.getByRole("button", { name: "查看源码", exact: true }).click()
    const secondSource = sidePane.getByRole("button", { name: "second.md", exact: true })
    await secondSource.and(sidePane.getByRole("button", { pressed: true })).waitFor()
    assert.equal(await sidePane.getByRole("region", { name: "本轮差异" }).count(), 0)
    await sidePane.getByRole("region", { name: "当前文件", exact: true }).getByRole("button", { name: /文件导航/ }).waitFor()
    const displayMode = sidePane.getByRole("combobox", { name: "Markdown 显示方式" })
    await displayMode.selectOption("source")
    await secondDiff.click()
    await secondSource.click()
    assert.equal(await displayMode.inputValue(), "source")
    const sourceClose = sidePane.getByRole("button", { name: "关闭 second.md", exact: true })
    await sourceClose.click()
    await secondDiff.and(sidePane.getByRole("button", { pressed: true })).waitFor()
    await sidePane.getByText("updated side-2 2", { exact: true }).waitFor()
    await sidePane.getByRole("button", { name: "first.txt · 差异", exact: true }).click()
    await sidePane.getByRole("button", { name: "关闭 first.txt · 差异" }).click()
    await secondDiff.and(sidePane.getByRole("button", { pressed: true })).waitFor()
    await sidePane.getByText("updated side-2 2", { exact: true }).waitFor()
    await sidePane.getByRole("button", { name: "关闭 second.md · 差异" }).click()
    await sideFile.click()
    await sidePane.getByRole("button", { name: "辅助对话 2", exact: true }).click()
    assert.equal(await sideFile.getAttribute("aria-pressed"), "false")
    const retainedName = "my\\retained-on-close.txt"
    await page.evaluate(name => window.panelFixture.openSideFile("side-2", name), retainedName)
    await sidePane.getByRole("button", { name: "辅助对话 1", exact: true }).click()
    await page.getByRole("button", { name: "关闭 辅助对话 1", exact: true }).click()
    const retainedFile = page.getByRole("button", { name: retainedName, exact: true })
    await retainedFile.click()
    await sidePane.getByRole("button", { name: retainedName, exact: true, pressed: true }).waitFor()
    await page.evaluate(() => window.panelFixture.finishClose(false, "side-1"))
    await sidePane.getByRole("button", { name: `关闭 ${retainedName}`, exact: true }).click()
    await sidePane.getByRole("button", { name: "辅助对话 1", exact: true }).click()
    const otherSideFile = page.locator('[data-btw-pane="side-1"]').getByRole("button", { name: "notes.txt", exact: true })
    await otherSideFile.click({ button: "right" })
    await page.getByRole("menuitem", { name: "关闭其他标签页", exact: true }).click()
    await page.evaluate(() => window.panelFixture.finishClose(true, "side-1"))
    await sidePane.waitFor()
    assert.equal(await sideFile.getAttribute("aria-pressed"), "true", "closing the underlying chat keeps the file selected")
    await sideFile.click({ button: "right" })
    assert.equal(await page.getByRole("menuitem", { name: "关闭其他标签页", exact: true }).isDisabled(), true,
      "the file's owning conversation is not a closable other tab")
    await page.keyboard.press("Escape")
    await sidePane.getByRole("button", { name: "关闭 notes.txt" }).click()
    assert.equal(await sidePane.getByRole("button", { name: "辅助对话 2", exact: true }).getAttribute("aria-pressed"), "true")
    await page.getByRole("button", { name: "进入完整视图" }).click()
    await page.getByRole("button", { name: "Main conversation" }).click()
    await requestBrowser("side-2")
    await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))))
    assert.equal(await browserReady.count(), 0, "background side chat must not open over the full-size main chat")
    await requestBrowser("main")
    const browserDrawer = page.getByRole("dialog", { name: "内置浏览器" })
    await browserDrawer.getByTestId("browser-panel-ready").waitFor({ state: "attached" })
    assert.deepEqual(await browserOwner(), ["main", "/parent-workspace"])
    await browserDrawer.getByRole("button", { name: "关闭面板" }).click()
    await browserDrawer.waitFor({ state: "detached" })
    await page.getByRole("button", { name: "辅助对话 2", exact: true }).click()
    await page.getByRole("button", { name: "退出完整视图" }).click()
    const sideTab = sidePane.getByRole("button", { name: "辅助对话 2", exact: true })
    await sideTab.focus()
    await requestBrowser("side-1")
    await requestBrowser("other")
    await requestBrowser("main")
    await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))))
    assert.equal(await browserReady.count(), 0, "automatic requests cannot displace the active side chat")
    assert.equal(await sideTab.evaluate(element => document.activeElement === element), true)
    await requestBrowser("side-2")
    await page.getByRole("dialog", { name: "内置浏览器" }).getByTestId("browser-panel-ready").waitFor({ state: "attached" })
    assert.deepEqual(await browserOwner(), ["side-2", "/side-workspace"])
    await requestBrowser("main")
    await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))))
    assert.deepEqual(await browserOwner(), ["side-2", "/side-workspace"])

    await page.getByRole("button", { name: "Open parent browser" }).click()
    await browserReady.waitFor({ state: "attached" })
    assert.deepEqual(await browserOwner(), ["main", "/parent-workspace"])
    await page.evaluate(() => {
      window.panelFixture.setBrowserOpen(false)
      window.panelFixture.setBtwVisible(false)
    })
    await browserReady.waitFor({ state: "detached" })
    await page.locator("[data-btw-pane]").waitFor({ state: "detached" })
    await requestBrowser("side-2")
    assert.equal(await browserReady.count(), 0, "a hidden auxiliary conversation cannot open the browser")
    await requestBrowser("main")
    await browserReady.waitFor({ state: "attached" })
    assert.deepEqual(await browserOwner(), ["main", "/parent-workspace"])

    await page.evaluate(() => {
      window.panelFixture.setBrowserOpen(false)
      window.panelFixture.setBtwVisible(true)
    })
    await sidePane.waitFor()
    await page.evaluate(() => window.panelFixture.openSideFile("side-2", "notes.txt"))
    await sideFile.waitFor()
    await page.evaluate(() => {
      window.panelFixture.setCompactSideTools(false)
      window.panelFixture.setBtwVisible(false)
    })
    await sidePane.waitFor({ state: "detached" })
    await page.evaluate(() => window.panelFixture.setBtwVisible(true))
    await sidePane.waitFor()
    assert.equal(await sideFile.count(), 0, "traditional side chat must not restore compact file tabs")
    assert.equal(await sidePane.getByTestId("resource-preview-surface").count(), 0)
    await page.evaluate(() => window.panelFixture.setCompactSideTools(true))
    await sideFile.waitFor()
    await sidePane.getByRole("button", { name: "关闭 辅助对话 2" }).press("Enter")
    await page.evaluate(() => window.panelFixture.openSideFile("side-2", "late-preview.txt"))
    await page.evaluate(() => window.panelFixture.finishClose(false, "side-2"))
    await sidePane.getByRole("button", { name: "重试关闭" }).waitFor()
    assert.equal(await sidePane.getByRole("button", { name: "late-preview.txt", exact: true }).count(), 0)
    assert.equal(await sideFile.count(), 1, "a failed close keeps the retained chat's file tabs")
    await sideFile.click()
    assert.equal(await sideFile.getAttribute("aria-pressed"), "true")
    await sidePane.getByTestId("resource-preview-surface").waitFor()
    await sidePane.getByRole("button", { name: "辅助对话 2", exact: true }).click()
    await sidePane.getByRole("button", { name: "重试关闭" }).waitFor()

    await page.evaluate(() => window.panelFixture.runFilePreviewFixture())
    await page.addStyleTag({ content: `
      section[aria-label="本轮差异"], section[aria-label="当前文件"] { width: 600px; min-height: 300px; }
      [data-preview-tab-id] { display: inline-flex; }
    ` })
    const selectChat = async (name: "A" | "B") => {
      await page.getByRole("button", { name: "Chat " + name }).click()
      await page.getByTestId("rendered-chat").filter({ hasText: "preview-" + name }).waitFor()
    }
    const diff = page.getByRole("tab", { name: "notes.md · Diff" })
    const sourceTab = page.getByRole("tab", { name: "notes.md", exact: true })
    const tabs = page.getByRole("tablist", { name: "文件预览标签" })
    const rawFile = page.getByTestId("file-viewer-fixture")
    const stable = () => page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))))
    await page.getByRole("button", { name: "Open diff" }).click()
    await page.getByText("updated preview-A", { exact: true }).waitFor()
    await diff.locator("img.compact-file-icon").waitFor()
    await page.getByRole("button", { name: "查看源码" }).click()
    await rawFile.waitFor()
    await page.getByRole("combobox", { name: "Markdown 显示方式" }).selectOption("source")
    await selectChat("B")
    await tabs.waitFor({ state: "detached" })
    await page.getByRole("button", { name: "Open file" }).click()
    const ordinary = page.getByTestId("resource-preview")
    await ordinary.waitFor()
    await ordinary.getByRole("button", { name: "源码", exact: true }).click()
    await ordinary.getByRole("button", { name: "Scroll file fixture" }).click()
    await selectChat("A")
    await sourceTab.waitFor()
    assert.equal(await sourceTab.getAttribute("aria-selected"), "true")
    assert.equal(await diff.count(), 1)
    assert.equal(await page.getByRole("combobox", { name: "Markdown 显示方式" }).inputValue(), "source")
    assert.equal(await rawFile.getAttribute("data-thread-id"), "preview-A")
    await diff.click()
    await page.getByText("updated preview-A", { exact: true }).waitFor()
    await page.getByRole("button", { name: "进入完整视图" }).click()
    await page.getByTestId("rendered-chat").and(page.locator('[data-preview-fullscreen="true"]')).waitFor()
    await selectChat("B")
    await ordinary.waitFor()
    assert.equal(await page.getByTestId("rendered-chat").getAttribute("data-preview-fullscreen"), "false")
    assert.equal(await ordinary.getByRole("button", { name: "源码", exact: true }).getAttribute("aria-pressed"), "true")
    assert.equal(await rawFile.getAttribute("data-thread-id"), "preview-B")
    assert.equal(await rawFile.getAttribute("data-restored-top"), "200")
    assert.equal(await tabs.count(), 0)
    await selectChat("A")
    await page.getByText("updated preview-A", { exact: true }).waitFor()
    assert.equal(await diff.getAttribute("aria-selected"), "true")

    await page.getByRole("button", { name: "Collapse right panel" }).click()
    await page.getByRole("button", { name: "Open diff" }).click()
    const drawer = page.getByRole("dialog", { name: "文件预览" })
    await drawer.getByText("updated preview-A", { exact: true }).waitFor()
    await selectChat("B")
    await drawer.waitFor({ state: "hidden" })
    assert.equal(await tabs.count(), 0, "a background preview drawer unmounts its file view")
    await selectChat("A")
    await drawer.getByText("updated preview-A", { exact: true }).waitFor()
    assert.equal(await diff.getAttribute("aria-selected"), "true")
    assert.equal(await sourceTab.count(), 1)
    await drawer.getByRole("button", { name: "关闭面板" }).click()
    await selectChat("B")
    await selectChat("A")
    await stable()
    assert.equal(await drawer.count(), 0, "explicitly closed drawers stay closed")

    await page.getByRole("button", { name: "Open diff" }).click()
    await drawer.getByText("updated preview-A", { exact: true }).waitFor()
    await page.getByRole("button", { name: "Close preview for navigation" }).click()
    await drawer.waitFor({ state: "hidden" })
    await selectChat("B")
    await selectChat("A")
    await stable()
    assert.equal(await drawer.count(), 0, "drawers closed for navigation stay closed")

    await page.getByRole("button", { name: "Open diff" }).click()
    await drawer.getByText("updated preview-A", { exact: true }).waitFor()
    await drawer.getByRole("button", { name: "关闭 notes.md", exact: true }).click()
    await drawer.getByRole("button", { name: "关闭 notes.md Diff", exact: true }).click()
    await drawer.waitFor({ state: "hidden" })
    await selectChat("B")
    await page.getByRole("button", { name: "Expand right panel" }).click()
    await ordinary.waitFor()
    await selectChat("A")
    await page.getByTestId("resource-preview-surface").waitFor({ state: "detached" })

    await page.getByRole("button", { name: "Collapse right panel" }).click()
    await page.getByRole("button", { name: "Open trusted file" }).click()
    await rawFile.and(page.locator('[data-grant^="preview-A-grant-"]')).waitFor()
    const initialGrant = await rawFile.getAttribute("data-grant")
    await selectChat("B")
    await drawer.waitFor({ state: "hidden" })
    assert.equal(await rawFile.count(), 0)
    await selectChat("A")
    await rawFile.and(page.locator('[data-grant^="preview-A-grant-"]')).waitFor()
    assert.notEqual(await rawFile.getAttribute("data-grant"), initialGrant)
    await page.getByRole("button", { name: "Open skill file" }).click()
    await rawFile.and(page.locator('[data-grant="skill-initial"]')).waitFor()
    await selectChat("B")
    await drawer.waitFor({ state: "hidden" })
    await selectChat("A")
    await stable()
    assert.equal(await rawFile.count(), 0, "the catalog preview grants access only for the explicit open")
    await page.getByRole("button", { name: "Open trusted file" }).click()
    await rawFile.and(page.locator('[data-grant^="preview-A-grant-"]')).waitFor()

    await page.getByRole("button", { name: "Toggle overlay route" }).click()
    await drawer.waitFor({ state: "detached" })
    await page.getByRole("button", { name: "Toggle overlay route" }).click()
    await rawFile.and(page.locator('[data-grant^="preview-A-grant-"]')).waitFor()
    await page.getByRole("button", { name: "Change workspace" }).click()
    await selectChat("B")
    await selectChat("A")
    await stable()
    assert.equal(await drawer.count(), 0, "a drawer from the previous workspace does not reopen")
    await page.getByRole("button", { name: "Expand right panel" }).click()
    await page.getByRole("button", { name: "Open file" }).click()
    await ordinary.waitFor()
    await page.getByRole("button", { name: "Change workspace" }).click()
    await selectChat("B")
    await selectChat("A")
    await stable()
    assert.equal(await page.getByTestId("resource-preview-surface").count(), 0)

    await page.getByRole("button", { name: "Open diff" }).click()
    await page.getByText("updated preview-A", { exact: true }).waitFor()
    await selectChat("B")
    await page.getByRole("button", { name: "Open file", exact: true }).click()
    await ordinary.getByRole("button", { name: "源码", exact: true }).click()
    await ordinary.getByRole("button", { name: "Scroll file fixture" }).click()
    await page.getByRole("button", { name: "Use detailed tools" }).click()
    assert.equal(await ordinary.getByRole("button", { name: "源码", exact: true }).getAttribute("aria-pressed"), "true",
      "switching tool display keeps the open file in source mode")
    assert.equal(await rawFile.getAttribute("data-restored-top"), "200")
    await page.getByRole("button", { name: "Open another file" }).click()
    await ordinary.getByText("another.md", { exact: true }).first().waitFor()
    await ordinary.getByRole("button", { name: "预览", exact: true }).click()
    await page.getByRole("button", { name: "Use compact tools" }).click()
    assert.equal(await ordinary.getByRole("button", { name: "预览", exact: true }).getAttribute("aria-pressed"), "true")
    assert.equal(await rawFile.getAttribute("data-restored-top"), "0", "another file must not inherit the first file's position")
    await ordinary.getByRole("button", { name: "Scroll file fixture" }).click()
    await selectChat("A")
    await selectChat("B")
    await ordinary.getByText("another.md", { exact: true }).first().waitFor()
    assert.equal(await rawFile.getAttribute("data-restored-top"), "200")
    await page.getByRole("button", { name: "Use detailed tools" }).click()
    await selectChat("A")
    assert.equal(await page.getByTestId("resource-preview-surface").count(), 0,
      "detailed tools return to the work panel even when a compact preview was remembered")
    await page.getByRole("button", { name: "Show preview panel" }).click()
    assert.equal(await diff.count(), 0, "a manually opened detailed panel does not load a prior thread's diff")
    await page.getByRole("button", { name: "Open diff" }).click()
    await page.getByText("updated preview-A", { exact: true }).waitFor()
    await selectChat("B")
    await selectChat("A")
    await page.getByRole("button", { name: "Show preview panel" }).click()
    await page.getByText("updated preview-A", { exact: true }).waitFor()

    await page.getByRole("button", { name: "Open file", exact: true }).click()
    await page.getByRole("button", { name: "Await workspace" }).click()
    await page.getByRole("button", { name: "Open file", exact: true }).click()
    await ordinary.waitFor()
    await page.getByRole("button", { name: "Change workspace" }).click()
    await stable()
    await ordinary.getByText("plain.md", { exact: true }).first().waitFor()
    const sourceMode = ordinary.getByRole("button", { name: "源码", exact: true })
    await sourceMode.click()
    await page.getByRole("button", { name: "Open another file" }).click()
    await ordinary.getByText("another.md", { exact: true }).first().waitFor()
    assert.equal(await sourceMode.getAttribute("aria-pressed"), "true",
      "classic preview keeps the selected Markdown mode when switching files")
    await ordinary.getByRole("button", { name: "Scroll file fixture" }).click()
    await ordinary.getByRole("button", { name: "刷新预览", exact: true }).click()
    await stable()
    assert.equal(await rawFile.getAttribute("data-restored-top"), "0", "a classic refresh starts from the beginning")
    assert.equal(await sourceMode.getAttribute("aria-pressed"), "true")
    await ordinary.getByRole("button", { name: "隐藏预览并切换到工作目录" }).click()
    await ordinary.waitFor({ state: "hidden" })
    await page.getByRole("button", { name: "Show preview panel" }).click()
    assert.equal(await sourceMode.getAttribute("aria-pressed"), "false",
      "reopening the classic preview starts a new reading session")

    const renderedChat = page.getByTestId("rendered-chat")
    const fullscreenChat = renderedChat.and(page.locator('[data-preview-fullscreen="true"]'))
    const splitChat = renderedChat.and(page.locator('[data-preview-fullscreen="false"]'))
    const compactTools = page.getByRole("button", { name: "Use compact tools" })
    const detailedTools = page.getByRole("button", { name: "Use detailed tools" })

    await page.addStyleTag({ content: `
      [data-testid="resource-preview-content"] .right-panel-scroll { height: 120px; overflow-y: auto; }
    ` })
    const openPagedFile = page.getByRole("button", { name: "Open paged file", exact: true })
    const firstPage = ordinary.getByText(/大文件按页预览 · 第 1 页/)
    const secondPage = ordinary.getByText(/大文件按页预览 · 第 2 页/)
    const nextPage = ordinary.getByRole("button", { name: "下一页", exact: true })
    const refreshFile = ordinary.getByRole("button", { name: "刷新预览", exact: true })
    const latestPageRead = () => page.evaluate(() => window.panelFixture.pagedPreviewOffsets.at(-1))
    await openPagedFile.click()
    await firstPage.waitFor()
    await sourceMode.click()
    await nextPage.click()
    await secondPage.waitFor()
    const secondPageOffset = await latestPageRead()
    assert.ok(secondPageOffset && secondPageOffset > 0)
    await refreshFile.click()
    await firstPage.waitFor()
    assert.equal(await latestPageRead(), 0, "refreshing a classic preview reads from byte zero")
    assert.equal(await sourceMode.getAttribute("aria-pressed"), "true")

    await nextPage.click()
    await secondPage.waitFor()
    await openPagedFile.click()
    await firstPage.waitFor()
    assert.equal(await latestPageRead(), 0, "reopening the same classic file reads from byte zero")
    assert.equal(await sourceMode.getAttribute("aria-pressed"), "true")

    await nextPage.click()
    await secondPage.waitFor()
    const pagedViewport = ordinary.locator(".right-panel-scroll")
    await pagedViewport.evaluate(node => { node.scrollTop = 80 })
    await stable()
    assert.equal(await pagedViewport.evaluate(node => node.scrollTop), 80)
    await compactTools.click()
    await secondPage.waitFor()
    const readsBeforeRefresh = await page.evaluate(() => window.panelFixture.pagedPreviewOffsets.length)
    await refreshFile.click()
    await page.waitForFunction(count => window.panelFixture.pagedPreviewOffsets.length > count, readsBeforeRefresh)
    await secondPage.waitFor()
    assert.equal(await latestPageRead(), secondPageOffset, "compact refresh rereads the current page")
    assert.equal(await pagedViewport.evaluate(node => node.scrollTop), 80, "compact refresh keeps the reading position")
    await detailedTools.click()
    await secondPage.waitFor()
    assert.equal(await pagedViewport.evaluate(node => node.scrollTop), 80, "switching display preserves the reading position")

    const openTrustedPagedFile = page.getByRole("button", { name: "Open trusted paged file", exact: true })
    const revealFile = ordinary.getByTestId("resource-preview-reveal")
    for (const [display, expectedPage, expectedOffset] of [
      [detailedTools, firstPage, 0], [compactTools, secondPage, secondPageOffset]
    ] as const) {
      await display.click()
      const readsBeforeOpen = await page.evaluate(() => window.panelFixture.pagedPreviewOffsets.length)
      await openTrustedPagedFile.click()
      await page.waitForFunction(count => window.panelFixture.pagedPreviewOffsets.length > count, readsBeforeOpen)
      await firstPage.waitFor()
      await nextPage.click()
      await secondPage.waitFor()
      await pagedViewport.evaluate(node => { node.scrollTop = 80 })
      await stable()
      assert.equal(await pagedViewport.evaluate(node => node.scrollTop), 80)
      const readsBeforeRenewal = await page.evaluate(() => window.panelFixture.pagedPreviewOffsets.length)
      await page.clock.setFixedTime(new Date(await page.evaluate(() => Date.now() + 60_000)))
      await revealFile.click()
      await page.waitForFunction(count => window.panelFixture.pagedPreviewOffsets.length > count, readsBeforeRenewal)
      assert.equal(await latestPageRead(), expectedOffset, "renewal reloads from the page used by the current display")
      await expectedPage.waitFor()
      await stable()
      assert.equal(await pagedViewport.evaluate(node => node.scrollTop), 80, "renewal keeps the viewport scroll offset")
    }
    await detailedTools.click()

    for (const { open, enter, exit } of [
      { open: "Open file", enter: "全屏预览", exit: "缩小全屏" },
      { open: "Open diff", enter: "进入完整视图", exit: "退出完整视图" }
    ]) {
      await page.getByRole("button", { name: open, exact: true }).click()
      await page.getByRole("button", { name: enter, exact: true }).click()
      await fullscreenChat.waitFor()
      for (const display of [compactTools, detailedTools]) {
        await display.press("Enter")
        await stable()
        assert.equal(await renderedChat.getAttribute("data-preview-fullscreen"), "true",
          `${open} stays fullscreen when changing the tool display`)
        assert.equal(await page.getByRole("button", { name: exit, exact: true }).count(), 1)
      }
      await page.getByRole("button", { name: exit, exact: true }).click()
      await splitChat.waitFor()
    }

    await page.getByRole("button", { name: "进入完整视图", exact: true }).click()
    await fullscreenChat.waitFor()
    await selectChat("B")
    await splitChat.waitFor()
    assert.equal(await page.getByRole("button", { name: "退出完整视图", exact: true }).count(), 0)
    await selectChat("A")
    await page.getByRole("button", { name: "Open diff" }).click()
    await page.getByRole("button", { name: "进入完整视图", exact: true }).click()
    await fullscreenChat.waitFor()
    await page.getByRole("button", { name: "Collapse right panel" }).click()
    await splitChat.waitFor()

    await compactTools.click()
    await page.getByRole("button", { name: "Open diff" }).click()
    await drawer.getByText("updated preview-A", { exact: true }).waitFor()
    await drawer.getByRole("button", { name: "进入完整视图" }).click()
    await page.getByTestId("rendered-chat").and(page.locator('[data-preview-fullscreen="true"]')).waitFor()
    await page.getByRole("button", { name: "Use detailed tools" }).press("Enter")
    await page.getByTestId("rendered-chat").and(page.locator('[data-preview-fullscreen="false"]')).waitFor()
    assert.equal(await drawer.getByRole("tab", { selected: true }).locator("img.compact-file-icon").count(), 0)
    await drawer.getByRole("button", { name: "进入完整视图" }).click()
    assert.equal(await page.getByTestId("rendered-chat").getAttribute("data-preview-fullscreen"), "false",
      "detailed mode keeps the full diff inside its drawer")
    await drawer.getByRole("button", { name: "退出完整视图" }).click()
    await page.getByRole("button", { name: "Use compact tools" }).press("Enter")

    await page.setViewportSize({ width: 1800, height: 900 })
    await page.evaluate(() => window.panelFixture.runDockedPreviewLayoutFixture())
    const dockedPreview = page.getByTestId("docked-preview")
    const dockedChat = page.getByTestId("docked-chat")
    const dockWidth = () => dockedPreview.evaluate(element => element.getBoundingClientRect().width)
    const chatWidth = () => dockedChat.evaluate(element => element.getBoundingClientRect().width)
    const dockedDivider = page.getByRole("separator", { name: "调整面板宽度" })
    const dragDockedDivider = async (delta: number) => {
      const { x, y, width } = (await dockedDivider.boundingBox())!
      await page.mouse.move(x + width / 2, y + 30)
      await page.mouse.down()
      await page.mouse.move(x + width / 2 + delta, y + 30, { steps: 4 })
      await page.mouse.up()
    }
    assert.equal(await dockWidth(), 300)
    await page.getByRole("button", { name: "Open docked preview" }).click()
    assert.equal(await dockWidth(), 630, "a standard preview opens at the existing 35% width")
    await dragDockedDivider(-600)
    assert.ok(await dockWidth() > 630, "the standard preview divider grows the dock")
    await page.setViewportSize({ width: 1200, height: 900 })
    assert.ok(await chatWidth() >= 360, "a resized preview leaves room for chat when the window shrinks")
    const clampedWidth = await dockWidth()
    await dragDockedDivider(80)
    assert.ok(clampedWidth - await dockWidth() >= 75, "narrowing a clamped dock starts from its visible width")
    await page.getByRole("button", { name: "Close docked preview" }).click()
    assert.equal(await dockWidth(), 300, "closing the file restores the original work panel width")
    assert.deepEqual(errors, [])
  } finally {
    await browser.close()
  }
}

void main().catch(error => {
  console.error(error)
  process.exitCode = 1
})
