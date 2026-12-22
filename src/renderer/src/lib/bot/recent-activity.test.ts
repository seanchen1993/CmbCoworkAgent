import { expect, it } from "vitest"
import type { BotSchedule, BotTask } from "../../../../shared/bots/contracts"
import type { BotWorkItem, BotWorkSummary } from "../../../../shared/bots/work"
import { ACTIVITY_STEP, ACTIVITY_VISIBLE, botRecentActivity, nextWorkFollowup, recentConversationTurns, recentWorkEvents } from "./recent-activity"

const work = {
  botId: "bot", id: "w", threadId: "task", parentThreadId: "main", title: "检查部署", audienceKey: "desktop",
  resultConclusion: { kind: "reported", summary: "<think>不展示</think>已核对 **3 个**页面" },
  resultPublicationId: "published",
  activity: { kind: "work", id: "w", version: 5, unread: false, updatedAt: 16, preview: "已核对 3 个页面" },
  state: "active", executionState: "completed", createdAt: 1, updatedAt: 18
} as BotWorkItem
const result = {
  id: "result", requestId: "published", botId: "bot", threadId: "main", createdAt: 15, updatedAt: 16, state: "completed",
  message: "任务有新结果 · 原任务", origin: { kind: "work_result", workId: work.id, workThreadId: work.threadId,
    workTitle: "原任务", executionTaskId: "run", executionState: "completed" }
} as BotTask
const question: BotTask = { ...result, id: "question", requestId: "q", createdAt: 25, updatedAt: 50, message: "进展如何？",
  origin: { kind: "user", workReference: { botId: "bot", workId: work.id, threadId: work.threadId,
    parentThreadId: "main", title: work.title } } }
const recent = (tasks: BotTask[], works: BotWorkSummary[]) => botRecentActivity(
  recentConversationTurns(tasks, "bot", "main", "desktop"), works, "bot", "main", "desktop")

it("combines a publication with its task and keeps idle chat out of the activity list", () => {
  const other = { ...work, id: "w2", threadId: "task2", activity: { ...work.activity!, id: "w2", updatedAt: 12, preview: "校验中" } }
  const tasks = Array.from({ length: 120 }, (_, index): BotTask =>
    ({ ...result, id: "user" + index, message: "在吗", origin: { kind: "user" }, updatedAt: 20 + index }))
  const entries = recent([{ ...result, id: "review", updatedAt: 11 }, result, ...tasks], [work, other, work])
  expect(entries.map(entry => entry.id)).toEqual(["w", "w2"])
  expect(entries[0]).toMatchObject({ title: "检查部署", time: 16, work, detail: "已核对 3 个页面" })
})

it("does not expose internal events, detached tasks or unrelated groups when a result is missing", () => {
  const group = { ...work, threadContext: { groupScopeId: "pay" }, audienceKey: "im:pay" } as BotWorkItem
  expect(recent([result, { ...result, threadId: "other" }], [group, { ...work, botId: "other" },
    { ...work, parentThreadId: "other" }, { ...work, deletionCommitted: true }])).toEqual([])
  const groupTurns = recentConversationTurns([{ ...result, threadContext: group.threadContext }], "bot", "main", "im:pay")
  expect(botRecentActivity(groupTurns, [work, group], "bot", "main", "im:pay")[0].work).toBe(group)
  expect(botRecentActivity(groupTurns, [group], "bot", "main", "im:other")).toEqual([])
  expect(recentWorkEvents(group, [question], "").some(item => item.messageId === "q")).toBe(false)
  const foreign = { ...work, audienceKey: "im:pay" }
  expect(recent([question], [foreign])).toEqual([])
  expect(recentWorkEvents({ ...work, deletionPending: true }, [question], "")).toEqual([])
  expect(recentWorkEvents({ ...work, conversation: { state: "detached" } } as BotWorkItem, [question], "")).toEqual([])
})

