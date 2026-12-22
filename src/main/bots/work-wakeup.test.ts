import { DatabaseSync } from "node:sqlite"
import { afterEach, describe, expect, it, vi } from "vitest"
import type { BotSchedule, BotTask } from "../../shared/bots/contracts"
import type { BotBoardWorkItem, BotWorkBoardStatus, SaveBotWorkWakeupInput } from "../../shared/bots/work"
import { parseSchedule } from "../../shared/bots/validation"
import { computeNextTaskWakeupAt } from "../../shared/gmt8-time"
import { NativeSqliteAdapter } from "../db/native-sqlite-adapter"
import { LocalBotHost, type BotRunLease } from "./host"
import { BotStore } from "./store"
import { createBotWorkTools } from "./work-tools"
import { BotWorkBoardLifecycle } from "./work-board-lifecycle"
import { formatTaskWakeups, taskWakeupUserMessage } from "./task-wakeup"

const start = Date.parse("2026-12-02T09:00:00+08:00")
const fiveMinutes = 5 * 60_000
const stop: Array<() => Promise<void>> = []
afterEach(async () => {
  for (const close of stop.splice(0)) await close()
  vi.unstubAllEnvs()
})

function fixture(execute?: (host: LocalBotHost, task: BotTask) => ReturnType<BotRunLease["execute"]>) {
  let now = start
  const database = new DatabaseSync(":memory:")
  const db = new NativeSqliteAdapter(database)
  const store = new BotStore(db, () => now)
  const bot = store.create({ name: "跟进 Bot", instructions: "", color: "#123456", modelRef: null })
  const notifications = vi.fn()
  const settled = vi.fn()
  const errors = vi.fn()
  const host = new LocalBotHost(store, {
    onAvailable: () => () => {},
    acquire: (_bot, task) => execute ? {
      release: () => {}, execute: () => execute(host, task)
    } : null,
    notifyTaskReminder: notifications,
    onSettled: settled,
    boardProjects: async () => [{ projectId: "project-a", name: "项目甲", archived: false }]
  }, 1, errors)
  stop.push(async () => { await host.stop(); database.close() })
  const work = (status: BotWorkBoardStatus = "in_progress", projectId?: string) => {
    if (projectId) {
      store.setProjectConfig(projectId, bot.id)
      store.ensureProjectMainThread(projectId, () => {})
    }
    const draft = store.insertBoardDraft({ botId: bot.id, title: "检查验收进展", goal: "核对项目验收", requestKey: "draft", projectId })
    if (status !== "todo") store.transitionBoardStatusWithCas(draft.id, draft.boardEpoch, "todo", status)
    return store.getBoardWork(draft.id)
  }
  const save = (workId: string, input: Partial<SaveBotWorkWakeupInput> = {}) => host.saveBoardWorkWakeup({
    workId, enabled: true, mode: "check_in", frequency: "once",
    ...(!input.frequency || input.frequency === "once" ? { runAt: new Date(now + fiveMinutes).toISOString() } : {}),
    ...input
  })
  const tasks = () => store.recentTasks().filter(task => task.origin.kind === "schedule" && task.origin.taskWakeup)
  const at = (offset: number) => new Date(now + offset).toISOString()
  return { db, store, bot, host, work, save, tasks, at, notifications, settled, errors,
    advance: (ms: number) => { now += ms }, now: () => now }
}

const operation = (work: BotBoardWorkItem, operationId: string) =>
  ({ workId: work.id, expectedVersion: work.version, operationId })

