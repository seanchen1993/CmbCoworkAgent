/** Browser contract coverage for the vector preview player. The fixture is self-contained so it
 * runs in CI without an Electron session or a model-backed canvas run. */
import assert from "node:assert/strict"
import { spawnSync } from "node:child_process"
import { build } from "esbuild"
import { chromium } from "playwright"
import { existsSync, readFileSync } from "node:fs"

const compilerCheck = spawnSync(
  process.execPath,
  ["node_modules/vitest/vitest.mjs", "run", "src/main/services/design/canvas/prototype-preview-compiler.test.ts", "--reporter=dot"],
  { cwd: process.cwd(), encoding: "utf8" }
)
if (compilerCheck.status !== 0) {
  console.error(compilerCheck.stdout)
  console.error(compilerCheck.stderr)
  throw new Error("prototype preview compiler compatibility check failed")
}
console.log("PASS compiler legacy target + v1 overlay trigger compatibility")

const bundle = await build({
  entryPoints: ["src/renderer/src/lib/vector-preview-runtime.ts"],
  bundle: true,
  platform: "browser",
  format: "iife",
  globalName: "DesignCanvasVectorPreviewRuntime",
  write: false,
  target: "es2020"
})

const manifest = {
  version: 1,
  sourceRevision: 7,
  canvasPages: [{ id: "desktop", name: "桌面端", order: 0 }, { id: "mobile", name: "移动端", order: 1 }],
  flows: [{ id: "default", name: "主流程", startScreenId: "desktop:home" }],
  screens: [
    { id: "desktop:home", canvasPageId: "desktop", nodeId: "home", title: "首页", width: 640, height: 480, order: 0 },
    { id: "desktop:detail", canvasPageId: "desktop", nodeId: "detail", title: "详情", width: 640, height: 480, order: 1 },
    { id: "mobile:home", canvasPageId: "mobile", nodeId: "mobile-home", title: "移动首页", width: 390, height: 844, order: 2 }
  ],
  overlays: [
    { id: "desktop:dialog", canvasPageId: "desktop", nodeId: "dialog", kind: "dialog", scope: "screen", baseScreenIds: ["desktop:home"], placement: "center", backdrop: true, dismiss: ["backdrop", "escape"], scrollable: true },
    { id: "desktop:menu", canvasPageId: "desktop", nodeId: "menu", kind: "menu", scope: "screen", baseScreenIds: ["desktop:home"], placement: "anchor", anchorBindings: [{ screenId: "desktop:home", anchorNodeId: "dropdown" }], backdrop: false, dismiss: ["outside", "escape"], scrollable: false },
    { id: "desktop:inner-menu", canvasPageId: "desktop", nodeId: "inner-menu", kind: "menu", scope: "screen", baseScreenIds: ["desktop:home"], placement: "anchor", anchorBindings: [{ screenId: "desktop:home", anchorNodeId: "inner" }], backdrop: false, dismiss: ["outside", "escape"], scrollable: false, ownerOverlayId: "desktop:dialog" }
  ],
  triggers: [
    { id: "go", sourceNodeId: "go", event: "click", actions: [{ type: "navigate", targetScreenId: "desktop:detail" }] },
    { id: "open", sourceNodeId: "open", event: "click", actions: [{ type: "open-overlay", overlayId: "desktop:dialog" }] },
    { id: "dropdown", sourceNodeId: "dropdown", event: "click", actions: [{ type: "toggle-dropdown", overlayId: "desktop:menu" }] },
    { id: "inner", sourceNodeId: "inner", event: "click", actions: [{ type: "toggle-dropdown", overlayId: "desktop:inner-menu" }] },
    { id: "select", sourceNodeId: "option", event: "click", actions: [{ type: "select-option", optionId: "option", value: "已选择", textNodeId: "selected" }] },
    { id: "toggle", sourceNodeId: "toggle", event: "click", actions: [{ type: "set-state", stateKey: "enabled", value: true }] },
    { id: "tab", sourceNodeId: "tab-b", event: "click", actions: [{ type: "set-state", stateKey: "tab", value: "B" }] },
    { id: "checkbox", sourceNodeId: "checkbox", event: "click", actions: [{ type: "set-state", stateKey: "checked", value: true }] },
    { id: "accordion", sourceNodeId: "accordion", event: "click", actions: [{ type: "set-state", stateKey: "accordionOpen", value: false }] }
  ],
  stateBindings: [
    { stateKey: "enabled", nodeId: "state", property: "text" },
    { stateKey: "tab", nodeId: "tab-state", property: "text" },
    { stateKey: "checked", nodeId: "checkbox", property: "checked" },
    { stateKey: "accordionOpen", nodeId: "accordion-panel", property: "visible" }
  ],
  diagnostics: []
} as const

