import { DatabaseSync } from "node:sqlite"
import { afterEach, expect, it } from "vitest"
import { NativeSqliteAdapter } from "../db/native-sqlite-adapter"
import type { BotWorkResultOrigin } from "../../shared/bots/work-result"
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

it("从工作和项目主会话回填执行的项目标识，普通私聊仍无项目", () => {
  const f = fixture()
  f.store.setProjectConfig("alpha", f.bot.id)
  const config = f.store.ensureProjectMainThread("alpha", () => {})
  const draft = f.store.insertBoardDraft({ requestKey: "project", projectId: "alpha", title: "报告", goal: "检查报告" })
  new BotWorkBoardLifecycle(f.store).startWork({ workId: draft.id, expectedVersion: draft.version, operationId: "start" })
  const execution = f.store.recentTasks().find(task => task.workId === draft.id)!
  const main = f.store.enqueue({ botId: f.bot.id, requestId: "project-main", message: "查看报告" },
    { kind: "user" }, undefined, config.mainThreadId!)
  const direct = f.store.enqueue({ botId: f.bot.id, requestId: "ordinary", message: "查看报告" })
  expect([execution.projectId, main.projectId, direct.projectId]).toEqual(["alpha", "alpha", undefined])
  f.db.run("ALTER TABLE bot_tasks DROP COLUMN project_id")
  const upgraded = new BotStore(f.db, () => time)
  expect(upgraded.getTask(execution.id).projectId).toBe("alpha")
  expect(upgraded.getTask(main.id).projectId).toBe("alpha")
  expect(upgraded.getTask(direct.id).projectId).toBeUndefined()
  expect(upgraded.recentTasks(true).filter(task => task.projectId === "alpha")).toHaveLength(2)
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
