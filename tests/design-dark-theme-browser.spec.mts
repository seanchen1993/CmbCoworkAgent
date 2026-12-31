import assert from "node:assert/strict"
import { resolve } from "node:path"
import { designBrowserStyles } from "./support/design-browser-styles"
import { build } from "esbuild"
import { createDesignVectorPreviewEsbuildPlugin } from "../scripts/design-vector-preview-runtime-plugin"
import { chromium } from "playwright"
import { buildDesignCanvasRuntimeScript } from "../src/main/services/design/canvas-runtime-script"
import {
  inspectEditableSource,
  prepareEditableSource
} from "../src/main/services/design/direct-edit"
import { designDirectEditRuntime } from "../src/renderer/src/lib/design-direct-edit-runtime"

const renderer = resolve("src/renderer/src")
const DESIGN_GUIDE_URL = "https://doc.cmbchina.com/f/v?id=z0b68F"
const css = await designBrowserStyles()
const bundle = await build({
  stdin: {
    resolveDir: process.cwd(),
    loader: "tsx",
    contents: `
      import { useState } from "react"
      import { createRoot } from "react-dom/client"
      import { CodeModal } from "@/components/design/CodeModal"
      import { RequirementDesignContextBar } from "@/components/design/RequirementDesignContextBar"
      import { ImportPackageEntryModal } from "@/components/design/DesignModals"
      import { BatchPrototypeDesignDialog } from "@/components/requirement/BatchPrototypeDesignDialog"
      import { applyThemePreference } from "@/lib/theme-preference"

      import { installWorkspaceApi } from "./tests/support/design-workspace-api"
      import { DesignModeEntryView } from "@/components/design/DesignModeEntryView"
      const { records } = installWorkspaceApi()
      for (const [index, generationState] of ["waiting_approval", "generating", "done"].entries()) {
        const id = "ds_theme_" + index
        records.set(id, { meta: { id, title: "主题 " + index, generationState, unread: true, createdAt: 1, updatedAt: Date.now() } })
      }
      window.applyFixtureTheme = applyThemePreference
      window.openedRequirementDocuments = []
      window.electron = {
        openExternal: async (url) => window.openedRequirementDocuments.push(url)
      }
      applyThemePreference("cmbdevclaw-white")
      const prototypeStatuses = [{
        functionInfo: {
          fr: "FR1", name: "搜索", file: "search.md", keywords: [], description: "",
          htmlFile: "", htmlId: "", needDesign: ""
        }
      }]
      function Fixture() {
        const [workspace, setWorkspace] = useState(false)
        const [batchOpen, setBatchOpen] = useState(false)
        const [codeOpen, setCodeOpen] = useState(false)
        const [importOpen, setImportOpen] = useState(false)
        const [validDocument, setValidDocument] = useState(true)
        if (workspace) return <div className="flex h-screen"><DesignModeEntryView /></div>
        return (
          <>
            <button onClick={() => setWorkspace(true)}>打开测试工作区</button>
            <button onClick={() => setBatchOpen(true)}>打开批量设计</button>
            <button onClick={() => setCodeOpen(true)}>打开关联代码</button>
            <button onClick={() => setImportOpen(true)}>打开画板导入</button>
            <button onClick={() => setValidDocument(false)}>使用无效需求文档</button>
            <RequirementDesignContextBar
              entry={{
                source: "remote",
                scope: "full-prd",
                requirementId: "remote:fixture",
                requirementName: "远端需求",
                requirementFilePath: validDocument
                  ? "https://requirements.test/spec"
                  : "file:///private/spec",
                htmlId: "remote-fixture",
                bindingReady: true
              }}
              html=""
              htmlId="remote-fixture"
              disabledReason="尚未生成原型"
              onEntryChange={() => {}}
              onOpenSession={() => {}}
              sessions={[]}
              showToast={() => {}}
            />
            <ImportPackageEntryModal open={importOpen} insert confirming={false}
              stage={{ stageId: "fixture", pages: ["one.html", "two.html"] }}
              onConfirm={() => setImportOpen(false)} onClose={() => setImportOpen(false)} />
            <BatchPrototypeDesignDialog
              open={batchOpen}
              onOpenChange={setBatchOpen}
              prototypeStatuses={prototypeStatuses}
              onStart={() => {}}
            />
            {codeOpen && <CodeModal
              initialFiles={[
                { filename: "style.css", content: "div {}" },
                { filename: "note.custom", content: "Keep" }
              ]}
              onClose={() => setCodeOpen(false)}
              onConfirm={(files) => {
                window.confirmedFiles = files.map((file) => file.filename)
                setCodeOpen(false)
              }}
            />}
          </>
        )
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
  alias: { "@": renderer },
  define: {
    "process.env.NODE_ENV": '"test"',
    "import.meta.hot": "undefined",
    "import.meta.env": JSON.stringify({ VITE_DESIGN_GUIDE_URL: DESIGN_GUIDE_URL }),
    "import.meta.url": "location.href"
  },
  plugins: [createDesignVectorPreviewEsbuildPlugin()]
})

function contrast(first: string, second: string): number {
  const luminance = (color: string): number => {
    const [red, green, blue] = color
      .match(/^rgb\((\d+), (\d+), (\d+)\)$/)!
      .slice(1)
      .map((value) => {
        const channel = Number(value) / 255
        return channel <= 0.04045 ? channel / 12.92 : ((channel + 0.055) / 1.055) ** 2.4
      })
    return 0.2126 * red + 0.7152 * green + 0.0722 * blue
  }
  const a = luminance(first)
  const b = luminance(second)
  return (Math.max(a, b) + 0.05) / (Math.min(a, b) + 0.05)
}

const browser = await chromium.launch({
  headless: true,
  executablePath: process.env.CHROMIUM_EXECUTABLE_PATH || undefined
})
try {
  const page = await browser.newPage({ viewport: { width: 1000, height: 800 } })
  page.setDefaultTimeout(5000)
  await page.route("https://design-theme.test/**", (route) => {
    const path = new URL(route.request().url()).pathname
    if (path === "/app.js")
      return route.fulfill({ contentType: "text/javascript", body: bundle.outputFiles[0].text })
    if (path === "/app.css") return route.fulfill({ contentType: "text/css", body: css })
    if (path !== "/") return route.fulfill({ status: 404 })
    return route.fulfill({
      contentType: "text/html",
      body: '<!doctype html><meta charset="utf-8"><link rel="stylesheet" href="/app.css"><div id="root"></div><script src="/app.js"></script>'
    })
  })
  const errors: string[] = []
  page.on("pageerror", (error) => errors.push(error.message))
  await page.goto("https://design-theme.test/")
  await page.getByRole("button", { name: "打开批量设计" }).click()
  const toggle = page.getByRole("switch")
  const setTheme = (theme: string): Promise<void> =>
    page.evaluate(
      (id) =>
        (
          window as unknown as Window & {
            applyFixtureTheme: (id: string) => void
          }
        ).applyFixtureTheme(id),
      theme
    )
  const toggleColors = (): Promise<readonly [string, string]> =>
    toggle.evaluate(async (track) => {
      await Promise.all(
        track.getAnimations({ subtree: true }).map((animation) => animation.finished)
      )
      return [
        getComputedStyle(track).backgroundColor,
        getComputedStyle(track.firstElementChild!).backgroundColor
      ] as const
    })

  for (const theme of [
    "cmbdevclaw-white",
    "solarized-light",
    "codex-dark",
    "raycast-dark",
    "temple-dark",
    "matrix-dark",
    "ayu-dark",
    "catppuccin-dark",
    "nord-dark",
    "everforest-dark",
    "oscurange-dark",
    "solarized-dark"
  ]) {
    await setTheme(theme)
    assert.equal(await toggle.getAttribute("aria-checked"), "false")
    assert.ok(contrast(...(await toggleColors())) >= 3, theme + " unchecked")
    await toggle.press("Space")
    assert.equal(await toggle.getAttribute("aria-checked"), "true")
    assert.ok(contrast(...(await toggleColors())) >= 3, theme + " checked")
    assert.equal(await toggle.evaluate((element) => getComputedStyle(element).outlineWidth), "2px")
    await toggle.click()
  }
  await page.keyboard.press("Escape")
  await page.getByRole("dialog").waitFor({ state: "hidden" })

  await setTheme("nord-dark")
  await page.getByRole("button", { name: "打开关联代码" }).click()
  const remove = page.getByRole("button", { name: "移除 style.css" })
  assert.equal(await remove.evaluate((button) => getComputedStyle(button).opacity), "1")
  const badge = page.getByText("css", { exact: true })
  const badgeColors = await badge.evaluate((element) => {
    const style = getComputedStyle(element)
    return [style.color, style.backgroundColor] as const
  })
  assert.ok(contrast(...badgeColors) >= 4.5)
  const codePanel = page.locator("[data-cmb-modal-dialog] > div")
  const borderWidth = await codePanel.evaluate(
    (element) => getComputedStyle(element).borderTopWidth
  )
  await codePanel.dispatchEvent("dragover")
  await page.waitForFunction(
    () =>
      getComputedStyle(document.querySelector("[data-cmb-modal-dialog] > div")!).borderTopStyle ===
      "dashed"
  )
  assert.equal(
    await codePanel.evaluate((element) => getComputedStyle(element).borderTopWidth),
    borderWidth
  )
  await codePanel.dispatchEvent("dragleave")
  await remove.blur()
  // Tab to the visible remove action from the preceding toolbar button.
  await page.getByRole("button", { name: "×", exact: true }).focus()
  await page.keyboard.press("Tab")
  assert.equal(await remove.evaluate((element) => element === document.activeElement), true)
  assert.equal(await remove.evaluate((element) => getComputedStyle(element).outlineWidth), "2px")
  await page.keyboard.press("Enter")
  assert.equal(await remove.count(), 0)
  await page.getByRole("button", { name: "确认关联 (1 个文件)" }).click()
  assert.deepEqual(
    await page.evaluate(
      () =>
        (
          window as unknown as Window & {
            confirmedFiles: string[]
          }
        ).confirmedFiles
    ),
    ["note.custom"]
  )

  for (const theme of ["codex-light", "codex-dark", "catppuccin-light", "ayu-dark"]) {
    await setTheme(theme)
    await page.getByRole("button", { name: "打开画板导入" }).click()
    const dialog = page.getByRole("dialog", { name: "插入 HTML / ZIP 画板" })
    const confirm = dialog.getByRole("button", { name: "插入画板" })
    const colors = await confirm.evaluate((button) => {
      const style = getComputedStyle(button)
      return [style.color, style.backgroundColor] as const
    })
    assert.ok(contrast(...colors) >= 4.5, theme)
    assert.equal(await confirm.evaluate((button) => getComputedStyle(button).height), "32px")
    await dialog.getByRole("button", { name: "取消" }).click()
  }

  const remoteLink = page.getByRole("link", { name: "打开需求文档" })
  const remoteName = page.getByText("远端需求", { exact: true })
  const color = (element: Element): string => getComputedStyle(element).color
  const expectedUrl = "https://requirements.test/spec"
  await remoteLink.click()
  for (const theme of ["codex-light", "codex-dark"]) {
    await setTheme(theme)
    await remoteLink.hover()
    assert.equal(await remoteLink.evaluate(color), await remoteName.evaluate(color), theme)
    await page.getByRole("button", { name: "使用无效需求文档" }).focus()
    await page.keyboard.press("Tab")
    assert.equal(await remoteLink.evaluate((link) => link.matches(":focus-visible")), true, theme)
    assert.notEqual(
      await remoteLink.evaluate((link) => getComputedStyle(link).boxShadow),
      "none",
      theme
    )
    await page.keyboard.press("Enter")
  }
  assert.deepEqual(
    await page.evaluate(
      () =>
        (window as unknown as Window & { openedRequirementDocuments: string[] })
          .openedRequirementDocuments
    ),
    [expectedUrl, expectedUrl, expectedUrl]
  )
  await page.getByRole("button", { name: "使用无效需求文档" }).click()
  await remoteLink.waitFor({ state: "detached" })

  await page.getByRole("button", { name: "打开测试工作区" }).click()
  const side = page.getByRole("complementary", { name: "设计侧栏" })
  const draft = page.getByTestId("design-draft")
  await draft.waitFor()
  // Resolve translucent theme colors against their actual ancestor backgrounds.
  const sidebarColors = async (element: Element): Promise<readonly [string, string]> => {
    const canvas = document.createElement("canvas")
    canvas.width = canvas.height = 1
    const ctx = canvas.getContext("2d")!
    const parents: Element[] = []
    for (let el: Element | null = element; el; el = el.parentElement) parents.unshift(el)
    await Promise.all(parents.flatMap((el) => el.getAnimations().map((a) => a.finished)))
    let background = ""
    for (const el of parents) {
      ctx.fillStyle = getComputedStyle(el).backgroundColor
      ctx.fillRect(0, 0, 1, 1)
      background = "rgb(" + [...ctx.getImageData(0, 0, 1, 1).data].slice(0, 3).join(", ") + ")"
    }
    ctx.fillStyle = getComputedStyle(element).color
    ctx.fillRect(0, 0, 1, 1)
    const foreground = "rgb(" + [...ctx.getImageData(0, 0, 1, 1).data].slice(0, 3).join(", ") + ")"
    return [foreground, background] as const
  }
  for (const theme of ["codex-dark", "nord-dark", "ayu-dark"]) {
    await setTheme(theme)
    const search = side.getByRole("searchbox", { name: "搜索设计" })
    await search.focus()
    assert.equal(await search.evaluate((el) => el.matches(":focus")), true)
    await search.hover()
    const running = side.getByText("运行中", { exact: true })
    const row = side.locator('[data-design-session-id="ds_theme_1"]')
    for (const label of [
      running,
      side.getByText("待审批", { exact: true }),
      side.getByText("刚刚", { exact: true }),
      side.getByRole("button", { name: "新建设计", exact: true }),
      side.getByRole("button", { name: "新建分组" }),
      side.getByRole("button", { name: "批量选择" }),
      side.getByRole("button", { name: "设计模式操作手册", exact: true })
    ]) {
      const colors = await label.evaluate(sidebarColors)
      assert.ok(contrast(...colors) >= 4.5, theme + " " + colors.join("/"))
    }
    await row.hover()
    await running.waitFor({ state: "hidden" })
    await row.getByRole("button", { name: /更多操作$/ }).waitFor()
    assert.ok(contrast(...(await row.getByText("主题 1").evaluate(sidebarColors))) >= 4.5, theme)
    await search.hover()
    await running.waitFor()
    await row.locator("[data-design-row]").focus()
    await row.getByRole("button", { name: "置顶", exact: true }).waitFor()
    await search.focus()
    assert.equal(await side.getByLabel("未读").count(), 3)
    await side.getByText("待审批", { exact: true }).waitFor()
    assert.equal(await draft.getByRole("button", { name: /发送/ }).isDisabled(), true)
    const blank = side.getByRole("button", { name: "新建空白画布", exact: true })
    await blank.hover()
    assert.equal(await blank.isEnabled(), true)
    for (const surface of [side, page.locator("header"), draft]) {
      const colors = await surface.evaluate((el) => {
        const style = getComputedStyle(el)
        return [style.color, style.backgroundColor] as const
      })
      assert.ok(contrast(...colors) >= 4.5, theme + " " + colors.join("/"))
    }
  }

  const editorPage = await browser.newPage()
  editorPage.setDefaultTimeout(5000)
  editorPage.on("pageerror", (error) => errors.push(error.message))
  const editorUrl = "https://design-theme.test/editor"
  const ticketRuntime = buildDesignCanvasRuntimeScript()
  for (const { scheme, ticket } of [
    { scheme: "light", ticket: false },
    { scheme: "dark", ticket: false },
    { scheme: "light", ticket: true },
    { scheme: "dark", ticket: true }
  ]) {
    const authored = prepareEditableSource(
      `<!doctype html><html data-design-preview-instance="contrast-fixture"><head>
        <style>:root{color-scheme:${scheme}} h1{font:700 20px sans-serif;letter-spacing:1px;text-align:center}</style>
      </head><body>
        <h1 id="white-source" style="color:white;background:black">白色文字</h1>
        <h1 id="dark-source" style="color:black;background:white">深色文字</h1>
      </body></html>`
    )
    const config = inspectEditableSource(authored, 0)
    const script = `var __name = (target) => target;\n${
      ticket
        ? ticketRuntime
        : `(${designDirectEditRuntime.toString()})(${JSON.stringify(config)})`
    }`
    const preview = authored.replace("</body>", () => `<script>${script}</script></body>`)
    const srcdoc = preview
      .replaceAll("&", "&amp;")
      .replaceAll('"', "&quot;")
      .replaceAll("<", "&lt;")
    await editorPage.route(
      editorUrl,
      (route) =>
        route.fulfill({
          contentType: "text/html",
          body: `<!doctype html><meta charset="utf-8"><iframe id="preview" style="width:640px;height:300px" sandbox="allow-scripts" srcdoc="${srcdoc}"></iframe>`
        }),
      { times: 1 }
    )
    await editorPage.goto(editorUrl)
    const frame = editorPage.frameLocator("#preview")
    assert.equal(await frame.locator("html").evaluate(() => window.origin), "null")
    if (ticket) {
      await editorPage.locator("#preview").evaluate((element, editable) => {
        const frame = element as HTMLIFrameElement
        frame.contentWindow!.postMessage(
          {
            type: "__design_editor_config",
            previewInstanceId: "contrast-fixture",
            config: editable
          },
          "*"
        )
      }, config)
    }
    await frame.locator('[data-design-host-runtime="editor"]').waitFor({ state: "attached" })
    for (const source of ["#white-source", "#dark-source"]) {
      await frame.locator(source).dblclick()
      // The editor textarea is mounted in the open shadow root. Query its
      // stable accessibility attribute directly because Chromium's role tree
      // can omit shadow-root textboxes while the element is being attached.
      const input = frame.locator('textarea[aria-label="编辑文字"]')
      await input.waitFor()
      const style = await input.evaluate((element) => {
        const css = getComputedStyle(element)
        return {
          color: css.color,
          background: css.backgroundColor,
          caret: css.caretColor,
          scheme: css.colorScheme,
          fontSize: css.fontSize,
          letterSpacing: css.letterSpacing,
          align: css.textAlign
        }
      })
      assert.ok(contrast(style.color, style.background) >= 4.5, `${scheme} ${source} editor text`)
      assert.equal(style.caret, style.color)
      assert.equal(style.scheme, scheme)
      assert.equal(style.fontSize, "20px")
      assert.equal(style.letterSpacing, "1px")
      assert.equal(style.align, "center")
      await input.fill("修改后取消")
      await input.press("Escape")
      await input.waitFor({ state: "detached" })
      assert.ok(!(await frame.locator(source).textContent())?.includes("修改后取消"))
    }
  }
  assert.deepEqual(errors, [])
  console.log(
    "Design dark-theme browser checks passed for batch switches, code removal and direct editing."
  )
} finally {
  await browser.close()
}
