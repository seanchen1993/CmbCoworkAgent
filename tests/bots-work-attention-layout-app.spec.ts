/** Production Electron renderer with an interrupted work item in an isolated Bot database. */
import assert from "node:assert/strict"
import { mkdir, mkdtemp, rm } from "node:fs/promises"
import { createRequire } from "node:module"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { DatabaseSync } from "node:sqlite"
import { _electron, type Page } from "playwright"
import { BotStore } from "../src/main/bots/store"
import { NativeSqliteAdapter } from "../src/main/db/native-sqlite-adapter"
import { botTestAppOutput } from "./support/bot-test-app"

function seedInterruptedWork(database: string) {
  const db = new NativeSqliteAdapter(new DatabaseSync(database))
  try {
    const store = new BotStore(db)
    const bot = store.create({ name: "报表助手", instructions: "", color: "#895bdf", modelRef: null })
    const request = store.enqueue({ botId: bot.id, requestId: "setup", message: "整理今天的报表" })
    store.transition(request.id, "running")
    store.transition(request.id, "completed")
    const { work, task } = store.createWork({
      botId: bot.id, operationId: "daily-report", title: "查看今日报表", goal: "整理今日报表。"
    })
    store.transition(task.id, "running")
    store.transition(task.id, "interrupted")
    const example = store.createWork({ botId: bot.id, operationId: "inventory", title: "检查桌面文件清单", goal: "按资料用途整理文件。" })
    store.transition(example.task.id, "running")
    store.transition(example.task.id, "completed")
    return { bot, work, example: example.work }
  } finally {
    db.close()
  }
}

