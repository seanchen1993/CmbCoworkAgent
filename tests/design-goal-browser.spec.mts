import assert from "node:assert/strict"
import { resolve } from "node:path"
import { build } from "esbuild"
import { createDesignVectorPreviewEsbuildPlugin } from "../scripts/design-vector-preview-runtime-plugin"
import { chromium } from "playwright"
import { designBrowserStyles } from "./support/design-browser-styles"

const css = await designBrowserStyles()
const bundle = await build({
  stdin: {
    resolveDir: process.cwd(),
    loader: "tsx",
    contents: `
      import { createRoot } from "react-dom/client"
      import { useState } from "react"
      import { installWorkspaceApi } from "./tests/support/design-workspace-api"
      import { useAppStore } from "@/lib/store"
      import { activateDesignMode } from "@/components/requirement/useProductModeController"
      import { DesignModeEntryView } from "@/components/design/DesignModeEntryView"
      import { DesignGoalPanel } from "@/components/design/DesignGoalPanel"
      installWorkspaceApi()
      activateDesignMode()
      function GoalChipFixture() {
        const [open, setOpen] = useState(false)
        const [controls, setControls] = useState<string[]>([])
        const projection = {
          state: {
            designSessionId: "ds_chip", goalId: "goal-chip", activeWindowId: "window-chip",
            objective: "完成画布", completionCondition: "通过布局检查", status: "complete", mode: "vector",
            turnsUsed: 2, maxTurns: 5, lastVerdict: "complete", lastReason: "完成", pausedReason: null,
            consecutiveParseFailures: 0, ledger: { progress: [], evidence: [], blockers: [] },
            baseline: { artifactRevision: 0, tweakRevision: 0, canvasRevision: 3 }, currentStage: "validation",
            modelId: "model", createdAt: 1, updatedAt: 1
          }, events: [], latestCheckpoint: null
        }
        return <div data-testid="goal-chip-fixture">
          <span data-testid="reveal-state">{open ? "chat-open" : "chat-hidden"}</span>
          {!open ? <DesignGoalPanel projection={projection} canvasOnly onControl={(command) => setControls((items) => [...items, command])} onRevealChat={() => setOpen(true)} /> : <div data-testid="revealed-chat">设计对话</div>}
          <output data-testid="chip-controls">{controls.join(",")}</output>
        </div>
      }
      function Fixture() {
        const sidebarCollapsed = useAppStore(s => s.sidebarCollapsed)
        const setSidebarWidth = () => {}
        return <div className="flex h-screen flex-col"><DesignModeEntryView sidebarWidth={280} sidebarCollapsed={sidebarCollapsed} onSidebarWidthChange={setSidebarWidth} /><GoalChipFixture /></div>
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
    "import.meta.env": JSON.stringify({}),
    "import.meta.url": "location.href"
  },
  plugins: [
    createDesignVectorPreviewEsbuildPlugin(),
    {
      name: "fixture-boundaries",
      setup(builder) {
        builder.onResolve({ filter: /\/lib\/thread-context$/ }, (args) =>
          args.importer.endsWith("/ThreadSearchDialog.tsx") || args.importer.endsWith("/ThreadSidebar.tsx")
            ? { path: "inactive-thread", namespace: "fixture" }
            : undefined
        )
        builder.onLoad({ filter: /^inactive-thread$/, namespace: "fixture" }, () => ({
          contents: "export const useThreadStateSelector = () => null; export const useThreadContext = () => ({ cleanupThread: () => {} }); export const useThreadStateSummaries = () => ({}); export const useAllStreamLoadingStates = () => ({})"
        }))
        builder.onLoad({ filter: /\/use-requirement-sidebar\.ts$/ }, () => ({ contents: "export const useRequirementSidebar = () => ({ directory: { setVisible: () => {} }, view: { rows: [] } })", loader: "tsx" }))
        builder.onLoad({ filter: /\/RequirementEntryView\.tsx$/ }, () => ({ contents: "export const RequirementEntryView = () => <div>需求列表夹具</div>", loader: "tsx" }))
      }
    }
  ]
})

const browser = await chromium.launch({ headless: true, executablePath: process.env.CHROMIUM_EXECUTABLE_PATH || undefined })
try {
  const page = await browser.newPage({ viewport: { width: 1440, height: 950 } })
  page.setDefaultTimeout(10000)
  const errors: string[] = []
  page.on("pageerror", (error) => errors.push(error.message))
  await page.route("https://design-goal.test/**", async (route) => {
    const path = new URL(route.request().url()).pathname
    if (path === "/app.js") return route.fulfill({ contentType: "text/javascript", body: bundle.outputFiles[0].text })
    if (path === "/app.css") return route.fulfill({ contentType: "text/css", body: css })
    return route.fulfill({ contentType: "text/html", body: '<!doctype html><meta charset="utf-8"><link rel="stylesheet" href="/app.css"><div id="root"></div><script src="/app.js"></script>' })
  })
  await page.goto("https://design-goal.test/")
  const draft = page.getByTestId("design-draft")
  await draft.waitFor()
  const input = draft.locator("textarea")
  const calls = () => page.evaluate(() => Reflect.get(window, "workspaceCalls")) as Promise<{
    sessionCreates: unknown[]
    transfers: Array<{ draftId: string; sessionId: string }>
    goalControls: Array<{ sessionId: string; message: string }>
    goalStateReads: number
  }>

  await input.fill("/goal status")
  await input.press("Enter")
  await page.waitForFunction(() => document.body.innerText.includes("当前草稿尚未创建设计会话"))
  assert.equal((await calls()).sessionCreates.length, 0)

  await input.fill("/goal 完成登录页面")
  await input.press("Enter")
  await page.waitForFunction(() => (Reflect.get(window, "workspaceCalls")?.goalControls?.length ?? 0) > 0)
  const materialized = await calls()
  assert.equal(materialized.sessionCreates.length, 1)
  assert.equal(materialized.transfers.length, 1)
  assert.equal(materialized.goalControls.at(-1)?.message, "/goal 完成登录页面")
  assert.equal(await page.evaluate(() => (Reflect.get(window, "workspaceTarget") as () => { kind: string })().kind), "session")
  await page.getByTestId("design-goal-panel").waitFor()
  const sessionInput = page.locator(".design-conversation textarea")

  await sessionInput.fill("/goal")
  await page.waitForTimeout(250)
  assert.equal(await page.getByText(/暂无可用技能|无匹配技能|技能加载失败/).count(), 0)

  await sessionInput.fill("检查并完成页面")
  await page.getByRole("button", { name: "设为 Goal", exact: true }).click()
  const panel = page.getByTestId("design-goal-panel")
  await panel.waitFor()
  assert.equal(await panel.getByText("validation", { exact: false }).count() > 0, true)
  assert.equal(await panel.getByText("轮次 1/5", { exact: false }).count() > 0, true)
  assert.equal(await panel.getByText("完成条件：页面通过校验并保存", { exact: false }).count() > 0, true)
  assert.equal(await panel.getByText("进展", { exact: true }).count(), 1)
  assert.equal(await panel.getByText("证据", { exact: true }).count(), 1)
  assert.equal(await panel.getByText("预览 index.html#sha256=0123456789abcdef", { exact: false }).count(), 1)
  assert.equal(await panel.getByText("评估：complete", { exact: false }).count(), 1)
  assert.equal(await panel.getByRole("button", { name: "暂停", exact: true }).count(), 1)

  const beforeReads = (await calls()).goalStateReads
  await page.getByRole("button", { name: "暂停", exact: true }).click()
  await page.getByRole("button", { name: "恢复", exact: true }).waitFor()
  await page.getByRole("button", { name: "恢复", exact: true }).click()
  await page.getByRole("button", { name: "清除", exact: true }).click()
  await page.waitForTimeout(100)
  assert.equal((await calls()).goalStateReads, beforeReads)

  const chip = page.getByTestId("design-goal-chip")
  await chip.waitFor()
  assert.equal(await page.getByTestId("reveal-state").innerText(), "chat-hidden")
  await chip.click()
  await page.getByTestId("revealed-chat").waitFor()
  assert.equal(await page.getByTestId("chip-controls").innerText(), "")

  assert.deepEqual(errors, [])
  console.log("design-goal browser E2E passed")
} finally {
  await browser.close()
}