describe("T01 任务唤醒模式和状态门禁", () => {
  it.each(["todo", "in_review", "blocked", "in_progress"] as const)("仅提醒在 %s 发桌面通知，检查跳过", status => {
    const f = fixture()
    const { id, title, boardEpoch } = f.work(status)
    if (status === "in_progress") f.db.run("UPDATE bot_work_items SET dispatch_stopped=1 WHERE id=?", [id])
    f.db.run("UPDATE bots SET archived=1 WHERE id=?", [f.bot.id])
    const reminder = f.save(id, { mode: "remind_only", reason: "提醒我查看验收" })
    const check = f.save(id, { frequency: "interval", intervalMinutes: 5 })
    f.advance(fiveMinutes)
    f.host.resume()
    expect(f.notifications).toHaveBeenCalledExactlyOnceWith({
      scheduleId: reminder.id, workId: id, title, message: "提醒我查看验收", botId: f.bot.id,
      scheduledAt: reminder.nextRunAt, projectId: null
    })
    expect(f.store.recentTasks().filter(task => task.origin.kind === "schedule")).toEqual([])
    expect(f.store.getBoardWork(id)).toMatchObject({ boardStatus: status, boardEpoch })
    expect(f.store.listBoardWorkWakeups(id)).toEqual(expect.arrayContaining([
      expect.objectContaining({ id: reminder.id, enabled: false, nextRunAt: null, lastTriggeredAt: f.at(0) }),
      expect.objectContaining({ id: check.id, enabled: true, nextRunAt: f.at(fiveMinutes) })
    ]))
    expect(f.errors).not.toHaveBeenCalled()
  })

  it.each(["archived", "deleting"] as const)("进行中任务的负责 Bot %s 时阻塞任务并停用检查", state => {
    const f = fixture()
    const work = f.work()
    const schedule = f.save(work.id)
    f.db.run(`UPDATE bots SET ${state}=1 WHERE id=?`, [f.bot.id])
    f.advance(fiveMinutes)
    f.host.resume()
    expect(f.tasks()).toEqual([])
    expect(f.store.getBoardWork(work.id)).toMatchObject({
      boardStatus: "blocked", blockedInfo: { kind: "business", sinceAt: f.now() }
    })
    expect(f.store.listBoardWorkWakeups(work.id)).toMatchObject([{ id: schedule.id, enabled: false, nextRunAt: null }])
  })

  it.each([["remind_only", "in_progress"], ["check_in", "in_progress"]] as const)(
    "有 %s 计划且未上报审核的任务保持 %s", (mode, status) => {
      const f = fixture()
      const work = f.work()
      f.save(work.id, { mode })
      const task = f.store.enqueue({ botId: f.bot.id, workId: work.id, requestId: "deliver", message: "交付" }, { kind: "user" })
      new BotWorkBoardLifecycle(f.store).settle(task, "completed", f.now())
      expect(f.store.getBoardWork(work.id).boardStatus).toBe(status)
    }
  )

  it("拒绝旧接口绑定看板任务，并阻止存量例行唤醒非进行中的任务", () => {
    const f = fixture()
    const work = f.work()
    const input = { frequency: "interval" as const, intervalMinutes: 5, enabled: true, name: "旧例行", message: "执行" }
    expect(() => f.store.saveSchedule(f.bot.id, input, f.at(fiveMinutes), undefined, undefined,
      { workId: work.id, operationId: "legacy-bind" })).toThrow("看板任务请通过任务定时计划或预约跟进安排唤醒")
    const legacy: BotSchedule = { ...input, id: "legacy", workId: work.id, botId: f.bot.id,
      timezone: "Asia/Shanghai", version: 1, nextRunAt: f.at(fiveMinutes) }
    f.db.run("INSERT INTO bot_schedules (id,bot_id,payload,work_id) VALUES (?,?,?,?)",
      [legacy.id, legacy.botId, JSON.stringify(legacy), work.id])
    let previous = work
    for (const status of ["todo", "in_review", "blocked", "done", "cancelled"] as const) {
      // Seed the legacy row as enabled to also exercise the trigger's terminal fallback.
      expect(f.store.transitionBoardStatusWithCas(work.id, previous.boardEpoch, previous.boardStatus, status)).toBe(true)
      f.db.run("UPDATE bot_schedules SET payload=? WHERE id=?", [JSON.stringify(legacy), legacy.id])
      f.store.fireSchedule(legacy, f.at(fiveMinutes * 2))
      const [saved] = f.store.schedules()
      expect(saved.enabled).toBe(status !== "done" && status !== "cancelled")
      expect(f.store.recentTasks().filter(task => task.origin.kind === "schedule")).toEqual([])
      previous = f.store.getBoardWork(work.id)
      expect(previous.boardStatus).toBe(status)
    }
  })

  it("唤醒协作空间的原任务会话并保留项目知识库授权", async () => {
    const f = fixture()
    const work = f.work("in_progress", "project-a")
    const schedule = f.save(work.id, { reason: "核对审批" })
    expect(await f.host.board.get(work.id)).toMatchObject({ nextWakeupAt: Date.parse(schedule.nextRunAt!), nextWakeupMode: "check_in" })
    f.advance(fiveMinutes)
    f.host.resume()
    const [task] = f.tasks()
    expect(task).toMatchObject({
      botId: work.botId, workId: work.id, threadId: work.threadId, spaceId: work.spaceId,
      claimedBoardEpoch: work.boardEpoch, claimedFollowupEpoch: work.followupEpoch, boundBoardStatus: "in_progress",
      origin: { scheduleId: schedule.id, taskWakeup: { scheduledAt: schedule.nextRunAt, workId: work.id, reason: "核对审批" } }
    })
    expect(work.audienceKey).toBe(`space:${work.spaceId}`)
    expect(f.host.projectKnowledgeIds(task.id)).toEqual([])
    f.store.transition(task.id, "running")
    expect(f.host.projectKnowledgeIds(task.id)).toEqual(["project-a"])
    expect(f.host.projectKnowledgeIds(task.id, "project-b")).toEqual([])
  })
})