async function verifyWorkbenchLayout(page: Page, out: string, bot: { id: string; name: string }, work: { id: string; threadId: string; title: string }) {
  const ordinary = await page.evaluate(async ({ bot, work }) => {
    const api = window.api
    await api.bots.open(bot.id, work.id)
    await api.bots.conversations!.expose(bot.id, work.id)
    const link = await api.bots.conversations!.resolve(work.threadId)
    const ordinary = await api.threads.create({ title: "整理本周会议纪要", workspacePath: link!.workspacePath, agentMode: "normal" })
    const names = ["设计评审", "交付文档", "需求草案", "验收清单", "会议记录", "参考资料"]
    const table = ["| 文件夹 | 文件数 |", "| --- | ---: |", ...Array.from({ length: 36 }, (_, i) =>
      `| ${names[i % names.length]} · 第${Math.floor(i / names.length) + 1}周 | ${i % 5 + 1} |`)]
    await api.threads.appendMessages(work.threadId, [
      { id: "inventory-request", role: "user", content: "请帮我整理桌面上的文件，列出各个文件夹的文件数。", created_at: new Date() },
      { id: "inventory-answer", role: "assistant", content: "文件已经整理好了，共 36 个文件夹，按用途和周次排列。\n\n" + table.join("\n"), created_at: new Date() }
    ])
    return ordinary.thread_id
  }, { bot, work })
  await page.reload()
  const taskRow = page.locator(`[data-sidebar-thread-id="${work.threadId}"]`)
  const ordinaryRow = page.locator(`[data-sidebar-thread-id="${ordinary}"]`)
  await taskRow.click()
  const header = page.locator("[data-bot-task-header]")
  const scroll = page.locator(`[data-chat-thread-id="${work.threadId}"] [data-chat-scroll] > [data-radix-scroll-area-viewport]`)
  await header.getByRole("heading", { name: work.title }).waitFor()
  await scroll.getByRole("table").waitFor()
  for (const [theme, width, height] of [["dracula-dark", 1468, 824], ["codex-light", 1200, 780], ["dracula-dark", 980, 720], ["dracula-dark", 680, 700]] as const) {
    await page.setViewportSize({ width, height })
    if (width === 1468) await page.getByRole("button", { name: "隐藏右侧面板", exact: true }).click()
    if (width === 1200) await page.getByRole("button", { name: "显示右侧面板", exact: true }).click()
    await page.evaluate(theme => {
      const settings = JSON.stringify({ mode: theme === "codex-light" ? "light" : "dark", lightTheme: "codex-light", darkTheme: "dracula-dark" })
      localStorage.setItem("cmb:theme-settings", settings)
      window.dispatchEvent(new StorageEvent("storage", { key: "cmb:theme-settings", newValue: settings }))
    }, theme)
    await page.locator(`html[data-theme="${theme}"]`).waitFor()
    await scroll.evaluate(el => { el.scrollTop = 0 })
    await page.mouse.move(2, height - 2)
    await page.screenshot({ path: join(out, "artifacts", `workbench-task-${theme}-${width}.png`), animations: "disabled" })
    const top = await header.boundingBox()
    assert.ok(top)
    await scroll.evaluate(el => { el.scrollTop = 200 })
    await page.waitForFunction(() => (document.querySelector("[data-linked-bot-thread] [data-radix-scroll-area-viewport]")?.scrollTop ?? 0) >= 150)
    const viewport = await scroll.boundingBox(), scrolled = await header.boundingBox()
    assert.ok(viewport && scrolled)
    const gap = Math.round(viewport.y - (scrolled.y + scrolled.height))
    console.log("Workbench layout", JSON.stringify({ theme, width, pane: scrolled.width, headerHeight: scrolled.height, gap }))
    if (width === 1468) await page.screenshot({ path: join(out, "artifacts", "workbench-task-scrolled.png"), animations: "disabled" })
    assert.ok(gap >= 0 && gap < 3, "scrolled messages and notices start below the task header without a second inset")
    assert.ok(Math.abs(top.y - scrolled.y) < 1)
    assert.ok(await header.evaluate(el => el.scrollWidth <= el.clientWidth))
    await header.getByRole("button", { name: `返回「${bot.name}」的任务` }).click({ trial: true })
    await header.getByRole("button", { name: "更多任务操作" }).click()
    await page.getByRole("button", { name: "打开原电脑" }).waitFor()
    await page.keyboard.press("Escape")
  }
  await page.setViewportSize({ width: 1200, height: 780 })
  // The execution ended, but the task is still open until the user accepts it.
  const current = await page.evaluate(({ bot, work }) => window.api.bots.works!.get(bot.id, work.id), { bot, work })
  assert.equal(current.executionState, "completed")
  assert.equal(current.boardStatus, "in_progress")
  assert.equal((await header.getByRole("status").textContent())?.trim(), "进行中")
  const task = await taskRow.boundingBox(), other = await ordinaryRow.boundingBox()
  assert.ok(task && other && Math.abs(task.height - other.height) < 2, "managed and ordinary rows have one-line height")
  assert.equal(await taskRow.getByRole("img", { name: `由 ${bot.name} 管理` }).count(), 1)
  await ordinaryRow.click()
  await page.locator(`[data-chat-thread-id="${ordinary}"]`).waitFor()
  assert.equal(await header.count(), 0)
  await taskRow.getByRole("button", { name: work.title }).focus()
  await page.keyboard.press("Enter")
  await header.getByRole("button", { name: `返回「${bot.name}」的任务` }).click()
  await page.locator(`.bots-conversation [data-chat-thread-id="${work.threadId}"]`).waitFor()
  await page.locator(".bot-personal-header").getByRole("button", { name: `返回 ${bot.name} 主对话` }).click()
}