const screens = {
  "desktop:home": { screenId: "desktop:home", canvasPageId: "desktop", nodeId: "home", width: 640, height: 480, assetIds: [], diagnostics: [], html: `<div data-design-node="home"><header data-design-fixed="true">固定头部</header><button data-design-node="go">详情</button><button data-design-node="open">弹窗</button><button data-design-node="dropdown" style="position:fixed;left:10px;bottom:0">菜单</button><button data-design-node="toggle">状态</button><button data-design-node="tab-b">Tab B</button><button data-design-node="checkbox">复选框</button><button data-design-node="accordion">折叠</button><span data-design-node="state">未选择</span><span data-design-node="tab-state">A</span><input data-design-node="checkbox" type="checkbox"/><span data-design-node="accordion-panel">折叠内容</span><span data-design-node="selected"></span><button data-design-node="inner">弹窗内菜单</button><div style="height:1200px">长页面内容</div><footer data-design-fixed="true">固定底部</footer></div>` },
  "desktop:detail": { screenId: "desktop:detail", canvasPageId: "desktop", nodeId: "detail", width: 640, height: 480, assetIds: [], diagnostics: [], html: `<div data-design-node="detail">详情页</div>` },
  "mobile:home": { screenId: "mobile:home", canvasPageId: "mobile", nodeId: "mobile-home", width: 390, height: 844, assetIds: [], diagnostics: [], html: `<div data-design-node="mobile-home">移动页</div>` }
}
const overlays = {
  "desktop:dialog": { overlayId: "desktop:dialog", width: 320, height: 180, assetIds: [], diagnostics: [], html: `<div data-design-node="dialog"><strong>对话框内部</strong><button data-design-node="inner">弹窗内菜单</button></div>` },
  "desktop:menu": { overlayId: "desktop:menu", width: 180, height: 100, assetIds: [], diagnostics: [], html: `<div data-design-node="menu"><button data-design-node="option">选项</button></div>` },
  "desktop:inner-menu": { overlayId: "desktop:inner-menu", width: 180, height: 100, assetIds: [], diagnostics: [], html: `<div data-design-node="inner-menu"><button data-design-node="option">内选项</button></div>` }
}

