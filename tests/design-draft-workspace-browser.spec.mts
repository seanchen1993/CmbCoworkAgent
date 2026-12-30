import assert from "node:assert/strict"
import { resolve } from "node:path"
import { build } from "esbuild"
import { createDesignVectorPreviewEsbuildPlugin } from "../scripts/design-vector-preview-runtime-plugin"
import type { WorkspaceCalls } from "./support/design-workspace-api"
import { chromium, type Locator } from "playwright"
import { designBrowserStyles } from "./support/design-browser-styles"

const DESIGN_GUIDE_URL = "https://doc.cmbchina.com/f/v?id=z0b68F"
const css = await designBrowserStyles()
const bundle = await build({
  stdin: {
    resolveDir: process.cwd(),
    loader: "tsx",
    contents: `
      import { createRoot } from "react-dom/client"
      import { useState } from "react"
      import { installWorkspaceApi } from "./tests/support/design-workspace-api"
      import { useDesignWorkspaceController } from "@/components/design/use-design-workspace-controller"
      import { ThreadSearchDialog } from "@/components/search/ThreadSearchDialog"
      import { DesignModeEntryView } from "@/components/design/DesignModeEntryView"
      import { ProductModeView } from "@/components/requirement/ProductModeView"
      import { activateDesignMode, openProductRequirementHistory } from "@/components/requirement/useProductModeController"
      import { useAppStore } from "@/lib/store"
      installWorkspaceApi()
      window.designGuideUrls = []
      window.electron = {
        ...window.electron,
        openExternal: async (url) => window.designGuideUrls.push(url)
      }
      window.openProductMode = openProductRequirementHistory
      window.api.design.listSystems = async () => [{ id: "brand", name: "品牌规范", path: "/brand" }]
      window.api.models.list = async () => [{ id: "builtin:test", name: "测试模型", model: "test", available: true }]
      activateDesignMode()
      function Fixture() {
        const mainView = useAppStore(s => s.mainView)
        const sidebarCollapsed = useAppStore(s => s.sidebarCollapsed)
        const [width, setWidth] = useState(280)
        const focus = useDesignWorkspaceController(s => s.focusDesignSearch)
        const setSidebarWidth = (next) => setWidth(Math.max(220, Math.min(400, next)))
        return <div className="flex h-screen flex-col">
          <div className="flex h-9 items-center">
            <button type="button" aria-label={sidebarCollapsed ? "展开设计侧栏" : "折叠设计侧栏"} onClick={() => useAppStore.getState().setSidebarCollapsed(!sidebarCollapsed)}>{sidebarCollapsed ? "展开设计侧栏" : "折叠设计侧栏"}</button>
            <button type="button" aria-label="搜索设计" onClick={focus}>搜索设计</button>
          </div>
          <ThreadSearchDialog activateChat={() => {}} focusDesignSearch={mainView === "design" ? focus : undefined} />
          {mainView === "product"
            ? <ProductModeView sidebarWidth={width} sidebarCollapsed={sidebarCollapsed} onSidebarWidthChange={setSidebarWidth} />
            : <DesignModeEntryView sidebarWidth={width} sidebarCollapsed={sidebarCollapsed} onSidebarWidthChange={setSidebarWidth} />}
        </div>
      }
      createRoot(document.getElementById("root")).render(<Fixture />)
    `
  },
  bundle: true,
  write: false,
  platform: "browser",
  format: "iife",
  jsx: "automatic",
  loader: { ".png": "dataurl", ".avif": "dataurl", ".svg": "dataurl" },
  alias: { "@": resolve("src/renderer/src") },
  define: {
    "process.env.NODE_ENV": '"test"',
    "import.meta.hot": "undefined",
    "import.meta.env": JSON.stringify({ VITE_DESIGN_GUIDE_URL: DESIGN_GUIDE_URL }),
    "import.meta.url": "location.href"
  },
  plugins: [
    createDesignVectorPreviewEsbuildPlugin(),
    {
      name: "non-design-boundaries",
      setup(builder) {
        // This fixture has no active chat. Keep the real shortcut and modal handling in the dialog.
        builder.onResolve({ filter: /\/lib\/thread-context$/ }, (args) =>
          args.importer.endsWith("/ThreadSearchDialog.tsx") ||
          args.importer.endsWith("/ProductModeNavigation.tsx") ||
          args.importer.endsWith("/ThreadSidebar.tsx")
            ? { path: "inactive-thread", namespace: "fixture" }
            : undefined
        )
        builder.onLoad({ filter: /^inactive-thread$/, namespace: "fixture" }, () => ({
          contents: [
            "export const useThreadStateSelector = () => null",
            "export const useThreadContext = () => ({ cleanupThread: () => {} })",
            "export const useThreadStateSummaries = () => ({})",
            "export const useAllStreamLoadingStates = () => ({})"
          ].join("\n")
        }))
        builder.onLoad({ filter: /\/use-requirement-sidebar\.ts$/, }, () => ({
          contents: "export const useRequirementSidebar = () => ({ directory: { setVisible: () => {} }, view: { rows: [] } })",
          loader: "tsx"
        }))
        builder.onLoad({ filter: /\/RequirementEntryView\.tsx$/ }, () => ({
          contents: "export const RequirementEntryView = () => <div>需求列表夹具</div>",
          loader: "tsx"
        }))
      }
    }
  ]
})
const browser = await chromium.launch({
  headless: true,
  executablePath: process.env.CHROMIUM_EXECUTABLE_PATH || undefined
})
try {
  const page = await browser.newPage({ viewport: { width: 1440, height: 950 } })
  page.setDefaultTimeout(10000)
  const errors: string[] = []
  page.on("pageerror", (error) => errors.push(error.message))
  await page.route("https://draft.test/**", (route) => {
    const path = new URL(route.request().url()).pathname
    if (path === "/app.js")
      return route.fulfill({ contentType: "text/javascript", body: bundle.outputFiles[0].text })
    if (path === "/app.css") return route.fulfill({ contentType: "text/css", body: css })
    return route.fulfill({
      contentType: "text/html",
      body: '<!doctype html><meta charset="utf-8"><link rel="stylesheet" href="/app.css"><div id="root"></div><script src="/app.js"></script>'
    })
  })
  await page.goto("https://draft.test/")
  const button = (name: string): Locator => page.getByRole("button", { name, exact: true })
  const draft = page.getByTestId("design-draft")
  const input = draft.locator("textarea")
  const workspace = page.getByTestId("design-workspace")
  const side = page.getByRole("complementary", { name: "设计侧栏" })
  const resize = page.getByRole("separator", { name: "调整设计侧栏宽度" })
  const search = side.getByRole("searchbox")
  const host = page.getByTestId("design-canvas-host")
  const blank = side.getByRole("button", { name: "新建空白画布", exact: true })
  const calls = (): Promise<WorkspaceCalls> =>
    page.evaluate(() => Reflect.get(window, "workspaceCalls"))
  const ensureFocus = async (): Promise<void> => {
    await search.waitFor()
    await page.waitForFunction(
      () => document.activeElement?.getAttribute("aria-label") === "搜索设计"
    )
  }
  const collapse = button("折叠设计侧栏")
  await collapse.waitFor()
  await collapse.click()
  await side.waitFor({ state: "hidden" })
  assert.equal(await button("设计模式操作手册").isVisible(), false)
  await button("展开设计侧栏").waitFor()
  assert.equal(
    await page.evaluate(() => document.activeElement?.getAttribute("aria-label")),
    "展开设计侧栏"
  )
  await button("展开设计侧栏").click()
  await draft.waitFor()
  const guide = button("设计模式操作手册")
  await guide.waitFor()
  await guide.click()
  assert.deepEqual(await page.evaluate(() => Reflect.get(window, "designGuideUrls")), [DESIGN_GUIDE_URL])
  await guide.focus()
  await page.keyboard.press("Shift+Tab")
  await page.keyboard.press("Tab")
  assert.equal(await guide.evaluate((element) => element === document.activeElement), true)
  await page.keyboard.press("Enter")
  assert.deepEqual(await page.evaluate(() => Reflect.get(window, "designGuideUrls")), [DESIGN_GUIDE_URL, DESIGN_GUIDE_URL])
  const draftHeader = page.locator("header").first()
  assert.equal(await draftHeader.getByRole("button", { name: "导入", exact: true }).count(), 0)
  assert.equal(await draftHeader.getByRole("button", { name: "设计资源", exact: true }).count(), 0)
  assert.equal(await draftHeader.getByRole("button", { name: "设计系统库", exact: true }).count(), 0)
  await page.getByRole("button", { name: "设计设置", exact: true }).click()
  assert.equal(await page.getByRole("radio").count(), 0)
  assert.equal(await page.getByText("设计方式", { exact: true }).count(), 0)
  await page.keyboard.press("Escape")
  assert.equal((await side.boundingBox())?.width, 280)
  const toolbar = side.getByRole("group", { name: "设计操作" })
  const firstSession = side.locator("[data-design-session-id]").first()
  const firstSessionY = (await firstSession.count()) > 0 ? (await firstSession.boundingBox())?.y : undefined
  const newDesign = toolbar.getByRole("button", { name: "新建设计", exact: true })
  const checkWidths = async (): Promise<void> => {
    for (const [key, width] of [
      ["End", 400],
      ["Home", 220],
      ["Enter", 280]
    ] as const) {
      await resize.press(key)
      assert.equal((await side.boundingBox())?.width, width)
      assert.equal((await toolbar.boundingBox())?.height, 68)
      if ((await newDesign.count()) > 0) {
        const newDesignBox = await newDesign.boundingBox()
        const blankBox = await blank.boundingBox()
        assert.equal(blankBox?.x, newDesignBox?.x)
        assert.equal(blankBox?.y, (newDesignBox?.y ?? 0) + 36)
      }
      assert.ok(
        await side.evaluate((element) =>
          [
            element,
            ...element.querySelectorAll<HTMLElement>(
              ':scope > div, [aria-label="设计操作"], [data-design-session-id], [data-design-row]'
            )
          ].every((node) => node.scrollWidth <= node.clientWidth + 1)
        ),
        "sidebar overflow at " + width
      )
      if (firstSessionY !== undefined) {
        assert.equal((await firstSession.boundingBox())?.y, firstSessionY)
      }
      assert.ok(
        await side.locator("[data-design-row]").evaluateAll((rows) =>
          rows.every((row) => {
            const height = row.getBoundingClientRect().height
            return height >= 32 && height <= 36
          })
        )
      )
    }
  }
  await checkWidths()
  for (const shortcut of ["Control+Shift+f", "Meta+Shift+f", ""]) {
    await button("折叠设计侧栏").click()
    await side.waitFor({ state: "hidden" })
    await resize.waitFor({ state: "hidden" })
    if (shortcut) await page.keyboard.press(shortcut)
    else await button("搜索设计").click()
    await ensureFocus()
  }
  await resize.press("ArrowRight")
  await button("折叠设计侧栏").click()
  await button("展开设计侧栏").click()
  assert.equal((await side.boundingBox())?.width, 300)
  await input.fill("保留我的草稿")
  await button("添加附件").click()
  const file = draft.getByText("brief.md", { exact: true })
  await file.waitFor()
  await button("矢量图").click()
  assert.equal(await input.inputValue(), "保留我的草稿")
  await file.waitFor()
  const modeSelect = page.getByRole("combobox", { name: "工作模式", exact: true })
  await modeSelect.click()
  await page.getByRole("option", { name: "产品模式", exact: true }).click()
  await button("创建草稿需求").waitFor()
  assert.equal(await side.count(), 0)
  await page.getByRole("combobox", { name: "工作模式", exact: true }).click()
  await page.getByRole("option", { name: "设计模式", exact: true }).click()
  await file.waitFor()
  assert.equal((await side.boundingBox())?.width, 300)
  assert.equal(await input.inputValue(), "保留我的草稿")
  assert.equal(await button("矢量图").getAttribute("aria-pressed"), "true")
  await button("HTML / ZIP 转画板").click()
  const staged = page.getByRole("dialog", { name: "确认导入 HTML / ZIP" })
  assert.equal(await staged.getByRole("radio", { name: "转为矢量画布" }).isChecked(), true)
  await page.keyboard.press("Control+Shift+f")
  assert.equal(await search.evaluate((el) => document.activeElement === el), false)
  // The native modal covers the mode selector. Trigger the same guarded product-mode intent.
  await page.evaluate(() => {
    void Reflect.get(window, "openProductMode")()
  })
  await button("继续导入").click()
  await staged.waitFor()
  assert.equal((await calls()).cancelled, 0)
  await page.evaluate(() => {
    void Reflect.get(window, "openProductMode")()
  })
  await button("取消导入并离开").click()
  await button("创建草稿需求").waitFor()
  assert.equal((await calls()).cancelled, 1)
  await page.getByRole("combobox", { name: "工作模式", exact: true }).click()
  await page.getByRole("option", { name: "设计模式", exact: true }).click()
  await file.waitFor()
  assert.equal((await calls()).prompts, 0)
  assert.deepEqual((await calls()).creates, [])
  assert.equal(await side.locator("[data-design-session-id]").count(), 0)

  await page.evaluate(() => {
    Reflect.get(window, "workspaceCalls").fail = true
  })
  await blank.click()
  await page.getByText(/创建画布失败/).waitFor()
  await file.waitFor()
  assert.equal(await input.inputValue(), "保留我的草稿")
  await page.evaluate(() => {
    Reflect.get(window, "workspaceCalls").fail = false
  })
  await blank.click()
  await host.waitFor()
  const created = (await calls()).creates
  assert.equal(created.length, 2)
  assert.equal(created[0].requestId, created[1].requestId)
  assert.equal(created[1].groupId, undefined)
  const banner = page
    .getByRole("status")
    .filter({ hasText: "已打开空白画布，未发送的内容已保留在草稿中" })
  await banner.waitFor()
  assert.ok(
    await banner.evaluate((el) => {
      const layout = el.parentElement!.querySelector('[data-testid="design-workspace"]')!
      const header = el.parentElement!.querySelector("header")!
      return (
        ["static", "relative"].includes(getComputedStyle(el).position) &&
        header.getBoundingClientRect().bottom <= el.getBoundingClientRect().top &&
        el.getBoundingClientRect().bottom <= layout.getBoundingClientRect().top &&
        layout.getBoundingClientRect().height > 0
      )
    })
  )
  assert.equal(await workspace.getAttribute("data-layout"), "canvas")
  await button("折叠设计侧栏").click()
  await page.keyboard.press("Control+Shift+f")
  await ensureFocus()
  await host.waitFor()
  await page.evaluate(() => {
    Reflect.get(window, "workspaceCalls").failFlush = true
  })
  await button("返回草稿").click()
  await page.getByText(/编辑尚未保存.*画布保存失败/).waitFor()
  await host.waitFor()
  await page.evaluate(() => {
    Reflect.get(window, "workspaceCalls").failFlush = false
  })
  await button("返回草稿").click()
  await file.waitFor()
  assert.equal(await input.inputValue(), "保留我的草稿")
  assert.equal(await button("矢量图").getAttribute("aria-pressed"), "true")

  const createGroup = async (title: string): Promise<Locator> => {
    await side.waitFor()
    await button("新建分组").waitFor()
    await button("新建分组").click()
    await page.getByLabel("名称", { exact: true }).fill(title)
    await button("保存").click()
    const groupRow = side
      .locator("[data-design-group-id]")
      .filter({ has: page.getByTitle(title, { exact: true }) })
    await groupRow.waitFor()
    await groupRow.getByTitle(title, { exact: true }).click()
    await workspace.getByRole("heading", { name: title }).waitFor()
    await workspace.getByText("分组中暂无设计").waitFor()
    return groupRow
  }
  const other = await createGroup("另一个分组")
  const parent = await createGroup("产品工作台")
  const groupId = await parent.getAttribute("data-design-group-id")
  await button("折叠设计侧栏").click()
  await side.waitFor({ state: "hidden" })
  await resize.waitFor({ state: "hidden" })
  await button("展开设计侧栏").click()
  await side.waitFor()
  await workspace.getByRole("heading", { name: "产品工作台" }).waitFor()
  await button("折叠设计侧栏").click()
  await button("搜索设计").click()
  await ensureFocus()
  await workspace.getByRole("heading", { name: "产品工作台" }).waitFor()
  await button("分组设置").click()
  const settings = page.getByRole("dialog", { name: "分组设置" })
  await settings.getByLabel("默认设计系统").selectOption("brand")
  await settings.getByLabel("默认模型").selectOption("builtin:test")
  await settings.getByLabel("默认输出格式").selectOption("vector")
  await settings.getByRole("button", { name: "选择目录" }).click()
  await settings.getByText("/team/designs").waitFor()
  await settings.getByRole("button", { name: "保存" }).click()
  await workspace.getByText("/team/designs").waitFor()
  await workspace.getByRole("button", { name: "在分组中新建设计" }).click()
  await draft.waitFor()
  assert.equal(await button("矢量图").getAttribute("aria-pressed"), "true")
  await button("选择设计系统：品牌规范").waitFor()
  await page.evaluate(() => {
    Reflect.get(window, "workspaceCalls").pause = true
  })
  await blank.click()
  await page.waitForFunction(() => !!Reflect.get(window, "workspaceCalls").resume)
  await other.getByTitle("另一个分组", { exact: true }).click()
  const otherTitle = workspace.getByRole("heading", { name: "另一个分组" })
  await otherTitle.waitFor()
  await page.evaluate(() => {
    const calls = Reflect.get(window, "workspaceCalls")
    calls.pause = false
    calls.resume()
  })
  await parent.locator("[data-design-session-id]").waitFor()
  await otherTitle.waitFor()
  assert.equal(await host.count(), 0)
  await parent.getByTitle("产品工作台", { exact: true }).click()
  await workspace.getByRole("button", { name: "新建空白画布" }).click()
  await host.waitFor()
  const grouped = (await calls()).creates.slice(2)
  assert.equal(grouped.length, 2)
  for (const request of grouped) {
    assert.equal(request.groupId, groupId)
    assert.equal(request.workspaceParentPath, "/team/designs")
    assert.equal(request.designSystemId, "brand")
    assert.equal(request.preferredModelId, "builtin:test")
  }
  assert.ok(grouped[0].initialSettings)
  const groupedHeader = page.locator("header").first()
  await groupedHeader.getByRole("button", { name: "产品工作台", exact: true }).waitFor()
  assert.doesNotMatch(await groupedHeader.locator(":scope > div").first().innerText(), /\/\s*$/)
  await groupedHeader.getByRole("button", { name: "产品工作台", exact: true }).click()
  await workspace.getByText(/2 项 ·/).waitFor()
  await checkWidths()
  const child = parent.locator("[data-design-session-id]").first()
  await child.hover()
  await child.getByRole("button", { name: /更多操作$/ }).waitFor()
  await child.getByRole("button", { name: "置顶", exact: true }).waitFor()
  await search.focus()
  await search.hover()
  const rowPosition = (await child.boundingBox())?.y
  await workspace.getByRole("button", { name: "批量选择" }).click()
  assert.equal((await child.boundingBox())?.y, rowPosition)
  await checkWidths()
  await workspace.getByRole("button", { name: "全选" }).click()
  assert.equal(await workspace.getByRole("checkbox", { checked: true }).count(), 2)
  assert.equal(await side.getByRole("checkbox", { checked: true }).count(), 2)
  await workspace.getByRole("button", { name: "删除 (2)" }).click()
  await page.getByRole("dialog").getByRole("button", { name: "取消" }).click()
  await workspace.getByRole("button", { name: "取消选择" }).click()
  assert.equal((await child.boundingBox())?.y, rowPosition)
  assert.equal(await parent.locator("[data-design-session-id]").count(), 2)
  assert.equal((await calls()).prompts, 0)
  assert.equal((await calls()).runs, 0)
  assert.deepEqual(errors, [])
  console.log(
    "PASS workspace navigation, draft recovery, staged cancellation, group defaults, late creation and batch selection"
  )
} finally {
  await browser.close()
}