describe("T02 Bot 预约与代次校验", () => {
  it("周期跟进复用一个预约，取消可重试且保留人类计划", () => {
    const f = fixture()
    const work = f.work()
    const human = f.save(work.id, { frequency: "weekdays", runAtTime: "10:00" })
    const task = f.store.enqueue({
      botId: work.botId,
      workId: work.id,
      requestId: "book",
      message: "跟进"
    })
    const once = f.store.setBotWorkFollowup(task, { afterSeconds: 300, reason: "首次核查" })
    expect(once).toMatchObject({ frequency: "once", nextRunAt: f.at(fiveMinutes) })
    for (const [timing, nextRunAt, label] of [
      [{ frequency: "interval", intervalMinutes: 5 }, f.at(fiveMinutes), "每隔 5 分钟"],
      [{ frequency: "daily", runAtTime: "10:30" }, "2026-12-02T02:30:00.000Z", "每天 10:30"],
      [{ frequency: "weekdays", runAtTime: "08:00" }, "2026-12-03T00:00:00.000Z", "工作日 08:00"],
      [{ frequency: "weekly", weekday: 0, runAtTime: "09:00" }, "2026-12-06T01:00:00.000Z", "每周日 09:00"]
    ] as const) {
      const saved = f.store.setBotWorkFollowup(task, { ...timing, reason: "检查回执" })
      expect(saved).toMatchObject({
        ...timing,
        id: once.id,
        nextRunAt,
        taskWakeup: { createdBy: "bot", mode: "check_in", kind: "bot_followup" }
      })
      expect(saved.runAt).toBeUndefined()
      expect(formatTaskWakeups([saved])).toContain(label)
      expect(f.store.listBoardWorkWakeups(work.id)).toHaveLength(2)
    }
    for (const hadFollowup of [true, false]) {
      expect(f.store.setBotWorkFollowup(task, { cancel: true })).toEqual({
        cancelled: true,
        hadFollowup
      })
      expect(f.store.listBoardWorkWakeups(work.id)).toEqual([human])
    }
  })

  it("审核中答疑不能预约，用户明确要求继续后可恢复进行中并设置和取消周期跟进", async () => {
    const results: unknown[] = []
    const f = fixture(async (host, task) => {
      const tools = createBotWorkTools(task, () => host, new AbortController().signal, undefined, true)
      const tool = tools.find(entry => entry.name === "bot_work_set_followup")!
      const args = { frequency: "interval" as const, intervalMinutes: 10, reason: "查询回执" }
      expect(() => host.setBotWorkFollowup(task.id, args)).toThrow('bot_work_update(status="in_progress")')
      expect(() => host.setBotWorkFollowup(task.id, { cancel: true })).toThrow("只是提问")
      expect(f.store.getBoardWork(task.workId!).boardStatus).toBe("in_review")
      host.updateWorkProgress(task.id, { status: "in_progress", summary: "继续核对" })
      for (const input of [args, { cancel: true }]) {
        const result = await tool.invoke({
          type: "tool_call",
          name: tool.name,
          id: String(results.length),
          args: input
        })
        results.push(JSON.parse(String(result.content)).receipt)
      }
      return { state: "completed" }
    })
    const work = f.work("in_review")
    await f.host.commentBoardWork({ ...operation(work, "continue"), message: "每十分钟核对回执" })
    await vi.waitFor(() => expect(results).toHaveLength(2))
    expect(results).toMatchObject([
      { frequency: "interval", intervalMinutes: 10 },
      { cancelled: true, hadFollowup: true }
    ])
    expect(f.store.listBoardWorkWakeups(work.id)).toEqual([])
  })

  it("用户可将 Bot 预约改为周期计划并停用，旧回合不能覆盖或取消", () => {
    const f = fixture()
    const work = f.work()
    const task = f.store.enqueue({ botId: work.botId, workId: work.id, requestId: "a", message: "跟进" })
    const once = f.store.setBotWorkFollowup(task, { afterSeconds: 300, reason: "查回执" })
    const edit = { scheduleId: once.id, frequency: "daily" as const, runAtTime: "15:00" }
    const daily = f.save(work.id, { ...edit, mode: "remind_only" })
    expect(daily).toMatchObject({ taskWakeup: once.taskWakeup, nextRunAt: "2026-12-02T07:00:00.000Z" })
    const paused = f.save(work.id, { ...edit, enabled: false })
    expect(paused.nextRunAt).toBeNull()
    expect(() => f.store.setBotWorkFollowup(task, { cancel: true })).toThrow("用户已调整")
    expect(() => f.store.setBotWorkFollowup(task, { ...edit, reason: "继续" })).toThrow("用户已调整")
    expect(f.store.listBoardWorkWakeups(work.id)).toEqual([paused])
    expect(f.save(work.id, edit).nextRunAt).toBe(daily.nextRunAt)
  })

  it.each([
    { frequency: "interval", intervalMinutes: 4 },
    { frequency: "interval", intervalMinutes: 525601 },
    { frequency: "interval", intervalMinutes: 5.5 },
    { frequency: "interval", intervalMinutes: 10, afterSeconds: 300 },
    { frequency: "interval", intervalMinutes: 10, runAtTime: "09:00" },
    { frequency: "daily", runAtTime: "24:00" },
    { frequency: "weekdays", runAtTime: "09:00", weekday: 1 },
    { frequency: "weekly", runAtTime: "09:00" },
    { frequency: "weekly", runAtTime: "09:00", weekday: 7 },
    { frequency: "weekly", runAtTime: "09:00", weekday: 1.5 },
    { frequency: "once", afterSeconds: 300, intervalMinutes: 5 },
    { afterSeconds: 300, reason: " " },
    { afterSeconds: 300, reason: "长".repeat(501) },
    { cancel: true, afterSeconds: 300 }
  ] as const)("拒绝无效的跟进参数 %#", input => {
    const f = fixture()
    const work = f.work()
    const task = f.store.enqueue({ botId: work.botId, workId: work.id, requestId: "b", message: "跟进" })
    expect(() => f.store.setBotWorkFollowup(task, { reason: "检查", ...input })).toThrow()
    expect(f.store.listBoardWorkWakeups(work.id)).toEqual([])
  })

  it.each(["once", "interval"] as const)("唤醒消息使用 %s 触发后的实际排期，排除仅提醒计划", frequency => {
    const f = fixture()
    const work = f.work()
    const source = f.store.enqueue({ botId: work.botId, workId: work.id, requestId: "c", message: "跟进" })
    const timing = frequency === "once" ? { afterSeconds: 300 } : { frequency, intervalMinutes: 5 }
    f.store.setBotWorkFollowup(source, { ...timing, reason: "跟进" })
    f.store.transition(source.id, "running")
    f.store.transition(source.id, "completed")
    f.save(work.id, { mode: "remind_only", frequency: "daily", runAtTime: "14:00" })
    f.advance(fiveMinutes)
    f.host.resume()
    const [task] = f.tasks()
    if (task.origin.kind !== "schedule") throw new Error("缺少自动唤醒回合")
    const activeWakeups = f.host.listBoardWorkWakeups(work.id)
    const message = taskWakeupUserMessage(task, task.origin, null, { title: work.title, activeWakeups })
    expect(message).toContain("任务标题：检查验收进展。")
    expect(formatTaskWakeups(activeWakeups)).toContain("人类定时计划（每天 14:00）")
    expect(message).not.toContain("14:00")
    if (frequency === "interval") {
      expect(message).toContain("下次预计唤醒时间（GMT+8）：2026-12-02 09:10:00")
      expect(message).toContain("无需再次调用 bot_work_set_followup")
    } else {
      expect(message).toContain("当前无已排定的后续自动唤醒")
      expect(message).not.toContain("下次预计唤醒时间")
    }
  })

  it("Bots 的例行任务包含本会话的提醒、定时检查和 Bot 预约，保留原任务身份和版本", () => {
    const f = fixture()
    const work = f.work()
    const reminder = f.save(work.id, { mode: "remind_only", reason: "等验收" })
    const periodic = f.save(work.id, { frequency: "weekdays", runAtTime: "09:00", enabled: false })
    const source = f.store.enqueue({ botId: f.bot.id, workId: work.id, requestId: "ask", message: "跟进" })
    const followup = f.store.setBotWorkFollowup(source, { afterSeconds: 600, reason: "检查回执" })
    const listed = f.host.snapshot().schedules
    expect(listed.map(item => item.id)).toEqual([reminder.id, periodic.id, followup.id])
    for (const schedule of f.host.listBoardWorkWakeups(work.id)) {
      expect(listed.find(item => item.id === schedule.id)).toEqual({
        ...schedule, workTitle: work.title, audienceKey: "desktop"
      })
    }
    const replaced = f.store.setBotWorkFollowup(source, { afterSeconds: 900, reason: "等待新的回执" })
    const stale = { workId: work.id, scheduleId: followup.id, expectedVersion: followup.version }
    expect(() => f.host.deleteBoardWorkWakeup(stale)).toThrow(/已改变/)
    expect(() => f.host.saveBoardWorkWakeup({ ...stale, enabled: true, mode: "check_in",
      frequency: "once", runAt: f.at(20 * 60_000) })).toThrow(/已改变/)
    expect(f.store.listBoardWorkWakeups(work.id)).toContainEqual(replaced)
  })

  it("私聊与项目分别返回原会话计划，排除已解除关联或归属不符的计划", () => {
    const f = fixture()
    const project = f.work("in_progress", "project-a")
    const projectPlan = f.save(project.id)
    const work = f.work()
    const plan = f.save(work.id)
    const visible = (audience: string) => f.host.snapshot().schedules
      .filter(item => (item.audienceKey ?? "desktop") === audience).map(item => item.id)
    expect(visible("desktop")).toEqual([plan.id])
    expect(visible(project.audienceKey)).toEqual([projectPlan.id])
    expect(f.host.listBoardWorkWakeups(project.id)).toEqual([projectPlan])
    f.db.run("UPDATE bot_work_items SET audience_key='im:other' WHERE id=?", [work.id])
    expect(visible("desktop")).toEqual([])
    f.db.run("UPDATE bot_work_items SET audience_key='desktop', detached=1 WHERE id=?", [work.id])
    expect(visible("desktop")).toEqual([])
    expect(visible(project.audienceKey)).toEqual([projectPlan.id])
    f.db.run("UPDATE bot_work_items SET space_id='other' WHERE id=?", [project.id])
    expect(f.host.snapshot().schedules).toEqual([])
  })

  it("任务子会话一直注册工具，且只更新一个 Bot 预约", async () => {
    const followups: BotSchedule[] = []
    const f = fixture(async (host, task) => {
      if (task.origin.kind === "schedule") {
        const tools = createBotWorkTools(task, () => host, new AbortController().signal)
        const tool = tools.find(entry => entry.name === "bot_work_set_followup")!
        // The Host clock can advance after the task was admitted.
        f.advance(45_123)
        const calls = [
          { runAt: f.at(fiveMinutes), reason: "first" },
          { afterSeconds: 600, reason: "second" }
        ]
        for (const args of calls) {
          const payload = await tool.invoke({ type: "tool_call", id: args.reason, name: tool.name, args })
          const result = JSON.parse(typeof payload === "string" ? payload : String(payload.content))
          followups.push(result.receipt)
        }
      }
      return { state: "completed" }
    })
    const work = f.work()
    const human = f.save(work.id, { mode: "remind_only" })
    const taskShape = { id: "x", workId: work.id }
    expect(createBotWorkTools(taskShape, () => f.host, new AbortController().signal)
      .map(tool => tool.name)).toContain("bot_work_set_followup")
    expect(createBotWorkTools({ id: "y" }, () => f.host, new AbortController().signal)
      .map(tool => tool.name)).not.toContain("bot_work_set_followup")
    await f.host.checkBoardWorkNow(operation(work, "set-followup"))
    await vi.waitFor(() => expect(followups).toHaveLength(2))
    expect(followups[1]).toMatchObject({ id: followups[0].id, version: 2, workId: work.id,
      runAt: "2026-12-02T01:10:45.123Z", nextRunAt: "2026-12-02T01:10:45.123Z",
      taskWakeup: { createdBy: "bot", mode: "check_in", kind: "bot_followup", reason: "second" } })
    expect(f.store.listBoardWorkWakeups(work.id)).toEqual([human, followups[1]])
    expect(() => f.store.saveSchedule(f.bot.id, human, human.nextRunAt, human)).toThrow("任务看板")
    expect(() => f.store.removeSchedule(human.id, human.version)).toThrow("任务看板")
  })

  const clockHint = "当前北京时间 2026-12-02 09:00:00，最早可预约 2026-12-02 09:05:00；相对延时请传 afterSeconds（至少 300 秒）"

  it.each([
    { timing: { afterSeconds: 299 }, message: "预约跟进时间至少需在 5 分钟之后" },
    { timing: { afterSeconds: 300.5 }, message: "预约跟进时间至少需在 5 分钟之后" },
    { timing: { afterSeconds: 315_360_001 }, message: "预约跟进时间至少需在 5 分钟之后" },
    { timing: { runAt: "2026-12-02T08:59:00+08:00" }, message: "预约跟进时间至少需在 5 分钟之后" },
    { timing: { runAt: "2026-12-02T09:10:00+08:00", afterSeconds: 600 }, message: "请提供 runAt 或 afterSeconds 中的一个" },
    { timing: {}, message: "请提供 runAt 或 afterSeconds 中的一个" }
  ])("拒绝预约参数 $timing 并返回宿主时钟提示", ({ timing, message }) => {
    const f = fixture()
    const work = f.work()
    const task = f.store.enqueue({ botId: work.botId, workId: work.id, requestId: "invalid-time", message: "继续" }, { kind: "user" })
    expect(() => f.store.setBotWorkFollowup(task, { ...timing, reason: "核查" }))
      .toThrow(expect.objectContaining({ code: "INVALID_INPUT", message: `${message}（${clockHint}）` }))
    expect(f.store.listBoardWorkWakeups(work.id)).toEqual([])
  })

  it("工具参数格式校验失败时也返回宿主时钟提示", async () => {
    const f = fixture()
    const tools = createBotWorkTools({ id: "task", workId: "work" }, () => f.host, new AbortController().signal)
    const tool = tools.find(entry => entry.name === "bot_work_set_followup")!
    for (const timing of [{ afterSeconds: 0 }, { afterSeconds: 300.5 }, { afterSeconds: 315_360_001 }, { runAt: "" }]) {
      await expect(tool.invoke({ type: "tool_call", id: "invalid", name: tool.name, args: { ...timing, reason: "核查" } }))
        .rejects.toThrow(clockHint)
    }
  })

  it.each(["cancel", "reschedule"] as const)("用户 %s 后旧轮次无法覆盖预约", action => {
    const f = fixture()
    const work = f.work()
    const human = f.save(work.id, { mode: "remind_only" })
    const task = f.store.enqueue({ botId: work.botId, workId: work.id, requestId: "old-turn", message: "继续" }, { kind: "user" })
    const input = { runAt: f.at(fiveMinutes), reason: "等待回执" }
    expect(() => f.store.setBotWorkFollowup(task, { ...input, runAt: f.at(fiveMinutes - 1) })).toThrow("至少需在 5 分钟之后")
    expect(() => f.store.setBotWorkFollowup(task, { ...input, runAt: "2026-12-03T09:00:00" })).toThrow("至少需在 5 分钟之后")
    expect(() => f.store.setBotWorkFollowup({ ...task, claimedBoardEpoch: task.claimedBoardEpoch! + 1 }, input)).toThrow("任务状态已变化")
    const bot = f.store.setBotWorkFollowup(task, input)
    if (action === "cancel") f.host.deleteBoardWorkWakeup({ workId: work.id, scheduleId: bot.id })
    else f.save(work.id, { scheduleId: bot.id, runAt: f.at(fiveMinutes * 2), mode: "remind_only" })
    expect(f.store.getBoardWork(work.id)).toMatchObject({ boardEpoch: work.boardEpoch, followupEpoch: work.followupEpoch + 1 })
    expect(() => f.store.setBotWorkFollowup(task, input)).toThrow("用户已调整或取消定时跟进")
    expect(f.store.listBoardWorkWakeups(work.id)).toEqual(action === "cancel" ? [human] : [
      human, expect.objectContaining({ id: bot.id, nextRunAt: f.at(fiveMinutes * 2), taskWakeup: bot.taskWakeup })
    ])
  })
})

