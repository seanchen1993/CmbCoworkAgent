/** Real desktop renderer and local Bot store. All names, tasks and bindings are fixtures. */
import assert from "node:assert/strict"
import { mkdir, mkdtemp, rm } from "node:fs/promises"
import { createRequire } from "node:module"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { DatabaseSync } from "node:sqlite"
import { _electron, type Locator, type Page } from "playwright"
import { botImScopeId } from "../src/main/bots/im-gateway-store"
import { BotStore } from "../src/main/bots/store"
import { NativeSqliteAdapter } from "../src/main/db/native-sqlite-adapter"
import { botTestAppOutput } from "./support/bot-test-app"
import { openBotChats } from "./support/open-bot-chats.cjs"
import { waitForBotAppState } from "./support/bot-app-state"

const progressTitle = "核对支付渠道的退款明细、异常交易和本周对账差异，等待财务部门审批"
const progressSummary = "已核对 3 个渠道的退款明细，等待财务审批。"

function seed(database: string) {
  const db = new NativeSqliteAdapter(new DatabaseSync(database))
  try {
    const store = new BotStore(db)
    const bot = store.create({ name: "小泽", instructions: "整理产品反馈，跟进每周交付。", color: "#188a81", modelRef: null })
    const other = store.create({ name: "小青", instructions: "", color: "#5681c8", modelRef: null })
    for (const id of [bot.id, other.id]) {
      const intro = store.introduce(id)!
      store.transition(intro.id, "running")
      store.transition(intro.id, "completed")
    }
    const historyStart = Date.now() - 50 * 60_000
    for (let i = 1; i <= 48; i++) {
      const { work, task } = store.createWork({ botId: other.id, operationId: "history-" + i,
        title: i === 47 ? progressTitle : "交付核对 " + i, goal: "检查交付记录" })
      store.transition(task.id, "running")
      store.transition(task.id, "completed")
      if (i === 47) {
        const { boardEpoch, followupEpoch } = store.getBoardWork(work.id)
        store.setBotWorkFollowup({ ...task, claimedBoardEpoch: boardEpoch, claimedFollowupEpoch: followupEpoch },
          { runAt: "2099-11-01T09:00:00+08:00", reason: "等待财务审批" })
      } else if (i === 48) {
        store.saveBoardWorkWakeup({ workId: work.id, mode: "remind_only", frequency: "once",
          enabled: true, runAt: "2099-11-02T16:30:00+08:00", reason: "核对交付结果" })
      }
      // The oldest task has a new result, beyond the first 40 directory entries.
      db.run("UPDATE bot_work_items SET created_at=? WHERE id=?", [historyStart + i * 30_000, work.id])
      db.run("UPDATE bot_activity SET preview=?,updated_at=? WHERE kind='work' AND id=?",
        ["第 " + i + " 份交付已核对，详细结果请查看原任务。", historyStart + (i === 1 ? 49 : i) * 60_000, work.id])
      if (i === 47) {
        const { boardEpoch } = store.getBoardWork(work.id)
        for (let attempt = 0; attempt <= 6; attempt++) {
          const checkedAt = historyStart + 48.5 * 60_000 + attempt * 10_000
          store.transitionBoardStatusWithCas(work.id, boardEpoch, "in_progress", "in_progress", {
            lastCheck: { status: "waiting_external", checkedAt, waitingOn: "财务审批",
              summary: attempt ? "仍未审批" : progressSummary }
          })
        }
        store.transitionBoardStatusWithCas(work.id, boardEpoch, "in_progress", "in_progress", {
          lastCheck: { status: "unchanged", checkedAt: historyStart + 49.8 * 60_000, summary: "无变化" }
        })
      }
    }
    const titles = ["整理产品反馈", "准备演示材料", "已交付的周报"]
    const works = titles.map((title, i) => {
      const { work, task } = store.createWork({ botId: bot.id, operationId: "work-" + i, title, goal: title })
      store.transition(task.id, "running")
      store.transition(task.id, "completed")
      return work
    })
    const finished = store.getWork(bot.id, works[2].id)
    store.changeWork(bot.id, finished.id, finished.version, "finish-weekly", "complete")
    store.saveSchedule(bot.id, { name: "每周交付回顾", message: "整理本周交付。", frequency: "weekly",
      weekday: 5, runAtTime: "17:00", enabled: false }, null, undefined, undefined,
      { workId: works[0].id, operationId: "schedule-weekly" })
    for (const [i, name] of ["发布检查", "每周复盘", "清点待办", "汇总反馈"].entries()) {
      store.saveSchedule(bot.id, { name, message: name, frequency: "weekly", weekday: 3,
        runAtTime: "17:00", enabled: false }, null, undefined, undefined,
        { workId: works[0].id, operationId: "schedule-extra-" + i })
    }
    const group = store.saveGroup({ name: "交付小组", memberIds: [bot.id, other.id] })
    const imTitle = "设计协作群"
    const route = store.imGateway.register("test", "owner", {
      id: "group-binding", botId: bot.id, kind: "group", label: imTitle, peerLabel: imTitle,
      version: 1, state: "active", conversationKey: "group-conversation",
      createdAt: new Date().toISOString(), expiresAt: new Date(Date.now() + 86_400_000).toISOString()
    })
    store.im.importImBinding({ id: route.id, botId: bot.id, kind: "group", label: imTitle,
      channelKey: botImScopeId("test", "owner", "group-conversation"), version: 1 })
    const { work: groupWork, task: groupTask } = store.createWork({ botId: bot.id, operationId: "group-check",
      imConversationId: route.id, title: "核对群内演示时间", goal: "确认演示排期。" })
    store.transition(groupTask.id, "running")
    store.transition(groupTask.id, "completed")
    store.saveBoardWorkWakeup({ workId: groupWork.id, mode: "check_in",
      frequency: "weekdays", enabled: false, runAtTime: "09:00" })
    const routeB = store.imGateway.register("test", "owner", {
      ...route.binding, id: "group-binding-b", label: "资料协作群", peerLabel: "资料协作群", conversationKey: "group-b"
    })
    store.im.importImBinding({ id: routeB.id, botId: bot.id, kind: "group", label: "资料协作群",
      channelKey: botImScopeId("test", "owner", "group-b"), version: 1 })
    const sameName = [undefined, route.id, routeB.id].map((imConversationId, index) => {
      const marker = ["个人核对结论", "设计组核对结论", "资料组核对结论"][index]
      const { work, task } = store.createWork({ botId: bot.id, operationId: "isolation-" + index,
        title: "同名周报", goal: marker, imConversationId })
      store.transition(task.id, "running")
      store.transition(task.id, "waiting_user")
      store.transition(task.id, "running")
      store.transition(task.id, "completed")
      // Seed the same visible update as the original thread without starting a model review.
      db.run("UPDATE bot_activity SET preview=? WHERE kind='work' AND id=?", [marker + "已完成", work.id])
      return { id: work.id, threadId: work.threadId, marker, imConversationId }
    })
    const target = works[0]
    store.transitionBoardStatusWithCas(target.id, store.getBoardWork(target.id).boardEpoch, "in_progress", "in_progress", {
      lastCheck: { status: "progressed", checkedAt: Date.now(), summary: "已整理 3 条导出报表的改进建议。" }
    })
    const request = store.enqueue({ botId: bot.id, requestId: "feedback-progress", message: "反馈里提到最多的是什么？",
      workReference: { botId: bot.id, workId: target.id, threadId: target.threadId,
        parentThreadId: bot.threadId, title: target.title } })
    store.transition(request.id, "running")
    store.transition(request.id, "completed")
    return { bot, work: target, finished, group, imTitle, groupWork, sameName }
  } finally {
    db.close()
  }
}

