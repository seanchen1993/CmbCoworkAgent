import { botTaskAudience, type BotSchedule, type BotTask } from "../../../../shared/bots/contracts"
import type { BotWorkItem, BotWorkSummary } from "../../../../shared/bots/work"
import { splitBotInlineReasoning } from "../../../../shared/bots/inline-reasoning"
import { projectMarkdownVisibleText } from "../../../../shared/markdown-visible-text"
import { botTaskPreview } from "../bot-task-view"
import { resolveBotWorkStatus } from "./work-status"

export const ACTIVITY_VISIBLE = 2
export const ACTIVITY_STEP = 5
type ActivityTurn = { task: BotTask; workId: string }
type Tone = ReturnType<typeof resolveBotWorkStatus>["tone"]

function topic(task: BotTask) {
  const origin = task.origin
  if (origin.kind === "user") {
    const ref = origin.workReference
    if (ref?.parentThreadId === task.threadId && ref.botId === task.botId) return ref
  }
  if (origin.kind === "work_result" && (!origin.review || origin.review.phase === "publish"))
    return { workId: origin.workId, threadId: origin.workThreadId }
  return undefined
}

function belongs(task: BotTask, botId: string, threadId: string, audience: string) {
  return task.botId === botId && task.threadId === threadId && botTaskAudience(task) === audience
}

// A question happened when it was sent. Its completion time belongs to the parent
// turn and must not become a new execution or publication timestamp.
function turnTime(task: BotTask) {
  return task.origin.kind === "user" && !task.error ? task.createdAt ?? task.updatedAt : task.updatedAt
}

export function recentConversationTurns(tasks: readonly BotTask[], botId: string, threadId: string, audience: string) {
  const latest = new Map<string, ActivityTurn>()
  for (const task of tasks) {
    if (task.botId !== botId || task.injectedInto || botTaskAudience(task) !== audience) continue
    // Resolve the referenced work even off-page. Only actual dispatches, results
    // and errors may promote it, not questions, timers or internal repairs.
    const workId = task.threadId === threadId ? topic(task)?.workId :
      ((task.origin.kind === "work" && task.origin.dispatch !== "repair") || task.origin.kind === "user") ? task.workId : undefined
    if (!workId) continue
    const prior = latest.get(workId)
    if (!prior || turnTime(task) > turnTime(prior.task)) latest.set(workId, { task, workId })
  }
  return [...latest.values()].sort((a, b) => turnTime(b.task) - turnTime(a.task))
}

export type BotActivityEntry = {
  id: string
  time: number
  title: string
  detail: string
  tone: Tone
  status: ReturnType<typeof resolveBotWorkStatus>
  work: BotWorkSummary
}

const visible = (text: string) => projectMarkdownVisibleText(splitBotInlineReasoning(text).body).text.trim()

function waitingDetail(work: BotWorkSummary) {
  const wait = work.execution?.waitingFor[0]
  if (wait?.kind === "user_input") return wait.questions[0] || "有问题等你回答"
  if (wait?.kind === "browser") return wait.instruction || "请接管浏览器"
  if (wait?.kind === "approval") return "有操作等你审批"
  return work.resultNeedsUser || work.blockedInfo?.reason
}

function progressFor(work: BotWorkSummary) {
  // Older work has only a board check. Keep the same fallback as workActivityPage.
  const progress = work.recentProgress ?? work.lastCheck
  return progress?.status === "unchanged" ? undefined : progress
}

function workTime(work: BotWorkSummary) {
  const activity = work.activity?.updatedAt ?? (work.lastCheck ? work.createdAt : work.lastExecution?.updatedAt ?? work.updatedAt)
  return work.closedAt ?? Math.max(activity, progressFor(work)?.checkedAt ?? 0)
}

function recentStatus(work: BotWorkSummary) {
  const progress = progressFor(work)
  const current = progress && progress.checkedAt >= (work.activity?.updatedAt ?? 0)
  return resolveBotWorkStatus({ ...work, lastCheck: current ? progress : null })
}

function activityFor(work: BotWorkSummary, turn?: BotTask): BotActivityEntry {
  const progress = progressFor(work)
  const status = recentStatus(work)
  const base = { id: work.id, title: work.title, work }
  const time = workTime(work)
  const attention = status.tone === "attention" || status.tone === "error"
  if (turn?.origin.kind === "user" && turn.error && turnTime(turn) > time && !attention) {
    return {
      ...base, time: turnTime(turn), tone: "error", detail: visible(turn.error) || "讨论出错",
      status: { label: "讨论出错", tone: "error", icon: "alert" }
    }
  }
  const activity = work.activity?.preview
  let description: string | undefined
  if (status.tone === "attention") description = waitingDetail(work) || status.summary
  else if (status.tone === "error") description = work.lastExecution?.error || status.summary
  else if (!work.closedAt && status.tone !== "active" && status.icon !== "queued" && status.icon !== "stopped") {
    if (progress?.checkedAt === time) description = progress.summary
    else description = status.summary ?? (work.state === "completed" ? work.resultConclusion?.summary : undefined) ??
      (activity === "工作正在等待你处理" ? undefined : activity)
  }
  const detail = description && visible(description)
  return {
    ...base, time, status, tone: status.tone,
    detail: detail && detail !== work.title ? detail : status.label
  }
}

