import assert from "node:assert/strict"
import { build } from "esbuild"
import { copyFile, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises"
import { createRequire } from "node:module"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"
import { _electron } from "playwright"
import asar from "@electron/asar"
import { assertCanvasAsarEntries, assertCanvasPluginWorkerUnpacked } from "../scripts/design-canvas-package.cjs"
import { verifyDesignCanvasResources } from "../scripts/design-canvas-manifest.cjs"

const require = createRequire(import.meta.url)
const root = process.cwd()
const out = resolve(root, "out")
const temp = await mkdtemp(join(tmpdir(), "canvas-plugin-packaged-e2e-"))
const resources = join(temp, "resources")
const asarApp = join(resources, "app.asar")
const unpackedMain = join(resources, "app.asar.unpacked/out/main")
const harness = join(asarApp, "out/main/plugin-harness.cjs")
const pluginRoot = join(temp, "plugin")
const resultPath = join(temp, "result.json")
await mkdir(join(asarApp, "out/main"), { recursive: true })
await mkdir(unpackedMain, { recursive: true })
await mkdir(pluginRoot, { recursive: true })
const packagedAppPath = process.env.CMB_PACKAGED_APP_PATH
const packagedResources = packagedAppPath
  ? packagedAppPath.endsWith(".app") ? join(packagedAppPath, "Contents/Resources") : join(packagedAppPath, "resources")
  : undefined
const packagedArchive = packagedResources ? join(packagedResources, "app.asar") : undefined
if (packagedResources && packagedArchive) {
  verifyDesignCanvasResources(packagedResources)
  assertCanvasPluginWorkerUnpacked(packagedResources)
  assertCanvasAsarEntries(packagedArchive, asar)
  await copyFile(join(packagedResources, "app.asar.unpacked/out/main/design-canvas-plugin-worker.js"), join(unpackedMain, "design-canvas-plugin-worker.js"))
  await mkdir(join(asarApp, "out/preload"), { recursive: true })
  await writeFile(join(asarApp, "out/preload/design-canvas-plugin-ui.js"), asar.extractFile(packagedArchive, "out/preload/design-canvas-plugin-ui.js"))
} else {
  await copyFile(join(out, "main/design-canvas-plugin-worker.js"), join(unpackedMain, "design-canvas-plugin-worker.js"))
  await mkdir(join(asarApp, "out/preload"), { recursive: true })
  await copyFile(join(out, "preload/design-canvas-plugin-ui.js"), join(asarApp, "out/preload/design-canvas-plugin-ui.js"))
}
await writeFile(join(pluginRoot, "main.js"), `
  module.exports = {
    async onEvent(event) {
      if (event?.type === "ping") {
        const reply = await board.echo(event.value)
        ui.postMessage({ type: "pong", reply })
      }
      if (event?.type === "crash") throw new Error("fixture crash")
    }
  }
`)
const harnessSource = `
  const fs = require("node:fs");
  const { app } = require("electron");
  const { CanvasPluginRuntime } = require(${JSON.stringify(join(root, "src/main/services/design/canvas/plugin-runtime.ts"))});
  const plugin = { id: "com.example.packaged", enabled: true, source: "installed", rootDir: ${JSON.stringify(pluginRoot)}, manifest: { main: "main.js" } };
  const registry = {
    get(id) { return id === plugin.id ? plugin : undefined; },
    setStatus(id, status, details) { plugin.status = status; plugin.statusDetails = details; },
    appendLog() {}
  };
  app.whenReady().then(async () => {
    const runtime = new CanvasPluginRuntime(registry);
    let ready = 0, sdk = 0, ui = 0, crashed = 0;
    const waitFor = (predicate) => new Promise((resolve, reject) => {
      const deadline = setTimeout(() => reject(new Error("fixture timeout")), 10_000);
      const check = () => { if (predicate()) { clearTimeout(deadline); resolve(); } else setTimeout(check, 10); };
      check();
    });
    runtime.on("ready", () => { ready++; });
    runtime.on("sdk", ({ id }) => { sdk++; runtime.reply(id, { echo: "bridge-ok" }); });
    runtime.on("ui", () => { ui++; });
    runtime.on("crash", () => { crashed++; });
    await runtime.start(plugin, "session-packaged", "epoch-packaged", 0);
    await waitFor(() => ready === 1);
    runtime.sendPluginEvent({ type: "ping", value: "hello" });
    await waitFor(() => sdk === 1 && ui === 1);
    runtime.sendPluginEvent({ type: "crash" });
    await waitFor(() => crashed === 1);
    await runtime.stop(plugin.id);
    await runtime.start(plugin, "session-packaged", "epoch-packaged", 1);
    await waitFor(() => ready === 2);
    await runtime.stop(plugin.id);
    fs.writeFileSync(${JSON.stringify(resultPath)}, JSON.stringify({ ready, sdk, ui, crashed, status: plugin.status }));
    app.exit(0);
  }).catch((error) => { console.error(error); app.exit(1); });
`

try {
  await build({
    stdin: { contents: harnessSource, resolveDir: root, sourcefile: "plugin-harness.cjs" },
    bundle: true,
    platform: "node",
    format: "cjs",
    external: ["electron"],
    outfile: harness
  })
  const executable = require("electron") as string
  const electron = await _electron.launch({ executablePath: executable, args: [harness], timeout: 30_000 })
  const child = electron.process()
  let childStdout = "", childStderr = ""
  child.stdout?.setEncoding("utf8")
  child.stderr?.setEncoding("utf8")
  child.stdout?.on("data", (chunk) => { childStdout += chunk })
  child.stderr?.on("data", (chunk) => { childStderr += chunk })
  try {
    for (let index = 0; index < 300; index++) {
      if (await readFile(resultPath, "utf8").then(() => true).catch(() => false)) break
      await new Promise((resolveWait) => setTimeout(resolveWait, 100))
    }
    const result = JSON.parse(await readFile(resultPath, "utf8")) as { ready: number; sdk: number; ui: number; crashed: number; status: string }
    assert.deepEqual(result, { ready: 2, sdk: 1, ui: 1, crashed: 1, status: "installed_enabled" })
    console.log(`packaged plugin worker E2E passed${process.env.CMB_PACKAGED_APP_PATH ? " against packaged app" : " in staged app.asar"}`)
  } catch (error) {
    console.error(`[design-canvas-plugin-packaged-e2e] child stdout:\n${childStdout}`)
    console.error(`[design-canvas-plugin-packaged-e2e] child stderr:\n${childStderr}`)
    throw error
  } finally {
    await electron.close()
  }
} finally {
  await rm(temp, { recursive: true, force: true })
}
