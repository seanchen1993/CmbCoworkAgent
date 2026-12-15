import assert from "node:assert/strict"
import { existsSync } from "node:fs"
import { resolve } from "node:path"
import { build } from "esbuild"
import { chromium } from "playwright"

declare global {
  interface Window {
    overlayFixture: {
      detachCalls: number
      rightModules: string[]
      setProps: (patch: {
        renderedMainView?: string
        renderedPanelThreadId?: string | null
        btwPaneVisible?: boolean
        btwTabsVisible?: boolean
        rightPanelCollapsed?: boolean
        restoreThreadPreview?: boolean
      }) => void
      openOverlay: (
        mode: "preview" | "git" | "browser",
        options?: {
          browserUrl?: string
          inlinePreview?: { title: string; content: string; error?: string }
        }
      ) => void
      emitPreview: (threadId: string, filePath: string) => void
      requestBrowserPanel: (threadId: string | null) => void
      requestPanelClose: () => void
    }
  }
}

async function main(): Promise<void> {
  const { outputFiles } = await build({
    stdin: {
      resolveDir: resolve("."),
      loader: "tsx",
      contents: `
import { useState } from "react"
import { createRoot } from "react-dom/client"
import { ResourcePanelOverlay } from "./src/renderer/src/components/panels/ResourcePanelOverlay"
import { GitChangeNotice } from "./src/renderer/src/components/git/GitChangeNotice"
import { openResourcePanelOverlay } from "./src/renderer/src/lib/resource-panel-overlay-events"
import { emitOpenResourcePreview } from "./src/renderer/src/lib/resource-preview-events"
import { useAppStore } from "@/lib/store"

const panelRequestListeners = new Set()
const panelCloseRequestListeners = new Set()

window.electron = { process: { platform: "darwin" } }
window.api = {
  browser: {
    onPanelRequest: listener => {
      panelRequestListeners.add(listener)
      return () => panelRequestListeners.delete(listener)
    },
    onPanelCloseRequest: listener => {
      panelCloseRequestListeners.add(listener)
      return () => panelCloseRequestListeners.delete(listener)
    },
    detach: async () => {
      window.overlayFixture.detachCalls += 1
    },
    setBounds: async () => {},
    disposeAllForRendererUnload: () => {}
  }
}

window.overlayFixture = {
  detachCalls: 0,
  rightModules: [],
  setProps: () => {},
  openOverlay: (mode, options) => openResourcePanelOverlay(mode, options),
  emitPreview: (threadId, filePath) => emitOpenResourcePreview({ threadId, filePath }),
  requestBrowserPanel: threadId => {
    for (const listener of panelRequestListeners) listener({ threadId })
  },
  requestPanelClose: () => {
    for (const listener of panelCloseRequestListeners) listener()
  }
}

function Fixture() {
  const [props, setPropsState] = useState({
    renderedMainView: "design",
    renderedPanelThreadId: null,
    btwPaneVisible: false,
    btwTabsVisible: false,
    restoreThreadPreview: false
  })
  window.overlayFixture.setProps = patch => {
    useAppStore.setState(state => ({
      mainView: patch.renderedMainView ?? state.mainView,
      currentThreadId: patch.renderedPanelThreadId === undefined ? state.currentThreadId : patch.renderedPanelThreadId,
      rightPanelCollapsed: patch.rightPanelCollapsed ?? state.rightPanelCollapsed
    }))
    setPropsState(prev => ({ ...prev, ...patch }))
  }
  return (
    <>
      <GitChangeNotice threadId="requirement-1" />
      <ResourcePanelOverlay
        isAgentFocusActive={false}
        renderedMainView={props.renderedMainView}
        renderedPanelThreadId={props.renderedPanelThreadId}
        btwPaneVisible={props.btwPaneVisible}
        btwTabsVisible={props.btwTabsVisible}
        restoreThreadPreview={props.restoreThreadPreview}
        sidebarWidth={286}
      />
    </>
  )
}

createRoot(document.getElementById("root")).render(<Fixture />)
`
    },
    alias: { "@": resolve("src/renderer/src") },
    plugins: [
      {
        name: "stub-overlay-deps",
        setup(builder) {
          builder.onResolve(
            { filter: /^@\/(?:components\/panels\/RightPanel|lib\/(?:btw-chat|store|thread-context))$/ },
            ({ path }) => ({ path, namespace: "overlay-stub" })
          )
          builder.onLoad({ filter: /.*/, namespace: "overlay-stub" }, ({ path }) => {
            if (path.endsWith("/thread-context")) {
              return { contents: "export const useThreadContext = () => ({ getThreadState: () => ({ workspacePath: null }) });" }
            }
            if (path.endsWith("/RightPanel")) {
              return {
                contents: `
import { createElement } from "react"
export function RightPanel({
  threadId,
  moduleMode,
  browserInitialUrl,
  inlinePreview,
  resourcePreviewRequest,
  observeCompletedResources
}) {
  return createElement("div", {
    "data-testid": "mock-right-panel",
    "data-thread-id": threadId ?? "",
    "data-module-mode": moduleMode,
    "data-browser-url": browserInitialUrl ?? "",
    "data-inline-title": inlinePreview?.title ?? "",
    "data-observe-completed": String(Boolean(observeCompletedResources)),
    "data-preview-file": resourcePreviewRequest?.filePath ?? ""
  })
}
`,
                resolveDir: resolve(".")
              }
            }
            if (path.endsWith("/btw-chat")) {
              return {
                contents: `
import { create } from "zustand"
export const useBtwChat = create(() => ({
  selected: { "parent-1": "btw-1" },
  tabs: [{ id: "btw-1", parentId: "parent-1", number: 1 }]
}))
`,
                resolveDir: resolve(".")
              }
            }
            return {
              contents: `
import { create } from "zustand"
export const useAppStore = create(() => ({
  mainView: "design",
  currentThreadId: null,
  rightPanelCollapsed: false,
  rightModule: "work",
  gitChangeNoticeEnabled: true,
  gitChangeNoticePendingByThread: { "requirement-1": true },
  gitWorkspaceByThread: { "requirement-1": true },
  setGitChangeNoticePending: (id, pending) => useAppStore.setState({
    gitChangeNoticePendingByThread: { [id]: pending }
  }),
  setRightModule: mode => { window.overlayFixture.rightModules.push(mode) }
}))
`,
              resolveDir: resolve(".")
            }
          })
        }
      }
    ],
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
    await page.setContent('<div id="root"></div>')
    await page.addScriptTag({ content: outputFiles[0].text })

    const panel = page.getByTestId("mock-right-panel")
    const readPanelAttrs = () =>
      panel.evaluate(node => ({
        threadId: node.dataset.threadId,
        moduleMode: node.dataset.moduleMode,
        browserUrl: node.dataset.browserUrl,
        inlineTitle: node.dataset.inlineTitle,
        observeCompleted: node.dataset.observeCompleted,
        previewFile: node.dataset.previewFile
      }))

    await page.getByRole("button", { name: "打开", exact: true }).click()
    const gitDialog = page.getByRole("dialog", { name: "Git 面板" })
    await gitDialog.waitFor({ timeout: 3000 })
    await gitDialog.getByRole("button", { name: "关闭面板" }).click()
    await gitDialog.waitFor({ state: "detached" })

    // 1. Threadless design preview + browser overlay & detach on user close / panel close request
    await page.evaluate(() =>
      window.overlayFixture.openOverlay("preview", {
        inlinePreview: { title: "需求文档", content: "# Hello" }
      })
    )
    const previewDialog = page.getByRole("dialog", { name: "文件预览" })
    await previewDialog.waitFor()
    assert.deepEqual(await readPanelAttrs(), {
      threadId: "",
      moduleMode: "preview",
      browserUrl: "",
      inlineTitle: "需求文档",
      observeCompleted: "true",
      previewFile: ""
    })

    await page.evaluate(() =>
      window.overlayFixture.openOverlay("browser", {
        browserUrl: "https://example.com/design"
      })
    )
    const browserDialog = page.getByRole("dialog", { name: "内置浏览器" })
    await browserDialog.waitFor()
    assert.deepEqual(await readPanelAttrs(), {
      threadId: "",
      moduleMode: "browser",
      browserUrl: "https://example.com/design",
      inlineTitle: "",
      observeCompleted: "true",
      previewFile: ""
    })

    await browserDialog.getByRole("button", { name: "关闭面板" }).click()
    await browserDialog.waitFor({ state: "detached" })
    assert.equal(await page.evaluate(() => window.overlayFixture.detachCalls), 1)

    await page.evaluate(() =>
      window.overlayFixture.openOverlay("browser", {
        browserUrl: "https://example.com/2"
      })
    )
    await browserDialog.waitFor()
    await page.evaluate(() => window.overlayFixture.requestPanelClose())
    await browserDialog.waitFor({ state: "detached" })
    assert.equal(await page.evaluate(() => window.overlayFixture.detachCalls), 2)

    // 2. Thread view with auxiliary btw pane: parent vs side ownership & browser request gating
    await page.evaluate(() => {
      window.overlayFixture.setProps({
        renderedMainView: "thread",
        renderedPanelThreadId: "parent-1",
        btwPaneVisible: true,
        btwTabsVisible: true
      })
    })
    await page.evaluate(() => new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r))))

    await page.evaluate(() => window.overlayFixture.emitPreview("parent-1", "notes.md"))
    await previewDialog.waitFor()
    assert.deepEqual(await readPanelAttrs(), {
      threadId: "parent-1",
      moduleMode: "preview",
      browserUrl: "",
      inlineTitle: "",
      observeCompleted: "false",
      previewFile: "notes.md"
    })

    await page.evaluate(() => window.overlayFixture.emitPreview("btw-1", "side.md"))
    await page.waitForFunction(
      () =>
        document.querySelector('[data-testid="mock-right-panel"]')?.getAttribute("data-thread-id") ===
        "btw-1"
    )
    assert.deepEqual(await readPanelAttrs(), {
      threadId: "btw-1",
      moduleMode: "preview",
      browserUrl: "",
      inlineTitle: "",
      observeCompleted: "true",
      previewFile: "side.md"
    })

    await page.evaluate(() => window.overlayFixture.requestBrowserPanel("parent-1"))
    await page.evaluate(() => new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r))))
    assert.equal((await readPanelAttrs()).moduleMode, "preview")

    await page.evaluate(() => window.overlayFixture.requestBrowserPanel("btw-1"))
    await browserDialog.waitFor()
    assert.deepEqual(await readPanelAttrs(), {
      threadId: "btw-1",
      moduleMode: "browser",
      browserUrl: "",
      inlineTitle: "",
      observeCompleted: "true",
      previewFile: "side.md"
    })

    // 3. Closing browser drawer then handing off to expanded standard panel must NOT detach replay
    await browserDialog.getByRole("button", { name: "关闭面板" }).click()
    await browserDialog.waitFor({ state: "detached" })
    assert.equal(await page.evaluate(() => window.overlayFixture.detachCalls), 3)

    await page.evaluate(() => {
      window.overlayFixture.setProps({
        renderedMainView: "thread",
        renderedPanelThreadId: "parent-1",
        btwPaneVisible: false,
        btwTabsVisible: false
      })
    })
    await page.evaluate(() => new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r))))
    await page.evaluate(() => window.overlayFixture.openOverlay("browser"))
    await page.evaluate(() => new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r))))
    assert.deepEqual(
      await page.evaluate(() => ({
        detachCalls: window.overlayFixture.detachCalls,
        rightModules: window.overlayFixture.rightModules
      })),
      { detachCalls: 3, rightModules: ["browser"] }
    )

    // A collapsed main panel opens the same file in the mode's own layout.
    const drawerPanel = previewDialog.locator("[data-overlay-drawer-panel]")
    await page.evaluate(() => {
      window.overlayFixture.setProps({ rightPanelCollapsed: true })
    })
    await page.evaluate(() => window.overlayFixture.emitPreview("parent-1", "notes.md"))
    await previewDialog.waitFor()
    assert.equal(await previewDialog.getAttribute("data-thread-preview-split"), null)
    assert.equal(await drawerPanel.evaluate(node => (node as HTMLElement).style.width), "720px")
    await previewDialog.getByRole("button", { name: "关闭面板" }).click()
    await previewDialog.waitFor({ state: "detached" })

    await page.evaluate(() => window.overlayFixture.setProps({ restoreThreadPreview: true }))
    await page.evaluate(() => window.overlayFixture.emitPreview("parent-1", "notes.md"))
    await previewDialog.locator("[data-overlay-drawer-panel]").waitFor()
    assert.equal(await previewDialog.getAttribute("data-thread-preview-split"), "")
    assert.equal(await drawerPanel.evaluate(node => (node as HTMLElement).style.width), "100%")

    // Closing a remembered preview must leave the drawer closed through its exit animation.
    for (let attempt = 0; attempt < 3; attempt += 1) {
      await previewDialog.getByRole("button", { name: "关闭面板" }).click()
      await previewDialog.waitFor({ state: "detached" })
      await page.evaluate(() => new Promise(r => setTimeout(r, 250)))
      assert.equal(await previewDialog.count(), 0)
      if (attempt < 2) {
        await page.evaluate(() => window.overlayFixture.emitPreview("parent-1", "notes.md"))
        await previewDialog.waitFor()
      }
    }

    assert.deepEqual(errors, [])
  } finally {
    await browser.close()
  }
}

void main().catch(error => {
  console.error(error)
  process.exitCode = 1
})
