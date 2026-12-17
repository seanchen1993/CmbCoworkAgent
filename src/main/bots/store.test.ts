import { DatabaseSync } from "node:sqlite"
import { afterEach, expect, it } from "vitest"
import { NativeSqliteAdapter } from "../db/native-sqlite-adapter"
import { buildAttachmentMessageParts } from "../../shared/attachment-message-parts"
import type { BotWorkResultOrigin } from "../../shared/bots/work-result"
import { LocalBotHost } from "./host"
import { BotStore } from "./store"
import { BotWorkBoardLifecycle } from "./work-board-lifecycle"

const databases: NativeSqliteAdapter[] = []
afterEach(() => { for (const db of databases.splice(0)) db.close() })
const time = 1924992000000
function fixture() {
  const sqlite = new DatabaseSync(":memory:")
  const db = new NativeSqliteAdapter(sqlite)
  databases.push(db)
  const store = new BotStore(db, () => time)
  const bot = store.create({ name: "Store Bot", instructions: "", color: "#123456", modelRef: null })
  const work = (name: string) => store.createWork({ botId: bot.id, operationId: name, title: name, goal: "检查报告" })
  return { sqlite, db, store, bot, work }
}

it("K03 保守回填旧卡，未首跑独立例行在首次触发前后都保持进行中", () => {
  const f = fixture()
  const routine = f.store.saveSchedule(f.bot.id, {
    name: "旧例行", message: "检查报告", frequency: "interval", intervalMinutes: 10, enabled: true
  }, new Date(time).toISOString())
  const done = f.work("completed")
  const interrupted = f.work("interrupted")
  const decision = f.work("needs-user")
  const business = f.work("business")
  const linked = f.store.conversations.prepare({
    botId: f.bot.id, operationId: "existing", title: "原会话", goal: "继续原会话",
    conversation: { kind: "local_thread", threadId: "existing", incarnation: { token: "native", legacyCreatedAt: time } }
  })
  expect(linked).toMatchObject({ taskKey: "TASK-6", boardStatus: "in_progress" })
  f.db.run("UPDATE bot_work_items SET task_key=NULL,initialized=1 WHERE id IN (?,?,?,?)",
    [done.work.id, interrupted.work.id, decision.work.id, business.work.id])
  f.db.run("UPDATE bot_work_items SET state='completed' WHERE id=?", [done.work.id])
  f.db.run("UPDATE bot_work_items SET task_key=NULL,board_status='in_progress' WHERE id=?", [routine.workId!])
  f.db.run("UPDATE bot_tasks SET state='interrupted' WHERE id=?", [interrupted.task.id])
  for (const { work, task, kind } of [
    { ...decision, kind: "needs_user" },
    { ...business, kind: "blocked" }
  ]) {
    f.db.run("UPDATE bot_tasks SET state='completed' WHERE id=?", [task.id])
    f.db.run("UPDATE bot_work_items SET work_review_json=? WHERE id=?", [JSON.stringify({
      requestTaskId: task.id, executionTaskId: task.id, phase: "settled", incarnation: "native"
    }), work.id])
    const id = `work-result-publication-${task.id}-${task.id}-final`
    f.db.run("INSERT INTO bot_work_commands(command_id,fingerprint,receipt) VALUES(?,?,?)", [
      `publication:${id}`, id, JSON.stringify({ id, botId: f.bot.id, workId: work.id,
        workThreadId: work.threadId, incarnation: "native", kind, summary: "请确认报告" })
    ])
    f.db.run("INSERT INTO bot_work_commands(command_id,fingerprint,receipt) VALUES(?,?,'true')", [`published:${id}`, id])
  }
  const upgraded = new BotStore(f.db, () => time)
  expect(upgraded.getBoardWork(routine.workId!)).toMatchObject({
    taskKey: "TASK-1", boardStatus: "in_progress", taskOriginKind: "chat", threadInitialized: false
  })
  expect(upgraded.getBoardWork(done.work.id)).toMatchObject({ boardStatus: "done", closedAt: time })
  expect(upgraded.getBoardWork(interrupted.work.id)).toMatchObject({ boardStatus: "blocked", blockedInfo: { kind: "interrupted" } })
  expect(upgraded.getBoardWork(decision.work.id)).toMatchObject({ boardStatus: "blocked",
    blockedInfo: { kind: "legacy_needs_user", reason: "请确认报告", actionHint: "请前往原主会话处理", sinceAt: time } })
  expect(upgraded.getBoardWork(business.work.id)).toMatchObject({ boardStatus: "blocked", blockedInfo: { kind: "business" } })
  const saved = upgraded.getBoardWork(interrupted.work.id)
  upgraded.transitionBoardStatusWithCas(saved.id, saved.boardEpoch, "blocked", "cancelled", { bumpEpoch: true })
  f.db.run("UPDATE bot_work_items SET board_status='todo' WHERE id=?", [routine.workId!])
  const restarted = new BotStore(f.db, () => time + 1000)
  expect(restarted.getBoardWork(linked.id)).toMatchObject({ taskKey: "TASK-6", boardStatus: "in_progress" })
  expect(restarted.getBoardWork(saved.id)).toMatchObject({ boardStatus: "cancelled", boardEpoch: 2, closedAt: time })
  expect(restarted.getBoardWork(routine.workId!)).toMatchObject({ boardStatus: "in_progress", taskOriginKind: "chat" })
  restarted.fireSchedule(routine, null)
  expect(restarted.getBoardWork(routine.workId!)).toMatchObject({ boardStatus: "in_progress", boardEpoch: 1 })
  expect(restarted.recentTasks().find(task => task.workId === routine.workId)).toMatchObject({
    state: "queued", claimedBoardEpoch: 1, boundBoardStatus: "in_progress"
  })
})