it("scopes project activities and timeline details to the exact thread and space even for a shared Bot", () => {
  const project = { ...work, spaceId: "alpha", audienceKey: "space:alpha" }
  const other = { ...work, spaceId: "beta", audienceKey: "space:beta", id: "other" }
  const tasks = [question, { ...question, id: "q1", spaceId: "alpha" }, { ...question, id: "q2", spaceId: "beta", updatedAt: 400 }]
  const turns = recentConversationTurns(tasks, "bot", "main", "space:alpha")
  expect(turns.map(t => t.task.id)).toEqual(["q1"])
  expect(botRecentActivity(turns, [work, project, other], "bot", "main", "space:alpha").map(row => row.work)).toEqual([project])
  expect(botRecentActivity(turns, [project], "bot", "other", "space:alpha")).toEqual([])
  expect(recent(tasks, [project, other])).toEqual([])
  expect(recentWorkEvents(project, tasks, "").map(e => e.id)).toEqual(["q1", "result", "start"])
  expect(recentWorkEvents({ ...project, audienceKey: "desktop" }, tasks, "")).toEqual([])
})

it("keeps a question in the timeline without replacing or promoting the earlier result", () => {
  const entries = recent([result, question], [work])
  expect(entries).toHaveLength(1)
  expect(entries[0]).toMatchObject({ work, time: 16, title: work.title, detail: "已核对 3 个页面" })
  const history = recentWorkEvents(work, [result, question], "检查应用状态")
  expect(history).toMatchObject([
    { time: 25, messageId: "q", text: "进展如何？" },
    { time: 16, messageId: "published", text: "已核对 3 个页面" },
    { time: 1, label: "创建任务" }
  ])
  const updated = { ...work, activity: { ...work.activity!, updatedAt: 30 } }
  expect(recentWorkEvents(updated, [result, question], "")[1]).toMatchObject({ time: 16, messageId: "published" })
  const done: BotWorkItem = { ...updated, boardStatus: "done", state: "completed", closedAt: 60,
    resultConclusion: undefined, resultPublicationId: undefined,
    timelinePublication: { publishedAt: 16, messageId: "published", summary: "已交付" } }
  expect(recentWorkEvents(done, [question], "").find(item => item.id === "result"))
    .toMatchObject({ time: 16, messageId: "published", text: "已交付" })
  expect(recent([question], [updated])[0]).toMatchObject({ time: 30, detail: "已核对 3 个页面" })
  expect(recent([{ ...question, error: "查询失败" }], [updated])[0])
    .toMatchObject({ time: 50, detail: "查询失败", tone: "error" })
})

it("仅将明确退回的操作标为修改要求，新旧评论和原任务追问均为任务讨论", () => {
  const discussion: BotTask = { ...question, threadId: work.threadId, workId: work.id,
    requestId: "board-comment-now", origin: { kind: "user", boardComment: true }, message: "修改了哪些地方？" }
  const old = { ...discussion, origin: { kind: "user" as const }, legacyWorkUpdates: true as const }
  const turns: BotTask[] = [
    discussion,
    { ...old, id: "old", requestId: "board-comment-old", createdAt: 24 },
    { ...old, id: "direct", requestId: "direct", createdAt: 23 },
    { ...old, id: "revision", requestId: "board-reject-abc", createdAt: 22, message: "能按周拆分吗？" },
    { ...old, id: "new-revision", requestId: "board-reject-new", createdAt: 21, legacyWorkUpdates: undefined }
  ]
  const events = recentWorkEvents(work, turns, "")
  expect(events.slice(0, 5).map(e => e.label)).toEqual(["任务讨论", "任务讨论", "任务讨论", "修改要求", "修改要求"])
  expect(events[0].text).toBe("修改了哪些地方？")
  expect(events[3].text).toBe("能按周拆分吗？")
})