export function botRecentActivity(
  turns: ActivityTurn[], works: readonly BotWorkSummary[], botId: string, threadId: string, audience: string,
  limit = ACTIVITY_VISIBLE + 1
) {
  const latest = new Map(turns.map(turn => [turn.workId, turn.task]))
  const seen = new Set<string>()
  const candidates: { work: BotWorkSummary; time: number; priority: boolean; turn?: BotTask }[] = []
  for (const work of works) {
    const scope = work.threadContext?.groupScopeId
    const owner = work.spaceId ? `space:${work.spaceId}` : scope ? "im:" + scope : work.source?.audienceKey ?? "desktop"
    if (work.botId !== botId || work.parentThreadId !== threadId || owner !== audience ||
        ("audienceKey" in work && work.audienceKey !== audience) ||
        seen.has(work.id) || work.deletionCommitted || work.conversation?.state === "detached") continue
    seen.add(work.id)
    const candidate = latest.get(work.id)
    const turn = candidate?.threadId === threadId && topic(candidate)?.threadId === work.threadId ? candidate : undefined
    const priority = work.state !== "completed" && work.boardStatus !== "cancelled" &&
      Boolean(work.execution?.waitingFor.length || work.pendingApprovalRequestId || work.resultNeedsUser ||
        work.executionState === "waiting_user")
    if (!priority && !turn && !work.activity && !work.resultConclusion && !work.execution?.runActive) continue
    const time = Math.max(turn?.origin.kind === "user" && turn.error && !priority ? turnTime(turn) : 0, workTime(work))
    candidates.push({ work, time, priority, turn })
  }
  // Limit Markdown projection to visible candidates, independent of directory size.
  return candidates.sort((a, b) => Number(b.priority) - Number(a.priority) || b.time - a.time)
    .slice(0, limit).map(({ work, turn }) => activityFor(work, turn))
}

export type WorkEvent = {
  id: string
  time: number
  label: string
  text?: string
  messageId?: string
  tone?: Tone | "review"
}

