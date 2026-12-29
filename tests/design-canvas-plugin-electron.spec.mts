/** Real Electron 39 plugin-system verification. Run after `npm run build`. */
import assert from "node:assert/strict"
import { createRequire } from "node:module"
import { mkdtemp, rm, writeFile } from "node:fs/promises"
import { existsSync } from "node:fs"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"
import { build } from "esbuild"
import AdmZip from "adm-zip"
import { _electron, type ElectronApplication } from "playwright"
import { DESIGN_CANVAS_SCHEME } from "../src/shared/design-canvas"

const require = createRequire(import.meta.url)
const root = process.cwd()
const temp = await mkdtemp(join(tmpdir(), "cmb-canvas-plugin-electron-"))
const html = join(temp, "host.html")
const preload = join(temp, "fixture-preload.cjs")
const entry = join(temp, "main.cjs")
const profile = join(temp, "profile")
const out = resolve(root, "out")
let electron: ElectronApplication | undefined

type PluginMessage = { type?: string; count?: number; id?: string }
type SceneNode = { pluginData?: Array<{ pluginId?: string; key?: string; value?: string }> }
type SceneJson = { graph: { nodes: { entries: Array<[string, SceneNode]> } } }

function hasPluginData(node: SceneNode): boolean {
  return Boolean(node.pluginData?.some((item) => item.pluginId === "pixso-demo-1001" && item.key === "e2e"))
}

const pluginMain = `pixso.showUI(__html__)
pixso.ui.onmessage = (message) => {
  if (message?.type === "infinite") while (true) {}
  if (message?.type !== "create") return
  const rect = pixso.createRectangle()
  rect.x = 120
  rect.y = 64
  rect.resize(200, 100)
  rect.fills = [{ type: "SOLID", color: { r: 0.2, g: 0.4, b: 0.8 } }]
  rect.setPluginData("e2e", "created")
  rect.setPluginRelaunchData("open")
  pixso.currentPage.selection = [rect]
  pixso.ui.postMessage({ type: "created", count: pixso.currentPage.selection.length, id: rect.id })
}`
const pluginUi = `<!doctype html><meta charset="utf-8"><script>
  window.__messages = 0
  window.__pluginMessages = []
  window.addEventListener("message", (event) => { window.__messages++; if (event.data?.pluginMessage) window.__pluginMessages.push(event.data.pluginMessage) })
</script>`

function archive(id = "pixso-demo-1001", version?: string): Buffer {
  const zip = new AdmZip()
  zip.addFile("manifest.json", Buffer.from(JSON.stringify({
    id, name: "Canvas E2E", ...(version ? { version } : {}), api: "1.0.0", main: "main.js", ui: "ui.html", editorType: ["pixso"],
    permissions: ["currentpage"], networkAccess: { allowedDomains: ["example.com"] },
    relaunchButtons: { open: "打开示例" }
  })))
  zip.addFile("main.js", Buffer.from(pluginMain))
  zip.addFile("ui.html", Buffer.from(pluginUi))
  return zip.toBuffer()
}

await writeFile(html, "<!doctype html><meta charset='utf-8'><title>plugin fixture</title>")
await writeFile(preload, `const { contextBridge, ipcRenderer } = require("electron");
contextBridge.exposeInMainWorld("fixtureInvoke", (channel, value) => ipcRenderer.invoke(channel, value));
contextBridge.exposeInMainWorld("fixtureModal", (open) => ipcRenderer.send("canvas-plugin:modal-visibility", open));`)

