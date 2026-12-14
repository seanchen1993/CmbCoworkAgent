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
  return task.botId === botId && task.threadId === threadId && !task.spaceId && botTaskAudience(task) === audience
}

// A question happened when it was sent. Its completion time belongs to the parent
// turn and must not become a new execution or publication timestamp.
function turnTime(task: BotTask) {
  return task.origin.kind === "user" && !task.error ? task.createdAt ?? task.updatedAt : task.updatedAt
}

export function recentConversationTurns(tasks: readonly BotTask[], botId: string, threadId: string, audience: string) {
  const latest = new Map<string, ActivityTurn>()
  for (const task of tasks) {
    if (task.botId !== botId || task.spaceId || task.injectedInto || botTaskAudience(task) !== audience) continue
    // Direct task turns keep the recent selection stable while the directory is filtered.
    // Their messages are never projected into the parent as discussions.
    const workId = task.threadId === threadId ? topic(task)?.workId :
      (task.origin.kind === "work" || task.origin.kind === "user" || task.origin.kind === "schedule") ? task.workId : undefined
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
  discussion: boolean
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

function workTime(work: BotWorkSummary) {
  return work.closedAt ?? Math.max(work.activity?.updatedAt ?? work.lastExecution?.updatedAt ?? work.updatedAt,
    work.lastCheck?.checkedAt ?? 0)
}

function activityFor(work: BotWorkSummary, turn?: BotTask): BotActivityEntry {
  const status = resolveBotWorkStatus(work)
  const base = { id: work.id, title: work.title, work }
  const time = workTime(work)
  const attention = status.tone === "attention" || status.tone === "error"
  if (turn?.origin.kind === "user" && turnTime(turn) > time && !attention) {
    return {
      ...base, time: turnTime(turn), discussion: true, tone: turn.error ? "error" : "idle",
      detail: turn.error ? visible(turn.error) : "你说 · " + (botTaskPreview(turn).trim() || "补充了附件")
    }
  }
  const activity = work.activity?.preview
  let description: string | undefined
  if (status.tone === "attention") description = waitingDetail(work) || status.summary
  else if (status.tone === "error") description = work.lastExecution?.error || status.summary
  else if (!work.closedAt && status.tone !== "active" && status.icon !== "queued" && status.icon !== "stopped") {
    if (work.lastCheck?.checkedAt === time) description = work.lastCheck.summary
    else description = status.summary ?? (work.state === "completed" ? work.resultConclusion?.summary : undefined) ??
      (activity === "工作正在等待你处理" ? undefined : activity)
  }
  const detail = description && visible(description)
  return {
    ...base, time, discussion: false, tone: status.tone,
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
    const owner = scope ? "im:" + scope : work.source?.audienceKey ?? "desktop"
    if (work.botId !== botId || work.parentThreadId !== threadId || owner !== audience ||
        ("audienceKey" in work && work.audienceKey !== audience) || work.spaceId ||
        seen.has(work.id) || work.deletionCommitted || work.conversation?.state === "detached") continue
    seen.add(work.id)
    const candidate = latest.get(work.id)
    const turn = candidate?.threadId === threadId && topic(candidate)?.threadId === work.threadId ? candidate : undefined
    const priority = work.state !== "completed" && work.boardStatus !== "cancelled" &&
      Boolean(work.execution?.waitingFor.length || work.resultNeedsUser || work.executionState === "waiting_user")
    if (!priority && !turn && !work.activity && !work.resultConclusion && !work.execution?.runActive) continue
    const time = Math.max(turn?.origin.kind === "user" && !priority ? turnTime(turn) : 0, workTime(work))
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
  tone?: Tone
}

/** Use only host-linked turns in this audience. Never show workers' hidden instructions or review prompts. */
export function recentWorkEvents(work: BotWorkItem, tasks: readonly BotTask[], goal: string): WorkEvent[] {
  if (work.deletionCommitted || work.deletionPending || work.spaceId ||
      (work.conversation && work.conversation.state !== "bound")) return []
  const events: WorkEvent[] = []
  const parent = new Map<string, BotTask>()
  for (const task of tasks) {
    if (belongs(task, work.botId, work.parentThreadId, work.audienceKey) && task.origin.kind === "user" && !task.injectedInto)
      parent.set(task.id, task)
  }
  const dispatched = new Set<string>()
  let initial: BotTask | undefined
  for (const task of tasks) {
    if (task.workId !== work.id || !belongs(task, work.botId, work.threadId, work.audienceKey)) continue
    const origin = task.origin
    if (origin.kind === "work" && origin.dispatch !== "repair") {
      const source = parent.get(origin.sourceTaskId)
      if (source) dispatched.add(source.id)
      if (origin.dispatch === "create") { initial = source; continue }
      events.push({ id: task.id, time: task.createdAt, label: "继续处理", text: source && botTaskPreview(source),
        messageId: source?.requestId })
    } else if (origin.kind === "user" && task.requestId !== "work-start-" + work.id && task.createdAt > work.createdAt) {
      events.push({ id: task.id, time: task.createdAt, label: "补充要求", text: botTaskPreview(task) })
    } else if (origin.kind === "schedule") {
      events.push({ id: task.id, time: task.createdAt, label: origin.taskWakeup ? "跟进检查" : "例行任务触发" })
    }
  }
  for (const task of parent.values()) {
    const ref = topic(task)
    if (ref?.workId !== work.id || ref.threadId !== work.threadId || dispatched.has(task.id)) continue
    events.push({ id: task.id, time: turnTime(task), label: task.error ? "讨论出错" : "主对话讨论",
      text: task.error ? visible(task.error) : botTaskPreview(task), messageId: task.requestId })
  }
  events.push({ id: "start", time: work.createdAt, label: work.conversation?.origin === "existing" ? "关联会话" : "创建任务",
    text: goal && visible(goal.slice(0, 600)), messageId: initial?.requestId })
  const status = resolveBotWorkStatus(work)
  const latest = activityFor(work)
  const publishedText = work.resultNeedsUser || work.resultConclusion?.summary
  if (work.resultPublicationId && publishedText) {
    events.push({ id: "result", time: work.activity?.updatedAt ?? work.lastExecution?.updatedAt ?? work.updatedAt,
      label: work.resultNeedsUser ? "需要确认" : work.resultConclusion?.kind === "blocked" ? "成果待核对" : "已回传主对话",
      text: visible(publishedText), messageId: work.resultPublicationId })
  }
  if (work.lastCheck && work.lastCheck.summary !== publishedText) {
    events.push({ id: "check", time: work.lastCheck.checkedAt,
      label: work.lastCheck.status === "waiting_external" ? "等待外部处理" : "跟进核查",
      text: visible(work.lastCheck.summary), tone: work.lastCheck.status === "failed" ? "error" : "idle" })
  }
  if ((!work.resultPublicationId && work.lastCheck?.checkedAt !== latest.time) ||
      work.state === "completed" || status.tone === "error" ||
      status.icon === "waiting" || status.tone === "active") {
    events.push({ id: "state", time: latest.time, label: status.label, tone: status.tone,
      text: latest.detail !== status.label && (!work.resultPublicationId || status.icon === "waiting") ? latest.detail : undefined })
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
