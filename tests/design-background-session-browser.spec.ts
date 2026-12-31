/** Real React navigation against the real main-process manager with a deterministic model. */
import assert from "node:assert/strict"
import { createServer } from "node:http"
import { DatabaseSync } from "node:sqlite"
import { basename, dirname, resolve } from "node:path"
import { build, transformSync } from "esbuild"
import { createDesignVectorPreviewEsbuildPlugin } from "../scripts/design-vector-preview-runtime-plugin"
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { prepareEditableSource } from "../src/main/services/design/direct-edit"
import { chromium } from "playwright"
import { designBrowserStyles } from "./support/design-browser-styles"
import { verifyDesignSidebar } from "./support/design-gallery-checks"
import { NativeSqliteAdapter } from "../src/main/db/native-sqlite-adapter"
import { DesignSessionStore } from "../src/main/services/design/session-store"
import { DesignRunManager } from "../src/main/services/design/run-manager"
import { inspectDesignDocument } from "../src/shared/design-progressive"
import type { RequirementDesignEntry } from "../src/renderer/src/lib/requirement-design-entry"
import { executeDesignPatch } from "../src/main/services/design/patch-executor"
import { executeDesignArtifactPatch } from "../src/main/services/design/captured-frame-patch"
import {
  designPatchStyleProbe,
  inspectDesignPatchStyles
} from "../src/main/services/design/artifact-validator"
import {
  createDesignState,
  type DesignBriefAnswer,
  type DesignBriefConfirmation,
  type DesignOutputMode,
  type DesignRequirementWorkspace,
  type DesignRequirementWorkspaceRequest,
  type DesignRunEvent,
  type DesignRunRequest,
  type DesignSessionChange,
  type DesignGroupApi, type DesignGroupsChanged, type DesignSessionCreateRequest,
  type DesignSessionSnapshot
} from "../src/shared/managed-design-session"
import type { CanvasDomImportCommit, CanvasDomSource } from "../src/shared/design-canvas"
import type { CanvasPixsoImportRequest } from "../src/shared/design-canvas-pixso-ipc"

interface CanvasImportFixture {
  mode: string
  navigation: string[]
  interactions: string[]
  picks: number
  figRequest?: Record<string, unknown>
  stages: Array<{ requestId: string; source: CanvasDomSource; workspacePath?: string; workspaceParentPath?: string; split?: { mode: string } }>
  commits: CanvasDomImportCommit[]
  cancelled: string[]
  progressListeners: number
  finishes: Array<() => void>
  outcomes: Array<"busy" | "conflict" | "lost">
  receipts: Map<string, unknown>
  progress: (jobId: string, message: string) => void
}

interface ImportFixture {
  mode: string
  requests: Array<{ requestId: string; source: string }>
  pending: null | ((value: unknown) => void)
  opened: boolean
  hiddenCount: number
  syncedContexts: Array<{ designSessionId: string; kind: string; files: Array<{ filename: string; content?: string; sourcePath?: string }> }>
  requirementSyncs: unknown[]
  finished: Array<{ requestId: string; keep: boolean }>
}

declare global {
  interface Window {
    canvasImport: CanvasImportFixture
    importFixture: ImportFixture
    templateFixture: {
      mode: string
      pending: null | ((value: unknown) => void)
      templatePackage: unknown
    }
    designAttachmentBatch?: Array<{ filePath: string; grant: string }>
    designSyncFailure?: boolean
    pauseDesignSync?: boolean
    releaseDesignSync?: () => void
    releaseDesignImage?: () => void
    applyDesignTestTheme: (dark: boolean) => void
    openRequirementDesign: (entry: RequirementDesignEntry) => void
    openRequirementDesignBatch: (entries: RequirementDesignEntry[]) => void
    openExistingRequirementDesign: (id: string, requirementWorkspace: DesignRequirementWorkspace) => void
    quickStartDesign: () => Promise<DesignSessionSnapshot>
    designAssociation: (id: string) => RequirementDesignEntry | null
    requirementDestination: () => string | undefined
    liveOutputExecuted?: boolean
    resizePreviewFrame?: Element
    designRpc: (method: "open", sessionId: string) => Promise<DesignSessionSnapshot>
    designSessionDefaults: () => { pendingUserInput: unknown; pendingUserInputs: unknown[]; readOnlyTurns: unknown[] }
    designSessionRestore: (id: string) => { tabStates: Record<string, { pendingUserInput: unknown; pendingUserInputs: unknown[]; readOnlyTurns: unknown[] }> }
  }
}