describe("T03 核查结算", () => {
  it("updates the board clock on every wakeup and only promotes material changes in Bots", async () => {
    let round = 0
    const f = fixture(async (host, task) => {
      round++
      host.reportBoardOutcome(task.id, round <= 6
        ? { status: "in_progress", waitingExternal: true, waitingOn: "财务审批", summary: `等待审批（第 ${round} 次）` }
        : { status: "in_progress", summary: "审批通过", evidence: "已收到审批回执" })
      return { state: "completed", result: "内部检查信息" }
    })
    const { work, task } = f.store.createWork({ botId: f.bot.id, title: "跟进审批", goal: "检查审批", operationId: "check" })
    f.store.transition(task.id, "running")
    f.store.transition(task.id, "completed")
    const before = f.store.getBoardWork(work.id)
    f.save(work.id, { frequency: "interval", intervalMinutes: 5 })
    for (let i = 1; i <= 7; i++) {
      f.advance(fiveMinutes)
      f.host.resume()
      await vi.waitFor(() => expect(f.store.getBoardWork(work.id).lastCheck?.checkedAt).toBe(f.now()))
      const current = f.store.getBoardWork(work.id)
      expect(current.boardStatus).toBe(before.boardStatus)
      expect(current.activity).toEqual(before.activity)
      expect(current).not.toHaveProperty("recentProgress")
      const item = f.store.workActivityPage(f.bot.id, "desktop").items.find(row => row.id === work.id)
      expect(item?.recentProgress).toMatchObject({
        checkedAt: i <= 6 ? start + fiveMinutes : f.now(),
        summary: i <= 6 ? "等待审批（第 1 次）" : "审批通过"
      })
    }
    expect(f.tasks()).toHaveLength(7)
    expect(f.notifications).not.toHaveBeenCalled()
  })

  it.each(["unchanged", "progressed", "waiting_external", "failed", "blocked"] as const)(
    "%s 核查正确结算并保留历史成功时间", async status => {
      const blocked = status === "failed" || status === "blocked"
      const f = fixture(async (host, task) => {
        if (status === "failed") throw new Error("审批查询失败")
        host.reportBoardOutcome(task.id, {
          status: status === "blocked" ? "blocked" : "in_progress", summary: "核查记录",
          ...(status === "blocked" ? { blockedReason: "等待恢复审批权限" } : {}),
          ...(status === "waiting_external" ? { waitingExternal: true, waitingOn: "财务审批" } : {}),
          ...(status === "progressed" ? { evidence: "收到项目方确认" } : {})
        })
        return { state: "completed", result: "正常的回复正文" }
      })
      const work = f.work()
      f.store.transitionBoardStatusWithCas(work.id, work.boardEpoch, "in_progress", "in_progress", {
        lastCheck: { checkedAt: start - fiveMinutes, lastSuccessAt: start - fiveMinutes, status: "progressed", summary: "上一轮" }
      })
      f.save(work.id)
      f.advance(fiveMinutes)
      f.host.resume()
      await vi.waitFor(() => expect(f.store.getBoardWork(work.id).lastCheck).toMatchObject({
        status: blocked ? "failed" : status, checkedAt: f.now()
      }))
      const final = f.store.getBoardWork(work.id)
      expect(final.lastCheck?.lastSuccessAt).toBe(blocked ? start - fiveMinutes : f.now())
      expect(final.boardStatus).toBe(blocked ? "blocked" : "in_progress")
      const checkSettlement = f.settled.mock.calls.filter(([task]) => task.id === f.tasks()[0].id)
      if (blocked) {
        expect(final.blockedInfo).toMatchObject(status === "failed"
          ? { kind: "execution_failed", reason: "审批查询失败" }
          : { kind: "business", reason: "等待恢复审批权限" })
        expect(checkSettlement).toHaveLength(1)
      } else {
        expect(f.tasks()[0].origin).toMatchObject({ workResultSilent: true })
        expect(checkSettlement).toHaveLength(0)
      }
      expect(f.notifications).not.toHaveBeenCalled()
    }
  )
})

