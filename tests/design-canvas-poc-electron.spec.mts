/** Real Electron 39 verification: npx tsx tests/design-canvas-poc-electron.spec.mts */
import assert from "node:assert/strict"
import { mkdtemp, rm, writeFile } from "node:fs/promises"
import { createRequire } from "node:module"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"
import { build } from "esbuild"
import { _electron, type ElectronApplication } from "playwright"
import {
  DESIGN_CANVAS_PROTOCOL,
  type CanvasBatchResult,
  type CanvasCommand,
  type CanvasCommandValue,
  type CanvasEditorReadyPayload,
  type CanvasState
} from "../src/shared/design-canvas-poc"
import type { BrowserWindow, NativeImage } from "electron"
import type { DesignCanvasEditorHost } from "../src/main/services/design/canvas/editor-host"

declare global {
  var designCanvasPoc: {
    host: DesignCanvasEditorHost
    window: BrowserWindow
    version: string
    makeImage: (bytes: Uint8Array) => NativeImage
  }
}

const root = process.cwd()
const temp = await mkdtemp(join(tmpdir(), "design-canvas-electron-"))
const require = createRequire(import.meta.url)
const preload = resolve(root, "out/preload/design-canvas.js")
const marker = "设计画布离线测试"
let electron: ElectronApplication | undefined

async function eventually<T>(get: () => Promise<T>, matches: (value: T) => boolean): Promise<T> {
  for (let i = 0; i < 100; i++) {
    const value = await get()
    if (matches(value)) return value
    await new Promise((done) => setTimeout(done, 50))
  }
  throw new Error("Canvas lifecycle did not settle")
}

const command = (input: CanvasCommand): Promise<CanvasCommandValue> =>
  electron!.evaluate(
    (_electron, request) => globalThis.designCanvasPoc.host.command(request),
    input
  )

const getState = async (): Promise<CanvasState> =>
  (await command({ type: "get_state" })) as CanvasState

const attach = (): Promise<CanvasEditorReadyPayload> =>
  electron!.evaluate(() => {
    const { host, window } = globalThis.designCanvasPoc
    return host.attach(window)
  })

const detach = (): Promise<void> =>
  electron!.evaluate(() => globalThis.designCanvasPoc.host.detach())
const liveCount = (): Promise<number> =>
  electron!.evaluate(
    ({ webContents }) =>
      webContents.getAllWebContents().filter((contents) => !contents.isDestroyed()).length
  )