it("持久化工作和主会话的空间标识，普通私聊没有空间归属", () => {
  const f = fixture()
  f.store.setProjectConfig("alpha", f.bot.id)
  const config = f.store.ensureProjectMainThread("alpha", () => {})
  const draft = f.store.insertBoardDraft({ requestKey: "project", projectId: "alpha", title: "报告", goal: "检查报告" })
  new BotWorkBoardLifecycle(f.store).startWork({ workId: draft.id, expectedVersion: draft.version, operationId: "start" })
  const execution = f.store.recentTasks().find(task => task.workId === draft.id)!
  const main = f.store.enqueue({ botId: f.bot.id, requestId: "project-main", message: "查看报告" },
    { kind: "user" }, undefined, config.mainThreadId!)
  const direct = f.store.enqueue({ botId: f.bot.id, requestId: "ordinary", message: "查看报告" })
  expect([execution.spaceId, main.spaceId, direct.spaceId]).toEqual([config.spaceId, config.spaceId, undefined])
  const reopened = new BotStore(f.db, () => time)
  expect(reopened.getTask(execution.id).spaceId).toBe(config.spaceId)
  expect(reopened.getTask(main.id).spaceId).toBe(config.spaceId)
  expect(reopened.getTask(direct.id).spaceId).toBeUndefined()
  expect(reopened.recentTasks(true).filter(task => task.spaceId === config.spaceId)).toHaveLength(2)
})

