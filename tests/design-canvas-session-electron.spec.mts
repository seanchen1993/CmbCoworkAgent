import assert from "node:assert/strict"
import { createRequire } from "node:module"
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"
import { build } from "esbuild"
import { _electron, type ElectronApplication, type Page } from "playwright"
import {
  CANVAS_API,
  DESIGN_CANVAS_PROTOCOL,
  type CanvasBatchRequest,
  type CanvasState
} from "../src/shared/design-canvas"
import type { DesignCanvasController } from "../src/main/ipc/design-canvas"
import type { DesignCanvasEditorHost } from "../src/main/services/design/canvas/editor-host"
import type { BrowserWindow } from "electron"

declare global {
  var canvasFixture: {
    host: DesignCanvasEditorHost
    window: BrowserWindow
    controller: DesignCanvasController
  }
  interface Window {
    canvasFixtureInvoke(channel: string, value: unknown): Promise<unknown>
  }
}

const require = createRequire(import.meta.url)
const directory = await mkdtemp(join(tmpdir(), "cmb-canvas-wave1-"))
const workspace = directory
const input = join(directory, "本地组件.fig")
const html = join(directory, "main.html")
const preload = join(directory, "preload.cjs")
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
  await writeFile(
    preload,
    `const { contextBridge, ipcRenderer } = require("electron");
    const allowed = new Set(${JSON.stringify(Object.values(CANVAS_API))});
    contextBridge.exposeInMainWorld("canvasFixtureInvoke", (channel, value) => {
      if (!allowed.has(channel)) throw new Error("Unexpected test IPC");
      return ipcRenderer.invoke(channel, value);
    });`
  )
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
      protocol.registerSchemesAsPrivileged([{ scheme:"design-canvas",
        privileges:{ standard:true,secure:true,supportFetchAPI:true,corsEnabled:true } }]);
      app.setPath("userData", ${JSON.stringify(join(directory, "profile"))});
      app.whenReady().then(async () => {
        const store = new DesignSessionStore(new NativeSqliteAdapter(new DatabaseSync(${JSON.stringify(join(directory, "canvas.sqlite"))})));
        const manager = new DesignRunManager(store, { execute: async () => {}, abort: () => {}, finalize: (x) => x, publish: () => {} });
        const documents = new CanvasDocumentService(store, manager);
        const host = new DesignCanvasEditorHost({
          resourcesDir: ${JSON.stringify(out)}, preloadPath: ${JSON.stringify(join(out, "preload/design-canvas.js"))}
        });
        const window = new BrowserWindow({ width:1100,height:730,show:false,webPreferences:{
          sandbox:true,preload:${JSON.stringify(preload)} } });
        dialog.showOpenDialog = async () => ({ canceled:false,filePaths:[${JSON.stringify(input)}] });
        const controller = registerDesignCanvasHandlers({ documents, host,
          decoderOptions: { resourcesDir:${JSON.stringify(out)},preloadPath:${JSON.stringify(join(out, "preload/design-canvas-import.js"))} },
          workspace: () => ${JSON.stringify(workspace)}, canOpen: (sender) => sender === window.webContents.id });
        globalThis.canvasFixture = { window, host, controller };
        await window.loadFile(${JSON.stringify(html)});
      }).catch((error) => { console.error(error); app.exit(1); });
    `
    }
  })
  async function boot(): Promise<void> {
    const env = { ...process.env }
    delete env.ELECTRON_RUN_AS_NODE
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
  const marker = "离线设计验证"
  await boot()
  const created = await invoke<{ id: string }>(CANVAS_API.create, {
    workspacePath: workspace,
    requestId: "fixture"
  })
  const attaching = { sessionId: created.id, bounds, viewportSeq: 0 }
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
  const initial = await state()
  const batch: CanvasBatchRequest = {
    protocol: DESIGN_CANVAS_PROTOCOL,
    commandId: "first-batch",
    baseRevision: initial.revision,
    operations: [
      {
        type: "create_frame",
        parentId: initial.pageId,
        binding: "frame",
        properties: { name: "可编辑画板", x: 60, y: 60, layoutMode: "VERTICAL" }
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
  assert.equal((await waitForRevision(1)).nodes.find((node) => node.text === marker)?.type, "TEXT")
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
  assert.equal((await waitForRevision(2)).nodes.find((node) => node.name === "可编辑画板")?.x, 83)
  await invoke(CANVAS_API.history, { ...lease, action: "undo", commandId: "undo", baseRevision: 2 })
  assert.equal((await waitForRevision(3)).nodes.find((node) => node.name === "可编辑画板")?.x, 60)
  await invoke(CANVAS_API.history, { ...lease, action: "redo", commandId: "redo", baseRevision: 3 })
  assert.equal((await waitForRevision(4)).nodes.find((node) => node.name === "可编辑画板")?.x, 83)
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
  const imported = await invoke<{ id: string; meta: { canvas: { source: string } } }>(
    CANVAS_API.commitImport,
    {
      jobId: staged.jobId,
      commandId: "import",
      selectedIds: [staged.pages[0].id]
    }
  )
  assert.equal(imported.meta.canvas.source, "fig")
  assert.deepEqual(
    await app!.evaluate(() => globalThis.canvasFixture.host.attemptedExternalUrls),
    []
  )
  await invoke(CANVAS_API.flush, lease)
  await invoke(CANVAS_API.detach, lease)
  await app!.close()
  app = undefined
  await boot()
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
  const importedView = await invoke<{ status: string }>(CANVAS_API.attach, {
    ...attaching,
    sessionId: imported.id
  })
  assert.equal(importedView.status, "ready", JSON.stringify(importedView))
  assert.ok((await state()).nodes.some((node) => node.text === marker))
  console.log("Wave 1 Electron canvas editing, visibility, restart and .fig import passed")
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