it("验收和业务阻塞展示不同图标，保留有效摘要和已有状态的去重规则", () => {
  const reviewed: BotWorkItem = { ...work, boardStatus: "in_review",
    recentProgress: { checkedAt: 35, status: "ready_for_review", summary: "已核对 **45 件**" } }
  const blocked: BotWorkItem = { ...work, id: "blocked", boardStatus: "blocked",
    blockedInfo: { kind: "business", reason: "缺少清单", sinceAt: 34 },
    recentProgress: { checkedAt: 34, status: "failed", summary: "缺少清单" } }
  expect(recent([], [reviewed, blocked])).toMatchObject([
    { detail: "已核对 45 件", status: { icon: "review" } },
    { detail: "缺少清单", status: { icon: "blocked" } }
  ])
  expect(recentWorkEvents(reviewed, [], "")[0]).toMatchObject({ label: "待验收", tone: "review", text: "已核对 45 件" })
  expect(recentWorkEvents(blocked, [], "").filter(event => event.text === "缺少清单")).toHaveLength(1)
})

it("主对话回传不会把原执行失败的时间推迟到回传时间", () => {
  const failed: BotWorkItem = { ...work, boardStatus: "blocked", executionState: "failed",
    blockedInfo: { kind: "execution_failed", reason: "连接超时", sinceAt: 8 },
    resultConclusion: { kind: "blocked", summary: "本轮未取得结果" } }
  expect(recentWorkEvents(failed, [result], "")).toMatchObject([
    { id: "result", time: 16 }, { id: "state", text: "连接超时", time: 8 }, { id: "start", time: 1 }
  ])
})

it("补修成功仅保留真实失败时间，隐藏内部指令并隔离其他会话", () => {
  const failed: BotTask = { ...result, id: "first", threadId: work.threadId, workId: work.id, updatedAt: 8,
    origin: { kind: "work", dispatch: "create", sourceTaskId: "start" }, state: "failed", error: "INTERNAL" }
  const review: BotTask = { ...result, id: "review", message: "INTERNAL",
    origin: { kind: "work_result", workId: work.id, workThreadId: work.threadId, workTitle: work.title,
      review: { phase: "review", requestTaskId: failed.id }, executionTaskId: failed.id, executionState: "failed" } }
  const repair: BotTask = { ...failed, id: "retry", createdAt: 9, updatedAt: 14, message: "INTERNAL", state: "completed",
    origin: { kind: "work", dispatch: "repair", sourceTaskId: review.id, reviewRequestTaskId: failed.id } }
  const history = recentWorkEvents(work, [repair, failed, review, result], "")
  expect(history).toMatchObject([
    { id: "result", time: 16 }, { label: "执行失败，已重试", time: 8 }, { id: "start", time: 1 }
  ])
  expect(JSON.stringify(history)).not.toContain("INTERNAL")
  expect(recentWorkEvents(work, [repair, failed, { ...review, threadId: "other" }], "")).toHaveLength(2)
})

it("shows one follow-up per actual dispatch, using the parent user's wording and no review prompts", () => {
  const followup: BotTask = { ...question, requestId: "followup", id: "c", threadId: work.threadId, workId: work.id,
    message: "INTERNAL", createdAt: 26, origin: { kind: "work", sourceTaskId: question.id, dispatch: "follow_up" } }
  const history = recentWorkEvents(work, [question, followup, { ...followup, id: "repair",
    origin: { kind: "work", sourceTaskId: question.id, dispatch: "repair" } }], "初始要求")
  expect(history.filter(item => item.messageId === "q")).toEqual([
    { id: "c", time: 26, label: "继续处理", messageId: "q", text: "进展如何？" }
  ])
  expect(JSON.stringify(history)).not.toContain("INTERNAL")
})

it("keeps the latest check separate from the previously published answer and hides obsolete waits", () => {
  const checked: BotWorkItem = { ...work, lastCheck: {
    checkedAt: 31, summary: "等待发布窗口", status: "waiting_external"
  } }
  expect(recent([question], [checked])[0]).toMatchObject({ time: 31, detail: "等待发布窗口" })
  expect(recentWorkEvents(checked, [question], "").map(event => event.label))
    .toEqual(["等待外部处理", "主对话讨论", "已回传主对话", "创建任务"])
  const idle = { ...work, resultConclusion: undefined, resultPublicationId: undefined,
    activity: { ...work.activity!, preview: "工作正在等待你处理" } }
  expect(recent([], [idle])[0].detail).not.toContain("等待")
  expect(recent([], [{ ...work, closedAt: 34, state: "completed" }])[0]).toMatchObject({ time: 34, detail: "已完成" })
})

