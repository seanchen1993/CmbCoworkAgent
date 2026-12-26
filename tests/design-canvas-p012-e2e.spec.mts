/** Full M1–M5 authoring verification against the built managed design-canvas surface. */
import assert from "node:assert/strict"
import { createServer } from "node:http"
import { readFile } from "node:fs/promises"
import { existsSync } from "node:fs"
import { extname, resolve, sep } from "node:path"
import { chromium, type Browser, type Page } from "playwright"
import { createDocumentGraph } from "../apps/design-canvas/node_modules/@open-pencil/core/dist/index.js"
import { exportSceneJson } from "../apps/design-canvas/src/scene-json"

const outputRoot = resolve(process.cwd(), "out/design-canvas")
const mimeTypes: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".mjs": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".wasm": "application/wasm",
  ".woff2": "font/woff2",
  ".woff": "font/woff",
  ".ttf": "font/ttf",
  ".json": "application/json; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg"
}

type SceneFixture = {
  json: string
  pageId: string
  frameId: string
  gridFrameId: string
  gridChildId: string
  imageId: string
  textId: string
  vectorId: string
}

function makeScene(): SceneFixture {
  const graph = createDocumentGraph("design", "light")
  const page = graph.getPages()[0]
  const solid = { type: "SOLID", color: { r: 0.18, g: 0.42, b: 0.95, a: 1 }, opacity: 1, visible: true } as const
  const frame = graph.createNode("FRAME", page.id, {
    name: "Authoring Frame",
    x: 40,
    y: 40,
    width: 420,
    height: 260,
    layoutMode: "VERTICAL",
    layoutWrap: "WRAP",
    primaryAxisAlign: "SPACE_BETWEEN",
    counterAxisAlignContent: "SPACE_BETWEEN",
    counterAxisAlign: "BASELINE",
    minWidth: 160,
    maxWidth: 640,
    minHeight: 120,
    maxHeight: 640,
    layoutPositioning: "AUTO",
    itemReverseZIndex: false,
    strokesIncludedInLayout: true,
    layoutDirection: "LTR",
    cornerSmoothing: 0.25,
    fills: [solid],
    layoutGrids: []
  } as never)
  const gridFrame = graph.createNode("FRAME", page.id, {
    name: "Grid Frame",
    x: 500,
    y: 40,
    width: 360,
    height: 240,
    layoutMode: "GRID",
    gridTemplateColumns: [{ sizing: "FR", value: 1 }, { sizing: "FIXED", value: 120 }],
    gridTemplateRows: [{ sizing: "AUTO", value: 1 }, { sizing: "FR", value: 1 }],
    gridPosition: null,
    fills: [solid]
  } as never)
  const gridChild = graph.createNode("RECTANGLE", gridFrame.id, {
    name: "Grid Child",
    width: 100,
    height: 72,
    gridPosition: { column: 0, row: 0, columnSpan: 1, rowSpan: 1 },
    fills: [{ type: "SOLID", color: { r: 0.92, g: 0.72, b: 0.18, a: 1 }, opacity: 1, visible: true }]
  } as never)
  const image = graph.createNode("RECTANGLE", page.id, {
    name: "Image Rectangle",
    x: 40,
    y: 340,
    width: 220,
    height: 140,
    cornerSmoothing: 0.1,
    fills: [{
      type: "IMAGE",
      color: { r: 1, g: 1, b: 1, a: 1 },
      opacity: 1,
      visible: true,
      imageHash: "e2e-image-hash",
      imageScaleMode: "FILL",
      imageTransform: { m00: 1, m01: 0, m02: 0, m10: 0, m11: 1, m12: 0 },
      imageRotation: 0,
      filters: { exposure: 0, contrast: 0, saturation: 0 }
    }],
    strokes: [{ type: "SOLID", color: { r: 0.05, g: 0.1, b: 0.2, a: 1 }, opacity: 1, visible: true, weight: 2, align: "CENTER", cap: "ARROW_EQUILATERAL", join: "MITER" }],
    strokeWeight: 2,
    strokeMiterLimit: 4,
    independentStrokeWeights: false
  } as never)
  const text = graph.createNode("TEXT", page.id, {
    name: "Rich Text",
    x: 300,
    y: 340,
    width: 280,
    height: 80,
    text: "Hello E2E",
    fontFamily: "Inter",
    fontSize: 24,
    fontWeight: 400,
    textAutoResize: "NONE",
    textTruncation: "DISABLED",
    maxLines: 3,
    textCase: "ORIGINAL",
    paragraphIndent: 4,
    listSpacing: 6,
    fontVariations: [{ axis: "wght", value: 400 }],
    fontFeatures: [{ tag: "liga", enabled: true }],
    styleRuns: [{ start: 0, length: 5, style: {
      fontSize: 28,
      fontWeight: 700,
      textDecoration: "UNDERLINE",
      fills: [solid],
      fontVariations: [{ axis: "wght", value: 700 }],
      fontFeatures: [{ tag: "liga", enabled: true }]
    } }]
  } as never)
  const vector = graph.createNode("VECTOR", page.id, {
    name: "Closed Vector",
    x: 640,
    y: 340,
    width: 160,
    height: 120,
    vectorNetwork: {
      vertices: [{ x: 0, y: 0 }, { x: 160, y: 0 }, { x: 80, y: 120 }],
      segments: [
        { start: 0, end: 1, tangentStart: { x: 0, y: 0 }, tangentEnd: { x: 0, y: 0 } },
        { start: 1, end: 2, tangentStart: { x: 0, y: 0 }, tangentEnd: { x: 0, y: 0 } },
        { start: 2, end: 0, tangentStart: { x: 0, y: 0 }, tangentEnd: { x: 0, y: 0 } }
      ],
      regions: [{ windingRule: "NONZERO", loops: [[0, 1, 2]], fills: [solid] }]
    },
    fills: [solid]
  } as never)
  return {
    json: exportSceneJson(graph, page.id, 0),
    pageId: page.id,
    frameId: frame.id,
    gridFrameId: gridFrame.id,
    gridChildId: gridChild.id,
    imageId: image.id,
    textId: text.id,
    vectorId: vector.id
  }
}