it("保留、发送和预览空间任务的桌面输入附件，校验附件属于原消息和原任务", async () => {
  const f = fixture()
  const host = new LocalBotHost(f.store, { acquire: () => null, onAvailable: () => () => {} })
  try {
    const config = f.store.setProjectConfig("alpha", f.bot.id)!
    f.store.ensureProjectMainThread("alpha", () => {})
    const draft = f.store.insertBoardDraft({ requestKey: "space-file", projectId: "alpha", title: "报告", goal: "检查报告" })
    const work = new BotWorkBoardLifecycle(f.store).startWork({ workId: draft.id,
      expectedVersion: draft.version, operationId: "start" })
    const path = "/snapshot/report.txt"
    const attachment = host.retainInputFile(f.bot.id, {
      filename: "report.txt", filePath: path, size: 6, truncated: false, content: "report", mimeType: "text/plain",
      textSource: { firstAuthorOffset: 0 }
    }, path, work.id)
    const id = attachment.botInputId!
    expect(host.desktopAttachmentPreviewInput(f.bot.id, id, undefined, work.id)).toMatchObject({ id, workId: work.id })

    const task = f.store.enqueue({ botId: f.bot.id, workId: work.id, requestId: "space-attachment",
      message: "请检查" + buildAttachmentMessageParts([attachment]).attachmentModelBlocks, inputFileIds: [id] })
    expect(task).toMatchObject({ spaceId: config.spaceId, threadId: work.threadId, origin: { inputFileIds: [id] } })
    expect(host.desktopAttachmentPreviewInput(f.bot.id, id, undefined, work.id, task.requestId)).toMatchObject({ id, workId: work.id })
    expect(() => host.desktopAttachmentPreviewInput(f.bot.id, id, undefined, work.id, "other-message")).toThrow("此消息没有该附件")
    expect(() => host.desktopAttachmentPreviewInput(f.bot.id, id, undefined, f.work("other-work").work.id))
      .toThrow("附件不属于此会话")

    // The inline composer preflights and previews the same grant through different endpoints.
    f.store.attachmentEndpoint = () => ({ modelId: "space-model", capability: "text" })
    const input = { botId: f.bot.id, workId: work.id, inputIds: [id], userText: "核对附件" }
    const recipients = await host.preflightAttachments(input)
    const inline = f.store.enqueue({ botId: f.bot.id, workId: work.id, requestId: "space-inline",
      inputFileIds: [id], message: input.userText, attachmentSubmission: {
        userText: input.userText, recipients,
        parts: [{ type: "attachment", attachmentId: id }, { type: "text", text: input.userText }]
      } })
    expect(inline).toMatchObject({ spaceId: config.spaceId, origin: { attachmentDelivery: recipients[0].scope } })
    expect(host.desktopMessagePreviewInputs(f.bot.id, inline.requestId, work.id, "document"))
      .toMatchObject([{ id, workId: work.id }])
    await expect(host.preflightAttachments({ ...input, workId: undefined })).rejects.toThrow("附件不属于目标对话")
    expect(() => host.desktopMessagePreviewInputs(f.bot.id, inline.requestId, undefined, "document"))
      .toThrow("此消息没有可预览的附件")
  } finally {
    await host.stop()
  }
})

it("保留空空间的绑定身份，并阻止删除已绑定或拥有空间任务的 Bot", () => {
  const f = fixture()
  const second = f.store.create({ name: "另一个 Bot", instructions: "", modelRef: null, color: "#123456" })
  const config = f.store.setProjectConfig("alpha", f.bot.id)!
  expect(() => f.store.beginDeletion(f.bot.id, f.bot.version)).toThrow("仍绑定项目")
  const firstThread = f.store.ensureProjectMainThread("alpha", () => {}).mainThreadId
  expect(f.store.setProjectConfig("alpha", second.id)).toMatchObject({ spaceId: config.spaceId, mainThreadId: null })
  expect(f.store.ensureProjectMainThread("alpha", () => {}).mainThreadId).not.toBe(firstThread)
  expect(f.store.setProjectConfig("alpha", null)).toBeNull()
  expect(f.store.setProjectConfig("alpha", f.bot.id)?.spaceId).toBe(config.spaceId)
  expect(f.store.ensureProjectMainThread("alpha", () => {}).mainThreadId).toBe(firstThread)
  f.store.insertBoardDraft({ requestKey: "history", projectId: "alpha", title: "交付", goal: "核对交付" })
  expect(() => f.store.setProjectConfig("alpha", second.id)).toThrow("任务历史")
  f.db.run("UPDATE bot_spaces SET default_bot_id=NULL WHERE id=?", [config.spaceId])
  expect(() => f.store.beginDeletion(f.bot.id, f.bot.version)).toThrow("任务历史")
})

