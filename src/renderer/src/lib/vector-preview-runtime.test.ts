import { beforeAll, afterAll, describe, expect, it } from "vitest"
import { build } from "esbuild"
import { chromium, type Browser, type Page } from "playwright"
import { existsSync } from "node:fs"

type BrowserFixture = { browser: Browser | null; page: Page | null; script: string }
let fixture: BrowserFixture

const manifest = {
  version: 1,
  sourceRevision: 1,
  canvasPages: [{ id: "desktop", name: "桌面", order: 0 }, { id: "mobile", name: "移动", order: 1 }],
  flows: [{ id: "main", name: "主流程", startScreenId: "desktop:home" }, { id: "secondary", name: "第二流程", startScreenId: "desktop:detail" }],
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
    { id: "back-home", sourceNodeId: "back-home", event: "click", actions: [{ type: "navigate", targetScreenId: "desktop:home" }] },
    { id: "mobile", sourceNodeId: "mobile", event: "click", actions: [{ type: "navigate", targetScreenId: "mobile:home" }] },
    { id: "open", sourceNodeId: "open", event: "click", actions: [{ type: "open-overlay", overlayId: "desktop:dialog" }] },
    { id: "dropdown", sourceNodeId: "dropdown", event: "click", actions: [{ type: "toggle-dropdown", overlayId: "desktop:menu" }] },
    { id: "inner", sourceNodeId: "inner", event: "click", actions: [{ type: "toggle-dropdown", overlayId: "desktop:inner-menu" }] },
    { id: "select", sourceNodeId: "option", event: "click", actions: [{ type: "select-option", optionId: "option", value: "已选择", stateKey: "choice", textNodeId: "choice-state" }] },
    { id: "screen-state", sourceNodeId: "screen-state", event: "click", actions: [{ type: "set-state", stateKey: "tier-screen", value: "screen", scope: "screen" }] },
    { id: "flow-state", sourceNodeId: "flow-state", event: "click", actions: [{ type: "set-state", stateKey: "tier-flow", value: "flow", scope: "flow" }] },
    { id: "global-state", sourceNodeId: "global-state", event: "click", actions: [{ type: "set-state", stateKey: "tier-global", value: "global", scope: "global" }] },
    { id: "repeat", sourceNodeId: "repeat", event: "click", actions: [{ type: "set-state", stateKey: "repeat", value: true }] },
    { id: "nested-parent", sourceNodeId: "nested-parent", event: "click", actions: [{ type: "navigate", targetScreenId: "desktop:detail" }] },
    { id: "press-state", sourceNodeId: "press-control", event: "pointerdown", actions: [{ type: "set-state", stateKey: "pressed", value: "yes" }] },
    { id: "change-state", sourceNodeId: "query", event: "change", actions: [{ type: "set-state", stateKey: "query-value", value: "typed" }] }
  ],
  stateBindings: [
    { stateKey: "choice", nodeId: "choice-state", property: "text" },
    { stateKey: "tier-screen", nodeId: "screen-tier-state", property: "text", scope: "screen" },
    { stateKey: "tier-flow", nodeId: "flow-tier-state", property: "text", scope: "flow" },
    { stateKey: "tier-global", nodeId: "global-tier-state", property: "text", scope: "global" },
    { stateKey: "pressed", nodeId: "pointer-state", property: "text" },
    { stateKey: "query-value", nodeId: "query-state", property: "text" }
  ],
  diagnostics: []
} as const