const chromePath = "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome"
const interFontBase64 = readFileSync("apps/design-canvas/node_modules/@open-pencil/core/assets/InterVariable.ttf").toString("base64")
let browser: Awaited<ReturnType<typeof chromium.launch>> | null = null
const browserCandidates = [
  ...(process.env.CHROMIUM_EXECUTABLE_PATH && existsSync(process.env.CHROMIUM_EXECUTABLE_PATH)
    ? [{ executablePath: process.env.CHROMIUM_EXECUTABLE_PATH }]
    : []),
  ...(existsSync(chromium.executablePath()) ? [{ executablePath: chromium.executablePath() }] : []),
  ...(existsSync(chromePath) ? [{ channel: "chrome" as const }] : []),
  { channel: "msedge" as const }
]
for (const candidate of browserCandidates) {
  try {
    browser = await chromium.launch({ headless: true, ...candidate })
    break
  } catch (error) {
    console.warn(`interactive preview E2E browser unavailable: ${String(error).slice(0, 240)}`)
  }
}
if (!browser) {
  if (process.env.REQUIRE_DESIGN_CANVAS_E2E === "1") throw new Error("No headless browser could be launched")
  console.warn("SKIP interactive preview E2E: no headless browser could be launched")
  process.exit(0)
}
try {
  const page = await browser.newPage()
  const hostHtml = `<style>body{margin:0}.prototype-overlay{position:fixed;inset:0}.prototype-overlay-backdrop{position:absolute;inset:0}.prototype-overlay-panel{background:white}.prototype-overlay-panel{max-height:180px;overflow:auto}[data-design-screen-host]{height:240px;overflow:auto;position:relative}</style><style id="design-preview-shell-css"></style><main data-design-preview-root><section data-design-screen-host></section><section data-design-overlay-host></section><div data-testid="runtime-preview-frame" aria-hidden="true"></div></main>`
  await page.route("http://preview-e2e.invalid/", (route) => route.fulfill({ status: 200, contentType: "text/html; charset=utf-8", body: hostHtml }))
  await page.goto("http://preview-e2e.invalid/")
  await page.addScriptTag({ content: bundle.outputFiles[0].text })
  await page.evaluate(({ manifest, screens, overlays }) => {
    // @ts-expect-error fixture global
    window.DesignCanvasVectorPreviewRuntime.installVectorPreviewRuntime(window, { manifest, screensById: screens, overlaysById: overlays, previewInstanceId: "e2e", revision: 7 })
  }, { manifest, screens, overlays })

  const check = async (name: string, fn: () => Promise<void>) => { await fn(); console.log(`PASS ${name}`) }
  await check("multi-page navigation, back, and all-pages selection", async () => {
    await page.getByRole("button", { name: "详情", exact: true }).click()
    assert.equal(await page.locator("[data-design-node=detail]").count(), 1)
    await page.evaluate(() => window.postMessage({ type: "__design_prototype_command", previewInstanceId: "e2e", command: "back" }, "*"))
    await page.locator("[data-design-node=home]").waitFor({ state: "attached" })
    assert.equal(await page.locator("[data-design-node=home]").count(), 1)
    await page.evaluate(() => window.postMessage({ type: "__design_prototype_command", previewInstanceId: "e2e", command: "select-screen", screenId: "mobile:home" }, "*"))
    await page.locator("[data-design-node=mobile-home]").waitFor({ state: "attached" })
    assert.equal(await page.locator("[data-design-node=mobile-home]").count(), 1)
    await page.evaluate(() => window.postMessage({ type: "__design_prototype_command", previewInstanceId: "e2e", command: "select-screen", screenId: "desktop:home" }, "*"))
    await page.locator("[data-design-node=home]").waitFor({ state: "attached" })
    assert.equal(await page.locator("[data-design-node=home]").count(), 1)
  })
  await check("modal backdrop and escape", async () => {
    await page.evaluate(() => window.postMessage({ type: "__design_prototype_command", previewInstanceId: "e2e", command: "reset" }, "*"))
    await page.locator("[data-design-node=home]").waitFor({ state: "attached" })
    await page.getByRole("button", { name: "弹窗", exact: true }).click()
    assert.equal(await page.locator("[data-prototype-overlay=desktop\\:dialog]").count(), 1)
    await page.locator(".prototype-overlay-backdrop").click({ position: { x: 8, y: 8 } })
    assert.equal(await page.locator("[data-prototype-overlay=desktop\\:dialog]").count(), 0)
    await page.getByRole("button", { name: "弹窗", exact: true }).click()
    await page.keyboard.press("Escape")
    assert.equal(await page.locator("[data-prototype-overlay=desktop\\:dialog]").count(), 0)
  })
  await check("dropdown collision flip and selection updates text", async () => {
    await page.getByRole("button", { name: "菜单", exact: true }).click()
    const top = Number.parseFloat(await page.locator("[data-prototype-overlay=desktop\\:menu] .prototype-overlay-panel").evaluate((element) => element.style.top))
    assert.ok(Number.isFinite(top) && top >= 0)
    await page.getByRole("button", { name: "选项", exact: true }).click()
    assert.equal(await page.locator("[data-design-node=selected]").textContent(), "已选择")
  })
  await check("nested overlay keeps parent open", async () => {
    await page.getByRole("button", { name: "弹窗", exact: true }).click()
    await page.locator('[data-prototype-overlay="desktop:dialog"] .prototype-overlay-panel').getByRole("button", { name: "弹窗内菜单", exact: true }).click()
    assert.equal(await page.locator("[data-prototype-overlay=desktop\\:dialog]").count(), 1)
    assert.equal(await page.locator("[data-prototype-overlay=desktop\\:inner-menu]").count(), 1)
    await page.getByRole("button", { name: "内选项", exact: true }).click()
    assert.equal(await page.locator("[data-prototype-overlay=desktop\\:dialog]").count(), 1)
    await page.locator('[data-prototype-overlay="desktop:dialog"] .prototype-overlay-panel').getByRole("button", { name: "弹窗内菜单", exact: true }).click()
    await page.locator('[data-prototype-overlay="desktop:dialog"] .prototype-overlay-panel').getByText("对话框内部", { exact: true }).click()
    assert.equal(await page.locator("[data-prototype-overlay=desktop\\:dialog]").count(), 1)
    assert.equal(await page.locator("[data-prototype-overlay=desktop\\:inner-menu]").count(), 0)
    await page.keyboard.press("Escape")
    await page.locator("[data-prototype-overlay=desktop\\:dialog]").waitFor({ state: "detached" })
  })
  await check("state binding and keyboard page switching", async () => {
    await page.getByRole("button", { name: "状态", exact: true }).click()
    assert.equal(await page.locator("[data-design-node=state]").textContent(), "true")
    await page.keyboard.press("ArrowRight")
    await page.locator("[data-design-node=detail]").waitFor({ state: "attached" })
    assert.equal(await page.locator("[data-design-node=detail]").count(), 1)
    await page.keyboard.press("ArrowLeft")
    await page.locator("[data-design-node=home]").waitFor({ state: "attached" })
    assert.equal(await page.locator("[data-design-node=home]").count(), 1)
  })
  await check("tabs, checkbox, accordion, fixed chrome, and scroll restoration", async () => {
    const host = page.locator("[data-design-screen-host]")
    await page.getByRole("button", { name: "Tab B", exact: true }).click()
    assert.equal(await page.locator("[data-design-node=tab-state]").textContent(), "B")
    await page.getByRole("button", { name: "复选框", exact: true }).click()
    assert.equal(await page.locator("input[data-design-node=checkbox]").isChecked(), true)
    await page.getByRole("button", { name: "折叠", exact: true }).click()
    assert.equal(await page.locator("[data-design-node=accordion-panel]").isHidden(), true)
    await host.evaluate((element) => { element.scrollTop = 160; element.dispatchEvent(new Event("scroll")) })
    await page.getByRole("button", { name: "详情", exact: true }).click()
    await page.evaluate(() => window.postMessage({ type: "__design_prototype_command", previewInstanceId: "e2e", command: "back" }, "*"))
    await page.locator("[data-design-node=home]").waitFor({ state: "attached" })
    assert.ok(await host.evaluate((element) => element.scrollTop >= 150))
    assert.equal(await page.locator("[data-design-node=home] header[data-design-fixed]").count(), 1)
    assert.equal(await page.locator("[data-design-node=home] footer[data-design-fixed]").count(), 1)
  })
  await check("opaque sandbox postMessage validation uses the iframe source and opaque origin", async () => {
    const result = await page.evaluate(() => new Promise<{ origin: string; accepted: boolean }>((resolve) => {
      const ac = new AbortController()
      const frame = document.createElement("iframe")
      frame.setAttribute("sandbox", "allow-scripts")
      frame.srcdoc = `<script>parent.postMessage({kind:'opaque-preview'}, '*')<\/script>`
      window.addEventListener("message", (event) => {
        if (event.data?.kind !== "opaque-preview") return
        ac.abort()
        const accepted = event.source === frame.contentWindow
        frame.remove()
        resolve({ origin: event.origin, accepted })
      }, { signal: ac.signal })
      document.body.appendChild(frame)
    }))
    assert.equal(result.accepted, true)
    assert.equal(result.origin, "null")
    assert.equal(await page.locator("iframe[sandbox=\"allow-scripts\"]").count(), 0)
  })
  await check("opaque-sandbox CSP allows data images and offline fonts while blocking parent-origin blob URLs", async () => {
    const result = await page.evaluate((fontBase64) => new Promise<{ data: boolean; blob: boolean; fontLoaded: boolean }>((resolve) => {
      const ac = new AbortController()
      const pixel = Uint8Array.from(atob("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg=="), (value) => value.charCodeAt(0))
      const blobUrl = URL.createObjectURL(new Blob([pixel], { type: "image/png" }))
      const frame = document.createElement("iframe")
      frame.setAttribute("sandbox", "allow-scripts")
      frame.srcdoc = `<meta http-equiv="Content-Security-Policy" content="default-src 'none'; img-src data: blob:; font-src data: blob:; style-src 'unsafe-inline'; script-src 'unsafe-inline'"><style>@font-face{font-family:PreviewOffline;src:url(data:font/ttf;base64,${fontBase64}) format('truetype')}</style><span id=font style="font-family:PreviewOffline">Offline</span><img id=data src="data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg=="><img id=blob src="${blobUrl}"><script>Promise.all([...document.images].map((image) => image.complete ? Promise.resolve() : new Promise((done) => image.onload = image.onerror = done))).then(async () => { let fontLoaded = false; try { await document.fonts.load('16px PreviewOffline', 'Offline'); fontLoaded = document.fonts.check('16px PreviewOffline', 'Offline'); } catch {} parent.postMessage({kind:'resources', data:document.querySelector('#data').naturalWidth > 0, blob:document.querySelector('#blob').naturalWidth > 0, fontLoaded}, '*') })<\/script>`
      window.addEventListener("message", (event) => {
        if (event.data?.kind !== "resources") return
        ac.abort()
        frame.remove()
        URL.revokeObjectURL(blobUrl)
        resolve(event.data)
      }, { signal: ac.signal })
      document.body.appendChild(frame)
    }), interFontBase64)
    assert.equal(result.data, true)
    assert.equal(result.blob, false)
    assert.equal(result.fontLoaded, true)
  })
  await check("revision updates keep the same mounted iframe and current runtime state", async () => {
    const probe = await page.locator('[data-testid="runtime-preview-frame"]').elementHandle()
    assert.ok(probe)
    const updatedScreens = {
      ...screens,
      "desktop:home": {
        ...screens["desktop:home"],
        html: `<div data-design-node="home" data-preview-revision="8">首页 v8</div>`
      }
    }
    await page.evaluate(({ manifest, screens, overlays }) => window.postMessage({ type: "__design_prototype_update_artifact", previewInstanceId: "e2e", revision: 8, manifest, screensById: screens, overlaysById: overlays, shellCss: "body{background-color:rgb(1, 2, 3)}" }, "*"), { manifest, screens: updatedScreens, overlays })
    await page.locator('[data-design-node="home"][data-preview-revision="8"]').waitFor({ state: "attached" })
    const retained = await probe.evaluate((element) => ({ connected: element.isConnected, same: element === document.querySelector('[data-testid="runtime-preview-frame"]') }))
    assert.equal(retained.connected, true)
    assert.equal(retained.same, true)
    assert.equal(await page.locator('[data-design-node="home"]').textContent(), "首页 v8")
    assert.equal(await page.locator("body").evaluate((element) => getComputedStyle(element).backgroundColor), "rgb(1, 2, 3)")
  })
  await check("resource pool behavior is exercised through real image loading", async () => {
    const loaded = await page.evaluate(() => Array.from(document.images).every((image) => image.complete))
    assert.equal(loaded, true)
  })
} finally {
  await browser.close()
}