describe("T04 非东八区下的工作日和周期计算", () => {
  it("接受工作日时刻并拒绝多余字段，在纽约时区依然按北京时间计算", () => {
    vi.stubEnv("TZ", "America/New_York")
    const config = { name: "工作日", message: "查进度", enabled: true, frequency: "weekdays", runAtTime: "09:00" }
    const weekdays = parseSchedule(config)
    expect(weekdays).toMatchObject({ frequency: "weekdays", runAtTime: "09:00" })
    expect(() => parseSchedule({ ...config, runAtTime: undefined })).toThrow()
    for (const extra of [{ runAt: "2026-12-04T09:00:00+08:00" }, { weekday: 1 }, { intervalMinutes: 15 }])
      expect(() => parseSchedule({ ...config, ...extra })).toThrow()
    const friday = new Date("2026-12-04T09:00:01+08:00")
    for (const day of [friday, new Date("2026-12-05T06:00:00+08:00"), new Date("2026-12-06T19:00:00+08:00")])
      expect(computeNextTaskWakeupAt(weekdays, day)).toBe("2026-12-07T01:00:00.000Z")
    expect(computeNextTaskWakeupAt(weekdays, new Date("2026-12-04T09:00:00+08:00"))).toBe("2026-12-04T01:00:00.000Z")
    expect(computeNextTaskWakeupAt({ ...weekdays, frequency: "daily" }, friday)).toBe("2026-12-05T01:00:00.000Z")
    expect(computeNextTaskWakeupAt({ ...weekdays, frequency: "weekly", weekday: 5 }, friday)).toBe("2026-12-11T01:00:00.000Z")
    expect(computeNextTaskWakeupAt({ frequency: "interval", intervalMinutes: 5 }, friday)).toBe("2026-12-04T01:05:00.000Z")
    expect(computeNextTaskWakeupAt({ frequency: "once", runAt: "2026-12-04T09:00:01+08:00" }, friday)).toBeNull()
  })
})