async function checkCards(pane: Locator, labels: string[], screenshot: string) {
  const stack = pane.locator(".bot-detail-cards")
  const cards = await stack.locator(":scope > *").evaluateAll(nodes => nodes.map(node => {
    const element = node as HTMLElement
    const style = getComputedStyle(element)
    const rect = element.getBoundingClientRect()
    return {
      label: element.getAttribute("aria-label") ?? element.querySelector("summary")?.textContent?.trim(),
      left: rect.left, width: rect.width, border: style.borderTopWidth, radius: style.borderRadius,
      background: style.backgroundColor, overflow: element.scrollWidth - element.clientWidth
    }
  }))
  assert.deepEqual(cards.map(card => card.label), labels)
  for (const card of cards) {
    assert.equal(card.border, "1px", card.label)
    assert.ok(parseFloat(card.radius) > 0 && card.radius === cards[0].radius, card.label)
    assert.equal(card.background, cards[0].background, card.label)
    assert.ok(Math.abs(card.left - cards[0].left) < 1 && Math.abs(card.width - cards[0].width) < 1, card.label)
    assert.ok(card.overflow <= 1, card.label)
  }
  // Capture the viewport the user actually sees, including identity and navigation.
  const inFirstScreen = await pane.evaluate(aside => {
    const card = aside.querySelector(".bot-detail-card")!.getBoundingClientRect()
    const view = aside.getBoundingClientRect()
    return card.top >= view.top && card.bottom <= view.bottom
  })
  assert.ok(inFirstScreen, "settings completely visible on entry")
  const samples = await pane.evaluate(aside => {
    const ctx = document.createElement("canvas").getContext("2d")!
    return [
      [".bot-detail-row-copy small", ".bot-detail-card"],
      ['[role="tab"][data-state="inactive"]', ".bot-detail-tabs"]
    ].map(([text, background]) => [
      getComputedStyle(aside.querySelector(text)!).color,
      getComputedStyle(aside.querySelector(background)!).backgroundColor
    ].map(color => {
      ctx.fillStyle = color
      ctx.fillRect(0, 0, 1, 1)
      return Array.from(ctx.getImageData(0, 0, 1, 1).data).slice(0, 3)
    }))
  })
  const luminance = (rgb: number[]) => {
    const [r, g, b] = rgb.map(byte => {
      const s = byte / 255
      return s <= .04045 ? s / 12.92 : ((s + .055) / 1.055) ** 2.4
    })
    return .2126 * r + .7152 * g + .0722 * b
  }
  const contrast = samples.map(colors => {
    const [fg, bg] = colors.map(luminance)
    return (Math.max(fg, bg) + .05) / (Math.min(fg, bg) + .05)
  })
  assert.ok(contrast.every(ratio => ratio >= 4.5), "readable secondary labels and inactive tabs")
  console.log("Secondary text and tab contrast", contrast.map(ratio => ratio.toFixed(2)))
  await pane.screenshot({ path: screenshot, animations: "disabled" })
  console.log("PASS: " + labels.join(" / ") + " (" + Math.round(cards[0].width) + "px)")
}

async function verifyTaskAssignee(page: Page) {
  const switcher = page.getByRole("group", { name: "视图切换" })
  await switcher.getByRole("button", { name: /^任务视图/ }).click()
  const board = page.getByRole("region", { name: "任务看板", exact: true })
  await board.getByRole("button", { name: "新建任务", exact: true }).click()
  const dialog = page.getByRole("dialog", { name: "新建任务", exact: true })
  const goal = dialog.getByRole("textbox", { name: "任务要求" })
  const submit = dialog.getByRole("button", { name: "创建任务" })
  const text = "核对本周报表。\n单独列出缺失的记录。"
  await goal.fill(text)
  assert.ok(await submit.isDisabled())
  await dialog.getByRole("button", { name: "选择负责 Bot" }).click()
  const search = page.getByRole("combobox", { name: "搜索 Bot" })
  await search.fill("小青")
  await search.press("Enter")
  const selected = dialog.getByRole("button", { name: "负责 Bot，小青" })
  await selected.click()
  await search.fill("周报助手")
  await search.press("Enter")
  const editor = page.getByRole("dialog", { name: "创建新 Bot" })
  assert.equal(await editor.getByRole("textbox", { name: "Bot 名称" }).inputValue(), "周报助手")
  await editor.getByRole("button", { name: "取消" }).click()
  assert.equal(await goal.inputValue(), text)
  await selected.click()
  await search.fill("周报助手")
  await page.getByRole("button", { name: /^新建 Bot.*周报助手/ }).click()
  await editor.getByRole("button", { name: "创建并选用" }).click()
  await dialog.getByRole("button", { name: "负责 Bot，周报助手" }).waitFor()
  assert.equal(await goal.inputValue(), text)
  await submit.click()
  await board.getByText("核对本周报表", { exact: true }).waitFor()
  const saved = await page.evaluate(async () => {
    const api = window.api.bots.board!
    const owners = (await api.bots!()).filter(bot => bot.name === "周报助手")
    const drafts = (await api.query({ scope: "all" })).todo.items.filter(item => item.botId === owners[0]?.id)
    return { owners: owners.length, drafts: drafts.length, goal: drafts[0] && (await api.get(drafts[0].id)).goal }
  })
  assert.deepEqual(saved, { owners: 1, drafts: 1, goal: text })
  await switcher.getByRole("button", { name: /^Bots/ }).click()
  console.log("PASS: task creation preserves the draft and uses the new Bot with an automatic title")
}

