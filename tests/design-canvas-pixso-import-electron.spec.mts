import assert from "node:assert/strict"
import { createRequire } from "node:module"
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"
import AdmZip from "adm-zip"
import { build } from "esbuild"
import { _electron, type ElectronApplication, type Page } from "playwright"
import type { BrowserWindow } from "electron"
import {
  CANVAS_API,
  DESIGN_CANVAS_PROTOCOL,
  type CanvasBatchRequest,
  type CanvasState,
  type CanvasAvailabilityStatus,
  type CanvasDomCommitResult
} from "../src/shared/design-canvas"
import type { CanvasPixsoImportStage } from "../src/shared/design-canvas-pixso-ipc"
import type { DesignSessionSnapshot } from "../src/shared/managed-design-session"
import type { DesignCanvasEditorHost } from "../src/main/services/design/canvas/editor-host"
import type { DesignCanvasController } from "../src/main/ipc/design-canvas"
import { pixsoFixture } from "./support/pixso-fixture"

declare global {
  var pixsoHarness: {
    window: BrowserWindow
    controller: DesignCanvasController
    host: DesignCanvasEditorHost
    select: (file: string) => void
  }
}

const require = createRequire(import.meta.url)
const workspace = await mkdtemp(join(tmpdir(), "canvas-pixso-electron-"))
const cache = resolve("node_modules/.cache")
await mkdir(cache, { recursive: true })
const bundle = await mkdtemp(join(cache, "canvas-pixso-electron-"))
const out = resolve("out")
const entry = join(bundle, "main.cjs")
const preload = join(workspace, "preload.cjs")
const html = join(workspace, "window.html")
const plain = join(workspace, "纯 JSON.json")
const zipPath = join(workspace, "Pixso 画板.zip")
let app: ElectronApplication | undefined
let page: Page

