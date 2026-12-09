import assert from "node:assert/strict"
import { existsSync } from "node:fs"
import { resolve } from "node:path"
import { build } from "esbuild"
import { chromium, type Browser, type Page } from "playwright"
import type { CanvasThemeUpdate } from "../src/shared/design-canvas-theme"

type ThemeEvent = ["attach", Omit<CanvasThemeUpdate, "sequence">] | ["theme", CanvasThemeUpdate] | ["show"]

const origin = "https://canvas-fixture.invalid"
const fixture = await build({
  stdin: {
    resolveDir: process.cwd(),
    loader: "tsx",
    contents: `
      import React, { useState } from "react"
      import { createRoot } from "react-dom/client"
      import { DesignCreationPage } from "./src/renderer/src/components/design/DesignCreationPage"
      import { CanvasPixsoImportModal } from "./src/renderer/src/components/design/DesignModals"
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
        design: {
          sessions: {},
          listTemplates: async () => [],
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
        const [session, setSession] = useState(null)
        const [modal, setModal] = useState(false)
        const [menu, setMenu] = useState(false)
        const [pixso, setPixso] = useState(false)
        return <div style={{display:"flex",flexDirection:"column",height:650}}>
          {screen === "create" && <DesignCreationPage
            onBack={() => setScreen("gallery")} onEnterDesign={(selection) => { window.creationSelection = selection }}
            workspacePath="/local" workspaceLoading={false} onSelectWorkspace={() => {}}
            designSystemGroups={[]} selectedDesignSystemId={null} onDesignSystemChange={() => {}}
            onOpenSystemLibrary={() => {}} importingSource={null}
            onImportUrl={() => {}} onImportHtml={() => {}} onImportPrototypeZip={() => setPixso(true)}
            onImportFig={() => setModal(true)}
            onCreateCanvas={() => {
              setSession({ id:"ds_canvas_fixture", kind:"canvas", title:"本地组件", createdAt:1, updatedAt:1,
                canvas:{ source:"blank", revision:1, previewRevision:1 } })
              setScreen("canvas")
            }} />}
          {screen === "gallery" && <DesignGallery sessionIndex={session ? [session] : []}
            onOpen={() => setScreen("canvas")} onNew={() => setScreen("create")} onDelete={() => {}}
            workspacePath="/local" workspaceLoading={false} onSelectWorkspace={() => {}} onManageSystems={() => {}} />}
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
            stage={pixso ? { jobId:"pixso", fileName:"fixture.json", rootCount:2, diagnostics:[] } : null}
            progress={pixso ? "正在读取" : ""} error="" inserting={false} committing={false}
            onCancel={() => setPixso(false)} onCommit={() => { window.pixsoConfirmed = true; setPixso(false); }} />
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
    return path === "/app.js"
      ? route.fulfill({ contentType: "text/javascript", body: fixture.outputFiles[0].text })
      : route.fulfill({
          contentType: "text/html; charset=utf-8",
          body: '<!doctype html><div id="root"></div><script src="/app.js"></script>'
        })
  })
  await page.goto(origin)
  const output = page.getByRole("group", { name: "输出格式" })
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
  await output.getByRole("button", { name: "HTML" }).click()
  await page.getByRole("button", { name: "进入设计", exact: true }).click()
  assert.equal(
    await page.evaluate(() => Reflect.get(window, "creationSelection").outputMode),
    "html"
  )
  await page.getByRole("button", { name: /原型压缩包/ }).click()
  const pixso = page.getByRole("dialog", { name: "导入 Pixso 到新画布" })
  await pixso.getByText("fixture.json · 2 个顶层图层").waitFor()
  await pixso.getByRole("button", { name: "创建画布" }).click()
  assert.ok(await page.evaluate(() => Reflect.get(window, "pixsoConfirmed")))
  await pixso.waitFor({ state: "hidden" })
  await page.getByRole("button", { name: /导入 .fig 到画布/ }).click()
  await page.getByRole("dialog").waitFor()
  await page.getByRole("button", { name: "关闭对话框" }).click()
  await page.getByRole("button", { name: /新建空白画布/ }).click()
  const host = page.getByTestId("design-canvas-host")
  await host.waitFor()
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
  await page.evaluate(() => {
    Reflect.get(window, "setThemePreference")("codex-dark")
    Reflect.get(window, "setThemePreference")("ayu-dark")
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
  await page.emulateMedia({ colorScheme: "light" })
  await page.evaluate(() => {
    Reflect.get(window, "setThemePreference")("catppuccin-light")
    Reflect.get(window, "setThemeModePreference")("system")
  })
  await page.emulateMedia({ colorScheme: "dark" })
  await page.waitForFunction(() => Reflect.get(window, "themeEvents").at(-1)?.[1]?.theme.colorScheme === "dark")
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