async function main(): Promise<void> {
const bundle = await build({
  stdin: {
    contents: `
    import React, { useEffect, useState } from 'react';
    import { createRoot } from 'react-dom/client';
    import { DesignModeEntryView } from './src/renderer/src/components/design/DesignModeEntryView';
    import { BrowserPageConfirmationBar } from './src/renderer/src/components/browser/BrowserPageConfirmationBar';
    import { useBrowserViewLifecycle } from './src/renderer/src/components/browser/useBrowserViewLifecycle';
    import { onOpenResourcePanelOverlay, onCloseResourcePanelOverlay } from './src/renderer/src/lib/resource-panel-overlay-events';
    import { applyThemePreference } from './src/renderer/src/lib/theme-preference';
    import { DEFAULT_THEME_ID } from './src/renderer/src/lib/theme-registry';
    window.applyDesignTestTheme = (dark) => applyThemePreference(dark ? 'codex-dark' : DEFAULT_THEME_ID);
    window.applyDesignTheme = applyThemePreference;
    import { openRequirementDesign, openRequirementDesignBatch, loadActiveRequirementDesignEntry } from './src/renderer/src/lib/requirement-design-entry';
    import { setRequirementNavigation, useRequirementProductStore } from './src/renderer/src/lib/requirement-product-store';
    import { createPromptDesignSession } from './src/renderer/src/components/design/session-client';
    import { makeTabState, loadSessionById } from './src/renderer/src/components/design/design-session-bootstrap';
    window.openRequirementDesign = openRequirementDesign;
    window.openRequirementDesignBatch = openRequirementDesignBatch;
    window.openExistingRequirementDesign = (sessionId, requirementWorkspace) =>
      setRequirementNavigation({ target: "design", entries: [], sessionId, requirementWorkspace });
    window.quickStartDesign = () => createPromptDesignSession({
      title: "快速开始", prompt: "根据需求生成看板", requirementWorkspace: { source: "last-work-dir" }
    });
    window.designAssociation = loadActiveRequirementDesignEntry;
    window.requirementDestination = () => useRequirementProductStore.getState().navigation?.requirementId;
    window.designSessionDefaults = () => {
      const state = makeTabState();
      return { pendingUserInput: state.pendingUserInput, pendingUserInputs: state.pendingUserInputs, readOnlyTurns: state.readOnlyTurns };
    };
    window.designSessionRestore = (id) => loadSessionById(id);
    function Fixture() {
      const [show, setShow] = useState(true);
      const [browserOpen, setBrowserOpen] = useState(false);
      const [documentGeneration, setDocumentGeneration] = useState(0);
      const [url, setUrl] = useState("https://example.com/design");
      const [address, setAddress] = useState(url);
      useEffect(() => onOpenResourcePanelOverlay(({mode}) => { if(mode==='browser') setBrowserOpen(true); }), []);
      useEffect(() => onCloseResourcePanelOverlay((mode) => { if(!mode||mode==='browser') setBrowserOpen(false); }), []);
      useBrowserViewLifecycle({currentThreadId:null,harnessSessionThreadId:null,mainView:'design',
        rightPanelCollapsed:true,isAgentFocusActive:false,overlayModule:browserOpen?'browser':null,onRequestBrowserPanel:()=>{}});
      return <><button id="toggle-mode" onClick={() => setShow(!show)}>切换模式</button>
        {browserOpen && <>
          <form onSubmit={event=>{event.preventDefault();setUrl(address);setDocumentGeneration(generation=>generation+1);}}>
            <input aria-label="浏览器地址栏" value={address} onChange={event=>setAddress(event.target.value)}/>
          </form>
          <BrowserPageConfirmationBar loading={false} url={url} documentGeneration={documentGeneration}/>
        </>}
        <div style={{display:'flex',minWidth:0,height:'900px'}}>{show ? <DesignModeEntryView/> : <div>其他模式</div>}</div></>;
    }
    createRoot(document.getElementById('root')).render(<Fixture/>);
  `,
    resolveDir: process.cwd(),
    loader: "tsx"
  },
  bundle: true,
  write: false,
  format: "iife",
  platform: "browser",
  jsx: "automatic",
  loader: { ".png": "dataurl", ".avif": "dataurl", ".svg": "dataurl" },
  alias: { "@": resolve("src/renderer/src") },
  define: {
    "import.meta.hot": "undefined",
    "import.meta.url": "location.href",
    "import.meta.env": '{"DEV":true}',
    "process.env.NODE_ENV": '"test"'
  },
  plugins: [
    createDesignVectorPreviewEsbuildPlugin(),
    {
      name: "fixture-app-store",
      setup(builder) {
        builder.onLoad({ filter: /\/lib\/store\.ts$/ }, () => ({
          contents: `
            const state = {
              threads: [], sideThreads: new Map(), currentThreadId: null,
              mainView: "design", sidebarCollapsed: false,
              threadDirectoryHasMore: false, threadDirectoryLoadingMore: false,
              workerFocusView: null, workerFocusMessagesThreadId: null, workerFocusMessages: [],
              pluginVersion: 0, rightModule: "work", designMarketCreateNonce: 0,
              loadModels: async () => {}, loadProviders: async () => {}, loadMoreThreads: async () => {},
              createThread: async () => { throw new Error("This fixture does not create threads"); },
              selectThread: async (threadId) => { state.currentThreadId = threadId; },
              setMainView: (view) => { state.mainView = view; },
              setSidebarCollapsed: (collapsed) => { state.sidebarCollapsed = collapsed; },
              setRightModule: (module) => { state.rightModule = module; },
              consumeDesignMarketPendingCreate: () => null
            };
            export function useAppStore(select) {
              window.designStoreReads = (window.designStoreReads || 0) + 1;
              return select ? select(state) : state;
            }
            useAppStore.getState = () => state;
            useAppStore.subscribe = () => () => {};
            export const isThreadRetired = () => false, isThreadDeletionPending = () => false;
            export const registerSideThreadSummary = () => {}, retireRendererThread = () => {};
            export const selectThreadSummary = () => undefined;
          `,
          loader: "js"
        }))
        builder.onLoad({ filter: /\/api\/leanstar-requirements\.ts$/ }, () => ({
          contents: `
            export const listRequirementDigitalProducts = async () => [];
            export const listRequirementEpics = async () => [];
            export const listRequirement2gTroops = async () => [];
            export const listRequirement2gEpics = async () => [];
            export const getCurrentRequirementItGroup = async () => ({ id: 'mock-a', name: 'Mock 开发组 A', type: 'IT_GROUP' });
            export const getDetailCode = (detail) => detail?.subFrCode || detail?.frCode || detail?.code || '';
            export const leanstarRequirementsApi = {
              getKanbanTroops: async () => ({ kanbanUserOrgList: [] }),
              getNamespaceTree: async () => ({namespaceTreeList:[{
                pathName:'Mock 开发组 A',pathId:'mock-a',devopsOrgId:'mock-a',namespaceId:'ns-wplus'
              }]}),
              listProductRequirements: async () => ({content:[{
                code:'P2603-2406',title:'Mock 需求 A-1',functionList:[]
              }]}),
              getImplementationDetail: async () => ({subFrs:[]}),
              getRequirementDocumentContent: async () => ({documentTextContent:'测试需求'})
            };
          `,
          loader: "js"
        }))
      }
    }
  ]
})
const reactRuntime = await build({ stdin: { contents: `import * as React from 'react'; import {createRoot} from 'react-dom/client'; window.React=React; window.ReactDOM={createRoot};`, resolveDir: process.cwd() }, bundle: true, write: false, platform: "browser", format: "iife" })
const vueRuntime = process.env.DESIGN_VUE_RUNTIME ? readFileSync(process.env.DESIGN_VUE_RUNTIME, "utf8") : null
const uiStyles = process.env.DESIGN_UI_STYLES
const designChrome = await designBrowserStyles()
const previewWorker = await build({ entryPoints: ["src/renderer/src/lib/design-preview-worker.ts"], bundle: true, write: false, format: "esm", platform: "browser" })
const server = createServer((_request, response) => {
  if (_request.url === "/design-chrome.css") {
    response.setHeader("Content-Type", "text/css")
    response.end(designChrome)
    return
  }
  if (_request.url === "/design-preview-worker.ts") { response.setHeader("Content-Type", "text/javascript"); response.end(previewWorker.outputFiles[0].contents); return }
  if (uiStyles && _request.url === "/ui.css") {
    response.setHeader("Content-Type", "text/css")
    response.end(readFileSync(uiStyles))
    return
  }
  if (uiStyles && /\.(woff2?|ttf)$/.test(_request.url ?? "")) {
    response.end(readFileSync(resolve(dirname(uiStyles), basename(_request.url!))))
    return
  }
  if (_request.url === "/react.js" || _request.url === "/babel.js" || _request.url === "/vue.js") {
    response.setHeader("Content-Type", "text/javascript")
    response.end(_request.url === "/react.js" ? reactRuntime.outputFiles[0].contents : _request.url === "/vue.js" ? vueRuntime ?? "" :
      `document.addEventListener('DOMContentLoaded',async()=>{for(const source of document.querySelectorAll('script[type="text/babel"]')){const text=await window.parent.compileDesignJsx(source.textContent);const script=document.createElement('script');script.dataset.designHostRuntime='test-compiler';script.textContent=text;document.body.append(script)}});`)
    return
  }
  response.setHeader(
    "Content-Type",
    _request.url === "/app.js" ? "text/javascript; charset=utf-8" : "text/html; charset=utf-8"
  )
  response.end(
    _request.url === "/app.js"
      ? bundle.outputFiles[0].contents
      : `${uiStyles ? '<link rel="stylesheet" href="/ui.css">' : ''}<link rel="stylesheet" href="/design-chrome.css"><div id="root"></div><script src="/app.js"></script>`
  )
})
await new Promise<void>((resolveReady) => server.listen(0, "127.0.0.1", resolveReady))
const address = server.address() as { port: number }
const browser = await chromium.launch({
  headless: true,
  executablePath: process.env.CHROMIUM_EXECUTABLE_PATH || undefined
})
const db = new NativeSqliteAdapter(new DatabaseSync(":memory:"))
const captureWorkspace = mkdtempSync(resolve(tmpdir(), "design-frame-edit-"))
const emitters: Array<(event: DesignRunEvent) => void> = []
const completions: Array<() => void> = []
const requests: DesignRunRequest[] = []
let aborted = 0
let deliver: (change: DesignSessionChange) => void = () => undefined
const subscriptions = new Set<string>()
const browserValidatedEdits: string[] = []
let rejectComposerFlush = false
let interceptStart: ((request: DesignRunRequest) => Promise<DesignSessionSnapshot>) | undefined
let briefConfirmationGate: Promise<void> | undefined
let publishGroups: (event: DesignGroupsChanged) => void = () => {}
const promptSeeds = new Map<string, DesignSessionCreateRequest>()
const manager = new DesignRunManager(new DesignSessionStore(db), {
  validateDirectEdit: async (candidate) => { browserValidatedEdits.push(...candidate.targetIds) },
  execute: (_request, _id, emit) => {
    requests.push(_request)
    emitters.push(emit)
    return new Promise<void>((done) => completions.push(done))
  },
  abort: () => {
    aborted++
  },
  finalize: (event) => ({ ...event, artifactPath: event.artifactPath ?? "/workspace/design.html" }),
  project: (snapshot) => {
    const file = snapshot.state.artifactPath
    if (file?.startsWith(captureWorkspace)) writeFileSync(file, snapshot.state.html)
  },
  publishGroups: (event) => publishGroups(event),
  publish: (change) =>
    deliver(subscriptions.has(change.id) ? change : { ...change, snapshot: undefined })
})
manager.create({
  id: "ds_browser",
  meta: { id: "ds_browser", title: "浏览器回归", createdAt: 1, updatedAt: 1 },
  state: {
    ...createDesignState(),
    selectedModelId: "builtin:test",
    designLink: "https://legacy-design-reference.example.com/private"
  },
  workspacePath: "/workspace"
})
try {
  const page = await browser.newPage({ viewport: { width: 1440, height: 1000 } })
  const errors: string[] = []
  page.setDefaultTimeout(10000)
  page.on("console", (message) => {
    if (message.type() === "error") console.log("BROWSER", message.text())
  })
  page.on("pageerror", (error) => { errors.push(error.message); console.log("PAGE ERROR", error.stack) })
  let lastRequirementDirectory: string | null = "/workspace/requirement-mode"
  const requirementDirectory = (target?: DesignRequirementWorkspace): string | null => {
    switch (target?.source) {
      case "local": return target.workspacePath
      case "space": return target.workspacePath ?? lastRequirementDirectory
      case "remote": return target.linkedRequirementIds.length === 1
        ? "/workspace/linked-requirement" : lastRequirementDirectory
      case "last-work-dir": return lastRequirementDirectory
      default: return null
    }
  }
  publishGroups = event => { void page.evaluate(value => Reflect.get(window, "deliverGroups")(value), event).catch(() => {}) }
  let failCascadeOnce = true
  const directoryApi: Omit<DesignGroupApi, "onGroupsChanged" | "onGroupDeleteProgress"> = {
    listGroups: async () => manager.listGroups(),
    createGroup: async request => manager.createGroup(request),
    renameGroup: async request => manager.renameGroup(request.id, request.title, request.expectedTitle),
    setGroupDefaults: async request => manager.setGroupDefaults(request.id, request.defaults),
    setGroupPinned: async request => manager.setGroupPinned(request.id, request.pinned),
    reorderGroup: async request => manager.reorderGroup(request.id, request.beforeId),
    promoteSessionToGroup: async request => manager.promoteSessionToGroup(request),
    setSessionGroup: async request => manager.setSessionGroup(request.id, request.groupId, request.expectedGroupId),
    setSessionPinned: async request => manager.setSessionPinned(request.id, request.pinned),
    reorderSession: async request => manager.reorderSession(request.id, request.beforeId),
    removeGroup: async ({ id, requestId, mode, retryIds }) => {
      const members = () => manager.list().filter(s => s.groupId === id).map(s => s.id)
      const deletedIds: string[] = []
      const failures: { id: string; reason: string }[] = []
      if (mode === "dissolve") manager.dissolveGroup(id)
      else {
        const ids = members().filter(item => !retryIds || retryIds.includes(item))
        if (retryIds) assert.deepEqual(retryIds, ["ds_gallery_2"])
        for (const [index, sessionId] of ids.entries()) {
          if (sessionId === "ds_gallery_2" && failCascadeOnce) {
            failCascadeOnce = false
            failures.push({ id: sessionId, reason: "模拟清理失败" })
          } else {
            manager.remove(sessionId)
            deletedIds.push(sessionId)
          }
          await page.evaluate(event => Reflect.get(window, "deliverProgress")(event),
            { requestId, groupId: id, sessionId, completed: index + 1, total: ids.length })
          if (!index && ids.length > 1) await page.getByRole("dialog").getByText("删除中 1/2").waitFor()
        }
        if (!members().length) manager.deleteEmptyGroup(id)
      }
      return { deletedIds, failures, remainingIds: members(), groupDeleted: !members().length }
    }
  }
  await page.exposeFunction("designRpc", async (method: string, ...args: unknown[]) => {
    const id = String(args[0])
    if (Object.hasOwn(directoryApi, method)) {
      const action = directoryApi[method as keyof typeof directoryApi]
      return action(args[0] as never)
    }
    if (method === "list") return manager.list()
    if (method === "migrate") return manager.migrate(args[0] as never)
    if (method === "open") {
      subscriptions.add(id)
      return manager.get(id)
    }
    if (method === "close") {
      subscriptions.delete(id)
      return
    }
    if (method === "patchUi") {
      if (rejectComposerFlush && (args[1] as { inputValue?: string }).inputValue === "编辑未保存时保留截图") {
        throw new Error("模拟保存失败")
      }
      return manager.patchUi(id, args[1] as never)
    }
    if (method === "patch") {
      const current = manager.get(id).state
      const patch = (args[1] ?? {}) as Record<string, unknown>
      const meta = args[2] as Record<string, unknown> | undefined
      if (current.canvas || patch.canvas || patch.canvasRun || meta?.canvas || meta?.kind === "canvas") {
        throw new Error("画布文档状态由画布服务维护")
      }
      return manager.patch(id, args[1] as never, args[2] as never)
    }
    if (method === "inspectEditable") return manager.inspectEditable(id)
    if (method === "edit") return manager.edit(id, args[1] as never)
    if (method === "tweak") return manager.tweak(id, args[1] as never)
    if (method === "patchHistory")
      return manager.patchHistory(id, args[1] as "undo" | "redo", Number(args[2]))
    if (method === "previewVisible")
      return manager.previewVisible(id, String(args[1]), Number(args[2]))
    if (method === "setOutputMode") return manager.setOutputMode(id, args[1] as DesignOutputMode)
    if (method === "saveBriefAnswer") return manager.saveBriefAnswer(args[0] as DesignBriefAnswer)
    if (method === "confirmBrief") {
      if (briefConfirmationGate) await briefConfirmationGate
      const confirmation = args[0] as DesignBriefConfirmation
      const current = manager.checkBriefConfirmation(confirmation)
      return manager.start(
        {
          requestId: confirmation.requestId,
          designSessionId: current.id,
          kind: current.state.canvas ? "canvas" : "agent",
          prompt: [current.state.originalPrompt, ...Object.values(current.state.answers)].join("\n")
        },
        false,
        { confirmation }
      )
    }
    if (method === "start") {
      const request = args[0] as DesignRunRequest
      if (interceptStart) return interceptStart(request)
      if (!request.firstTurn || request.kind !== "questions") return manager.start(request)
      const current = manager.get(request.designSessionId)
      return manager.start(request, true, {
        brief: {
          id: request.requestId,
          status: "pending",
          revision: 0,
          prompt: request.prompt,
          userPrompt: request.cleanUserMsg ?? request.prompt,
          canvasRevision: current.state.canvas?.revision,
          files: current.state.attachedFiles ?? undefined
        }
      })
    }
    if (method === "setWorkspace") return manager.setWorkspace(id, `${String(args[1])}/${id}`, undefined, 1)
    if (method === "useRequirementWorkspace") {
      const request = args[0] as DesignRequirementWorkspaceRequest
      const current = manager.get(request.id)
      const destination = requirementDirectory(request.requirementWorkspace)
      if (!destination) return { status: "unconfigured", snapshot: current }
      if (current.activeRunId) return { status: "running", snapshot: current }
      if (destination !== current.workspacePath &&
          (current.state.html || current.state.inputValue || current.state.draftPreview) && !request.confirmation)
        return { status: "confirmation-required", destination, seq: current.seq }
      return { status: "ready", snapshot: manager.setWorkspace(request.id, destination, undefined, 1) }
    }
    if (method === "stop") return manager.stop(id)
    if (method === "retry") return manager.retry(id, String(args[1]))
    if (method === "markRead") return manager.markRead(id, Number(args[1]))
    if (method === "delete") return manager.remove(id)
    if (method === "create") {
      const seed = args[0] as import("../src/shared/managed-design-session").DesignSessionCreateRequest
      if ("workspacePath" in seed) return manager.create(seed as import("../src/shared/managed-design-session").DesignSessionSeed)
      promptSeeds.set(seed.id, structuredClone(seed))
      return manager.create({ ...seed, workspacePath: requirementDirectory(seed.requirementWorkspace) ??
          `${seed.workspaceParentPath ?? "/workspace/design-workspaces"}/${seed.id}`,
        workspacePolicyVersion: 1 })
    }
    if (method === "rename") return manager.rename(args[0] as Parameters<typeof manager.rename>[0])
    if (method === "createImportedCanvas" || method === "createPixsoCanvas") {
      const request = args[0] as Extract<CanvasDomImportCommit, { mode: "new" }>
      const input = args[1] as CanvasDomSource
      const source = method === "createPixsoCanvas" ? "pixso_zip" as const :
        input.type === "url" || input.type === "current-browser" ? "url" as const : "html" as const
      const original = input.type === "html-session" ? manager.get(input.sessionId) : undefined
      const designSystemId = original?.state.selectedDesignSystemId ?? request.designSystemId ?? null
      const id = `ds_canvas_${request.jobId}`
      const canvas = { source, revision: 0 }
      return manager.create({
        id, groupId: request.groupId, initialSettings: request.initialSettings, workspacePath: `${args[2] || "/workspace/design-workspaces"}/${id}`,
        meta: { id, kind: "canvas", title: request.title ?? original?.meta.title ?? "网页导入画布回归", titleOverride: request.title, createdAt: Date.now(), updatedAt: Date.now(),
          canvas, designSystemId: designSystemId ?? undefined },
        state: { ...createDesignState(), canvas, selectedDesignSystemId: designSystemId }
      }, false, { source, revision: 0, baseRevision: null, sha256: "fixture", cursor: 0, tip: 0, previewRevision: null })
    }
    if (method === "commitLocalHtml") {
      const input = args[0] as Pick<DesignSessionCreateRequest, "groupId" | "initialSettings"> & { stageId: string; entryPath: string; workspacePath: string; designSystemId?: string; title?: string }
      const id = `ds_${input.stageId}`
      const html = input.entryPath === "index.html"
        ? "<style>h1{color:rgb(12,34,56)}</style><h1>HTML 导入页面</h1>"
        : `<div id="runtime-page"></div><div data-design-host-runtime="editor">HOST EDITOR</div>
        <p data-design-node="author-id" data-design-bind="copy-title" data-design-preview-theme="violet">用户内容</p>
        <script>
          document.getElementById("runtime-page").textContent=${JSON.stringify(input.entryPath)};
          const pageNode=document.createElement("span");
          pageNode.dataset.designNode="author-script-id";
          pageNode.textContent="用户动态内容";
          document.body.append(pageNode);
        </script>`
      const snapshot = manager.create({
        id, groupId: input.groupId, initialSettings: input.initialSettings, workspacePath: input.workspacePath,
        meta: { id, title: input.title ?? input.entryPath, titleOverride: input.title, kind: "import_html", createdAt: 1, updatedAt: 1 },
        state: { ...createDesignState(), html, generationState: "done", tweaksOn: true,
          selectedDesignSystemId: input.designSystemId ?? null }
      })
      return { success: true, snapshot }
    }
    throw new Error(`Unknown RPC ${method}`)
  })
  const chatWorkspaceCalls: string[] = []
  await page.exposeFunction("recordChatWorkspaceCall", (method: string) => { chatWorkspaceCalls.push(method) })
  await page.exposeFunction("compileDesignJsx", (source: string) => transformSync(source, { loader: "jsx", jsx: "transform" }).code)
  await page.exposeFunction("readFrameFixture", (file: string) => {
    assert.ok(file.startsWith(captureWorkspace + "/"))
    return { success: true, content: readFileSync(file, "utf8") }
  })
  deliver = (change) => {
    void page
      .evaluate(
        (payload) => (window as unknown as { deliver: (event: unknown) => void }).deliver(payload),
        change
      )
      .catch(() => undefined)
  }
  await page.addInitScript("window.__name = (target) => target")
  await page.addInitScript((captureWorkspace) => {
    // Electron's preload belongs to the host, not sandboxed template thumbnails.
    if (window !== window.top) return
    if (!localStorage.getItem("design_browser_seeded")) {
      localStorage.setItem("design_last_session", "ds_browser")
      localStorage.setItem("design_browser_seeded", "1")
    }
    ;(window as unknown as { businessRuns: number }).businessRuns = 0
    window.addEventListener("message", (event) => {
      if (event.data?.type === "test-business-run")
        (window as unknown as { businessRuns: number }).businessRuns++
    })
    const listeners = new Set<(event: unknown) => void>()
    const importListeners = new Set<(event: unknown) => void>()
    const domListeners = new Set<(event: { jobId: string; message: string }) => void>()
    const domReady = (jobId: string) => ({
      status: "ready", jobId, title: "网页画板", width: 900, height: 600,
      preview: Uint8Array.from(atob("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jRMsAAAAASUVORK5CYII="), char => char.charCodeAt(0)),
      diagnostics: [{ code: "fixture", severity: "warning", message: "图片无法加载" }],
      previewKind: "screenshot",
      summary: { editableTexts: 2, images: 1, vectors: 0, frames: 1, shapes: 1, layoutFallbacks: 0,
        rasterizedNodes: 0, placeholders: 1, collapsedWrappers: 2, components: 1, instances: 2, variables: 3, variableBindings: 4 }
    })
    const canvasImport: CanvasImportFixture = {
      mode: "success", navigation: [], interactions: [], picks: 0, stages: [], commits: [],
      cancelled: [], progressListeners: 0, finishes: [], outcomes: [], receipts: new Map(),
      progress: (jobId: string, message: string) => {
        for (const listener of domListeners) listener({ jobId, message })
      }
    }
    window.canvasImport = canvasImport
    const importFixture: ImportFixture = {
      mode: "success", requests: [], pending: null, opened: false, hiddenCount: 0,
      syncedContexts: [], requirementSyncs: [], finished: []
    }
    window.importFixture = importFixture
    const templatePackage = { id: "fixture-template", name: "import.html", entryPath: "index.html", rootDir: "/workspace/template", html: "<h1>HTML 导入页面</h1>", files: ["index.html", "detail.html"], pages: ["index.html", "detail.html"], warnings: [], previewUrl: "about:blank", framework: "html", sourceKind: "html", importedAt: "2026-10-29", totalBytes: 25 }
    const templateFixture = { mode: "success", sources: [] as string[], pending: null as null | ((value: unknown) => void), templatePackage }
    window.templateFixture = templateFixture
    ;(window as unknown as { deliver: (event: unknown) => void }).deliver = (event) => {
      for (const callback of listeners) callback(event)
    }
    const rpc = (method: string, ...args: unknown[]) =>
      (window as unknown as { designRpc: (...args: unknown[]) => Promise<unknown> }).designRpc(
        method,
        ...args
      )
    const groupListeners = new Set<(event: unknown) => void>()
    const progress = new Set<(event: unknown) => void>()
    Object.assign(window, {
      deliverGroups: (event: unknown) => groupListeners.forEach(listener => listener(event)),
      deliverProgress: (event: unknown) => progress.forEach(listener => listener(event))
    })
    const sessions: Record<string, unknown> = Object.fromEntries(
      [
        "listGroups", "createGroup", "setGroupDefaults", "renameGroup", "setGroupPinned", "reorderGroup",
        "promoteSessionToGroup", "setSessionGroup", "setSessionPinned", "reorderSession", "removeGroup",
        "list",
        "inspectEditable",
        "edit",
        "tweak",
        "patchHistory",
        "previewVisible",
        "migrate",
        "open",
        "close",
        "patch",
        "rename",
        "patchUi",
        "start",
        "setOutputMode",
        "saveBriefAnswer",
        "confirmBrief",
        "stop",
        "retry",
        "delete",
        "markRead",
        "create",
        "setWorkspace",
        "useRequirementWorkspace"
      ].map((method) => [method, (...args: unknown[]) => rpc(method, ...args)])
    )
    sessions.onGroupsChanged = (fn: (event: unknown) => void) => {
      groupListeners.add(fn)
      return () => groupListeners.delete(fn)
    }
    sessions.getGroupFlowMap = async (groupId: string) => ({
      groupId,
      revision: "0",
      nodes: [],
      edges: []
    })
    sessions.onGroupDeleteProgress = (fn: (event: unknown) => void) => {
      progress.add(fn)
      return () => progress.delete(fn)
    }
    sessions.onChange = (callback: (event: unknown) => void) => {
      listeners.add(callback)
      return () => listeners.delete(callback)
    }
    ;(window as unknown as { api: unknown }).api = {
      memory: { getEnabled: async () => true, getProjectModeEnabled: async () => true, onChanged: () => () => {} },
      browser: {
        onPanelRequest: () => () => {},
        setBounds: async (_bounds: unknown, visible: boolean) => { if (!visible) importFixture.hiddenCount++ },
        disposeAllForRendererUnload: () => {}
      },
      design: {
        controlImportInteractions: async (action: string) => {
          canvasImport.interactions.push(action)
          return { recording: action === "start", count: 0 }
        },
        sessions,
        stageImportPackage: async ({ requestId, workspacePath, workspaceParentPath }: { requestId: string; workspacePath?: string; workspaceParentPath?: string }) => {
          canvasImport.picks++
          return { success: true, stageId: requestId, label: "fixture.zip", pages: ["index.html", "detail.html"],
            defaultEntryPath: "index.html", defaultTitle: "fixture",
            workspacePath: workspacePath ?? `${workspaceParentPath ?? "/workspace/design-workspaces"}/ds_${requestId}` }
        },
        cancelImportPackage: async () => ({ canceled: true }),
        commitImportPackage: (input: unknown) => rpc("commitLocalHtml", input),
        canvas: {
          attach: async () => ({ status: "ready", attachmentId: "lease", editorEpoch: "epoch", revision: 0 }),
          detach: async () => {},
          flush: async () => {},
          setViewport: async () => ({ applied: true }),
          onStatus: () => () => {},
          onJobProgress: () => () => {},
          cancelJob: async () => {},
          stageImport: async (request: Record<string, unknown>) => {
            canvasImport.figRequest = request
            return null // Cancel the native picker.
          },
          stagePixsoImport: async ({ requestId, file }: CanvasPixsoImportRequest) => {
            if (!file || new TextDecoder().decode(file.bytes) !== "[]") throw new Error("Missing Pixso file bytes")
            return {
              jobId: requestId, fileName: file.name, defaultTitle: "测试 Pixso",
              pages: [{ id: "home", name: "首页" }, { id: "detail", name: "明细" }]
            }
          },
          commitPixsoImport: async (request: CanvasDomImportCommit) => request.mode === "new"
            ? { status: "created", session: await rpc("createPixsoCanvas", request, { type: "local" }, captureWorkspace) }
            : { status: "inserted", revision: request.baseRevision + 1 },
          onDomImportProgress: (listener: (event: { jobId: string; message: string }) => void) => {
            domListeners.add(listener)
            canvasImport.progressListeners = domListeners.size
            return () => { domListeners.delete(listener); canvasImport.progressListeners = domListeners.size }
          },
          stageDomImport: async (request: typeof canvasImport.stages[number]) => {
            canvasImport.stages.push(request)
            const { requestId } = request
            if (canvasImport.mode === "login" && request.source.type === "current-browser" && !request.source.allowRestrictedPage)
              return { status: "needs_user_action", error: "请先完成登录" }
            if (canvasImport.mode === "waiting") {
              canvasImport.progress(requestId, "正在抓取测试网页")
              return new Promise(resolve => { canvasImport.finishes.push(() => resolve(domReady(requestId))) })
            }
            if (request.split) return { ...domReady(requestId), boards: [
              { kind: "page", id: "page", name: "页面 " + canvasImport.stages.length, width: 900, height: 600,
                preview: domReady(requestId).preview, signature: requestId },
              { kind: "dialog", id: "dialog", name: "新增用户弹窗", width: 200, height: 200, signature: "dialog",
                initiallySelected: false }
            ] }
            return domReady(requestId)
          },
          commitDomImport: async (request: CanvasDomImportCommit) => {
            canvasImport.commits.push(request)
            const receipt = canvasImport.receipts.get(request.commandId)
            if (receipt) return receipt
            const outcome = canvasImport.outcomes.shift()
            if (outcome === "conflict" || outcome === "busy") return { status: outcome, revision: 3 }
            const staged = canvasImport.stages.find(stage => stage.requestId === request.jobId)!
            const result = request.mode === "new"
              ? { status: "created", session: await rpc("createImportedCanvas", request, staged.source, staged.workspaceParentPath) }
              : { status: "inserted", revision: request.baseRevision + 1 }
            canvasImport.receipts.set(request.commandId, result)
            if (outcome === "lost")
              throw new Error("Error invoking remote method 'design:canvas-commit-dom-import': Error: 提交响应中断")
            return result
          },
          cancelDomImport: async ({ jobId }: { jobId: string }) => {
            canvasImport.cancelled.push(jobId)
          }
        },
        listImportedTemplates: async () => [],
        importTemplate: async (source: string) => {
          templateFixture.sources.push(source)
          if (templateFixture.mode === "error") return { error: "模板导入失败" }
          if (templateFixture.mode === "delayed") return new Promise((resolve) => { templateFixture.pending = resolve })
          return { template: templatePackage }
        },
        readTemplate: async ({ entryPath }: { entryPath: string }) => ({ template: { ...templatePackage, entryPath } }),
        listSystems: async () => [
          {
            id: "neutral-modern",
            name: "Neutral Modern",
            path: "/systems/neutral",
            category: "Core"
          },
          { id: "wealth", name: "财富管理", path: "/systems/wealth", category: "Core" }
        ],
        readSystem: async (id: string) => ({
          success: true,
          system: { id, name: id === "wealth" ? "财富管理" : "Neutral Modern", path: `/systems/${id}`, category: "Core" },
          content: `# ${id}`
        }),
        onSystemExtractionProgress: () => () => {},
        listTemplates: async () =>
          Array.from({ length: 5 }, (_, i) => ({
            name: `模板 ${i + 1}`,
            description: `模板说明 ${i + 1}`,
            path: `/templates/${i + 1}`,
            previewPath: `/templates/${i + 1}.html`,
            previewHtml: `<h1>模板内容 ${i + 1}</h1>`
          })),
        readRequirementDesignPage: async ({ sessionId }: { sessionId: string }) => ({
          success: true, pages: [{
            pageKey: "workspace-page", title: "来源页面", state: "ready", snapshotToken: "token",
            selector: { kind: "html", sessionId, variationId: null }, generationScope: "full"
          }]
        }),
        storeHtml: async () => ({ ok: true }),
        getArtifactPackageInfo: async () => ({ success: true, filePath: "/workspace/design.html", relatedFileCount: 0 }),
        saveArtifact: async (id: string) => ({ success: true, filePath: `/workspace/${id}.html` }),
        saveArtifactFile: async (filePath: string) => importFixture.mode === "save-fail"
          ? { success: false, error: "磁盘写入失败" } : { success: true, filePath },
        prepareUrlImportForEditing: async (_requestId: string, sessionId: string) => ({
          success: true, artifactPath: `/workspace/.cmb-design/${sessionId}_design-main/index.html`
        }),
        cancelUrlImport: async (requestId: string) => {
          importFixture.pending?.({ success: false, requestId, status: "cancelled", warnings: [] })
          importFixture.pending = null
          return true
        },
        finishUrlImport: async (requestId: string, keep: boolean) => {
          importFixture.finished.push({ requestId, keep })
          return importFixture.mode !== "finish-fail"
        },
        commitUrlImport: async (requestId: string, input: { mode: string; seed?: object; groupId?: string; initialSettings?: unknown; sessionId: string; attachment?: unknown }) => {
          if (importFixture.mode === "finish-fail") throw new Error("页面还原任务已过期")
          const snapshot = input.mode === "create" ? await rpc("create", { ...input.seed, groupId: input.groupId, initialSettings: input.initialSettings })
            : await rpc("patch", input.sessionId, {
                attachedFiles: [
                  ...((await rpc("open", input.sessionId) as DesignSessionSnapshot).state.attachedFiles ?? []),
                  input.attachment
                ]
              })
          importFixture.finished.push({ requestId, keep: true })
          return snapshot
        },
        onUrlImportProgress: (callback: (event: unknown) => void) => {
          importListeners.add(callback)
          return () => importListeners.delete(callback)
        },
        openImportBrowser: async (url: string) => {
          canvasImport.navigation.push(url)
          importFixture.opened = true
          return importFixture.mode === "open-fail" ? { success: false, error: "打开失败测试" } : { success: true }
        },
        importFromUrl: async (request: import("../src/shared/design-url-import").DesignImportStartRequest) => {
          importFixture.requests.push(request)
          if (importFixture.mode === "login" && !request.allowRestrictedPage) return { success: false, requestId: request.requestId,
            status: "needs_user_action", warnings: [], finalUrl: "https://example.com/design", error: "请先完成登录" }
          if (importFixture.mode === "waiting") {
            for (const callback of importListeners) callback({ requestId: request.requestId, stage: "waiting_render", message: "等待测试页面渲染" })
            return new Promise((resolve) => { importFixture.pending = resolve })
          }
          return {
          success: true,
          requestId: request.requestId,
          status: "completed",
          warnings: [],
          designSessionId: request.sessionId ? undefined : `ds_${request.requestId}`,
          workspacePath: request.sessionId ? "/workspace" :
            `${request.workspaceParentPath ?? "/workspace/design-workspaces"}/ds_${request.requestId}`,
          artifactPath: `/workspace/capture/${request.requestId}/index.html`,
          finalUrl: "https://example.com/design",
          title: "链接导入",
          html: "<h1>链接页面</h1>"
          }
        },
        syncContextFiles: async (input: { workspacePath: string; designSessionId: string; kind: string; files: Array<{ filename: string; sourcePath?: string; content?: string }> }) => {
          if (window.designSyncFailure) return { success: false, error: "模拟上下文同步失败" }
          if (window.pauseDesignSync) await new Promise<void>((resolve) => { window.releaseDesignSync = resolve })
          importFixture.syncedContexts.push(input)
          const dirPath = `${input.workspacePath}/context/${input.designSessionId}/${input.kind}`
          return { success: true, dirPath, files: input.files.map(file => ({
            filename: file.filename, sourcePath: file.sourcePath, targetPath: `${dirPath}/${file.filename}`
          })) }
        },
        transferDraftAttachments: async () => ({ success: true })
      },
      skills: {
        list: async () => [{ name: "草稿技能", description: "完整草稿回归", path: "/skills/draft/SKILL.md", source: "user" }],
        read: async () => ({ success: true, content: "保留已有页面结构并结合附件修改" }),
        listPlugins: async () => [], getDisabled: async () => []
      },
      models: {
        list: async () => [
          { id: "builtin:test", name: "内置测试模型", model: "builtin-test", available: true },
          { id: "custom:test", name: "Test", model: "test", available: true },
          { id: "custom:draft", name: "草稿模型", model: "draft", available: true, selectable: true, inputModalities: ["text", "image"] }
        ]
      },
      workspace: {
        readFilePreview: async ({ source }: { source: { threadId: string; filePath: string; workspacePathKind: string } }) => {
          if (source.threadId !== "req-thread" || source.workspacePathKind !== "absolute" ||
              !source.filePath.startsWith("/workspace/requirement-shared/prd/")) throw new Error("需求工作目录不匹配")
          if (!source.filePath.endsWith("/a.md")) return { success: false, errorCode: "workspace-unavailable" }
          return { success: true, content: "# PRD", size: 5, contentBytes: 5, hasMore: false }
        },
        get: async () => { await (window as unknown as { recordChatWorkspaceCall: (method: string) => Promise<void> }).recordChatWorkspaceCall("get"); throw new Error("Design must not read the Chat workspace") },
        select: async () => { await (window as unknown as { recordChatWorkspaceCall: (method: string) => Promise<void> }).recordChatWorkspaceCall("select"); throw new Error("Design must not open the Chat workspace picker") },
        set: async () => { await (window as unknown as { recordChatWorkspaceCall: (method: string) => Promise<void> }).recordChatWorkspaceCall("set"); throw new Error("Design must not write the Chat workspace") }
      },
      requirements: {
        list: async () => [],
        getWorkDir: async () => "/workspace/previous-requirements",
        selectWorkDir: async () => ({ success: true, workDir: "/workspace/manual-requirements" }),
        updateFunctionHtml: async (payload: unknown) => {
          importFixture.requirementSyncs.push(payload)
          return { success: true }
        }
      },
      file: {
        reservedJobs: new Map(),
        acceptedAttachmentIds: new Set(),
        reserveJobs: async (scope: any, items: any[]) => {
          const tickets = items.map((item) => {
            const ticket = {
              token: `fixture-file-job-${item.attachmentId}-${item.attempt}`,
              attachmentId: item.attachmentId,
              attempt: item.attempt
            }
            window.api.file.reservedJobs.set(ticket.token, { item, scope })
            return ticket
          })
          return tickets
        },
        activateJob: async () => {},
        runJob: async (ticket: any) => {
          const record = window.api.file.reservedJobs.get(ticket.token)
          if (!record) throw new Error("文件任务已失效")
          const source = record.item.source
          const filePath = source.kind === "selected" || source.kind === "workspace"
            ? source.filePath
            : source.filename
          const filename = filePath.split("/").at(-1) || "requirement.md"
          const attachmentScope = record.scope.kind === "design-draft" ? "design-draft" : "design"
          if (/\.(?:png|jpe?g|webp)$/i.test(filePath)) {
            if (filePath.endsWith("/delayed.png"))
              await new Promise<void>((resolve) => { window.releaseDesignImage = resolve })
            const base64 = "UklGRhIAAABXRUJQVlA4TAUAAAAvAAAAAAA="
            return {
              attachmentId: ticket.attachmentId,
              attachmentScope,
              filename,
              filePath,
              content: "",
              mimeType: "image/webp",
              size: 32,
              truncated: false,
              image: {
                id: "img-" + ticket.attachmentId,
                filename,
                mimeType: "image/webp",
                width: 1,
                height: 1,
                byteLength: 32,
                previewUrl: "data:image/webp;base64," + base64
              }
            }
          }
          return {
            attachmentId: ticket.attachmentId,
            attachmentScope,
            filename,
            filePath,
            content: "需求附件内容",
            mimeType: "text/markdown",
            size: 20,
            truncated: false
          }
        },
        cancelJob: async (ticket: any) => { window.api.file.reservedJobs.delete(ticket.token) },
        acceptJob: async (ticket: any) => { window.api.file.acceptedAttachmentIds.add(ticket.attachmentId) },
        acceptJobs: async (tickets: any[]) => {
          for (const ticket of tickets) window.api.file.acceptedAttachmentIds.add(ticket.attachmentId)
        },
        acceptedJobIds: async (_scope: any, tickets: any[]) =>
          tickets.filter((ticket) => window.api.file.acceptedAttachmentIds.has(ticket.attachmentId)).map((ticket) => ticket.attachmentId),
        forgetAcceptedJobs: async (_scope: any, tickets: any[]) => {
          for (const ticket of tickets) window.api.file.acceptedAttachmentIds.delete(ticket.attachmentId)
        },
        allocateDraft: async (_scope: any, files: any[]) => files,
        releaseDraftText: async () => {},
        forgetClipboardImage: () => {},
        clipboardImage: async () => null,
        readClipboardImage: async () => new ArrayBuffer(0),
        selectDirectory: async () => ({ canceled: false, filePaths: ["/workspace/selected"] }),
        parseSelectedImage: async ({ filePath }: { filePath: string }) => {
          const fixture = window as unknown as { releaseDesignImage?: () => void }
          if (filePath.endsWith("/delayed.png")) await new Promise<void>((resolve) => { fixture.releaseDesignImage = resolve })
          const base64 = "UklGRhIAAABXRUJQVlA4TAUAAAAvAAAAAAA="
          return { success: true, image: { filename: filePath.split("/").at(-1),
            base64, mimeType: "image/webp", previewUrl: `data:image/webp;base64,${base64}`,
            width: 1, height: 1, size: 32 } }
        },
        parseSelectedDocument: async () => ({
          success: true,
          attachment: {
            filename: "requirement.md",
            filePath: "/workspace/requirement.md",
            content: "需求附件内容",
            mimeType: "text/markdown",
            size: 20,
            truncated: false
          }
        }),
        selectCode: async () => ({ canceled: false, filePaths: ["/workspace/import.html"] }),
        select: async () => ({
          canceled: false,
          files: (window as unknown as { designAttachmentBatch?: Array<{ filePath: string; grant: string }> }).designAttachmentBatch ?? [
            {
              filename: "requirement.md",
              filePath: "/workspace/requirement.md",
              grant: "test-grant",
              content: "需求附件内容",
              mimeType: "text/markdown",
              size: 20,
              truncated: false
            }
          ]
        }),
        readText: async (path: string) =>
          path === "/workspace/requirement-shared/prd/a.md"
            ? { success: false, errorCode: "PROTECTED" }
            : path.startsWith(captureWorkspace + "/")
            ? (window as unknown as { readFrameFixture: (file: string) => Promise<unknown> }).readFrameFixture(path)
            : path.endsWith(".css")
            ? { success: true, content: "h1{color:rgb(12,34,56)}" }
            : {
                success: true,
                filename: "import.html",
                content:
                  '<html><head><link rel="stylesheet" href="./import.css"></head><body><h1>HTML 导入页面</h1></body></html>'
              },
        readDataUrl: async () => ({ success: false })
      }
    }
  }, captureWorkspace)
  await page.goto(`http://127.0.0.1:${address.port}`)
  assert.deepEqual(await page.evaluate(() => window.designSessionDefaults()), {
    pendingUserInput: null,
    pendingUserInputs: [],
    readOnlyTurns: []
  })
  await page.evaluate(() => localStorage.setItem("design_session_v2_restore_defaults", JSON.stringify({
    chatTabs: [{ id: "tab-restore", label: "恢复" }],
    activeTabId: "tab-restore",
    tabStates: {
      "tab-restore": {
        messages: [], html: "", variations: [], activeVariationId: null, selectedModelId: null,
        tweaksOn: false, zoom: 100, comments: [], codeContext: null, designLink: null,
        rightTab: "design", readOnlyTurns: [{
          runId: "turn-1", prompt: "只读检查", answer: "已完成", createdAt: 1, artifactRevision: 0
        }]
      }
    }
  })))
  assert.deepEqual(await page.evaluate(() => {
    const state = Object.values(window.designSessionRestore("restore_defaults").tabStates)[0]
    return { pendingUserInput: state.pendingUserInput, pendingUserInputs: state.pendingUserInputs, readOnlyTurns: state.readOnlyTurns }
  }), {
    pendingUserInput: null,
    pendingUserInputs: [],
    readOnlyTurns: [{
      runId: "turn-1", prompt: "只读检查", answer: "已完成", createdAt: 1, artifactRevision: 0
    }]
  })
  const sidebar = page.getByRole("complementary", { name: "设计侧栏" })
  const draft = page.getByTestId("design-draft")
  const row = (id: string) => sidebar.locator(`[data-design-session-id="${id}"] [data-design-row]`)
  page.on("dialog", dialog => {
    if (dialog.type() !== "confirm" || !dialog.message().includes("确认替换草稿")) {
      errors.push("Unexpected native dialog: " + dialog.message())
      void dialog.dismiss()
    } else void dialog.accept()
  })
  const openRow = async (id: string) => {
    await row(id).click()
    await row(id).and(page.locator('[aria-current="true"]')).waitFor()
    await draft.waitFor({ state: "hidden" })
    await page.locator('[data-testid="design-workspace"][data-layout]').waitFor()
    const header = page.locator("header").first()
    assert.equal(await header.getByRole("button", { name: /^重命名设计稿：/ }).count(), 0)
    assert.doesNotMatch(await header.locator(":scope > div").first().innerText(), /\/\s*$/)
  }
  const reloadSession = async () => {
    const id = await page.evaluate(() => localStorage.getItem("design_last_session"))
    assert.ok(id)
    await page.reload()
    await draft.or(row(id).and(page.locator('[aria-current="true"]'))).waitFor()
    if (await draft.isVisible()) await openRow(id)
  }
  const startDraft = async () => {
    const previous = (await draft.isVisible()) ? await draft.elementHandle() : null
    await sidebar.getByRole("button", { name: "新建设计", exact: true }).click()
    if (previous) await previous.waitForElementState("hidden")
    await draft.waitFor()
  }
  const uploadDraftRequirement = async () => {
    await page.getByRole("button", { name: "设计设置", exact: true }).click()
    await page.getByRole("button", { name: "上传需求文件", exact: true }).click()
    await draft.getByText("requirement.md", { exact: true }).waitFor()
    await page.keyboard.press("Escape")
  }
  const composerMenu = async (name: string) => {
    await page.getByRole("button", { name: "更多上传选项", exact: true }).click()
    await page.getByRole("menuitem", { name, exact: true }).click()
  }
  const canvasMenu = async (name: string) => {
    await page.locator("header").getByRole("button", { name: "导入", exact: true }).click()
    await page.getByRole("menuitem", { name, exact: true }).click()
  }
  const verifyWelcome = async () => {
    await draft.waitFor()
    const count = manager.list().length
    assert.equal(count, 1, "only the pre-existing idle design is stored")
    const actions = draft.getByRole("group", { name: "设计开始方式" })
    const labels = () => actions.getByRole("button").allTextContents()
    const html = ["导入 .fig", "导入 Pixso", "选择模板", "从网页导入", "导入 HTML / ZIP", "关联代码"]
    assert.deepEqual(await labels(), html)
    assert.equal(await sidebar.getByRole("button", { name: "新建空白画布", exact: true }).isEnabled(), true)
    await actions.getByRole("button", { name: "导入 .fig", exact: true }).click()
    await page.waitForFunction(() => !!window.canvasImport.figRequest)
    await page.evaluate(() => { window.canvasImport.figRequest = undefined })
    await actions.getByRole("button", { name: "导入 Pixso", exact: true }).click()
    await page.getByRole("dialog", { name: "导入 Pixso 到新画布" }).waitFor()
    await page.keyboard.press("Escape")
    await page.getByRole("dialog").waitFor({ state: "detached" })
    const area = draft.locator("textarea")
    const center = (await page.getByTestId("design-workspace").boundingBox())!
    const box = (await area.boundingBox())!
    assert.ok(Math.abs(box.x + box.width / 2 - center.x - center.width / 2) < 20)
    await area.fill("保持欢迎页输入")
    await draft.getByRole("button", { name: "添加附件", exact: true }).click()
    const file = draft.getByText("requirement.md", { exact: true })
    await file.waitFor()
    const draftHeader = page.locator("header").first()
    assert.equal(await draftHeader.getByRole("button", { name: "导入", exact: true }).count(), 0)
    assert.equal(await draftHeader.getByRole("button", { name: "设计资源", exact: true }).count(), 0)
    assert.equal(await draftHeader.getByRole("button", { name: "设计系统库", exact: true }).count(), 0)
    await page.getByRole("button", { name: "更多上传选项", exact: true }).click()
    for (const name of [/Figma \.fig/, /Pixso/]) {
      assert.equal(await page.getByRole("menuitem", { name }).isEnabled(), true)
    }
    await page.keyboard.press("Escape")
    await page.getByRole("menu").waitFor({ state: "detached" })
    await draft.getByRole("button", { name: "矢量图", exact: true }).click()
    assert.deepEqual(await labels(), ["导入 .fig", "导入 Pixso", "从网页导入画板", "HTML / ZIP 转画板"])
    await actions.getByRole("button", { name: "导入 .fig", exact: true }).click()
    await page.waitForFunction(() => !!window.canvasImport.figRequest)
    await actions.getByRole("button", { name: "导入 Pixso", exact: true }).click()
    await page.getByRole("dialog", { name: "导入 Pixso 到新画布" }).waitFor()
    await page.keyboard.press("Escape")
    await page.getByRole("dialog").waitFor({ state: "detached" })
    await file.waitFor()
    await draft.getByRole("button", { name: "HTML", exact: true }).click()
    assert.deepEqual(await labels(), html)
    assert.equal(await area.inputValue(), "保持欢迎页输入")
    await file.waitFor()
    assert.equal(manager.list().length, count)
    assert.equal(requests.length, 0)
  }
  const verifyScreenshotComposer = async () => {
    const sessionId = "ds_browser"
    const input = page.locator("textarea").first()
    const send = page.getByRole("button", { name: "▶ 发送", exact: true })
    const upload = page.getByRole("button", { name: "添加附件", exact: true })
    const composer = page.locator(".design-composer-box")
    const attachmentChip = (filename: string) => composer.getByText(filename, { exact: true })
    await openRow(sessionId)
    assert.equal((await page.locator("header").first().locator(":scope > div").first().innerText()).trim(), "")
    const selectBatch = (paths: string[]) => page.evaluate((files) => {
      window.designAttachmentBatch = files.map((filePath) => ({ filePath, grant: "test-grant" }))
    }, paths)
    const selectScreenshot = async (paths: string[]) => {
      await selectBatch(paths)
      await upload.click()
    }
    await input.waitFor()
    await selectScreenshot(["/workspace/delayed.png"])
    await page.waitForFunction(() => typeof window.releaseDesignImage === "function")
    await input.fill("解析中不能发送")
    assert.equal(await send.isDisabled(), true)
    await sidebar.getByRole("button", { name: "新建设计", exact: true }).click()
    await page.getByText("正在读取附件，请稍候", { exact: true }).waitFor()
    assert.equal(requests.length, 0)
    assert.equal(await input.inputValue(), "解析中不能发送")
    await page.evaluate(() => window.releaseDesignImage!())
    await attachmentChip("delayed.png").waitFor()
    const delayedImage = manager.get(sessionId).state.attachedFiles?.find(file => file.filename === "delayed.png")
    assert.equal(delayedImage?.image?.mimeType, "image/webp")
    assert.equal(manager.get(sessionId).state.attachedImage, null)

    await selectBatch(["/workspace/requirement.md", "/workspace/mixed.png"])
    await upload.click()
    await attachmentChip("requirement.md").waitFor()
    await selectScreenshot(["/workspace/mixed.png"])
    await attachmentChip("mixed.png").waitFor()
    const firstDocument = manager.get(sessionId).state.attachedFiles?.[0]
    assert.ok(firstDocument, "the mixed batch retains its document")
    const docs = [1, 2, 3].map((number) => ({
      ...firstDocument,
      attachmentId: `limit-${number}`,
      draftJobId: undefined,
      draftJobAttempt: undefined,
      filename: `limit-${number}.md`,
      filePath: `/workspace/limit-${number}.md`
    }))
    manager.patch(sessionId, { attachedFiles: docs, attachedImage: null })
    await page.getByText("limit-3.md", { exact: true }).waitFor()
    await attachmentChip("mixed.png").waitFor({ state: "detached" })
    await selectScreenshot(["/workspace/skipped.md", "/workspace/replacement.png", "/workspace/extra.jpg"])
    await attachmentChip("skipped.md").waitFor()
    await attachmentChip("replacement.png").waitFor()
    await attachmentChip("extra.jpg").waitFor()
    const retainedFiles = manager.get(sessionId).state.attachedFiles ?? []
    assert.equal(retainedFiles.length, 6)
    assert.deepEqual(retainedFiles.slice(0, 3).map(file => file.filename), docs.map(file => file.filename),
      "existing document limit entries are retained when image jobs are added")
    assert.equal(retainedFiles.filter(file => file.image).length, 2)
    const pendingImageIds = retainedFiles.flatMap(file => file.image ? [file.image.id] : [])
    await send.click()
    await page.getByText("当前模型不支持图片输入", { exact: false }).waitFor()
    assert.equal(await input.inputValue(), "解析中不能发送")
    assert.equal(requests.length, 0)
    assert.equal(manager.get(sessionId).state.attachedFiles?.length, 6)

    await page.getByRole("button", { name: "内置测试模型", exact: true }).click()
    await page.getByRole("button", { name: "草稿模型（支持图片）", exact: true }).click()
    rejectComposerFlush = true
    await input.fill("编辑未保存时保留截图")
    await send.click()
    await page.getByText(/(?:启动设计失败|保存设计失败).*模拟保存失败/).waitFor()
    rejectComposerFlush = false
    assert.equal(await input.inputValue(), "编辑未保存时保留截图")
    await attachmentChip("replacement.png").waitFor()
    assert.equal(requests.length, 0)

    await input.fill("同步失败时保留截图")
    await page.evaluate(() => { window.designSyncFailure = true })
    await send.click()
    await page.getByText("模拟上下文同步失败", { exact: true }).waitFor()
    assert.equal(await input.inputValue(), "同步失败时保留截图")
    await attachmentChip("replacement.png").waitFor()
    assert.equal(requests.length, 0)
    assert.equal(manager.get(sessionId).state.messages.length, 0)

    await page.evaluate(() => {
      delete window.designSyncFailure
      window.pauseDesignSync = true
    })
    await send.click()
    await page.waitForFunction(() => typeof window.releaseDesignSync === "function")
    await startDraft()
    await openRow(sessionId)
    await input.waitFor()
    await page.evaluate(async () => {
      delete window.pauseDesignSync
      window.releaseDesignSync!()
      await new Promise<void>((resolve) => requestAnimationFrame(() => resolve()))
    })
    assert.equal(requests.length, 0)
    assert.equal(await input.inputValue(), "同步失败时保留截图")
    await attachmentChip("replacement.png").waitFor()

    await send.click()
    await page.getByRole("button", { name: "跳过并生成", exact: true }).waitFor()
    assert.equal(requests.length, 1)
    assert.equal(requests[0].kind, "questions")
    assert.match(requests[0].prompt, /需求附件内容/)
    assert.deepEqual(requests[0].attachmentImageIds, pendingImageIds)
    assert.equal(requests[0].modelId, "custom:draft")
    assert.equal(manager.get(sessionId).state.messages.filter((message) => message.role === "user").length, 1)
    assert.equal(manager.get(sessionId).state.attachedImage, null)
    assert.equal(manager.get(sessionId).state.attachedFiles, null)
    await attachmentChip("replacement.png").waitFor({ state: "detached" })
    assert.equal(await input.inputValue(), "")
    emitters[0]({ type: "error", error: "截图回归结束" })
    completions[0]()
    console.log("PASS: mixed screenshot uploads, draft preservation, and atomic vision send")
  }
  const verifyCapturedFrames = async () => {
    const id = "ds_captured_frame"
    const directory = resolve(captureWorkspace, ".cmb-design", id + "_design-main")
    const artifactPath = resolve(directory, "index.html")
    const html = '<!doctype html><html><head></head><body><h1>外层内容</h1><iframe id="frame-one" data-design-capture-frame="f_1" src="frames/f_1.html" style="width:480px;height:380px;border:8px solid red"></iframe></body></html>'
    mkdirSync(resolve(directory, "frames"), { recursive: true })
    writeFileSync(artifactPath, html)
    writeFileSync(resolve(directory, "frames/f_1.html"), '<!doctype html><html><head></head><body><iframe id="frame-two" data-design-capture-frame="f_2" src="../frames/f_2.html" style="width:400px;height:300px;border:4px solid blue;transform:scale(.9);transform-origin:top left"></iframe></body></html>')
    writeFileSync(resolve(directory, "frames/f_2.html"), '<!doctype html><html><head><style>body{min-height:600px}article{height:58px;padding:8px;background:#eee;margin-bottom:5px}#free{position:absolute;top:180px;left:20px}</style></head><body><article id="first">子页面一</article><article id="second">子页面二</article><button id="free">自由移动</button><img width="8" height="8" src="data:image/svg+xml,%3Csvg xmlns=%27http://www.w3.org/2000/svg%27 width=%278%27 height=%278%27%3E%3Crect width=%278%27 height=%278%27/%3E%3C/svg%3E"></body></html>')
    manager.create({
      id, meta: { id, title: id, createdAt: 1, updatedAt: 1 }, workspacePath: captureWorkspace,
      state: { ...createDesignState(), html, artifactPath, activeMode: "edit", tweaksOn: true, generationState: "done",
        sourceInfo: { kind: "import_url", label: "嵌套页面" }, selectedModelId: "builtin:test" }
    })
    await page.evaluate((value) => localStorage.setItem("design_last_session", value), id)
    await reloadSession()
    await page.locator("header").getByText("网页来源", { exact: true }).waitFor()
    const nested = page.frameLocator("iframe").frameLocator("#frame-one").frameLocator("#frame-two")
    await nested.locator('[data-design-editor-mode="edit"]').waitFor({ state: "attached" })
    const rootFrame = page.locator('iframe[title="Design Preview"]')
    const revision = async () => Number(await page.frameLocator('iframe[title="Design Preview"]').locator("html").getAttribute("data-design-artifact-revision"))
    const waitForRevision = (expected: number) => page.waitForFunction((target) => {
      const root = document.querySelector<HTMLIFrameElement>('iframe[title="Design Preview"]')!
      return root.contentDocument?.documentElement.dataset.designArtifactRevision === String(target)
    }, expected)
    const saved = await rootFrame.evaluateHandle((frame) => {
      const root = (frame as HTMLIFrameElement).contentDocument!
      const child = root.querySelector<HTMLIFrameElement>("#frame-one")!.contentDocument!
      const nested = child.querySelector<HTMLIFrameElement>("#frame-two")!.contentDocument!
      nested.defaultView!.scrollTo(0, 6)
      return { root, child, nested, first: nested.querySelector("#first")!, asset: nested.images[0].src }
    })
    const checkLive = async () => {
      const state = await rootFrame.evaluate(async (frame, old) => {
        await new Promise(requestAnimationFrame)
        const root = (frame as HTMLIFrameElement).contentDocument
        const child = root?.querySelector<HTMLIFrameElement>("#frame-one")?.contentDocument
        const nested = child?.querySelector<HTMLIFrameElement>("#frame-two")?.contentDocument
        return {
          root: root === old.root, child: child === old.child, nested: nested === old.nested,
          first: nested?.querySelector("#first") === old.first, scrollY: nested?.defaultView?.scrollY,
          asset: nested?.images[0].src === old.asset && (await fetch(old.asset)).ok
        }
      }, saved)
      assert.deepEqual(state, { root: true, child: true, nested: true, first: true, scrollY: 6, asset: true })
    }
    let expected = await revision()
    await nested.locator("#first").dblclick()
    const input = nested.getByRole("textbox", { name: "编辑文字" })
    await input.fill("子页面直接修改")
    await input.press("Enter")
    await nested.locator("#first").filter({ hasText: "子页面直接修改" }).waitFor()
    await waitForRevision(++expected)
    await checkLive()
    await page.getByRole("button", { name: "移动", exact: true }).click()
    await nested.locator('[data-design-editor-mode="move"]').waitFor({ state: "attached" })
    const first = (await nested.locator("#first").boundingBox())!
    const second = (await nested.locator("#second").boundingBox())!
    const beforePlacement = browserValidatedEdits.length
    await page.mouse.move(second.x + 20, second.y + 20)
    await page.mouse.down()
    await page.mouse.move(first.x + 20, first.y + 2, { steps: 8 })
    await page.mouse.up()
    await waitForRevision(++expected)
    await checkLive()
    assert.equal(await nested.locator("#second + #first").count(), 1)
    await page.getByTitle("撤销局部修改").click()
    await waitForRevision(++expected)
    await nested.locator("#first + #second").waitFor()
    await checkLive()
    await page.getByTitle("重做局部修改").click()
    await waitForRevision(++expected)
    await nested.locator("#second + #first").waitFor()
    await checkLive()
    const free = (await nested.locator("#free").boundingBox())!
    await page.mouse.move(free.x + 10, free.y + 10)
    await page.mouse.down()
    await page.mouse.move(free.x + 50, free.y + 24, { steps: 8 })
    await page.mouse.up()
    await waitForRevision(++expected)
    await checkLive()
    assert.equal(browserValidatedEdits.length, beforePlacement, "iframe placement uses source validation")
    const translate = await nested.locator("#free").evaluate((el) => getComputedStyle(el).translate)
    assert.notEqual(translate, "none")
    await saved.dispose()
    await reloadSession()
    await nested.locator("#second + #first").filter({ hasText: "子页面直接修改" }).waitFor()
    assert.equal(await nested.locator("#free").evaluate((el) => getComputedStyle(el).translate), translate)

    const applyAnnotation = async (index: number, text: string) => {
      await page.getByRole("button", { name: "■ 停止", exact: true }).waitFor()
      const { patch, prompt } = requests[index]
      const state = manager.get(id).state
      assert.ok(patch?.targets.length)
      assert.ok(patch.targets.every(({ nodeId }) => nodeId?.startsWith("f_2:")))
      const result = await executeDesignArtifactPatch({
        html: state.html, artifactPath, capturePath: artifactPath, workspacePath: captureWorkspace,
        artifactRevision: state.artifactRevision ?? 0, request: patch, instruction: prompt,
        tweaks: state.tweaks ?? null, signal: new AbortController().signal, status: () => {},
        validate: async (_candidate, scope) => {
          assert.equal(scope.frameId, "f_2")
          assert.ok(scope.artifactPath?.endsWith(".html"))
          return []
        },
        complete: async (messages) => {
          const context = JSON.parse(messages[1].content)
          const [target] = context.targets
          assert.match(target.html, /id="first"/)
          return { content: JSON.stringify({
            protocol: "design-patch/1", contextId: context.contextId, baseArtifactRevision: context.baseArtifactRevision,
            summary: "更新嵌入页面文案", operations: [
              { op: "set_text", targetId: target.targetId, expectedHash: target.hash, text }
            ]
          }) }
        }
      })
      assert.equal(result.kind, "patch")
      if (result.kind !== "patch") throw new Error("嵌入页面补丁未应用")
      const candidate = result.candidate
      emitters[index]({ type: "done", html: candidate.html, artifactPath, tweaks: candidate.tweaks,
        patchResult: candidate })
      completions[index]()
      await nested.getByText(text, { exact: true }).waitFor()
      await page.frameLocator("iframe").getByText("外层内容", { exact: true }).waitFor()
    }
    await page.getByRole("button", { name: "注释", exact: true }).click()
    await nested.locator("#first").click()
    await page.getByPlaceholder("输入批注内容… (Shift+Enter 换行)").fill("修改嵌入页面文案")
    const commentIndex = requests.length
    await page.getByRole("button", { name: "发送 →", exact: true }).click()
    await applyAnnotation(commentIndex, "评论已应用")
    await page.getByRole("button", { name: "绘制", exact: true }).click()
    const rect = (await nested.locator("#first").boundingBox())!
    await page.mouse.move(rect.x + 12, rect.y + 12)
    await page.mouse.down()
    await page.mouse.move(rect.x + 80, rect.y + 25, { steps: 8 })
    await page.mouse.up()
    const drawIndex = requests.length
    await page.getByTitle("发送绘制标记", { exact: true }).click()
    await applyAnnotation(drawIndex, "绘制已应用")
    console.log("PASS: nested capture supports text edit, moving, undo/redo, reload, comment and draw")
  }
  const verifyPromptClarification = async () => {
    const chat = page.getByRole("region", { name: "设计对话", exact: true })
    const canvas = page.getByRole("region", { name: "设计页面", exact: true })
    const workspace = page.getByTestId("design-workspace")
    const waiting = page.getByTestId("design-generation-waiting")
    const input = chat.locator(".design-composer-box textarea")
    const output = chat.getByRole("group", { name: "输出格式" })
    const selectOutput = async (name: string) => {
      await output.getByRole("button", { name, exact: true }).click()
      await output.getByRole("button", { name, exact: true, pressed: true }).waitFor()
    }
    const confirm = chat.getByRole("button", { name: "确认并生成", exact: true })
    const skip = chat.getByRole("button", { name: "跳过并生成", exact: true })
    const answer = chat.getByPlaceholder("输入你的回答...", { exact: true })
    const send = chat.getByRole("button", { name: "▶ 发送", exact: true })

    const newDesign = async (uploadRequirement = false) => {
      const count = manager.list().length
      await startDraft()
      if (uploadRequirement) await uploadDraftRequirement()
      await input.waitFor()
      assert.equal(manager.list().length, count)
    }
    const selectSkill = async () => {
      await input.fill("/草稿技能")
      await chat.getByText("草稿技能", { exact: true }).click()
      await chat.getByText("已加载", { exact: true }).waitFor()
    }
    const stopGeneration = async () => {
      await waiting.getByRole("button", { name: "停止生成" }).click()
      await waiting.waitFor({ state: "detached" })
      completions.at(-1)!()
    }
    for (const withDocument of [false, true]) {
      await newDesign(withDocument)
      await selectSkill()
      const before = requests.length
      if (withDocument) await input.fill("创建销售看板")
      await send.click()
      await waiting.waitFor()
      assert.equal(requests.length, before + 1)
      assert.equal(requests.at(-1)?.kind, "agent")
      assert.deepEqual(requests.at(-1)?.skill, { name: "草稿技能", path: "/skills/draft/SKILL.md" })
      assert.equal(await skip.count(), 0)
      await stopGeneration()
    }

    for (const source of ["document", "system", "template", "template with document"]) {
      await newDesign(source.includes("document"))
      if (source === "system") {
        await page.getByRole("button", { name: "选择设计系统：未选择", exact: true }).click()
        const dialog = page.getByRole("dialog", { name: "选择设计系统", exact: true })
        await dialog.getByRole("button", { name: /财富管理/ }).click()
        await dialog.getByRole("button", { name: "用于本次设计", exact: true }).click()
      }
      if (source.includes("template")) {
        await input.fill("/模板")
        await chat.getByText("模板 1", { exact: true }).click()
      }
      assert.equal(await input.inputValue(), "")
      await send.click()
      await skip.waitFor()
      const request = requests.at(-1)!
      const sessionId = request.designSessionId
      assert.equal(request.kind, "questions", source)
      if (source === "system") assert.equal(manager.get(sessionId).state.selectedDesignSystemId, "wealth")
      if (source.includes("document")) assert.match(request.prompt, /需求附件内容/)
      if (source.includes("template")) {
        assert.equal(request.skill?.source, "template")
        assert.match(request.prompt, /模板 1/)
        assert.doesNotMatch(request.prompt, /you MUST output a complete standalone/)
      }
      const finishQuestions = completions.at(-1)!
      await skip.click()
      await waiting.waitFor()
      finishQuestions()
      assert.equal(requests.at(-1)?.kind, "agent")
      await stopGeneration()
    }

    await newDesign(true)
    const remove = chat.locator(".design-composer-box").getByRole("button", { name: "移除", exact: true })
    await chat.getByText("requirement.md", { exact: true }).waitFor()
    await remove.click()
    assert.equal(await send.isDisabled(), true)
    await selectSkill()
    await chat.getByRole("button", { name: "取消会话技能", exact: true }).click()
    assert.equal(await send.isDisabled(), true)
    await input.fill("创建销售看板")
    await selectOutput("矢量图")
    await selectOutput("HTML")
    assert.equal(await input.inputValue(), "创建销售看板")
    await chat.getByRole("button", { name: "▶ 发送", exact: true }).click()
    await chat.getByText("正在补充问题，可以先填写已显示的问题", { exact: true }).waitFor()
    assert.equal(await waiting.count(), 0, "questions remain visible without the waiting card")
    assert.equal(await skip.isEnabled(), true)
    assert.equal(await skip.evaluate((button) => getComputedStyle(button).cursor), "pointer")
    assert.equal(await confirm.isDisabled(), true)

    const id = requests.at(-1)!.designSessionId
    const questionEmit = emitters.at(-1)!
    const questionFinish = completions.at(-1)!
    assert.equal(requests.at(-1)?.kind, "questions")
    assert.equal(requests.at(-1)?.skill, null)
    assert.equal(manager.get(id).state.creationSelection?.requirement.attachment, null)
    assert.doesNotMatch(requests.at(-1)!.prompt, /需求附件内容/)
    const progress = page.getByTestId("design-live-output")
    const responseStatus = progress.getByLabel("模型响应状态")
    const questionCount = progress.getByLabel("问题生成进度")
    await responseStatus.filter({ hasText: "等待模型响应" }).waitFor()
    assert.equal(await questionCount.innerText(), "已生成 0 个问题")
    questionEmit({
      type: "model_activity",
      activity: { scope: "questions", reasoning: "先确认看板的信息范围" }
    })
    await responseStatus.filter({ hasText: "已收到响应" }).waitFor()
    await progress.getByLabel("模型思考内容").filter({ hasText: "先确认看板的信息范围" }).waitFor()

    const nameQuestion = { id: "product_name", type: "text", label: "看板名称" }
    const scopeQuestion = {
      id: "scope",
      type: "chips",
      label: "主要指标",
      options: ["收入", "客户"]
    }
    questionEmit({ type: "question", question: nameQuestion })
    await chat.getByText("看板名称", { exact: true }).waitFor()
    await questionCount.filter({ hasText: "已生成 1 个问题" }).waitFor()
    await answer.fill("华东销售中心")
    await selectOutput("矢量图")
    await selectOutput("HTML")
    assert.equal(manager.get(id).state.answers.product_name, "华东销售中心")

    await page.reload()
    await chat.getByText("看板名称", { exact: true }).waitFor()
    assert.equal(await responseStatus.innerText(), "已收到响应")
    assert.equal(await questionCount.innerText(), "已生成 1 个问题")
    assert.equal(await canvas.count(), 0, "requirement questions stay in the conversation")
    assert.equal(await answer.inputValue(), "华东销售中心")

    questionEmit({ type: "question", question: scopeQuestion })
    await questionCount.filter({ hasText: "已生成 2 个问题" }).waitFor()
    await chat.getByRole("button", { name: "收入", exact: true }).click()
    questionEmit({ type: "done", questions: [nameQuestion, scopeQuestion] })
    questionFinish()

    const gate = Promise.withResolvers<void>()
    briefConfirmationGate = gate.promise
    try {
      await confirm.click()
      await confirm.and(page.locator("button:disabled")).waitFor()
      assert.equal(await skip.isDisabled(), true)
      assert.equal(await confirm.evaluate((button) => getComputedStyle(button).cursor), "default")
      assert.equal(await skip.evaluate((button) => getComputedStyle(button).cursor), "default")
    } finally {
      gate.resolve()
      briefConfirmationGate = undefined
    }

    await canvas.getByTestId("design-generation-waiting").waitFor()
    assert.equal(requests.at(-1)?.kind, "agent")
    assert.match(requests.at(-1)!.prompt, /华东销售中心/)
    assert.equal(await workspace.getAttribute("data-layout"), "split")
    await waiting.getByRole("button", { name: "停止生成", exact: true }).click()
    await waiting.waitFor({ state: "detached" })
    assert.equal(await workspace.getAttribute("data-layout"), "conversation")
    assert.equal(manager.get(id).activeRunId, null)
    completions.at(-1)!()
    console.log("PASS prompt clarification preserves answers across output switches and reload")
  }
  const verifyCanvasClarification = async () => {
    const id = "ds_canvas_clarification"
    const canvas = { source: "blank" as const, revision: 0 }
    manager.create(
      {
        id,
        meta: { id, title: "画布问卷回归", createdAt: 1, updatedAt: 1, kind: "canvas", canvas },
        state: { ...createDesignState(), selectedModelId: "builtin:test", canvas },
        workspacePath: "/workspace"
      },
      false,
      { ...canvas, baseRevision: null, sha256: "start", cursor: 0, tip: 0, previewRevision: null }
    )
    await page.evaluate((id) => localStorage.setItem("design_last_session", id), id)
    await reloadSession()
    const chat = page.getByRole("region", { name: "设计对话" })
    const host = page.getByTestId("design-canvas-host")
    await host.waitFor()
    const input = chat.locator(".design-composer-box textarea")
    await input.fill("绘制运营看板")
    await input.press("Enter")
    await chat.getByRole("button", { name: "跳过并生成" }).waitFor()
    assert.equal(requests.at(-1)?.kind, "questions")
    const finishQuestions = completions.at(-1)!
    emitters.at(-1)!({
      type: "question",
      question: { id: "scope", label: "看板范围", type: "text" }
    })
    await chat.getByText("看板范围", { exact: true }).waitFor()
    assert.equal(
      await page.getByRole("region", { name: "矢量画布" }).getByText("看板范围").count(),
      0
    )
    await page.setViewportSize({ width: 680, height: 940 })
    try {
      await chat.getByText("看板范围", { exact: true }).waitFor()
      await host.waitFor()
    } finally {
      await page.setViewportSize({ width: 1440, height: 1000 })
    }
    await chat.getByPlaceholder("输入你的回答...").fill("日报")
    await chat.getByRole("button", { name: "跳过并生成" }).click()
    await chat.getByRole("button", { name: "■ 停止" }).waitFor()
    assert.equal(requests.at(-1)?.kind, "canvas")
    assert.match(requests.at(-1)!.prompt, /日报/)
    const roundSummary = chat.getByTestId("design-question-round-summary")
    await roundSummary.waitFor()
    assert.match(await roundSummary.innerText(), /已回答 1\/1 个问题（已跳过其余）/)
    await roundSummary.click()
    await chat.getByRole("region", { name: "问答记录" }).getByText("看板范围", { exact: true }).waitFor()
    finishQuestions()
    manager.stop(id)
    completions.at(-1)!()
    console.log("PASS blank canvas questions stay in the conversation and skip starts Canvas")

    const importedId = "ds_imported_canvas_edit"
    const imported = { source: "pixso_zip" as const, revision: 0 }
    manager.create({
      id: importedId, meta: { id: importedId, title: "导入画板", createdAt: 1, updatedAt: 1, kind: "canvas", canvas: imported },
      state: { ...createDesignState(), selectedModelId: "builtin:test", canvas: imported }, workspacePath: "/workspace"
    }, false, { ...imported, baseRevision: null, sha256: "import", cursor: 0, tip: 0, previewRevision: null })
    await page.evaluate((id) => localStorage.setItem("design_last_session", id), importedId)
    await reloadSession()
    await host.waitFor()
    await input.fill("修复画板上的标题截断")
    const submitted: DesignRunRequest[] = []
    interceptStart = async (request) => {
      submitted.push(request)
      return manager.start(request)
    }
    try {
      await input.press("Enter")
      await chat.getByRole("button", { name: "■ 停止" }).waitFor()
    } finally {
      interceptStart = undefined
    }
    assert.deepEqual(submitted.map(({ firstTurn }) => firstTurn), [false])
    assert.equal(requests.at(-1)?.kind, "canvas")
    assert.equal(requests.at(-1)?.designSessionId, importedId)
    assert.equal(await chat.getByRole("button", { name: "跳过并生成" }).count(), 0)
    manager.stop(importedId)
    completions.at(-1)!()
    console.log("PASS edits on imported artboards bypass clarification even at revision zero")
  }
  const verifyCanvasLiveOutput = async () => {
    const id = "ds_canvas_live_output"
    const canvas = { source: "blank" as const, revision: 0 }
    manager.create({
      id, meta: { id, title: "画布实时输出", createdAt: 1, updatedAt: 1, kind: "canvas", canvas },
      state: { ...createDesignState(), selectedModelId: "builtin:test", canvas }, workspacePath: "/workspace"
    }, false, { ...canvas, baseRevision: null, sha256: "start", cursor: 0, tip: 0, previewRevision: null })
    await page.evaluate((id) => localStorage.setItem("design_last_session", id), id)
    await reloadSession()
    const chat = page.getByRole("region", { name: "设计对话" })
    await page.getByTestId("design-canvas-host").waitFor()
    const input = chat.locator(".design-composer-box textarea")
    await input.fill("直接生成运营看板")
    await input.press("Enter")
    const card = chat.getByTestId("design-live-output")
    await card.getByText("等待模型继续输出", { exact: true }).waitFor()
    assert.equal(requests.at(-1)?.kind, "canvas")
    const emit = emitters.at(-1)!
    emit({ type: "model_activity", activity: { scope: "draw", reasoning: "先安排画板结构" } })
    await card.getByText("模型正在思考", { exact: true }).waitFor()
    emit({ type: "token", token: "正在绘制概览" })
    emit({ type: "model_activity", activity: { scope: "draw", canvasToolCallChunks: [
      { index: 0, id: "draw-call", name: "canvas_batch_edit", argumentChars: 12 }
    ] } })
    await card.getByText("正在准备批量编辑", { exact: true }).waitFor()
    await card.getByText(/已接收 12 个参数字符/).waitFor()
    await card.getByLabel("模型实时输出").filter({ hasText: "正在绘制概览" }).waitFor()
    emit({ type: "execution", event: {
      kind: "tool_call", toolCallId: "draw-call", name: "canvas_batch_edit",
      args: { operationCount: 2 }, status: "running", timestamp: Date.now()
    } })
    await card.getByText("正在执行工具 · 批量编辑画布", { exact: true }).waitFor()
    await card.getByText(/2 项操作/).waitFor()
    emit({ type: "execution", event: {
      kind: "tool_result", toolCallId: "draw-call", name: "canvas_batch_edit", status: "success", timestamp: Date.now()
    } })
    await card.getByText("等待模型继续输出", { exact: true }).waitFor()
    emit({ type: "model_activity", activity: { scope: "summary" } })
    emit({ type: "token", token: "画布已完成" })
    await card.getByLabel("模型实时输出").filter({ hasText: "画布已完成" }).waitFor()
    emit({ type: "done", canvasSummary: "画布已完成", canvasOutcome: "completed" })
    completions.at(-1)!()
    await card.waitFor({ state: "detached" })
    assert.equal(await chat.getByText("画布已完成", { exact: true }).count(), 1)
    assert.equal(await chat.getByText("正在绘制概览", { exact: true }).count(), 0)
    console.log("PASS canvas live reasoning, tool arguments, execution and final summary")
  }
  const verifyManagedComposer = async () => {
    const canvasId = "ds_composer_canvas"
    const htmlId = "ds_composer_html"
    const canvas = { source: "blank" as const, revision: 0 }
    manager.create({
      id: canvasId, meta: { id: canvasId, title: "画布发送回归", createdAt: 1, updatedAt: 1, kind: "canvas", canvas },
      state: { ...createDesignState(), selectedModelId: null, canvas },
      workspacePath: "/workspace"
    }, false, { source: "blank", revision: 0, baseRevision: null, sha256: "start", cursor: 0, tip: 0, previewRevision: null })
    manager.create({
      id: htmlId, meta: { id: htmlId, title: "网页发送回归", createdAt: 1, updatedAt: 1 },
      state: { ...createDesignState(), selectedModelId: "builtin:test", inputValue: "网页草稿" },
      workspacePath: "/workspace"
    })
    const input = page.locator(".design-composer-box textarea")
    const send = page.getByRole("button", { name: /^(AI 起稿|▶ 发送)$/ })
    const open = async (id: string) => {
      await openRow(id)
      await input.waitFor()
    }
    const waitForInput = (value: string) => page.waitForFunction(
      (expected) => document.querySelector<HTMLTextAreaElement>(".design-composer-box textarea")?.value === expected,
      value
    )
    const deliverChange = deliver
    try {
      // Exercise catalog fallback independently of the previous draft's model selection.
      await page.evaluate(() => localStorage.removeItem("design_last_model_id"))
      await open(canvasId)
      await page.getByRole("button", { name: "内置测试模型", exact: true }).waitFor()
      assert.equal(manager.get(canvasId).state.selectedModelId, "builtin:test")
      assert.equal(await page.getByText(/保存设计失败/).count(), 0, "opening a vector canvas session must not trigger session-patch errors")
      const prompt = "直接生成报表"
      await input.fill(prompt)
      interceptStart = async () => { throw new Error("模拟启动被拒绝") }
      await send.click()
      await page.getByText(/模拟启动被拒绝/).waitFor()
      assert.equal(await input.inputValue(), prompt)
      assert.equal(manager.get(canvasId).state.messages.length, 0)

      const eventFirst = Promise.withResolvers<DesignSessionSnapshot>()
      interceptStart = async (request) => {
        eventFirst.resolve(manager.start(request))
        return eventFirstReply.promise
      }
      const eventFirstReply = Promise.withResolvers<DesignSessionSnapshot>()
      await send.click()
      const started = await eventFirst.promise
      await waitForInput("")
      assert.equal(started.state.messages.at(-2)?.content, prompt)
      await open(htmlId)
      await waitForInput("网页草稿")
      eventFirstReply.resolve(started)
      manager.stop(canvasId)
      completions.at(-1)!()
      assert.equal(await input.inputValue(), "网页草稿")
      await open(canvasId)
      assert.equal(await page.getByText(/保存设计失败/).count(), 0, "opening a vector canvas session must not trigger session-patch errors")

      const before = requests.length
      const dispatched = Promise.withResolvers<DesignRunRequest>()
      const accept = Promise.withResolvers<void>()
      let lateEvent: DesignSessionChange | undefined
      interceptStart = async (request) => {
        dispatched.resolve(request)
        await accept.promise
        deliver = (change) => {
          if (change.id === canvasId && change.snapshot?.state.messages.some(({ id }) => id === request.requestId))
            lateEvent = change
          else deliverChange(change)
        }
        return manager.start(request)
      }
      await input.fill(prompt)
      await send.click()
      const request = await dispatched.promise
      await send.click()
      await input.fill("下一条草稿")
      await input.fill(prompt)
      accept.resolve()
      await page.getByRole("button", { name: "■ 停止", exact: true }).waitFor()
      assert.equal(await input.inputValue(), prompt, "editing back to the same text is a new draft")
      assert.equal(requests.length, before + 1, "a pending send blocks a duplicate")
      assert.equal(manager.get(canvasId).state.messages.filter(({ id }) => id === request.requestId).length, 1)
      assert.ok(lateEvent)
      deliver = deliverChange
      await page.evaluate((event) => (window as unknown as { deliver: (change: unknown) => void }).deliver(event), lateEvent)
      assert.equal(await input.inputValue(), prompt, "late change event preserves the new draft")
      await open(htmlId)
      await waitForInput("网页草稿")
      manager.stop(canvasId)
      completions.at(-1)!()
      assert.equal(await input.inputValue(), "网页草稿")

      interceptStart = undefined
      await send.click()
      await waitForInput("")
      assert.equal(manager.get(htmlId).state.messages.at(-2)?.content, "网页草稿")
      manager.stop(htmlId)
      completions.at(-1)!()
      console.log("PASS: Canvas and HTML composer acceptance, rejection, duplicate send, late event, new draft and session switch")
    } finally {
      interceptStart = undefined
      deliver = deliverChange
    }
  }
  const verifyCanvasDomImport = async () => {
    await page.evaluate(() => localStorage.setItem("design_last_session", "ds_browser"))
    await page.reload()
    const startNew = startDraft
    const chooseSystem = async () => {
      await page.getByRole("button", { name: /^选择设计系统：/ }).click()
      await page.getByRole("dialog", { name: "选择设计系统" }).getByRole("button", { name: /财富管理/ }).click()
      await page.getByRole("button", { name: "用于本次设计", exact: true }).click()
    }
    const createButton = page.getByRole("button", { name: /从网页导入/ })
    const insertWeb = () => canvasMenu("插入网页画板")
    const bar = page.getByRole("region", { name: "选择当前网页的用途" })
    const insertBar = page.getByRole("region", { name: "在内置浏览器中确认网页" })
    const confirmCreate = page.getByRole("button", { name: "确认页面并创建画布", exact: true })
    const confirmInsert = page.getByRole("button", { name: "确认页面并插入画板", exact: true })
    const retry = page.getByRole("button", { name: "仍然导入当前页面", exact: true })
    const snapshot = () => page.evaluate(() => {
      const { stages, commits, cancelled, navigation, interactions, progressListeners, receipts, picks } = window.canvasImport
      return { stages, commits, cancelled, navigation, interactions, progressListeners, receipts: receipts.size, picks }
    })
    const setMode = (value: string) => page.evaluate((mode) => { window.canvasImport.mode = mode }, value)
    const outcomes = (values: CanvasImportFixture["outcomes"]) =>
      page.evaluate((next) => { window.canvasImport.outcomes = next }, values)
    const selectCanvas = () => bar.getByRole("button", { name: "导入为可编辑画板", exact: true }).click()

    await startNew()
    await chooseSystem()
    await createButton.click()
    await bar.getByRole("button", { name: "录制交互" }).click()
    await bar.getByRole("button", { name: "结束录制" }).waitFor()
    await selectCanvas()
    assert.equal(await bar.getByRole("button", { name: "录制交互" }).count(), 0)
    assert.equal(await bar.getByRole("button", { name: "修改链接" }).count(), 0)
    assert.equal(await page.getByRole("dialog").count(), 0)
    assert.deepEqual((await snapshot()).navigation, [])
    await page.waitForFunction(() => window.canvasImport.interactions.includes("clear"))
    await setMode("login")
    await confirmCreate.click()
    await retry.waitFor()
    await page.getByRole("textbox", { name: "浏览器地址栏" }).press("Enter")
    await retry.waitFor({ state: "detached" })
    assert.equal((await snapshot()).commits.length, 0)

    await setMode("waiting")
    await confirmCreate.click()
    await bar.getByText("正在抓取测试网页").waitFor()
    await page.evaluate(() => window.canvasImport.progress("stale-job", "过期抓取进度"))
    assert.equal(await bar.getByText("过期抓取进度").count(), 0)
    await bar.getByRole("button", { name: "取消导入" }).click()
    await bar.waitFor({ state: "detached" })
    await page.evaluate(() => window.canvasImport.finishes.shift()!())
    assert.equal((await snapshot()).commits.length, 0)

    await setMode("login")
    await createButton.click()
    await selectCanvas()
    await confirmCreate.click()
    await retry.click()
    await page.getByTestId("design-canvas-host").waitFor()
    const createdId = (await page.evaluate(() => localStorage.getItem("design_last_session")))!
    assert.equal(manager.get(createdId).state.selectedDesignSystemId, "wealth")
    assert.equal((await snapshot()).stages.at(-1)?.source.type, "current-browser")
    await setMode("success")
    await insertWeb()
    assert.equal(await insertBar.getByRole("group", { name: "导入目标" }).count(), 0)
    assert.equal(await insertBar.getByRole("button", { name: "录制交互" }).count(), 0)
    await insertBar.getByRole("checkbox", { name: "智能拆稿" }).check()
    await insertBar.getByRole("radio", { name: "自动识别" }).check()
    assert.equal(await insertBar.getByRole("button", { name: "录制交互" }).count(), 0)
    await insertBar.getByRole("radio", { name: "混合采集" }).check()
    await insertBar.getByRole("button", { name: "录制交互" }).click()
    await insertBar.getByRole("button", { name: "结束录制" }).waitFor()
    const captureSplit = insertBar.getByRole("button", { name: "采集当前页并预览" })
    const preview = page.getByRole("dialog", { name: "拆稿预览" })
    await captureSplit.click()
    await preview.getByRole("button", { name: "导入选中的 1 个画板" }).waitFor()
    await preview.getByRole("checkbox", { name: "新增用户弹窗", exact: false }).check()
    await preview.getByRole("button", { name: "继续采集其他页面" }).click()
    await page.getByRole("textbox", { name: "浏览器地址栏" }).press("Enter")
    await captureSplit.click()
    await preview.getByText(/去重后共 3 个画板/).waitFor()
    await preview.getByRole("button", { name: "导入选中的 3 个画板" }).waitFor()
    await preview.getByRole("checkbox", { name: "新增用户弹窗", exact: false }).uncheck()
    await preview.getByRole("button", { name: "导入选中的 2 个画板" }).click()
    await insertBar.waitFor({ state: "detached" })
    assert.deepEqual((await snapshot()).commits.at(-1)?.selections?.map(item => item.ids), [["page"], ["page"]])
    await insertWeb()
    await outcomes(["conflict", "lost"])
    await confirmInsert.click()
    await page.getByRole("alert").filter({ hasText: /^提交响应中断$/ }).waitFor()
    await insertBar.getByText(/2 个文字.*1 个主组件.*2 个实例.*3 个变量.*预览使用离线网页截图.*图片无法加载/).waitFor()
    await page.getByRole("button", { name: "重试导入", exact: true }).click()
    await page.getByText(/已插入画板.*1 个主组件.*2 个实例.*3 个变量/).waitFor()
    const inserted = await snapshot()
    const attempts = inserted.commits.slice(-3)
    assert.deepEqual(attempts.map(request => request.mode === "insert" && request.baseRevision), [0, 3, 3])
    assert.ok(attempts.every(request => request.mode === "insert" && request.sessionId === createdId &&
      request.jobId === attempts[0].jobId && request.commandId === attempts[0].commandId))

    await insertWeb()
    await setMode("waiting")
    await confirmInsert.click()
    await page.getByText("正在抓取测试网页").waitFor()
    await sidebar.getByRole("button", { name: "新建设计", exact: true }).click()
    await page.getByRole("button", { name: "取消导入并离开", exact: true }).click()
    await confirmInsert.waitFor({ state: "detached" })
    const beforeLate = await snapshot()
    assert.equal(beforeLate.cancelled.at(-1), beforeLate.stages.at(-1)?.requestId)
    await page.evaluate(() => window.canvasImport.finishes.shift()!())

    await chooseSystem()
    await setMode("success")
    const localButton = page.getByRole("button", { name: /导入 HTML \/ ZIP/ })
    await localButton.click()
    const local = page.getByRole("dialog", { name: "确认导入 HTML / ZIP" })
    assert.equal(await local.getByRole("radio", { name: "导入为 HTML" }).isChecked(), true)
    await local.getByRole("radio", { name: "detail.html" }).check()
    await local.getByRole("button", { name: "确认导入", exact: true }).click()
    const previewFrame = page.frameLocator('iframe[title="Design Preview"]')
    await previewFrame.locator("#runtime-page[data-design-preview-node]").waitFor()
    await previewFrame.getByText("detail.html", { exact: true }).waitFor()
    const htmlId = (await page.evaluate(() => localStorage.getItem("design_last_session")))!
    const original = manager.get(htmlId)
    await page.getByRole("button", { name: "Share", exact: true }).waitFor()
    await page.getByRole("button", { name: "智能拆稿", exact: true }).click()
    await preview.getByRole("button", { name: "取消拆稿" }).click()
    await preview.waitFor({ state: "detached" })
    await page.getByRole("button", { name: "转为矢量画布", exact: true }).click()
    await page.getByTestId("design-canvas-host").waitFor()
    const convertedId = (await page.evaluate(() => localStorage.getItem("design_last_session")))!
    assert.notEqual(convertedId, htmlId)
    assert.equal(manager.get(convertedId).meta.title, original.meta.title)
    assert.notEqual(manager.get(convertedId).workspacePath, original.workspacePath)
    assert.equal(manager.get(htmlId).state.html, original.state.html)
    assert.equal(await page.getByRole("button", { name: "Share", exact: true }).count(), 0)
    const header = page.locator("header")
    const viewport = page.viewportSize()!
    for (const theme of ["codex-light", "codex-dark", "catppuccin-light", "ayu-dark"]) {
      await page.evaluate((id) => Reflect.get(window, "applyDesignTheme")(id), theme)
      await header.getByRole("button", { name: "导入", exact: true }).click()
      const actions = page.getByRole("menuitem")
      await actions.first().waitFor()
      assert.deepEqual(await actions.allTextContents(), ["插入本地图片", "替换图片填充", "插入网页画板", "插入 Pixso 设计", "插入 HTML / ZIP 画板"])
      assert.ok(await actions.evaluateAll(rows => rows.every(row => row.getBoundingClientRect().height > 0)))
      await page.keyboard.press("Escape")
      await page.getByRole("menu").waitFor({ state: "detached" })
    }
    await page.setViewportSize({ width: 780, height: viewport.height })
    await header.getByRole("button", { name: "更多", exact: true }).click()
    await page.getByRole("button", { name: "生成需求", exact: true }).waitFor()
    assert.equal(await page.getByRole("button", { name: "设计系统库", exact: true }).count(), 0)
    assert.ok(await header.evaluate(bar => bar.scrollWidth <= bar.clientWidth))
    await page.keyboard.press("Escape")
    await page.setViewportSize(viewport)
    const convertedSource = (await snapshot()).stages.at(-1)?.source
    assert.equal(convertedSource?.type, "html-session")
    assert.match(convertedSource?.renderedPreview?.html ?? "", /<div id="runtime-page">detail.html<\/div>/)
    assert.match(convertedSource?.renderedPreview?.html ?? "",
      /data-design-node="author-id" data-design-bind="copy-title" data-design-preview-theme="violet"/)
    assert.match(convertedSource?.renderedPreview?.html ?? "", /data-design-node="author-script-id"/)
    assert.doesNotMatch(convertedSource?.renderedPreview?.html ?? "", /HOST EDITOR|data-design-host-runtime|data-design-preview-node/)

    await canvasMenu("插入 HTML / ZIP 画板")
    const insertLocal = page.getByRole("dialog", { name: "插入 HTML / ZIP 画板" })
    assert.equal(await insertLocal.getByRole("radio", { name: "转为矢量画布" }).count(), 0)
    await insertLocal.getByRole("button", { name: "插入画板", exact: true }).click()
    await page.getByText(/已插入画板/).waitFor()

    await startNew()
    await chooseSystem()
    await localButton.click()
    await local.getByRole("radio", { name: "转为矢量画布" }).check()
    await local.getByRole("radio", { name: "detail.html" }).check()
    await local.getByRole("button", { name: "确认导入", exact: true }).click()
    await page.getByTestId("design-canvas-host").waitFor()
    const localId = (await page.evaluate(() => localStorage.getItem("design_last_session")))!
    assert.equal(manager.get(localId).state.selectedDesignSystemId, "wealth")
    const finished = await snapshot()
    assert.equal(finished.picks, 3)
    assert.deepEqual(finished.stages.at(-1)?.source, {
      type: "staged-package", stageId: (finished.stages.at(-1)?.source as { stageId: string }).stageId,
      entryPath: "detail.html"
    })
    assert.equal(finished.progressListeners, 0)
    console.log("PASS direct browser, restricted retry, local import, Canvas insertion and HTML conversion")
  }
  async function verifyRequirementWorkspaces() {
    const enter = async (entry: RequirementDesignEntry) => {
      await page.locator("#toggle-mode").click()
      await page.evaluate((value) => window.openRequirementDesign(value), entry)
      await page.locator("#toggle-mode").click()
    }
    const local: RequirementDesignEntry = {
      requirementId: "req-shared-workspace", requirementName: "需求目录回归",
      previewThreadId: "req-thread",
      functionName: "功能 A", workspacePath: "/workspace/requirement-shared",
      requirementFilePath: "/workspace/requirement-shared/prd/a.md", htmlId: "", prompt: "制作页面"
    }
    const grouped: RequirementDesignEntry = {
      ...local, functionName: "组合功能 B + C", requirementFilePath: "/workspace/requirement-shared/prd/b.md",
      requirementFiles: [{ name: "C", filePath: "/workspace/requirement-shared/prd/c.md" }]
    }
    const full: RequirementDesignEntry = {
      ...local, scope: "full-prd", functionName: "完整 PRD", requirementFilePath: "/workspace/requirement-shared/prd/all.md"
    }
    await page.locator("#toggle-mode").click()
    await page.evaluate((entries) => window.openRequirementDesignBatch(entries), [local, grouped, full])
    await page.locator("#toggle-mode").click()
    await page.getByText(local.requirementName!, { exact: true }).waitFor()
    await page.waitForFunction((id) => {
      const data = JSON.parse(localStorage.getItem("requirement:relations") ?? "{}")
      return Object.keys(data.requirements?.[id]?.designSessions ?? {}).length === 3
    }, local.requirementId)
    const created = manager.list().filter((item) => [local, grouped, full].some(entry => entry.functionName === item.title))
    assert.equal(created.length, 3)
    assert.ok(created.every(({ id }) => manager.get(id).workspacePath === local.workspacePath))
    const first = manager.get(created.find(item => item.title === local.functionName)!.id)
    assert.equal(first.state.attachedFiles?.[0].content, "# PRD")

    const existing = "ds_required_legacy"
    const original = "/workspace/legacy-design"
    manager.create({
      id: existing, meta: { id: existing, title: "已有草稿", createdAt: 1, updatedAt: 1 },
      state: { ...createDesignState(), inputValue: "用户保留的草稿" }, workspacePath: original
    })
    const legacy = { ...local, htmlId: existing }
    const prompt = page.getByRole("dialog", { name: "切换到需求工作目录" })
    await enter(legacy)
    await prompt.getByRole("button", { name: "取消", exact: true }).click()
    await prompt.waitFor({ state: "detached" })
    assert.equal(manager.get(existing).workspacePath, original)
    await enter(legacy)
    await prompt.getByRole("button", { name: "保留原目录" }).click()
    await page.waitForFunction(id => localStorage.getItem("design_last_session") === id, existing)
    assert.equal(manager.get(existing).workspacePath, original)
    await enter({ ...legacy, preserveDesignWorkspace: true, variationId: "b" })
    await page.locator("textarea").first().waitFor()
    assert.equal(await prompt.count(), 0)
    assert.equal(manager.get(existing).workspacePath, original)
    assert.equal(manager.get(existing).state.activeVariationId, "b")
    const openRemote = async (linkedRequirementIds: string[]) => {
      await page.locator("#toggle-mode").click()
      await page.evaluate(({ id, linkedRequirementIds }) =>
        window.openExistingRequirementDesign(id, { source: "remote", linkedRequirementIds }),
        { id: existing, linkedRequirementIds })
      await page.locator("#toggle-mode").click()
    }
    await openRemote(["req-shared-workspace"])
    await prompt.getByText("/workspace/linked-requirement", { exact: true }).waitFor()
    await prompt.getByRole("button", { name: "保留原目录" }).click()
    await page.locator("textarea").first().waitFor()
    await enter(legacy)
    await prompt.getByRole("button", { name: "迁移到需求工作目录" }).click()
    await page.locator("textarea").first().waitFor()
    assert.equal(manager.get(existing).workspacePath, local.workspacePath)
    assert.equal(manager.get(existing).state.inputValue, "用户保留的草稿")
    assert.equal((await page.evaluate(id => window.designAssociation(id), existing))?.workspacePath, local.workspacePath)

    const sourceId = "ds_requirement_source"
    manager.create({
      id: sourceId, meta: { id: sourceId, title: "来源设计", createdAt: 1, updatedAt: 1 },
      workspacePath: original, workspacePolicyVersion: 1,
      state: { ...createDesignState(), generationState: "done", html: "<h1>来源页面</h1>",
        artifactPath: original + "/.cmb-design/" + sourceId + "_design-main/index.html" }
    })
    await enter({ ...local, htmlId: sourceId, preserveDesignWorkspace: true })
    const generate = page.getByRole("button", { name: "生成需求", exact: true })
    await generate.click()
    const dialog = page.getByRole("dialog", { name: "从设计生成需求" })
    await dialog.getByText(original, { exact: true }).waitFor()
    await dialog.getByRole("button", { name: "更换目录" }).click()
    await dialog.getByText("/workspace/manual-requirements", { exact: true }).waitFor()
    await dialog.getByRole("button", { name: "取消" }).click()
    await dialog.waitFor({ state: "detached" })
    assert.equal(manager.get(sourceId).workspacePath, original)

    const quick = await page.evaluate(() => window.quickStartDesign())
    assert.equal(quick.workspacePath, lastRequirementDirectory)
    lastRequirementDirectory = null
    const fallback = await page.evaluate(() => window.quickStartDesign())
    assert.equal(fallback.workspacePath, `/workspace/design-workspaces/${fallback.id}`)
    lastRequirementDirectory = "/workspace/requirement-mode"
    console.log("PASS requirement workspace entry, batch, migration dialog, reverse handoff, remote reuse and Quick Start")
  }
  if (process.env.DESIGN_REQUIREMENT_WORKSPACE_ONLY === "1") {
    await verifyRequirementWorkspaces()
  } else if (process.env.DESIGN_CLARIFICATION_ONLY === "1") {
    await verifyPromptClarification()
    await verifyCanvasClarification()
  } else if (process.env.DESIGN_CANVAS_DOM_IMPORT_ONLY === "1") {
    await verifyCanvasDomImport()
  } else if (process.env.DESIGN_MANAGED_COMPOSER_ONLY === "1") {
    await verifyManagedComposer()
  } else if (process.env.DESIGN_CANVAS_LIVE_ONLY === "1") {
    await verifyCanvasLiveOutput()
  } else if (process.env.DESIGN_SCREENSHOT_COMPOSER_ONLY === "1") {
    await verifyScreenshotComposer()
  } else if (process.env.DESIGN_CAPTURE_FRAME_ONLY === "1") {
    await verifyCapturedFrames()
  } else {
  if (process.env.DESIGN_PARALLEL_ORDER_ONLY !== "1") {
  await verifyWelcome()
  await openRow("ds_browser")
  const input = page.locator("textarea").first()
  await input.waitFor()
  const builtinSelector = page.getByRole("button", { name: "内置测试模型", exact: true })
  await builtinSelector.waitFor()
  assert.equal(manager.get("ds_browser").state.selectedModelId, "builtin:test",
    "reopening a builtin selection preserves its source")
  await builtinSelector.click()
  await page.getByRole("button", { name: "Test", exact: true }).click()
  await page.getByRole("button", { name: "Test", exact: true }).click()
  await builtinSelector.click()
  assert.equal(await page.evaluate(() => localStorage.getItem("design_last_model_id")), "builtin:test")
  await reloadSession()
  await builtinSelector.waitFor()
  assert.equal(await page.getByRole("button", { name: "模型不可用", exact: true }).count(), 0)
  await builtinSelector.click()
  await page.getByRole("button", { name: "Test", exact: true }).click()
  console.log("PASS builtin model selection preserves its source across selection, persistence and reload")
  const workspace = page.getByTestId("design-workspace")
  const conversation = page.getByRole("region", { name: "设计对话", exact: true })
  const canvas = page.getByRole("region", { name: "设计页面", exact: true })
  const divider = page.getByRole("separator", { name: "调整对话与页面宽度", exact: true })
  assert.equal(await workspace.getAttribute("data-layout"), "conversation")
  assert.equal(await canvas.count(), 0, "an empty session has no blank preview pane")
  assert.equal(await divider.count(), 0)
  const composerBox = await input.boundingBox()
  assert.ok(composerBox && composerBox.width >= 700, "the initial composer fills a wide centered conversation")
  const right = (await workspace.boundingBox())!
  assert.ok(Math.abs(composerBox.x + composerBox.width / 2 - right.x - right.width / 2) < 20)
  if (process.env.DESIGN_WORKSPACE_SCREENSHOTS) {
    await page.screenshot({ path: `${process.env.DESIGN_WORKSPACE_SCREENSHOTS}-welcome.png`, animations: "disabled" })
    await page.setViewportSize({ width: 700, height: 900 })
    await page.evaluate(() => window.applyDesignTestTheme(true))
    assert.equal(await conversation.evaluate(element => element.scrollWidth <= element.clientWidth), true)
    await page.screenshot({ path: `${process.env.DESIGN_WORKSPACE_SCREENSHOTS}-welcome-dark.png`, animations: "disabled" })
    await page.evaluate(() => window.applyDesignTestTheme(false))
    await page.setViewportSize({ width: 1440, height: 1000 })
  }
  assert.equal(await page.getByRole("button", { name: "上传截图", exact: true }).count(), 0,
    "screenshot upload has no duplicate standalone button")
  await page.getByRole("button", { name: "更多上传选项", exact: true }).click()
  const attachmentMenu = page.getByRole("menu")
  await attachmentMenu.getByRole("menuitem", { name: "页面图片（插入 / 替换）", exact: true }).waitFor()
  assert.equal(await attachmentMenu.getByRole("menuitem", { name: "参考截图（视觉参考）", exact: true }).count(), 0)
  await attachmentMenu.getByRole("menuitem", { name: "关联页面模板", exact: true }).waitFor()
  await attachmentMenu.getByRole("menuitem", { name: "导入 Pixso 到新画布", exact: true }).waitFor()
  assert.equal(await attachmentMenu.getByRole("menuitem", { name: "上传截图", exact: true }).count(), 0)
  assert.equal(await attachmentMenu.getByRole("menuitem", { name: "通过链接关联设计图", exact: true }).count(), 0)
  assert.equal(await page.getByText("legacy-design-reference.example.com", { exact: true }).count(), 0,
    "legacy reference links have no visible entry or context pill")
  await page.keyboard.press("Escape")
  await attachmentMenu.waitFor({ state: "detached" })
  await page.waitForFunction(() => document.activeElement?.getAttribute("aria-label") === "更多上传选项")
  assert.equal(await page.getByRole("button", { name: "更多上传选项", exact: true }).evaluate(element => element === document.activeElement), true)
  console.log("PASS compact context actions and unified attachment menu without URL-only references")

  const openTemplatePicker = async () => {
    await composerMenu("关联页面模板")
    await page.getByRole("dialog", { name: "关联页面模板", exact: true }).waitFor()
  }
  const templateDialog = page.getByRole("dialog", { name: "关联页面模板", exact: true })
  await openTemplatePicker()
  await templateDialog.getByRole("button", { name: "选择模板 2模板预览", exact: true }).click()
  if (process.env.DESIGN_TEMPLATE_UI_SCREENSHOTS) {
    await templateDialog.screenshot({ path: `${process.env.DESIGN_TEMPLATE_UI_SCREENSHOTS}-picker.png`, animations: "disabled" })
    await page.setViewportSize({ width: 390, height: 844 })
    const lightBackground = await templateDialog.evaluate(element => getComputedStyle(element).backgroundColor)
    await page.evaluate(() => window.applyDesignTestTheme(true))
    assert.notEqual(await templateDialog.evaluate(element => getComputedStyle(element).backgroundColor), lightBackground)
    assert.equal(await templateDialog.evaluate(element => element.scrollWidth <= element.clientWidth), true,
      "the template picker fits a narrow window")
    await templateDialog.screenshot({ path: `${process.env.DESIGN_TEMPLATE_UI_SCREENSHOTS}-narrow.png`, animations: "disabled" })
    await page.evaluate(() => window.applyDesignTestTheme(false))
    await page.setViewportSize({ width: 1440, height: 1000 })
  }
  await templateDialog.getByRole("button", { name: "取消", exact: true }).click()
  assert.equal(manager.get("ds_browser").state.creationSelection, undefined, "cancel leaves the original selection untouched")
  await openTemplatePicker()
  await templateDialog.getByRole("button", { name: "选择模板 1模板预览", exact: true }).click()
  await templateDialog.getByRole("button", { name: "关联此模板", exact: true }).click()
  await page.getByRole("button", { name: "更换页面模板：模板 1", exact: true }).waitFor()
  if (process.env.DESIGN_TEMPLATE_UI_SCREENSHOTS) {
    await page.screenshot({ path: `${process.env.DESIGN_TEMPLATE_UI_SCREENSHOTS}-composer.png`, animations: "disabled" })
  }
  await reloadSession()
  await page.getByRole("button", { name: "更换页面模板：模板 1", exact: true }).click()
  assert.equal(await templateDialog.getByRole("button", { pressed: true }).filter({ hasText: "模板 1" }).count(), 1)
  await templateDialog.getByRole("button", { name: "选择模板 2模板预览", exact: true }).click()
  await templateDialog.getByRole("button", { name: "取消", exact: true }).click()
  await page.getByRole("button", { name: "更换页面模板：模板 1", exact: true }).waitFor()
  await page.getByRole("button", { name: "更多上传选项", exact: true }).click()
  assert.equal(await page.getByRole("menuitem", { name: "关联页面模板", exact: true }).count(), 0, "bound templates have one entry in the composer")
  await page.keyboard.press("Escape")
  await page.getByRole("button", { name: "移除页面模板", exact: true }).click()
  await page.getByRole("group", { name: "页面模板", exact: true }).waitFor({ state: "detached" })

  // Upload errors and results arriving after cancellation cannot change the session.
  await openTemplatePicker()
  await templateDialog.getByRole("button", { name: "上传模板", exact: true }).click()
  await page.evaluate(() => { window.templateFixture.mode = "error" })
  await templateDialog.getByRole("button", { name: "选择 HTML / ZIP", exact: true }).click()
  await templateDialog.getByText("模板导入失败", { exact: true }).waitFor()
  assert.equal(await templateDialog.getByRole("button", { name: "关联此模板", exact: true }).isDisabled(), true)
  await page.evaluate(() => { window.templateFixture.mode = "delayed" })
  await templateDialog.getByRole("button", { name: "选择 HTML / ZIP", exact: true }).click()
  await page.waitForFunction(() => Boolean(window.templateFixture.pending))
  await templateDialog.getByRole("button", { name: "取消", exact: true }).click()
  await page.evaluate(() => {
    const fixture = window.templateFixture
    fixture.pending!({ template: fixture.templatePackage })
    fixture.mode = "success"
  })
  assert.equal(await page.getByRole("group", { name: "页面模板", exact: true }).count(), 0)
  await openTemplatePicker()
  await templateDialog.getByRole("button", { name: "上传模板", exact: true }).click()
  await templateDialog.getByRole("button", { name: "选择文件夹", exact: true }).click()
  await templateDialog.getByLabel("模板页面入口", { exact: true }).selectOption("detail.html")
  await templateDialog.getByRole("button", { name: "关联此模板", exact: true }).click()
  await page.getByRole("button", { name: "更换页面模板：import.html", exact: true }).click()
  await templateDialog.getByLabel("模板页面入口", { exact: true }).waitFor()
  assert.equal(await templateDialog.getByLabel("模板页面入口", { exact: true }).inputValue(), "detail.html")
  await templateDialog.getByRole("button", { name: "选择模板", exact: true }).click()
  const secondTemplate = { name: /模板 2.*模板说明 2/ }
  await templateDialog.getByRole("button", secondTemplate).click()
  await templateDialog.getByRole("button", { ...secondTemplate, pressed: true }).waitFor()
  await templateDialog.getByRole("button", { name: "关联此模板", exact: true }).click()
  await page.getByRole("button", { name: "更换页面模板：模板 2", exact: true }).waitFor()
  assert.equal(requests.length, 0, "associating a template does not start a model run")
  console.log("PASS first-generation composer template association, cancellation, persistence, removal and package entry selection")
  await input.fill("直接生成一个测试页面")
  await page.getByRole("button", { name: "▶ 发送", exact: true }).click()
  await page.waitForFunction(async () => {
    const snapshot = await window.designRpc("open", "ds_browser")
    return snapshot.state.generationState === "generating" && Boolean(snapshot.activeRunId)
  })
  await page
    .getByRole("button", { name: "■ 停止", exact: true })
    .waitFor()
    .catch(async (error) => {
      console.log("BODY", (await page.locator("body").innerText()).slice(-1800))
      console.log("STATE", JSON.stringify(manager.get("ds_browser")).slice(0, 1200))
      throw error
    })
  await page.getByRole("button", { name: "更多上传选项", exact: true }).click()
  for (const label of ["从网页导入", "导入 HTML / ZIP", "关联代码"]) {
    assert.equal(await page.getByRole("menuitem", { name: label, exact: true }).count(), 1,
      "context actions stay available after the welcome actions disappear")
  }
  for (const label of ["从网页导入", "导入 HTML / ZIP", "导入 Pixso 到新画布"]) {
    assert.equal(await page.getByRole("menuitem", { name: label, exact: true }).getAttribute("aria-disabled"), "true",
      "imports cannot replace a design while it is generating")
  }
  await page.keyboard.press("Escape")
  await new Promise<void>((done) => setTimeout(done, 200))
  assert.equal(emitters.length, 1)
  assert.doesNotMatch(requests[0].prompt, /legacy-design-reference\.example\.com|Design reference URL/,
    "legacy URL-only references are no longer sent to the model")
  assert.match(requests[0].prompt, /模板内容 2/, "the confirmed template is included in the first generation")
  assert.equal(await page.getByRole("button", { name: "更换页面模板：模板 2", exact: true }).isDisabled(), true)
  const waiting = page.getByTestId("design-generation-waiting")
  await waiting.waitFor()
  assert.equal(await workspace.getAttribute("data-layout"), "split", "generation immediately opens both panes")
  await canvas.getByTestId("design-generation-waiting").waitFor()
  await divider.waitFor()
  assert.equal(await conversation.getByTestId("design-generation-waiting").count(), 0,
    "the conversation is reserved for model execution and messages")
  emitters[0]({ type: "execution", event: { kind: "assistant_text", content: "模型正在规划页面结构", timestamp: Date.now() } })
  await conversation.getByText("模型正在规划页面结构", { exact: true }).waitFor()
  assert.equal(await canvas.getByText("模型正在规划页面结构", { exact: true }).count(), 0)
  await waiting.getByRole("heading", { name: "先看结构，再调细节" }).waitFor()
  emitters[0]({ type: "metrics", metrics: { firstModelChunkAt: Date.now() } })
  await waiting.getByRole("status").filter({ hasText: "正在生成首个页面框架" }).waitFor()
  await waiting.getByRole("button", { name: "下一张灵感卡片", exact: true }).click()
  await waiting.getByRole("heading", { name: "把修改说到具体位置" }).waitFor()
  await waiting.getByRole("button", { name: "上一张灵感卡片", exact: true }).click()
  const liveOutput = conversation.getByTestId("design-live-output")
  await liveOutput.waitFor()
  const liveArgs = JSON.stringify({ file_path: "/workspace/draft.html", content: '<section>流式生成中的页面内容</section>\n<script>window.liveOutputExecuted=true</script>' })
  emitters[0]({ type: "model_activity", activity: { scope: "ai-live", toolCallChunks: [{ index: 0, id: "live-file", name: "write_file", args: liveArgs.slice(0, -25) }] } })
  await liveOutput.getByLabel("模型实时输出").filter({ hasText: "流式生成中的页面内容" }).waitFor()
  assert.match(await liveOutput.innerText(), /正在生成文件内容/, "partial tool arguments show real output before a file can be written")
  assert.equal(await conversation.getByText("正在生成文件内容...", { exact: true }).count(), 0, "the live panel replaces the generic waiting placeholder")
  emitters[0]({ type: "model_activity", activity: { scope: "ai-live", toolCallChunks: [{ index: 0, args: liveArgs.slice(-25) }] } })
  await liveOutput.getByLabel("模型实时输出").filter({ hasText: "liveOutputExecuted" }).waitFor()
  assert.equal(await page.evaluate(() => window.liveOutputExecuted), undefined, "generated HTML is displayed as inert plain text")
  await liveOutput.getByRole("button").click()
  assert.equal(await liveOutput.getByLabel("模型实时输出").count(), 0)
  await liveOutput.getByRole("button").click()
  await liveOutput.getByLabel("模型实时输出").waitFor()
  if (process.env.DESIGN_WAITING_SCREENSHOT) {
    await page.screenshot({ path: process.env.DESIGN_WAITING_SCREENSHOT, fullPage: true, animations: "disabled" })
  }
  const declaration = {
    defaults: { primary: "#123456", radius: 12, label: "开始" },
    schema: {
      primary: { type: "color", label: "主色" },
      radius: { type: "number", label: "圆角", min: 0, max: 32 },
      label: { type: "text", label: "文案", maxLength: 20 }
    },
    bindings: {
      primary: [{ type: "css-var", name: "--primary" }],
      radius: [{ type: "css-var", name: "--radius", unit: "px" }],
      label: [{ type: "text", selector: "#cta-label" }]
    }
  }
  const makeHtml = (first: boolean, complete = false) =>
    `<!doctype html><html><head><style>h1{color:var(--primary)}button{border-radius:var(--radius)}</style><script type="application/design-tweaks+json">${JSON.stringify(declaration)}</script></head><body ${complete ? "" : 'data-design-build="building"'}><section data-design-section="main" ${first ? "data-design-pending" : ""}><h1>${first ? "布局占位" : "后台完成的设计"}</h1><button><span id="cta-label">开始</span></button></section><section data-design-section="tail" ${complete ? "" : "data-design-pending"}><p id="preserved">${complete ? "尾部内容完成" : "保留节点"}</p></section><script>window.parent.postMessage({type:'test-business-run'},'*')</script></body></html>`
  const runId = manager.get("ds_browser").activeRunId!
  const preview = (revision: number, html: string) =>
    emitters[0]({
      type: "preview",
      preview: {
        runId,
        revision,
        html,
        draftPath: "/workspace/draft.html",
        phase: "sections",
        status: "building",
        ...inspectDesignDocument(html),
        tweaks: null,
        createdAt: Date.now(),
        updatedAt: Date.now()
      }
    })
  preview(1, makeHtml(true))
  await page.frameLocator("iframe").getByText("布局占位", { exact: true }).waitFor()
  assert.equal(await waiting.count(), 0, "the first framework immediately replaces the waiting card")
  await canvas.waitFor()
  await divider.waitFor()
  assert.equal(await workspace.getAttribute("data-layout"), "split")
  const widthBeforeDrag = (await conversation.boundingBox())!.width
  await page.locator("iframe").evaluate((frame) => { window.resizePreviewFrame = frame })
  const dragDivider = async (delta: number) => {
    const box = (await divider.boundingBox())!
    await page.mouse.move(box.x + box.width / 2, box.y + Math.min(200, box.height / 2))
    await page.mouse.down()
    await page.mouse.move(box.x + box.width / 2 + delta, box.y + Math.min(200, box.height / 2), { steps: 8 })
    await page.mouse.up()
    await page.waitForFunction(() => !document.querySelector('[data-testid="design-resize-shield"]'))
  }
  await dragDivider(180)
  assert.ok(Math.abs((await conversation.boundingBox())!.width - widthBeforeDrag - 180) <= 2,
    "dragging right gives the conversation more room")
  await dragDivider(-90)
  const resizedWidth = (await conversation.boundingBox())!.width
  assert.ok(Math.abs(resizedWidth - widthBeforeDrag - 90) <= 2, "dragging left gives the page more room")
  assert.equal(await page.evaluate(() => localStorage.getItem("design_conversation_width_v1")), String(resizedWidth))
  await divider.press("Home")
  assert.equal((await conversation.boundingBox())!.width, 320, "the conversation cannot be dragged out of view")
  await divider.press("End")
  assert.ok((await canvas.boundingBox())!.width >= 359, "the canvas keeps its minimum width")
  await divider.press("Enter")
  assert.equal((await conversation.boundingBox())!.width, 420)
  await divider.press("ArrowRight")
  assert.equal((await conversation.boundingBox())!.width, 444)
  await divider.dblclick()
  assert.equal((await conversation.boundingBox())!.width, 420, "double-click restores the default split")
  await divider.press("ArrowRight")
  const capturedDivider = (await divider.boundingBox())!
  await page.mouse.move(capturedDivider.x + 3, capturedDivider.y + 120)
  await page.mouse.down()
  await page.setViewportSize({ width: 700, height: 900 })
  await divider.waitFor({ state: "detached" })
  await page.getByTestId("design-resize-shield").waitFor({ state: "detached" })
  await page.mouse.up()
  assert.equal(await workspace.getAttribute("data-stacked"), "true", "narrow windows stack both panes without horizontal overflow")
  assert.equal(await page.evaluate(() => document.body.style.cursor), "", "window resize releases the drag cursor")
  await page.setViewportSize({ width: 1440, height: 1000 })
  await divider.waitFor()
  assert.equal(await page.getByTestId("design-resize-shield").count(), 0)
  assert.equal(await page.locator("iframe").evaluate(frame => frame === window.resizePreviewFrame), true,
    "resizing does not recreate the live preview")
  console.log("PASS wide initial conversation, generation-triggered split, pointer/keyboard resizing and drag cleanup")
  if (process.env.DESIGN_WORKSPACE_SCREENSHOTS) {
    await page.screenshot({ path: `${process.env.DESIGN_WORKSPACE_SCREENSHOTS}-split.png`, animations: "disabled" })
  }
  await page.locator("iframe").evaluate((frame) => {
    const w = (frame as HTMLIFrameElement).contentWindow as Window & {
      kept?: Element | null
      identity?: string
    }
    w.kept = w.document.getElementById("preserved")
    w.identity = "same-context"
  })
  preview(2, makeHtml(false))
  await page.frameLocator("iframe").getByText("后台完成的设计", { exact: true }).waitFor()
  assert.equal(
    await page.locator("iframe").evaluate((frame) => {
      const w = (frame as HTMLIFrameElement).contentWindow as Window & {
        kept?: Element
        identity?: string
      }
      return w.identity === "same-context" && w.kept === w.document.getElementById("preserved")
    }),
    true,
    "section update keeps the iframe and unaffected nodes"
  )
  assert.equal(
    await page.evaluate(() => (window as unknown as { businessRuns: number }).businessRuns),
    0,
    "draft business scripts must remain inert"
  )
  await page.getByTitle("开启微调").click()
  await page.getByLabel("主色", { exact: true }).fill("#00aa00")
  await page.getByLabel("主色", { exact: true }).blur()
  await page.waitForFunction(async () => {
    const snapshot = await window.designRpc("open", "ds_browser")
    return snapshot.state.draftPreview?.tweaks?.overrides?.primary === "#00aa00"
  })
  await page.locator("iframe").evaluate((frame) => {
    const w = (frame as HTMLIFrameElement).contentWindow as Window & { droppedPatch?: boolean }
    w.addEventListener(
      "message",
      (event) => {
        if (event.data?.type === "__design_preview_update" && !w.droppedPatch) {
          w.droppedPatch = true
          event.stopImmediatePropagation()
        }
      },
      true
    )
  })
  preview(3, makeHtml(false, true))
  await page.frameLocator("iframe").getByText("尾部内容完成", { exact: true }).waitFor()
  assert.equal(
    await page
      .locator("iframe")
      .evaluate(
        (frame) =>
          (frame as HTMLIFrameElement).contentWindow &&
          ((frame as HTMLIFrameElement).contentWindow as Window & { identity?: string })
            .identity === "same-context"
      ),
    true,
    "missing ACK recovers through a full snapshot without a document reload"
  )
  await page.waitForFunction(
    () =>
      document
        .querySelector("iframe")
        ?.contentDocument?.documentElement.style.getPropertyValue("--primary") === "#00aa00"
  )
  assert.equal(manager.get("ds_browser").state.draftPreview!.tweaks!.overrides.primary, "#00aa00")
  emitters[0]({ type: "token", token: "离开前的消息。" })
  await page.getByText("离开前的消息。", { exact: true }).waitFor()
  await startDraft()
  await sidebar.locator('[data-design-session-id="ds_browser"]').getByText("运行中").waitFor()
  emitters[0]({ type: "token", token: "离开期间新增的消息。" })
  await new Promise<void>((done) => setTimeout(done, 150))
  assert.equal(aborted, 0)
  await openRow("ds_browser")
  await page.getByText("离开前的消息。离开期间新增的消息。", { exact: true }).waitFor()
  assert.equal(await page.getByRole("button", { name: "■ 停止", exact: true }).count(), 1)
  await page.locator("#toggle-mode").click()
  emitters[0]({
    type: "execution",
    event: {
      kind: "validation",
      content: "后台验证已完成",
      status: "success",
      timestamp: Date.now()
    }
  })
  emitters[0]({
    type: "done",
    html: makeHtml(false, true)
  })
  await liveOutput.waitFor({ state: "detached" })
  completions[0]()
  await page.locator("#toggle-mode").click()
  await page.getByText("✓ 设计已生成", { exact: true }).waitFor()
  assert.equal((await conversation.boundingBox())!.width, 444, "reopening remembers the conversation width")
  await page.getByText("后台验证已完成", { exact: true }).waitFor()
  await page.frameLocator("iframe").first().getByText("后台完成的设计", { exact: true }).waitFor()
  await page.waitForFunction(
    () => (window as unknown as { businessRuns: number }).businessRuns === 1
  )
  const finalIdentity = await page
    .locator("iframe")
    .evaluate(
      (frame) =>
        (frame as HTMLIFrameElement).contentDocument!.documentElement.dataset.designPreviewInstance
    )
  await page.getByRole("button", { name: "预览", exact: true }).click()
  await page.getByLabel("主色", { exact: true }).fill("#aa0000")
  await page.getByLabel("主色", { exact: true }).blur()
  await page.waitForFunction(async () => {
    const snapshot = await window.designRpc("open", "ds_browser")
    return snapshot.state.tweaks?.overrides?.primary === "#aa0000"
  })
  assert.equal(
    await page
      .locator("iframe")
      .evaluate(
        (frame) =>
          (frame as HTMLIFrameElement).contentDocument!.documentElement.dataset
            .designPreviewInstance
      ),
    finalIdentity,
    "Tweaks never reloads the final iframe"
  )
  assert.equal(
    await page.evaluate(() => (window as unknown as { businessRuns: number }).businessRuns),
    1,
    "business scripts execute only once at finalization"
  )
  assert.equal(aborted, 0)
  assert.equal(emitters.length, 1, "reopening must not rerun the model")
  await page.locator("iframe").evaluate((frame) => {
    const win = (frame as HTMLIFrameElement).contentWindow as Window & {
      savedHeading?: Element
      clicks?: number
    }
    win.savedHeading = win.document.querySelector("h1")!
    win.document.querySelector("button")!.addEventListener("click", () => {
      win.clicks = (win.clicks || 0) + 1
    })
  })
  await input.fill("把主标题文案改成局部更新成功")
  await page.getByRole("button", { name: "▶ 发送", exact: true }).click()
  await page.getByRole("button", { name: "■ 停止", exact: true }).waitFor()
  assert.equal(requests[1].kind, "patch", "chat edits route to the bounded executor")
  assert.doesNotMatch(requests[1].prompt, /模板内容 2|创建设计时选择的参考资料/, "iterations never reapply the initial template HTML")
  assert.equal(await page.getByRole("group", { name: "页面模板", exact: true }).count(), 0)
  await page.getByRole("button", { name: "更多上传选项", exact: true }).click()
  assert.equal(await page.getByRole("menuitem", { name: "关联页面模板", exact: true }).count(), 0, "generated pages cannot rebind their initial template")
  await page.keyboard.press("Escape")
  assert.equal(await waiting.count(), 0, "edits keep the previous design visible")
  assert.equal(
    requests[1].currentHtml,
    undefined,
    "the renderer does not send the full page for patches"
  )
  const beforePatch = manager.get("ds_browser")
  const result = await executeDesignPatch({
    html: beforePatch.state.html,
    artifactRevision: beforePatch.state.artifactRevision ?? 0,
    instruction: requests[1].prompt,
    request: requests[1].patch!,
    tweaks: beforePatch.state.tweaks ?? null,
    signal: new AbortController().signal,
    status: (patchStatus) => emitters[1]({ type: "patch_status", patchStatus }),
    validate: async () => [],
    complete: async (messages) => {
      const context = JSON.parse(messages[1].content)
      assert.ok(
        !messages[1].content.includes("test-business-run"),
        "source scripts stay out of model context"
      )
      if (!context.targets.length)
        return {
          content: JSON.stringify({ action: "target", targetIds: [context.directory[0].targetId] })
        }
      const heading = context.directory.find((n: { tag: string }) => n.tag === "h1")
      return {
        content: JSON.stringify({
          protocol: "design-patch/1",
          contextId: context.contextId,
          baseArtifactRevision: context.baseArtifactRevision,
          summary: "主标题已局部更新",
          operations: [
            {
              op: "set_text",
              targetId: heading.targetId,
              expectedHash: heading.hash,
              text: "局部更新成功"
            }
          ]
        })
      }
    }
  })
  const candidate = result.candidate
  emitters[1]({
    type: "done",
    html: candidate.html,
    tweaks: candidate.tweaks,
    artifactPath: "/workspace/design.html",
    patchResult: {
      patch: candidate.patch,
      baseSourceHash: candidate.baseSourceHash,
      baseTweakRevision: candidate.baseTweakRevision,
      tweakReads: candidate.tweakReads,
      tweakUpdates: candidate.tweakUpdates
    }
  })
  completions[1]()
  await page.frameLocator("iframe").getByText("局部更新成功", { exact: true }).waitFor()
  assert.equal(
    await page.locator("iframe").evaluate((frame) => {
      const win = (frame as HTMLIFrameElement).contentWindow as Window & { savedHeading?: Element }
      return win.savedHeading === win.document.querySelector("h1")
    }),
    true,
    "live patches preserve node identity"
  )
  assert.equal(
    await page
      .locator("iframe")
      .evaluate(
        (frame) =>
          (frame as HTMLIFrameElement).contentDocument!.documentElement.dataset
            .designPreviewInstance
      ),
    finalIdentity
  )
  await page.getByRole("button", { name: "预览", exact: true }).click()
  await page.frameLocator("iframe").locator("button").click()
  assert.equal(
    await page
      .locator("iframe")
      .evaluate(
        (frame) =>
          ((frame as HTMLIFrameElement).contentWindow as Window & { clicks: number }).clicks
      ),
    1,
    "direct event listeners survive live patches"
  )
  await page.getByTitle("撤销局部修改").click()
  await page.frameLocator("iframe").getByText("后台完成的设计", { exact: true }).waitFor()
  await page.getByTitle("重做局部修改").click()
  await page.frameLocator("iframe").getByText("局部更新成功", { exact: true }).waitFor()
  assert.equal(
    await page.evaluate(() => (window as unknown as { businessRuns: number }).businessRuns),
    1,
    "patch, undo and redo do not reexecute business scripts"
  )
  await page.getByRole("button", { name: "注释", exact: true }).click()
  await page.frameLocator("iframe").getByText("局部更新成功", { exact: true }).click()
  await page.getByPlaceholder("输入批注内容… (Shift+Enter 换行)").fill("只修改这个标题的颜色")
  await page.getByRole("button", { name: "发送 →", exact: true }).click()
  await page.getByRole("button", { name: "■ 停止", exact: true }).waitFor()
  assert.equal(requests[2].kind, "patch")
  assert.ok(requests[2].patch!.targets[0].nodeId, "comments carry a stable source identity")
  assert.equal(
    requests[2].patch!.targets[0].artifactRevision,
    manager.get("ds_browser").state.artifactRevision
  )
  emitters[2]({ type: "error", error: "模拟模型失败" })
  completions[2]()
  await page.getByText(/模拟模型失败/).waitFor()
  assert.equal(
    manager.get("ds_browser").state.html,
    candidate.html,
    "failed local edits retain the committed page"
  )
  const styleIssues = await page.locator("iframe").evaluate((frame, probeSource) => {
    const win = (frame as HTMLIFrameElement).contentWindow!
    const heading = win.document.querySelector<HTMLElement>("h1")!
    const probe = Reflect.get(win, "eval")(`(${probeSource})`)
    const check = { targetId: heading.dataset.designNode, property: "color", value: "#aa0000" }
    const initial = probe([check])
    const style = win.document.createElement("style")
    style.textContent = "h1{color:blue!important}"
    win.document.head.appendChild(style)
    const overridden = probe([check])
    style.remove()
    return { initial, overridden }
  }, designPatchStyleProbe.toString())
  assert.deepEqual(
    styleIssues.initial,
    [],
    "computed style validation accepts the effective parameter color"
  )
  assert.equal(
    styleIssues.overridden.length,
    1,
    "computed style validation catches !important overriding the requested value"
  )
  const statePage = await browser.newPage()
  try {
    await statePage.setContent(
      '<style>button{color:black}button:hover{color:red}[data-design-node="n_state"]:hover{color:blue}</style><button id="state" data-design-node="n_state">state</button>'
    )
    const cdp = await statePage.context().newCDPSession(statePage)
    let attached = false
    const driver = {
      executeJavaScript: (code: string) => statePage.evaluate(code),
      debugger: {
        isAttached: () => attached,
        attach: () => {
          attached = true
        },
        detach: () => {
          attached = false
        },
        sendCommand: (method: string, params?: object) => cdp.send(method as never, params as never)
      }
    }
    const checks = [{ targetId: "n_state", property: "color", value: "blue", state: "hover" }]
    assert.deepEqual(
      await inspectDesignPatchStyles(driver, checks, 1440),
      [],
      "hover state is validated in Chromium"
    )
    await statePage.addStyleTag({ content: "#state:hover{color:red!important}" })
    assert.equal(
      (await inspectDesignPatchStyles(driver, checks, 1440)).length,
      1,
      "hover specificity conflicts are detected"
    )
    await cdp.detach()
  } finally {
    await statePage.close()
  }
  const recoveryRevision = (manager.get("ds_browser").state.artifactRevision ?? 0) + 1
  await page.evaluate((revision) => {
    let dropped = false
    window.addEventListener(
      "message",
      (event) => {
        if (
          !dropped &&
          event.data?.type === "__design_live_applied" &&
          event.data.revision === revision
        ) {
          dropped = true
          event.stopImmediatePropagation()
        }
      },
      true
    )
  }, recoveryRevision)
  await page.getByTitle("撤销局部修改").click()
  await page.waitForFunction(
    (instance) =>
      document.querySelector("iframe")?.contentDocument?.documentElement?.dataset
        .designPreviewInstance !== instance,
    finalIdentity
  )
  await page.frameLocator("iframe").getByText("后台完成的设计", { exact: true }).waitFor()
  assert.equal(
    emitters.length,
    3,
    "a lost local ACK recovers from the committed snapshot without invoking the model"
  )
  const originalCount = manager.list().length
  await startDraft()
  await page.getByRole("button", { name: "选择设计系统：未选择", exact: true }).click()
  await page.getByRole("dialog", { name: "选择设计系统", exact: true }).getByRole("button", { name: /财富管理/ }).click()
  await page.getByRole("button", { name: "用于本次设计", exact: true }).click()
  await page.getByRole("button", { name: "选择工作目录", exact: true }).click()
  await page.getByTitle(/工作目录：.*selected/).waitFor()
  await page.getByRole("button", { name: "选择模板", exact: true }).click()
  await page.getByRole("group", { name: "模板归属", exact: true }).getByRole("button", { name: "公共模板", exact: true }).click()
  await page.getByRole("button", { name: "下一页模板" }).click()
  await page.getByRole("button", { name: "选择模板 5模板预览", exact: true }).click()
  await templateDialog.getByRole("button", { name: "关联此模板" }).click()
  await page.getByRole("button", { name: "更换页面模板：模板 5" }).waitFor()
  const format = page.getByRole("group", { name: "输出格式" })
  assert.equal(await format.getByRole("button", { name: "矢量图" }).isDisabled(), true)
  assert.equal(await page.getByRole("button", { name: "新建空白画布", exact: true }).isEnabled(), true)
  await page.getByRole("button", { name: "设计设置" }).click()
  assert.equal(await page.getByRole("radio").count(), 0)
  assert.equal(await page.getByText("设计方式", { exact: true }).count(), 0)
  await page.keyboard.press("Escape")
  await composerMenu("导入 Figma .fig")
  await page.waitForFunction(() => !!window.canvasImport.figRequest)
  const figRequest = await page.evaluate(() => window.canvasImport.figRequest)
  assert.deepEqual(Object.keys(figRequest!).sort(), ["requestId", "workspaceParentPath"])
  assert.equal(figRequest?.workspaceParentPath, "/workspace/selected")
  await page.getByRole("button", { name: /导入 HTML \/ ZIP/ }).click()
  await page.getByRole("dialog", { name: "确认导入 HTML / ZIP" })
    .getByRole("button", { name: "取消", exact: true }).click()
  assert.equal(manager.list().length, originalCount, "cancelled imports do not create sessions")
  await page.getByRole("button", { name: "从网页导入", exact: false }).click()
  await page.getByRole("textbox", { name: "浏览器地址栏" }).waitFor()
  await page.getByRole("region", { name: "选择当前网页的用途" }).getByRole("button", { name: "取消", exact: true }).click()
  await page.getByRole("button", { name: "设计设置" }).click()
  assert.equal(await page.getByRole("radio").count(), 0)
  assert.equal(await page.getByText("设计方式", { exact: true }).count(), 0)
  await page.getByRole("button", { name: /当前会话记忆/ }).click()
  await page.getByRole("button", { name: /开启当前会话/ }).click()
  await page.getByRole("button", { name: /当前会话表达风格/ }).click()
  await page.getByRole("button", { name: /^精简/ }).click()
  await page.getByRole("button", { name: "上传需求文件", exact: true }).click()
  await page.getByTestId("design-draft").getByText("requirement.md", { exact: true }).waitFor()
  await page.keyboard.press("Escape")
  await page.getByRole("button", { name: "上传需求文件", exact: true }).waitFor({ state: "detached" })
  assert.equal(manager.list().length, originalCount, "draft configuration never persists a session")
  await input.fill("直接生成工作台")
  await page.waitForFunction(() => {
    const send = Array.from(document.querySelectorAll("button")).find(
      (button) => button.textContent?.trim() === "▶ 发送"
    ) as HTMLButtonElement | undefined
    return Boolean(send && !send.disabled)
  })
  await page.getByRole("button", { name: "▶ 发送", exact: true }).evaluate(button => {
    const send = button as HTMLButtonElement
    send.click()
    send.click()
  })
  await page.getByRole("button", { name: "■ 停止", exact: true }).waitFor()
  const sentId = requests.at(-1)!.designSessionId
  assert.equal(manager.list().length, originalCount + 1)
  assert.equal(requests.filter(r => r.designSessionId === sentId).length, 1)
  assert.equal(manager.get(sentId).workspacePath, `/workspace/selected/${sentId}`)
  assert.deepEqual(manager.get(sentId).settings, { memoryEnabled: true, outputStyle: "concise" })
  assert.match(requests.at(-1)!.prompt, /需求附件内容/)
  assert.match(requests.at(-1)!.prompt, /模板内容 5/)
  manager.stop(sentId)
  completions.at(-1)!()

  // Reopen the exact pre-submit state as an idle legacy design to exercise editor-only changes.
  const createdId = "ds_idle_style"
  const initial = promptSeeds.get(sentId)!
  manager.create({ ...initial, id: createdId, meta: { ...initial.meta, id: createdId },
    workspacePath: `/workspace/selected/${createdId}` })
  await openRow(createdId)
  assert.equal(manager.get(createdId).state.selectedDesignSystemId, "wealth")
  assert.equal(manager.get(createdId).state.creationSelection?.template.name, "模板 5")
  assert.equal(manager.get(createdId).state.attachedFiles?.[0].content, "需求附件内容")
  const originalRequirement = manager.get(createdId).state.creationSelection!.requirement
  const lockedNullId = "ds_locked_without_system"
  manager.create({
    id: lockedNullId,
    meta: { id: lockedNullId, title: "未选择系统的锁定稿", createdAt: 1, updatedAt: 1 },
    workspacePath: `/workspace/selected/${lockedNullId}`,
    state: {
      ...createDesignState(),
      html: "<!doctype html><html><body><h1>已锁定页面</h1></body></html>",
      generationState: "done",
      selectedDesignSystemId: null
    }
  })
  await openRow(lockedNullId)
  const lockedNullHeader = page.locator("header").first()
  await lockedNullHeader.getByRole("button", { name: "设计系统库", exact: true }).waitFor()
  assert.equal(await lockedNullHeader.getByRole("button", { name: /^选择设计系统/ }).count(), 0)
  await lockedNullHeader.getByRole("button", { name: "设计系统库", exact: true }).click()
  const lockedNullDialog = page.getByRole("dialog", { name: "设计系统库", exact: true })
  await lockedNullDialog.getByRole("button", { name: "浏览设计资源", exact: true }).waitFor()
  await lockedNullDialog.getByRole("button", { name: "关闭", exact: true }).click()
  await openRow(createdId)
  await page.locator("textarea").first().fill("尚未发送的设计需求")
  await page.getByRole("button", { name: "选择设计系统：财富管理", exact: true }).click()
  const systemDialog = page.getByRole("dialog", { name: "选择设计系统", exact: true })
  await systemDialog.getByRole("button", { name: "用于本次设计", exact: true }).click()
  await page.getByRole("button", { name: "更换页面模板：模板 5", exact: true }).waitFor()
  assert.equal(manager.get(createdId).state.creationSelection?.template.name, "模板 5",
    "selecting the same style retains the page template")
  await page.getByRole("button", { name: "选择设计系统：财富管理", exact: true }).click()
  await systemDialog.getByRole("button", { name: /Neutral Modern/ }).click()
  await systemDialog.getByRole("button", { name: "用于本次设计", exact: true }).click()
  await page.getByRole("button", { name: "选择设计系统：Neutral Modern", exact: true }).waitFor()
  await reloadSession()
  await page.getByRole("button", { name: "选择设计系统：Neutral Modern", exact: true }).waitFor()
  const restyled = manager.get(createdId)
  assert.equal(restyled.state.selectedDesignSystemId, "neutral-modern")
  assert.equal(restyled.meta.designSystemId, "neutral-modern")
  assert.equal(restyled.meta.designSystemName, "Neutral Modern")
  assert.equal(restyled.state.creationSelection?.designSystemId, "neutral-modern")
  assert.equal(restyled.state.creationSelection?.template.mode, "none")
  assert.equal(await page.getByRole("group", { name: "页面模板", exact: true }).count(), 0)
  assert.deepEqual(restyled.state.creationSelection?.requirement, originalRequirement)
  assert.equal(restyled.state.attachedFiles?.[0].content, "需求附件内容")
  assert.equal(await page.locator("textarea").first().inputValue(), "尚未发送的设计需求")
  await page.getByRole("button", { name: "选择设计系统：Neutral Modern", exact: true }).click()
  await systemDialog.getByRole("button", { name: "不使用设计系统", exact: true }).click()
  await page.getByRole("button", { name: "选择设计系统：未选择", exact: true }).click()
  await systemDialog.getByRole("button", { name: /财富管理/ }).click()
  await systemDialog.getByRole("button", { name: "用于本次设计", exact: true }).click()
  await page.getByRole("button", { name: "选择设计系统：财富管理", exact: true }).waitFor()
  await composerMenu("关联页面模板")
  await templateDialog.getByRole("button", { name: "选择模板", exact: true }).click()
  await templateDialog.getByRole("group", { name: "模板归属", exact: true }).getByRole("button", { name: "公共模板", exact: true }).click()
  await templateDialog.getByRole("button", { name: "下一页模板", exact: true }).press("Enter")
  await templateDialog.getByRole("button", { name: "选择模板 5模板预览", exact: true }).click()
  await templateDialog.getByRole("button", { name: "关联此模板", exact: true }).click()
  await page.getByRole("button", { name: "更换页面模板：模板 5", exact: true }).waitFor()
  console.log("PASS style changes before conversation clear templates and persist without losing requirements or input")
  await page.getByRole("button", { name: "更换页面模板：模板 5", exact: true }).click()
  await templateDialog.getByRole("button", { name: "上一页模板", exact: true }).click()
  await templateDialog.getByRole("button", { name: "选择模板 3模板预览", exact: true }).click()
  await templateDialog.getByRole("button", { name: "关联此模板", exact: true }).click()
  await page.getByRole("button", { name: "更换页面模板：模板 3", exact: true }).waitFor()
  await reloadSession()
  await page.getByRole("button", { name: "更换页面模板：模板 3", exact: true }).waitFor()
  const reassociated = manager.get(createdId)
  assert.equal(reassociated.workspacePath, `/workspace/selected/${createdId}`)
  assert.equal(reassociated.state.selectedDesignSystemId, "wealth")
  assert.deepEqual(reassociated.state.creationSelection!.requirement, originalRequirement,
    "changing a template preserves the requirement association")
  assert.equal(reassociated.state.attachedFiles?.[0].content, "需求附件内容")
  await page.locator("textarea").first().fill("直接生成一个模板测试页面")
  await page.getByRole("button", { name: "▶ 发送", exact: true }).click()
  await page.getByRole("button", { name: "■ 停止", exact: true }).waitFor()
  const creationRequest = requests.at(-1)!
  assert.match(creationRequest.prompt, /模板内容 3/)
  assert.doesNotMatch(creationRequest.prompt, /模板内容 5/)
  assert.match(creationRequest.prompt, /需求附件内容/)
  assert.equal(
    creationRequest.cleanUserMsg,
    "直接生成一个模板测试页面",
    "reference HTML stays out of chat"
  )
  emitters.at(-1)!({ type: "error", error: "测试结束" })
  completions.at(-1)!()
  await page.getByText(/测试结束/).waitFor()
  assert.equal(await page.getByRole("button", { name: /选择设计系统/ }).count(), 0)
  await page.getByRole("button", { name: "查看设计系统：财富管理", exact: true }).click()
  const inspectSystem = page.getByRole("dialog", { name: "本次设计使用的规范", exact: true })
  assert.equal(await inspectSystem.getByRole("button", { name: "用于本次设计", exact: true }).count(), 0,
    "the style is locked once the first conversation has started, including failed runs")
  await inspectSystem.getByRole("button", { name: "管理设计系统", exact: true }).waitFor()
  await inspectSystem.getByRole("button", { name: "浏览设计资源", exact: true }).waitFor()
  await inspectSystem.getByRole("button", { name: "关闭", exact: true }).click()
  await page.getByRole("button", { name: "更换页面模板：模板 3", exact: true }).click()
  await templateDialog.getByRole("button", { name: "选择模板 4模板预览", exact: true }).click()
  await templateDialog.getByRole("button", { name: "关联此模板", exact: true }).click()
  await page.getByRole("button", { name: "更换页面模板：模板 4", exact: true }).waitFor()
  assert.equal(await page.getByRole("button", { name: "🔄 重试", exact: true }).count(), 0,
    "changing the initial template clears stale retry prompts")
  await page.locator("textarea").first().fill("直接生成更新后的模板页面")
  await page.getByRole("button", { name: "▶ 发送", exact: true }).click()
  await page.getByRole("button", { name: "■ 停止", exact: true }).waitFor()
  assert.match(requests.at(-1)!.prompt, /模板内容 4/)
  assert.doesNotMatch(requests.at(-1)!.prompt, /模板内容 3|模板内容 5/)
  emitters.at(-1)!({ type: "error", error: "模板切换测试结束" })
  completions.at(-1)!()
  await page.getByText("模板切换测试结束", { exact: false }).waitFor()
  console.log("PASS editor template changes preserve workspace/requirements/design system and invalidate stale retries")

  // Opening the browser only presents confirmation. Capture requires the primary action.
  await startDraft()
  await page.getByRole("button", { name: "选择设计系统：未选择", exact: true }).click()
  await systemDialog.getByRole("button", { name: /财富管理/ }).click()
  await systemDialog.getByRole("button", { name: "用于本次设计", exact: true }).click()
  const beforeCancelledImport = manager.list().length
  const openReference = async () => {
    await page.getByRole("button", { name: /从网页导入/ }).click()
    await page.getByRole("button", { name: "添加为参考", exact: true }).click()
  }
  const confirmReference = page.getByRole("button", { name: "确认并添加参考", exact: true })
  const region = page.getByRole("region", { name: "选择当前网页的用途" })
  await openReference()
  const requestCountBeforeOpen = await page.evaluate(() => window.importFixture.requests.length)
  assert.equal(await page.getByRole("textbox", { name: "浏览器地址栏" }).count(), 1)
  assert.equal(await page.getByRole("dialog").count(), 0)
  assert.equal(requestCountBeforeOpen, 0)
  await page.evaluate(() => { window.importFixture.mode = "waiting" })
  await confirmReference.click()
  await page.getByText("等待测试页面渲染", { exact: true }).waitFor()
  await region.getByRole("button", { name: "取消导入", exact: true }).click()
  await page.waitForFunction(() => !window.importFixture.pending)
  assert.equal(manager.list().length, beforeCancelledImport)

  await openReference()
  await page.evaluate(() => { window.importFixture.mode = "finish-fail" })
  await confirmReference.click()
  await page.getByRole("alert").filter({ hasText: "页面还原任务已过期" }).waitFor()
  assert.equal(manager.list().length, beforeCancelledImport)
  await page.waitForFunction(() => window.importFixture.finished.some(item => !item.keep))

  await page.evaluate(() => { window.importFixture.mode = "login" })
  await confirmReference.click()
  await page.getByRole("alert").filter({ hasText: "请先完成登录" }).waitFor()
  const runsBeforeCapture = requests.length
  await page.getByRole("button", { name: "仍然导入当前页面", exact: true }).click()
  await page.getByText("页面参考", { exact: true }).waitFor()
  await page.getByRole("status").filter({ hasText: "页面已添加为参考，可补充需求后发送" }).waitFor()
  await page.evaluate(() => { window.importFixture.mode = "success" })
  const referenceId = (await page.evaluate(() => localStorage.getItem("design_last_session")))!
  const referenceState = manager.get(referenceId).state
  assert.equal(referenceState.selectedDesignSystemId, "wealth", "reference creation keeps the draft style")
  assert.equal(referenceState.messages.length, 0, "capture does not send or fabricate a conversation turn")
  assert.equal(referenceState.html, "", "capture stays out of the design canvas")
  assert.equal(referenceState.generationState, "idle")
  assert.equal(referenceState.attachedFiles?.[0].sourceUrl, "https://example.com/design")
  assert.equal(requests.length, runsBeforeCapture, "capture never invokes a model")
  assert.equal(await page.getByRole("button", { name: "▶ 发送", exact: true }).isEnabled(), true,
    "a captured reference may also be sent explicitly without additional requirements")
  await page.getByRole("button", { name: /选择设计系统/ }).waitFor()
  assert.equal(await page.getByRole("button", { name: /选择设计系统/ }).count(), 1,
    "capturing a reference does not lock the design style")
  assert.equal(await page.locator('iframe[title="Design Preview"]').count(), 0)
  assert.equal(await page.evaluate(() => window.importFixture.requests.at(-1)!.source), "current-browser")
  assert.equal(await page.evaluate(() => window.importFixture.requests.every(request => request.source === "current-browser")), true)
  assert.equal(await page.getByRole("button", { name: "添加为页面参考", exact: true }).count(), 0,
    "successful capture closes the browser confirmation surface")
  console.log("PASS URL import progress, cancellation and login/current-page recovery")

  await page.locator("textarea").first().fill("直接生成，参考此页面制作我的产品介绍")
  await composerMenu("从网页导入")
  await page.getByRole("button", { name: "添加为页面参考", exact: true }).click()
  await confirmReference.click()
  await page.waitForFunction(() => document.querySelectorAll(".design-composer-box")[0]?.textContent?.includes("2/3 个文件"))
  assert.equal(await page.locator("textarea").first().inputValue(), "直接生成，参考此页面制作我的产品介绍",
    "adding another reference preserves typed requirements")
  assert.equal(manager.get(referenceId).state.messages.length, 0)
  await reloadSession()
  await page.getByText("页面参考", { exact: true }).first().waitFor()
  assert.equal(manager.get(referenceId).state.attachedFiles?.length, 2, "references survive reopening")
  await page.locator(".design-composer-box").getByText("页面参考", { exact: true }).last()
    .locator("..").getByRole("button", { name: "移除", exact: true }).click()
  await page.getByRole("button", { name: "▶ 发送", exact: true }).click()
  await page.getByRole("button", { name: "■ 停止", exact: true }).waitFor()
  const referenceRequest = requests.at(-1)!
  assert.equal(requests.length, runsBeforeCapture + 1)
  assert.match(referenceRequest.prompt, /参考此页面制作我的产品介绍/)
  assert.match(referenceRequest.prompt, /<h1>链接页面<\/h1>/)
  assert.match(referenceRequest.prompt, /https:\/\/example.com\/design/)
  assert.match(referenceRequest.prompt, /\/workspace\/capture\/[^/]+\/index.html/)
  assert.equal(referenceRequest.cleanUserMsg, "直接生成，参考此页面制作我的产品介绍")
  assert.equal(referenceRequest.kind, "agent", "a reference-only request starts a new design")
  assert.equal(referenceRequest.isIteration ?? false, false, "the reference is not an editable design")
  assert.equal(referenceRequest.currentHtml, undefined, "reference HTML is not the current canvas")
  assert.ok(!referenceRequest.sourceArtifactPath, "the reference snapshot is not an editable source artifact")
  assert.equal(manager.get(referenceId).state.messages[0].attachments?.[0].kind, "link")
  assert.equal(manager.get(referenceId).state.attachedFiles, null, "reference is consumed by the explicit send")
  emitters.at(-1)!({ type: "done", html: "<!DOCTYPE html><html><body><h1>用户自己的设计</h1></body></html>" })
  completions.at(-1)!()
  await page.frameLocator('iframe[title="Design Preview"]').getByText("用户自己的设计", { exact: true }).waitFor()
  const existingDesign = manager.get(referenceId).state
  await page.locator("textarea").first().fill("已有设计中的未发送需求")
  await page.getByRole("button", { name: "更多上传选项", exact: true }).click()
  await page.getByRole("menuitem", { name: "从网页导入", exact: false }).click()
  await page.getByRole("button", { name: "添加为页面参考", exact: true }).click()
  await confirmReference.click()
  await page.locator(".design-composer-box").getByText("页面参考", { exact: true }).waitFor()
  const afterReference = manager.get(referenceId).state
  assert.equal(afterReference.html, existingDesign.html, "adding a reference preserves the existing design")
  assert.deepEqual(afterReference.messages, existingDesign.messages, "adding a reference preserves conversation history")
  assert.equal(afterReference.inputValue, "已有设计中的未发送需求")
  assert.equal(requests.length, runsBeforeCapture + 1)
  await page.locator("textarea").first().fill("")
  await page.getByRole("button", { name: "▶ 发送", exact: true }).click()
  await page.getByRole("button", { name: "■ 停止", exact: true }).waitFor()
  assert.equal(requests.length, runsBeforeCapture + 2)
  assert.match(requests.at(-1)!.prompt, /参考链接页面/)
  assert.equal(requests.at(-1)!.isIteration, true, "adding a reference to an existing design keeps editing that design")
  assert.equal(requests.at(-1)!.sourceArtifactPath, existingDesign.artifactPath, "the current design remains the source, not the reference attachment")
  emitters.at(-1)!({ type: "error", error: "参考附件发送测试结束" })
  completions.at(-1)!()
  await page.getByText("参考附件发送测试结束", { exact: false }).waitFor()
  assert.equal(manager.get(referenceId).state.attachedFiles?.length, 1,
    "failed reference send restores the composer attachment")
  const restoredReference = page.locator(".design-composer-box").getByText("页面参考", { exact: true }).last()
  await restoredReference.locator("..").getByRole("button", { name: "移除", exact: true }).click()
  await restoredReference.waitFor({ state: "detached" })
  const referenceCleanupDeadline = Date.now() + 5000
  while ((manager.get(referenceId).state.attachedFiles?.length ?? 0) !== 0) {
    assert.ok(Date.now() < referenceCleanupDeadline, "restored reference attachment is removed")
    await new Promise<void>((resolve) => setTimeout(resolve, 20))
  }
  assert.equal(await page.evaluate(() => {
    const fixture = window.importFixture
    const successfulIds = fixture.finished.filter(item => item.keep).map(item => item.requestId)
    return successfulIds.length === new Set(successfulIds).size
  }), true, "each capture is finalized only once with keep=true")
  console.log("PASS captured links remain removable persistent references until explicit send, without replacing an existing design")

  // The same live page can become an editable baseline in a separate session.
  const initialWebpageDraft = "  将页面标题改为我的产品，保留其他内容\n保持其余布局。  "
  const latestWebpageDraft = "  将页面标题改为我的产品，保留其他内容\n补充：保留原来的导航。  "
  await page.locator("textarea").first().fill(initialWebpageDraft)
  const designBeforeEditingPage = structuredClone(manager.get(referenceId))
  const runsBeforeEditingPage = requests.length
  const sessionsBeforeEditingPage = manager.list().length
  for (const [mode, error] of [["save-fail", "磁盘写入失败"], ["finish-fail", "页面还原任务已过期"]]) {
    await page.getByRole("button", { name: "更多上传选项", exact: true }).click()
    await page.getByRole("menuitem", { name: "从网页导入", exact: true }).click()
    await page.evaluate(value => { window.importFixture.mode = value }, mode)
    await page.getByRole("button", { name: "确认页面并编辑", exact: true }).click()
    await page.getByRole("alert").filter({ hasText: error }).waitFor()
    assert.equal(manager.list().length, sessionsBeforeEditingPage, "failed editing imports create no empty sessions")
    assert.equal(manager.get(referenceId).state.html, designBeforeEditingPage.state.html)
    assert.equal(await page.locator("textarea").first().inputValue(), initialWebpageDraft,
      "a failed webpage import preserves the unsent draft")
    await page.getByRole("region", { name: "选择当前网页的用途" }).getByRole("button", { name: "取消", exact: true }).click()
  }
  await page.evaluate(() => { window.importFixture.mode = "login" })
  await page.getByRole("button", { name: "更多上传选项", exact: true }).click()
  await page.getByRole("menuitem", { name: "从网页导入", exact: true }).click()
  await page.getByRole("button", { name: "确认页面并编辑", exact: true }).click()
  await page.getByRole("alert").filter({ hasText: "请先完成登录" }).waitFor()
  await page.locator("textarea").first().fill(latestWebpageDraft)
  await page.getByRole("button", { name: "仍然导入当前页面", exact: true }).click()
  await page.frameLocator('iframe[title="Design Preview"]').getByRole("heading", { name: "链接页面", exact: true }).waitFor()
  await page.evaluate(() => { window.importFixture.mode = "success" })
  const editingPageId = (await page.evaluate(() => localStorage.getItem("design_last_session")))!
  assert.notEqual(editingPageId, referenceId, "editing a webpage creates a separate design")
  const editingPage = manager.get(editingPageId)
  assert.match(editingPage.state.html, /链接页面/)
  assert.equal(editingPage.state.generationState, "done")
  assert.equal(editingPage.state.inputValue, latestWebpageDraft,
    "editing a webpage carries the latest unsent text, including whitespace, into the new session")
  assert.equal(await page.locator("textarea").first().inputValue(), latestWebpageDraft)
  assert.equal(editingPage.state.attachedFiles?.length ?? 0, 0, "the editing baseline is not a reference attachment")
  assert.equal(manager.get(referenceId).state.selectedDesignSystemId, "wealth", "the source keeps its style")
  assert.equal(editingPage.meta.designSystemId, null, "the captured page has no system in the directory")
  assert.equal(editingPage.state.selectedDesignSystemId, null, "a new design system does not restyle the captured page")
  assert.equal(editingPage.state.artifactPath, `/workspace/.cmb-design/${editingPageId}_design-main/index.html`)
  assert.equal(requests.length, runsBeforeEditingPage, "opening a webpage for editing never calls a model")
  assert.equal(manager.get(referenceId).state.html, designBeforeEditingPage.state.html)
  assert.deepEqual(manager.get(referenceId).state.messages, designBeforeEditingPage.state.messages)
  await reloadSession()
  await page.frameLocator('iframe[title="Design Preview"]').getByRole("heading", { name: "链接页面", exact: true }).waitFor()
  assert.equal(await page.locator("textarea").first().inputValue(), latestWebpageDraft,
    "the unsent draft survives reopening the imported webpage")
  await page.getByRole("button", { name: "▶ 发送", exact: true }).click()
  await page.getByRole("button", { name: "■ 停止", exact: true }).waitFor()
  assert.equal(requests.at(-1)!.isIteration, true)
  assert.equal(requests.at(-1)!.kind, "patch", "small edits use the existing localized patch flow")
  assert.equal(requests.at(-1)!.designSessionId, editingPageId)
  assert.equal(requests.at(-1)!.cleanUserMsg, latestWebpageDraft.trim(),
    "the preserved draft is only sent when the user explicitly clicks Send")
  assert.match(manager.get(editingPageId).state.html, /链接页面/)
  assert.equal(requests.at(-1)!.sourceArtifactPath, editingPage.state.artifactPath)
  emitters.at(-1)!({ type: "error", error: "网页局部编辑测试结束" })
  completions.at(-1)!()
  await page.getByText("网页局部编辑测试结束", { exact: false }).waitFor()
  await page.locator("textarea").first().fill("新增页面筛选交互功能，保留当前页面结构和样式")
  await page.getByRole("button", { name: "▶ 发送", exact: true }).click()
  await page.getByRole("button", { name: "■ 停止", exact: true }).waitFor()
  assert.equal(requests.at(-1)!.isIteration, true)
  assert.equal(requests.at(-1)!.kind, "agent")
  assert.equal(requests.at(-1)!.cleanUserMsg, "新增页面筛选交互功能，保留当前页面结构和样式",
    "Send reads the latest input even when typing skips workspace renders")
  assert.match(requests.at(-1)!.currentHtml!, /链接页面/)
  assert.equal(requests.at(-1)!.sourceArtifactPath, editingPage.state.artifactPath)
  emitters.at(-1)!({ type: "error", error: "网页编辑测试结束" })
  completions.at(-1)!()
  await page.getByText("网页编辑测试结束", { exact: false }).waitFor()
  console.log("PASS webpage editing opens the captured HTML without a model, preserves the previous design, survives reload and iterates on its baseline")

  // Preserve the complete pending composer, not just its text, when adopting another webpage.
  const composer = page.locator(".design-composer-box")
  await page.getByRole("button", { name: "添加附件", exact: true }).click()
  await composer.getByText("requirement.md", { exact: true }).waitFor()
  await composerMenu("从网页导入")
  await page.getByRole("button", { name: "添加为页面参考", exact: true }).click()
  await confirmReference.click()
  await composer.getByText("页面参考", { exact: true }).waitFor()
  await composerMenu("关联代码")
  await page.getByRole("button", { name: "＋ 粘贴代码", exact: true }).click()
  await page.getByPlaceholder("在这里粘贴或编辑代码...").fill("export const draftColor = 'blue'")
  await page.getByRole("button", { name: "确认关联 (1 个文件)", exact: true }).click()
  const attachDraftScreenshot = async () => {
    await page.evaluate(() => { window.designAttachmentBatch = [{ filePath: "/workspace/draft.png", grant: "image-grant" }] })
    await page.getByRole("button", { name: "添加附件", exact: true }).click()
    await composer.getByText("draft.png", { exact: true }).waitFor()
    await page.evaluate(() => { delete window.designAttachmentBatch })
  }
  await attachDraftScreenshot()
  await page.locator("textarea").first().fill("/草稿技能")
  await page.getByText("草稿技能", { exact: true }).click()
  await composer.getByText("已加载", { exact: true }).waitFor()
  const longDraftText = "长文本输入验证，保留最新草稿和光标位置。\n".repeat(2000)
  await page.locator("textarea").first().fill(longDraftText)
  const inputCheck = await page.evaluate(() => {
    const input = document.querySelector("textarea")!
    input.focus()
    input.setSelectionRange(input.value.length, input.value.length)
    const fixture = window as unknown as { designStoreReads: number }
    const before = fixture.designStoreReads
    for (let index = 0; index < 8; index++) document.execCommand("insertText", false, "测")
    return { workspaceUpdates: fixture.designStoreReads - before, value: input.value,
      cursor: input.selectionStart }
  })
  assert.equal(inputCheck.workspaceUpdates, 0, "ordinary typing does not rerender the entire workspace")
  assert.equal(inputCheck.value, longDraftText + "测".repeat(8))
  assert.equal(inputCheck.cursor, inputCheck.value.length, "long-text typing preserves the caret")
  const runsBeforeComposition = requests.length
  await page.locator("textarea").first().dispatchEvent("keydown", { key: "Enter", isComposing: true })
  assert.equal(requests.length, runsBeforeComposition, "IME confirmation does not send the draft")
  assert.equal(await page.locator("textarea").first().inputValue(), inputCheck.value,
    "IME confirmation does not clear the long draft")
  const completeDraftText = "  结合文档、网页参考、代码和截图修改当前页面\n保留我的完整草稿。  "
  await page.locator("textarea").first().fill(completeDraftText)
  await composerMenu("从网页导入")
  // Change models after opening the import so the captured origin is deliberately stale.
  await composer.getByRole("button", { name: /^(Test|选择模型)$/ }).click()
  await page.getByRole("button", { name: "草稿模型（支持图片）", exact: true }).click()
  const draftDeadline = Date.now() + 5000
  while (manager.get(editingPageId).state.inputValue !== completeDraftText ||
    manager.get(editingPageId).state.selectedModelId !== "custom:draft") {
    assert.ok(Date.now() < draftDeadline, "the debounced composer draft is persisted")
    await new Promise<void>((resolve) => setTimeout(resolve, 20))
  }
  const completeDraft = structuredClone(manager.get(editingPageId).state)
  const runsBeforeDraftImport = requests.length
  await page.getByRole("button", { name: "确认页面并编辑", exact: true }).click()
  await page.waitForFunction(sourceId => localStorage.getItem("design_last_session") !== sourceId, editingPageId)
  await page.getByRole("status").filter({ hasText: /网页已还原为 HTML.*转为矢量画布/ }).waitFor()
  const completeDraftId = (await page.evaluate(() => localStorage.getItem("design_last_session")))!
  assert.notEqual(completeDraftId, editingPageId)
  const draftKeys = ["inputValue", "attachedFiles", "attachedImage", "codeContext", "selectedSkill", "selectedModelId"] as const
  const completeDraftImage = completeDraft.attachedFiles?.find(file => file.filename === "draft.png")
  assert.ok(completeDraftImage?.image, "the screenshot is retained as an attached file image")
  assert.equal((completeDraftImage?.image as { mimeType?: string } | undefined)?.mimeType, "image/webp")
  for (const key of draftKeys)
    assert.deepEqual(manager.get(completeDraftId).state[key], completeDraft[key], `${key} survives webpage adoption`)
  assert.equal(manager.get(completeDraftId).state.attachedFiles?.length, 3,
    "the pending document, webpage reference and screenshot are retained without adding the editing baseline as an attachment")
  assert.equal(requests.length, runsBeforeDraftImport, "adoption does not send the pending composer")
  await reloadSession()
  await page.frameLocator('iframe[title="Design Preview"]').getByRole("heading", { name: "链接页面", exact: true }).waitFor()
  assert.equal(await page.locator("textarea").first().inputValue(), completeDraftText)
  await composer.getByText("requirement.md", { exact: true }).waitFor()
  await composer.getByText("页面参考", { exact: true }).waitFor()
  await composer.getByText("untitled-1.ts", { exact: true }).waitFor()
  await composer.getByText("草稿技能", { exact: true }).waitFor()
  await composer.getByText("draft.png", { exact: true }).waitFor()
  await composer.getByRole("button", { name: "草稿模型（支持图片）", exact: true }).waitFor()
  await page.getByRole("button", { name: "▶ 发送", exact: true }).click()
  await page.getByRole("button", { name: "■ 停止", exact: true }).waitFor()
  const completeDraftRequest = requests.at(-1)!
  assert.equal(completeDraftRequest.isIteration, true)
  assert.equal(completeDraftRequest.kind, "agent")
  assert.equal(completeDraftRequest.modelId, completeDraft.selectedModelId)
  assert.deepEqual(completeDraftRequest.attachmentImageIds, [completeDraftImage!.image!.id])
  assert.equal(completeDraftRequest.skill?.path, completeDraft.selectedSkill!.path)
  assert.match(completeDraftRequest.currentHtml!, /链接页面/)
  assert.match(completeDraftRequest.prompt, /requirement\.md/)
  assert.match(completeDraftRequest.prompt, /untitled-1\.ts/)
  const syncedDraft = await page.evaluate(id => window.importFixture.syncedContexts.filter(item => item.designSessionId === id), completeDraftId)
  assert.equal(syncedDraft.find(item => item.kind === "attachments")?.files.length, 3)
  assert.equal(syncedDraft.find((item) => item.kind === "code")?.files[0]?.content, completeDraft.codeContext![0].content)
  for (const key of draftKeys)
    assert.deepEqual(manager.get(editingPageId).state[key], completeDraft[key], "sending the new draft leaves the source draft intact")
  emitters.at(-1)!({ type: "error", error: "完整草稿发送测试结束" })
  completions.at(-1)!()
  await page.getByText("完整草稿发送测试结束", { exact: false }).waitFor()
  assert.equal(manager.get(completeDraftId).state.attachedFiles?.length, 3,
    "failed complete draft send restores all composer attachments")
  await composer.getByText("draft.png", { exact: true }).waitFor()
  const removeRestoredAttachment = async (filename: string) => {
    const chip = composer.getByText(filename, { exact: true }).last()
    await chip.locator("..").getByRole("button", { name: "移除", exact: true }).click()
    await chip.waitFor({ state: "detached" })
  }
  await removeRestoredAttachment("requirement.md")
  await removeRestoredAttachment("页面参考")
  await removeRestoredAttachment("draft.png")
  const restoredCode = composer.getByText("untitled-1.ts", { exact: true })
  await restoredCode.locator("..").getByRole("button", { name: "移除", exact: true }).click()
  await restoredCode.waitFor({ state: "detached" })
  await composer.getByRole("button", { name: "取消会话技能", exact: true }).click()
  const completeDraftCleanupDeadline = Date.now() + 5000
  while ((manager.get(completeDraftId).state.attachedFiles?.length ?? 0) !== 0 ||
    manager.get(completeDraftId).state.codeContext || manager.get(completeDraftId).state.selectedSkill) {
    assert.ok(Date.now() < completeDraftCleanupDeadline, "restored composer attachments are removed")
    await new Promise<void>((resolve) => setTimeout(resolve, 20))
  }
  await attachDraftScreenshot()
  await page.locator("textarea").first().fill("按截图调整当前网页")
  await page.getByRole("button", { name: "▶ 发送", exact: true }).click()
  await page.getByRole("button", { name: "■ 停止", exact: true }).waitFor()
  assert.equal(requests.at(-1)!.isIteration, true, "screenshots without a skill also keep the current HTML baseline")
  assert.match(requests.at(-1)!.currentHtml!, /链接页面/)
  emitters.at(-1)!({ type: "error", error: "截图迭代测试结束" })
  completions.at(-1)!()
  await page.getByText("截图迭代测试结束", { exact: false }).waitFor()
  console.log("PASS complete composer preservation: files, webpage references, screenshot, code, skill and model survive adoption/reload and send against the imported HTML")

  // Enter from requirement mode, then adopt a webpage without losing the requirement context.
  const requirementCases: RequirementDesignEntry[] = [
    {
      source: "local", scope: "function", requirementId: "req-url-local",
      requirementName: "链接还原关联需求", functionName: "FR1 页面改版", workspacePath: "/workspace",
      requirementFilePath: "/workspace/requirements/FR1.md", prompt: "根据需求调整链接页面", htmlId: ""
    },
    {
      source: "space", scope: "full-prd", requirementId: "space:req-url",
      requirementName: "空间需求链接还原", functionName: "完整 PRD 原型", workspacePath: "/workspace",
      requirementFilePath: "space://REQ-URL", requirementContent: "保留需求关联并调整页面",
      prompt: "根据空间需求调整链接页面", htmlId: "ds_req_url_space", htmlFile: "/workspace/previous.html"
    }
  ]
  manager.create({
    id: "ds_req_url_space", meta: { id: "ds_req_url_space", title: "已有需求原型", createdAt: 1, updatedAt: 1 },
    state: {
      ...createDesignState(), html: "<h1>已有需求原型</h1>", generationState: "done", artifactPath: "/workspace/previous.html",
      messages: [{ role: "user", content: "生成需求原型" }, { role: "assistant", content: "已生成需求原型" }]
    },
    workspacePath: "/workspace"
  })
  const readRequirementAssociation = (id: string) => page.evaluate(sessionId => window.designAssociation(sessionId), id)
  const readRequirementSyncs = () => page.evaluate(() =>
    (window as unknown as { importFixture: { requirementSyncs: Array<{
      reqId: string; htmlId: string; htmlFile?: string; workspacePath?: string
    }> } }).importFixture.requirementSyncs
  )
  const openRequirementWebpage = async () => {
    await page.locator("textarea").first().waitFor()
    if (await page.getByRole("button", { name: "从网页导入", exact: false }).count()) {
      await page.getByRole("button", { name: "从网页导入", exact: false }).click()
    } else {
      await page.getByRole("button", { name: "更多上传选项", exact: true }).click()
      await page.getByRole("menu").waitFor()
      const action = page.getByRole("menuitem", { name: "从网页导入", exact: true })
      assert.equal(await action.count(), 1, `webpage entry is missing: ${await page.locator("body").innerText()}`)
      await action.click()
    }
  }
  for (const requirement of requirementCases) {
    await page.locator("#toggle-mode").click()
    await page.evaluate(entry => window.openRequirementDesign(entry), requirement)
    await page.locator("#toggle-mode").click()
    await page.getByText(requirement.requirementName!, { exact: true }).waitFor()
    await page.getByRole("button", { name: "同步到需求", exact: true }).waitFor()
    await page.waitForFunction(
      (reqId) => {
        const id = localStorage.getItem("design_last_session")
        return Boolean(id && window.designAssociation(id)?.requirementId === reqId)
      },
      requirement.requirementId
    )
    const sourceId = (await page.evaluate(() => localStorage.getItem("design_last_session")))!
    await page.waitForFunction(id => Boolean(window.designAssociation(id)), sourceId)
    const sourceAssociation = await readRequirementAssociation(sourceId)
    const originalDesign = structuredClone(manager.get(sourceId))
    assert.equal(originalDesign.workspacePath, requirement.workspacePath)
    if (requirement.source === "local") {
      await openRequirementWebpage()
      await page.getByRole("button", { name: "添加为页面参考", exact: true }).click()
      await confirmReference.click()
      await composer.getByText("页面参考", { exact: true }).waitFor()
      assert.equal(await page.evaluate(() => localStorage.getItem("design_last_session")), sourceId)
      await page.getByText(requirement.requirementName!, { exact: true }).waitFor()
    }
    await page.locator("textarea").first().fill(requirement.prompt)
    const runsBeforeRequirementImport = requests.length
    await openRequirementWebpage()
    await page.getByRole("button", { name: "确认页面并编辑", exact: true }).click()
    await page.waitForFunction(id => localStorage.getItem("design_last_session") !== id, sourceId)
    await page.frameLocator('iframe[title="Design Preview"]').getByRole("heading", { name: "链接页面", exact: true }).waitFor()
    await page.getByText(requirement.requirementName!, { exact: true }).waitFor()
    const importedId = (await page.evaluate(() => localStorage.getItem("design_last_session")))!
    const importedAssociation = (await readRequirementAssociation(importedId))!
    assert.equal(importedAssociation.requirementId, requirement.requirementId)
    assert.equal(importedAssociation.requirementFilePath, requirement.requirementFilePath)
    assert.equal(importedAssociation.scope, requirement.scope)
    assert.equal(importedAssociation.htmlId, importedId)
    assert.equal(importedAssociation.htmlFile, undefined, "a new webpage is pending synchronization")
    assert.deepEqual(await readRequirementAssociation(sourceId), sourceAssociation,
      "the source design retains its requirement association")
    assert.equal(manager.get(sourceId).state.html, originalDesign.state.html)
    assert.deepEqual(manager.get(sourceId).state.messages, originalDesign.state.messages)
    assert.equal(requests.length, runsBeforeRequirementImport)
    assert.equal(await page.locator("textarea").first().inputValue(), requirement.prompt)
    await reloadSession()
    await page.getByText(requirement.requirementName!, { exact: true }).waitFor()
    await page.frameLocator('iframe[title="Design Preview"]').getByRole("heading", { name: "链接页面", exact: true }).waitFor()
    assert.equal(await page.getByRole("button", { name: "同步到需求", exact: true }).isEnabled(), true)
    const syncsBefore = (await readRequirementSyncs()).length
    await page.getByRole("button", { name: "同步到需求", exact: true }).click()
    await page.getByText(requirement.scope === "full-prd" ? "整个需求原型已保存" : "功能原型已保存", { exact: true }).waitFor()
    const syncs = await readRequirementSyncs()
    assert.equal(syncs.length, syncsBefore + (requirement.source === "space" ? 0 : 1))
    if (requirement.source !== "space") {
      assert.equal(syncs.at(-1)!.reqId, requirement.requirementId)
      assert.equal(syncs.at(-1)!.htmlId, importedId)
      assert.equal(syncs.at(-1)!.htmlFile, manager.get(importedId).state.artifactPath)
      assert.equal(syncs.at(-1)!.workspacePath, requirement.workspacePath)
      await page.getByRole("button", { name: "同步到需求", exact: true }).click()
      await page.waitForFunction(count => window.importFixture.requirementSyncs.length > count, syncs.length)
      assert.equal((await readRequirementSyncs()).at(-1)?.workspacePath, requirement.workspacePath)
    }
    const savedAssociation = await readRequirementAssociation(importedId)
    assert.equal(savedAssociation?.workspacePath, requirement.workspacePath)
    assert.equal(savedAssociation?.designWorkspacePath, manager.get(importedId).workspacePath)
    assert.equal((await readRequirementAssociation(importedId))!.htmlFile, manager.get(importedId).state.artifactPath)
    await page.getByRole("button", { name: "返回需求", exact: true }).click()
    assert.equal(await page.evaluate(() => window.requirementDestination()), requirement.requirementId)
    console.log(`PASS ${requirement.source} requirement context survives webpage adoption, reload and synchronization`)
  }
  await page.evaluate(id => localStorage.setItem("design_last_session", id), completeDraftId)
  await reloadSession()
  await page.locator("textarea").first().waitFor()
  assert.equal(await page.getByRole("button", { name: "返回需求", exact: true }).count(), 0,
    "requirement associations never leak into unrelated designs")
  console.log("PASS local and space requirements survive webpage adoption/reload, keep the original design, sync the new artifact and return to the correct requirement")

  if (process.env.DESIGN_URL_IMPORT_ONLY !== "1") {
  await startDraft()
  await page.getByRole("button", { name: "选择设计系统：未选择", exact: true }).click()
  await page.getByRole("dialog", { name: "选择设计系统", exact: true }).getByRole("button", { name: /财富管理/ }).click()
  await page.getByRole("button", { name: "用于本次设计", exact: true }).click()
  await page.getByRole("button", { name: /导入 HTML/ }).click()
  const htmlImport = page.getByRole("dialog", { name: "确认导入 HTML / ZIP" })
  assert.equal(await htmlImport.getByRole("textbox", { name: "设计稿名称" }).inputValue(), "fixture")
  await htmlImport.getByRole("button", { name: "确认导入", exact: true }).click()
  const htmlHeading = page.frameLocator('iframe[title="Design Preview"]').getByRole("heading", { name: "HTML 导入页面" })
  await htmlHeading.waitFor()
  const originalHtmlId = (await page.evaluate(() => localStorage.getItem("design_last_session")))!
  const originalHtml = manager.get(originalHtmlId)
  assert.equal(originalHtml.meta.kind, "import_html")
  assert.equal(await page.getByRole("button", { name: /^重命名设计稿：/ }).count(), 0)
  const workspaceHeader = page.locator("header").first()
  assert.doesNotMatch(await workspaceHeader.locator(":scope > div").first().innerText(), /\/\s*$/)
  if (originalHtml.state.sourceInfo) {
    await workspaceHeader.getByText("HTML 导入", { exact: true }).waitFor()
  }
  const importedRow = sidebar.locator(`[data-design-session-id="${originalHtmlId}"]`)
  await importedRow.hover()
  await importedRow.getByRole("button", { name: /更多操作$/ }).click()
  await page.getByRole("menuitem", { name: "重命名", exact: true }).click()
  const renameDialog = page.getByRole("dialog", { name: "重命名设计" })
  await renameDialog.getByLabel("名称", { exact: true }).fill("本地页面稿")
  await renameDialog.getByRole("button", { name: "保存", exact: true }).click()
  await importedRow.getByTitle("本地页面稿", { exact: true }).waitFor()
  assert.equal(manager.get(originalHtmlId).meta.titleOverride, "本地页面稿")
  assert.equal(originalHtml.state.tweaksOn, true)
  assert.equal(originalHtml.state.selectedDesignSystemId, "wealth")
  assert.equal(await htmlHeading.evaluate(element => getComputedStyle(element).color), "rgb(12, 34, 56)")

  await page.getByRole("button", { name: "更多上传选项", exact: true }).click()
  await page.getByRole("menuitem", { name: "导入 Pixso 到新画布", exact: true }).click()
  const sessionPixso = page.getByRole("dialog", { name: "导入 Pixso 到新画布" })
  const fixturePixsoFile = { name: "fixture.json", mimeType: "application/json", buffer: Buffer.from("[]") }
  await sessionPixso.locator('input[type="file"]').setInputFiles(fixturePixsoFile)
  await sessionPixso.getByRole("button", { name: "创建画布" }).click()
  await page.getByTestId("design-canvas-host").waitFor()
  const pixsoToast = page.getByRole("status").filter({ hasText: "已导入 Pixso 设计" })
  await pixsoToast.waitFor()
  assert.equal(await pixsoToast.evaluate((el) => el.classList.contains("left-4")), true,
    "the import toast moves to the side of the destination canvas")
  const pixsoFromHtmlId = (await page.evaluate(() => localStorage.getItem("design_last_session")))!
  assert.notEqual(pixsoFromHtmlId, originalHtmlId)
  assert.equal(manager.get(pixsoFromHtmlId).state.canvas?.source, "pixso_zip")
  assert.equal(manager.get(pixsoFromHtmlId).state.selectedDesignSystemId, "wealth")
  assert.equal(manager.get(originalHtmlId).state.html, originalHtml.state.html)
  await startDraft()
  await composerMenu("导入 Pixso 到新画布")
  const pixso = page.getByRole("dialog", { name: "导入 Pixso 到新画布" })
  const dropZone = pixso.getByRole("button", { name: "拖拽文件到此处，或点击选择" })
  const dropPixsoFile = async (name: string) => {
    await dropZone.evaluate((element, name) => {
      const dataTransfer = new DataTransfer()
      dataTransfer.items.add(new File(["[]"], name))
      element.dispatchEvent(new DragEvent("drop", { bubbles: true, cancelable: true, dataTransfer }))
    }, name)
  }
  await dropPixsoFile("invalid.txt")
  const pixsoError = pixso.getByRole("alert")
  await pixsoError.waitFor()
  assert.equal(await pixsoError.innerText(), "请选择 Pixso 导出的 .zip 或 .json 文件")
  await dropPixsoFile("fixture.ZIP")
  await pixso.getByText("fixture.ZIP", { exact: true }).waitFor()
  await pixso.getByText("2 个页面", { exact: true }).waitFor()
  await pixso.getByRole("textbox", { name: "设计稿名称" }).fill("Pixso 导入稿")
  await pixso.getByRole("button", { name: "创建画布", exact: true }).click()
  await page.getByTestId("design-canvas-host").waitFor()
  const pixsoId = (await page.evaluate(() => localStorage.getItem("design_last_session")))!
  assert.equal(manager.get(pixsoId).state.canvas?.source, "pixso_zip")
  assert.equal(manager.get(pixsoId).state.selectedDesignSystemId, null, "a new import must not inherit the previous design system")
  assert.equal(manager.get(pixsoId).meta.kind, "canvas")
  assert.equal(manager.get(pixsoId).meta.title, "Pixso 导入稿")
  await canvasMenu("插入 Pixso 设计")
  const insertPixso = page.getByRole("dialog", { name: "插入 Pixso 设计" })
  await insertPixso.locator('input[type="file"]').setInputFiles(fixturePixsoFile)
  assert.equal(await insertPixso.getByRole("button", { name: "确认插入" }).isEnabled(), false)
  await insertPixso.getByRole("radio", { name: "明细" }).check()
  await insertPixso.getByRole("button", { name: "确认插入" }).click()
  await insertPixso.waitFor({ state: "hidden" })
  await startDraft()
  await page.reload()
  await page.getByTestId("design-draft").waitFor()
  await page.getByRole("button", { name: "选择模板", exact: true }).click()
  await page.getByRole("button", { name: "上传模板", exact: true }).click()
  await page.getByRole("button", { name: "选择 HTML / ZIP", exact: true }).click()
  await templateDialog.getByRole("button", { name: "关联此模板", exact: true }).click()
  await page.getByRole("button", { name: "设计设置", exact: true }).click()
  await page.getByRole("combobox").filter({ hasText: "请选择命名空间" }).click()
  await page
    .getByRole("option", { name: /Mock 开发组 A/ })
    .first()
    .click()
  await page.getByRole("combobox").filter({ hasText: "请选择需求特性" }).click()
  await page.getByRole("option", { name: /Mock 需求 A-1/ }).click()
  await page.keyboard.press("Escape")
  await input.fill("直接生成需求页面")
  await page.getByRole("button", { name: "▶ 发送", exact: true }).click()
  await page.getByRole("button", { name: "■ 停止", exact: true }).waitFor()
  const uploadId = requests.at(-1)!.designSessionId
  const uploadSelection = manager.get(uploadId).state.creationSelection!
  assert.equal(uploadSelection.designSystemId, null, "loading the catalog must not select a design system")
  assert.equal(uploadSelection.template.mode, "upload")
  assert.match(uploadSelection.template.html!, /HTML 导入页面/)
  assert.equal(uploadSelection.requirement.namespaceId, "ns-wplus")
  assert.equal(uploadSelection.requirement.requirement?.code, "P2603-2406")
  manager.stop(uploadId)
  completions.at(-1)!()
  const beforeBlank = manager.list().length
  await startDraft()
  await page.getByRole("button", { name: "选择设计系统：未选择", exact: true }).waitFor()
  assert.equal(await input.inputValue(), "")
  assert.equal(await page.getByTestId("design-draft").getByText("requirement.md").count(), 0)
  assert.equal(manager.list().length, beforeBlank)

  // User gestures run through the real DesignView, IPC-style client and durable manager.
  const directRunsBefore = requests.length
  const openDirectFixture = async (id: string, html: string) => {
    manager.create({ id, meta: { id, title: id, createdAt: 1, updatedAt: 1 }, workspacePath: "/workspace",
      state: { ...createDesignState(), html, artifactPath: "/workspace/design.html", activeMode: "edit", generationState: "done" } })
    await page.evaluate((value) => localStorage.setItem("design_last_session", value), id)
    await reloadSession()
    await page.frameLocator("iframe").locator('[data-design-host-runtime="editor"]').waitFor({ state: "attached" })
  }
  const editText = async (selector: string, text: string) => {
    const frame = page.frameLocator("iframe")
    await frame.locator(selector).dblclick()
    const editor = frame.getByRole("textbox", { name: "编辑文字" })
    await editor.fill(text)
    await editor.dispatchEvent("compositionstart")
    await editor.dispatchEvent("keydown", { key: "Enter", isComposing: true })
    assert.equal(await editor.count(), 1, "IME confirmation does not submit prematurely")
    await editor.dispatchEvent("compositionend")
    await editor.press("Enter")
    await frame.locator(selector).filter({ hasText: text }).waitFor().catch(async (error) => {
      const id = await page.evaluate(() => localStorage.getItem("design_last_session"))
      console.log("EDIT FAILED", id, id ? manager.get(id).state.html.slice(-2200) : "")
      console.log("EDIT DOM", await frame.locator("body").innerText())
      console.log("EDIT STATUS", (await page.locator("body").innerText()).slice(-900))
      throw error
    })
    await frame.getByRole("textbox", { name: "编辑文字" }).waitFor({ state: "detached" })
  }
  await openDirectFixture("ds_useredit", '<!doctype html><html><head><style>article{padding:20px;margin:10px}button{padding:12px}</style></head><body><h1>原始标题</h1><button id="icon-action"><svg width="10" height="10"><path d="M0 0L10 10"/></svg>保存</button><article id="remove-card"><span>内部文字</span></article><article id="keep-card">保留卡片</article><script>document.getElementById("icon-action").addEventListener("click",()=>window.clicks=(window.clicks||0)+1)</script></body></html>')
  const directFrame = page.frameLocator("iframe")
  const staticInstance = await directFrame.locator("html").getAttribute("data-design-preview-instance")
  await editText("h1", "中文直接编辑")
  assert.equal(await directFrame.locator("html").getAttribute("data-design-preview-instance"), staticInstance, "direct text keeps the iframe")
  await editText("#icon-action", "提交申请")
  assert.equal(await directFrame.locator("#icon-action svg").count(), 1)
  assert.match(manager.get("ds_useredit").state.html, /提交申请/)
  // Flow blocks insert between siblings and displace the following content.
  const dragCard = directFrame.locator("#keep-card")
  const switchEditorMode = async (mode: "编辑" | "移动") => {
    await page.getByRole("button", { name: mode, exact: true }).click()
    await directFrame.locator(`[data-design-editor-mode="${mode === "编辑" ? "edit" : "move"}"]`).waitFor()
  }
  // Editing gestures must never move a block, and move gestures must never edit it.
  await dragCard.click()
  assert.equal(await directFrame.getByRole("button", { name: "拖动", exact: true }).count(), 0)
  const editOnlySource = manager.get("ds_useredit").state.html
  const editStart = (await dragCard.boundingBox())!
  const editDestination = (await directFrame.locator("#remove-card").boundingBox())!
  await page.mouse.move(editStart.x + 15, editStart.y + 15)
  await page.mouse.down()
  await page.mouse.move(editDestination.x + 20, editDestination.y + 2, { steps: 8 })
  await page.mouse.up()
  assert.equal(manager.get("ds_useredit").state.html, editOnlySource)
  await directFrame.locator("h1").dblclick()
  await directFrame.getByRole("textbox", { name: "编辑文字" }).fill("切换模式前保存")
  await switchEditorMode("移动")
  await directFrame.locator("h1").filter({ hasText: "切换模式前保存" }).waitFor()
  await dragCard.dblclick()
  assert.equal(await directFrame.getByRole("textbox", { name: "编辑文字" }).count(), 0)
  assert.equal(await directFrame.getByRole("button", { name: "删除", exact: true }).count(), 0)
  await page.keyboard.press("Delete")
  assert.equal(await dragCard.count(), 1)
  await switchEditorMode("编辑")
  await editText("h1", "中文直接编辑")
  await switchEditorMode("移动")
  const reorder = async (cancel = false) => {
    const from = (await dragCard.boundingBox())!
    const to = (await directFrame.locator("#remove-card").boundingBox())!
    await page.mouse.move(from.x + 15, from.y + 15)
    await page.mouse.down()
    await page.mouse.move(to.x + 20, to.y + 2, { steps: 8 })
    await directFrame.getByRole("status").filter({ hasText: "插入" }).waitFor()
    if (cancel) await page.keyboard.press("Escape")
    await page.mouse.up()
  }
  const beforeMove = manager.get("ds_useredit").state.html
  await reorder(true)
  assert.equal(manager.get("ds_useredit").state.html, beforeMove)
  await reorder()
  await page.waitForFunction(() => {
    const doc = document.querySelector("iframe")!.contentDocument!
    return doc.querySelector("#keep-card")!.nextElementSibling?.id === "remove-card"
  })
  await directFrame.getByRole("status").filter({ hasText: "顺序已保存" }).waitFor()
  const afterMove = manager.get("ds_useredit").state.html
  assert.ok(afterMove.indexOf('id="keep-card"') < afterMove.indexOf('id="remove-card"'))
  assert.equal(await directFrame.locator("html").getAttribute("data-design-preview-instance"), staticInstance)
  await page.getByTitle("撤销局部修改").click()
  await page.waitForFunction(() => document.querySelector("iframe")!.contentDocument!.querySelector("#remove-card")!.nextElementSibling?.id === "keep-card")
  await page.getByTitle("重做局部修改").click()
  await page.waitForFunction(() => document.querySelector("iframe")!.contentDocument!.querySelector("#keep-card")!.nextElementSibling?.id === "remove-card")
  // Move back using the handle at 125% zoom.
  await page.getByRole("button", { name: "+", exact: true }).click()
  await page.getByText("125%", { exact: true }).waitFor()
  await dragCard.click()
  const handle = (await directFrame.getByRole("button", { name: "拖动", exact: true }).boundingBox())!
  const destination = (await directFrame.locator("#remove-card").boundingBox())!
  await page.mouse.move(handle.x + handle.width / 2, handle.y + handle.height / 2)
  await page.mouse.down()
  await page.mouse.move(destination.x + 20, destination.y + destination.height - 2, { steps: 8 })
  await page.mouse.up()
  await directFrame.getByRole("status").filter({ hasText: "顺序已保存" }).waitFor()
  await page.waitForFunction(() => document.querySelector("iframe")!.contentDocument!.querySelector("#remove-card")!.nextElementSibling?.id === "keep-card")
  await page.getByRole("button", { name: "−", exact: true }).click()
  await switchEditorMode("编辑")
  await directFrame.locator("#remove-card span").click()
  await directFrame.getByRole("button", { name: "article", exact: true }).click()
  await directFrame.getByRole("button", { name: "删除", exact: true }).click()
  await directFrame.locator("#remove-card").waitFor({ state: "detached" })
  assert.equal(await directFrame.locator("#keep-card").count(), 1)
  await page.getByTitle("撤销局部修改").click()
  await directFrame.locator("#remove-card").waitFor()
  await page.getByTitle("重做局部修改").click()
  await directFrame.locator("#remove-card").waitFor({ state: "detached" })
  await directFrame.locator("#keep-card").click()
  await page.keyboard.press("Delete")
  await directFrame.locator("#keep-card").waitFor({ state: "detached" })
  await page.getByTitle("撤销局部修改").click()
  await directFrame.locator("#keep-card").waitFor()
  await directFrame.locator("h1").dblclick()
  const cancelledText = directFrame.getByRole("textbox", { name: "编辑文字" })
  await cancelledText.fill("这段取消")
  await cancelledText.press("Backspace")
  assert.equal(await directFrame.locator("h1").count(), 1, "Backspace inside text does not delete the element")
  if (process.env.DESIGN_EDIT_SCREENSHOT) await page.screenshot({ path: process.env.DESIGN_EDIT_SCREENSHOT, fullPage: true })
  await cancelledText.press("Escape")
  assert.equal(await directFrame.locator("h1").textContent(), "中文直接编辑")
  await page.getByRole("button", { name: "预览", exact: true }).click()
  await directFrame.locator("#icon-action").click()
  assert.equal(await directFrame.locator("html").evaluate(() => (window as Window & { clicks?: number }).clicks), 1)
  await page.getByRole("button", { name: "编辑", exact: true }).click()
  await directFrame.locator("h1").dblclick()
  await directFrame.getByRole("textbox", { name: "编辑文字" }).fill("离开页面仍保存")
  await page.locator("#toggle-mode").click()
  await page.waitForFunction(async () => {
    const snapshot = await window.designRpc("open", "ds_useredit")
    return snapshot.state.html.includes("离开页面仍保存")
  })
  await page.locator("#toggle-mode").click()
  await directFrame.locator("h1").filter({ hasText: "离开页面仍保存" }).waitFor()
  await reloadSession()
  await directFrame.locator("h1").filter({ hasText: "离开页面仍保存" }).waitFor()
  assert.equal(await directFrame.locator("#remove-card").count(), 0)
  const savedDirect = manager.get("ds_useredit").state.html
  assert.ok(!savedDirect.includes('data-design-host-runtime="editor"'))
  assert.ok(!savedDirect.includes("<textarea"))
  await page.getByTitle("导出设计", { exact: true }).click()
  await page.getByLabel("导出格式", { exact: true }).selectOption("html")
  const downloaded = page.waitForEvent("download")
  await page.getByRole("button", { name: "导出 HTML", exact: true }).click()
  const exported = readFileSync((await (await downloaded).path())!, "utf8")
  assert.match(exported, /离开页面仍保存/)
  assert.match(exported, /提交申请/)
  assert.ok(!exported.includes('id="remove-card"'))
  assert.ok(!exported.includes('data-design-host-runtime="editor"'))

  const base = `http://127.0.0.1:${address.port}`
  await openDirectFixture("ds_reactedit", `<!doctype html><html><head><script src="${base}/react.js"></script><script defer src="${base}/babel.js"></script></head><body><div id="root"></div><script type="text/babel">function App(){const [n,setN]=React.useState(0);return <main><h1>React原文</h1><button onClick={()=>setN(n+1)}>重新渲染 {n}</button><section>React可删除区</section></main>};ReactDOM.createRoot(document.getElementById('root')).render(<App/>);</script></body></html>`)
  await editText("h1", "React新文案")
  await page.getByRole("button", { name: "预览", exact: true }).click()
  await page.frameLocator("iframe").getByRole("button", { name: "重新渲染 0" }).click()
  await page.frameLocator("iframe").getByRole("button", { name: "重新渲染 1" }).waitFor()
  assert.equal(await page.frameLocator("iframe").locator("h1").textContent(), "React新文案")
  await page.getByRole("button", { name: "编辑", exact: true }).click()
  await page.frameLocator("iframe").locator("section").click()
  await page.frameLocator("iframe").getByRole("button", { name: "删除", exact: true }).click()
  await page.frameLocator("iframe").locator("section").waitFor({ state: "detached" })
  await reloadSession()
  await page.frameLocator("iframe").locator("h1").filter({ hasText: "React新文案" }).waitFor()
  assert.equal(await page.frameLocator("iframe").locator("section").count(), 0)

  const recordData = { data: { records: { a: { title: "甲记录" }, b: { title: "乙记录" } } }, bindings: {
    "a-title": { kind: "text", path: "/records/a/title" }, "b-title": { kind: "text", path: "/records/b/title" },
    "a-row": { kind: "record", path: "/records/a" }, "b-row": { kind: "record", path: "/records/b" }
  } }
  await openDirectFixture("ds_recordedit", prepareEditableSource(`<!doctype html><html><head><script type="application/design-edit+json">${JSON.stringify(recordData)}</script><script src="${base}/react.js"></script><script defer src="${base}/babel.js"></script><style>article{padding:15px}</style></head><body><div id="root"></div><script type="text/babel">function App(){const [n,setN]=React.useState(0);return <main><button onClick={()=>setN(n+1)}>刷新记录 {n}</button>{Object.entries(window.designData.data.records).map(([key,record])=><article key={key} data-design-bind={key+'-row'}><h2 data-design-bind={key+'-title'}>{record.title}</h2></article>)}</main>};ReactDOM.createRoot(document.getElementById('root')).render(<App/>);</script></body></html>`))
  await editText('[data-design-bind="a-title"]', "只修改甲记录")
  assert.equal(await page.frameLocator("iframe").locator('[data-design-bind="b-title"]').textContent(), "乙记录")
  await page.frameLocator("iframe").locator('[data-design-bind="a-row"]').click({ position: { x: 2, y: 2 } })
  await page.frameLocator("iframe").getByRole("button", { name: "删除", exact: true }).click()
  await page.frameLocator("iframe").locator('[data-design-bind="a-row"]').waitFor({ state: "detached" })
  await page.getByRole("button", { name: "预览", exact: true }).click()
  await page.frameLocator("iframe").getByRole("button", { name: "刷新记录 0" }).click()
  await page.frameLocator("iframe").getByRole("button", { name: "刷新记录 1" }).waitFor()
  assert.equal(await page.frameLocator("iframe").locator("article").count(), 1)
  assert.equal(await page.frameLocator("iframe").locator('[data-design-bind="b-title"]').textContent(), "乙记录")
  await reloadSession()
  await page.frameLocator("iframe").locator('[data-design-bind="b-title"]').waitFor()
  assert.equal(await page.frameLocator("iframe").locator("article").count(), 1)

  if (vueRuntime) {
    await openDirectFixture("ds_vueedit", `<!doctype html><html><head><script src="${base}/vue.js"></script></head><body><div id="app"></div><script>Vue.createApp({data(){return {n:0}},template:${JSON.stringify('<main><h1>Vue原文</h1><button @click="n++">重新渲染 {{n}}</button><section>Vue可删除区</section></main>') }}).mount('#app')</script></body></html>`)
    await editText("h1", "Vue新文案")
    await page.getByRole("button", { name: "预览", exact: true }).click()
    await page.frameLocator("iframe").getByRole("button", { name: "重新渲染 0" }).click()
    await page.frameLocator("iframe").getByRole("button", { name: "重新渲染 1" }).waitFor()
    assert.equal(await page.frameLocator("iframe").locator("h1").textContent(), "Vue新文案")
    await page.getByRole("button", { name: "编辑", exact: true }).click()
    await page.frameLocator("iframe").locator("section").click()
    await page.frameLocator("iframe").getByRole("button", { name: "删除", exact: true }).click()
    await page.frameLocator("iframe").locator("section").waitFor({ state: "detached" })
    await reloadSession()
    await page.frameLocator("iframe").locator("h1").filter({ hasText: "Vue新文案" }).waitFor()
    assert.equal(await page.frameLocator("iframe").locator("section").count(), 0)
    console.log("PASS: real Vue source editing survives reactive updates and reopen")
  }
  assert.equal(requests.length, directRunsBefore, "direct edits never invoke the model")
  console.log("PASS: direct double-click/IME text, icon retention, nested selection/deletion, history, persistence and real React rerender")

  await openDirectFixture("ds_annotations", '<!doctype html><html><head></head><body><h1>历史注释测试</h1></body></html>')
  const historicalAnnotations = {
    comments: [{ id: "history-comment", pageX: 10, pageY: 20, text: "改成蓝色标题", elementDesc: "h1", createdAt: 1 }],
    drawStrokes: [{ id: "history-stroke", points: [{ x: 10, y: 10 }, { x: 50, y: 30 }], color: "#cc0000", width: 3, createdAt: 2 }],
    drawNotes: [{ id: "history-note", pageX: 20, pageY: 20, text: "标题字号加大", elements: ["h1"], strokeId: "history-stroke", createdAt: 3 }]
  }
  manager.patch("ds_annotations", historicalAnnotations)
  manager.start({ requestId: "history-update", designSessionId: "ds_annotations", kind: "agent", prompt: "应用修改", isIteration: true })
  await page.getByRole("button", { name: "■ 停止", exact: true }).waitFor()
  emitters.at(-1)!({ type: "done", html: '<!doctype html><html><head></head><body><h1>更新后标题</h1></body></html>' })
  completions.at(-1)!()
  await page.frameLocator("iframe").getByText("更新后标题", { exact: true }).waitFor()
  assert.deepEqual(manager.get("ds_annotations").state.comments, [])
  assert.deepEqual(manager.get("ds_annotations").state.drawNotes, [])
  await page.getByRole("button", { name: "注释历史 (1)", exact: true }).click()
  await page.getByRole("dialog", { name: "注释历史", exact: true }).waitFor()
  await page.getByText("改成蓝色标题", { exact: true }).waitFor()
  await page.getByText("标题字号加大", { exact: true }).waitFor()
  await page.getByText("1 个绘制标记", { exact: true }).click()
  await page.getByRole("img", { name: "历史绘制标记" }).waitFor()
  if (process.env.DESIGN_ANNOTATION_SCREENSHOT) await page.screenshot({ path: process.env.DESIGN_ANNOTATION_SCREENSHOT })
  await page.getByRole("button", { name: "关闭注释历史", exact: true }).click()
  await reloadSession()
  await page.getByRole("button", { name: "注释历史 (1)", exact: true }).click()
  await page.getByText("改成蓝色标题", { exact: true }).waitFor()
  await page.keyboard.press("Escape")
  console.log("PASS: successful updates clear annotation overlays and preserve comments/draw notes in durable history")

  // Both the explicit Continue action and a follow-up must use the latest unfinished page.
  manager.create({
    id: "ds_resume_draft",
    meta: { id: "ds_resume_draft", title: "接续草稿", createdAt: 1, updatedAt: 1 },
    state: { ...createDesignState(), selectedModelId: "custom:test", creationSelection: {
      method: "prompt", workspacePath: "/workspace", designSystemId: null,
      template: { mode: "select", name: "恢复测试模板", html: "<h1>不应重建的初始模板</h1>", path: null },
      requirement: { mode: "none", namespaceId: null, pathName: null, requirement: null, implementationDetails: [], path: null }
    } },
    workspacePath: "/workspace"
  })
  await page.evaluate(() => localStorage.setItem("design_last_session", "ds_resume_draft"))
  await reloadSession()
  await page.locator("textarea").first().fill("直接生成一个接续测试页面")
  await page.getByRole("button", { name: "▶ 发送", exact: true }).click()
  await page.getByRole("button", { name: "■ 停止", exact: true }).waitFor()
  const firstResumeEmitter = emitters.at(-1)!
  const firstResumeFinish = completions.at(-1)!
  const partialResumeHtml = makeHtml(false).replace("后台完成的设计", "已经完成的欢迎区")
    .replace("保留节点", "待生成统计区")
  const emitResumePreview = (revision: number, html: string) => {
    const runId = manager.get("ds_resume_draft").activeRunId!
    emitters.at(-1)!({ type: "preview", preview: {
      runId, revision, html, draftPath: "/workspace/resume-draft.html", phase: "sections", status: "building",
      ...inspectDesignDocument(html), tweaks: null, createdAt: Date.now(), updatedAt: Date.now()
    } })
  }
  emitResumePreview(5, partialResumeHtml)
  await page.frameLocator("iframe").getByRole("heading", { name: "已经完成的欢迎区", exact: true }).waitFor()
  await page.getByRole("button", { name: "■ 停止", exact: true }).click()
  await page.getByRole("button", { name: "继续生成", exact: true }).waitFor()
  firstResumeFinish()
  await page.locator("textarea").first().fill("保留已完成内容，统计区增加筛选")
  await page.getByRole("button", { name: "▶ 发送", exact: true }).click()
  await page.getByRole("button", { name: "■ 停止", exact: true }).waitFor()
  assert.equal(requests.at(-1)!.resumeFromDraft, true)
  assert.equal(requests.at(-1)!.isIteration, true)
  assert.notEqual(requests.at(-1)!.resumeOnly, true)
  assert.match(requests.at(-1)!.prompt, /统计区增加筛选/)
  assert.doesNotMatch(requests.at(-1)!.prompt, /不应重建的初始模板|创建设计时选择的参考资料/)
  assert.match(requests.at(-1)!.currentHtml!, /已经完成的欢迎区/)
  await page.frameLocator("iframe").getByRole("heading", { name: "已经完成的欢迎区", exact: true }).waitFor()
  assert.equal(await waiting.count(), 0, "a supplement immediately after stop keeps the existing preview")
  const supplementFinish = completions.at(-1)!
  await page.getByRole("button", { name: "■ 停止", exact: true }).click()
  await page.getByRole("button", { name: "继续生成", exact: true }).waitFor()
  supplementFinish()
  await reloadSession()
  await page.frameLocator("iframe").getByRole("heading", { name: "已经完成的欢迎区", exact: true }).waitFor()
  await page.getByRole("button", { name: "继续生成", exact: true }).click()
  await page.getByRole("button", { name: "■ 停止", exact: true }).waitFor()
  const resumedDraftRequest = requests.at(-1)!
  assert.equal(resumedDraftRequest.resumeFromDraft, true)
  assert.equal(resumedDraftRequest.resumeOnly, true)
  assert.equal(resumedDraftRequest.isIteration, true)
  assert.match(resumedDraftRequest.currentHtml!, /已经完成的欢迎区|待生成统计区/)
  assert.doesNotMatch(resumedDraftRequest.prompt, /不应重建的初始模板|创建设计时选择的参考资料/)
  await page.frameLocator("iframe").getByRole("heading", { name: "已经完成的欢迎区", exact: true }).waitFor()
  assert.equal(await waiting.count(), 0, "continuing keeps the draft on screen without returning to the waiting card")
  firstResumeEmitter({ type: "done", html: makeHtml(false, true) })
  assert.equal(manager.get("ds_resume_draft").state.html, "", "late completion of the stopped run cannot replace the resumed draft")
  const latestResumeHtml = partialResumeHtml.replace("待生成统计区", "统计区已经写到一半")
  const secondResumeFinish = completions.at(-1)!
  emitResumePreview(1, latestResumeHtml)
  await page.frameLocator("iframe").getByText("统计区已经写到一半", { exact: true }).waitFor()
  emitters.at(-1)!({ type: "error", error: "模型中途请求失败" })
  await page.getByRole("button", { name: "继续生成", exact: true }).waitFor()
  secondResumeFinish()
  await reloadSession()
  await page.frameLocator("iframe").getByText("统计区已经写到一半", { exact: true }).waitFor()
  await page.getByRole("button", { name: "继续生成", exact: true }).click()
  await page.getByRole("button", { name: "■ 停止", exact: true }).waitFor()
  assert.equal(requests.at(-1)!.resumeOnly, true)
  assert.match(requests.at(-1)!.currentHtml!, /统计区已经写到一半/)
  assert.equal(await waiting.count(), 0, "error recovery retains the latest page instead of showing a new-page waiting card")
  emitters.at(-1)!({ type: "error", error: "恢复时再次失败，未写入任何新页面" })
  completions.at(-1)!()
  await page.getByRole("button", { name: "继续生成", exact: true }).waitFor()
  await page.frameLocator("iframe").getByText("统计区已经写到一半", { exact: true }).waitFor()
  await page.locator("textarea").first().fill("继续，把统计区补完")
  await page.getByRole("button", { name: "▶ 发送", exact: true }).click()
  await page.getByRole("button", { name: "■ 停止", exact: true }).waitFor()
  assert.equal(requests.at(-1)!.kind, "agent")
  assert.equal(requests.at(-1)!.resumeFromDraft, true)
  assert.notEqual(requests.at(-1)!.resumeOnly, true, "a new user instruction must still reach the model even if a saved draft is ready")
  assert.match(requests.at(-1)!.currentHtml!, /统计区已经写到一半/)
  assert.match(requests.at(-1)!.prompt, /继续，把统计区补完/)
  assert.doesNotMatch(requests.at(-1)!.prompt, /不应重建的初始模板|创建设计时选择的参考资料/)
  assert.equal(requests.at(-1)!.resumeGoal, "直接生成一个接续测试页面")
  assert.equal(requests.at(-1)!.prompt.match(/\[接续未完成的设计\]/g)?.length, 1)
  const resumedFinalHtml = makeHtml(false, true).replace("后台完成的设计", "已经完成的欢迎区")
    .replace("尾部内容完成", "统计区接续完成")
  emitters.at(-1)!({ type: "done", html: resumedFinalHtml })
  completions.at(-1)!()
  assert.equal(manager.get("ds_resume_draft").state.generationState, "done")
  assert.match(manager.get("ds_resume_draft").state.html, /统计区接续完成/)
  await page.frameLocator("iframe").getByText("统计区接续完成", { exact: true }).waitFor()
  assert.match(manager.get("ds_resume_draft").state.html, /已经完成的欢迎区/)
  assert.equal(manager.get("ds_resume_draft").state.draftPreview, null)
  console.log("PASS: stopped/error drafts resume after reload and repeated failures through Continue and follow-ups, retaining completed content and latest progress")

        await verifyPromptClarification()

  await verifyCapturedFrames()
  assert.deepEqual(errors, [])
  console.log(
    "PASS: progressive previews, bounded chat/comment patches, live node/listener preservation, durable undo/redo, background recovery, full-page creation, template/requirement persistence and URL/HTML/ZIP imports"
  )
  }
  }
  if (process.env.DESIGN_URL_IMPORT_ONLY !== "1") {
  // Background output and terminal events must leave sidebar ordering stable.
  await startDraft()
  for (const id of ["ds_order_a", "ds_order_b"]) {
    manager.create({ id, meta: { id, title: id, createdAt: 1, updatedAt: 1 },
      state: { ...createDesignState(), selectedModelId: "custom:test", selectedDesignSystemId: "neutral-modern" },
      workspacePath: "/workspace" })
    manager.start({ requestId: `${id}:first`, designSessionId: id, kind: "agent", prompt: id })
    await Promise.resolve()
  }
  const parallelHtml = (complete = false) => `<!doctype html><html><body ${complete ? "" : 'data-design-build="building"'}><section data-design-section="main"><h1>并行设计内容</h1></section><section data-design-section="tail" ${complete ? "" : "data-design-pending"}>剩余内容</section></body></html>`
  const orderCards = page.locator("[data-design-session-id]")
  const waitForOrder = async (expected: string[]) => {
    await page.waitForFunction((ids) => JSON.stringify(
      [...document.querySelectorAll("[data-design-session-id]")].slice(0, ids.length)
        .map(card => card.getAttribute("data-design-session-id"))) === JSON.stringify(ids), expected)
    assert.deepEqual(await orderCards.evaluateAll(cards => cards.slice(0, 2)
      .map(card => card.getAttribute("data-design-session-id"))), expected)
  }
  await waitForOrder(["ds_order_b", "ds_order_a"])
  for (const [index, id] of ["ds_order_a", "ds_order_b", "ds_order_a"].entries()) {
    const requestIndex = requests.findIndex(request => request.requestId === `${id}:first`)
    const html = parallelHtml().replace("并行设计内容", `${id} 的新进度 ${index}`)
    emitters[requestIndex]({ type: "preview", preview: {
      runId: manager.get(id).activeRunId!, revision: index + 1, html, draftPath: `/workspace/${id}.html`,
      phase: "sections", status: "building", ...inspectDesignDocument(html), tweaks: null,
      createdAt: Date.now(), updatedAt: Date.now()
    } })
    await page.evaluate(() => new Promise<void>(resolve => requestAnimationFrame(() => resolve())))
    await waitForOrder(["ds_order_b", "ds_order_a"])
  }
  const aRequestIndex = requests.findIndex(request => request.requestId === "ds_order_a:first")
  emitters[aRequestIndex]({ type: "done", html: parallelHtml(true).replace("并行设计内容", "排序设计 A 已完成") })
  completions[aRequestIndex]()
  assert.equal(manager.get("ds_order_a").state.generationState, "done")
  await sidebar.locator('[data-design-session-id="ds_order_a"]').getByText("运行中").waitFor({ state: "detached" })
  await waitForOrder(["ds_order_b", "ds_order_a"])
  await openRow("ds_order_a")
  await page.locator("textarea").first().fill("新增月份筛选交互，保留现有页面")
  await page.getByRole("button", { name: "▶ 发送", exact: true }).click()
  await page.getByRole("button", { name: "■ 停止", exact: true }).waitFor()
  const aSupplementFinish = completions.at(-1)!
  await startDraft()
  await waitForOrder(["ds_order_a", "ds_order_b"])
  const bRequestIndex = requests.findIndex(request => request.requestId === "ds_order_b:first")
  emitters[bRequestIndex]({ type: "error", error: "排序测试结束" })
  completions[bRequestIndex]()
  await sidebar.locator('[data-design-session-id="ds_order_b"]').getByText("运行中").waitFor({ state: "detached" })
  await waitForOrder(["ds_order_a", "ds_order_b"])
  manager.stop("ds_order_a")
  aSupplementFinish()
  await sidebar.locator('[data-design-session-id="ds_order_a"]').getByText("运行中").waitFor({ state: "detached" })
  await page.reload()
  await page.getByTestId("design-draft").waitFor()
  await waitForOrder(["ds_order_a", "ds_order_b"])
  console.log("PASS: parallel output and terminal events keep sidebar order stable; explicit follow-ups move once and survive reload")
  await verifyDesignSidebar(page, manager)
  const group = manager.createGroup({
    title: "运营工作台",
    defaults: {
      defaultDesignSystemId: "wealth",
      defaultWorkspaceParentPath: "/workspace/selected",
      defaultModelId: "builtin:test",
      defaultOutputMode: "html"
    }
  })
  const groupRow = sidebar.locator(`[data-design-group-id="${group.id}"]`)
  await groupRow.getByTitle(group.title, { exact: true }).click()
  const groupHeader = page.locator("header").first()
  assert.equal(await groupHeader.getByRole("button", { name: "设计系统库", exact: true }).count(), 1)
  assert.equal(await groupHeader.getByRole("button", { name: "设计资源", exact: true }).count(), 0)
  await page.getByTestId("design-workspace").getByRole("button", { name: "在分组中新建设计" }).click()
  await page.getByRole("button", { name: "选择设计系统：财富管理" }).waitFor()
  await draft.locator("textarea").fill("直接生成分组工作台")
  const members = () => manager.list().filter((item) => item.groupId === group.id)
  assert.equal(members().length, 0)
  await draft.getByRole("button", { name: "▶ 发送", exact: true }).click()
  await page.getByRole("button", { name: "■ 停止", exact: true }).waitFor()
  await groupRow.getByText("1 运行中", { exact: true }).waitFor()
  assert.equal(members().length, 1)
  const grouped = manager.get(members()[0].id)
  assert.equal(grouped.workspacePath, `/workspace/selected/${grouped.id}`)
  assert.equal(grouped.state.selectedModelId, "builtin:test")
  assert.equal(grouped.state.selectedDesignSystemId, "wealth")
  assert.equal(grouped.state.outputMode, "html")
  assert.equal(requests.at(-1)!.designSessionId, grouped.id)
  manager.stop(grouped.id)
  completions.at(-1)!()
  await groupRow.getByText("1 运行中", { exact: true }).waitFor({ state: "detached" })
  await groupRow.getByTitle(group.title, { exact: true }).hover()
  await groupRow.getByRole("button", { name: "在分组中新建设计", exact: true }).click()
  await draft.getByRole("button", { name: "导入 HTML / ZIP", exact: true }).click()
  const packageDialog = page.getByRole("dialog", { name: "确认导入 HTML / ZIP" })
  assert.equal(await packageDialog.getByRole("radio", { name: "导入为 HTML" }).isChecked(), true)
  assert.equal(members().length, 1, "staging a grouped package must not insert a session")
  await packageDialog.getByRole("textbox", { name: "设计稿名称" }).fill("分组导入稿")
  await packageDialog.getByRole("button", { name: "确认导入", exact: true }).click()
  await groupRow.getByTitle("分组导入稿", { exact: true }).waitFor()
  await page.locator("header").getByRole("button", { name: group.title, exact: true }).waitFor()
  assert.equal(members().length, 2)
  const importedMember = manager.get(members().find((item) => item.id !== grouped.id)!.id)
  assert.equal(importedMember.meta.kind, "import_html")
  assert.equal(importedMember.state.selectedDesignSystemId, "wealth")
  assert.equal(importedMember.workspacePath, `/workspace/selected/${importedMember.id}`)
  await startDraft()
  }
  if (process.env.DESIGN_PARALLEL_ORDER_ONLY !== "1" && process.env.DESIGN_URL_IMPORT_ONLY !== "1") {
    await verifyManagedComposer()
    await verifyCanvasLiveOutput()
    await verifyCanvasDomImport()
      await verifyCanvasClarification()
    await verifyRequirementWorkspaces()
  }
  }
  assert.deepEqual(chatWorkspaceCalls, [], "Design Mode never calls the Chat workspace APIs")
  assert.deepEqual(errors, [])
} finally {
  await browser.close()
  await new Promise<void>((done, reject) =>
    server.close((error) => (error ? reject(error) : done()))
  )
  db.close()
  rmSync(captureWorkspace, { recursive: true, force: true })
}
}

void main().catch((error) => {
  console.error(error)
  process.exitCode = 1
})