const screens = {
  "desktop:home": { screenId: "desktop:home", canvasPageId: "desktop", nodeId: "home", width: 640, height: 480, assetIds: [], diagnostics: [], html: `<div data-design-node="home"><button data-design-node="go">详情</button><button data-design-node="mobile">移动页</button><button data-design-node="open">弹窗</button><button data-design-node="dropdown" style="position:fixed;left:10px;bottom:0">菜单</button><button data-design-node="screen-state">屏幕状态</button><button data-design-node="flow-state">流程状态</button><button data-design-node="global-state">全局状态</button><button data-design-node="repeat">重复</button><div data-design-node="nested-parent"><span>嵌套文字</span></div><button data-design-node="press-control">按下</button><span data-design-node="pointer-state"></span><span data-design-node="choice-state"></span><span data-design-node="screen-tier-state">screen-unset</span><span data-design-node="flow-tier-state">flow-unset</span><span data-design-node="global-tier-state">global-unset</span><span data-design-node="query-state"></span><a data-design-node="external" href="https://example.com">外链</a><form data-design-node="form"><input data-design-node="query" name="q"/><button type="submit">提交</button></form><div style="height:1200px">长页面</div></div>` },
  "desktop:detail": { screenId: "desktop:detail", canvasPageId: "desktop", nodeId: "detail", width: 640, height: 480, assetIds: [], diagnostics: [], html: `<div data-design-node="detail"><button data-design-node="back-home">首页</button><span data-design-node="screen-tier-state">screen-unset</span><span data-design-node="flow-tier-state">flow-unset</span><span data-design-node="global-tier-state">global-unset</span></div>` },
  "mobile:home": { screenId: "mobile:home", canvasPageId: "mobile", nodeId: "mobile-home", width: 390, height: 844, assetIds: [], diagnostics: [], html: `<div data-design-node="mobile-home">移动页面</div>` }
}
const overlays = {
  "desktop:dialog": { overlayId: "desktop:dialog", width: 320, height: 180, assetIds: [], diagnostics: [], html: `<div data-design-node="dialog"><strong>对话框内部</strong><button data-design-node="inner">打开菜单</button></div>` },
  "desktop:menu": { overlayId: "desktop:menu", width: 180, height: 100, assetIds: [], diagnostics: [], html: `<div data-design-node="menu" style="width:180px;height:100px"><button data-design-node="option">选项</button></div>` },
  "desktop:inner-menu": { overlayId: "desktop:inner-menu", width: 180, height: 100, assetIds: [], diagnostics: [], html: `<div data-design-node="inner-menu" style="width:180px;height:100px"><button data-design-node="option">内选项</button></div>` }
}

async function launchBrowser(): Promise<Browser | null> {
  const bundled = chromium.executablePath()
  const chrome = "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome"
  const candidates = [
    ...(existsSync(bundled) ? [{ executablePath: bundled }] : []),
    ...(existsSync(chrome) ? [{ channel: "chrome" as const }] : [])
  ]
  let lastError: unknown
  for (const candidate of candidates) {
    try {
      return await chromium.launch({ headless: true, ...candidate })
    } catch (error) {
      lastError = error
    }
  }
  if (lastError) console.warn(`vector-preview-runtime browser unavailable: ${String(lastError).slice(0, 180)}`)
  return null
}

beforeAll(async () => {
  const bundle = await build({ entryPoints: ["src/renderer/src/lib/vector-preview-runtime.ts"], bundle: true, platform: "browser", format: "iife", globalName: "DesignCanvasVectorPreviewRuntime", write: false, target: "es2020" })
  fixture = { browser: await launchBrowser(), page: null, script: bundle.outputFiles[0].text }
  if (fixture.browser) fixture.page = await fixture.browser.newPage({ viewport: { width: 640, height: 360 } })
})

afterAll(async () => { await fixture?.page?.close(); await fixture?.browser?.close() })

async function mount(page: Page, partial = false) {
  await page.setContent(`<style>body{margin:0}.prototype-overlay{position:fixed;inset:0}.prototype-overlay-backdrop{position:absolute;inset:0}.prototype-overlay-panel{background:white}[data-design-screen-host]{height:240px;overflow:auto;position:relative}</style><main data-design-preview-root><section data-design-screen-host></section><section data-design-overlay-host></section></main>`)
  await page.addScriptTag({ content: fixture.script })
  await page.evaluate(({ manifest, screens, overlays, partial }) => {
    const availableScreens = { ...screens } as Record<string, unknown>
    if (partial) {
      delete availableScreens["desktop:detail"]
      delete availableScreens["mobile:home"]
      window.addEventListener("message", (event) => {
        if (event.data?.type !== "__design_prototype_request_root") return
        const screen = event.data.id === "desktop:detail" ? { screenId: "desktop:detail", canvasPageId: "desktop", nodeId: "detail", width: 640, height: 480, assetIds: [], diagnostics: [], html: `<div data-design-node="detail"><button data-design-node="back-home">首页</button><span data-design-node="screen-tier-state">screen-unset</span><span data-design-node="flow-tier-state">flow-unset</span><span data-design-node="global-tier-state">global-unset</span></div>` } : undefined
        if (screen) window.postMessage({ type: "__design_prototype_mount_screen", previewInstanceId: "runtime-test", screen }, "*")
      })
    }
    // @ts-expect-error bundled global
    window.DesignCanvasVectorPreviewRuntime.installVectorPreviewRuntime(window, { manifest, screensById: availableScreens, overlaysById: overlays, previewInstanceId: "runtime-test", revision: 1 })
  }, { manifest, screens: structuredClone(screens), overlays, partial })
}

