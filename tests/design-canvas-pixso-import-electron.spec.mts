import { buildDesignPreload, designElectronEnv } from "./support/design-electron"
import assert from "node:assert/strict"
import { createHash, randomBytes } from "node:crypto"
import { createRequire } from "node:module"
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"
import AdmZip from "adm-zip"
import { build } from "esbuild"
import { _electron, type ElectronApplication, type Page } from "playwright"
import sharp from "sharp"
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

interface PixsoDecodeReport {
  csp?: string | null
  elapsedMs: number
  pages: number
  roots: number
  sceneBytes: number
  diagnostics: number
  previewFailed: boolean
  previewBytes: number
  previewFormat?: string
  preview?: number[]
}

declare global {
  var pixsoHarness: {
    groupId: string
    window: BrowserWindow
    controller: DesignCanvasController
    host: DesignCanvasEditorHost
    select: (file: string) => void
    decode: (file: string, includePreview: boolean) => Promise<PixsoDecodeReport>
    readRevision: (id: string, revision: number) => Promise<string>
  }
}

function findCanvasToolbarVNode(value: unknown, seen = new Set<object>()): { props?: { adapter?: { editor?: unknown } } } | undefined {
  if (!value || typeof value !== "object" || seen.has(value)) return undefined
  seen.add(value)
  const candidate = value as { props?: { adapter?: { editor?: unknown } }; children?: unknown; component?: unknown; subTree?: unknown }
  if (candidate.props?.adapter?.editor) return candidate
  for (const child of [candidate.children, candidate.component, candidate.subTree]) {
    if (Array.isArray(child)) {
      for (const nested of child) {
        const found = findCanvasToolbarVNode(nested, seen)
        if (found) return found
      }
    } else {
      const found = findCanvasToolbarVNode(child, seen)
      if (found) return found
    }
  }
  return undefined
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
const strokedText = join(workspace, "描边文字.json")
const zipPath = join(workspace, "Pixso 画板.zip")
const imageZipPath = join(workspace, "Pixso 含图画板.zip")
const largeImageZipPath = join(workspace, "Pixso 大画板含图.zip")
const embeddedHash = "69b5845008d42c4e738bf8c86a42567401c2c8ae"
const embeddedPng = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGNg+M8AAAICAQB7CYF4AAAAAElFTkSuQmCC",
  "base64"
)
let app: ElectronApplication | undefined
let page: Page

