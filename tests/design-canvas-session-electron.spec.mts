import { buildDesignPreload, designElectronEnv } from "./support/design-electron"
import sharp from "sharp"
import assert from "node:assert/strict"
import { createRequire } from "node:module"
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"
import { pathToFileURL } from "node:url"
import { build } from "esbuild"
import { createDesignVectorPreviewEsbuildPlugin } from "../scripts/design-vector-preview-runtime-plugin"
import { _electron, type ConsoleMessage, type ElectronApplication, type Page } from "playwright"
import {
  CANVAS_API,
  DESIGN_CANVAS_CHANNELS,
  DESIGN_CANVAS_PROTOCOL,
  type CanvasAttachment,
  type CanvasAvailabilityStatus,
  type CanvasBatchRequest,
  type CanvasBatchResult,
  type CanvasCommandValue,
  type CanvasImagePickerResult,
  type CanvasState
} from "../src/shared/design-canvas"
import { createCanvasThemeSnapshot } from "../src/renderer/src/lib/design-canvas-theme"
import { getThemeDefinition } from "../src/renderer/src/lib/theme-registry"
import { canvasThemeProperties, type CanvasThemeSnapshot } from "../src/shared/design-canvas-theme"
import type { DesignCanvasController } from "../src/main/ipc/design-canvas"
import type { DesignCanvasEditorHost } from "../src/main/services/design/canvas/editor-host"
import type { CanvasHead } from "../src/main/services/design/session-store"
import type { BrowserWindow } from "electron"

type ThemePresentation = {
  scheme: string
  toolbar: string
  layers: string
  properties: string
  dock: string
  ink: string
}
type CanvasSample = "left" | "right" | "ruler" | "center"

declare global {
  var canvasFixture: {
    groupId: string
    host: DesignCanvasEditorHost
    window: BrowserWindow
    controller: DesignCanvasController
    overlaySenderId?: number
    readFigPaints(bytes: Uint8Array): Promise<unknown>
  }
  interface Window {
    canvasFixtureInvoke(channel: string, value: unknown): Promise<unknown>
    canvasOverlay: {
      attachment: CanvasAvailabilityStatus | null
      appliedVisibility: boolean | null
      hideRequests: number
      failNextShow: boolean
      failedShows: number
      detached: boolean
      unmount(): void
    }
  }
}