describe("vector preview runtime behavior", () => {
  it("navigates across pages, restores scroll, caps history, and resets state", async () => {
    if (!fixture.page) return
    await mount(fixture.page)
    const host = fixture.page.locator("[data-design-screen-host]")
    await host.evaluate((element) => { element.scrollTop = 160; element.dispatchEvent(new Event("scroll")) })
    await fixture.page.getByRole("button", { name: "详情" }).click()
    await fixture.page.getByRole("button", { name: "首页" }).click()
    expect(await fixture.page.locator("[data-design-node=home]").count()).toBe(1)
    expect(await host.evaluate((element) => element.scrollTop)).toBeGreaterThanOrEqual(150)
    await fixture.page.getByRole("button", { name: "移动页" }).click()
    expect(await fixture.page.locator("[data-design-node=mobile-home]").count()).toBe(1)
    await fixture.page.evaluate(() => window.postMessage({ type: "__design_prototype_command", previewInstanceId: "runtime-test", command: "reset" }, "*"))
    await fixture.page.locator("[data-design-node=home]").waitFor({ state: "attached" })
    await fixture.page.getByText("嵌套文字").click()
    await fixture.page.locator("[data-design-node=detail]").waitFor({ state: "attached" })
    await fixture.page.evaluate(() => window.postMessage({ type: "__design_prototype_command", previewInstanceId: "runtime-test", command: "reset" }, "*"))
    await fixture.page.locator("[data-design-node=home]").waitFor({ state: "attached" })
    expect(await fixture.page.locator("[data-design-node=home]").count()).toBe(1)
    await fixture.page.keyboard.press("ArrowRight")
    await fixture.page.locator("[data-design-node=detail]").waitFor({ state: "attached" })
    await fixture.page.keyboard.press("ArrowLeft")
    await fixture.page.locator("[data-design-node=home]").waitFor({ state: "attached" })
    for (let index = 0; index < 70; index++) await fixture.page.getByRole("button", { name: index % 2 === 0 ? "详情" : "首页" }).click()
    expect(Number(await fixture.page.locator("[data-design-preview-root]").getAttribute("data-prototype-history-size"))).toBeLessThanOrEqual(64)
  })

  it("keeps nested overlays, flips anchored menus, updates state, and dismisses safely", async () => {
    if (!fixture.page) return
    await mount(fixture.page)
    await fixture.page.getByRole("button", { name: "弹窗" }).click()
    await fixture.page.getByRole("button", { name: "打开菜单" }).click()
    expect(await fixture.page.locator('[data-prototype-overlay="desktop:dialog"]').count()).toBe(1)
    expect(await fixture.page.locator('[data-prototype-overlay="desktop:inner-menu"]').count()).toBe(1)
    await fixture.page.getByRole("button", { name: "内选项", exact: true }).click()
    expect(await fixture.page.locator('[data-prototype-overlay="desktop:dialog"]').count()).toBe(1)
    await fixture.page.getByRole("button", { name: "打开菜单" }).click()
    await fixture.page.getByText("对话框内部").click()
    expect(await fixture.page.locator('[data-prototype-overlay="desktop:dialog"]').count()).toBe(1)
    expect(await fixture.page.locator('[data-prototype-overlay="desktop:inner-menu"]').count()).toBe(0)
    await fixture.page.keyboard.press("Escape")
    expect(await fixture.page.locator('[data-prototype-overlay="desktop:inner-menu"]').count()).toBe(0)
    await fixture.page.keyboard.press("Escape")
    expect(await fixture.page.locator('[data-prototype-overlay="desktop:dialog"]').count()).toBe(0)
    await fixture.page.getByRole("button", { name: "菜单" }).click()
    const top = Number.parseFloat(await fixture.page.locator('[data-prototype-overlay="desktop:menu"] .prototype-overlay-panel').evaluate((element) => element.style.top))
    const anchorTop = await fixture.page.locator('[data-design-node="dropdown"]').evaluate((element) => element.getBoundingClientRect().top)
    expect(top).toBeLessThan(anchorTop)
    await fixture.page.getByRole("button", { name: "选项" }).click()
    expect(await fixture.page.locator('[data-design-node="choice-state"]').textContent()).toBe("已选择")
    await fixture.page.getByRole("button", { name: "菜单" }).click()
    await fixture.page.locator("body").click({ position: { x: 620, y: 340 } })
    expect(await fixture.page.locator('[data-prototype-overlay="desktop:menu"]').count()).toBe(0)
    await fixture.page.getByRole("button", { name: "弹窗" }).click()
    await fixture.page.locator('[data-prototype-overlay="desktop:dialog"] .prototype-overlay-backdrop').click({ position: { x: 8, y: 8 } })
    expect(await fixture.page.locator('[data-prototype-overlay="desktop:dialog"]').count()).toBe(0)
  })

  it("supports state tiers, loop protection, dynamic roots, and blocked browser escapes", async () => {
    if (!fixture.page) return
    await mount(fixture.page, true)
    await fixture.page.getByRole("button", { name: "屏幕状态" }).click()
    expect(await fixture.page.locator('[data-design-node="screen-tier-state"]').textContent()).toBe("screen")
    await fixture.page.getByRole("button", { name: "详情" }).click()
    await fixture.page.locator('[data-design-node="detail"]').waitFor({ state: "attached" })
    expect(await fixture.page.locator('[data-design-node="screen-tier-state"]').textContent()).toBe("screen-unset")
    await fixture.page.getByRole("button", { name: "首页" }).click()
    await fixture.page.locator('[data-design-node="home"]').waitFor({ state: "attached" })
    await fixture.page.getByRole("button", { name: "流程状态" }).click()
    expect(await fixture.page.locator('[data-design-node="flow-tier-state"]').textContent()).toBe("flow")
    await fixture.page.getByRole("button", { name: "详情" }).click()
    await fixture.page.locator('[data-design-node="detail"]').waitFor({ state: "attached" })
    expect(await fixture.page.locator('[data-design-node="flow-tier-state"]').textContent()).toBe("flow")
    await fixture.page.getByRole("button", { name: "首页" }).click()
    await fixture.page.locator('[data-design-node="home"]').waitFor({ state: "attached" })
    await fixture.page.getByRole("button", { name: "全局状态" }).click()
    expect(await fixture.page.locator('[data-design-node="global-tier-state"]').textContent()).toBe("global")
    const errors: string[] = []
    await fixture.page.exposeFunction("recordRuntimeError", (message: string) => errors.push(message))
    await fixture.page.evaluate(() => window.addEventListener("message", (event) => { if (event.data?.type === "__design_prototype_error") (window as unknown as { recordRuntimeError: (message: string) => void }).recordRuntimeError(event.data.message) }))
    for (let index = 0; index < 10; index++) await fixture.page.getByRole("button", { name: "重复" }).click()
    expect(errors.some((message) => message.includes("重复原型动作"))).toBe(false)
    await fixture.page.getByRole("link", { name: "外链" }).click()
    expect(await fixture.page.url()).toMatch(/^about:blank/)
    await fixture.page.locator('[data-design-node="form"]').evaluate((element) => element.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true })))
    await fixture.page.evaluate(() => window.postMessage({ type: "__design_prototype_command", previewInstanceId: "runtime-test", command: "set-flow", flowId: "secondary" }, "*"))
    await fixture.page.locator('[data-design-node="detail"]').waitFor({ state: "attached" })
    expect(await fixture.page.locator('[data-design-node="global-tier-state"]').textContent()).toBe("global")
    expect(await fixture.page.locator('[data-design-node="flow-tier-state"]').textContent()).toBe("flow-unset")
  })

  it("restores native control state, pointerdown triggers and hotspot markers", async () => {
    if (!fixture.page) return
    await mount(fixture.page)
    const press = fixture.page.locator('[data-design-node="press-control"]')
    expect(await press.getAttribute("data-prototype-interactive")).toBe("true")
    await press.dispatchEvent("pointerdown")
    expect(await fixture.page.locator('[data-design-node="pointer-state"]').textContent()).toBe("yes")
    const input = fixture.page.locator('[data-design-node="query"]')
    await input.fill("typed")
    await input.dispatchEvent("change")
    expect(await fixture.page.locator('[data-design-node="query-state"]').textContent()).toBe("typed")
    await fixture.page.evaluate(() => window.postMessage({ type: "__design_prototype_command", previewInstanceId: "runtime-test", command: "set-hotspots", enabled: true }, "*"))
    expect(await fixture.page.locator('[data-design-preview-root].prototype-hotspots').count()).toBe(1)
  })
})