it("ignores routine triggers and no-change checks, including when a check follows a discussion", () => {
  const scheduled = { ...result, id: "wake", threadId: work.threadId, workId: work.id,
    createdAt: 58, updatedAt: 60, origin: { kind: "schedule", scheduleId: "watch" } } as BotTask
  const wake = { ...scheduled, origin: { ...scheduled.origin, taskWakeup: { mode: "check_in" } } } as BotTask
  const quiet: BotWorkItem = { ...work, updatedAt: 60,
    lastCheck: { checkedAt: 60, status: "unchanged", summary: "本轮无变化" } }
  const newer = { ...work, id: "newer", activity: { ...work.activity!, updatedAt: 40 } }
  const entries = recent([result, scheduled, wake], [quiet, newer])
  expect(entries.map(row => row.id)).toEqual(["newer", "w"])
  expect(entries[1]).toMatchObject({ detail: "已核对 3 个页面", time: 16 })
  expect(recent([question, wake], [quiet])[0]).toMatchObject({ time: 16, detail: "已核对 3 个页面" })
  expect(recentWorkEvents(quiet, [result, scheduled, wake], "").map(event => event.label))
    .toEqual(["已回传主对话", "创建任务"])
})

it("uses the last meaningful update across checks and shows a single progress summary", () => {
  const item: BotWorkItem = { ...work, resultPublicationId: undefined, resultConclusion: undefined,
    lastCheck: { checkedAt: 90, status: "unchanged", summary: "无变化" },
    recentProgress: { checkedAt: 31, status: "progressed", summary: "已核对 **3 个**页面" } }
  const newer = { ...work, id: "newer", activity: { ...work.activity!, updatedAt: 40 } }
  const entries = recent([], [item, newer])
  expect(entries[1]).toMatchObject({ id: item.id, detail: "已核对 3 个页面", time: 31 })
  expect(recentWorkEvents(item, [], "")).toMatchObject([
    { label: "最新进展", text: "已核对 3 个页面", time: 31 }, { label: "创建任务" }
  ])
  const published = { ...item, resultConclusion: work.resultConclusion, resultPublicationId: "published" }
  expect(recentWorkEvents(published, [], "").map(event => event.label)).toEqual(["已回传主对话", "创建任务"])
})

it("links both timelines to the same combined answer without duplicating the lead's summary", () => {
  const receipt = { messageId: "published", publishedAt: 19, combinedCount: 2, summary: "First result" }
  for (const lead of [true, false]) {
    const summary = lead ? receipt.summary : "Second result"
    const item: BotWorkItem = { ...work, id: lead ? "w" : "w2", boardStatus: "in_review",
      resultPublicationId: lead ? receipt.messageId : undefined, timelinePublication: receipt,
      resultConclusion: lead ? { kind: "reported", summary: receipt.summary } : undefined,
      lastCheck: { status: "ready_for_review", checkedAt: 19, summary } }
    expect(recentWorkEvents(item, [], "")).toMatchObject([
      { label: "已回传主对话", time: 19, messageId: "published", text: undefined },
      { label: "待验收", text: summary, tone: "review" },
      { label: "创建任务" }
    ])
  }
})

it("keeps one acceptance event even when the activity preview was clipped", () => {
  const summary = "完整的交付说明".repeat(30)
  const submission: BotWorkItem = { ...work, boardStatus: "in_review", resultPublicationId: undefined, resultConclusion: undefined,
    recentProgress: { status: "ready_for_review", checkedAt: 21, summary: summary.slice(0, 80) },
    reviewInfo: { kind: "delivery", summary, sinceAt: 21 } }
  expect(recentWorkEvents(submission, [], "")).toMatchObject([{ label: "待验收", text: summary }, { label: "创建任务" }])
  expect(recentWorkEvents({ ...submission, completionPolicy: "bot_review", state: "completed", boardStatus: "done",
    reviewInfo: null, closedAt: 21, recentProgress: { status: "progressed", checkedAt: 21, summary } }, [], ""))
    .toMatchObject([{ label: "已完成", text: summary }, { label: "创建任务" }])
})

