import assert from "node:assert/strict"
import { existsSync, readFileSync } from "node:fs"
import { resolve } from "node:path"
import { build } from "esbuild"
import { chromium, type Browser, type Page } from "playwright"
import type { CanvasThemeUpdate } from "../src/shared/design-canvas-theme"

type ThemeEvent = ["attach", Omit<CanvasThemeUpdate, "sequence">] | ["theme", CanvasThemeUpdate] | ["show"]

const origin = "https://canvas-fixture.invalid"
const chromeCss = readFileSync("src/renderer/src/components/design/design-chrome.css", "utf8")
const fixture = await build({
  stdin: {
    resolveDir: process.cwd(),
    loader: "tsx",
    contents: `
      import React, { useState } from "react"
      import { createRoot } from "react-dom/client"
      import { DesignCreationPage } from "./src/renderer/src/components/design/DesignCreationPage"
      import { CanvasPixsoImportModal } from "./src/renderer/src/components/design/DesignModals"
      import { HtmlGradientEditor } from "./src/renderer/src/components/design/HtmlGradientEditor"
      import { DesignGallery } from "./src/renderer/src/components/design/DesignGallery"
      import { DesignWorkspaceLayout } from "./src/renderer/src/components/design/DesignWorkspaceLayout"
      import { DesignCanvasHost } from "./src/renderer/src/components/design/DesignCanvasHost"
      import { blockDesignCanvas } from "./src/renderer/src/lib/design-canvas-visibility"
      import { initializeThemePreference, setThemePreference, setThemeModePreference } from "./src/renderer/src/lib/theme-preference"
      initializeThemePreference()
      Object.assign(window, { setThemePreference, setThemeModePreference })
      window.viewports = []
      window.themeEvents = []
      window.blockAttach = true
      window.api = {
        file: { select: async () => ({ error: "无法读取测试需求文件" }) },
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
      let releaseDrawer
      function Fixture() {
        const [screen, setScreen] = useState("create")
        const [importing, setImporting] = useState(null)
        const [session, setSession] = useState(null)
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
          {screen === "create" && <button style={{alignSelf:"flex-start",flexShrink:0}}
            onClick={() => setPaintOpen(true)}>测试 HTML 渐变</button>}
          {screen === "create" && <DesignCreationPage
            onBack={() => setScreen("gallery")} onEnterDesign={(selection) => { window.creationSelection = selection }}
            workspaceParentPath="/local" workspaceLoading={false} onSelectWorkspace={() => {}}
            designSystemGroups={[]} selectedDesignSystemId={null} onDesignSystemChange={() => {}}
            onOpenSystemLibrary={() => {}} importingSource={importing}
            onImportUrl={(...args) => { window.importArgs = args; setImporting("url") }}
            onImportHtml={() => {}} onImportPrototypeZip={() => setPixso(true)}
            onImportFig={() => setModal(true)}
            onCreateCanvas={() => {
              setSession({ id:"ds_canvas_fixture", kind:"canvas", title:"本地组件", createdAt:1, updatedAt:1,
                canvas:{ source:"blank", revision:1, previewRevision:1 } })
              setScreen("canvas")
            }} />}
          {importing && <button onClick={() => setImporting(null)}>取消模拟导入</button>}
          {screen === "gallery" && <DesignGallery sessionIndex={session ? [session] : []}
            onOpen={() => setScreen("canvas")} onNew={() => setScreen("create")} onDelete={() => {}}
            workspaceParentPath="/local" workspaceLoading={false} onSelectWorkspace={() => {}} onManageSystems={() => {}} />}
          {screen === "canvas" && <>
            <div>
              <button onClick={() => setScreen("gallery")}>返回画廊</button>
              <button onClick={() => setModal(!modal)}>切换对话框</button>
              <button onClick={() => setMenu(!menu)}>切换菜单</button>
              <button onClick={() => { if (releaseDrawer) { releaseDrawer(); releaseDrawer = undefined }
                else releaseDrawer = blockDesignCanvas() }}>切换资源抽屉</button>
            </div>
            <DesignWorkspaceLayout canvasOnly showPreview>
              <div>HTML 对话夹具</div>
              <DesignCanvasHost active sessionId={session.id} previewRevision={session.canvas.previewRevision} />
            </DesignWorkspaceLayout>
          </>}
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
  alias: { "@": resolve("src/renderer/src") },
  define: {
    "process.env.NODE_ENV": '"test"',
    "import.meta.env": JSON.stringify({ DEV: false, VITE_LEANSTAR_REVIEW_GATEWAY_URL: origin })
  }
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
  const advanced = page.getByRole("button", { name: "高级设置" })
  const fresh = page.getByRole("radio", { name: "纯新增" })
  const incremental = page.getByRole("radio", { name: "增量设计" })
  const enter = page.getByRole("button", { name: "进入设计", exact: true })
  assert.equal(await fresh.isChecked(), true)
  assert.equal(await advanced.getAttribute("aria-expanded"), "false")
  assert.equal(await output.count(), 0)
  assert.equal(await page.getByRole("button", { name: /从网页导入/ }).count(), 0)
  await enter.click()
  const initial = await page.evaluate(() => Reflect.get(window, "creationSelection"))
  assert.equal(initial.outputMode, "html")
  assert.equal(initial.template.mode, "none")
  assert.equal(initial.requirement.mode, "none")
  await advanced.press("Space")
  assert.equal(await advanced.getAttribute("aria-expanded"), "true")
  await output.getByRole("button", { name: "矢量图" }).click()
  assert.equal(
    await output.getByRole("button", { name: "矢量图" }).getAttribute("aria-pressed"),
    "true"
  )
  await page.getByRole("button", { name: "进入设计", exact: true }).click()
  assert.equal(
    await page.evaluate(() => Reflect.get(window, "creationSelection").outputMode),
    "vector"
  )
  await page.getByRole("button", { name: "选择模板", exact: true }).click()
  await page.getByRole("button", { name: "选择首页模板预览" }).click()
  assert.equal(await output.getByRole("button", { name: "矢量图" }).isDisabled(), true)
  await enter.click()
  assert.equal(
    await page.evaluate(() => Reflect.get(window, "creationSelection").outputMode),
    "html"
  )
  await page.getByRole("button", { name: "不选模板" }).click()
  assert.equal(
    await output.getByRole("button", { name: "矢量图" }).getAttribute("aria-pressed"),
    "true"
  )
  await output.getByRole("button", { name: "HTML" }).click()
  await page.getByRole("button", { name: "进入设计", exact: true }).click()
  assert.equal(
    await page.evaluate(() => Reflect.get(window, "creationSelection").outputMode),
    "html"
  )
  await page.getByRole("button", { name: "上传需求文件" }).click()
  await page.getByRole("button", { name: "选择文件", exact: true }).click()
  await advanced.click()
  await page.getByRole("alert").filter({ hasText: "无法读取测试需求文件" }).waitFor()
  await advanced.click()
  await page.getByRole("button", { name: "不绑定需求" }).click()
  await page.getByRole("button", { name: "上传模板" }).click()
  await advanced.press("Enter")
  assert.equal(await enter.isDisabled(), true)
  assert.equal(await page.getByRole("button", { name: "新建空白画布" }).isEnabled(), true)
  await page.getByRole("alert").filter({ hasText: "选择模板" }).waitFor()
  await fresh.press("ArrowRight")
  assert.equal(await incremental.isChecked(), true)
  assert.equal(await page.getByRole("alert").count(), 0)
  assert.equal(await page.getByRole("button", { name: /从设计历史继续/ }).count(), 0)
  assert.equal(await enter.count(), 0)
  const web = page.getByRole("button", { name: /从网页导入/ })
  await web.click()
  assert.deepEqual(await page.evaluate(() => Reflect.get(window, "importArgs")), [])
  assert.equal(await web.getAttribute("aria-busy"), "true")
  const back = page.getByRole("button", { name: "返回设计历史" })
  assert.equal(await back.isDisabled(), true)
  assert.equal(await fresh.isDisabled(), true)
  assert.equal(await page.getByRole("button", { name: /导入 HTML/ }).isDisabled(), true)
  await page.getByRole("button", { name: "取消模拟导入" }).click()
  assert.equal(await back.isEnabled(), true)
  await incremental.press("ArrowLeft")
  assert.equal(await enter.isDisabled(), true)
  assert.equal(await advanced.getAttribute("aria-expanded"), "false")
  await incremental.check()
  await page.getByRole("button", { name: /原型压缩包/ }).click()
  const pixso = page.getByRole("dialog", { name: "导入 Pixso 到新画布" })
  await pixso.getByText("支持 Pixso 导出的 .zip 压缩包或 .json 文件。").waitFor()
  const [chooser] = await Promise.all([
    page.waitForEvent("filechooser"),
    pixso.getByRole("button", { name: "拖拽文件到此处，或点击选择" }).click()
  ])
  assert.equal(await chooser.element().getAttribute("accept"), ".zip,.json")
  await chooser.setFiles({ name: "fixture.json", mimeType: "application/json", buffer: Buffer.from("[]") })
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
  assert.deepEqual(await page.evaluate(() => Reflect.get(window, "pixsoConfirmed")), { title: "自定义导入稿" })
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
  await incremental.check()
  await page.getByRole("button", { name: /导入 .fig 到画布/ }).click()
  await page.getByRole("dialog").waitFor()
  await page.getByRole("button", { name: "关闭对话框" }).click()
  await fresh.check()
  await page.getByRole("button", { name: /新建空白画布/ }).click()
  const host = page.getByTestId("design-canvas-host").and(page.locator(".design-chrome-canvas-preview"))
  await host.waitFor()
  const assertLightBackdrop = async (): Promise<void> => {
    assert.equal(
      await host.evaluate((element) => getComputedStyle(element).backgroundColor),
      "rgb(245, 245, 245)"
    )
  }
  assert.equal(await page.getByText("HTML 对话夹具").count(), 0)
  const waitVisible = async (visible: boolean): Promise<void> => {
    await page.waitForFunction(
      (desired) =>
        (window as unknown as { viewports: Array<{ visible: boolean }> }).viewports.at(-1)
          ?.visible === desired,
      visible
    )
  }
  const themeEvents = (): Promise<ThemeEvent[]> => page.evaluate(() => Reflect.get(window, "themeEvents"))
  await page.waitForFunction(() => typeof Reflect.get(window, "releaseAttach") === "function")
  await assertLightBackdrop()
  await page.evaluate(() => {
    Reflect.get(window, "setThemePreference")("codex-dark")
    Reflect.get(window, "setThemePreference")("ayu-dark")
  })
  await assertLightBackdrop()
  assert.deepEqual((await themeEvents()).map(([event]) => event), ["attach"])
  await page.evaluate(() => {
    Reflect.set(window, "blockAttach", false)
    Reflect.get(window, "releaseAttach")()
  })
  await waitVisible(true)
  const opening = await themeEvents()
  assert.deepEqual(opening.map(([event]) => event), ["attach", "theme", "show"])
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
  await page.waitForFunction(() => Reflect.get(window, "themeEvents").at(-1)?.[1]?.theme.colorScheme === "dark")
  await assertLightBackdrop()
  assert.deepEqual((await themeEvents()).flatMap(([event, update]) => event === "theme" ? [update.sequence] : []), [1, 2, 3])
  await page.getByRole("button", { name: "切换菜单" }).click()
  await page.getByRole("button", { name: "切换资源抽屉" }).click()
  await page.getByRole("button", { name: "关闭对话框" }).click()
  assert.equal(await host.getAttribute("data-occluded"), "true")
  await page.getByRole("button", { name: "切换菜单" }).click()
  assert.equal(await host.getAttribute("data-occluded"), "true")
  await page.evaluate(() => { Object.assign(window, { failNextShow: true }) })
  await page.getByRole("button", { name: "切换资源抽屉" }).click()
  await waitVisible(true)
  await page.getByRole("button", { name: "返回画廊" }).click()
  await page.getByRole("img", { name: "矢量画布预览" }).waitFor()
  assert.ok(await page.getByText("矢量画布", { exact: true }).count())
  await page.getByText("本地组件", { exact: true }).click()
  await host.waitFor()
}

let browser: Browser | undefined
try {
  const chrome = "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome"
  browser = await chromium.launch({
    headless: true,
    executablePath:
      process.env.CHROMIUM_EXECUTABLE_PATH || (existsSync(chrome) ? chrome : undefined)
  })
  const page = await browser.newPage()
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
  console.log("Wave 1 Chromium canvas creation, Gallery and occlusion passed")
} finally {
  await browser?.close()
}