try {
  await build({
    platform: "node", bundle: true, format: "cjs", external: ["electron", "sharp"], outfile: entry,
    stdin: {
      resolveDir: root,
      contents: `
        const { app, BrowserWindow, protocol } = require("electron");
        const { DesignCanvasEditorHost } = require("./src/main/services/design/canvas/editor-host");
        const { registerCanvasPluginHandlers } = require("./src/main/ipc/design-canvas-plugin");
        const fs = require("node:fs");
        protocol.registerSchemesAsPrivileged([
          { scheme: ${JSON.stringify(DESIGN_CANVAS_SCHEME)}, privileges: { standard: true, secure: true, supportFetchAPI: true, corsEnabled: true } },
          { scheme: "design-canvas-plugin", privileges: { standard: true, secure: true, supportFetchAPI: true, corsEnabled: true } }
        ]);
        app.setPath("userData", ${JSON.stringify(profile)});
        app.whenReady().then(async () => {
          const window = new BrowserWindow({ show: false, width: 1200, height: 760, webPreferences: { preload: ${JSON.stringify(preload)}, sandbox: true } });
          await window.loadFile(${JSON.stringify(html)});
          const host = new DesignCanvasEditorHost({ resourcesDir: ${JSON.stringify(out)}, preloadPath: ${JSON.stringify(join(out, "preload/design-canvas.js"))} });
          await host.attach(window, { bounds: { x: 0, y: 0, width: 1200, height: 760 }, onChange: () => {}, onClosed: () => {} });
          const handlers = registerCanvasPluginHandlers(undefined, { storageDir: ${JSON.stringify(join(temp, "registry"))}, canvasHost: host, workerEntry: ${JSON.stringify(join(out, "main/design-canvas-plugin-worker.js"))}, uiPreloadPath: ${JSON.stringify(join(out, "preload/design-canvas-plugin-ui.js"))} });
          const valid = Buffer.from(${JSON.stringify(Array.from(archive()))});
          const record = handlers.registry.installZip(valid, { grantedPermissions: ["document:read", "document:write", "selection:read", "selection:write", "viewport:read", "viewport:write", "ui", "storage", "network"] });
          globalThis.canvasPluginFixture = { window, host, handlers, valid, record, fs, protocol: handlers.protocol };
        }).catch((error) => { console.error(error); app.exit(1); });
      `
      },
      banner: { js: "module.paths.unshift(" + JSON.stringify(join(root, "node_modules")) + ");" }
  })
  const env = { ...process.env }
  delete env.ELECTRON_RUN_AS_NODE
  electron = await _electron.launch({ executablePath: require("electron") as string, args: [entry], env, chromiumSandbox: true, timeout: 30_000 })
  await electron.evaluate(async () => {
    for (let index = 0; index < 100; index++) {
      if (globalThis.canvasPluginFixture) return
      await new Promise((resolve) => setTimeout(resolve, 100))
    }
    throw new Error("plugin fixture did not boot")
  })
  assert.match(await electron.evaluate(() => process.versions.electron), /^39\./)

  const valid = archive()
  const traversal = new AdmZip()
  traversal.addFile("manifest.json", Buffer.from(JSON.stringify({ id: "pixso-bad-1001", name: "Bad", api: "1.0.0", main: "main.js", ui: "ui.html", editorType: ["pixso"], permissions: [] })))
  traversal.addFile("main.js", Buffer.from("module.exports = {}")); traversal.addFile("ui.html", Buffer.from("<html></html>")); traversal.addFile("escape", Buffer.from("bad"))
  const badEntry = traversal.getEntry("escape")
  if (!badEntry) throw new Error("missing traversal fixture entry")
  badEntry.entryName = "../escape"
  const reserved = archive("open-pencil")
  const inspected = await electron.evaluate((_electron, [bytes, traversalBytes, reservedBytes]) => {
    const buffers = [bytes, traversalBytes, reservedBytes]
    const results = []
    for (const buffer of buffers) {
      try {
        globalThis.canvasPluginFixture.handlers.registry.packageStore.inspectZip(Buffer.from(buffer))
        results.push(true)
      } catch {
        results.push(false)
      }
    }
    return { valid: results[0], traversal: results[1], reserved: results[2] }
  }, [Array.from(valid), Array.from(traversal.toBuffer()), Array.from(reserved)])
  assert.equal(inspected.valid, true)
  assert.equal(inspected.traversal, false)
  assert.equal(inspected.reserved, false)

  const editorEpoch = await electron.evaluate(() => globalThis.canvasPluginFixture.host.editorEpoch)
  const started = await electron.evaluate(async (_electron, epoch) => globalThis.canvasPluginFixture.window.webContents.executeJavaScript(`window.fixtureInvoke("canvas-plugin:start", { id: "pixso-demo-1001", editorEpoch: ${JSON.stringify(epoch)}, incarnation: 0 })`), editorEpoch)
  void started
  await electron.evaluate(async () => {
    for (let index = 0; index < 100; index++) {
      const view = globalThis.canvasPluginFixture.protocol.getView("pixso-demo-1001")
      if (view) return
      await new Promise((resolve) => setTimeout(resolve, 100))
    }
    throw new Error("plugin UI did not open")
  })
  const ui = await electron.evaluate(async () => {
    const view = globalThis.canvasPluginFixture.protocol.getView("pixso-demo-1001")
    if (!view) throw new Error("missing plugin UI")
    return await view.webContents.executeJavaScript(`({ before: window.__messages, send: (window.parent.postMessage({ pluginMessage: { type: "create" } }, "*"), window.__messages) })`)
  })
  assert.equal(ui.before, 0)
  assert.equal(ui.send, 0)

  for (let index = 0; index < 100; index++) {
    const messages = await electron.evaluate(() => globalThis.canvasPluginFixture.protocol.getView("pixso-demo-1001")?.webContents.executeJavaScript("window.__pluginMessages")) as unknown
    if (Array.isArray(messages) && messages.some((item: unknown) => {
      if (!item || typeof item !== "object") return false
      const message = item as PluginMessage
      return message.type === "created" && message.count === 1
    })) break
    await new Promise((resolve) => setTimeout(resolve, 50))
  }
  const pluginMessages = await electron.evaluate(() => globalThis.canvasPluginFixture.protocol.getView("pixso-demo-1001")?.webContents.executeJavaScript("window.__pluginMessages")) as PluginMessage[]
  assert.ok(pluginMessages.some((item) => item.type === "created" && item.count === 1 && item.id))

  const scene = async (): Promise<{ json: string }> => await electron!.evaluate(async () => globalThis.canvasPluginFixture.host.command({ type: "export_scene_json" })) as { json: string }
  for (let index = 0; index < 100; index++) {
    const current = JSON.parse((await scene()).json) as SceneJson
    if (current.graph.nodes.entries.some(([, node]) => hasPluginData(node))) break
    await new Promise((resolve) => setTimeout(resolve, 100))
  }
  const persisted = JSON.parse((await scene()).json) as SceneJson
  const pluginNode = persisted.graph.nodes.entries.find(([, node]) => node.pluginData?.some((item) => item.pluginId === "pixso-demo-1001" && item.key === "e2e"))
  assert.ok(pluginNode)
  assert.ok(pluginNode![1].pluginData?.some((item) => item.key === "__cmb_plugin_relaunch__"))

  await electron.evaluate(async () => globalThis.canvasPluginFixture.host.command({ type: "undo" }))
  const afterUndo = JSON.parse((await scene()).json) as SceneJson
  assert.equal(afterUndo.graph.nodes.entries.some(([, node]) => hasPluginData(node)), false)
  await electron.evaluate(async () => globalThis.canvasPluginFixture.host.command({ type: "redo" }))
  const afterRedo = JSON.parse((await scene()).json) as SceneJson
  assert.equal(afterRedo.graph.nodes.entries.some(([, node]) => hasPluginData(node)), true)

  const figBytes = await electron.evaluate(async () => await globalThis.canvasPluginFixture.host.command({ type: "export_fig" })) as { bytes: Uint8Array }
  assert.ok(figBytes.bytes.byteLength > 0)
  await electron.evaluate(async (_electron, bytes) => globalThis.canvasPluginFixture.host.command({ type: "import_fig", bytes: Uint8Array.from(bytes) }), Array.from(figBytes.bytes))

  await electron.evaluate(() => globalThis.canvasPluginFixture.handlers.registry.revokePermission("pixso-demo-1001", "document:write"))
  const deniedWrite = await electron.evaluate(async () => {
    try {
      await globalThis.canvasPluginFixture.host.command({ type: "plugin_request", pluginId: "pixso-demo-1001", requestId: 99, path: "figma", method: "createRectangle", values: [], permissions: [], editorEpoch: globalThis.canvasPluginFixture.host.editorEpoch, incarnation: 0 })
      return false
    } catch { return true }
  })
  assert.equal(deniedWrite, true)
  await electron.evaluate(() => globalThis.canvasPluginFixture.handlers.registry.grantPermission("pixso-demo-1001", "document:write"))

  await electron.evaluate(() => globalThis.canvasPluginFixture.protocol.getView("pixso-demo-1001")?.webContents.executeJavaScript("window.parent.postMessage({ pluginMessage: { type: 'infinite' } }, '*')"))
  for (let index = 0; index < 100; index++) {
    if (await electron.evaluate(() => globalThis.canvasPluginFixture.handlers.registry.get("pixso-demo-1001")?.status === "crashed")) break
    await new Promise((resolve) => setTimeout(resolve, 50))
  }
  assert.equal(await electron.evaluate(() => globalThis.canvasPluginFixture.handlers.registry.get("pixso-demo-1001")?.status), "crashed")
  await electron.evaluate(async (_electron, epoch) => globalThis.canvasPluginFixture.window.webContents.executeJavaScript(`window.fixtureInvoke("canvas-plugin:restart", { id: "pixso-demo-1001", editorEpoch: ${JSON.stringify(epoch)}, incarnation: 0 })`), editorEpoch)
  assert.equal(await electron.evaluate(() => globalThis.canvasPluginFixture.handlers.registry.get("pixso-demo-1001")?.status), "running")

  await electron.evaluate(() => globalThis.canvasPluginFixture.window.webContents.executeJavaScript("window.fixtureModal(true)"))
  const hidden = await electron.evaluate(() => globalThis.canvasPluginFixture.protocol.getView("pixso-demo-1001")?.getVisible())
  assert.equal(hidden, false)
  await electron.evaluate(() => globalThis.canvasPluginFixture.window.webContents.executeJavaScript("window.fixtureModal(false)"))
  const shown = await electron.evaluate(() => globalThis.canvasPluginFixture.protocol.getView("pixso-demo-1001")?.getVisible())
  assert.equal(shown, true)

  const bounded = await electron.evaluate(() => {
    const canvas = globalThis.canvasPluginFixture.host.bounds
    const view = globalThis.canvasPluginFixture.protocol.getView("pixso-demo-1001")
    return { canvas, view: view?.getBounds() }
  })
  assert.ok(bounded.canvas && bounded.view)
  assert.ok(bounded.view!.x >= bounded.canvas!.x)
  assert.ok(bounded.view!.y >= bounded.canvas!.y)
  assert.ok(bounded.view!.x + bounded.view!.width <= bounded.canvas!.x + bounded.canvas!.width)
  assert.ok(bounded.view!.y + bounded.view!.height <= bounded.canvas!.y + bounded.canvas!.height)

  const urlBeforeResize = await electron.evaluate(() => globalThis.canvasPluginFixture.protocol.getView("pixso-demo-1001")?.webContents.getURL())
  await electron.evaluate(async () => globalThis.canvasPluginFixture.window.webContents.executeJavaScript("window.fixtureInvoke('canvas-plugin:open-view', { id: 'pixso-demo-1001', width: 480, height: 600 })"))
  const urlAfterResize = await electron.evaluate(() => globalThis.canvasPluginFixture.protocol.getView("pixso-demo-1001")?.webContents.getURL())
  assert.equal(urlAfterResize, urlBeforeResize)

  await electron.evaluate(async () => globalThis.canvasPluginFixture.window.webContents.executeJavaScript("window.fixtureInvoke('canvas-plugin:close-view', 'pixso-demo-1001')"))
  for (let index = 0; index < 100; index++) {
    if (!await electron!.evaluate(() => Boolean(globalThis.canvasPluginFixture.protocol.getView("pixso-demo-1001")))) break
    await new Promise((resolve) => setTimeout(resolve, 20))
  }
  assert.equal(await electron.evaluate(() => Boolean(globalThis.canvasPluginFixture.protocol.getView("pixso-demo-1001"))), false)
  await electron.evaluate(async () => globalThis.canvasPluginFixture.window.webContents.executeJavaScript(`window.fixtureInvoke("canvas-plugin:open-view", { id: "pixso-demo-1001", width: 360, height: 760 })`))
  for (let index = 0; index < 100; index++) {
    if (await electron.evaluate(() => Boolean(globalThis.canvasPluginFixture.protocol.getView("pixso-demo-1001")))) break
    await new Promise((resolve) => setTimeout(resolve, 20))
  }
  assert.equal(await electron.evaluate(() => Boolean(globalThis.canvasPluginFixture.protocol.getView("pixso-demo-1001"))), true)

  await electron.evaluate(async () => globalThis.canvasPluginFixture.host.detach())
  for (let index = 0; index < 100; index++) {
    if (!await electron!.evaluate(() => Boolean(globalThis.canvasPluginFixture.protocol.getView("pixso-demo-1001")))) break
    await new Promise((resolve) => setTimeout(resolve, 20))
  }
  assert.equal(await electron.evaluate(() => Boolean(globalThis.canvasPluginFixture.protocol.getView("pixso-demo-1001"))), false)

  const devDir = join(temp, "dev-plugin")
  await electron.evaluate((_electron, dir) => {
    globalThis.canvasPluginFixture.fs.mkdirSync(dir, { recursive: true })
    globalThis.canvasPluginFixture.fs.writeFileSync(globalThis.canvasPluginFixture.fs.realpathSync(dir) + "/manifest.json", JSON.stringify({ id: "pixso-dev-1001", name: "Dev", api: "1.0.0", main: "main.js", ui: "ui.html", editorType: ["pixso"], permissions: [] }))
    globalThis.canvasPluginFixture.fs.writeFileSync(globalThis.canvasPluginFixture.fs.realpathSync(dir) + "/main.js", "module.exports = {}")
    globalThis.canvasPluginFixture.fs.writeFileSync(globalThis.canvasPluginFixture.fs.realpathSync(dir) + "/ui.html", "<html></html>")
    globalThis.canvasPluginFixture.handlers.registry.linkDev(dir)
    globalThis.canvasPluginFixture.handlers.registry.unlinkDev("pixso-dev-1001")
  }, devDir)
  assert.equal(existsSync(join(devDir, "manifest.json")), true)

  await electron.evaluate(async () => globalThis.canvasPluginFixture.handlers.registry.setStorage("pixso-demo-1001", "keep", "yes"))
  await electron.evaluate(async () => globalThis.canvasPluginFixture.handlers.registry.uninstall("pixso-demo-1001", { clearStorage: false }))
  assert.equal(await electron.evaluate(() => globalThis.canvasPluginFixture.handlers.registry.getStorage("pixso-demo-1001", "keep")), "yes")
  const reinstalled = await electron.evaluate(() => globalThis.canvasPluginFixture.handlers.registry.installZip(globalThis.canvasPluginFixture.valid, { grantedPermissions: ["document:read", "document:write", "selection:read", "selection:write", "viewport:read", "viewport:write", "ui", "storage", "network"] }).id)
  assert.equal(reinstalled, "pixso-demo-1001")
  await electron.evaluate(async () => globalThis.canvasPluginFixture.handlers.registry.uninstall("pixso-demo-1001", { clearStorage: true }))
  assert.equal(await electron.evaluate(() => globalThis.canvasPluginFixture.handlers.registry.getStorage("pixso-demo-1001", "keep")), null)
  console.log("design-canvas-plugin full Electron smoke passed")
} finally {
  await electron?.close().catch(() => undefined)
  await rm(temp, { recursive: true, force: true })
}