it("S06 恢复投影中断与丢失的浏览器接管，保留发布与已暂挂的补修", () => {
  const f = fixture()
  const interrupted = f.work("running")
  const browser = f.work("browser")
  const question = f.work("question")
  const inactiveQuestion = f.work("inactive-question")
  const repairWork = f.work("repair")
  for (const { task } of [interrupted, browser, question, repairWork]) f.store.transition(task.id, "running")
  f.store.transitionBoardStatusWithCas(browser.work.id, 1, "in_progress", "blocked", {
    blocked: { kind: "browser", reason: "等登录", sinceAt: time }
  })
  f.store.transition(browser.task.id, "waiting_user")
  for (const { work } of [question, inactiveQuestion]) {
    f.store.transitionBoardStatusWithCas(work.id, 1, "in_progress", "blocked", {
      blocked: { kind: "user_input", requestId: "old-question", reason: "等用户回答", sinceAt: time }
    })
  }
  f.store.transition(question.task.id, "waiting_user")
  const publishOrigin: BotWorkResultOrigin = {
    kind: "work_result", workId: repairWork.work.id, workTitle: repairWork.work.title,
    workThreadId: repairWork.work.threadId, executionTaskId: repairWork.task.id, executionState: "completed",
    review: { requestTaskId: repairWork.task.id, phase: "publish" }
  }
  const publish = f.store.enqueue({ botId: f.bot.id, requestId: "publication", message: "发布" }, publishOrigin)
  f.store.transition(publish.id, "running")
  const origin = {
    kind: "work", dispatch: "repair", sourceTaskId: repairWork.task.id
  } as const
  const repair = f.store.enqueue({ botId: f.bot.id, workId: repairWork.work.id, requestId: "repair-turn", message: "补齐附件" }, origin)
  f.db.run("UPDATE bot_tasks SET state='completed' WHERE id=?", [repairWork.task.id])
  f.db.run("UPDATE bot_tasks SET state='running' WHERE id=?", [repair.id])
  f.db.run("UPDATE bot_work_items SET control_json=?,work_review_json=? WHERE id=?", [
    JSON.stringify({ user: true, settling: true, heldTaskIds: [repair.id] }),
    JSON.stringify({ phase: "executing", repairTaskId: repair.id, requestTaskId: repairWork.task.id, executionTaskId: repair.id }),
    repairWork.work.id
  ])
  expect(f.store.getTask(repair.id)).toMatchObject({ claimedBoardEpoch: 1, boundBoardStatus: "in_progress" })
  f.store.recover()
  expect(f.store.getBoardWork(interrupted.work.id)).toMatchObject({ boardStatus: "blocked", blockedInfo: { kind: "interrupted" } })
  expect(f.store.getBoardWork(browser.work.id)).toMatchObject({ boardStatus: "blocked", blockedInfo: { kind: "browser_session_lost" } })
  for (const { work } of [question, inactiveQuestion]) {
    expect(f.store.getBoardWork(work.id)).toMatchObject({ boardStatus: "blocked", boardEpoch: 1 })
    expect(f.store.getBoardWork(work.id).blockedInfo).toEqual({
      kind: "interrupted", reason: "应用已重启，原提问已失效，请重新发起或继续", sinceAt: time
    })
  }
  expect(f.store.getBoardWork(repairWork.work.id)).toMatchObject({ boardStatus: "in_progress", boardEpoch: 1 })
  expect(f.store.getTask(repair.id).state).toBe("queued")
  expect(f.store.getTask(publish.id).state).toBe("queued")
})