try {
  const json = JSON.stringify(pixsoFixture)
  await writeFile(plain, json)
  await writeFile(
    strokedText,
    JSON.stringify([
      {
        id: "glyph-frame",
        type: "FRAME",
        width: 96,
        height: 64,
        fills: [{ type: "SOLID", color: { r: 1, g: 1, b: 1 } }],
        children: [
          {
            id: "glyph",
            type: "TEXT",
            x: 0,
            y: 0,
            width: 96,
            height: 64,
            characters: "中",
            fontName: { family: "Noto Sans SC", style: "Regular" },
            fontSize: 36,
            textAlignHorizontal: "CENTER",
            textAlignVertical: "CENTER",
            textAutoResize: "NONE",
            fills: [{ type: "SOLID", color: { r: 1, g: 1, b: 1 } }],
            strokes: [{ type: "SOLID", color: { r: 0, g: 0, b: 1 } }],
            strokeWeight: 1.5,
            strokeAlign: "CENTER"
          }
        ]
      }
    ])
  )
  const archive = new AdmZip()
  archive.addFile("导出/design.json", Buffer.from(json))
  archive.addFile("导出/assets/ignored.svg", Buffer.from("<svg/>"))
  archive.writeZip(zipPath)
  const imageArchive = new AdmZip()
  imageArchive.addFile(
    "导出/design.json",
    Buffer.from(
      JSON.stringify([
        {
          id: "30:5013",
          type: "RECTANGLE",
          name: "如何科学规划养老 1",
          width: 240,
          height: 120,
          fills: [
            {
              type: "IMAGE",
              scaleMode: "FILL",
              imageHash: embeddedHash
            }
          ]
        }
      ])
    )
  )
  imageArchive.addFile(`导出/images/${embeddedHash}.png`, embeddedPng)
  imageArchive.writeZip(imageZipPath)
  // Keep this fixture above the old decimal-array failure point while staying
  // within the per-image and total Pixso image budgets.
  const largeImages = await Promise.all(
    [0, 1, 2].map(async () => {
      const raw = randomBytes(1152 * 1024 * 3)
      const data = await sharp(raw, { raw: { width: 1152, height: 1024, channels: 3 } })
        .png({ compressionLevel: 0 })
        .toBuffer()
      return {
        hash: createHash("sha1").update(data).digest("hex"),
        data
      }
    })
  )
  const largeChildren = Array.from({ length: 10_000 }, (_, index) => ({
    id: `large-node-${index}`,
    type: "RECTANGLE",
    name: `Large node ${index} ${"x".repeat(480)}`,
    x: (index % 100) * 20,
    y: Math.floor(index / 100) * 20,
    width: 16,
    height: 16,
    fills: index < largeImages.length
      ? [{ type: "IMAGE", scaleMode: "FILL", imageHash: largeImages[index].hash }]
      : [{ type: "SOLID", color: { r: 0.2, g: 0.4, b: 0.8 } }]
  }))
  const largeJson = JSON.stringify([
    {
      id: "large-artboard",
      type: "FRAME",
      name: "Large Pixso artboard",
      width: 2_000,
      height: 5_000,
      children: largeChildren
    }
  ])
  const largeArchive = new AdmZip()
  largeArchive.addFile("导出/design.json", Buffer.from(largeJson))
  for (const image of largeImages)
    largeArchive.addFile(`导出/images/${image.hash}.png`, image.data)
  largeArchive.writeZip(largeImageZipPath)
  await writeFile(html, "<!doctype html><title>Pixso canvas test</title>")
  await buildDesignPreload(preload)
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
      const { readFile } = require("node:fs/promises");
      const { join: pathJoin } = require("node:path");
      const sharp = require("sharp");
      const { NativeSqliteAdapter } = require("./src/main/db/native-sqlite-adapter");
      const { DesignSessionStore } = require("./src/main/services/design/session-store");
      const { DesignRunManager } = require("./src/main/services/design/run-manager");
      const { CanvasDocumentService } = require("./src/main/services/design/canvas/document-service");
      const { registerDesignCanvasHandlers } = require("./src/main/ipc/design-canvas");
      const { DesignCanvasEditorHost } = require("./src/main/services/design/canvas/editor-host");
      const { decodeCanvasInView } = require("./src/main/services/design/canvas/decoder-host");
      const { readPixsoBundle } = require("./src/main/services/design/canvas/pixso-import");
      const { PIXSO_LIMITS } = require("./src/shared/design-canvas-pixso-ipc");
      protocol.registerSchemesAsPrivileged([{scheme:"design-canvas", privileges:{standard:true,secure:true,supportFetchAPI:true,corsEnabled:true}}]);
      app.setPath("userData", ${JSON.stringify(join(workspace, "profile"))});
      app.whenReady().then(async () => {
        const store = new DesignSessionStore(new NativeSqliteAdapter(new DatabaseSync(${JSON.stringify(join(workspace, "design.sqlite"))})));
        const manager = new DesignRunManager(store, {execute:async()=>{},abort:()=>{},finalize:x=>x,publish:()=>{}});
        const documents = new CanvasDocumentService(store, manager);
        const groupId = (store.listGroups()[0] ?? manager.createGroup({ title: "导入工作台" })).id;
        const host = new DesignCanvasEditorHost({resourcesDir:${JSON.stringify(out)},preloadPath:${JSON.stringify(join(out, "preload/design-canvas.js"))}});
        const window = new BrowserWindow({width:1100,height:730,show:false,webPreferences:{sandbox:true,preload:${JSON.stringify(preload)}}});
        let filePath;
        dialog.showOpenDialog = async (_window, options) => {
          if (options.filters[0].extensions.join(",") !== "zip,json") throw new Error("Unexpected Pixso picker filters");
          return filePath ? {canceled:false,filePaths:[filePath]} : {canceled:true,filePaths:[]};
        };
        const decoderOptions = {resourcesDir:${JSON.stringify(out)},preloadPath:${JSON.stringify(join(out, "preload/design-canvas-import.js"))}};
        const controller = registerDesignCanvasHandlers({
          withGroupCreation: async (id, work) => {
            if (id != null && !store.getGroup(id)) throw new Error("分组不存在");
            return work();
          },
          readSessionGroup: id => manager.get(id).meta.groupId ?? null,
          documents,host,decoderOptions,
          workspace:() => ${JSON.stringify(workspace)},canOpen:(id)=>id === window.webContents.id});
        async function decode(file, includePreview) {
          const start = performance.now();
          const signal = AbortSignal.timeout(PIXSO_LIMITS.timeout);
          const input = await readPixsoBundle(file, signal);
          let decoderPolicy;
          const observeDecoder = (_event, contents) => {
            contents.on("did-start-navigation", ({isMainFrame, url}) => {
              if (!isMainFrame || !url.startsWith("design-canvas://editor/decoder.html?")) return;
              // Read the production decoder response from the session serving this navigation.
              decoderPolicy = contents.session.fetch(url, {signal}).then(
                (response) => response.ok ? response.headers.get("content-security-policy") : undefined,
                () => undefined
              );
            });
          };
          app.on("web-contents-created", observeDecoder);
          try {
            const decoded = await decodeCanvasInView(input, signal, decoderOptions);
            const csp = await decoderPolicy;
            signal.throwIfAborted();
            const elapsedMs = Math.round(performance.now() - start);
            let previewFormat;
            if (decoded.preview) {
              const image = sharp(Buffer.from(decoded.preview));
              previewFormat = (await image.metadata()).format;
              await image.stats();
            }
            return {
              csp,
              elapsedMs,
              pages: decoded.pages.length,
              roots: decoded.pages.reduce((count, page) => count + page.frames.length, 0),
              sceneBytes: Buffer.byteLength(decoded.scene),
              diagnostics: decoded.diagnostics.length,
              previewFailed: decoded.diagnostics.some(({code}) => code === "pixso-preview"),
              previewBytes: decoded.preview?.byteLength ?? 0,
              previewFormat,
              preview: includePreview && decoded.preview ? Array.from(decoded.preview) : undefined
            };
          } finally {
            app.off("web-contents-created", observeDecoder);
          }
        }
        const readRevision = async (id, revision) => readFile(
          pathJoin(${JSON.stringify(workspace)}, ".cmb-design", id, "revisions", revision + ".json"),
          "utf8"
        );
        globalThis.pixsoHarness = { groupId,window,controller,host,select:file=>{filePath=file},decode,readRevision};
        await window.loadFile(${JSON.stringify(html)});
      }).catch(error=>{console.error(error);app.exit(1)});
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
  const select = async (file: string): Promise<void> => {
    await app!.evaluate(async (_electron, input) => {
      await Promise.resolve(globalThis.pixsoHarness.select(input))
      return true
    }, file)
  }
  const decode = (file: string, includePreview = false): Promise<PixsoDecodeReport> =>
    app!.evaluate((_electron, [path, preview]) => globalThis.pixsoHarness.decode(path, preview), [
      file,
      includePreview
    ] as const)
  function assertDecode(report: PixsoDecodeReport): void {
    const scriptSrc = report.csp
      ?.split(";")
      .map((directive) => directive.trim())
      .find((directive) => directive.startsWith("script-src "))
    assert.deepEqual(scriptSrc?.split(/\s+/), ["script-src", "'self'", "'wasm-unsafe-eval'"])
    assert.ok(report.pages > 0 && report.roots > 0 && report.sceneBytes > 0)
    assert.equal(report.previewFailed, false, "font preparation and rendering completed")
    assert.equal(report.previewFormat, "png")
    assert.ok(report.previewBytes > 0)
  }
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
  async function assertImageDraws(nodeId: string): Promise<void> {
    const png = await app!.evaluate(async (_electron, id) => {
      const capture = await globalThis.pixsoHarness.host.command({
        type: "capture_target_png",
        nodeId: id
      })
      if (!("bytes" in capture)) throw new Error("Missing Pixso layer capture")
      return Array.from(capture.bytes)
    }, nodeId)
    const { data, info } = await sharp(Buffer.from(png))
      .ensureAlpha()
      .raw()
      .toBuffer({ resolveWithObject: true })
    const offset =
      (Math.floor(info.height / 2) * info.width + Math.floor(info.width / 2)) * info.channels
    assert.deepEqual([...data.subarray(offset, offset + 4)], [0, 255, 0, 255])
  }

  await boot()
  await select(zipPath)
  const stage = await invoke<CanvasPixsoImportStage>("stagePixsoImport", {
    mode: "new",
    requestId: "pixso"
  })
  assert.equal(stage.pages.length, 1)
  assert.deepEqual(Object.keys(stage).sort(), ["defaultTitle", "fileName", "jobId", "pages"])

  const outlined = await decode(strokedText, true)
  assertDecode(outlined)
  assert.ok(outlined.preview)
  const { data: glyph, info: glyphSize } = await sharp(Buffer.from(outlined.preview))
    .ensureAlpha()
    .raw()
    .toBuffer({ resolveWithObject: true })
  const strokePixels: Array<[number, number]> = []
  for (let y = 0; y < glyphSize.height; y++) {
    for (let x = 0; x < glyphSize.width; x++) {
      const offset = (y * glyphSize.width + x) * 4
      if (
        glyph[offset] < 80 &&
        glyph[offset + 1] < 80 &&
        glyph[offset + 2] > 200 &&
        glyph[offset + 3] > 150
      )
        strokePixels.push([x, y])
    }
  }
  const center = glyphSize.width / 2
  assert.ok(strokePixels.length > 30, "Noto Sans SC glyph has a visible blue outline")
  assert.ok(
    strokePixels.every(([x, y]) => Math.abs(x - center) < 24 && y > 2 && y < glyphSize.height - 3)
  )
  assert.ok(
    strokePixels.some(([x]) => Math.abs(x - center) < 3),
    "the central stroke of 中 is outlined"
  )

  const smokePath = process.env.CMB_PIXSO_SMOKE_JSON
  if (smokePath) {
    const report = await decode(resolve(smokePath))
    assertDecode(report)
    console.log(
      `Pixso JSON decoded in ${report.elapsedMs} ms with ${report.pages} pages, ${report.roots} roots, ` +
        `${report.diagnostics} diagnostics and a ${report.previewBytes}-byte PNG preview`
    )
  }

  const groupId = await app!.evaluate(() => globalThis.pixsoHarness.groupId)
  const command = {
    mode: "new",
    jobId: stage.jobId,
    commandId: "create",
    groupId,
    initialSettings: { memoryEnabled: true, outputStyle: "concise" }
  }
  const created = await invoke<CanvasDomCommitResult<DesignSessionSnapshot>>(
    "commitPixsoImport",
    command
  )
  assert.equal(created.status, "created")
  assert.deepEqual(await invoke("commitPixsoImport", command), created)
  assert.equal(created.session.meta.groupId, groupId)
  assert.equal(created.session.settings?.outputStyle, "concise")
  await assert.rejects(invoke("commitPixsoImport", { ...command, groupId: undefined }))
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
  const editVectorScript = `(() => {
    const findCanvasToolbarVNode = ${findCanvasToolbarVNode.toString()};
    const toolbar = findCanvasToolbarVNode(document.querySelector("#app")._vnode.component.subTree);
    if (!toolbar?.props?.adapter?.editor) throw new Error("Canvas toolbar VNode not found");
    const editor = toolbar.props.adapter.editor;
    editor.enterNodeEditMode(${JSON.stringify(layer("轮廓").id)});
    editor.nodeEditSetHandle(0, "tangentStart", { x: 8, y: -5 });
    editor.exitNodeEditMode(true);
  })()`
  await app!.evaluate(
    (_electron, script) => globalThis.pixsoHarness.host.webContents!.executeJavaScript(script),
    editVectorScript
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

  await select(imageZipPath)
  const imageStage = await invoke<CanvasPixsoImportStage>("stagePixsoImport", {
    mode: "new",
    requestId: "with-images"
  })
  assert.equal(imageStage.pages.length, 1)
  const imageCanvas = await invoke<CanvasDomCommitResult<DesignSessionSnapshot>>(
    "commitPixsoImport",
    {
      mode: "new",
      jobId: imageStage.jobId,
      commandId: "with-images"
    }
  )
  assert.equal(imageCanvas.status, "created")
  await attach(imageCanvas.session.id)
  const imageInitial = await revisionState(0)
  const restoredRect = imageInitial.nodes.find((node) => node.name === "如何科学规划养老 1")
  assert.ok(restoredRect)
  assert.equal(restoredRect.imageFillIndex, 0)
  await assertImageDraws(restoredRect.id)
  await app!.close()
  await boot()
  const imageLease = await attach(imageCanvas.session.id)
  await revisionState(0)
  const exportedImageScene = await app!.evaluate(async () => {
    const exported = await globalThis.pixsoHarness.host.command({ type: "export_scene_json" })
    if (!("json" in exported)) throw new Error("Missing reopened Pixso image scene")
    return JSON.parse(exported.json)
  })
  const reopenedRect = (
    exportedImageScene.graph.nodes.entries as Array<
      [string, { name?: string; fills?: Array<{ type?: string; imageHash?: string }> }]
    >
  ).find(([, node]) => node.name === "如何科学规划养老 1")?.[1]
  assert.equal(reopenedRect?.fills?.[0]?.type, "IMAGE")
  assert.equal(reopenedRect?.fills?.[0]?.imageHash, embeddedHash)
  const imageEntries = exportedImageScene.graph.images.entries as Array<unknown>
  assert.deepEqual(imageEntries, [])
  const persistedImageRevision = JSON.parse(
    await app!.evaluate((_electron, [sessionId, revision]) =>
      globalThis.pixsoHarness.readRevision(sessionId, revision),
      [imageCanvas.session.id, 0] as const
    )
  )
  assert.deepEqual(persistedImageRevision.scene.graph.images.entries, [])
  assert.equal(persistedImageRevision.assets[embeddedHash].bytes, embeddedPng.length)
  assert.equal(
    JSON.stringify(persistedImageRevision).includes('"$canvasType":"bytes"'),
    false
  )

  await select(imageZipPath)
  const insertImageStage = await invoke<CanvasPixsoImportStage>("stagePixsoImport", {
    ...imageLease,
    mode: "insert",
    requestId: "insert-with-images"
  })
  const insertedImageResult = await invoke<CanvasDomCommitResult<DesignSessionSnapshot>>(
    "commitPixsoImport",
    {
      ...imageLease,
      mode: "insert",
      jobId: insertImageStage.jobId,
      commandId: "insert-with-images",
      baseRevision: 0
    }
  )
  assert.equal(insertedImageResult.status, "inserted")
  const afterInsert = await revisionState(1)
  assert.equal(rootCount(afterInsert), 2)
  const insertedRect = afterInsert.nodes.find(
    (node) => node.parentId === afterInsert.pageId && node.id !== restoredRect.id
  )
  assert.ok(insertedRect)
  await assertImageDraws(insertedRect.id)

  await select(largeImageZipPath)
  const largeStage = await invoke<CanvasPixsoImportStage>("stagePixsoImport", {
    mode: "new",
    requestId: "large-bundle"
  })
  const largeCanvas = await invoke<CanvasDomCommitResult<DesignSessionSnapshot>>(
    "commitPixsoImport",
    { mode: "new", jobId: largeStage.jobId, commandId: "large-bundle" }
  )
  assert.equal(largeCanvas.status, "created")
  const largeLease = await attach(largeCanvas.session.id)
  const largeInitial = await revisionState(0)
  const largeExport = await app!.evaluate(async () => {
    const exported = await globalThis.pixsoHarness.host.command({ type: "export_scene_json" })
    if (!("json" in exported)) throw new Error("Missing large Pixso scene")
    return exported.json
  })
  assert.ok(Buffer.byteLength(largeExport) > 10 * 1024 * 1024)
  const largeNode = largeInitial.nodes.find((node) => node.name.startsWith("Large node 0"))
  assert.ok(largeNode)
  const largeBatch: CanvasBatchRequest = {
    protocol: DESIGN_CANVAS_PROTOCOL,
    commandId: "large-edit",
    baseRevision: 0,
    operations: [{ type: "update_node", nodeId: largeNode.id, properties: { name: "Large node edited" } }]
  }
  assert.equal(
    await app!.evaluate(
      async (_electron, [target, edits]) =>
        (await globalThis.pixsoHarness.controller.applyBatch(
          globalThis.pixsoHarness.window,
          target,
          edits
        )).status,
      [largeLease, largeBatch] as const
    ),
    "committed"
  )
  await revisionState(1)
  await invoke("history", { ...largeLease, action: "undo", commandId: "large-undo", baseRevision: 1 })
  await revisionState(2)
  await invoke("history", { ...largeLease, action: "redo", commandId: "large-redo", baseRevision: 2 })
  await revisionState(3)
  const assertLargeRevision = async (revision: number): Promise<void> => {
    const document = JSON.parse(
      await app!.evaluate((_electron, [sessionId, targetRevision]) =>
        globalThis.pixsoHarness.readRevision(sessionId, targetRevision),
        [largeCanvas.session.id, revision] as const
      )
    )
    assert.deepEqual(document.scene.graph.images.entries, [])
    assert.equal(Object.keys(document.assets).length, 3)
    assert.equal(JSON.stringify(document).includes('"$canvasType":"bytes"'), false)
  }
  await assertLargeRevision(0)
  await assertLargeRevision(1)
  await assertLargeRevision(2)
  await assertLargeRevision(3)

  const largeInsertTarget = await attach(imageCanvas.session.id)
  await select(largeImageZipPath)
  const largeInsertStage = await invoke<CanvasPixsoImportStage>("stagePixsoImport", {
    ...largeInsertTarget,
    mode: "insert",
    requestId: "large-insert"
  })
  const largeInsert = await invoke<CanvasDomCommitResult<DesignSessionSnapshot>>(
    "commitPixsoImport",
    {
      ...largeInsertTarget,
      mode: "insert",
      jobId: largeInsertStage.jobId,
      commandId: "large-insert",
      baseRevision: 1
    }
  )
  assert.equal(largeInsert.status, "inserted")
  const insertedLargeRevision = JSON.parse(
    await app!.evaluate((_electron, [sessionId, targetRevision]) =>
      globalThis.pixsoHarness.readRevision(sessionId, targetRevision),
      [imageCanvas.session.id, 2] as const
    )
  )
  assert.deepEqual(insertedLargeRevision.scene.graph.images.entries, [])
  assert.equal(Object.keys(insertedLargeRevision.assets).length, 4)
  assert.equal(JSON.stringify(insertedLargeRevision).includes('"$canvasType":"bytes"'), false)

  console.log(
    "Electron Pixso ZIP, binary images, large import, editing, restart, insert and undo/redo passed"
  )
} finally {
  await app?.close().catch(() => undefined)
  await rm(workspace, { recursive: true, force: true })
  await rm(bundle, { recursive: true, force: true })
}