async function main() {
  const out = botTestAppOutput()
  const dir = await mkdtemp(join(tmpdir(), "bots-details-cards-"))
  const profile = join(dir, "profile")
  const artifacts = join(out, "artifacts")
  let app: Awaited<ReturnType<typeof _electron.launch>> | undefined
  try {
    await mkdir(join(profile, "bots"), { recursive: true })
    await mkdir(artifacts, { recursive: true })
    const { bot, work, finished, group, imTitle, groupWork, sameName } = seed(join(profile, "bots", "control.sqlite"))
    const env = Object.fromEntries(["PATH", "HOME", "SystemRoot", "WINDIR", "COMSPEC", "PATHEXT"]
      .filter(key => process.env[key]).map(key => [key, process.env[key]!]))
    app = await _electron.launch({
      executablePath: createRequire(import.meta.url)("electron") as string,
      args: [join(out, "main/index.js"), "--user-data-dir=" + join(dir, "electron")],
      env: { ...env, CMB_COWORK_AGENT_HOME: profile, CMB_TASK_CARDS_MOCK: "1", CMB_E2E_DISABLE_GPU: "1",
        HTTP_PROXY: "http://127.0.0.1:9", HTTPS_PROXY: "http://127.0.0.1:9", NODE_USE_ENV_PROXY: "1" }
    })
    await app.context().route(/^https?:/, route => route.abort())
    const page = await app.firstWindow()
    page.on("pageerror", error => console.error("Renderer:", error.message))
    page.setDefaultTimeout(12_000)
    await page.setViewportSize({ width: 1280, height: 800 })
    await page.getByText("新任务", { exact: true }).first().waitFor()
    await page.evaluate(async ({ id, works }) => {
      for (const work of works) {
        await window.api.bots.open(id, work.id)
        await window.api.threads.appendMessages(work.threadId, [{
          id: "answer-" + work.id, role: "assistant", content: work.marker + "已完成", created_at: new Date()
        }])
      }
    }, { id: bot.id, works: sameName })
    const fifthRoutine = await page.evaluate(async ({ id, threadId }) => {
      const api = window.api
      await api.bots.open(id)
      const routines = (await api.bots.snapshot()).schedules.filter(item => item.botId === id)
      const target = routines[4]
      const now = new Date()
      await api.threads.appendMessages(threadId, [
        { id: "routine-request", role: "user", content: "请把这件事安排成例行任务。", created_at: now },
        { id: "routine-call", role: "assistant", content: "", created_at: now,
          tool_calls: [{ id: "routine-save", name: "bot_schedule", args: { action: "save" } }] },
        { id: "routine-receipt", role: "tool", name: "bot_schedule", tool_call_id: "routine-save",
          content: JSON.stringify(target), created_at: now },
        { id: "routine-reply", role: "assistant", content: "例行任务已安排。", created_at: now },
        { id: "feedback-progress", role: "user", content: "反馈里提到最多的是什么？", created_at: now },
        { id: "feedback-answer", role: "assistant", content: "主要是希望简化导出报表的步骤。", created_at: now },
        ...Array.from({ length: 18 }, (_, i) => ({
          id: "later-" + i, role: i % 2 ? "assistant" as const : "user" as const,
          content: i % 2 ? "已记录。" : "后续讨论 " + (i / 2 + 1), created_at: now
        }))
      ])
      return { id: target.id, name: target.name, initialIds: routines.map(item => item.id) }
    }, { id: bot.id, threadId: bot.threadId })
    await openBotChats(page)
    await page.getByRole("group", { name: "视图切换" }).getByRole("button", { name: /^Bots/ }).click()
    const sidebar = page.locator(".bots-sidebar")
    await sidebar.getByText(bot.name, { exact: true }).first().click()
    const pane = page.getByRole("complementary", { name: "Bot 详情" })
    const tasks = pane.getByRole("region", { name: "任务", exact: true })
    const settings = pane.getByRole("region", { name: "Bot 设置" })
    await sidebar.getByText("小青", { exact: true }).first().click()
    const plans = pane.getByRole("region", { name: "例行任务", exact: true })
    await plans.getByText("Bot 跟进 · 11-01 09:00").waitFor()
    await plans.getByText("仅提醒我 · 11-02 16:30").waitFor()
    assert.equal(await plans.locator(".bot-schedule-row").count(), 2)
    await plans.screenshot({ path: join(artifacts, "bot-wakeup-list.png"), animations: "disabled" })
    const history = pane.locator(".bot-detail-activity")
    const rows = history.locator(".bot-recent-entry")
    const more = history.getByRole("button", { name: "加载更多" })
    await history.getByRole("button", { name: "查看任务：交付核对 1", exact: true }).waitFor()
    assert.equal(await rows.count(), 2)
    await rows.nth(1).getByText(progressSummary, { exact: true }).waitFor()
    assert.deepEqual(await history.locator(".bot-recent-title").allTextContents(), ["交付核对 1", progressTitle])
    await history.screenshot({ path: join(artifacts, "bot-recent-summary.png"), animations: "disabled" })
    await rows.nth(1).getByRole("button", { name: "查看任务：" + progressTitle }).press("Enter")
    const timeline = page.getByRole("list", { name: "任务动态" })
    await timeline.getByText(progressSummary, { exact: true }).waitFor()
    assert.equal(await timeline.getByRole("listitem").count(), 2)
    assert.match(await timeline.getByRole("listitem").first().innerText(), /等待外部处理/)
    assert.doesNotMatch(await timeline.innerText(), /仍未审批|无变化|跟进检查|跟进核查|例行任务触发/)
    await timeline.screenshot({ path: join(artifacts, "bot-recent-timeline.png"), animations: "disabled" })
    const workPreview = page.getByRole("region", { name: "任务预览", exact: true })
    assert.equal(await workPreview.getByRole("button", { name: /返回任务列表|关闭任务预览/ }).count(), 0)
    const previewTitle = workPreview.getByRole("heading", { name: progressTitle })
    const actions = workPreview.getByRole("group", { name: "任务操作", exact: true })
    const titleBounds = await previewTitle.boundingBox()
    for (const name of ["引用任务", "打开聊天"]) {
      const bounds = await actions.getByRole("button", { name, exact: true }).boundingBox()
      assert.ok(bounds && titleBounds && bounds.y + bounds.height <= titleBounds.y, "操作区不挤占长标题")
    }
    const previewHeight = (await workPreview.boundingBox())!.height
    await workPreview.getByRole("button", { name: "最近回复" }).click()
    assert.equal((await workPreview.boundingBox())!.height, previewHeight, "切换内容时预览高度不变")
    await workPreview.getByRole("button", { name: "任务进展" }).click()
    await timeline.getByText(progressSummary, { exact: true }).waitFor()
    await previewTitle.click()
    await workPreview.screenshot({ path: join(artifacts, "bot-progress-preview.png"), animations: "disabled" })
    const composer = page.locator(".bots-conversation").locator('textarea:visible, [contenteditable="true"]:visible').first()
    await composer.click()
    await timeline.waitFor({ state: "detached" })
    await workPreview.waitFor({ state: "detached" })
    assert.ok(await composer.evaluate(node => node === document.activeElement), "外部点击后输入框保留焦点")
    await more.press("Enter")
    assert.equal(await rows.count(), 7)
    assert.ok(await rows.nth(2).evaluate(row => row.contains(document.activeElement)))
    const activityList = history.locator(".bot-recent-list")
    const thumb = () => activityList.evaluate(el => getComputedStyle(el, "::-webkit-scrollbar-thumb").backgroundColor)
    await activityList.hover()
    assert.equal(await thumb(), "rgba(0, 0, 0, 0)")
    const width = await activityList.evaluate(el => el.clientWidth)
    await page.mouse.wheel(0, -85)
    await history.locator(".bot-recent-list[data-scrolling]").waitFor()
    assert.notEqual(await thumb(), "rgba(0, 0, 0, 0)")
    assert.equal(await activityList.evaluate(el => el.clientWidth), width)
    await history.locator(".bot-recent-list[data-scrolling]").waitFor({ state: "detached" })
    assert.equal(await thumb(), "rgba(0, 0, 0, 0)")
    await history.screenshot({ path: join(artifacts, "bot-activity-more.png"), animations: "disabled" })
    await page.setViewportSize({ width: 1000, height: 750 })
    await tasks.getByRole("button", { name: "搜索任务" }).click()
    await tasks.getByRole("textbox", { name: "搜索任务" }).fill("交付核对 48")
    await tasks.getByText("交付核对 48", { exact: true }).waitFor()
    for (const count of [12, 17, 22, 27, 32, 37, 42, 47, 48]) {
      await more.click()
      await rows.nth(count - 1).waitFor()
      assert.equal(await rows.count(), count)
    }
    assert.equal(await more.count(), 0)
    assert.equal(new Set(await history.locator(".bot-recent-title").allTextContents()).size, 48)
    assert.ok(await history.locator(".bot-recent-list").evaluate(el =>
      el.scrollTop > 0 && el.scrollHeight > el.clientHeight && el.scrollWidth <= el.clientWidth))
    await history.screenshot({ path: join(artifacts, "bot-activity-history.png"), animations: "disabled" })
    await rows.last().getByRole("button", { name: "引用任务：交付核对 2", exact: true }).press("Enter")
    const reference = page.getByRole("group", { name: "引用的任务" })
    await reference.getByText("交付核对 2", { exact: true }).waitFor()
    await reference.getByRole("button", { name: "取消引用任务" }).click()
    await history.getByRole("button", { name: "收起", exact: true }).click()
    assert.equal(await rows.count(), 2)
    assert.equal(await history.locator(".bot-recent-list").evaluate(el => el.scrollTop), 0)
    await tasks.getByRole("textbox", { name: "搜索任务" }).press("Escape")
    await more.click()
    await plans.screenshot({ path: join(artifacts, "bot-wakeup-narrow.png"), animations: "disabled" })
    assert.ok(await plans.evaluate(el => el.scrollWidth <= el.clientWidth))
    assert.ok(await plans.locator("small").evaluateAll(rows => rows.every(row => row.scrollWidth <= row.clientWidth)))
    await plans.getByRole("button", { name: "改期" }).press("Enter")
    const move = page.getByRole("dialog", { name: "调整跟进时间" })
    assert.equal(await move.getByLabel("关联任务").inputValue(), progressTitle)
    await move.locator('input[type="datetime-local"]').fill("2099-11-01T12:30")
    await move.screenshot({ path: join(artifacts, "bot-wakeup-move.png"), animations: "disabled" })
    await move.getByRole("button", { name: "保存" }).click()
    await plans.getByText("Bot 跟进 · 11-01 12:30").waitFor()
    await plans.getByRole("button", { name: "暂停例行任务" }).press("Enter")
    await plans.getByText("仅提醒我 · 已暂停").waitFor()
    await plans.getByRole("button", { name: "启用例行任务" }).press("Enter")
    await plans.getByText("仅提醒我 · 11-02 16:30").waitFor()
    await plans.getByRole("button", { name: "改期" }).click()
    await move.getByRole("button", { name: "取消预约" }).click()
    await page.getByRole("dialog").getByRole("button", { name: "确认取消" }).click()
    await page.getByRole("dialog").waitFor({ state: "hidden" })
    await plans.getByText("仅提醒我 · 11-02 16:30").waitFor()
    await plans.getByText(/Bot 跟进/).waitFor({ state: "detached" })
    assert.equal(await plans.locator(".bot-schedule-row").count(), 1)
    console.log("PASS: reschedule and cancel a Bot follow-up, pause and resume a user reminder")
    await sidebar.getByText(bot.name, { exact: true }).first().click()
    await page.setViewportSize({ width: 1280, height: 800 })
    console.log("PASS: activity pages across 48 works, keyboard, narrow scroll, independent search and collapse")
    const audienceIds = await page.evaluate(async ({ id, groups }) => {
      const api = window.api.bots.works!
      return Promise.all(groups.map(async groupId =>
        (await api.activityPage!(id, groupId)).items.map(item => item.id)))
    }, { id: bot.id, groups: sameName.map(row => row.imConversationId) })
    for (const [index, current] of sameName.entries()) {
      assert.deepEqual(audienceIds[index].filter(id => sameName.some(row => row.id === id)), [current.id])
      if (index) await sidebar.getByRole("button", { name: "招乎群聊：" + (index === 1 ? imTitle : "资料协作群") }).click()
      const targetPane = index ? page.getByRole("complementary", { name: "招乎群详情" }) : pane
      const row = targetPane.locator('[data-work-id="' + current.id + '"]')
      const body = row.getByRole("button", { name: "预览任务：同名周报" })
      const arrow = row.getByRole("button", { name: "进入任务：同名周报" })
      await arrow.waitFor()
      const groupPlan = targetPane.locator(".bot-schedule-row").filter({ hasText: groupWork.title })
      if (index === 1) await groupPlan.getByText("定时检查 · 已暂停").waitFor()
      else assert.equal(await groupPlan.count(), 0)
      await row.locator(".bot-work-unread").waitFor()
      assert.equal(await targetPane.locator(".bot-work-list").getByText("同名周报", { exact: true }).count(), 1)
      const recent = targetPane.locator(".bot-detail-activity")
      if (!index) {
        const more = recent.getByRole("button", { name: "加载更多" })
        await recent.getByText("已整理 3 条导出报表的改进建议。", { exact: true }).waitFor()
        assert.doesNotMatch(await recent.innerText(), /反馈里提到最多的是什么/)
        await more.waitFor()
        assert.equal(await recent.locator(".bot-recent-entry").count(), 2)
        await more.press("Enter")
        assert.ok(await recent.locator(".bot-recent-entry").count() > 2)
        await recent.getByRole("button", { name: "收起", exact: true }).click()
      }
      await recent.getByText(current.marker + "已完成", { exact: true }).waitFor()
      const chip = page.getByRole("group", { name: "引用的任务" })
      for (const entry of [row, recent]) {
        await entry.getByRole("button", { name: "引用任务：同名周报" }).press("Enter")
        await chip.getByText("同名周报", { exact: true }).waitFor()
        await page.waitForFunction(() => document.activeElement?.matches("textarea, [contenteditable=true]"))
        await chip.getByRole("button", { name: "取消引用任务" }).click()
        await chip.waitFor({ state: "detached" })
      }
      assert.equal(await recent.getByText(/任务有新结果 · 原任务/).count(), 0)
      const origin = index ? page.locator("main [data-chat-thread-id]:visible").first()
        : page.locator('[data-chat-thread-id="' + bot.threadId + '"]')
      await origin.waitFor()
      if (index === 0) await body.getByText("同名周报", { exact: true }).click()
      if (index === 1) await body.locator("small").click()
      if (index === 2) await body.locator(".bot-work-state-icon").click()
      const preview = page.getByRole("region", { name: "任务预览" })
      await preview.getByText(current.marker + "已完成", { exact: true }).waitFor()
      await row.locator(".bot-work-unread").waitFor({ state: "detached" })
      const unreadByTask = await page.evaluate(async ({ botId, ids }) => Promise.all(ids.map(async id =>
        (await window.api.bots.works!.get(botId, id)).activity?.unread)), { botId: bot.id, ids: sameName.map(w => w.id) })
      assert.deepEqual(unreadByTask, sameName.map((_, i) => i > index))
      assert.ok(await origin.isVisible(), "预览时保留原主对话")
      for (const foreign of sameName.filter(w => w !== current)) {
        assert.equal(await targetPane.locator('[data-work-id="' + foreign.id + '"]').count(), 0)
        assert.ok(!(await preview.innerText()).includes(foreign.marker))
      }
      await preview.screenshot({ path: join(artifacts, "scope-preview-" + index + ".png") })
      const openChatAndReturn = async () => {
        await preview.getByRole("button", { name: "打开聊天", exact: true }).click()
        const back = page.getByRole("button", { name: index ? "返回群聊「" + imTitle + "」" : "返回 " + bot.name + " 主对话", exact: true })
        await back.waitFor()
        await page.locator(`main [data-chat-thread-id="${current.threadId}"]`).getByText(current.marker + "已完成", { exact: true }).first().waitFor()
        assert.equal(await page.locator("[data-linked-bot-thread]").count(), 0)
        await back.click()
        await origin.waitFor()
      }
      if (index < 2) {
        await openChatAndReturn()
        if (index) await targetPane.getByRole("button", { name: "前往私人主对话" }).waitFor()
      } else {
        await page.keyboard.press("Escape")
        await preview.waitFor({ state: "detached" })
      }
      await recent.getByRole("button", { name: "查看任务：同名周报" }).click()
      await preview.getByRole("button", { name: "任务进展", pressed: true }).waitFor()
      await preview.getByRole("list", { name: "任务动态" }).getByText(current.marker + "已完成", { exact: true }).waitFor()
      await preview.getByRole("button", { name: "创建任务，引用任务", exact: true }).press("Enter")
      await preview.waitFor({ state: "detached" })
      await chip.getByText("同名周报", { exact: true }).waitFor()
      assert.ok(await origin.isVisible(), "没有主对话锚点时，引用仍留在当前会话")
      await chip.getByRole("button", { name: "取消引用任务" }).click()
      await recent.getByRole("button", { name: "查看任务：同名周报" }).click()
      await preview.getByRole("button", { name: "最近回复" }).click()
      await preview.getByText(current.marker + "已完成", { exact: true }).waitFor()
      if (index < 2) await openChatAndReturn()
      else await origin.click({ position: { x: 20, y: 100 } })
      await preview.waitFor({ state: "detached" })
      if (index < 2) {
        const assertInput = async (text: string) => page.waitForFunction(expected => {
          const editor = document.activeElement as HTMLElement
          return editor?.matches("textarea, [contenteditable=true]") &&
            (editor instanceof HTMLTextAreaElement ? editor.value : editor.innerText).trim() === expected
        }, text)
        const second = index ? groupWork : work
        const secondRow = targetPane.locator('[data-work-id="' + second.id + '"]')
        const firstQuote = row.getByRole("button", { name: "引用任务：同名周报" })
        const secondQuote = secondRow.getByRole("button", { name: "引用任务：" + second.title })
        await firstQuote.press("Enter")
        await assertInput("")
        await page.keyboard.insertText("只给周报补充")
        await secondQuote.press("Enter")
        await assertInput("")
        await page.keyboard.insertText("另一份要求")
        await firstQuote.press("Enter")
        await assertInput("只给周报补充")
        await page.keyboard.press("Meta+a")
        await page.keyboard.press("Backspace")
        await secondQuote.press("Enter")
        await assertInput("另一份要求")
        await page.keyboard.press("Meta+a")
        await page.keyboard.press("Backspace")
        await chip.getByRole("button", { name: "取消引用任务" }).click()
      }
      if (!index) {
        await composer.click()
        await page.keyboard.insertText("补充一条建议")
        const source = origin.locator('[data-chat-message-id="feedback-progress"]')
        const viewport = origin.locator("[data-chat-scroll] > [data-radix-scroll-area-viewport]")
        await viewport.evaluate(el => { el.scrollTop = el.scrollHeight })
        const before = await source.count() ? await source.boundingBox() : null
        assert.ok(!before || before.y < (await viewport.boundingBox())!.y)
        await recent.getByRole("button", { name: "查看任务：" + work.title }).click()
        await preview.getByText("反馈里提到最多的是什么？", { exact: true }).waitFor()
        await preview.getByRole("button", { name: "主对话讨论，回到原消息并引用任务", exact: true }).click()
        await preview.waitFor({ state: "hidden" })
        await chip.getByText(work.title, { exact: true }).waitFor()
        await page.waitForFunction(() => {
          const row = document.querySelector('[data-chat-message-id="feedback-progress"]')
          const viewport = row?.closest("[data-radix-scroll-area-viewport]")
          if (!row || !viewport) return false
          const top = row.getBoundingClientRect().top - viewport.getBoundingClientRect().top
          return top >= 0 && top < viewport.clientHeight / 2
        })
        await page.waitForFunction(() => {
          const input = document.activeElement as HTMLElement
          return (input instanceof HTMLTextAreaElement ? input.value : input.innerText).trim() === "补充一条建议"
        })
        await page.screenshot({ path: join(artifacts, "bot-progress-reference.png"), animations: "disabled" })
        await page.keyboard.press("Meta+a")
        await page.keyboard.press("Backspace")
        await chip.getByRole("button", { name: "取消引用任务" }).click()
        assert.ok(await origin.isVisible())
      }
    }
    await sidebar.getByText(bot.name, { exact: true }).first().click()
    console.log("PASS: three identically named tasks, each preview reads only its own original thread")
    const search = tasks.getByRole("button", { name: "搜索任务" })
    const taskRow = tasks.locator('[data-work-id="' + work.id + '"]')
    await taskRow.waitFor()
    assert.equal(await tasks.getByText(groupWork.title, { exact: true }).count(), 0)
    const schedules = pane.getByRole("region", { name: "例行任务" })
    await schedules.locator(".bot-schedule-row").first().waitFor()
    const privateLabels = ["Bot 设置", "最近活动", "任务", "例行任务"]
    await checkCards(pane, privateLabels, join(artifacts, "bot-details-private.png"))
    assert.equal(await schedules.locator(".bot-schedule-row").count(), 4)
    await schedules.getByRole("button", { name: "展开其余 1 项" }).click()
    assert.equal(await schedules.locator(".bot-schedule-row").count(), 5)
    await schedules.getByText("每周交付回顾", { exact: true }).waitFor()
    await schedules.getByRole("button", { name: "收起例行任务" }).click()
    const firstRoutine = schedules.getByRole("button", { name: "编辑例行任务", exact: true }).first()
    await firstRoutine.click()
    await page.getByRole("dialog", { name: "编辑例行任务" }).getByRole("button", { name: "取消", exact: true }).click()
    await page.waitForFunction(() => document.activeElement === document.querySelector(".bot-schedule-summary"))
    assert.equal(await schedules.getByText(fifthRoutine.name, { exact: true }).count(), 0)
    const receipt = page.getByRole("button", { name: "查看例行任务：" + fifthRoutine.name, exact: true })
    await pane.getByRole("button", { name: "关闭详情", exact: true }).click()
    await receipt.click()
    const editor = page.getByRole("dialog", { name: "编辑例行任务", exact: true })
    const nameField = editor.getByRole("textbox", { name: "名称", exact: true })
    assert.equal(await nameField.inputValue(), fifthRoutine.name)
    await page.screenshot({ path: join(artifacts, "routine-receipt-target.png"), animations: "disabled" })
    await page.keyboard.press("Escape")
    await page.waitForFunction(() => document.activeElement?.classList.contains("bot-routine-link"))
    await receipt.click()
    await page.evaluate(async ({ botId, id }) => {
      const api = window.api.bots
      const current = (await api.snapshot()).schedules.find(item => item.id === id)!
      await api.saveSchedule(botId, { ...current, message: "其他窗口刚刚保存的工作内容" }, { id, version: current.version })
    }, { botId: bot.id, id: fifthRoutine.id })
    await editor.getByRole("button", { name: "删除", exact: true }).click()
    await page.getByRole("button", { name: "确认删除", exact: true }).click()
    await page.getByRole("alert").filter({ hasText: "例行任务已改变" }).waitFor()
    await page.keyboard.press("Escape")
    await editor.getByRole("button", { name: "取消", exact: true }).click()
    await receipt.click()
    assert.equal(await editor.getByRole("textbox", { name: "工作内容" }).inputValue(), "其他窗口刚刚保存的工作内容")
    await nameField.fill("已改名的例行任务")
    await editor.getByRole("button", { name: "保存", exact: true }).click()
    await waitForBotAppState(page, async id => (await window.api.bots.snapshot()).schedules.find(s => s.id === id)?.name === "已改名的例行任务", fifthRoutine.id)
    await receipt.click()
    assert.equal(await nameField.inputValue(), "已改名的例行任务")
    await nameField.fill("未保存的草稿")
    let nativeDialogs = 0
    page.on("dialog", async dialog => { nativeDialogs++; await dialog.dismiss() })
    await editor.getByRole("button", { name: "删除", exact: true }).click()
    const confirmation = page.getByRole("dialog", { name: "删除例行任务？", exact: true })
    await confirmation.getByText("将删除「已改名的例行任务」。此操作不可撤销。", { exact: true }).waitFor()
    assert.equal(await page.getByRole("dialog").count(), 1)
    await page.waitForFunction(() => document.activeElement?.textContent === "取消")
    await confirmation.screenshot({ path: join(artifacts, "routine-delete-inline.png"), animations: "disabled" })
    await page.keyboard.press("Escape")
    await page.waitForFunction(() => document.activeElement?.textContent?.trim() === "删除")
    assert.equal(await nameField.inputValue(), "未保存的草稿")
    await editor.getByRole("button", { name: "删除", exact: true }).click()
    await confirmation.getByRole("button", { name: "取消", exact: true }).click()
    assert.equal(await nameField.inputValue(), "未保存的草稿")
    await editor.getByRole("button", { name: "删除", exact: true }).click()
    await confirmation.getByRole("button", { name: "确认删除", exact: true }).click()
    await receipt.waitFor({ state: "detached" })
    const remaining = await page.evaluate(async id => (await window.api.bots.snapshot()).schedules.filter(s => s.botId === id).map(s => s.id), bot.id)
    assert.deepEqual(remaining.sort(), fifthRoutine.initialIds.filter(id => id !== fifthRoutine.id).sort())
    assert.equal(nativeDialogs, 0)
    await page.getByRole("button", { name: "打开详情", exact: true }).click()
    console.log("PASS: fifth routine receipt opens its live schedule, restores focus, saves edits and removes exactly that schedule after inline confirmation")
    assert.deepEqual(await settings.getByRole("button").evaluateAll(rows => rows.map(row => row.getAttribute("aria-label"))),
      ["职责与设置", "管理记忆", "招乎接入"])
    assert.equal(await pane.getByText("编辑职责", { exact: true }).count(), 0)
    await search.click()
    const input = tasks.getByRole("textbox", { name: "搜索任务" })
    await input.fill("没有这项工作")
    await tasks.getByText("没有匹配的任务").waitFor()
    await input.fill(work.title)
    await taskRow.waitFor()
    await input.press("Escape")
    await input.waitFor({ state: "detached" })
    assert.equal(await search.evaluate(el => el === document.activeElement), true)
    const completed = tasks.getByRole("button", { name: /^已完成/ })
    await completed.click()
    await tasks.getByText(finished.title, { exact: true }).waitFor()
    await completed.click()
    const previewButton = taskRow.getByRole("button", { name: "预览任务：" + work.title })
    // Padding near the top-left is part of the preview button, even before hovering.
    await previewButton.click({ position: { x: 3, y: 3 } })
    await workPreview.waitFor()
    await page.keyboard.press("Escape")
    await page.waitForFunction(() => document.activeElement?.getAttribute("aria-label")?.startsWith("预览任务："))
    await previewButton.press("Space")
    await workPreview.waitFor()
    await page.setViewportSize({ width: 860, height: 750 })
    const compactPreview = page.getByRole("dialog", { name: work.title, exact: true })
    await compactPreview.getByRole("heading", { name: work.title }).click()
    await page.locator(".bot-work-preview-overlay").click({ position: { x: 12, y: 100 } })
    await compactPreview.waitFor({ state: "detached" })
    await previewButton.click()
    await compactPreview.getByRole("button", { name: "任务进展" }).click()
    await compactPreview.getByRole("button", { name: "最新进展，引用任务", exact: true }).click()
    await compactPreview.waitFor({ state: "detached" })
    await reference.getByText(work.title, { exact: true }).waitFor()
    await reference.getByRole("button", { name: "取消引用任务" }).click()
    await page.getByRole("button", { name: "打开详情", exact: true }).click()
    await page.setViewportSize({ width: 1280, height: 800 })
    console.log("PASS: outside click dismisses desktop and compact previews, Escape restores focus")
    await previewButton.press("Tab")
    const quote = taskRow.getByRole("button", { name: "引用任务：" + work.title })
    assert.ok(await quote.evaluate(el => el === document.activeElement))
    await quote.press("Tab")
    const enter = taskRow.getByRole("button", { name: "进入任务：" + work.title })
    assert.ok(await enter.evaluate(el => el === document.activeElement))
    await enter.press("Enter")
    await page.locator('[data-chat-thread-id="' + work.threadId + '"]').waitFor()
    const taskHeader = page.locator(".bot-personal-header[data-task]")
    await taskHeader.getByRole("button", { name: "任务更多操作" }).waitFor()
    assert.equal(await page.getByRole("region", { name: "任务预览" }).count(), 0)
    await tasks.getByRole("button", { name: "预览任务：同名周报" }).click()
    const adjacentPreview = page.getByRole("region", { name: "任务预览" })
    await adjacentPreview.getByText(sameName[0].marker + "已完成", { exact: true }).waitFor()
    await page.locator('[data-chat-thread-id="' + work.threadId + '"]').waitFor()
    await page.keyboard.press("Escape")
    await adjacentPreview.waitFor({ state: "detached" })
    assert.equal(await page.locator(".bots-conversation").getByRole("button", { name: /返回.*主对话/ }).count(), 1)
    await taskHeader.screenshot({ path: join(artifacts, "private-work-header.png"), animations: "disabled" })
    await taskHeader.getByRole("button", { name: "返回 " + bot.name + " 主对话" }).click()
    const addWork = tasks.getByRole("button", { name: "添加任务" })
    await addWork.click()
    const workName = tasks.getByRole("textbox", { name: "交办目标" })
    await workName.waitFor()
    assert.ok(await workName.evaluate(element => element === document.activeElement))
    await workName.press("Escape")
    await workName.waitFor({ state: "detached" })
    assert.ok(await addWork.evaluate(element => element === document.activeElement))
    await addWork.click()
    await tasks.getByRole("button", { name: "取消" }).click()
    assert.ok(await addWork.evaluate(element => element === document.activeElement))
    await pane.getByRole("button", { name: "创建例行任务" }).click()
    await page.getByRole("dialog", { name: "创建例行任务" }).waitFor()
    await page.keyboard.press("Escape")
    await settings.getByRole("button", { name: "职责与设置" }).click()
    await page.getByRole("dialog", { name: "编辑 Bot" }).waitFor()
    await page.keyboard.press("Escape")
    await settings.getByRole("button", { name: "管理记忆" }).click()
    await pane.getByRole("button", { name: "添加记忆" }).click()
    await pane.getByLabel("名称", { exact: true }).fill("周报格式")
    await pane.getByLabel("内容", { exact: true }).fill("先写进展，再写下周计划。")
    await pane.getByRole("button", { name: "保存", exact: true }).click()
    await pane.getByRole("button", { name: "编辑 周报格式" }).click()
    assert.equal((await pane.getByRole("textbox", { name: "内容", exact: true }).inputValue()).trim(), "先写进展，再写下周计划。")
    await pane.getByRole("button", { name: "取消", exact: true }).click()
    const scopeGuide = pane.getByLabel("记忆使用范围说明", { exact: true })
    await scopeGuide.waitFor()
    assert.equal(await scopeGuide.textContent(),
      "「仅私聊」限私聊，「Bot 共享」适用于此 Bot 的所有对话，「群内」限所属群。")
    const moreMemory = pane.getByRole("button", { name: "周报格式的更多操作" })
    await moreMemory.focus()
    await moreMemory.press("ArrowDown")
    await page.getByRole("menu", { exact: true }).waitFor()
    await page.keyboard.press("Escape")
    await page.waitForFunction(() => document.activeElement?.getAttribute("aria-label") === "周报格式的更多操作")
    await moreMemory.click()
    await page.getByRole("menuitem", { name: "编辑记忆", exact: true }).click()
    assert.equal(await scopeGuide.count(), 0)
    const updatedContent = "周报先写本周结论，再列下周计划。"
    await pane.getByRole("textbox", { name: "内容", exact: true }).fill(updatedContent)
    await pane.getByRole("button", { name: "保存", exact: true }).click()
    await pane.getByText(updatedContent, { exact: true }).waitFor()
    const saved = await page.evaluate(id => window.api.bots.listMemory(id), bot.id)
    const preferences = saved.filter(entry => entry.name === "周报格式")
    assert.equal(preferences.length, 1)
    assert.equal(preferences[0].content.trim(), updatedContent)
    assert.equal(preferences[0].scope?.kind, "private")
    await moreMemory.click()
    await page.getByRole("menuitem", { name: "分享给 Bot" }).click()
    await pane.getByRole("combobox", { name: "分享记忆给 Bot" }).waitFor()
    await pane.getByRole("button", { name: "取消", exact: true }).click()
    await moreMemory.click()
    await page.getByRole("menuitem", { name: "删除记忆" }).click()
    await pane.getByRole("button", { name: "取消删除" }).click()
    await pane.screenshot({ path: join(artifacts, "bot-details-memory.png"), animations: "disabled" })
    await pane.getByRole("button", { name: "返回详情" }).click()
    await page.waitForFunction(() => document.activeElement?.getAttribute("aria-label") === "管理记忆")
    await settings.getByRole("button", { name: "招乎接入" }).click()
    await page.getByRole("dialog", { name: /接入招乎/ }).waitFor()
    await page.keyboard.press("Escape")
    const detailsTab = pane.getByRole("tab", { name: "详情", exact: true })
    await detailsTab.focus()
    await detailsTab.press("ArrowRight")
    const library = pane.getByRole("region", { name: "工作资料" })
    await library.getByRole("button", { name: "添加资料" }).waitFor()
    await library.getByRole("button", { name: "刷新资料" }).click()
    await pane.getByRole("tab", { name: "资料库" }).press("ArrowRight")
    await pane.getByRole("region", { name: "工作浏览器" }).getByRole("combobox", { name: "查看任务浏览器" }).waitFor()
    await pane.getByRole("tab", { name: "详情" }).click()
    const activity = pane.locator(".bot-detail-activity")
    await activity.locator(":scope > summary").click()
    await activity.locator(".bot-recent-entry").first().waitFor({ state: "hidden" })
    await activity.locator(":scope > summary").press("Enter")
    await activity.locator(".bot-recent-entry").first().waitFor()
    console.log("PASS: search and focus, completed tasks, preview and open, create, settings, memory, binding and activity")

    await page.setViewportSize({ width: 1000, height: 750 })
    await page.waitForFunction(() => Math.round(document.querySelector('.bot-details[aria-label="Bot 详情"]')!.getBoundingClientRect().width) === 260)
    await page.evaluate(() => {
      const value = JSON.stringify({ mode: "dark", lightTheme: "codex-light", darkTheme: "codex-dark" })
      localStorage.setItem("cmb:theme-settings", value)
      window.dispatchEvent(new StorageEvent("storage", { key: "cmb:theme-settings", newValue: value }))
    })
    await page.locator('html[data-theme="codex-dark"]').waitFor()
    // Switching away and back from a scrolled panel must reveal its settings.
    assert.ok(await pane.locator(".bot-details-content").evaluate(element => {
      element.scrollTop = element.scrollHeight
      return element.scrollTop > 0
    }))
    await sidebar.getByText("小青", { exact: true }).first().click()
    await sidebar.getByText(bot.name, { exact: true }).first().click()
    await taskRow.waitFor()
    await checkCards(pane, privateLabels, join(artifacts, "bot-details-compact-dark.png"))
    await sidebar.getByText(group.name, { exact: true }).first().click()
    const appGroup = page.getByRole("complementary", { name: "群聊详情" })
    await appGroup.getByRole("button", { name: "群聊设置" }).click()
    await page.getByRole("dialog", { name: "群聊设置" }).waitFor()
    await page.keyboard.press("Escape")
    await appGroup.getByRole("button", { name: "管理记忆" }).click()
    await appGroup.getByRole("combobox", { name: "查看成员记忆" }).click()
    await page.getByRole("option", { name: "小青", exact: true }).click()
    await appGroup.getByRole("region", { name: "Bot 长期记忆" }).getByText("适用于「小青」的私聊和所有群聊。").waitFor()
    await appGroup.getByRole("region", { name: "群聊可用记忆" }).waitFor()
    assert.equal(await appGroup.getByLabel("记忆使用范围说明", { exact: true }).count(), 0)
    await appGroup.getByRole("button", { name: "返回详情" }).click()
    await page.waitForFunction(() => document.activeElement?.getAttribute("aria-label") === "管理记忆")
    await appGroup.getByRole("tab", { name: "成员" }).click()
    const members = appGroup.getByRole("region", { name: "群成员" })
    assert.equal(await members.getByRole("combobox", { name: "添加成员" }).isDisabled(), true)
    assert.equal(await members.getByRole("listitem").count(), 2)
    await appGroup.screenshot({ path: join(artifacts, "bot-details-members.png"), animations: "disabled" })
    await appGroup.getByRole("tab", { name: "资料库" }).click()
    await appGroup.getByRole("region", { name: "工作资料" }).waitFor()
    await appGroup.getByRole("tab", { name: "电脑" }).click()
    await appGroup.getByRole("combobox", { name: "查看成员浏览器" }).click()
    await page.getByRole("option", { name: "小青", exact: true }).click()
    await appGroup.getByRole("tab", { name: "详情" }).click()
    await appGroup.getByRole("region", { name: "群聊设置" }).waitFor()
    await sidebar.getByRole("button", { name: "招乎群聊：" + imTitle }).click()
    const im = page.getByRole("complementary", { name: "招乎群详情" })
    const groupTasks = im.getByRole("region", { name: "群内任务" })
    await groupTasks.getByText(groupWork.title, { exact: true }).waitFor()
    assert.equal(await groupTasks.getByText(work.title, { exact: true }).count(), 0)
    await checkCards(im, ["群聊设置", "最近活动", "群内任务", "例行任务"], join(artifacts, "bot-details-im-group.png"))
    await im.getByRole("button", { name: "编辑例行任务" }).press("Enter")
    assert.equal(await editor.getByLabel("关联任务").inputValue(), groupWork.title)
    await editor.getByRole("combobox", { name: "重复" }).getByText("工作日").waitFor()
    await editor.getByRole("button", { name: "删除", exact: true }).click()
    await confirmation.getByRole("button", { name: "确认删除" }).click()
    await im.getByText("在群里安排一项定期工作，或点击 + 创建。", { exact: true }).waitFor()
    await groupTasks.getByText(groupWork.title, { exact: true }).waitFor()
    await im.getByRole("button", { name: "添加任务" }).click()
    assert.equal(await im.locator(".bot-work-directory summary").getAttribute("title"), "工作目录")
    const groupWorkName = im.getByRole("textbox", { name: "交办目标" })
    assert.ok(await groupWorkName.evaluate(element => element === document.activeElement))
    await groupWorkName.press("Escape")
    await groupWorkName.waitFor({ state: "detached" })
    assert.ok(await im.getByRole("button", { name: "添加任务" }).evaluate(el => el === document.activeElement))
    await groupTasks.getByRole("button", { name: "进入任务：" + groupWork.title }).click()
    const groupReturn = taskHeader.getByRole("button", { name: "返回群聊「" + imTitle + "」" })
    assert.equal(await groupReturn.getAttribute("title"), "返回群聊「" + imTitle + "」")
    assert.equal(await taskHeader.getByRole("button", { name: /^返回/ }).count(), 1)
    await taskHeader.screenshot({ path: join(artifacts, "group-work-header.png"), animations: "disabled" })
    await groupReturn.click()
    await im.getByRole("button", { name: "前往私人主对话" }).waitFor()
    await im.getByRole("button", { name: "创建例行任务" }).click()
    const groupRoutine = page.getByRole("dialog", { name: "创建例行任务" })
    await groupRoutine.getByRole("textbox", { name: "名称", exact: true }).fill("本群周报日程")
    await groupRoutine.getByRole("textbox", { name: "工作内容" }).fill("整理本群周报")
    await groupRoutine.getByRole("button", { name: /保存|创建/ }).last().click()
    await im.getByText("本群周报日程", { exact: true }).waitFor()
    const createdRoutine = await page.evaluate(async () => (await window.api.bots.snapshot()).schedules.find(s => s.name === "本群周报日程"))
    assert.equal(createdRoutine?.audienceKey, groupWork.audienceKey)
    assert.ok(createdRoutine?.workId)
    await im.getByRole("button", { name: "管理记忆", exact: true }).click()
    await im.getByRole("button", { name: "返回详情" }).click()
    await page.waitForFunction(() => document.activeElement?.getAttribute("aria-label") === "管理记忆")
    const computer = im.getByRole("tab", { name: "电脑" })
    await computer.click()
    assert.equal(await computer.getAttribute("aria-selected"), "true")
    await im.getByRole("region", { name: "工作浏览器" }).waitFor()
    await im.getByRole("tab", { name: "详情" }).click()
    await im.getByRole("button", { name: "前往私人主对话" }).click()
    await settings.getByRole("button", { name: "职责与设置" }).waitFor()
    console.log("PASS: App group settings and member memories, IM scoped actions and return to private chat")
    await verifyTaskAssignee(page)
    if (process.argv.includes("--keep-open")) {
      await page.bringToFront()
      console.log("READY: private chat and both groups are open for manual testing on the isolated profile")
      await app.waitForEvent("close", { timeout: 0 })
    }
  } finally {
    await app?.close()
    await rm(dir, { recursive: true, force: true })
  }
}

main().catch(error => { console.error(error); process.exitCode = 1 })