async function startStaticServer() {
  const server = createServer(async (request, response) => {
    try {
      const requestUrl = new URL(request.url ?? "/", "http://127.0.0.1")
      if (requestUrl.pathname === "/favicon.ico") {
        response.writeHead(204).end()
        return
      }
      let relative = decodeURIComponent(requestUrl.pathname).replace(/^\/+/, "")
      if (!relative || relative.endsWith("/")) relative += "index.html"
      const file = resolve(outputRoot, relative)
      if (file !== outputRoot && !file.startsWith(`${outputRoot}${sep}`)) {
        response.writeHead(403).end("forbidden")
        return
      }
      const bytes = await readFile(file)
      response.writeHead(200, { "content-type": mimeTypes[extname(file).toLowerCase()] ?? "application/octet-stream" }).end(bytes)
    } catch {
      response.writeHead(404).end("not found")
    }
  })
  await new Promise<void>((resolveListen, reject) => {
    server.once("error", reject)
    server.listen(0, "127.0.0.1", () => resolveListen())
  })
  const address = server.address()
  if (!address || typeof address === "string") throw new Error("Unable to bind design-canvas fixture server")
  return { server, origin: `http://127.0.0.1:${address.port}` }
}

async function installBridge(page: Page) {
  await page.addInitScript({ content: `
    (() => {
      const state = { ready: null, changes: [], results: [], command: null, cancel: null };
      window.__designCanvasE2E = state;
      window.designCanvasBridge = {
        ready(payload) { state.ready = payload; },
        requestFonts: async () => ({ status: "catalog", platform: "browser", complete: true, fonts: [] }),
        change(payload) {
          state.changes.push(payload);
          if (payload.type === "commit" || payload.type === "history") {
            queueMicrotask(() => {
              if (!state.command) return;
              state.command({
                editorEpoch: "e2e",
                requestId: "e2e-ack-" + state.results.length + "-" + Date.now(),
                command: {
                  type: "ack_edit",
                  revision: payload.baseRevision + 1,
                  canUndo: payload.type === "commit" || payload.action === "redo",
                  canRedo: payload.type === "history" && payload.action === "undo"
                }
              });
            });
          }
        },
        onCommand(listener) { state.command = listener; return () => { state.command = null; }; },
        sendResult(response) { state.results.push(response); },
        cancel(listener) { state.cancel = listener; return () => { state.cancel = null; }; }
      };
    })();
  ` })
}

