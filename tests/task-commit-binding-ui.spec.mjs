import assert from "node:assert/strict"
import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises"
import { join, relative, resolve } from "node:path"
import { chromium } from "playwright"
import { createServer } from "vite"
import react from "@vitejs/plugin-react"
import tailwindcss from "@tailwindcss/vite"

const root = process.cwd()
const output = process.env.CMB_GIT_E2E_SCREENSHOT_DIR || resolve(root, "tests/screenshots")
await mkdir(output, { recursive: true })
const fixture = await mkdtemp(join(root, "tests", "task-commit-binding-"))
let server
let browser
try {
  await writeFile(
    join(fixture, "index.html"),
    '<!doctype html><html lang="zh-CN"><meta charset="utf-8"><body><main id="root"></main><script type="module" src="./main.jsx"></script></body></html>'
  )
  await writeFile(
    join(fixture, "main.jsx"),
    `
    import React from "react"
    import { createRoot } from "react-dom/client"
    import "/src/renderer/src/index.css"
    import { TaskCommitBindingControl } from "/src/renderer/src/components/git/TaskCommitBindingControl.tsx"
    import { AgentGitCommitDialog } from "/src/renderer/src/components/chat/AgentGitCommitDialog.tsx"
    import { Popover, PopoverContent, PopoverTrigger } from "/src/renderer/src/components/ui/popover.tsx"
    const cases = {
      chat: { surface: "default" },
      botInChat: { surface: "default", metadata: { botId: "bot-a" } },
      bot: { surface: "bot" },
      readOnly: { surface: "harness-project", readOnly: true },
      missingWorkspace: { surface: "harness-project", workspacePath: null },
      workflowChild: { surface: "harness-project", threadId: "task-A__wf_child" },
      feature: { surface: "harness-project" },
      design: { surface: "design" },
      project: { surface: "harness-feature-session" }
    }
    function Fixture() {
      const [review, setReview] = React.useState(false)
      const [view, setView] = React.useState("chat")
      const [settingsOpen, setSettingsOpen] = React.useState(false)
      const [container, setContainer] = React.useState(null)
      const trigger = React.useRef(null)
      return <>
        <select aria-label="测试会话" value={view} onChange={(event) => setView(event.target.value)}>
          {Object.keys(cases).map((name) => <option key={name}>{name}</option>)}
        </select>
        <TaskCommitBindingControl threadId="task-A" workspacePath="C:/tasks/order" readOnly={false}
          conversationSettings={{ container, trigger, close: () => setSettingsOpen(false) }}
          {...cases[view]} />
        <Popover open={settingsOpen} onOpenChange={setSettingsOpen}>
          <PopoverTrigger asChild><button ref={trigger}>更多会话设置</button></PopoverTrigger>
          <PopoverContent aria-label="会话设置">
            <div ref={setContainer} />
          </PopoverContent>
        </Popover>
        <button onClick={() => setReview(true)}>打开提交预览</button>
        {review && <AgentGitCommitDialog open threadId="task-A" workspacePath="C:/tasks/order"
          suggestedMessage="更新结算" suggestedGitWorktreePath="C:/code/payment-service"
          suggestedFileBasePath="C:/code/payment-service" suggestedFilePaths={["pay.ts"]}
          suggestedFileSelectionSource="pathspec" commitBindingVersion="v1"
          onCommitted={() => setReview(false)} onCancel={() => setReview(false)} />}
      </>
    }
    createRoot(document.querySelector("#root")).render(<Fixture />)
  `
  )
  server = await createServer({
    root,
    configFile: false,
    cacheDir: join(fixture, "cache"),
    logLevel: "error",
    plugins: [react({ include: /\.[jt]sx$/ }), tailwindcss()],
    optimizeDeps: { entries: [join(fixture, "index.html")] },
    resolve: { alias: { "@": resolve(root, "src/renderer/src") } },
    server: {
      host: "127.0.0.1",
      port: 0,
      fs: { allow: [root, await realpath(resolve(root, "node_modules"))] }
    }
  })
  await server.listen()
  browser = await chromium.launch().catch((error) => {
    if (process.platform === "win32") return chromium.launch({ channel: "msedge" })
    if (!(error instanceof Error) || !error.message.includes("Executable doesn't exist")) throw error
    return chromium.launch({ channel: "chrome", headless: true })
  })
  const page = await browser.newPage({ viewport: { width: 920, height: 580 } })
  page.on("pageerror", (error) => console.error(error))
  await page.addInitScript(() => {
    const primary = "C:/code/order-service"
    const external = "C:/code/payment-service"
    let binding = null
    const card = {
      taskKey: "PAY-51",
      taskName:
        "补全投产前的功能验收记录，逐项核对测试结论、投产时间及本次迭代的回归范围，更新验收清单与负责人",
      taskTypeName: "特性功能",
      columnFullName: "投产-投产-doing",
      taskAssigneeName: "陈晨",
      taskAssigneeLighted: true,
      priority: "HIGH",
      archived: false
    }
    window.confirmed = []
    window.commits = []
    window.bindingReads = []
    window.bindingOpens = []
    window.api = {
      taskCards: {
        list: async ({ includeArchived }) => ({
          success: true,
          cards: includeArchived ? [card, { ...card, taskKey: "PAY-52", archived: true }] : [card]
        })
      },
      workspace: {
        getGitPanelDiffs: async () => ({
          success: true,
          taskId: "task-A",
          changedFiles: ["pay.ts"],
          commitPreviewRevision: "r1",
          totals: { additions: 1, deletions: 0, fileCount: 1 },
          files: [
            {
              path: "pay.ts",
              status: "modified",
              diffLoaded: true,
              diff: "+pay",
              additions: 1,
              deletions: 0
            }
          ]
        }),
        commitWorktree: async (...args) => {
          window.commits.push(args)
          return { success: true }
        }
      },
      taskCommitBinding: {
        read: async (threadId) => {
          window.bindingReads.push(threadId)
          return binding
        },
        open: async (target) => (window.bindingOpens.push(target), {
          token: "editor",
          repositories: binding?.repositoryPaths ?? [primary],
          selected: binding?.repositoryPaths ?? [primary],
          cardNumber: binding?.cardNumber ?? "ORDER-2481",
          active: Boolean(binding)
        }),
        choose: async () => [external],
        save: async (_, cardNumber, repositoryPaths) => {
          binding = { cardNumber, repositoryPaths, version: "v1", workspacePath: "C:/tasks/order" }
          window.confirmed.push(binding)
          return binding
        },
        revoke: async () => {
          binding = null
        }
      }
    }
  })
  const { port } = server.httpServer.address()
  await page.goto(
    `http://127.0.0.1:${port}/${relative(root, fixture).split("\\").join("/")}/index.html`
  )
  const button = (name) => page.getByRole("button", { name, exact: true })
  const view = page.getByRole("combobox", { name: "测试会话" })
  for (const hiddenCase of ["chat", "bot", "readOnly", "missingWorkspace", "workflowChild"]) {
    await view.selectOption(hiddenCase)
    assert.equal(await button("任务提交设置").count(), 0, hiddenCase)
  }
  assert.deepEqual(await page.evaluate(() => window.bindingReads), [])
  await view.selectOption("design")
  await button("更多会话设置").click()
  await button("任务提交设置").click()
  await page.getByRole("dialog", { name: "本任务的 Git 提交" }).waitFor()
  assert.deepEqual(await page.evaluate(() => window.bindingOpens.at(-1)), { kind: "design", id: "task-A" })
  await page.keyboard.press("Escape")
  await page.getByRole("dialog", { name: "本任务的 Git 提交" }).waitFor({ state: "hidden" })
  await view.selectOption("feature")
  await button("任务提交设置").waitFor()
  await view.selectOption("project")
  await button("任务提交设置").click()
  await button("选择本地仓库").click()
  await page.getByRole("checkbox", { name: "C:/code/payment-service" }).waitFor()
  assert.equal(await page.evaluate(() => window.confirmed.length), 0)
  const dialog = page.getByRole("dialog")
  await dialog.screenshot({ path: join(output, "task-commit-binding.png"), animations: "disabled" })
  await page.getByRole("checkbox", { name: "C:/code/order-service" }).uncheck()
  await page.getByRole("checkbox", { name: "C:/code/payment-service" }).uncheck()
  assert.equal(await button("确认本任务授权").isDisabled(), true)
  await page.getByRole("checkbox", { name: "C:/code/payment-service" }).check()
  await button("确认本任务授权").click()
  await view.selectOption("chat")
  assert.equal(await button("ORDER-2481").count(), 0)
  assert.equal(await button("任务提交设置").count(), 0)
  await view.selectOption("project")
  await button("ORDER-2481").click()
  assert.deepEqual(await page.evaluate(() => window.confirmed[0].repositoryPaths), [
    "C:/code/payment-service"
  ])
  await button("清除预选任务卡").click()
  await button("确认本任务授权").click()
  await button("提交时选卡").click()
  assert.equal(await button("选择或输入任务卡号").isVisible(), true)
  await dialog.screenshot({
    path: join(output, "task-commit-repository-only.png"),
    animations: "disabled"
  })
  await button("取消").click()
  await button("打开提交预览").click()
  await button("选择任务卡片").waitFor()
  assert.equal(await button("确认提交").isDisabled(), true)
  await button("选择任务卡片").click()
  await page.getByPlaceholder("手动输入卡号").fill("PAY-51")
  await page.keyboard.press("Escape")
  await button("确认提交").click()
  const [[thread, message, files, options]] = await page.evaluate(() => window.commits)
  assert.equal(thread, "task-A")
  assert.equal(message, "PAY-51 #comment fix:更新结算 #CMBDevClaw")
  assert.deepEqual(files, ["pay.ts"])
  assert.equal(options.worktreePath, "C:/code/payment-service")
  assert.equal(options.commitBindingVersion, "v1")
  assert.equal(options.commitPreviewRevision, "r1")
  await button("提交时选卡").click()
  assert.equal(await button("选择或输入任务卡号").isVisible(), true)
  await button("撤销授权").click()
  await button("任务提交设置").waitFor()
  await page.setViewportSize({ width: 1200, height: 700 })
  await button("任务提交设置").click()
  await button("清除预选任务卡").click()
  await button("选择或输入任务卡号").click()
  const picker = page.locator('[data-slot="popover-content"]')
  await picker.getByText("1 张可选", { exact: true }).waitFor()
  // Click at the rendered position. Locator.click() could scroll a clipping ancestor first.
  async function clickVisibleCenter(target) {
    const point = await target.evaluate((el) => {
      const rect = el.getBoundingClientRect()
      const x = rect.left + rect.width / 2
      const y = rect.top + rect.height / 2
      return { x, y, visible: el.contains(document.elementFromPoint(x, y)) }
    })
    assert.ok(point.visible, "the control must receive pointer events at its visible position")
    await page.mouse.click(point.x, point.y)
  }
  const manual = picker.getByPlaceholder("手动输入卡号")
  await clickVisibleCenter(manual)
  await page.keyboard.type("MANUAL-52")
  assert.equal(await manual.inputValue(), "MANUAL-52")
  await button("含归档").click()
  await picker.getByText("2 张可选", { exact: true }).waitFor()
  const list = picker.locator(".overflow-y-auto")
  assert.ok(await list.evaluate((el) => el.scrollHeight > el.clientHeight))
  await list.hover()
  await page.mouse.wheel(0, 400)
  await page.waitForFunction(
    (el) => el.scrollTop + el.clientHeight >= el.scrollHeight - 1,
    await list.elementHandle()
  )
  await page.screenshot({
    path: join(output, "task-commit-binding-picker.png"),
    animations: "disabled"
  })
  await clickVisibleCenter(picker.getByRole("button", { name: /PAY-52/ }))
  await page.getByRole("button", { name: /^PAY-52 ·/ }).waitFor()
  await button("取消").click()
  const more = button("更多会话设置")
  const menu = page.getByRole("dialog", { name: "会话设置", exact: true })
  await view.selectOption("botInChat")
  await more.click()
  assert.equal(await menu.getByRole("button", { name: "任务提交设置" }).count(), 0)
  await page.keyboard.press("Escape")
  await view.selectOption("chat")
  assert.equal(await button("任务提交设置").count(), 0)
  await more.click()
  await menu.getByRole("button", { name: "任务提交设置" }).click()
  await menu.waitFor({ state: "hidden" })
  const editor = page.getByRole("dialog", { name: "本任务的 Git 提交", exact: true })
  await editor.getByRole("button", { name: "选择本地仓库" }).click()
  await editor.getByRole("checkbox", { name: "C:/code/payment-service" }).waitFor()
  await editor.getByRole("button", { name: "确认本任务授权" }).click()
  await editor.waitFor({ state: "hidden" })
  assert.equal(await button("ORDER-2481").count(), 0)
  await more.click()
  await menu.getByRole("button", { name: "任务提交设置" }).click()
  await editor.getByRole("button", { name: "撤销授权" }).click()
  await editor.waitFor({ state: "hidden" })
  await page.waitForFunction(() => document.activeElement?.textContent === "更多会话设置")
  console.log("Verified project and conversation bindings, commit confirmation and card picker hit targets.")
} finally {
  await browser?.close()
  await server?.close()
  await rm(fixture, { recursive: true, force: true })
}