describe("T05 终态、休眠合并与立即检查", () => {
  it("调度器自动唤起顺延检查，不依赖刷新界面或重启应用", () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] })
    try {
      const f = fixture()
      const work = f.work()
      const source = f.store.enqueue({ botId: work.botId, workId: work.id, requestId: "run", message: "处理" })
      f.store.transition(source.id, "running")
      const plan = f.save(work.id)
      f.advance(fiveMinutes)
      vi.advanceTimersByTime(fiveMinutes)
      expect(f.tasks()).toHaveLength(0)
      expect(f.store.schedules("enabled")[0].nextRunAt).toBe(f.at(60_000))
      f.store.transition(source.id, "completed")
      f.advance(60_000)
      vi.advanceTimersByTime(60_000)
      expect(f.tasks()).toMatchObject([{ origin: { scheduleId: plan.id } }])
      expect(f.store.schedules("enabled")).toEqual([])
      expect(f.errors).not.toHaveBeenCalled()
    } finally {
      vi.useRealTimers()
    }
  })

  it.each(["queued", "running", "waiting_user"] as const)(
    "原任务 %s 时单次预约持续顺延，空闲后只跟进一次并保留原计划时间", state => {
      const f = fixture()
      const work = f.work()
      const source = f.store.enqueue({ botId: work.botId, workId: work.id, requestId: "busy", message: "处理" })
      if (state !== "queued") f.store.transition(source.id, "running")
      if (state === "waiting_user") f.store.transition(source.id, "waiting_user")
      const plan = f.store.setBotWorkFollowup(source, { afterSeconds: 300, reason: "核对回执" })
      f.advance(fiveMinutes)
      f.host.resume()
      f.host.resume()
      const [deferred] = f.host.listBoardWorkWakeups(work.id)
      expect(deferred).toMatchObject({ id: plan.id, enabled: true, nextRunAt: f.at(60_000), runAt: plan.runAt })
      expect(deferred.lastTriggeredAt).toBeUndefined()
      expect(f.tasks()).toHaveLength(0)
      f.advance(60_000)
      f.host.resume()
      expect(f.store.boardNextWakeups([work.id]).get(work.id)?.at).toBe(f.now() + 60_000)
      if (state !== "running") f.store.transition(source.id, "running")
      f.store.transition(source.id, "completed")
      f.advance(59_999)
      f.host.resume()
      expect(f.tasks()).toHaveLength(0)
      f.advance(1)
      f.host.resume()
      f.host.resume()
      expect(f.tasks()).toMatchObject([{ state: "queued", origin: {
        scheduleId: plan.id, taskWakeup: { scheduledAt: plan.runAt, reason: "核对回执" }
      } }])
      expect(f.host.listBoardWorkWakeups(work.id)).toMatchObject([
        { id: plan.id, enabled: false, nextRunAt: null, lastTriggeredAt: f.at(0) }
      ])
    }
  )

  it("顺延中的单次检查仍可改期或删除，重启和过期回调都不能重复触发", () => {
    const f = fixture()
    const work = f.work()
    const source = f.store.enqueue({ botId: work.botId, workId: work.id, requestId: "busy", message: "排队" })
    const user = f.save(work.id)
    const bot = f.store.setBotWorkFollowup(source, { afterSeconds: 300, reason: "稍后跟进" })
    f.advance(fiveMinutes)
    f.host.resume()
    const reopened = new BotStore(f.db, f.now)
    const pending = reopened.listBoardWorkWakeups(work.id)
    expect(pending.map(item => item.nextRunAt)).toEqual([f.at(60_000), f.at(60_000)])
    f.store.transition(source.id, "cancelled")
    const revised = f.save(work.id, { scheduleId: user.id, runAt: f.at(fiveMinutes) })
    f.host.deleteBoardWorkWakeup({ workId: work.id, scheduleId: bot.id })
    f.advance(60_000)
    for (const stale of pending) reopened.fireSchedule(stale, null)
    f.host.resume()
    expect(f.tasks()).toHaveLength(0)
    f.advance(fiveMinutes)
    f.host.resume()
    expect(f.tasks()).toMatchObject([{ origin: { scheduleId: user.id, taskWakeup: { scheduledAt: revised.runAt } } }])
  })

  it.each(["done", "cancelled"] as const)("%s 停用所有计划并取消未开始的检查", status => {
    const f = fixture()
    const work = f.work()
    const periodic = f.save(work.id, { frequency: "interval", intervalMinutes: 5 })
    f.save(work.id, { mode: "remind_only" })
    const task = f.store.enqueue({ botId: work.botId, workId: work.id, requestId: "before-close", message: "下次见" }, { kind: "user" })
    f.store.transition(task.id, "running")
    const bot = f.store.setBotWorkFollowup(task, { runAt: f.at(fiveMinutes * 2), reason: "仍在等待" })
    f.store.transition(task.id, "completed")
    f.advance(fiveMinutes)
    f.host.resume()
    expect(f.tasks()).toMatchObject([{ state: "queued" }])
    f.store.transitionBoardStatusWithCas(work.id, work.boardEpoch, "in_progress", status)
    expect(f.tasks()).toMatchObject([{ state: "cancelled" }])
    expect(f.store.listBoardWorkWakeups(work.id)).toHaveLength(3)
    for (const schedule of f.store.listBoardWorkWakeups(work.id)) expect(schedule).toMatchObject({ enabled: false, nextRunAt: null })
    expect(f.store.listBoardWorkWakeups(work.id).find(item => item.id === bot.id)?.version).toBe(bot.version + 1)
    expect(f.store.listBoardWorkWakeups(work.id).find(item => item.id === periodic.id)?.version).toBe(periodic.version + 2)
    expect(() => f.save(work.id)).toThrow("已结束")
  })

  it("在聊天侧完成工作时停用人类计划和 Bot 预约，并取消未开始的唤醒", () => {
    const f = fixture()
    const { work, task } = f.store.createWork({
      botId: f.bot.id, operationId: "chat-work", title: "跟进审批", goal: "核对审批状态"
    })
    expect(work).toMatchObject({ taskOriginKind: "chat", completionPolicy: "review_required" })
    f.store.transition(task.id, "running")
    const followup = f.store.setBotWorkFollowup(task, { runAt: f.at(fiveMinutes * 2), reason: "再核查" })
    f.store.settle(task.id, "completed", null)
    const plan = f.save(work.id, { frequency: "interval", intervalMinutes: 5 })
    f.advance(fiveMinutes)
    f.host.resume()
    expect(f.tasks()).toMatchObject([{ state: "queued", origin: { scheduleId: plan.id } }])

    const complete = () => f.store.changeWork(f.bot.id, work.id, f.store.getBoardWork(work.id).version, "chat-complete", "complete")
    const ordinary = f.store.enqueue({ botId: f.bot.id, workId: work.id, requestId: "chat-input", message: "补充说明" }, { kind: "user" })
    expect(complete).toThrow("请先处理待办或停止当前执行后再完成工作")
    expect(f.host.listBoardWorkWakeups(work.id).every(schedule => schedule.enabled)).toBe(true)
    f.store.transition(ordinary.id, "cancelled")

    expect(complete()).toMatchObject({ boardStatus: "done", state: "completed" })
    expect(f.tasks()).toMatchObject([{ state: "cancelled", origin: { scheduleId: plan.id } }])
    expect(f.host.listBoardWorkWakeups(work.id)).toEqual(expect.arrayContaining([
      expect.objectContaining({ id: plan.id, enabled: false, nextRunAt: null, version: plan.version + 2 }),
      expect.objectContaining({ id: followup.id, enabled: false, nextRunAt: null, version: followup.version + 1 })
    ]))
  })

  it("休眠错过多个周期只执行一次，已排队时跳过并推进到下次", () => {
    const f = fixture()
    const work = f.work()
    const plan = f.save(work.id, { frequency: "daily", runAtTime: "10:00" })
    f.advance(5 * 24 * 60 * 60_000 + 2 * 60 * 60_000)
    f.host.resume()
    f.host.resume()
    expect(f.tasks()).toMatchObject([{ state: "queued", origin: { scheduleId: plan.id } }])
    expect(f.store.listBoardWorkWakeups(work.id)).toMatchObject([{ nextRunAt: "2026-12-08T02:00:00.000Z", lastTriggeredAt: f.at(0) }])
    f.advance(24 * 60 * 60_000)
    f.host.resume()
    expect(f.tasks()).toHaveLength(1)
    expect(f.store.listBoardWorkWakeups(work.id)[0].nextRunAt).toBe("2026-12-09T02:00:00.000Z")
  })

  it("立即检查复用原任务并返回幂等回执，拒绝忙碌和非进行中任务", async () => {
    const f = fixture()
    const work = f.work()
    const input = operation(work, "manual")
    expect(await f.host.checkBoardWorkNow(input)).toMatchObject({ id: work.id })
    expect(await f.host.checkBoardWorkNow(input)).toMatchObject({ id: work.id })
    expect(f.tasks()).toMatchObject([{ workId: work.id, threadId: work.threadId, claimedBoardEpoch: work.boardEpoch,
      claimedFollowupEpoch: work.followupEpoch, origin: { taskWakeup: { scheduledAt: f.at(0), reason: "用户手动立即检查" } } }])
    await expect(f.host.checkBoardWorkNow(operation(f.store.getBoardWork(work.id), "another"))).rejects.toMatchObject({ code: "CONFLICT" })
    f.store.transition(f.tasks()[0].id, "running")
    await expect(f.host.checkBoardWorkNow(operation(f.store.getBoardWork(work.id), "running"))).rejects.toMatchObject({ code: "CONFLICT" })
    await expect(f.host.checkBoardWorkNow(operation(f.work("todo"), "todo"))).rejects.toMatchObject({ code: "CONFLICT" })
  })

  it("批量投影每张卡的最早启用计划，且编辑和删除只能作用于所属任务", async () => {
    const f = fixture()
    const first = f.work()
    const second = f.work("todo")
    const later = f.save(first.id, { runAt: f.at(fiveMinutes * 2) })
    const earlier = f.save(first.id, { mode: "remind_only" })
    const disabled = f.save(second.id, { enabled: false })
    expect(() => f.save(second.id, { scheduleId: earlier.id })).toThrow("定时计划不存在")
    expect(() => f.host.deleteBoardWorkWakeup({ workId: first.id, scheduleId: disabled.id })).toThrow("定时计划不存在")
    const readWakeups = vi.spyOn(f.store, "boardNextWakeups")
    const page = await f.host.board.query({ scope: "all" })
    expect(page.in_progress.items).toMatchObject([{ id: first.id, nextWakeupAt: Date.parse(earlier.nextRunAt!), nextWakeupMode: "remind_only" }])
    expect(page.todo.items).toMatchObject([{ id: second.id, nextWakeupAt: null, nextWakeupMode: null }])
    expect(readWakeups).toHaveBeenCalledExactlyOnceWith([second.id, first.id])
    const updated = f.save(first.id, { scheduleId: earlier.id, frequency: "weekdays", runAtTime: "09:00", enabled: false, reason: "工作日提醒" })
    expect(updated).toMatchObject({ version: earlier.version + 1, frequency: "weekdays", nextRunAt: null,
      taskWakeup: { createdBy: "user", kind: "periodic", reason: "工作日提醒" } })
    expect(f.store.getBoardWork(first.id)).toMatchObject({ boardEpoch: first.boardEpoch, followupEpoch: first.followupEpoch })
    expect(await f.host.board.get(first.id)).toMatchObject({ nextWakeupAt: Date.parse(later.nextRunAt!), nextWakeupMode: "check_in" })
    f.host.deleteBoardWorkWakeup({ workId: first.id, scheduleId: earlier.id })
    expect(f.host.listBoardWorkWakeups(first.id)).toEqual([later])
  })

  it("升级旧数据库时回填任务索引并为新轮次保存预约代次", () => {
    const f = fixture()
    const work = f.work()
    const schedule = f.save(work.id)
    f.db.run("DROP INDEX bot_schedules_work_id")
    f.db.run("ALTER TABLE bot_schedules DROP COLUMN work_id")
    f.db.run("ALTER TABLE bot_tasks DROP COLUMN claimed_followup_epoch")
    const store = new BotStore(f.db, f.now)
    expect(store.listBoardWorkWakeups(work.id)).toEqual([schedule])
    expect(store.boardNextWakeups([work.id]).get(work.id)).toEqual({ at: Date.parse(schedule.nextRunAt!), mode: "check_in" })
    const task = store.enqueue({ botId: work.botId, workId: work.id, requestId: "after-upgrade", message: "继续" }, { kind: "user" })
    expect(store.getTask(task.id).claimedFollowupEpoch).toBe(work.followupEpoch)
  })
})