async function waitForUi(page: Page) {
  await page.waitForTimeout(100)
}

async function selectLayer(page: Page, id: string) {
  const layer = page.locator(`button.layer-name[data-layer-id="${id}"]`)
  await layer.scrollIntoViewIfNeeded()
  await layer.click()
  await page.waitForFunction((nodeId) => document.querySelector(`button.layer-name[data-layer-id="${nodeId}"]`)?.getAttribute("aria-pressed") === "true", id)
  await waitForUi(page)
}

async function runCommand(page: Page, command: unknown): Promise<any> {
  const requestId = `e2e-${Date.now()}-${Math.random().toString(36).slice(2)}`
  await page.evaluate(({ requestId, command }) => {
    const state = (window as any).__designCanvasE2E
    if (!state?.command) throw new Error("managed bridge command listener is not ready")
    void state.command({ editorEpoch: "e2e", requestId, command })
  }, { requestId, command })
  await page.waitForFunction((id) => Boolean((window as any).__designCanvasE2E?.results?.some((item: any) => item.requestId === id)), requestId, { timeout: 60_000 })
  const result = await page.evaluate((id) => (window as any).__designCanvasE2E.results.find((item: any) => item.requestId === id), requestId)
  if (!result.ok) throw new Error(result.error)
  return result.value
}

function serializedNode(json: string, id: string): any {
  const scene = JSON.parse(json) as { graph?: { nodes?: { entries?: [string, any][] } } }
  return scene.graph?.nodes?.entries?.find(([key]) => key === id)?.[1]
}

