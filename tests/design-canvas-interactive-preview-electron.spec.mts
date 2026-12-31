import assert from "node:assert/strict"
import { build } from "esbuild"
import { existsSync } from "node:fs"
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises"
import { createRequire } from "node:module"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"
import { _electron } from "playwright"
import { createDocumentGraph } from "../apps/design-canvas/node_modules/@open-pencil/core/dist/index.js"
import { exportSceneJson } from "../apps/design-canvas/src/scene-json"

const require = createRequire(import.meta.url)
const root = process.cwd()
const out = resolve(root, "out")
const canvasRoot = join(out, "design-canvas")
const preload = join(out, "preload/design-canvas-preview.js")
assert.ok(existsSync(join(canvasRoot, "interactive-preview.html")), "Build out/design-canvas before running this E2E")
assert.ok(existsSync(preload), "Build out/preload/design-canvas-preview.js before running this E2E")

const graph = createDocumentGraph("design", "light")
const page = graph.getPages()[0]
const frame = graph.createNode("FRAME", page.id, { name: "Preview frame", x: 0, y: 0, width: 320, height: 240 })
const title = graph.createNode("TEXT", frame.id, { name: "Preview title", text: "交互预览", fontFamily: "Inter", x: 20, y: 20, width: 160, height: 40 })
const secondPage = graph.addPage("Mobile")
const secondFrame = graph.createNode("FRAME", secondPage.id, { name: "Mobile frame", x: 0, y: 0, width: 390, height: 844 })
graph.createNode("TEXT", secondFrame.id, { name: "Mobile title", text: "多页面", fontFamily: "Inter", x: 20, y: 20, width: 160, height: 40 })
graph.createNode("RECTANGLE", frame.id, { name: "Navigate mobile", width: 80, height: 32, pluginData: [{ pluginId: "design.web.prototype", key: "target", value: secondFrame.id }] })
const overlay = graph.createNode("FRAME", page.id, { name: "Dialog overlay", width: 220, height: 120 })
overlay.pluginData = [{ pluginId: "design.web.prototype", key: "view", value: JSON.stringify({ version: 1, kind: "dialog", baseScreenId: frame.id, backdrop: true }) }]
graph.getNode(graph.rootId)!.pluginData = [{
  pluginId: "design.web.prototype",
  key: "manifest",
  value: JSON.stringify({ version: 1, stateBindings: [{ stateKey: "mode", nodeId: title.id, property: "text", scope: "screen", valueMap: { compact: "紧凑" } }] })
}]
const sceneJson = exportSceneJson(graph, page.id, 1)

