/** Exercise the real controls and styles with local IPC fixtures only. */
import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import { resolve } from "node:path"
import { compile } from "@tailwindcss/node"
import { Scanner } from "@tailwindcss/oxide"
import { build } from "esbuild"
import { chromium } from "playwright"

type FixtureWindow = Window & { showTask: (source?: string, modelId?: string | null) => void }

async function main() {
  const renderer = resolve("src/renderer/src")
  const styles = await compile(
    readFileSync(resolve(renderer, "index.css"), "utf8").replace(
      /^@import "@fontsource[^\n]+\n/gm,
      ""
    ),
    { base: renderer, onDependency: () => {} }
  )
  const css = styles.build(
    new Scanner({
      sources: [{ base: renderer, pattern: "**/*.{ts,tsx}", negated: false }]
    }).scan()
  )
  const bundle = await build({
    bundle: true,
    write: false,
    jsx: "automatic",
    platform: "browser",
    alias: { "@/lib/store": resolve("tests/support/model-switcher-store.ts"), "@": renderer },
    define: { "process.env.NODE_ENV": '"production"' },
    stdin: {
      resolveDir: renderer,
      loader: "tsx",
      contents: `
      import { createRoot } from "react-dom/client"
      import { flushSync } from "react-dom"
      import { GeneralPanel } from "./components/customize/GeneralPanel"
      import { CreateScheduledTaskDialog } from "./components/customize/CreateScheduledTaskDialog"
      const root = createRoot(document.getElementById("root"))
      const modelId = "builtin:maodou-ultra"
      const models = [{ id: modelId, name: "闲时模型 Ultra", available: false, selectable: true },
        { id: "custom:disabled", name: "停用模型", available: false, selectable: false },
        ...Array.from({length: 120}, (_, i) => ({ id: "custom:" + i, name: "很长的模型名".repeat(12) + i, available: true }))]
      window.writes = []
      window.electron = {
        process: { platform: "darwin" }, getWindowCloseBehavior: async () => "ask",
        onWindowCloseBehaviorChanged: () => () => {}, getStartupView: async () => "thread",
        getAgentRuntimeSettings: async () => ({ recursionLimit: 60, workflowWorktreeTimeoutMinutes: 5, workflowWorktreeRemoveTimeoutMinutes: 5 }),
        getModelRetrySettings: async () => ({ maxRetries: null, statusOverrides: {} }),
        getNewThreadModelPriority: async () => "maodou",
        setNewThreadModelPriority: value => new Promise(resolve => {
          window.writes.push(value)
          window.finish = () => resolve(value)
        })
      }
      const save = async task => window.writes.push([task.modelId, task.modelSource])
      window.api = { models: { list: async () => models, getDefault: async () => modelId },
        workspace: { select: async () => "/fixture" }, scheduledTasks: { create: save, update: save } }
      window.showTask = (source, savedId = modelId) => {
        const task = source === "new" ? null : { id: "task", name: "任务", description: "描述", prompt: "提醒",
          taskType: "reminder", frequency: "weekly", workDir: "/fixture", modelId: savedId, modelSource: source }
        flushSync(() => root.render(<CreateScheduledTaskDialog key={source + "/" + savedId} open editTask={task} onSuccess={()=>{}} onOpenChange={()=>{}} />))
      }
      root.render(<GeneralPanel />)
    `
    }
  })
  const browser = await chromium.launch({
    headless: true,
    executablePath: process.env.CHROMIUM_EXECUTABLE_PATH
  })
  try {
    for (const viewport of [
      { width: 1280, height: 940 },
      { width: 390, height: 600 }
    ]) {
      const page = await browser.newPage({ viewport })
      const errors: string[] = []
      page.on("pageerror", (error) => errors.push(error.message))
      page.setDefaultTimeout(5000)
      await page.setContent('<div id="root" style="display:flex;height:100vh"></div>')
      await page.addStyleTag({ content: css })
      await page.addScriptTag({ content: bundle.outputFiles[0].text })
      const group = page.getByRole("radiogroup", { name: "新会话模型优先级" })
      await page.getByRole("radiogroup", { name: "会话步骤" }).locator(":checked").focus()
      await page.keyboard.press("Tab")
      for (const key of ["ArrowRight", "ArrowLeft"]) {
        await page.keyboard.press(key)
        await group.locator('[aria-disabled="true"]').first().waitFor({ state: "attached" })
        await page.keyboard.press("Space")
        await page.evaluate("window.finish()")
        await group.locator('[aria-disabled="false"]:checked').waitFor({ state: "attached" })
        assert(
          await group.locator(":checked").evaluate((input) => input === document.activeElement)
        )
      }
      assert.deepEqual(await page.evaluate("window.writes"), ["default", "maodou"])
      const model = page.getByRole("combobox", { name: /模型/ })
      const save = page.getByRole("button", { name: "保存", exact: true })
      for (const source of ["new", "user", "conversation", undefined]) {
        await page.evaluate((value) => (window as FixtureWindow).showTask(value), source)
        await model.locator('option[value="builtin:maodou-ultra"]').waitFor({ state: "attached" })
        if (source === "new") {
          await page.getByPlaceholder("例如：每日代码审查").fill("测试")
          await page.getByPlaceholder("简要描述这个任务的用途").fill("描述")
          await page.locator("textarea").fill("检查")
          await page.getByRole("button", { name: "浏览" }).click()
        }
        const inherited = source !== "new" && source !== "user"
        assert.match(
          await model.locator(":checked").innerText(),
          inherited ? /跟随全局路由/ : /固定使用/
        )
        await model.focus()
        await model.scrollIntoViewIfNeeded()
        assert(await model.evaluate((select) => select.getBoundingClientRect().right <= innerWidth))
        assert(
          await save.evaluate((button) => button.getBoundingClientRect().bottom <= innerHeight)
        )
        await save.click()
        assert.deepEqual(await page.evaluate("window.writes.at(-1)"), [
          "builtin:maodou-ultra",
          inherited ? source : "user"
        ])
        if (inherited) {
          await model.selectOption({ label: "固定使用闲时模型 Ultra" })
          await save.click()
          assert.deepEqual(await page.evaluate("window.writes.at(-1)"), [
            "builtin:maodou-ultra",
            "user"
          ])
          await model.selectOption("custom:119")
          assert.match((await model.getAttribute("title")) ?? "", /119$/)
          await save.click()
          assert.deepEqual(await page.evaluate("window.writes.at(-1)"), ["custom:119", "user"])
        }
      }
      for (const savedId of [null, "custom:deleted", "custom:disabled"]) {
        await page.evaluate((id) => (window as FixtureWindow).showTask("conversation", id), savedId)
        await model.locator('option[value="builtin:maodou-ultra"]').waitFor({ state: "attached" })
        await page.getByPlaceholder("简要描述这个任务的用途").fill("仅修改描述")
        if (savedId === null) {
          assert.equal(await model.inputValue(), "")
          assert.match(await model.locator(":checked").innerText(), /请选/)
          assert(await save.isDisabled())
        } else {
          assert.match(await model.locator(":checked").innerText(), /保留原模型/)
          await save.click()
          assert.deepEqual(await page.evaluate("window.writes.at(-1)"), [savedId, "conversation"])
        }
        await model.selectOption({ label: "固定使用闲时模型 Ultra" })
        await save.click()
        assert.deepEqual(await page.evaluate("window.writes.at(-1)"), [
          "builtin:maodou-ultra",
          "user"
        ])
      }
      assert.deepEqual(errors, [])
      console.log("PASS model settings", viewport)
      await page.close()
    }
  } finally {
    await browser.close()
  }
}
main().catch((error) => {
  console.error(error)
  process.exitCode = 1
})