it("S04 cancelled 让工作观察静默停用，普通 done 仍可继续", () => {
  const f = fixture()
  const first = f.work("will-cancel")
  const work = f.store.getBoardWork(first.work.id)
  const monitor = { workId: work.id, mode: "until_work_completed", generation: 1 } as const
  const schedule = { id: "observe", botId: f.bot.id, enabled: true, version: 1, workMonitor: monitor }
  f.db.run("INSERT INTO bot_schedules(id,bot_id,payload) VALUES(?,?,?)",
    [schedule.id, f.bot.id, JSON.stringify(schedule)])
  const observation = f.store.enqueue({ botId: f.bot.id, requestId: "observe-task", message: "观察状态" }, {
    kind: "schedule", scheduleId: schedule.id, observation: { ...monitor, scheduledAt: new Date(time).toISOString() }
  })
  const lifecycle = new BotWorkBoardLifecycle(f.store)
  lifecycle.cancelWork({ workId: work.id, expectedVersion: work.version, operationId: "cancel" })
  expect(f.store.settleScheduledWorkObservation(observation.id)).toMatchObject({ kind: "silent" })
  expect(f.store.schedules()[0]).toMatchObject({ enabled: false, workMonitor: { ended: "unavailable" } })
  expect(f.store.pendingScheduledWorkPublications()).toEqual([])
  const second = f.work("ordinary")
  f.store.transition(second.task.id, "running")
  f.store.settle(second.task.id, "completed", null)
  const active = f.store.getBoardWork(second.work.id)
  const done = f.store.changeWork(f.bot.id, active.id, active.version, "old-done", "complete")
  expect(done).toMatchObject({ boardStatus: "done", state: "completed" })
  expect(f.store.changeWork(f.bot.id, done.id, done.version, "old-continue", "continue")).toMatchObject({
    boardStatus: "in_progress", state: "active", boardEpoch: 3
  })
})

it.each([false, true])("交付正文仅在详情中保留，所需服务已失效=%s", unavailable => {
  const f = fixture()
  const { work, task } = f.work("delivery-detail")
  f.store.transition(task.id, "running")
  f.store.settle(task.id, "completed", null)
  const id = `work-result-publication-${task.id}-${task.id}-final`
  const body = "报告已交付\n\n## 核查结果\n- 审批号 A-19\n- **材料齐全**"
  f.db.run("UPDATE bot_work_items SET work_review_json=? WHERE id=?", [JSON.stringify({
    requestTaskId: task.id, executionTaskId: task.id, phase: "settled", incarnation: "native"
  }), work.id])
  f.db.run("INSERT INTO bot_work_commands(command_id,fingerprint,receipt) VALUES(?,?,?)", [
    `publication:${id}`, id, JSON.stringify({ id, botId: f.bot.id, workId: work.id, workThreadId: work.threadId,
      incarnation: "native", kind: unavailable ? "ready" : "reported", summary: body,
      ...(unavailable ? { serviceIds: ["missing-service"] } : {}) })
  ])
  f.db.run("INSERT INTO bot_work_commands(command_id,fingerprint,receipt) VALUES(?,?,'true')", [`published:${id}`, id])
  const summary = unavailable
    ? { kind: "blocked", unavailableDependency: true, summary: "成果所需的服务已停止或就绪状态已失效，请在原任务查看已交付内容。" }
    : { kind: "reported", summary: "报告已交付" }
  const expected = { ...summary, detail: body }
  expect(f.store.getBoardWork(work.id).resultConclusion).toEqual(expected)
  expect(f.store.getWork(f.bot.id, work.id).resultConclusion).toEqual(expected)
  for (const item of [
    f.store.workSummaries(f.bot.id, [work.id])[0],
    f.store.boardPageRows({ kind: "unassigned", projectIds: [], runningIds: [] }, ["in_progress"], 1)[0].summary
  ]) {
    expect(item.resultConclusion).toEqual(summary)
  }
})