try {
  const entry = join(temp, "main.cjs")
  await writeFile(
    join(temp, "main.html"),
    `<!doctype html><meta http-equiv="Content-Security-Policy" content="default-src 'none'; script-src 'self'"><p>Host fixture</p>`
  )
  await build({
    platform: "node",
    bundle: true,
    format: "cjs",
    external: ["electron"],
    outfile: entry,
    stdin: {
      resolveDir: root,
      contents: `
        const { app, BrowserWindow, protocol, nativeImage } = require("electron");
        const { DesignCanvasEditorHost } = require("./src/main/services/design/canvas/editor-host");
        const { DESIGN_CANVAS_SCHEME } = require("./src/shared/design-canvas-poc");
        protocol.registerSchemesAsPrivileged([{
          scheme: DESIGN_CANVAS_SCHEME,
          privileges: { standard: true, secure: true, supportFetchAPI: true, corsEnabled: true }
        }]);
        app.setPath("userData", ${JSON.stringify(join(temp, "profile"))});
        app.whenReady().then(async () => {
          const window = new BrowserWindow({ show: false, width: 900, height: 640, webPreferences: { sandbox: true } });
          await window.loadFile(${JSON.stringify(join(temp, "main.html"))});
          const host = new DesignCanvasEditorHost({
            resourcesDir: ${JSON.stringify(join(root, "out"))},
            preloadPath: ${JSON.stringify(preload)}
          });
          globalThis.designCanvasPoc = { host, window, version: process.versions.electron, makeImage: bytes => nativeImage.createFromBuffer(Buffer.from(bytes)) };
        }).catch((error) => { console.error(error); app.exit(1); });
      `
    }
  })

  const env = { ...process.env }
  delete env.ELECTRON_RUN_AS_NODE
  const noSandbox = env.CMB_DESIGN_CANVAS_TEST_NO_SANDBOX === "1"
  electron = await _electron.launch({
    executablePath: require("electron") as string,
    args: noSandbox ? ["--no-sandbox", entry] : [entry],
    env,
    chromiumSandbox: true,
    timeout: 25_000
  })
  assert.equal(await electron.evaluate(({ app }) => app.commandLine.hasSwitch("no-sandbox")), noSandbox)
  await eventually(() => electron!.evaluate(() => !!globalThis.designCanvasPoc), Boolean)
  assert.match(await electron.evaluate(() => globalThis.designCanvasPoc.version), /^39\./)
  const baseline = await liveCount()
  const hostCsp = (await electron.evaluate(() =>
    globalThis.designCanvasPoc.window.webContents.executeJavaScript(
      'document.querySelector("meta[http-equiv]")?.content'
    )
  )) as string

  const ready = await attach()
  assert.equal(ready.engineVersion, "0.17.0")
  assert.equal(ready.canvasKitLoaded, true)
  assert.deepEqual(ready.loadedFonts, ["Inter", "Noto Sans SC"])
  const security = await electron.evaluate(async () => {
    const { host, window } = globalThis.designCanvasPoc
    const child = await host.webContents!.executeJavaScript(`(async () => ({
      mainApi: typeof window.api,
      require: typeof window.require,
      process: typeof window.process,
      bridge: Object.keys(window.designCanvasBridge).sort(),
      surface: document.querySelector('canvas')?.dataset.ready,
      csp: (await fetch('./index.html')).headers.get('content-security-policy'),
      traversal: (await fetch('./assets/%2e%2e%2findex.html')).status
    }))()`)
    const csp = await window.webContents.executeJavaScript(
      'document.querySelector("meta[http-equiv]")?.content'
    )
    return { child, csp, attempted: [...host.attemptedExternalUrls] }
  })
  assert.equal(security.csp, hostCsp)
  assert.doesNotMatch(hostCsp, /wasm-unsafe-eval/)
  assert.match(security.child.csp, /script-src 'self' 'wasm-unsafe-eval'/)
  assert.equal(security.child.traversal, 403)
  assert.equal(security.child.mainApi, "undefined")
  assert.equal(security.child.require, "undefined")
  assert.equal(security.child.process, "undefined")
  assert.equal(security.child.surface, "1")
  assert.deepEqual(security.child.bridge, ["cancel", "onCommand", "ready", "sendResult"])
  assert.deepEqual(security.attempted, [])
  console.log("PASS offline CanvasKit startup, local fonts, protocol CSP and isolated preload")

  const empty = await getState()
  const invalid = (await command({
    type: "batch_edit",
    batch: {
      protocol: DESIGN_CANVAS_PROTOCOL,
      commandId: "failed",
      baseRevision: empty.revision,
      operations: [
        { type: "create_frame", parentId: empty.pageId },
        { type: "create_text", parentId: "missing", properties: { text: marker } }
      ]
    }
  })) as CanvasBatchResult
  assert.equal(invalid.status, "rejected")
  const invalidProperty = (await command({
    type: "batch_edit",
    batch: {
      protocol: DESIGN_CANVAS_PROTOCOL,
      commandId: "invalid-property",
      baseRevision: empty.revision,
      operations: [
        { type: "create_frame", parentId: empty.pageId, binding: "frame" },
        { type: "update_node", nodeId: "$frame", properties: { width: -1 } }
      ]
    }
  })) as CanvasBatchResult
  assert.equal(invalidProperty.status, "rejected")
  assert.deepEqual(await getState(), empty)
  console.log("PASS failing second operation rolls back layers, revision and undo history")

  const sample = {
    type: "batch_edit",
    batch: {
      protocol: DESIGN_CANVAS_PROTOCOL,
      commandId: "sample",
      baseRevision: empty.revision,
      operations: [
        {
          type: "create_frame",
          parentId: empty.pageId,
          binding: "frame",
          properties: {
            name: "Offline PoC",
            x: 30,
            y: 30,
            width: 420,
            height: 180,
            layoutMode: "VERTICAL",
            itemSpacing: 14
          }
        },
        {
          type: "create_shape",
          parentId: "$frame",
          shape: "RECTANGLE",
          properties: { width: 50, height: 30 }
        },
        {
          type: "create_text",
          parentId: "$frame",
          properties: { text: marker, fontFamily: "Noto Sans SC" }
        }
      ]
    }
  } satisfies CanvasCommand
  const commit = (await command(sample)) as CanvasBatchResult
  assert.equal(commit.status, "committed")
  if (commit.status !== "committed") throw new Error(JSON.stringify(commit))
  assert.equal(commit.revision, empty.revision + 1)
  assert.deepEqual(await command(sample), commit)
  const drawn = await getState()
  assert.equal(drawn.nodes.length, empty.nodes.length + 3)
  assert.ok(drawn.canUndo)
  const frame = drawn.nodes.find((node) => node.id === commit.bindings.frame)!
  const text = drawn.nodes.find((node) => node.text === marker)!
  assert.equal(frame.layoutMode, "VERTICAL")
  assert.equal(text.parentId, frame.id)
  assert.equal(text.y, 44)
  const conflict = await command({ ...sample, batch: { ...sample.batch, commandId: "stale" } })
  assert.deepEqual(conflict, { status: "conflict", revision: drawn.revision })
  const incompatibleReplay = (await command({
    ...sample,
    batch: { ...sample.batch, operations: sample.batch.operations.slice(0, 1) }
  })) as CanvasBatchResult
  assert.equal(incompatibleReplay.status, "rejected")
  const undone = (await command({ type: "undo" })) as CanvasState
  assert.deepEqual(undone.nodes, empty.nodes)
  assert.equal(undone.revision, drawn.revision + 1)
  assert.equal(undone.canUndo, false)
  assert.equal(undone.canRedo, true)
  const redone = (await command({ type: "redo" })) as CanvasState
  assert.equal(redone.revision, undone.revision + 1)
  assert.deepEqual(redone.nodes, drawn.nodes)
  console.log("PASS atomic commit, auto layout, idempotency, CAS and one-step undo/redo")

  const { json } = (await command({ type: "export_scene_json" })) as { json: string }
  await detach()
  await eventually(liveCount, (count) => count === baseline)
  const fresh = await attach()
  assert.notEqual(fresh.editorEpoch, ready.editorEpoch)
  const reloaded = (await command({ type: "load_scene_json", json })) as CanvasState
  assert.deepEqual(reloaded.nodes, redone.nodes)
  assert.equal(reloaded.pageId, redone.pageId)
  assert.equal(reloaded.revision, redone.revision)
  assert.deepEqual(await command({ type: "export_scene_json" }), { json })
  const withVariables = JSON.parse(json)
  withVariables.graph.variableCollections.entries.push([
    "tokens",
    {
      id: "tokens",
      name: "Design tokens",
      modes: [{ modeId: "default", name: "Default" }],
      defaultModeId: "default",
      variableIds: ["spacing"]
    }
  ])
  withVariables.graph.variables.entries.push([
    "spacing",
    {
      id: "spacing",
      name: "Spacing",
      type: "FLOAT",
      collectionId: "tokens",
      valuesByMode: { default: 14 },
      description: "",
      hiddenFromPublishing: false
    }
  ])
  await command({ type: "load_scene_json", json: JSON.stringify(withVariables) })
  const exported = (await command({ type: "export_scene_json" })) as { json: string }
  assert.deepEqual(JSON.parse(exported.json).graph.variables, withVariables.graph.variables)
  assert.deepEqual(
    JSON.parse(exported.json).graph.variableCollections,
    withVariables.graph.variableCollections
  )
  console.log("PASS scene JSON and design variable round-trip through the editor")

  // The stale reply arrives while the legitimate asynchronous export is pending.
  await electron.evaluate(
    (_electron, oldEpoch) =>
      globalThis.designCanvasPoc.host.webContents!.executeJavaScript(`
    (() => {
      const stop = window.designCanvasBridge.onCommand(({ requestId }) => {
        window.designCanvasBridge.sendResult({ editorEpoch: ${JSON.stringify(oldEpoch)}, requestId, ok: false, error: "forged stale reply" });
        stop();
      });
    })()
  `),
    ready.editorEpoch
  )
  const fig = (await command({ type: "export_fig" })) as { bytes: Uint8Array }
  assert.equal(Buffer.from(fig.bytes).subarray(0, 2).toString(), "PK")
  const imported = (await command({ type: "import_fig", bytes: fig.bytes })) as {
    state: CanvasState
    diagnostics: string[]
  }
  const importedFrame = imported.state.nodes.find((node) => node.name === "Offline PoC")
  const importedText = imported.state.nodes.find((node) => node.text === marker)
  assert.equal(importedFrame?.type, "FRAME", JSON.stringify(imported))
  assert.equal(importedFrame?.layoutMode, "VERTICAL")
  assert.equal(importedText?.parentId, importedFrame?.id)
  assert.deepEqual(imported.diagnostics, [])
  const { bytes } = (await command({ type: "capture_png" })) as { bytes: Uint8Array }
  assert.equal(Buffer.from(bytes).subarray(1, 4).toString(), "PNG")
  const raster = await electron.evaluate((_electron, png) => {
    const image = globalThis.designCanvasPoc.makeImage(png)
    const bitmap = image.toBitmap()
    const colors = new Set<number>()
    for (let index = 0; index < bitmap.length; index += 4) colors.add(bitmap.readUInt32LE(index))
    return { ...image.getSize(), colors: colors.size }
  }, bytes)
  assert.ok(raster.width >= 400 && raster.height >= 150)
  assert.ok(raster.colors > 10, JSON.stringify(raster))
  assert.deepEqual(
    await electron.evaluate(() => [...globalThis.designCanvasPoc.host.attemptedExternalUrls]),
    []
  )
  console.log("PASS stale epoch rejected, .fig round-trip and nonblank Chinese CanvasKit PNG")

  const networkGuard = await electron.evaluate(async () => {
    const { host } = globalThis.designCanvasPoc
    const url = "http://127.0.0.1:1/canvas-network-probe"
    try {
      await host.webContents!.session.fetch(url)
      return false
    } catch {
      return host.attemptedExternalUrls.includes(url)
    }
  })
  assert.equal(networkGuard, true)
  console.log("PASS canvas session cancels and records external HTTP requests")

  await detach()
  for (let i = 0; i < 5; i++) {
    await eventually(liveCount, (count) => count === baseline)
    assert.equal((await attach()).canvasKitLoaded, true)
    await detach()
    await assert.rejects(command({ type: "get_state" }), /unavailable/)
  }
  await eventually(liveCount, (count) => count === baseline)
  console.log("PASS five attach/dispose cycles without leaked WebContents")
} finally {
  await electron?.evaluate(() => globalThis.designCanvasPoc?.host.dispose()).catch(() => undefined)
  await electron?.close()
  await rm(temp, { recursive: true, force: true })
}