try {
  const json = JSON.stringify(pixsoFixture)
  await writeFile(plain, json)
  const archive = new AdmZip()
  archive.addFile("导出/design.json", Buffer.from(json))
  archive.addFile("导出/assets/ignored.svg", Buffer.from("<svg/>"))
  archive.writeZip(zipPath)
  await writeFile(html, "<!doctype html><title>Pixso canvas test</title>")
  await writeFile(preload, await readFile(join(out, "preload/index.js")))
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
      protocol.registerSchemesAsPrivileged([{scheme:"design-canvas", privileges:{standard:true,secure:true,supportFetchAPI:true,corsEnabled:true}}]);
      app.setPath("userData", ${JSON.stringify(join(workspace, "profile"))});
      app.whenReady().then(async () => {
        const store = new DesignSessionStore(new NativeSqliteAdapter(new DatabaseSync(${JSON.stringify(join(workspace, "design.sqlite"))})));
        const manager = new DesignRunManager(store, {execute:async()=>{},abort:()=>{},finalize:x=>x,publish:()=>{}});
        const documents = new CanvasDocumentService(store, manager);
        const host = new DesignCanvasEditorHost({resourcesDir:${JSON.stringify(out)},preloadPath:${JSON.stringify(join(out, "preload/design-canvas.js"))}});
        const window = new BrowserWindow({width:1100,height:730,show:false,webPreferences:{sandbox:true,preload:${JSON.stringify(preload)}}});
        let filePath;
        dialog.showOpenDialog = async (_window, options) => {
          if (options.filters[0].extensions.join(",") !== "zip,json") throw new Error("Unexpected Pixso picker filters");
          return filePath ? {canceled:false,filePaths:[filePath]} : {canceled:true,filePaths:[]};
        };
        const controller = registerDesignCanvasHandlers({documents,host,
          decoderOptions:{resourcesDir:${JSON.stringify(out)},preloadPath:${JSON.stringify(join(out, "preload/design-canvas-import.js"))}},
          workspace:() => ${JSON.stringify(workspace)},canOpen:(id)=>id === window.webContents.id});
        globalThis.pixsoHarness = {window,controller,host,select:file=>{filePath=file}};
        await window.loadFile(${JSON.stringify(html)});
      }).catch(error=>{console.error(error);app.exit(1)});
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
    page = await app.firstWindow()
    await page.waitForFunction(
      () => typeof window.api?.design.canvas.stagePixsoImport === "function"
    )
  }
  const invoke = <T,>(operation: keyof typeof CANVAS_API, input: unknown): Promise<T> =>
    page.evaluate(([name, value]) => Reflect.get(window.api.design.canvas, name)(value), [
      operation,
      input
    ] as const)
  const select = (file: string): Promise<void> =>
    app!.evaluate((_electron, input) => globalThis.pixsoHarness.select(input), file)
  async function attach(id: string): Promise<{ sessionId: string; attachmentId: string }> {
    const status = await invoke<CanvasAvailabilityStatus>("attach", {
      sessionId: id,
      bounds: { x: 0, y: 0, width: 1000, height: 640 },
      viewportSeq: 0
    })
    assert.equal(status.status, "ready", JSON.stringify(status))
    return { sessionId: id, attachmentId: status.attachmentId }
  }
  const revisionState = async (revision: number): Promise<CanvasState> => {
    for (let attempt = 0; attempt < 100; attempt++) {
      const state = (await app!.evaluate(() =>
        globalThis.pixsoHarness.host.command({ type: "get_state" })
      )) as CanvasState
      if (state?.revision === revision && !state.saving) return state
      await new Promise((resolve) => setTimeout(resolve, 50))
    }
    throw new Error("Pixso revision did not settle: " + revision)
  }

  await boot()
  await select(zipPath)
  const stage = await invoke<CanvasPixsoImportStage>("stagePixsoImport", {
    mode: "new",
    requestId: "pixso"
  })
  assert.equal(stage.rootCount, 2)
  assert.ok(stage.diagnostics.some((item) => item.code === "pixso-image-placeholder"))
  const command = { mode: "new", jobId: stage.jobId, commandId: "create" }
  const created = await invoke<CanvasDomCommitResult<DesignSessionSnapshot>>(
    "commitPixsoImport",
    command
  )
  assert.equal(created.status, "created")
  assert.deepEqual(await invoke("commitPixsoImport", command), created)
  const id = created.session.id
  assert.equal(created.session.state.canvas?.source, "pixso_zip")
  let lease = await attach(id)
  const initial = await revisionState(0)
  const layer = (name: string): CanvasState["nodes"][number] => {
    const node = initial.nodes.find((node) => node.name === name)
    assert.ok(node)
    return node
  }
  const batch: CanvasBatchRequest = {
    protocol: DESIGN_CANVAS_PROTOCOL,
    commandId: "pixso-edits",
    baseRevision: 0,
    operations: [
      { type: "update_node", nodeId: layer("文本").id, properties: { text: "已编辑的文本" } },
      {
        type: "update_node",
        nodeId: layer("编组 11").id,
        properties: { layoutMode: "VERTICAL", itemSpacing: 24 }
      },
      { type: "update_node", nodeId: layer("轮廓").id, properties: { name: "已编辑的矢量", x: 51 } }
    ]
  }
  assert.equal(
    await app!.evaluate(
      async (_electron, [target, edits]) => {
        const { controller, window } = globalThis.pixsoHarness
        return (await controller.applyBatch(window, target, edits)).status
      },
      [lease, batch] as const
    ),
    "committed"
  )
  await revisionState(1)
  await app!.evaluate(
    (_electron, vectorId) =>
      globalThis.pixsoHarness.host.webContents!.executeJavaScript(
        `(() => {
      const toolbar = document.querySelector("#app")._vnode.component.subTree.children[0];
      const editor = toolbar.props.adapter.editor;
      editor.enterNodeEditMode(${JSON.stringify(vectorId)});
      editor.nodeEditSetHandle(0, "tangentStart", { x: 8, y: -5 });
      editor.exitNodeEditMode(true);
    })()`
      ),
    layer("轮廓").id
  )
  await revisionState(2)
  await app!.close()
  await boot()
  lease = await attach(id)
  const reopened = await revisionState(2)
  assert.equal(reopened.nodes.find((node) => node.name === "文本")?.text, "已编辑的文本")
  assert.equal(reopened.nodes.find((node) => node.name === "编组 11")?.layoutMode, "VERTICAL")
  assert.equal(reopened.nodes.find((node) => node.name === "已编辑的矢量")?.type, "VECTOR")

  const savedHandle = await app!.evaluate(async (_electron, vectorId) => {
    const exported = await globalThis.pixsoHarness.host.command({ type: "export_scene_json" })
    if (!("json" in exported)) throw new Error("Missing reopened scene")
    return JSON.parse(exported.json).graph.nodes.entries.find(
      ([id]: [string]) => id === vectorId
    )[1].vectorNetwork.segments[0].tangentStart
  }, layer("轮廓").id)
  assert.deepEqual(savedHandle, { x: 8, y: -5 })

  await select(plain)
  const insert = await invoke<CanvasPixsoImportStage>("stagePixsoImport", {
    ...lease,
    mode: "insert",
    requestId: "insert"
  })
  const args = { ...lease, mode: "insert", jobId: insert.jobId, commandId: "insert" }
  const rootCount = (state: CanvasState): number =>
    state.nodes.filter((node) => node.parentId === state.pageId).length
  assert.deepEqual(await invoke("commitPixsoImport", { ...args, baseRevision: 0 }), {
    status: "conflict",
    revision: 2
  })
  assert.deepEqual(await invoke("commitPixsoImport", { ...args, baseRevision: 2 }), {
    status: "inserted",
    revision: 3
  })
  assert.equal(rootCount(await revisionState(3)), rootCount(initial) * 2)
  await invoke("history", { ...lease, action: "undo", commandId: "undo", baseRevision: 3 })
  assert.equal(rootCount(await revisionState(4)), rootCount(initial))
  await invoke("history", { ...lease, action: "redo", commandId: "redo", baseRevision: 4 })
  assert.equal(rootCount(await revisionState(5)), rootCount(initial) * 2)
  const fromJson = await invoke<CanvasPixsoImportStage>("stagePixsoImport", {
    mode: "new",
    requestId: "from-json"
  })
  const jsonCanvas = await invoke<CanvasDomCommitResult<DesignSessionSnapshot>>(
    "commitPixsoImport",
    {
      mode: "new",
      jobId: fromJson.jobId,
      commandId: "from-json"
    }
  )
  assert.equal(jsonCanvas.status, "created")
  assert.equal(jsonCanvas.session.state.canvas?.source, "pixso_zip")
  await attach(jsonCanvas.session.id)
  assert.equal(rootCount(await revisionState(0)), rootCount(initial))
  console.log(
    "Electron Pixso ZIP, standalone JSON, editing, restart, revision conflict and undo/redo passed"
  )
} finally {
  await app?.close().catch(() => undefined)
  await rm(workspace, { recursive: true, force: true })
  await rm(bundle, { recursive: true, force: true })
}