it("keeps one actionable reason per event and preserves distinct results", () => {
  const blocked: BotWorkItem = { ...work, boardStatus: "blocked", executionState: "failed",
    blockedInfo: { kind: "execution_failed", reason: "需要恢复查询权限", sinceAt: 35 },
    lastCheck: { checkedAt: 35, status: "failed", summary: "需要恢复查询权限" } }
  expect(recentWorkEvents(blocked, [], "")).toMatchObject([
    { text: "需要恢复查询权限", tone: "error" }, { label: "已回传主对话" }, { label: "创建任务" }
  ])
  const review: BotWorkItem = { ...work, boardStatus: "in_review", resultNeedsUser: "请确认范围",
    lastCheck: { checkedAt: 36, status: "ready_for_review", summary: "请确认范围" } }
  expect(recentWorkEvents(review, [], "").map(event => event.label)).toEqual(["需要确认", "创建任务"])
})

it("places actionable waits before newer items and keeps the activity list bounded", () => {
  const wait = { ...work, resultConclusion: undefined, resultPublicationId: undefined, executionState: "waiting_user",
    execution: { phase: "waiting_user_input", label: "等待用户回答", waitingFor: [{ kind: "user_input", questions: ["选哪个环境？"] }] }
  } as BotWorkItem
  const others = Array.from({ length: 200 }, (_, i) => ({ ...work, id: "w" + i, activity: { ...work.activity!, updatedAt: 60 + i } }))
  const list = recent([question], [...others, wait])
  expect(list).toHaveLength(ACTIVITY_VISIBLE + 1)
  const expanded = botRecentActivity([], [...others, wait], "bot", "main", "desktop", ACTIVITY_VISIBLE + 2 * ACTIVITY_STEP)
  expect(expanded).toHaveLength(12)
  expect(expanded.slice(0, list.length)).toEqual(list)
  expect(expanded.at(-1)?.id).toBe("w189")
  expect(list[0]).toMatchObject({ id: "w", detail: "选哪个环境？", tone: "attention" })
  expect(list[1].id).toBe("w199")
})

it("retains distinct older discussions when more than six tasks have updates", () => {
  const works = Array.from({ length: 14 }, (_, i) => ({ ...work, id: "work" + i, threadId: "child" + i }))
  const messages = works.map((item, i): BotTask => ({
    ...question, id: "message" + i, createdAt: 40 + i, message: "追问" + i,
    origin: { kind: "user", workReference: { botId: "bot", workId: item.id, threadId: item.threadId,
      parentThreadId: "main", title: item.title } }
  }))
  const turns = recentConversationTurns([...messages, ...messages], "bot", "main", "desktop")
  const rows = botRecentActivity(turns, works, "bot", "main", "desktop", 20)
  expect(rows).toHaveLength(14)
  expect(rows.every(row => row.time === 16 && !row.detail.includes("追问"))).toBe(true)
  expect(recentWorkEvents(works[0], messages, "")[0]).toMatchObject({ label: "主对话讨论", text: "追问0" })
})

it("chooses the next enabled check in scope without treating a recurring execution as an observation", () => {
  const schedule = { botId: work.botId, workId: work.id, enabled: true, nextRunAt: new Date(200).toISOString(),
    taskWakeup: { mode: "check_in", kind: "bot_followup", createdBy: "bot" } } as BotSchedule
  const earlier = { ...schedule, nextRunAt: new Date(100).toISOString() }
  const ignored = [{ ...earlier, enabled: false }, { ...earlier, audienceKey: "im:pay" },
    { ...earlier, taskWakeup: undefined }, { ...earlier, workId: "other" }]
  expect(nextWorkFollowup(work, [schedule, ...ignored])).toEqual({ time: 200, mode: "check_in" })
  expect(nextWorkFollowup({ ...work, state: "completed" }, [schedule])).toBeUndefined()
})
