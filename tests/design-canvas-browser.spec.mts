import assert from "node:assert/strict"
import { existsSync } from "node:fs"
import { resolve } from "node:path"
import { build } from "esbuild"
import { createDesignVectorPreviewEsbuildPlugin } from "../scripts/design-vector-preview-runtime-plugin"
import { chromium, type Browser, type Page } from "playwright"
import type { WorkspaceCalls } from "./support/design-workspace-api"
import { designBrowserStyles } from "./support/design-browser-styles"
import type { CanvasThemeUpdate } from "../src/shared/design-canvas-theme"

type ThemeEvent =
  | ["attach", Omit<CanvasThemeUpdate, "sequence">]
  | ["theme", CanvasThemeUpdate]
  | ["show"]

const origin = "https://canvas-fixture.invalid"
const chromeCss = await designBrowserStyles()
const fixture = await build({
  stdin: {
    resolveDir: process.cwd(),
    loader: "tsx",
    contents: `
      import React, { useState } from "react"
      import { createRoot } from "react-dom/client"
      import { installWorkspaceApi } from "./tests/support/design-workspace-api"
      import { DesignModeEntryView } from "@/components/design/DesignModeEntryView"
      import { CanvasPixsoImportModal } from "./src/renderer/src/components/design/DesignModals"
      import { HtmlGradientEditor } from "./src/renderer/src/components/design/HtmlGradientEditor"
      import { blockDesignCanvas } from "./src/renderer/src/lib/design-canvas-visibility"
      import { initializeThemePreference, setThemePreference, setThemeModePreference } from "./src/renderer/src/lib/theme-preference"
      initializeThemePreference()
      Object.assign(window, { setThemePreference, setThemeModePreference })
      window.viewports = []
      window.themeEvents = []
      window.blockAttach = true
      window.api = {
        design: {
          sessions: {},
          listTemplates: async () => [{ path: "demo", name: "首页", previewHtml: "<p>首页</p>", previewImageDataUrl: "data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg'/%3E" }],
          listImportedTemplates: async () => [],
          canvas: {
            attach: async (value) => {
              window.themeEvents.push(["attach", value])
              if (window.blockAttach) await new Promise(resolve => { window.releaseAttach = resolve })
              return { status: "ready", attachmentId: "lease", editorEpoch: "epoch", revision: 0 }
            },
            setTheme: async (value) => {
              window.themeEvents.push(["theme", value])
              return { applied: true }
            },
            detach: async () => {},
            setViewport: async (value) => {
              if (window.failNextShow && value.visible) {
                window.failNextShow = false
                throw new Error("Test: IPC failed before applying show")
              }
              window.viewports.push(value)
              if (value.visible) window.themeEvents.push(["show"])
              return { applied: true }
            },
            getPreview: async () => Uint8Array.from(atob("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jRMsAAAAASUVORK5CYII="), (char) => char.charCodeAt(0)),
            onStatus: () => () => {}
          }
        },
        requirements: { getToken: async () => ({ success: true, token: "fixture" }) }
      }
      installWorkspaceApi()
      let releaseDrawer
      function Fixture() {
        const [modal, setModal] = useState(false)
        const [menu, setMenu] = useState(false)
        const [pixso, setPixso] = useState(false)
        const [pixsoFile, setPixsoFile] = useState(null)
        const [paintOpen, setPaintOpen] = useState(false)
        if (paintOpen) {
          return <main style={{display:"grid",gap:16,maxWidth:360,padding:16}}>
            <button onClick={() => setPaintOpen(false)}>关闭 HTML 渐变测试</button>
            <div role="group" aria-label="HTML 渐变属性">
              <HtmlGradientEditor styles={{width:200,height:100,color:"#ff0000",backgroundColor:"#ffffff",backgroundImage:"none"}}
                onChange={declarations => { window.gradientDeclarations = declarations }} />
            </div>
          </main>
        }
        return <div style={{display:"flex",flexDirection:"column",height:650}}>
          <div style={{flexShrink:0}}>
            <button onClick={() => setPaintOpen(true)}>测试 HTML 渐变</button>
            <button onClick={() => setPixso(true)}>测试 Pixso 文件选择</button>
            <button onClick={() => setModal(!modal)}>切换对话框</button>
            <button onClick={() => setMenu(!menu)}>切换菜单</button>
            <button onClick={() => { if (releaseDrawer) { releaseDrawer(); releaseDrawer = undefined }
              else releaseDrawer = blockDesignCanvas() }}>切换资源抽屉</button>
          </div>
          <DesignModeEntryView />
          <CanvasPixsoImportModal
            stage={pixsoFile ? { jobId:"pixso", fileName:pixsoFile, defaultTitle:"fixture", pages:[{ id:"a", name:"首页" }, { id:"b", name:"详情" }] } : null}
            progress={pixso ? "" : null} error="" inserting={false} committing={false}
            onFiles={files => setPixsoFile(files[0].name)}
            onCancel={() => setPixso(false)} onCommit={choice => { window.pixsoConfirmed = choice; setPixso(false); }} />
          {modal && <div role="dialog"><button onClick={() => setModal(false)}>关闭对话框</button></div>}
          {menu && <div role="menu" data-state="open">浮层菜单</div>}
        </div>
      }
      createRoot(document.getElementById("root")).render(<Fixture />)
    `
  },
  bundle: true,
  write: false,
  format: "iife",
  platform: "browser",
  jsx: "automatic",
  loader: { ".png": "dataurl", ".avif": "dataurl", ".svg": "dataurl" },
  alias: { "@": resolve("src/renderer/src") },
  define: {
    "process.env.NODE_ENV": '"test"',
    "import.meta.hot": "undefined",
    "import.meta.url": "location.href",
    "import.meta.env": JSON.stringify({ DEV: false, VITE_LEANSTAR_REVIEW_GATEWAY_URL: origin })
  },
  plugins: [createDesignVectorPreviewEsbuildPlugin()]
})
async function verifyCanvas(page: Page): Promise<void> {
  await page.route(`${origin}/**`, (route) => {
    const path = new URL(route.request().url()).pathname
    if (path === "/api/leanstar/namespaces/tree") {
      return route.fulfill({ json: { namespaceTreeList: [] } })
    }
    if (path === "/design-chrome.css") {
      return route.fulfill({ contentType: "text/css", body: chromeCss })
    }
    return path === "/app.js"
      ? route.fulfill({ contentType: "text/javascript", body: fixture.outputFiles[0].text })
      : route.fulfill({
          contentType: "text/html; charset=utf-8",
          body: '<!doctype html><link rel="stylesheet" href="/design-chrome.css"><div id="root"></div><script src="/app.js"></script>'
        })
  })
  await page.goto(origin)
  const output = page.getByRole("group", { name: "输出格式" })
  const actions = page.getByRole("group", { name: "设计开始方式" })
  const workspace = page.getByTestId("design-workspace")
  const sidebar = page.getByRole("complementary", { name: "设计侧栏" })
  const blank = sidebar.getByRole("button", { name: "新建空白画布", exact: true })
  const doubleClickBlank = async (): Promise<void> => {
    await page.evaluate(() => {
      Reflect.get(window, "workspaceCalls").pause = true
    })
    await blank.dblclick()
    await page.waitForFunction(() => !!Reflect.get(window, "workspaceCalls").resume)
    await page.evaluate(() => {
      const calls = Reflect.get(window, "workspaceCalls")
      calls.pause = false
      calls.resume()
      calls.resume = undefined
    })
  }
  const calls = (): Promise<WorkspaceCalls> =>
    page.evaluate(() => Reflect.get(window, "workspaceCalls"))
  await page.getByTestId("design-draft").waitFor()
  assert.equal(await sidebar.locator("[data-design-session-id]").count(), 0)
  assert.equal(await blank.isEnabled(), true)
  await page.getByRole("button", { name: "测试 Pixso 文件选择" }).click()
  const pixso = page.getByRole("dialog", { name: "导入 Pixso 到新画布" })
  await pixso.getByText("支持 Pixso 导出的 .zip 压缩包或 .json 文件。").waitFor()
  const [chooser] = await Promise.all([
    page.waitForEvent("filechooser"),
    pixso.getByRole("button", { name: "拖拽文件到此处，或点击选择" }).click()
  ])
  assert.equal(await chooser.element().getAttribute("accept"), ".zip,.json")
  await chooser.setFiles({
    name: "fixture.json",
    mimeType: "application/json",
    buffer: Buffer.from("[]")
  })
  await pixso.getByText("fixture.json", { exact: true }).waitFor()
  await pixso.getByText("2 个页面", { exact: true }).waitFor()
  await pixso.getByText("详情", { exact: true }).waitFor()
  const title = pixso.getByRole("textbox", { name: "设计稿名称" })
  assert.equal(await title.inputValue(), "fixture")
  await title.fill("")
  assert.equal(await pixso.getByRole("button", { name: "创建画布" }).isEnabled(), false)
  await pixso.getByRole("button", { name: "恢复默认" }).click()
  assert.equal(await title.inputValue(), "fixture")
  await title.fill("自定义导入稿")
  await pixso.getByRole("button", { name: "创建画布" }).click()
  assert.deepEqual(await page.evaluate(() => Reflect.get(window, "pixsoConfirmed")), {
    title: "自定义导入稿"
  })
  await pixso.waitFor({ state: "hidden" })
  await page.getByRole("button", { name: "测试 HTML 渐变", exact: true }).click()
  const gradient = page.getByRole("group", { name: "HTML 渐变属性" })
  assert.equal(await page.getByRole("button", { name: "进入设计", exact: true }).count(), 0)
  await gradient.getByLabel("颜色目标").selectOption("text")
  await gradient.getByLabel("类型").selectOption("GRADIENT_LINEAR")
  await gradient.getByRole("button", { name: "添加色标" }).click()
  await gradient.getByLabel("渐变角度").fill("45")
  const declarations = await page.evaluate(() => Reflect.get(window, "gradientDeclarations"))
  assert.match(declarations["background-image"], /^linear-gradient\(45deg,/)
  assert.equal(declarations["-webkit-background-clip"], "text")
  assert.equal(declarations["-webkit-text-fill-color"], "transparent")
  assert.equal(await gradient.getByRole("button", { name: /删除色标/ }).count(), 3)
  await page.getByRole("button", { name: "关闭 HTML 渐变测试", exact: true }).click()
  await gradient.waitFor({ state: "detached" })
  await actions.getByRole("button", { name: "选择模板" }).click()
  const picker = page.getByRole("dialog", { name: "关联页面模板" })
  await picker.getByRole("button", { name: "选择首页模板预览" }).click()
  await picker.getByRole("button", { name: "关联此模板" }).click()
  await actions.getByRole("button", { name: "更换模板" }).waitFor()
  assert.equal(await output.getByRole("button", { name: "矢量图" }).isDisabled(), true)
  assert.equal(await blank.isEnabled(), true, "a template constraint must not gate manual drawing")
  assert.deepEqual((await calls()).creates, [])
  await doubleClickBlank()
  const host = page
    .getByTestId("design-canvas-host")
    .and(page.locator(".design-chrome-canvas-preview"))
  await host.waitFor()
  const assertLightBackdrop = async (): Promise<void> => {
    assert.equal(
      await host.evaluate((element) => getComputedStyle(element).backgroundColor),
      "rgb(245, 245, 245)"
    )
  }
  assert.equal((await calls()).creates.length, 1)
  assert.equal(await workspace.getAttribute("data-layout"), "canvas")
  assert.equal(await workspace.getByRole("separator").count(), 0)
  assert.equal(await workspace.locator("textarea").count(), 0)
  const waitVisible = async (visible: boolean): Promise<void> => {
    await page.waitForFunction(
      (desired) =>
        (window as unknown as { viewports: Array<{ visible: boolean }> }).viewports.at(-1)
          ?.visible === desired,
      visible
    )
  }
  const themeEvents = (): Promise<ThemeEvent[]> =>
    page.evaluate(() => Reflect.get(window, "themeEvents"))
  await page.waitForFunction(() => typeof Reflect.get(window, "releaseAttach") === "function")
  await assertLightBackdrop()
  await page.evaluate(() => {
    Reflect.get(window, "setThemePreference")("codex-dark")
    Reflect.get(window, "setThemePreference")("ayu-dark")
  })
  await assertLightBackdrop()
  assert.deepEqual(
    (await themeEvents()).map(([event]) => event),
    ["attach"]
  )
  await page.evaluate(() => {
    Reflect.set(window, "blockAttach", false)
    Reflect.get(window, "releaseAttach")()
  })
  await waitVisible(true)
  const opening = await themeEvents()
  assert.deepEqual(
    opening.map(([event]) => event),
    ["attach", "theme", "show"]
  )
  assert.equal(opening[0][0], "attach")
  assert.equal(opening[1][0], "theme")
  assert.equal(opening[0][1].theme.colorScheme, "light")
  assert.equal(opening[1][1].theme.tokens.background, "#10141c")
  await page.getByRole("button", { name: "切换对话框" }).click()
  await waitVisible(false)
  assert.equal(await host.getAttribute("data-occluded"), "true")
  await assertLightBackdrop()
  await page.emulateMedia({ colorScheme: "light" })
  await page.evaluate(() => {
    Reflect.get(window, "setThemePreference")("catppuccin-light")
    Reflect.get(window, "setThemeModePreference")("system")
  })
  await assertLightBackdrop()
  await page.emulateMedia({ colorScheme: "dark" })
  await page.waitForFunction(
    () => Reflect.get(window, "themeEvents").at(-1)?.[1]?.theme.colorScheme === "dark"
  )
  await assertLightBackdrop()
  assert.deepEqual(
    (await themeEvents()).flatMap(([event, update]) =>
      event === "theme" ? [update.sequence] : []
    ),
    [1, 2, 3]
  )
  await page.getByRole("button", { name: "切换菜单" }).click()
  await page.getByRole("button", { name: "切换资源抽屉" }).click()
  await page.getByRole("button", { name: "关闭对话框" }).click()
  assert.equal(await host.getAttribute("data-occluded"), "true")
  await page.getByRole("button", { name: "切换菜单" }).click()
  assert.equal(await host.getAttribute("data-occluded"), "true")
  await page.evaluate(() => {
    Object.assign(window, { failNextShow: true })
  })
  await page.getByRole("button", { name: "切换资源抽屉" }).click()
  await waitVisible(true)
  const toggle = page.getByRole("button", { name: "AI 对话", exact: true })
  assert.equal(await toggle.getAttribute("aria-expanded"), "false")
  const originalHost = await host.elementHandle()
  await toggle.click()
  const composer = workspace.locator("textarea")
  await composer.fill("只改按钮")
  await workspace.getByRole("button", { name: "添加附件", exact: true }).click()
  const attachment = workspace.getByText("brief.md", { exact: true })
  await attachment.waitFor()
  const divider = workspace.getByRole("separator", { name: "调整对话与页面宽度" })
  await divider.press("ArrowRight")
  const width = await divider.getAttribute("aria-valuenow")
  const shield = workspace.getByTestId("design-resize-shield")
  await divider.hover()
  await page.mouse.down()
  await shield.waitFor()
  // The divider holds pointer capture, so collapse via the keyboard during the drag.
  await toggle.press("Enter")
  await shield.waitFor({ state: "detached" })
  await page.mouse.up()
  assert.equal(await workspace.getAttribute("data-layout"), "canvas")
  assert.equal(await composer.count(), 0)
  await toggle.click()
  assert.equal(await toggle.getAttribute("aria-expanded"), "true")
  assert.equal(await workspace.getAttribute("data-layout"), "split")
  assert.equal(await composer.inputValue(), "只改按钮")
  await attachment.waitFor()
  assert.equal(await shield.count(), 0)
  assert.equal(await divider.getAttribute("aria-valuenow"), width)
  assert.ok(
    await originalHost.evaluate(
      (el) => el === document.querySelector('[data-testid="design-canvas-host"]')
    )
  )
  assert.equal((await themeEvents()).filter(([event]) => event === "attach").length, 1)
  await sidebar.getByRole("button", { name: "新建设计", exact: true }).click()
  await page.getByTestId("design-draft").waitFor()
  await output.getByRole("button", { name: "矢量图" }).click()
  await doubleClickBlank()
  await host.waitFor()
  assert.equal(await workspace.getAttribute("data-layout"), "canvas")
  assert.equal((await calls()).creates.length, 2)
  assert.equal((await calls()).prompts, 0)
  assert.equal((await calls()).runs, 0)
  assert.equal(await sidebar.locator("[data-design-session-id]").count(), 2)
  assert.equal(await sidebar.locator("img, canvas, iframe").count(), 0)
  await sidebar.getByTitle("空白画布 1", { exact: true }).click()
  await composer.waitFor()
  assert.equal(await composer.inputValue(), "只改按钮")
  await attachment.waitFor()
}

let browser: Browser | undefined
try {
  const chrome = "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome"
  browser = await chromium.launch({
    headless: true,
    executablePath:
      process.env.CHROMIUM_EXECUTABLE_PATH || (existsSync(chrome) ? chrome : undefined)
  })
  const page = await browser.newPage({ viewport: { width: 1440, height: 900 } })
  page.on("dialog", (dialog) => {
    assert.match(dialog.message(), /确认替换草稿/)
    void dialog.accept()
  })
  const pageFailure = Promise.withResolvers<never>()
  const onPageError = (error: Error): void => {
    pageFailure.reject(
      new Error("Uncaught canvas fixture error: " + error.message, { cause: error })
    )
  }
  page.on("pageerror", onPageError)
  try {
    await Promise.race([pageFailure.promise, verifyCanvas(page)])
  } finally {
    page.off("pageerror", onPageError)
  }
  console.log("PASS zero-model canvas creation, chat retention, sidebar and native-view occlusion")
} finally {
  await browser?.close()
}