async function main() {
  const out = botTestAppOutput()
  const dir = await mkdtemp(join(tmpdir(), "bot-work-attention-"))
  const profile = join(dir, "profile")
  let app: Awaited<ReturnType<typeof _electron.launch>> | undefined
  try {
    await mkdir(join(profile, "bots"), { recursive: true })
    const { bot, work, example } = seedInterruptedWork(join(profile, "bots", "control.sqlite"))
    const env = Object.fromEntries(["PATH", "HOME", "SystemRoot", "WINDIR", "COMSPEC", "PATHEXT"].filter(k => process.env[k]).map(k => [k, process.env[k]!]))
    app = await _electron.launch({
      executablePath: createRequire(import.meta.url)("electron") as string,
      args: [join(out, "main/index.js"), "--user-data-dir=" + join(dir, "electron")],
      env: { ...env, CMB_COWORK_AGENT_HOME: profile, CMB_TASK_CARDS_MOCK: "1", CMB_E2E_DISABLE_GPU: "1",
        HTTP_PROXY: "http://127.0.0.1:9", HTTPS_PROXY: "http://127.0.0.1:9", NODE_USE_ENV_PROXY: "1" }
    })
    await app.context().route(/^https?:/, route => route.abort())
    const page = await app.firstWindow()
    await page.getByText("新任务", { exact: true }).first().waitFor()
    await page.evaluate(async ({ bot, work }) => {
      await window.api.bots.open(bot.id, work.id)
      await window.api.bots.open(bot.id)
      await window.api.threads.appendMessages(bot.threadId, [{
        id: "layout-reply", role: "assistant", content: "报表任务已中断，你可以打开任务查看详情。", created_at: new Date()
      }])
    }, { bot, work })
    await verifyWorkbenchLayout(page, out, bot, example)
    const main = page.locator(".bots-conversation")
    const header = main.locator(".bot-personal-header")
    const card = main.locator(".bot-task-attention")
    const interrupted = await page.evaluate(({ bot, work }) => window.api.bots.works!.get(bot.id, work.id), { bot, work })
    assert.equal(interrupted.executionState, "interrupted")
    const row = card.getByRole("button", { name: /查看今日报表.*进行中/ })
    await row.waitFor()
    await main.locator(`[data-chat-thread-id="${bot.threadId}"]`).waitFor()
    await main.getByText("报表任务已中断，你可以打开任务查看详情。", { exact: true }).waitFor()
    for (const width of [1280, 1000]) {
      await page.setViewportSize({ width, height: 760 })
      const head = await header.boundingBox(), notice = await card.boundingBox()
      assert.ok(head && notice)
      const gap = notice.y - head.y - head.height
      console.log(JSON.stringify({ width, headerHeight: head.height, gap }))
      await page.screenshot({
        path: join(out, "artifacts", `bot-work-attention-${width}.png`),
        clip: { ...head, height: Math.max(head.height, notice.y + notice.height - head.y) + 12 }
      })
      assert.ok(gap >= 0, "interrupted task card overlaps the main header")
      await header.locator(".bot-title-pill").click({ trial: true })
      await header.getByRole("button", { name: /^(查看|收起)执行过程$/ }).click({ trial: true })
      await header.getByRole("button", { name: /^(打开|关闭)详情$/ }).click({ trial: true })
      await row.locator("small").click({ trial: true })
    }
    await row.locator("small").click()
    await main.locator(`[data-chat-thread-id="${work.threadId}"]`).waitFor()
    await header.getByRole("button", { name: `返回 ${bot.name} 主对话` }).click()
    await row.waitFor()
    await page.evaluate(async ({ bot, work }) => {
      const current = await window.api.bots.works!.get(bot.id, work.id)
      await window.api.bots.works!.lifecycle({ botId: bot.id, workId: work.id,
        expectedVersion: current.version, operationId: "finish-test-work", action: "complete" })
    }, { bot, work })
    await card.waitFor({ state: "detached" })
    const head = await header.boundingBox(), transcript = await main.locator(":scope > .bot-conversation-content").boundingBox()
    assert.ok(head && transcript && Math.abs(head.y - transcript.y) <= 1, "chat floats under the header once the notice is gone")
    console.log("PASS: interrupted task layout, task navigation and floating header recovery")
  } finally {
    await app?.close()
    await rm(dir, { recursive: true, force: true })
  }
}

main().catch(error => { console.error(error); process.exitCode = 1 })