const temp = await mkdtemp(join(tmpdir(), "canvas-interactive-preview-electron-"))
const entry = join(temp, "preview.cjs")
const resultPath = join(temp, "result.json")
const entrySource = `
  const assert = require("node:assert/strict");
  const fs = require("node:fs");
  const { app, protocol, BrowserWindow, ipcMain } = require("electron");
  const { CANVAS_PREVIEW } = require(${JSON.stringify(join(root, "src/shared/design-canvas-preview-ipc.ts"))});
    const { runInteractivePreview, isInteractivePreviewNavigationAllowed } = require(${JSON.stringify(join(root, "src/main/services/design/canvas/interactive-preview-host.ts"))});
  const { installCanvasEditorProtocol } = require(${JSON.stringify(join(root, "src/main/services/design/canvas/editor-protocol.ts"))});
  let sawPreviewUrl = false, sawPreviewPreload = false;
  const sawPreviewEpochs = new Set();
  app.on("web-contents-created", (_event, contents) => {
    const markUrl = (_event, url) => { if (url.startsWith("design-canvas://editor/interactive-preview.html")) sawPreviewUrl = true; };
    contents.on("did-start-navigation", markUrl);
    contents.on("did-navigate", markUrl);
  });
  ipcMain.on(CANVAS_PREVIEW.ready, (event, payload) => {
    const url = event.senderFrame?.url || event.sender.getURL();
    if (url.startsWith("design-canvas://editor/interactive-preview.html") && /^[a-f0-9-]{36}$/.test(payload?.epoch || "")) {
      sawPreviewPreload = true;
      sawPreviewEpochs.add(payload.epoch);
    }
  });
  protocol.registerSchemesAsPrivileged([{ scheme: "design-canvas", privileges: { standard: true, secure: true, supportFetchAPI: true, corsEnabled: true } }]);
  app.on("window-all-closed", (event) => event.preventDefault());
  app.whenReady().then(async () => {
    const request = { sessionId: "preview-electron-e2e", mode: "manifest", sceneJson: ${JSON.stringify(sceneJson)}, images: {} };
    const first = await runInteractivePreview(request, new AbortController().signal, { resourcesDir: ${JSON.stringify(out)}, preloadPath: ${JSON.stringify(preload)} });
    const second = await runInteractivePreview({ ...request, sessionId: "preview-electron-e2e-2" }, new AbortController().signal, { resourcesDir: ${JSON.stringify(out)}, preloadPath: ${JSON.stringify(preload)} });
    await new Promise((resolve) => setTimeout(resolve, 50));
    assert.ok(sawPreviewUrl);
    assert.ok(sawPreviewPreload);
    assert.ok(sawPreviewEpochs.size >= 2);
    assert.equal(isInteractivePreviewNavigationAllowed("design-canvas://editor/interactive-preview.html?epoch=test", "design-canvas://editor/interactive-preview.html?epoch=test"), true);
    assert.equal(isInteractivePreviewNavigationAllowed("https://example.com/", "design-canvas://editor/interactive-preview.html?epoch=test"), false);
    const probe = installCanvasEditorProtocol(${JSON.stringify(out)}, "canvas-preview-e2e-probe", true);
    const probeWindow = new BrowserWindow({ show: false, webPreferences: { session: probe.session, sandbox: true, contextIsolation: true } });
    await probeWindow.loadURL("https://example.com/").catch(() => {});
    assert.ok(probe.attemptedExternalUrls.includes("https://example.com/"));
    probeWindow.destroy();
    probe.dispose();
    fs.writeFileSync(${JSON.stringify(resultPath)}, JSON.stringify({ first, second }));
    app.exit(0);
  }).catch((error) => { console.error(error); app.exit(1); });
`

try {
  await build({
    stdin: { contents: entrySource, resolveDir: root, sourcefile: "preview.cjs" },
    bundle: true,
    platform: "node",
    format: "cjs",
    external: ["electron"],
    outfile: entry
  })
  const electron = await _electron.launch({ executablePath: require("electron") as string, args: [entry], timeout: 30_000 })
  const child = electron.process()
  let childStdout = "", childStderr = ""
  child.stdout?.setEncoding("utf8")
  child.stderr?.setEncoding("utf8")
  child.stdout?.on("data", (chunk) => { childStdout += chunk })
  child.stderr?.on("data", (chunk) => { childStderr += chunk })
  try {
    for (let index = 0; index < 300; index++) {
      if (existsSync(resultPath)) break
      await new Promise((resolveWait) => setTimeout(resolveWait, 100))
    }
    assert.ok(existsSync(resultPath), "interactive preview did not produce an artifact")
    const result = JSON.parse(await readFile(resultPath, "utf8")) as { first: any; second: any }
    for (const artifact of [result.first, result.second]) {
      assert.equal(artifact.protocol, "design-canvas-preview/1")
      assert.equal(artifact.manifest.canvasPages.length, 2)
      assert.ok(artifact.manifest.screens.length >= 2)
      assert.ok(artifact.manifest.overlays.length >= 1)
      assert.ok(artifact.manifest.stateBindings.length >= 1)
      assert.ok(artifact.screensById)
      assert.ok(Array.isArray(artifact.assets))
      assert.match(artifact.shellCss, /@font-face/)
      assert.ok(artifact.assets.some((asset: { path: string }) => asset.path.includes("fonts/")))
    }
    console.log("design interactive preview Electron host E2E passed")
  } catch (error) {
    console.error(`[interactive-preview-electron] child stdout:\n${childStdout}`)
    console.error(`[interactive-preview-electron] child stderr:\n${childStderr}`)
    throw error
  } finally {
    await electron.close()
  }
} finally {
  await rm(temp, { recursive: true, force: true })
}