const require = createRequire(import.meta.url)
const directory = await mkdtemp(join(tmpdir(), "cmb-canvas-wave1-"))
const workspace = directory
const input = join(directory, "本地组件.fig")
const html = join(directory, "main.html")
const overlayHtml = join(directory, "overlay.html")
const overlayBundle = join(directory, "overlay.js")
const picture = join(directory, "picture.png")
const preload = join(directory, "preload.cjs")
const productionPreload = join(directory, "production-preload.cjs")
const out = resolve("out")
let bundleDirectory: string | undefined
let app: ElectronApplication | undefined
let page: Page
try {
  const cache = resolve("node_modules/.cache")
  await mkdir(cache, { recursive: true })
  bundleDirectory = await mkdtemp(join(cache, "design-canvas-session-electron-"))
  const entry = join(bundleDirectory, "main.cjs")
  await writeFile(html, '<meta charset="utf-8"><title>Wave 1 canvas harness</title>')
  await writeFile(overlayHtml, `<!doctype html>
    <meta charset="utf-8">
    <style>
      body { margin: 0; font: 14px sans-serif; }
      .workspace { display: grid; height: 100vh; grid-template-columns: 320px minmax(0, 1fr); }
      .sidebar { padding: 8px; }
      .canvas-pane { display: flex; flex-direction: column; min-width: 0; min-height: 0; }
      @media (max-width: 720px) {
        .workspace { grid-template-columns: minmax(0, 1fr); grid-template-rows: 56px minmax(0, 1fr); }
      }
      [data-slot="popover-content"] { width: 240px; min-height: 130px; background: white; }
      [data-cmb-modal-dialog] { position: fixed; inset: 32px; overflow: auto; background: white; }
      [data-cmb-modal-dialog] > button:last-child { position: absolute; top: 8px; right: 8px; }
    </style>
    <div id="root"></div><script src="overlay.js"></script>`)
  await build({
    bundle: true, platform: "browser", jsx: "automatic", outfile: overlayBundle,
    alias: { "@": resolve("src/renderer/src") },
    define: { "process.env.NODE_ENV": '"test"' },
    plugins: [createDesignVectorPreviewEsbuildPlugin()],
    stdin: { resolveDir: process.cwd(), loader: "tsx", contents: `
      import { useState } from "react"
      import { createRoot } from "react-dom/client"
      import { ModelSelector } from "./src/renderer/src/components/design/DesignControls"
      import { CustomModelDialog } from "./src/renderer/src/components/chat/CustomModelDialog"
      import { DesignDraftPreservedBanner, DesignWorkspaceLayout } from "./src/renderer/src/components/design/DesignWorkspaceLayout"
      import { DesignCanvasHost } from "./src/renderer/src/components/design/DesignCanvasHost"
      import { CANVAS_API } from "./src/shared/design-canvas"
      const invoke = window.canvasFixtureInvoke
      const overlay = window.canvasOverlay = {
        attachment: null, appliedVisibility: null, hideRequests: 0, failNextShow: false,
        failedShows: 0, detached: false, unmount: () => root.unmount()
      }
      window.api = { models: {
        getBuiltinConfigs: async () => [], getCustomConfigs: async () => [],
        getTokenLimits: async () => ({
          defaultMaxTokens: 128000, minMaxTokens: 32000, maxMaxTokens: 1000000,
          defaultMaxOutputTokens: 8192, minMaxOutputTokens: 1, maxMaxOutputTokens: 100000,
          defaultTemperature: 0.1, maxTemperature: 2, defaultTopP: 0.95, maxTopP: 1,
          defaultTopK: 40, minTopK: 0, maxTopK: 1000
        }), getDefault: async () => "", onChanged: () => () => {}
      }, design: { sessions: {}, canvas: {
        attach: async (value) => {
          try { return overlay.attachment = await invoke(CANVAS_API.attach, value) }
          catch (error) { console.error("Overlay canvas attach failed", error); throw error }
        },
        detach: async (value) => {
          try {
            await invoke(CANVAS_API.detach, value)
            overlay.detached = true
          } catch (error) { console.error("Overlay canvas detach failed", error); throw error }
        },
        refresh: (value) => invoke(CANVAS_API.refresh, value),
        setTheme: (value) => invoke(CANVAS_API.setTheme, value),
        onStatus: () => () => {},
        setViewport: async (value) => {
          if (value.visible && overlay.failNextShow) {
            overlay.failNextShow = false
            overlay.failedShows++
            throw new Error("Simulated viewport IPC failure")
          }
          if (!value.visible) overlay.hideRequests++
          const result = await invoke(CANVAS_API.setViewport, value)
          if (result.applied) overlay.appliedVisibility = value.visible
          return result
        }
      } } }
      const models = [
        { id: "builtin:test", name: "测试模型", model: "test", available: true },
        { id: "builtin:alternate", name: "备用模型", model: "alternate", available: true }
      ]
      function Fixture() {
        const [chat, setChat] = useState(false)
        const [dialog, setDialog] = useState(false)
        const [model, setModel] = useState("builtin:test")
        return <div className="workspace">
          <div className="sidebar">
            <ModelSelector models={models}
              selectedId={model} onChange={setModel} onAdd={() => setDialog(true)} onEdit={() => setDialog(true)} />
          </div>
          <div className="canvas-pane">
            <header><button aria-expanded={chat} onClick={() => setChat(!chat)}>AI 对话</button></header>
            <DesignDraftPreservedBanner onReturn={() => root.unmount()} />
            <DesignWorkspaceLayout showPreview canvasMode canvasOnly={!chat}>
              <textarea aria-label="对话输入" />
              <DesignCanvasHost active sessionId={new URL(location.href).searchParams.get("session")} revision={0} />
            </DesignWorkspaceLayout>
          </div>
          <CustomModelDialog open={dialog} onOpenChange={setDialog} showRoutingTier={false} />
        </div>
      }
      const root = createRoot(document.getElementById("root"))
      root.render(<Fixture />)
    ` }
  })
  const testBridge = `{
    const { contextBridge, ipcRenderer } = require("electron");
    const allowed = new Set(${JSON.stringify(Object.values(CANVAS_API))});
    contextBridge.exposeInMainWorld("canvasFixtureInvoke", (channel, value) => {
      if (!allowed.has(channel)) throw new Error("Unexpected test IPC");
      return ipcRenderer.invoke(channel, value);
    });
  }`
  await writeFile(preload, testBridge)
  await buildDesignPreload(productionPreload, testBridge)
  await build({
    platform: "node",
    target: "node22",
    bundle: true,
    format: "cjs",
    packages: "external",
    external: ["electron"],
    outfile: entry,
    stdin: {
      resolveDir: process.cwd(),
      contents: `
      const { app, BrowserWindow, dialog, protocol } = require("electron");
      const { DatabaseSync } = require("node:sqlite");
      const { NativeSqliteAdapter } = require("./src/main/db/native-sqlite-adapter");
      const { DesignSessionStore } = require("./src/main/services/design/session-store");
      const { DesignRunManager } = require("./src/main/services/design/run-manager");
      const { CanvasDocumentService } = require("./src/main/services/design/canvas/document-service");
      const { registerDesignCanvasHandlers } = require("./src/main/ipc/design-canvas");
      const { DesignCanvasEditorHost } = require("./src/main/services/design/canvas/editor-host");
      const { decodeFigInView } = require("./src/main/services/design/canvas/fig-import");
      protocol.registerSchemesAsPrivileged([{ scheme:"design-canvas",
        privileges:{ standard:true,secure:true,supportFetchAPI:true,corsEnabled:true } }]);
      app.setPath("userData", ${JSON.stringify(join(directory, "profile"))});
      app.whenReady().then(async () => {
        const store = new DesignSessionStore(new NativeSqliteAdapter(new DatabaseSync(${JSON.stringify(join(directory, "canvas.sqlite"))})));
        const manager = new DesignRunManager(store, { execute: async () => {}, abort: () => {}, finalize: (x) => x, publish: () => {} });
        const documents = new CanvasDocumentService(store, manager);
        const groupId = (store.listGroups()[0] ?? manager.createGroup({ title: "导入工作台" })).id;
        const host = new DesignCanvasEditorHost({
          resourcesDir: ${JSON.stringify(out)}, preloadPath: ${JSON.stringify(join(out, "preload/design-canvas.js"))}
        });
        const window = new BrowserWindow({ width:1100,height:730,show:false,webPreferences:{
          sandbox:true,preload:${JSON.stringify(productionPreload)} } });
        dialog.showOpenDialog = async () => ({ canceled:false,filePaths:[${JSON.stringify(input)}] });
        const controller = registerDesignCanvasHandlers({
          withGroupCreation: async (id, work) => {
            if (id != null && !store.getGroup(id)) throw new Error("分组不存在");
            return work();
          },
          readSessionGroup: id => manager.get(id).meta.groupId ?? null,
          documents, host,
          decoderOptions: { resourcesDir:${JSON.stringify(out)},preloadPath:${JSON.stringify(join(out, "preload/design-canvas-import.js"))} },
          workspace: () => ${JSON.stringify(workspace)},
          canOpen: (sender) => sender === window.webContents.id || sender === globalThis.canvasFixture.overlaySenderId });
        globalThis.canvasFixture = { groupId, window, host, controller, readFigPaints: async (bytes) => {
          const decoded = await decodeFigInView(Buffer.from(bytes), new AbortController().signal, {
            resourcesDir:${JSON.stringify(out)},preloadPath:${JSON.stringify(join(out, "preload/design-canvas-import.js"))}
          });
          return JSON.parse(decoded.scene).graph.nodes.entries.map(([, node]) => ({
            name:node.name, type:node.type, fills:node.fills, strokes:node.strokes,
            pagePaints:node.source.fig.rawNodeFields.backgroundPaints,
            pageColor:node.source.fig.rawNodeFields.backgroundColor
          }));
        } };
        await window.loadFile(${JSON.stringify(html)});
      }).catch((error) => { console.error(error); app.exit(1); });
    `
    }
  })
  async function boot(): Promise<void> {
    const env = designElectronEnv()
    const noSandbox = env.CMB_DESIGN_CANVAS_TEST_NO_SANDBOX === "1"
    app = await _electron.launch({
      executablePath: require("electron") as string,
      args: noSandbox ? ["--no-sandbox", entry] : [entry],
      env,
      chromiumSandbox: true,
      timeout: 25_000
    })
    assert.equal(await app.evaluate(({ app }) => app.commandLine.hasSwitch("no-sandbox")), noSandbox)
    page = await app.firstWindow()
    await page.waitForFunction(() => typeof window.canvasFixtureInvoke === "function")
    assert.match(await app.evaluate(() => process.versions.electron), /^39\./)
  }
  const invoke = async <T,>(channel: string, value: unknown): Promise<T> =>
    (await page.evaluate(([name, request]) => window.canvasFixtureInvoke(name, request), [
      channel,
      value
    ] as const)) as T
  async function state(): Promise<CanvasState> {
    return app!.evaluate(() =>
      globalThis.canvasFixture.host.command({ type: "get_state" })
    ) as Promise<CanvasState>
  }
  async function waitForRevision(revision: number): Promise<CanvasState> {
    for (let i = 0; i < 160; i++) {
      const current = await state()
      if (current.revision === revision && !current.saving) return current
      await new Promise((done) => setTimeout(done, 50))
    }
    throw new Error("No committed revision " + revision)
  }
  const bounds = { x: 0, y: 0, width: 1000, height: 640 }
  const themeFor = (id: string): CanvasThemeSnapshot => createCanvasThemeSnapshot(getThemeDefinition(id))
  async function verifySidebars(): Promise<void> {
    type SidebarLayout = {
      layers: boolean
      properties: boolean
      width: number
      height: number
      bufferMatches: boolean
      sameCanvas: boolean
      dockCentered: boolean
      panelsBelow: boolean
      panelWidths: number[]
      controlsAtEdges: boolean
      zoom: string
    }
    const { id: sessionId } = await invoke<{ id: string }>(CANVAS_API.create, {
      workspacePath: workspace, requestId: "sidebar-fixture"
    })
    const attach = async (): Promise<CanvasAttachment> => {
      const result = await invoke<CanvasAvailabilityStatus>(CANVAS_API.attach, {
        sessionId, bounds, viewportSeq: 0, theme: themeFor("codex-light")
      })
      assert.equal(result.status, "ready", JSON.stringify(result))
      return { sessionId, attachmentId: result.attachmentId }
    }
    let lease = await attach()
    let viewportSeq = 0
    const setWidth = async (width: number): Promise<void> => {
      assert.deepEqual(await invoke(CANVAS_API.setViewport, {
        ...lease, bounds: { ...bounds, width }, viewportSeq: ++viewportSeq, visible: true
      }), { applied: true })
    }
    const evaluateEditor = <T,>(script: string): Promise<T> => app!.evaluate((_electron, code) =>
      globalThis.canvasFixture.host.webContents!.executeJavaScript(code), script)
    const toggle = (side: "layers" | "properties"): string =>
      `document.querySelector('[aria-controls="canvas-${side}-panel"]')`
    const click = (side: "layers" | "properties"): Promise<void> => evaluateEditor(`${toggle(side)}.click()`)
    async function waitFor<T>(read: () => Promise<T>, check: (value: T) => boolean, description: string): Promise<T> {
      for (let attempt = 0; attempt < 100; attempt++) {
        const value = await read()
        if (check(value)) return value
        if (attempt === 99) assert.fail(`${description}: ${JSON.stringify(value)}`)
        await new Promise((done) => setTimeout(done, 30))
      }
      throw new Error(description)
    }
    const readLayout = (): Promise<SidebarLayout> => evaluateEditor<SidebarLayout>(`(() => {
      const stage = document.querySelector(".editor-stage").getBoundingClientRect();
      const dock = document.querySelector(".canvas-tool-dock").getBoundingClientRect();
      const canvas = document.querySelector(".design-canvas");
      const toolbar = document.querySelector(".editor-toolbar").getBoundingClientRect();
      const left = ${toggle("layers")}.getBoundingClientRect();
      const right = ${toggle("properties")}.getBoundingClientRect();
      const panels = [document.querySelector("#canvas-layers-panel"), document.querySelector("#canvas-properties-panel")];
      return {
        layers: panels[0].hidden,
        properties: panels[1].hidden,
        width: stage.width,
        height: stage.height,
        bufferMatches: canvas.width === Math.round(stage.width * devicePixelRatio) &&
          canvas.height === Math.round(stage.height * devicePixelRatio),
        sameCanvas: canvas === window.sidebarTestCanvas,
        dockCentered: Math.abs(stage.left + stage.width / 2 - dock.left - dock.width / 2) <= 1 &&
          stage.bottom - dock.bottom >= 8,
        panelsBelow: panels.filter(panel => !panel.hidden).every(panel => panel.getBoundingClientRect().top >= stage.bottom),
        panelWidths: panels.map(panel => panel.getBoundingClientRect().width),
        controlsAtEdges: Math.abs(left.left - toolbar.left - 6) <= 1 &&
          Math.abs(toolbar.right - right.right - 6) <= 1 && left.top === right.top,
        zoom: document.querySelector('[title="适应画布"]').textContent
      };
    })()`)
    const expectLayout = async (layers: boolean, properties: boolean, width: number): Promise<SidebarLayout> => {
      const layout = await waitFor(readLayout, (value) =>
        value.layers === layers && value.properties === properties && value.width === width && value.bufferMatches,
      `Expected layout ${layers}/${properties} at ${width}px`)
      assert.equal(layout.dockCentered, true)
      assert.equal(layout.controlsAtEdges, true)
      return layout
    }
    const checkToggleTheme = async (theme: CanvasThemeSnapshot): Promise<void> => {
      const properties = canvasThemeProperties(theme)
      const rgb = (hex: string): string => "rgb(" + [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16)).join(", ") + ")"
      const expected = (["--design-ui-elevated", "--design-ui-text", "--design-ui-border"] as const)
        .map((key) => rgb(properties[key]))
      const read = (): Promise<string[][]> => evaluateEditor<string[][]>(`Array.from(document.querySelectorAll(".editor-sidebar-toggle"), button => {
        const style = getComputedStyle(button);
        return [style.backgroundColor, style.color, style.borderTopColor];
      })`)
      await waitFor(read, (colors) => JSON.stringify(colors) === JSON.stringify([expected, expected]),
        `Expected ${theme.colorScheme} canvas toggle colors`)
    }
    const pressKey = async (side: "layers" | "properties", keyCode: "Return" | "Space"): Promise<void> => {
      await waitFor(
        () => evaluateEditor<boolean>(`document.hasFocus() && document.activeElement === ${toggle(side)}`),
        Boolean,
        `Expected keyboard focus on the ${side} toggle before ${keyCode}`
      )
      await app!.evaluate(async (_electron, keyCode) => {
        const contents = globalThis.canvasFixture.host.webContents!
        const character = keyCode === "Return" ? "\r" : " "
        await contents.sendInputEvent({ type: "keyDown", keyCode })
        await contents.sendInputEvent({ type: "char", keyCode: character })
        await contents.sendInputEvent({ type: "keyUp", keyCode })
      }, keyCode)
    }

    try {
      await setWidth(bounds.width)
      await evaluateEditor('window.sidebarTestCanvas = document.querySelector(".design-canvas"); true')
      const initial = await expectLayout(false, false, 580)
      await checkToggleTheme(themeFor("codex-light"))
      for (const [side, layers, properties, width] of [
        ["layers", true, false, 780], ["properties", true, true, 1000],
        ["layers", false, true, 800], ["properties", false, false, 580]
      ] as const) {
        await click(side)
        const layout = await expectLayout(layers, properties, width)
        assert.equal(layout.sameCanvas, true)
        assert.equal(layout.zoom, initial.zoom)
      }
      assert.equal((await state()).revision, 0)
      const dark = themeFor("codex-dark")
      assert.deepEqual(await invoke(CANVAS_API.setTheme, { ...lease, sequence: 1, theme: dark }), { applied: true })
      await checkToggleTheme(dark)

      await setWidth(320)
      const compact = await expectLayout(false, false, 320)
      assert.equal(compact.panelsBelow, true)
      assert.deepEqual(compact.panelWidths, [160, 160])
      await click("layers")
      assert.deepEqual((await expectLayout(true, false, 320)).panelWidths, [0, 320])
      await evaluateEditor(`for (let i = 0; i < 10; i++) ${toggle("layers")}.click(); ${toggle("properties")}.click()`)
      const compactClosed = await expectLayout(true, true, 320)
      assert.equal(compactClosed.sameCanvas, true)
      assert.ok(compactClosed.height > compact.height)
      assert.equal((await state()).revision, 0)

      await setWidth(bounds.width)
      await click("layers")
      await click("properties")
      await expectLayout(false, false, 580)
      const { pageId } = await state()
      const batch: CanvasBatchRequest = {
        protocol: DESIGN_CANVAS_PROTOCOL, commandId: "sidebar-layers", baseRevision: 0,
        operations: [
          ...Array.from({ length: 22 }, (_, i) => ({
            type: "create_shape" as const, shape: "RECTANGLE" as const, parentId: pageId,
            properties: { name: `图层 ${i}`, x: i * 12 }
          })),
          { type: "create_frame", parentId: pageId, binding: "frame", properties: { name: "测试画板" } },
          { type: "create_shape", shape: "RECTANGLE", parentId: "$frame", properties: { name: "测试子图层" } }
        ]
      }
      const result = await app!.evaluate((_electron, [request, changes]) => {
        const { controller, window } = globalThis.canvasFixture
        return controller.applyBatch(window, request, changes)
      }, [lease, batch] as const)
      assert.equal(result.status, "committed")
      const populated = await waitForRevision(1)
      const selected = populated.nodes.find((node) => node.name === "测试子图层")
      assert.ok(selected)
      await evaluateEditor('document.querySelector(".layer-caret").click()')
      await click("layers")
      await click("properties")
      await expectLayout(true, true, 1000)
      await app!.evaluate((_electron, [pageId, layerId]) => globalThis.canvasFixture.host.command({
        type: "set_target", pageId, selectedNodeIds: [layerId]
      }), [pageId, selected.id])
      await click("properties")
      await click("layers")
      await expectLayout(false, false, 580)
      const selection = await evaluateEditor(`(() => {
        const panel = document.querySelector("#canvas-layers-panel");
        const selected = panel.querySelector('.layer-name[aria-pressed="true"]');
        return {
          id: selected.dataset.layerId,
          inView: panel.scrollTop > 0 && selected.getBoundingClientRect().bottom <= panel.getBoundingClientRect().bottom + 1,
          properties: document.querySelector("#canvas-properties-panel h2").textContent
        };
      })()`)
      assert.deepEqual(selection, { id: selected.id, inView: true, properties: "测试子图层" })
      assert.equal((await state()).revision, 1)

      await app!.evaluate(() => {
        const { window } = globalThis.canvasFixture
        window.show()
        window.focus()
      })
      await waitFor(() => app!.evaluate(() => globalThis.canvasFixture.window.isFocused()), Boolean,
        "Expected keyboard focus on the canvas test window")
      await app!.evaluate(() => globalThis.canvasFixture.host.webContents!.focus())
      await waitFor(() => evaluateEditor<boolean>("document.hasFocus()"), Boolean,
        "Expected keyboard focus inside the canvas editor")

      await evaluateEditor(`
        document.querySelector('.layer-name[aria-pressed="true"]').dispatchEvent(new MouseEvent("dblclick"))
      `)
      await waitFor(
        () => evaluateEditor<boolean>('document.activeElement?.matches(".layer-rename") === true'),
        Boolean,
        "Expected focus on the layer rename input"
      )
      assert.equal(await evaluateEditor(`(() => {
        const input = document.querySelector(".layer-rename");
        if (!input || document.activeElement !== input) return false;
        input.value = "完成重命名";
        ${toggle("layers")}.click();
        return document.activeElement === ${toggle("layers")};
      })()`), true, "Expected the layers toggle to take focus from the rename input")
      assert.equal((await waitForRevision(2)).nodes.find((node) => node.id === selected.id)?.name, "完成重命名")
      await expectLayout(true, false, 780)

      await pressKey("layers", "Return")
      await expectLayout(false, false, 580)
      await evaluateEditor(`${toggle("properties")}.focus()`)
      await pressKey("properties", "Space")
      await expectLayout(false, true, 800)
      await invoke(CANVAS_API.detach, lease)
      lease = await attach()
      await setWidth(bounds.width)
      assert.equal((await expectLayout(false, true, 800)).sameCanvas, false)
      assert.equal((await state()).revision, 2)

      await click("properties")
      await expectLayout(false, false, 580)
    } finally {
      await invoke(CANVAS_API.detach, lease)
      await app!.evaluate(() => globalThis.canvasFixture.window.hide())
    }
    console.log("Canvas sidebar keyboard, theme, renderer resizing and reattachment passed")
  }
  const marker = "离线设计验证"
  await boot()
  await verifySidebars()
  // On macOS capturePage can wait indefinitely for a frame after the parent was hidden.
  if (process.platform === "darwin")
    await app!.evaluate(() => globalThis.canvasFixture.window.showInactive())
  const created = await invoke<{ id: string }>(CANVAS_API.create, {
    workspacePath: workspace,
    requestId: "fixture"
  })
  const attaching = { sessionId: created.id, bounds, viewportSeq: 0, theme: themeFor("codex-light") }
  const attached = await invoke<{ status: string; attachmentId: string }>(
    CANVAS_API.attach,
    attaching
  )
  assert.equal(attached.status, "ready", JSON.stringify(attached))
  const lease = { sessionId: created.id, attachmentId: attached.attachmentId }
  const visible = (): Promise<boolean> =>
    app!.evaluate(() => globalThis.canvasFixture.host.visible)
  assert.equal(await visible(), false)
  await invoke(CANVAS_API.setViewport, { ...lease, bounds, viewportSeq: 1, visible: true })
  assert.equal(await visible(), true)
  await invoke(CANVAS_API.setViewport, { ...lease, bounds, viewportSeq: 3, visible: false })
  await invoke(CANVAS_API.setViewport, { ...lease, bounds, viewportSeq: 2, visible: true })
  assert.equal(await visible(), false)
  await invoke(CANVAS_API.setViewport, { ...lease, bounds, viewportSeq: 4, visible: true })
  const readTheme = (): Promise<ThemePresentation | null> => app!.evaluate(async () => {
    const { host } = globalThis.canvasFixture
    const contents = host.webContents
    if (!contents || contents.isDestroyed()) return null
    return contents.executeJavaScript(`(() => {
      const toolbar = document.querySelector(".editor-toolbar");
      const layers = document.querySelector(".editor-layers");
      const properties = document.querySelector(".editor-properties");
      const dock = document.querySelector(".canvas-tool-dock");
      return !toolbar || !layers || !properties || !dock ? null : {
        scheme: getComputedStyle(document.documentElement).colorScheme,
        toolbar: getComputedStyle(toolbar).backgroundColor,
        layers: getComputedStyle(layers).backgroundColor,
        properties: getComputedStyle(properties).backgroundColor,
        dock: getComputedStyle(dock).backgroundColor,
        ink: getComputedStyle(properties).color
      };
    })()`).catch(() => null)
  })
  const rgbChannels = (color: string): number[] =>
    [1, 3, 5].map((index) => parseInt(color.slice(index, index + 2), 16))
  const waitTheme = async (id: string): Promise<void> => {
    const theme = themeFor(id)
    const colors = canvasThemeProperties(theme)
    const rgb = (color: string): string => "rgb(" + rgbChannels(color).join(", ") + ")"
    const expected = {
      scheme: theme.colorScheme,
      toolbar: rgb(colors["--design-ui-toolbar"]),
      layers: rgb(colors["--design-ui-panel"]),
      properties: rgb(colors["--design-ui-panel"]),
      dock: rgb(colors["--design-ui-elevated"]),
      ink: rgb(colors["--design-ui-panel-text"])
    }
    for (let i = 0; i < 120; i++) {
      const actual = await readTheme()
      if (JSON.stringify(actual) === JSON.stringify(expected)) return
      await new Promise((done) => setTimeout(done, 50))
    }
    assert.deepEqual(await readTheme(), expected)
  }
  const captureCanvasPixel = async (sample: CanvasSample = "right"): Promise<number[]> => {
    const png = await app!.evaluate(async (_electron, sample) => {
      const child = globalThis.canvasFixture.host.webContents!
      const rect = await child.executeJavaScript(`(() => {
        const canvas = document.querySelector(".design-canvas").getBoundingClientRect();
        const sample = ${JSON.stringify(sample)};
        if (sample === "center") {
          const dock = document.querySelector(".canvas-tool-dock").getBoundingClientRect();
          return { x: Math.floor(canvas.left + canvas.width / 2), y: Math.floor((canvas.top + dock.top) / 2), width: 1, height: 1 };
        }
        const x = sample === "ruler" ? canvas.left + 6
          : sample === "left" ? canvas.left + 80 : canvas.right - 24;
        const y = sample === "ruler" ? canvas.top + 6 : canvas.bottom - 24;
        return { x: Math.floor(x), y: Math.floor(y), width: 1, height: 1 };
      })()`)
      return (await child.capturePage(rect, { stayHidden: true })).toPNG()
    }, sample)
    const rgba = await sharp(Buffer.from(png)).ensureAlpha().raw().toBuffer()
    return [...rgba.subarray(0, 4)]
  }
  const waitCanvasPixel = async (color: string, sample: CanvasSample = "right"): Promise<number[]> => {
    const expected = [...rgbChannels(color), 255]
    let pixel: number[] = []
    for (let i = 0; i < 80; i++) {
      pixel = await captureCanvasPixel(sample)
      if (
        pixel[3] === 255 &&
        expected.slice(0, 3).every((channel, index) => Math.abs(pixel[index] - channel) <= 1)
      )
        return pixel
      await new Promise((done) => setTimeout(done, 50))
    }
    assert.fail(`Canvas ${sample} pixel ${pixel.join(",")} did not match ${expected.join(",")}`)
  }
  const waitRuler = (id: string): Promise<number[]> =>
    waitCanvasPixel(canvasThemeProperties(themeFor(id))["--design-ui-toolbar"], "ruler")
  const applyTheme = (id: string, sequence: number): Promise<{ applied: boolean }> => page.evaluate(
    (update) => window.api.design.canvas.setTheme(update),
    { ...lease, sequence, theme: themeFor(id) }
  )
  await waitTheme("codex-light")
  const dock = await app!.evaluate(() => globalThis.canvasFixture.host.webContents!.executeJavaScript(`(() => {
    const stage = document.querySelector(".editor-stage");
    const dock = stage.querySelector(".canvas-tool-dock");
    const hand = dock.querySelector('[data-tool="HAND"]');
    const move = dock.querySelector('[data-tool="SELECT"]');
    const before = move.getAttribute("aria-pressed");
    hand.click();
    return new Promise(resolve => requestAnimationFrame(() => {
      const stageBox = stage.getBoundingClientRect();
      const dockBox = dock.getBoundingClientRect();
      const handActive = hand.getAttribute("aria-pressed");
      move.click();
      resolve({
        centered: Math.abs((stageBox.left + stageBox.right - dockBox.left - dockBox.right) / 2) <= 1,
        aboveBottom: stageBox.bottom - dockBox.bottom >= 8,
        topDraw: Boolean(document.querySelector('.editor-toolbar [data-tool="FRAME"]')),
        before, handActive
      });
    }));
  })()`))
  assert.deepEqual(dock, { centered: true, aboveBottom: true, topDraw: true, before: "true", handActive: "true" })
  await waitRuler("codex-light")
  const lightPixel = await waitCanvasPixel("#f5f5f5")
  assert.deepEqual(await applyTheme("codex-dark", 1), { applied: true })
  await waitTheme("codex-dark")
  await waitRuler("codex-dark")
  assert.deepEqual(await waitCanvasPixel("#f5f5f5"), lightPixel)
  assert.deepEqual(await applyTheme("codex-light", 2), { applied: true })
  await waitTheme("codex-light")

  const solidPageColor = "#36546a"
  const initial = await state()
  const batch: CanvasBatchRequest = {
    protocol: DESIGN_CANVAS_PROTOCOL,
    commandId: "first-batch",
    baseRevision: initial.revision,
    operations: [
      {
        type: "update_paint",
        target: "page_background",
        nodeId: initial.pageId,
        index: 0,
        paint: { color: solidPageColor }
      },
      {
        type: "create_frame",
        parentId: initial.pageId,
        binding: "frame",
        properties: { name: "可编辑画板", x: 60, y: 60, layoutMode: "VERTICAL", fill: "#335a9e" }
      },
      { type: "create_text", parentId: "$frame", properties: { text: marker, name: "标题" } }
    ]
  }
  const applied = await app!.evaluate(
    (_electron, [request, changes]) => {
      const { controller, window } = globalThis.canvasFixture
      return controller.applyBatch(window, request, changes)
    },
    [lease, batch] as const
  )
  assert.equal(applied.status, "committed")
  const firstRevision = await waitForRevision(1)
  await waitCanvasPixel(solidPageColor)
  const frame = firstRevision.nodes.find((node) => node.name === "可编辑画板")
  const title = firstRevision.nodes.find((node) => node.text === marker)
  assert.ok(frame)
  assert.ok(title)
  assert.equal(title.type, "TEXT")
  const layerTree = (script: string): Promise<unknown> =>
    app!.evaluate((_electron, script) =>
      globalThis.canvasFixture.host.webContents!.executeJavaScript(script), script)
  const treeState = (): Promise<unknown> => layerTree(`(() => {
    const caret = document.querySelector(".layer-caret");
    const layer = document.querySelector('.layer-name[aria-pressed="true"]');
    return {
      expanded: caret.getAttribute("aria-expanded"),
      label: layer?.getAttribute("aria-label"),
      properties: document.querySelector(".editor-properties h2")?.textContent
    };
  })()`)
  await layerTree(`document.querySelector(".layer-caret").click()`)
  assert.deepEqual(await treeState(), { expanded: "false", label: undefined, properties: "属性" })
  assert.deepEqual((await state()).selection, [])

  // A selection from the editor, rather than a row activation, exposes the nested layer.
  await app!.evaluate((_electron, [pageId, id]) => globalThis.canvasFixture.host.command({
    type: "set_target", pageId, selectedNodeIds: [id]
  }), [firstRevision.pageId, title.id])
  assert.deepEqual(await treeState(), { expanded: "true", label: "标题 · 文字", properties: "标题" })
  await layerTree(`document.querySelector(".layer-caret").click()`)
  assert.deepEqual((await state()).selection, [title.id])
  assert.equal((await state()).revision, 1)

  await app!.evaluate(async () => {
    await globalThis.canvasFixture.host.webContents!.executeJavaScript(`
      (() => {
        Array.from(document.querySelectorAll(".layer-name")).find(el => el.textContent === "可编辑画板").click();
        return new Promise((resolve) => requestAnimationFrame(() => {
          const input = document.querySelector('[data-property="x"]');
          input.value = "83";
          input.dispatchEvent(new Event("change", { bubbles:true }));
          resolve();
        }));
      })()
    `)
  })
  const edited = await waitForRevision(2)
  assert.equal(edited.nodes.find((node) => node.id === frame.id)?.x, 83)
  assert.deepEqual(edited.selection, [frame.id])
  const foldedFrame = {
    expanded: "false", label: "可编辑画板 · 画板 · 纵向自动布局", properties: "可编辑画板"
  }
  assert.deepEqual(await treeState(), foldedFrame)
  await invoke(CANVAS_API.history, { ...lease, action: "undo", commandId: "undo", baseRevision: 2 })
  const undone = await waitForRevision(3)
  assert.equal(undone.nodes.find((node) => node.id === frame.id)?.x, 60)
  assert.deepEqual(undone.selection, [frame.id])
  assert.deepEqual(await treeState(), foldedFrame)
  await invoke(CANVAS_API.history, { ...lease, action: "redo", commandId: "redo", baseRevision: 3 })
  const redone = await waitForRevision(4)
  assert.equal(redone.nodes.find((node) => node.id === frame.id)?.x, 83)
  assert.deepEqual(redone.selection, [frame.id])
  assert.deepEqual(await treeState(), foldedFrame)
  const contentSnapshot = (): Promise<{ head: CanvasHead; scene: CanvasCommandValue; png: CanvasCommandValue }> => app!.evaluate(async (_electron, id) => {
    const { host, controller } = globalThis.canvasFixture
    return {
      head: controller.documents.current(id).head,
      scene: await host.command({ type: "export_scene_json" }),
      png: await host.command({ type: "capture_png" })
    }
  }, created.id)
  // Let the existing revision-4 preview finish before comparing the persisted head.
  for (let i = 0; i < 80; i++) {
    const previewRevision = await app!.evaluate((_electron, id) =>
      globalThis.canvasFixture.controller.documents.current(id).head.previewRevision, created.id)
    if (previewRevision === 4) break
    await new Promise((done) => setTimeout(done, 50))
  }
  const before = await contentSnapshot()
  const figPaints = async (): Promise<unknown> => app!.evaluate(async () => {
    const { host, readFigPaints } = globalThis.canvasFixture
    const fig = await host.command({ type: "export_fig" })
    if (!("bytes" in fig)) throw new Error("Missing .fig bytes")
    return readFigPaints(fig.bytes)
  })
  const beforeFig = await figPaints()
  assert.deepEqual(await applyTheme("codex-dark", 3), { applied: true })
  await waitTheme("codex-dark")
  await waitRuler("codex-dark")
  await waitCanvasPixel(solidPageColor)
  assert.deepEqual(await applyTheme("catppuccin-light", 4), { applied: true })
  await waitTheme("catppuccin-light")
  assert.deepEqual(await applyTheme("ayu-dark", 5), { applied: true })
  await waitTheme("ayu-dark")
  assert.deepEqual(await applyTheme("codex-light", 4), { applied: false })
  await app!.evaluate((_electron, [channel, theme]) => {
    globalThis.canvasFixture.host.webContents!.mainFrame.send(channel, {
      editorEpoch: "previous-epoch", sequence: 99, theme
    })
  }, [DESIGN_CANVAS_CHANNELS.themeUpdate, themeFor("codex-light")] as const)
  await waitTheme("ayu-dark")
  assert.deepEqual(await contentSnapshot(), before)
  assert.deepEqual(await figPaints(), beforeFig)

  const oldId = await app!.evaluate(() => {
    const child = globalThis.canvasFixture.host.webContents!
    const id = child.id
    child.forcefullyCrashRenderer()
    return id
  })
  assert.deepEqual(await applyTheme("catppuccin-light", 6), { applied: true })
  await waitTheme("catppuccin-light")
  assert.notEqual(await app!.evaluate(() => globalThis.canvasFixture.host.webContents?.id), oldId)
  assert.deepEqual((await waitForRevision(4)).selection, [frame.id])
  const exported = await app!.evaluate(() =>
    globalThis.canvasFixture.host.command({ type: "export_fig" })
  )
  assert.ok("bytes" in exported)
  await writeFile(input, Uint8Array.from(exported.bytes))
  const staged = await invoke<{ jobId: string; pages: Array<{ id: string }> }>(
    CANVAS_API.stageImport,
    { requestId: "fig-staging", workspacePath: workspace }
  )
  assert.ok(staged.pages.length)
  const groupId = await app!.evaluate(() => globalThis.canvasFixture.groupId)
  const imported = await invoke<{ id: string; meta: { title: string; groupId: string; canvas: { source: string } } }>(
    CANVAS_API.commitImport,
    {
      jobId: staged.jobId,
      commandId: "import",
      groupId,
      title: "完整 Figma 稿"
    }
  )
  assert.equal(imported.meta.canvas.source, "fig")
  assert.equal(imported.meta.groupId, groupId)
  assert.equal(imported.meta.title, "完整 Figma 稿")
  assert.deepEqual(
    await app!.evaluate(() => globalThis.canvasFixture.host.attemptedExternalUrls),
    []
  )
  await invoke(CANVAS_API.flush, lease)
  await invoke(CANVAS_API.detach, lease)
  await app!.close()
  app = undefined
  await boot()
  if (process.platform === "darwin")
    await app!.evaluate(() => globalThis.canvasFixture.window.showInactive())
  const restored = await invoke<{ status: string }>(CANVAS_API.attach, attaching)
  assert.equal(restored.status, "ready", JSON.stringify(restored))
  const reloaded = await waitForRevision(4)
  assert.equal(reloaded.nodes.find((node) => node.name === "可编辑画板")?.x, 83)
  assert.ok(reloaded.nodes.some((node) => node.text === marker))
  assert.deepEqual(
    await app!.evaluate(() => globalThis.canvasFixture.host.attemptedExternalUrls),
    []
  )
  assert.equal(
    JSON.parse(await readFile(join(workspace, ".cmb-design", created.id, "canvas.json"), "utf8"))
      .revision,
    4
  )
  const importedView = await invoke<CanvasAvailabilityStatus>(CANVAS_API.attach, {
    ...attaching,
    sessionId: imported.id
  })
  assert.equal(importedView.status, "ready", JSON.stringify(importedView))
  assert.ok((await state()).nodes.some((node) => node.text === marker))
  const importedLease = { sessionId: imported.id, attachmentId: importedView.attachmentId }
  await invoke(CANVAS_API.setViewport, { ...importedLease, bounds, viewportSeq: 1, visible: true })
  await waitTheme("codex-light")
  await waitCanvasPixel("#335a9e", "center")
  assert.equal(await layerTree(`document.querySelector('[title="适应画布"]').textContent`), "100%")
  const importedPagePixel = await waitCanvasPixel(solidPageColor)
  assert.deepEqual(await invoke(CANVAS_API.setTheme, {
    ...importedLease, sequence: 1, theme: themeFor("codex-dark")
  }), { applied: true })
  await waitTheme("codex-dark")
  await waitRuler("codex-dark")
  assert.deepEqual(await waitCanvasPixel(solidPageColor), importedPagePixel)
  await invoke(CANVAS_API.detach, {
    sessionId: imported.id,
    attachmentId: importedView.attachmentId
  })

  const drawRequest = { requestId: "manual-drawing", groupId, initialSettings: { outputStyle: "concise" } }
  const drawing = await invoke<import("../src/shared/managed-design-session").DesignSessionSnapshot>(
    CANVAS_API.create, drawRequest
  )
  assert.equal(drawing.meta.groupId, groupId)
  assert.equal(drawing.state.canvas?.revision, 0)
  assert.equal(drawing.settings?.outputStyle, "concise")
  assert.equal((await invoke<{ id: string }>(CANVAS_API.create, drawRequest)).id, drawing.id)
  await assert.rejects(invoke(CANVAS_API.create, { requestId: drawRequest.requestId }))
  await assert.rejects(invoke(CANVAS_API.create, { requestId: "orphan", groupId: "missing" }), /分组不存在/)
  const [overlayPage, overlayWindowId] = await Promise.all([
    app!.waitForEvent("window", { timeout: 15_000 }),
    app!.evaluate(async ({ BrowserWindow }, [preloadPath, bootstrap]) => {
      const window = new BrowserWindow({
        width: 1100, height: 730, webPreferences: { sandbox: true, preload: preloadPath }
      })
      globalThis.canvasFixture.overlaySenderId = window.webContents.id
      window.once("closed", () => { globalThis.canvasFixture.overlaySenderId = undefined })
      await window.loadFile(bootstrap)
      return window.id
    }, [preload, html] as const)
  ])
  const rendererFailure = Promise.withResolvers<never>()
  const reportPageError = (error: Error): void => {
    rendererFailure.reject(new Error("Overlay renderer error: " + error.message, { cause: error }))
  }
  const reportConsoleError = (message: ConsoleMessage): void => {
    if (message.type() === "error")
      rendererFailure.reject(new Error("Overlay console error: " + message.text()))
  }
  overlayPage.on("pageerror", reportPageError)
  overlayPage.on("console", reportConsoleError)
  const verifyOverlay = async (): Promise<void> => {
    const url = pathToFileURL(overlayHtml)
    url.searchParams.set("session", drawing.id)
    await overlayPage.goto(url.href)
    await overlayPage.waitForFunction(() => Boolean(window.canvasOverlay?.attachment))
    const overlayAttachment = await overlayPage.evaluate(() => window.canvasOverlay.attachment)
    assert.ok(overlayAttachment?.status === "ready", JSON.stringify(overlayAttachment))
    const nativeContentsId = await app!.evaluate(() => globalThis.canvasFixture.host.webContents?.id)
    assert.ok(nativeContentsId)
    const waitVisibility = async (expected: boolean): Promise<void> => {
      await overlayPage.waitForFunction(
        (value) => window.canvasOverlay.appliedVisibility === value,
        expected
      )
      assert.equal(await visible(), expected)
      assert.equal(
        await app!.evaluate(() => globalThis.canvasFixture.host.webContents?.id),
        nativeContentsId
      )
      assert.deepEqual(
        await overlayPage.evaluate(() => window.canvasOverlay.attachment),
        overlayAttachment
      )
    }
    const popover = overlayPage.locator("[data-cmb-canvas-popover]")
    const sidebar = overlayPage.locator(".sidebar")
    const model = sidebar.getByRole("button", { name: "测试模型", exact: true })
    const waitForIntersection = async (expected: boolean): Promise<void> => {
      await overlayPage.waitForFunction((value) => {
        const overlay = document.querySelector("[data-cmb-canvas-popover]")?.getBoundingClientRect()
        const canvas = document.querySelector("[data-testid='design-canvas-host']")?.getBoundingClientRect()
        if (!overlay?.width || !overlay.height || overlay.top < 0 || !canvas?.width || !canvas.height)
          return false
        const intersects = overlay.left < canvas.right && overlay.right > canvas.left &&
          overlay.top < canvas.bottom && overlay.bottom > canvas.top
        return intersects === value
      }, expected)
    }
    await waitVisibility(true)
    const layout = overlayPage.getByTestId("design-workspace")
    const chat = overlayPage.getByRole("button", { name: "AI 对话" })
    assert.equal(await layout.getAttribute("data-layout"), "canvas")
    assert.equal(await layout.getByRole("separator").count(), 0)
    const banner = overlayPage.getByRole("status").filter({ hasText: "已打开空白画布" })
    const bannerBounds = await banner.boundingBox()
    const hostBounds = await overlayPage.getByTestId("design-canvas-host").boundingBox()
    assert.ok(bannerBounds && hostBounds && bannerBounds.y + bannerBounds.height <= hostBounds.y)
    const nativeBounds = await app!.evaluate(({ BrowserWindow, WebContentsView }, id) => {
      const contents = globalThis.canvasFixture.host.webContents
      return BrowserWindow.fromId(id)!
        .contentView.children.find(
          (view) => view instanceof WebContentsView && view.webContents === contents
        )
        ?.getBounds()
    }, overlayWindowId)
    assert.ok(nativeBounds && nativeBounds.y >= Math.round(bannerBounds.y + bannerBounds.height))
    assert.equal(nativeBounds.y, Math.round(hostBounds.y))
    assert.equal((await state()).revision, 0)
    await app!.evaluate(async () => {
      const contents = globalThis.canvasFixture.host.webContents!
      const { x, y } = await contents.executeJavaScript(`(() => {
        document.querySelector('[data-tool="RECTANGLE"]').click()
        const rect = document.querySelector(".design-canvas").getBoundingClientRect()
        return { x: Math.round(rect.left + rect.width / 3), y: Math.round(rect.top + rect.height / 3) }
      })()`)
      contents.focus()
      contents.sendInputEvent({ type: "mouseMove", x, y })
      contents.sendInputEvent({ type: "mouseDown", x, y, button: "left", clickCount: 1 })
      for (let offset = 10; offset <= 80; offset += 10) {
        contents.sendInputEvent({
          type: "mouseMove",
          x: x + offset,
          y: y + offset / 2,
          button: "left",
          modifiers: ["leftbuttondown"]
        })
      }
      contents.sendInputEvent({
        type: "mouseUp",
        x: x + 80,
        y: y + 40,
        button: "left",
        clickCount: 1
      })
    })
    const drawn = await waitForRevision(1)
    assert.ok(
      drawn.canUndo && drawn.nodes.some((node) => node.type === "RECTANGLE" && node.width > 1)
    )
    for (const mode of ["split", "canvas"]) {
      await chat.click()
      await overlayPage.locator(`[data-layout="${mode}"]`).waitFor()
      await overlayPage.evaluate(
        () =>
          new Promise<void>((done) =>
            requestAnimationFrame(() => requestAnimationFrame(() => done()))
          )
      )
      await waitVisibility(true)
      assert.equal((await state()).revision, 1)
    }
    const hideRequests = await overlayPage.evaluate(() => window.canvasOverlay.hideRequests)
    await model.click()
    await popover.waitFor()
    await waitForIntersection(false)
    await overlayPage.evaluate(() => new Promise<void>((done) => {
      requestAnimationFrame(() => requestAnimationFrame(() => done()))
    }))
    await waitVisibility(true)
    assert.equal(await overlayPage.evaluate(() => window.canvasOverlay.hideRequests), hideRequests)
    await overlayPage.keyboard.press("Escape")
    await popover.waitFor({ state: "hidden" })

    await app!.evaluate(({ BrowserWindow }, id) => {
      BrowserWindow.fromId(id)!.setContentSize(600, 730)
    }, overlayWindowId)
    await overlayPage.waitForFunction(() => matchMedia("(max-width: 720px)").matches)
    await model.click()
    await waitForIntersection(true)
    await waitVisibility(false)
    await overlayPage.keyboard.press("Escape")
    await popover.waitFor({ state: "hidden" })
    await waitVisibility(true)

    await model.click()
    await waitVisibility(false)
    await popover.getByRole("button", { name: "备用模型", exact: true }).click()
    const selected = sidebar.getByRole("button", { name: "备用模型", exact: true })
    await selected.waitFor()
    await popover.waitFor({ state: "hidden" })
    await waitVisibility(true)

    await selected.click()
    await waitVisibility(false)
    await popover.getByRole("button", { name: "新增模型", exact: true }).click()
    const dialog = overlayPage.getByRole("dialog", { name: "编辑模型配置" })
    await dialog.waitFor()
    await waitVisibility(false)
    await overlayPage.evaluate(() => { window.canvasOverlay.failNextShow = true })
    await dialog.getByRole("button", { name: "Close", exact: true }).click()
    await dialog.waitFor({ state: "hidden" })
    await overlayPage.waitForFunction(() => window.canvasOverlay.failedShows === 1)
    await waitVisibility(true)

    await overlayPage.evaluate(() => window.canvasOverlay.unmount())
    await overlayPage.waitForFunction(() => window.canvasOverlay.detached)
    assert.equal(await app!.evaluate(() => globalThis.canvasFixture.host.webContents?.id), undefined)
  }
  try {
    await Promise.race([verifyOverlay(), rendererFailure.promise])
  } finally {
    overlayPage.off("pageerror", reportPageError)
    overlayPage.off("console", reportConsoleError)
    await app!.evaluate(({ BrowserWindow }, id) => BrowserWindow.fromId(id)?.destroy(), overlayWindowId)
  }

  const blank = await invoke<{ id: string }>(CANVAS_API.create, { requestId: "image-fixture" })
  const another = await invoke<CanvasAvailabilityStatus>(CANVAS_API.attach, { ...attaching, sessionId: blank.id })
  assert.equal(another.status, "ready")
  assert.equal((await state()).revision, 0)
  const reopened = await invoke<CanvasAvailabilityStatus>(CANVAS_API.attach, { ...attaching, sessionId: drawing.id })
  assert.equal(reopened.status, "ready")
  assert.ok((await waitForRevision(1)).nodes.some(node => node.type === "RECTANGLE"))
  await invoke(CANVAS_API.history, { sessionId: drawing.id, attachmentId: reopened.attachmentId,
    action: "undo", commandId: "undo-manual-draw", baseRevision: 1 })
  assert.ok(!(await waitForRevision(2)).nodes.some(node => node.type === "RECTANGLE"))
  console.log("PASS grouped manual drawing, native view stability, switch, reopen and undo")

  const editable = await invoke<{ attachmentId: string }>(CANVAS_API.attach, { ...attaching, sessionId: blank.id })
  const imageLease = { sessionId: blank.id, attachmentId: editable.attachmentId }
  await invoke(CANVAS_API.setViewport, { ...imageLease, bounds, viewportSeq: 1, visible: true })
  await sharp({ create: { width: 40, height: 20, channels: 4, background: "#dd2211" } }).png().toFile(picture)
  await app!.evaluate(({ dialog }, file) => {
    dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [file] })
  }, picture)
  const picked = await invoke<CanvasImagePickerResult>(CANVAS_API.pickImageAssets, { ...imageLease, intent: "insert" })
  assert.ok(picked.status === "ready" && picked.placement)
  const place = { ...imageLease, ...picked.placement, commandId: "picture", assetId: picked.assets[0].assetId }
  const placed = await invoke<CanvasBatchResult>(CANVAS_API.placeImage, place)
  assert.equal(placed.status, "committed")
  assert.deepEqual(await invoke(CANVAS_API.placeImage, place), placed)
  assert.equal((await waitForRevision(1)).nodes.find((node) => node.name === "picture.png")?.imageFillIndex, 0)
  await sharp({ create: { width: 25, height: 30, channels: 4, background: "#22dd11" } }).png().toFile(picture)
  const replacement = await invoke<CanvasImagePickerResult>(CANVAS_API.pickImageAssets, { ...imageLease, intent: "replace" })
  assert.ok(replacement.status === "ready" && replacement.placement)
  const replaced = await invoke<CanvasBatchResult>(CANVAS_API.placeImage,
    { ...imageLease, ...replacement.placement, commandId: "replace", assetId: replacement.assets[0].assetId })
  assert.equal(replaced.status, "committed")
  const layer = (await waitForRevision(2)).nodes.find((node) => node.name === "picture.png")
  assert.equal(layer?.width, 40)
  assert.equal(layer?.height, 20)
  await invoke(CANVAS_API.history, { ...imageLease, action: "undo", commandId: "undo-image", baseRevision: 2 })
  assert.equal((await waitForRevision(3)).nodes.find((node) => node.name === "picture.png")?.imageFillIndex, 0)
  assert.ok(layer)
  const beginGradient = await app!.evaluate(async (_electron, [pageId, nodeId]) => {
    const { host } = globalThis.canvasFixture
    await host.command({ type: "set_target", pageId, selectedNodeIds: [nodeId] })
    return host.webContents!.executeJavaScript(`(() => {
      const panel = [...document.querySelectorAll(".paint-editor")].find(el => el.querySelector("legend")?.textContent === "填充");
      if (!panel) return false;
      [...panel.querySelectorAll("button")].find(button => button.textContent === "添加绘制")?.click();
      return true;
    })()`)
  }, [(await state()).pageId, layer.id] as const)
  assert.equal(beginGradient, true)
  assert.equal((await waitForRevision(4)).nodes.find(node => node.id === layer.id)?.imageFillIndex, 0)
  const chooseGradient = await layerTree(`(() => {
    const panel = [...document.querySelectorAll(".paint-editor")].find(el => el.querySelector("legend")?.textContent === "填充");
    const type = [...panel.querySelectorAll("select")].find(select =>
      [...select.options].some(option => option.value === "GRADIENT_LINEAR"));
    if (!type) return false;
    type.value = "GRADIENT_LINEAR";
    type.dispatchEvent(new Event("change", { bubbles: true }));
    return true;
  })()`)
  assert.equal(chooseGradient, true)
  const afterGradient = await waitForRevision(5)
  assert.equal(afterGradient.nodes.find(node => node.id === layer.id)?.imageFillIndex, 0)
  const gradientJson = await app!.evaluate(() => globalThis.canvasFixture.host.command({ type: "export_scene_json" }))
  assert.ok("json" in gradientJson && gradientJson.json.includes('"type":"GRADIENT_LINEAR"'))
  const selectPage = await app!.evaluate((_electron, pageId) =>
    globalThis.canvasFixture.host.command({ type: "set_target", pageId, selectedNodeIds: [] }), afterGradient.pageId)
  assert.ok("selection" in selectPage && selectPage.selection?.length === 0)
  const pageGradient = await layerTree(`(() => {
    const panel = [...document.querySelectorAll(".paint-editor")].find(el => el.querySelector("legend")?.textContent === "页面背景");
    const type = panel && [...panel.querySelectorAll("select")].find(select =>
      [...select.options].some(option => option.value === "GRADIENT_LINEAR"));
    if (!type) return false;
    type.value = "GRADIENT_LINEAR";
    type.dispatchEvent(new Event("change", { bubbles: true }));
    return true;
  })()`)
  assert.equal(pageGradient, true)
  await waitForRevision(6)
  const pageGradientSnapshot = await app!.evaluate(() => globalThis.canvasFixture.host.command({ type: "export_scene_json" }))
  assert.ok("json" in pageGradientSnapshot && pageGradientSnapshot.json.includes("page-gradient-rect"))
  // Place the image and its page gradient anchor between the two canvas samples.
  await app!.evaluate(
    (_electron, viewport) => globalThis.canvasFixture.host.command({ type: "set_viewport", viewport }),
    { x: 220 - layer.x, y: 160 - layer.y, zoom: 1 }
  )
  await waitRuler("codex-light")
  const lightGradient = [await captureCanvasPixel("left"), await captureCanvasPixel()]
  assert.notDeepEqual(lightGradient[0], lightGradient[1])
  assert.deepEqual(await invoke(CANVAS_API.setTheme, {
    ...imageLease, sequence: 1, theme: themeFor("codex-dark")
  }), { applied: true })
  await waitTheme("codex-dark")
  await waitRuler("codex-dark")
  assert.deepEqual([await captureCanvasPixel("left"), await captureCanvasPixel()], lightGradient)
  const addFontText = (family: string, baseRevision: number): Promise<CanvasBatchResult> => app!.evaluate(
    (_electron, [request, operations]) => {
      const { controller, window } = globalThis.canvasFixture
      return controller.applyBatch(window, request, operations)
    },
    [imageLease, {
      protocol: DESIGN_CANVAS_PROTOCOL,
      commandId: "font-" + baseRevision,
      baseRevision,
      operations: [{
        type: "create_text",
        parentId: afterGradient.pageId,
        properties: { fontFamily: family, text: "测试 Font", name: family }
      }]
    }] satisfies [CanvasAttachment, CanvasBatchRequest]
  )
  const fontNotice = (): Promise<unknown> => layerTree('document.querySelector(".editor-font-notice")?.textContent ?? ""')
  async function waitForFontNotice(family: string): Promise<string> {
    for (let i = 0; i < 200; i++) {
      const value = await fontNotice()
      if (typeof value === "string" && value.includes(family)) return value
      await new Promise((resolve) => setTimeout(resolve, 50))
    }
    throw new Error("Missing toolbar font notice for " + family)
  }
  assert.equal((await addFontText("PingFang SC", 6)).status, "committed")
  await waitForRevision(7)
  assert.equal((await addFontText("Fixture Missing Brand A", 7)).status, "committed")
  await waitForRevision(8)
  assert.doesNotMatch(await waitForFontNotice("Fixture Missing Brand A"), /PingFang/)
  await layerTree(`document.querySelector('.editor-font-notice button[aria-label="关闭字体提示"]').click()`)
  assert.equal(await fontNotice(), "")
  await app!.evaluate(() => globalThis.canvasFixture.host.command({
    type: "ack_edit", revision: 8, canUndo: true, canRedo: false, message: "Fixture save error"
  }))
  assert.equal(await layerTree('document.querySelector(".editor-message")?.textContent'), "Fixture save error")
  assert.equal(await fontNotice(), "")
  await invoke(CANVAS_API.history, { ...imageLease, action: "undo", commandId: "undo-font", baseRevision: 8 })
  await waitForRevision(9)
  await invoke(CANVAS_API.history, { ...imageLease, action: "redo", commandId: "redo-font", baseRevision: 9 })
  await waitForRevision(10)
  assert.equal((await addFontText("Fixture Missing Brand B", 10)).status, "committed")
  await waitForRevision(11)
  assert.doesNotMatch(await waitForFontNotice("Fixture Missing Brand B"), /Brand A|PingFang/)
  console.log("Electron canvas theme, editing, overlay recovery, image replacement, restart, .fig import, gradients and font notices passed")

} finally {
  try {
    await app?.close()
  } finally {
    await Promise.all([
      rm(directory, { recursive: true, force: true }),
      bundleDirectory ? rm(bundleDirectory, { recursive: true, force: true }) : Promise.resolve()
    ])
  }
}