/** Use only host-linked turns in this audience. Never show workers' hidden instructions or review prompts. */
export function recentWorkEvents(work: BotWorkItem, tasks: readonly BotTask[], goal: string): WorkEvent[] {
  if (work.deletionCommitted || work.deletionPending || (work.spaceId && work.audienceKey !== `space:${work.spaceId}`) ||
      (work.conversation && work.conversation.state !== "bound")) return []
  const events: WorkEvent[] = []
  const parent = new Map<string, BotTask>()
  const failures = new Map<string, number>()
  const failedReviews = new Map<string, string>()
  for (const task of tasks) {
    if (task.workId === work.id && task.state === "failed" && belongs(task, work.botId, work.threadId, work.audienceKey))
      failures.set(task.id, task.updatedAt)
    if (!belongs(task, work.botId, work.parentThreadId, work.audienceKey)) continue
    const origin = task.origin
    if (origin.kind === "user" && !task.injectedInto) parent.set(task.id, task)
    if (origin.kind === "work_result" && origin.review?.phase === "review" && origin.workId === work.id &&
        origin.workThreadId === work.threadId && origin.executionState === "failed")
      failedReviews.set(task.id, origin.executionTaskId)
  }
  const progress = progressFor(work)
  const dispatched = new Set<string>()
  let initial: BotTask | undefined
  for (const task of tasks) {
    if (task.workId !== work.id || !belongs(task, work.botId, work.threadId, work.audienceKey)) continue
    const origin = task.origin
    if (origin.kind === "work" && origin.dispatch === "repair") {
      // Link the three turns by ID. Never render private review or repair instructions.
      const source = failedReviews.get(origin.sourceTaskId)
      const time = source ? failures.get(source) : undefined
      if (time != null && !["queued", "cancelled", "superseded"].includes(task.state) &&
          !(progress?.status === "failed" && progress.checkedAt >= time && progress.checkedAt <= task.createdAt))
        events.push({ id: task.id, time, label: "执行失败，已重试" })
    } else if (origin.kind === "work") {
      const source = parent.get(origin.sourceTaskId)
      if (source) dispatched.add(source.id)
      if (origin.dispatch === "create") { initial = source; continue }
      events.push({ id: task.id, time: task.createdAt, label: "继续处理", text: source && botTaskPreview(source),
        messageId: source?.requestId })
    } else if (origin.kind === "user" && task.requestId !== "work-start-" + work.id && task.createdAt > work.createdAt) {
      // The host also used board-reject-* before the boardComment flag existed.
      // Ordinary questions and comments don't establish a request for rework.
      const label = task.requestId.startsWith("board-reject-") ? "修改要求" : "任务讨论"
      events.push({ id: task.id, time: task.createdAt, label, text: botTaskPreview(task) })
    }
  }
  for (const task of parent.values()) {
    const ref = topic(task)
    if (ref?.workId !== work.id || ref.threadId !== work.threadId || dispatched.has(task.id)) continue
    events.push({ id: task.id, time: turnTime(task), label: task.error ? "讨论出错" : "主对话讨论",
      text: task.error ? visible(task.error) : botTaskPreview(task), messageId: task.requestId })
  }
  const startText = goal && visible(goal.slice(0, 600))
  events.push({ id: "start", time: work.createdAt, label: work.conversation?.origin === "existing" ? "关联会话" : "创建任务",
    text: startText, messageId: initial?.requestId })
  const latest = activityFor(work)
  const status = latest.status
  const receipt = work.timelinePublication
  const messageId = work.resultPublicationId ?? receipt?.messageId
  const combined = (receipt?.combinedCount ?? 0) > 1
  const publishedText = messageId && visible(work.resultNeedsUser || work.resultConclusion?.summary || receipt?.summary || "")
  if (publishedText || combined) {
    // Older hosts may only have a matching parent turn. A new discussion must
    // not change the timestamp on an existing receipt.
    const delivery = receipt ? undefined : tasks.find(task => task.requestId === messageId &&
      task.state === "completed" && belongs(task, work.botId, work.parentThreadId, work.audienceKey) &&
      task.origin.kind === "work_result" && task.origin.workId === work.id && task.origin.workThreadId === work.threadId)
    const time = receipt?.publishedAt ?? delivery?.updatedAt ?? work.activity?.updatedAt ?? work.lastExecution?.updatedAt ?? work.updatedAt
    events.push({ id: "result", time,
      label: work.resultNeedsUser ? "需要确认" : work.resultConclusion?.kind === "blocked" ? "成果待核对" : "已回传主对话",
      // A combined reply has one anchor. Keep each task's own summary in its progress event.
      text: combined ? undefined : publishedText, messageId })
  }
  const reviewing = work.boardStatus === "in_review" && progress?.status === "ready_for_review"
  // The activity preview can be clipped while the review keeps the complete text of the same submission.
  const update = progress && visible((reviewing && work.reviewInfo?.summary) || progress.summary)
  const autoClosed = work.state === "completed" && work.completionPolicy === "bot_review" && progress?.status === "progressed"
  if (!autoClosed && progress && update && (combined || update !== publishedText)) {
    const label = progress.status === "waiting_external" ? "等待外部处理"
      : progress.status === "ready_for_review" ? "待验收"
      : progress.status === "failed" ? "遇到问题" : "最新进展"
    events.push({ id: "progress", time: progress.checkedAt, label, text: update,
      tone: progress.status === "failed" ? "error" : progress.status === "ready_for_review" ? "review" : "idle" })
  }
  // Keep the linked result when it already conveys the same update or question.
  const distinctDetail = !reviewing && latest.detail !== status.label && latest.detail !== publishedText && latest.detail !== update
  const needsAction = status.tone === "error" || status.tone === "attention"
  const showStatus = work.state === "completed" || status.tone === "active" ||
    status.icon === "queued" || status.icon === "stopped"
  const showDetail = needsAction
    ? distinctDetail || (!update && !publishedText)
    : !publishedText && distinctDetail && latest.detail !== startText
  if (showStatus || showDetail) {
    // A later parent reply updates work activity, not the time the execution failed.
    const time = work.boardStatus === "blocked" && work.blockedInfo?.kind === "execution_failed"
      ? work.blockedInfo.sinceAt : latest.time
    events.push({ id: "state", time, label: status.label, tone: status.icon === "review" ? "review" : status.tone,
      text: autoClosed ? update ?? undefined : distinctDetail ? latest.detail : undefined })
  }
  return events.sort((a, b) => b.time - a.time || Number(a.id === "start") - Number(b.id === "start"))
}

export function nextWorkFollowup(work: BotWorkItem, schedules: readonly BotSchedule[]) {
  if (work.state === "completed" || work.boardStatus === "cancelled") return
  let next = work.nextWakeupAt && work.nextWakeupMode ? { time: work.nextWakeupAt, mode: work.nextWakeupMode } : undefined
  for (const item of schedules) {
    if (item.botId !== work.botId || (item.audienceKey ?? "desktop") !== work.audienceKey ||
        !item.enabled || !item.nextRunAt || item.workUnavailable) continue
    const mode = item.workMonitor?.workId === work.id && !item.workMonitor.ended ? "check_in" :
      item.workId === work.id ? item.taskWakeup?.mode : undefined
    const time = Date.parse(item.nextRunAt)
    if (!mode || !Number.isFinite(time) || (next && time >= next.time) ||
        (item.workMonitor?.expiresAt && time >= Date.parse(item.workMonitor.expiresAt))) continue
    next = { time, mode }
  }
  return next
}