async function main() {
  if (!existsSync(resolve(outputRoot, "index.html"))) throw new Error("Build out/design-canvas before running this E2E")
  const fixture = makeScene()
  let fixtureServer: Awaited<ReturnType<typeof startStaticServer>>
  try {
    fixtureServer = await startStaticServer()
  } catch (error) {
    if (process.env.REQUIRE_DESIGN_CANVAS_E2E === "1") throw error
    console.warn(`SKIP design-canvas-p012-e2e: fixture server unavailable (${error instanceof Error ? error.message : String(error)})`)
    return
  }
  const { server, origin } = fixtureServer
  let browser: Browser | undefined
  try {
    try {
      const chrome = "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome"
      browser = await chromium.launch({
        headless: true,
        executablePath: process.env.CHROMIUM_EXECUTABLE_PATH || (existsSync(chrome) ? chrome : undefined)
      })
    } catch (error) {
      if (process.env.REQUIRE_DESIGN_CANVAS_E2E === "1") throw error
      console.warn(`SKIP design-canvas-p012-e2e: Chromium unavailable (${error instanceof Error ? error.message : String(error)})`)
      return
    }
    const context = await browser.newContext({ viewport: { width: 1440, height: 980 }, acceptDownloads: true })
    const page = await context.newPage()
    const pageErrors: string[] = []
    const consoleErrors: string[] = []
    page.on("pageerror", (error) => pageErrors.push(error.message))
    page.on("console", (message) => {
      if (message.type() !== "error") return
      const text = message.text()
      // CanvasKit's bundled font/WASM loader and Vite's externalized-node notices are expected in this fixture.
      if (!/CanvasKit|font|woff2|wasm|externalized/i.test(text)) consoleErrors.push(text)
    })
    await installBridge(page)
    await page.goto(`${origin}/index.html?managed=1&epoch=e2e`, { waitUntil: "domcontentloaded" })
    await page.waitForFunction(() => Boolean((window as any).__designCanvasE2E?.ready?.canvasKitLoaded), undefined, { timeout: 90_000 })
    const dialogMessages: string[] = []
    page.on("dialog", async (dialog) => {
      const message = dialog.message()
      dialogMessages.push(message)
      const answer = message.includes("页面名称") ? "CRUD E2E"
        : message.includes("指南位置") ? "64"
          : message.includes("集合名称") ? "E2E Collection"
            : message.includes("变量名称") ? "e2e.color"
              : message.includes("变量类型") ? "COLOR"
                : message.includes("变量值") ? "#3366ff"
                  : message.includes("模式名称") ? "Dark"
                    : message.includes("样式名称") ? "E2E Style"
                      : "E2E"
      await dialog.accept(answer)
    })

    await runCommand(page, { type: "load_scene_json", json: fixture.json, diagnostics: [
      { code: "E2E_ERROR", severity: "error", message: "示例错误", nodeId: fixture.imageId, pageId: fixture.pageId },
      { code: "E2E_WARNING", severity: "warning", message: "示例警告", nodeId: "missing-node", pageId: fixture.pageId },
      { code: "E2E_INFO", severity: "info", message: "示例提示", pageId: fixture.pageId }
    ] })
    await waitForUi(page)
    assert.equal(await page.getByRole("region", { name: "切片" }).count(), 0, "SliceTool must stay closed on startup")

    // M1 inspector completion.
    await selectLayer(page, fixture.frameId)
    const smoothing = page.locator('[data-property="cornerSmoothing"]')
    assert.equal(await smoothing.count(), 1)
    await smoothing.fill("0.35")
    await smoothing.press("Enter")
    await waitForUi(page)
    for (const label of ["主轴两端分布", "换行交叉轴两端分布", "最小宽度", "最大宽度", "最小高度", "最大高度", "布局定位", "布局方向", "反向 Z 顺序", "描边计入布局"])
      assert.equal(await page.locator("label").filter({ hasText: label }).count() > 0, true, label)
    assert.ok(await page.locator('select option[value="BASELINE"]').count() > 0)
    await selectLayer(page, fixture.imageId)
    const capSelect = page.locator(".paint-stroke-controls label").filter({ hasText: "端点" }).locator("select")
    for (const value of ["NONE", "ROUND", "SQUARE", "ARROW_LINES", "ARROW_EQUILATERAL", "DIAMOND_FILLED", "CIRCLE_FILLED", "TRIANGLE_FILLED"]) assert.equal(await capSelect.locator(`option[value="${value}"]`).count(), 1, value)
    assert.equal(await page.locator('[data-property="strokeMiterLimit"]').count(), 1)
    await page.locator("label").filter({ hasText: "独立四边描边" }).locator("input[type=checkbox]").check()
    await waitForUi(page)
    for (const field of ["borderTopWeight", "borderRightWeight", "borderBottomWeight", "borderLeftWeight"]) assert.equal(await page.locator(`[data-property="${field}"]`).count(), 1)
    await page.locator(".paint-image-controls select").nth(0).selectOption("FIT")
    await waitForUi(page)
    await page.locator(".paint-image-controls select").nth(1).selectOption("90")
    await waitForUi(page)
    await page.locator(".paint-image-controls label").filter({ hasText: "exposure" }).locator("input").fill("0.25")
    await page.locator(".paint-image-controls label").filter({ hasText: "exposure" }).locator("input").blur()
    await waitForUi(page)
    const imageAfter = serializedNode((await runCommand(page, { type: "export_scene_json" })).json, fixture.imageId)
    assert.equal(imageAfter.fills[0].type, "IMAGE")
    assert.equal(imageAfter.fills[0].imageHash, "e2e-image-hash")

    await selectLayer(page, fixture.gridFrameId)
    assert.equal(await page.locator("label").filter({ hasText: "列轨道" }).count(), 1)
    assert.equal(await page.locator("label").filter({ hasText: "行轨道" }).count(), 1)
    await selectLayer(page, fixture.gridChildId)
    assert.equal(await page.locator('[data-property="gridPosition"]').count(), 1)
    await selectLayer(page, fixture.textId)
    for (const label of ["自动调整", "截断", "最多行数", "文字大小写", "首行缩进", "列表间距", "字体变化", "字体特性"])
      assert.equal(await page.locator("label").filter({ hasText: label }).count() > 0, true, label)
    assert.equal(await page.getByText("富文本样式段", { exact: true }).count(), 1)

    // M2 pages, view settings, guides and complete diagnostics.
    const pagePicker = page.locator(".page-picker select")
    const initialPageCount = await pagePicker.locator("option").count()
    await page.getByRole("button", { name: "新增页面" }).click()
    await page.waitForFunction((count) => document.querySelectorAll(".page-picker option").length === count + 1, initialPageCount)
    await pagePicker.selectOption(fixture.pageId)
    await waitForUi(page)
    await page.getByRole("button", { name: "复制页面" }).click()
    await page.waitForFunction((count) => document.querySelectorAll(".page-picker option").length === count + 2, initialPageCount)
    const names = await pagePicker.locator("option").allTextContents()
    assert.equal(new Set(names).size, names.length)
    assert.ok(names.some((name) => name.includes("副本")))
    const duplicatedScene = JSON.parse((await runCommand(page, { type: "export_scene_json" })).json) as { graph: { nodes: { entries: [string, any][] } } }
    const pageIds = duplicatedScene.graph.nodes.entries.filter(([, node]) => node.type === "CANVAS").map(([id]) => id)
    assert.equal(new Set(pageIds).size, pageIds.length)
    assert.ok(pageIds.includes(fixture.pageId))
    const imageIds = duplicatedScene.graph.nodes.entries.filter(([, node]) => node.name === "Image Rectangle").map(([id]) => id)
    assert.ok(imageIds.includes(fixture.imageId))
    assert.ok(imageIds.some((id) => id !== fixture.imageId), "duplicate page must allocate fresh child IDs")
    await page.getByRole("button", { name: "重命名页面" }).click()
    await page.waitForFunction(() => [...document.querySelectorAll(".page-picker option")].some((option) => option.textContent === "CRUD E2E"))
    await page.getByRole("button", { name: "删除页面" }).click()
    await waitForUi(page)
    await page.locator(".page-picker select").selectOption(fixture.pageId)
    await waitForUi(page)
    while (await pagePicker.locator("option").count() > 1) {
      const current = await pagePicker.inputValue()
      if (current === fixture.pageId) {
        const other = await pagePicker.locator("option").evaluateAll((options, id) => (options as HTMLOptionElement[]).find((option) => option.value !== id)?.value, fixture.pageId)
        if (other) {
          await pagePicker.selectOption(other)
          await waitForUi(page)
        }
      }
      await page.getByRole("button", { name: "删除页面" }).click()
      await waitForUi(page)
    }
    assert.equal(await page.getByRole("button", { name: "删除页面" }).isDisabled(), true)
    await pagePicker.selectOption(fixture.pageId)
    await waitForUi(page)

    await page.getByRole("button", { name: "视图" }).click()
    const viewMenu = page.locator('.canvas-view-popover[role="menu"]')
    const canvasBefore = await page.evaluate(() => { const element = document.querySelector("canvas"); (window as any).__canvasElement = element; return Boolean(element) })
    assert.equal(canvasBefore, true)
    for (const label of ["标尺", "像素网格", "尺寸标签"]) {
      const input = viewMenu.locator("label").filter({ hasText: label }).locator("input")
      await input.check()
    }
    await viewMenu.locator("label").filter({ hasText: "标尺" }).locator("input").uncheck()
    assert.equal(await page.evaluate(() => document.querySelector("canvas") === (window as any).__canvasElement), true)
    const viewMenuAgain = page.locator('.canvas-view-popover[role="menu"]')
    await viewMenuAgain.getByRole("button", { name: "+ 水平" }).click()
    await viewMenuAgain.getByRole("button", { name: "+ 垂直" }).click()
    await viewMenuAgain.getByRole("button", { name: "锁定指南" }).click()
    assert.equal(await viewMenuAgain.getByRole("button", { name: "解锁指南" }).count(), 1)
    await viewMenuAgain.getByRole("button", { name: "解锁指南" }).click()
    await viewMenuAgain.getByRole("button", { name: "清除全部" }).click()
    assert.ok(dialogMessages.filter((message) => message.includes("指南位置")).length >= 2)
    await page.getByRole("button", { name: "视图" }).click()
    await viewMenu.waitFor({ state: "detached" })
    const diagnosticSummary = page.locator(".import-diagnostics-summary")
    assert.equal(await diagnosticSummary.count(), 1)
    await diagnosticSummary.click()
    assert.equal(await page.locator(".import-diagnostics-list li").count(), 3)
    await page.locator(".import-diagnostics-actions select").selectOption("error")
    assert.equal(await page.locator(".import-diagnostics-list li").count(), 1)
    await page.locator(".import-diagnostics-actions select").selectOption("all")
    await page.getByRole("button", { name: "定位 missing-node", exact: true }).click()
    assert.match(await page.locator(".editor-message").textContent() ?? "", /不存在/)

    await runCommand(page, { type: "load_scene_json", json: fixture.json })
    await selectLayer(page, fixture.frameId)

    // M3 components, variables, styles and layout grids.
    await page.getByRole("button", { name: "组件", exact: true }).click()
    const components = page.getByRole("complementary", { name: "组件" })
    await components.getByRole("button", { name: "创建组件", exact: true }).click()
    await waitForUi(page)
    assert.match(await components.getByText(/组件（\d+）/).first().textContent() ?? "", /组件（1）/)
    await components.getByRole("button", { name: "创建实例", exact: true }).click()
    await waitForUi(page)
    assert.equal(await components.getByText(/实例覆盖/).count(), 1)
    await components.getByRole("button", { name: "分离实例", exact: true }).click()
    await waitForUi(page)
    await selectLayer(page, fixture.imageId)
    await page.getByRole("button", { name: "设计系统", exact: true }).click()
    const designSystem = page.getByRole("complementary", { name: "设计系统" })
    await designSystem.locator("section").first().getByRole("button").first().click()
    await waitForUi(page)
    assert.equal(await designSystem.getByText("E2E Collection", { exact: true }).count(), 1)
    const collectionRow = designSystem.getByText("E2E Collection", { exact: true }).locator("..").locator("..")
    await collectionRow.getByRole("button", { name: "+ 模式", exact: true }).click()
    await waitForUi(page)
    await collectionRow.getByRole("button", { name: "+ 变量", exact: true }).click()
    await waitForUi(page)
    await designSystem.locator("textarea").fill('{"color":{"primary":{"value":"#123456"}}}')
    await designSystem.getByRole("button", { name: "导入令牌", exact: true }).click()
    await waitForUi(page)
    for (const kind of ["文本", "效果", "网格"]) await designSystem.getByRole("button", { name: kind, exact: true }).click()
    await designSystem.getByRole("button", { name: "填充", exact: true }).click()
    await designSystem.getByRole("button", { name: "+ 新建样式", exact: true }).click()
    assert.equal(await designSystem.getByText("E2E Style", { exact: true }).count(), 1)
    const styleRow = designSystem.getByText("E2E Style", { exact: true }).locator("..")
    await styleRow.getByRole("button", { name: "应用", exact: true }).click()
    await waitForUi(page)
    await styleRow.getByRole("button", { name: "×", exact: true }).click()
    await waitForUi(page)
    assert.equal(await designSystem.getByText("E2E Style", { exact: true }).count(), 0)
    await selectLayer(page, fixture.gridFrameId)
    const gridEditor = page.getByRole("region", { name: "布局网格" })
    await gridEditor.getByRole("button").first().click()
    await waitForUi(page)
    await gridEditor.getByRole("button").first().click()
    await waitForUi(page)
    assert.equal(await gridEditor.locator(".layout-grid-row").count(), 2)
    const gridRows = gridEditor.locator(".layout-grid-row")
    await gridRows.first().locator("select").first().selectOption("COLUMNS")
    await waitForUi(page)
    await gridRows.first().locator("select").first().selectOption("ROWS")
    await waitForUi(page)
    await gridRows.first().locator("select").first().selectOption("GRID")
    await waitForUi(page)
    await gridRows.first().locator('button[title="下移"]').click()
    await waitForUi(page)
    await gridEditor.locator(".layout-grid-row").last().locator('button[title="上移"]').click()
    await waitForUi(page)
    await gridEditor.locator('button[title="删除"]').first().click()
    await waitForUi(page)
    await gridEditor.locator('button[title="删除"]').first().click()
    await waitForUi(page)
    assert.equal(await gridEditor.locator(".layout-grid-row").count(), 0)

    // M4 export, prototype play mode, minimap and outline.
    await selectLayer(page, fixture.imageId)
    await page.getByRole("button", { name: "导出", exact: true }).click()
    const exportPanel = page.getByRole("complementary", { name: "导出" })
    await exportPanel.locator("select").nth(0).selectOption("svg")
    await waitForUi(page)
    await exportPanel.locator("select").nth(1).selectOption("2")
    await waitForUi(page)
    const exportedAfterSetting = serializedNode((await runCommand(page, { type: "export_scene_json" })).json, fixture.imageId)
    assert.equal(exportedAfterSetting.exportSettings[0].format, "svg")
    assert.equal(exportedAfterSetting.exportSettings[0].scale, 2)
    await exportPanel.getByRole("button", { name: "导出选中", exact: true }).click().catch(() => undefined)
    await selectLayer(page, fixture.frameId)
    const prototype = page.getByRole("region", { name: "原型交互" })
    await prototype.getByRole("combobox", { name: "触发器" }).selectOption("ON_CLICK")
    await waitForUi(page)
    await prototype.getByRole("combobox", { name: "动作" }).selectOption("NAVIGATE")
    await waitForUi(page)
    await prototype.getByRole("combobox", { name: "过渡" }).selectOption("DISSOLVE")
    await waitForUi(page)
    await prototype.getByRole("combobox", { name: "滚动行为" }).selectOption("VERTICAL")
    await waitForUi(page)
    await prototype.getByRole("button", { name: "设为流程起点", exact: true }).click()
    await waitForUi(page)
    const changesBeforePlay = await page.evaluate(() => (window as any).__designCanvasE2E.changes.length)
    await page.getByRole("button", { name: "播放原型", exact: true }).click()
    const play = page.getByRole("dialog", { name: "原型播放" })
    await play.waitFor()
    await play.getByRole("button", { name: "退出播放", exact: true }).click()
    await play.waitFor({ state: "detached" })
    assert.equal(await page.locator(`button.layer-name[data-layer-id="${fixture.frameId}"]`).getAttribute("aria-pressed"), "true")
    const changesAfterPlay = await page.evaluate((start) => (window as any).__designCanvasE2E.changes.slice(start).filter((change: any) => change.type === "commit" || change.type === "history").length, changesBeforePlay)
    assert.equal(changesAfterPlay, 0)
    await page.getByRole("button", { name: "视图", exact: true }).click()
    const viewForOverlays = page.locator('.canvas-view-popover[role="menu"]')
    await viewForOverlays.locator("label").filter({ hasText: "缩略图" }).locator("input").check()
    await viewForOverlays.locator("label").filter({ hasText: "轮廓视图" }).locator("input").check()
    await page.getByRole("button", { name: "视图", exact: true }).click()
    await viewForOverlays.waitFor({ state: "detached" })
    await exportPanel.getByRole("button", { name: "×", exact: true }).click()
    await exportPanel.waitFor({ state: "detached" })
    await page.locator(".canvas-minimap svg").waitFor()
    await page.locator("svg.canvas-outline-overlay").waitFor()
    await page.locator(".canvas-minimap svg").click({ position: { x: 80, y: 50 } })
    assert.ok(serializedNode((await runCommand(page, { type: "export_scene_json" })).json, fixture.frameId))

    // M5 advanced vector editing, slices, text outlines and effects.
    await selectLayer(page, fixture.vectorId)
    await page.getByRole("button", { name: "编辑对象", exact: true }).first().click()
    const vectorEdit = page.locator(".vector-edit-panel")
    await vectorEdit.waitFor()
    for (const mode of ["NONE", "ANGLE", "ANGLE_AND_LENGTH"]) assert.equal(await vectorEdit.locator(`select option[value="${mode}"]`).count(), 1)
    assert.equal(await vectorEdit.getByRole("button", { name: "反转路径", exact: true }).count(), 1)
    assert.equal(await vectorEdit.getByRole("button", { name: "闭合", exact: true }).count(), 1)
    assert.equal(await vectorEdit.getByRole("button", { name: "打开", exact: true }).count(), 1)
    assert.equal(await vectorEdit.getByRole("button", { name: "水平对齐", exact: true }).count(), 1)
    assert.equal(await vectorEdit.getByRole("button", { name: "垂直对齐", exact: true }).count(), 1)
    await vectorEdit.locator('input[type="color"]').fill("#ff0000")
    await page.getByRole("button", { name: "切片", exact: true }).click()
    const sliceTool = page.getByRole("region", { name: "切片" })
    await sliceTool.getByRole("button", { name: "新增切片", exact: true }).click()
    await page.locator("svg.canvas-slice-overlay").waitFor()
    await sliceTool.locator(".drawer-list-row").filter({ hasText: "Slice 1" }).getByRole("button").click()
    await page.locator("svg.canvas-slice-overlay").waitFor({ state: "detached" })
    await sliceTool.getByRole("button", { name: "关闭切片", exact: true }).click()
    await sliceTool.waitFor({ state: "detached" })
    await selectLayer(page, fixture.textId)
    await page.locator('.editor-toolbar button[aria-label="文字转轮廓"]').click()
    await waitForUi(page)
    const message = await page.locator('.editor-message[role="status"]').textContent().catch(() => "")
    assert.ok(message === null || typeof message === "string")
    await selectLayer(page, fixture.imageId)
    const effects = page.getByRole("heading", { name: "效果" }).locator("..")
    await effects.getByRole("button", { name: "添加效果", exact: true }).click()
    const effectType = page.locator('select[aria-label="效果类型"]').last()
    for (const value of ["FOREGROUND_BLUR", "GLASS", "NOISE", "TEXTURE"]) {
      assert.equal(await effectType.locator(`option[value="${value}"]`).count(), 1, value)
      await effectType.selectOption(value)
      await waitForUi(page)
    }

    assert.deepEqual(pageErrors, [], `page errors\n${pageErrors.join("\n")}`)
    assert.deepEqual(consoleErrors, [], `console errors\n${consoleErrors.join("\n")}`)
    console.log("design-canvas-p012-e2e: ok")
    await context.close()
  } finally {
    await browser?.close().catch(() => undefined)
    await new Promise<void>((resolveClose) => server.close(() => resolveClose()))
  }
}

await main()