describe("例行任务共享容量", () => {
  function reserve199(f: ReturnType<typeof fixture>, workId: string) {
    for (let i = 0; i < 199; i++)
      f.store.saveBoardWorkWakeup({ workId, mode: "remind_only", enabled: false, frequency: "daily", runAtTime: "09:00" })
  }

  it("达到上限时原 Bot 可以在本轮内续约同一个名额，执行结束释放后重新预约需要可用名额", () => {
    const f = fixture()
    const work = f.work()
    reserve199(f, work.id)
    const source = f.store.enqueue({ botId: work.botId, workId: work.id, requestId: "book", message: "跟进" })
    const book = (task: BotTask) => f.store.setBotWorkFollowup(task, { afterSeconds: 300, reason: "核对审批" })
    const first = book(source)
    f.store.transition(source.id, "running")
    f.store.transition(source.id, "completed")
    f.advance(fiveMinutes)
    f.host.resume()
    const [checking] = f.tasks()
    f.store.transition(checking.id, "running")
    expect(book(checking).id).toBe(first.id)
    f.store.transition(checking.id, "completed")
    expect(() => f.save(work.id)).toThrow("例行任务已达上限")
    f.advance(fiveMinutes)
    f.host.resume()
    const next = f.tasks().find(t => t.state === "queued")!
    f.store.transition(next.id, "running")
    f.store.transition(next.id, "completed")
    const replacement = f.save(work.id)
    const later = f.store.enqueue({ botId: work.botId, workId: work.id, requestId: "again", message: "再跟进" })
    expect(() => book(later)).toThrow("例行任务已达上限")
    f.host.deleteBoardWorkWakeup({ workId: work.id, scheduleId: replacement.id })
    expect(book(later).id).toBe(first.id)
  })

  it("单次检查排队、执行和等用户时保留名额，结算后让给普通例行，满额不能重新启用历史计划", () => {
    const f = fixture()
    const work = f.work()
    const plan = f.save(work.id)
    reserve199(f, work.id)
    const create = () => f.store.saveSchedule(f.bot.id, {
      name: "周报", message: "汇总进展", enabled: false, frequency: "weekly", weekday: 3, runAtTime: "09:00"
    }, null)
    expect(create).toThrow("例行任务已达上限")
    f.advance(fiveMinutes)
    f.host.resume()
    const [task] = f.tasks()
    expect(create).toThrow("例行任务已达上限")
    f.store.transition(task.id, "running")
    expect(create).toThrow("例行任务已达上限")
    f.store.transition(task.id, "waiting_user")
    expect(create).toThrow("例行任务已达上限")
    f.store.transition(task.id, "running")
    f.store.transition(task.id, "completed")
    const weekly = create()
    expect(f.store.schedules()).toHaveLength(201)
    expect(() => f.save(work.id, { scheduleId: plan.id })).toThrow("例行任务已达上限")
    expect(f.host.listBoardWorkWakeups(work.id).find(item => item.id === plan.id)).toMatchObject({
      enabled: false, lastTriggeredAt: f.at(0)
    })
    f.store.removeSchedule(weekly.id, weekly.version)
    expect(f.save(work.id, { scheduleId: plan.id }).enabled).toBe(true)
    expect(() => f.save(work.id)).toThrow("例行任务已达上限")
  })

  it("单次提醒发送后立即释放，普通单次例行完成后也释放，历史记录和原 ID 保留", () => {
    const f = fixture()
    const work = f.work()
    reserve199(f, work.id)
    const reminder = f.save(work.id, { mode: "remind_only" })
    f.advance(fiveMinutes)
    f.host.resume()
    expect(f.notifications).toHaveBeenCalledTimes(1)
    const input = { name: "核对周报", message: "汇总", enabled: true, frequency: "once" as const, runAt: f.at(fiveMinutes) }
    const routine = f.store.saveSchedule(f.bot.id, input, input.runAt)
    f.advance(fiveMinutes)
    f.store.fireSchedule(routine, null)
    const task = f.store.recentTasks().find(t => t.origin.kind === "schedule" && t.origin.scheduleId === routine.id)!
    expect(() => f.save(work.id)).toThrow("例行任务已达上限")
    f.store.transition(task.id, "running")
    f.store.transition(task.id, "completed")
    const created = f.save(work.id)
    const rows = f.store.schedules()
    expect(rows.map(row => row.id)).toEqual(expect.arrayContaining([reminder.id, routine.id, created.id]))
    const existing = rows.find(row => row.id === routine.id)!
    expect(() => f.store.saveSchedule(f.bot.id, { ...input, runAt: f.at(fiveMinutes) }, f.at(fiveMinutes), existing))
      .toThrow("例行任务已达上限")
    expect(f.store.schedules().find(row => row.id === routine.id)).toEqual(existing)
  })
})
