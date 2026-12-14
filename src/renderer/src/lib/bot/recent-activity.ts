import { botTaskAudience, type BotTask } from "../../../../shared/bots/contracts"
import type { BotWorkSummary } from "../../../../shared/bots/work"
import { splitBotInlineReasoning } from "../../../../shared/bots/inline-reasoning"
import { projectMarkdownVisibleText } from "../../../../shared/markdown-visible-text"
import { botTaskPreview } from "../bot-task-view"
import { resolveBotWorkStatus } from "./work-status"

export const ACTIVITY_LIMIT = 6

export function recentConversationTurns(tasks: readonly BotTask[], botId: string, threadId: string, audience: string) {
  const seen = new Set<string>()
  const recent: { task: BotTask; workId?: string }[] = []
  const turns = tasks.filter(task => task.botId === botId && task.threadId === threadId &&
    !task.injectedInto && !task.spaceId && botTaskAudience(task) === audience)
    .sort((a, b) => b.updatedAt - a.updatedAt)
  for (const task of turns) {
    const origin = task.origin
    const workId = origin.kind === "work_result" ? origin.workId
      : origin.kind === "user" ? origin.workReference?.workId : undefined
    if (workId) {
      if (seen.has(workId)) continue
      seen.add(workId)
      recent.push({ task, workId })
    } else if (origin.kind === "user" || origin.kind === "mock" || origin.kind === "schedule" || task.error) {
      recent.push({ task })
    }
    if (recent.length === ACTIVITY_LIMIT) break
  }
  return recent
}

export type BotActivityEntry = {
  id: string
  time: number
  title: string
  detail: string
  tone: string
  work?: BotWorkSummary
}

export function botRecentActivity(
  turns: ReturnType<typeof recentConversationTurns>, works: readonly BotWorkSummary[],
  botId: string, threadId: string, audience: string, states: Record<BotTask["state"], string>
) {
  const entries: BotActivityEntry[] = []
  const latest = new Map(turns.map(turn => [turn.workId, turn.task]))
  const seen = new Set<string>()
  const candidates: { work: BotWorkSummary; time: number; error?: string | null }[] = []
  for (const work of works) {
    const scope = work.threadContext?.groupScopeId
    const owner = scope ? "im:" + scope : work.source?.audienceKey ?? "desktop"
    if (work.botId !== botId || work.parentThreadId !== threadId || owner !== audience || work.spaceId ||
        seen.has(work.id) || work.deletionCommitted || work.conversation?.state === "detached") continue
    seen.add(work.id)
    const turn = latest.get(work.id)
    if (!turn && !work.activity && !work.resultConclusion && !work.resultNeedsUser) continue
    const updated = work.activity?.updatedAt ?? work.updatedAt
    candidates.push({ work, time: Math.max(turn?.updatedAt ?? 0, updated),
      error: turn && turn.updatedAt >= updated ? turn.error : null })
  }
  // Only project markdown for rows that could be visible, even after paging through many tasks.
  for (const { work, time, error } of candidates.sort((a, b) => b.time - a.time).slice(0, ACTIVITY_LIMIT)) {
    const status = resolveBotWorkStatus(work)
    const activity = work.activity?.preview
    const staleWait = activity === "工作正在等待你处理" && status.icon !== "waiting"
    const preview = error || work.resultNeedsUser || status.summary ||
      (work.state === "completed" && work.resultConclusion?.summary) || (!staleWait && activity)
    const body = preview && projectMarkdownVisibleText(splitBotInlineReasoning(preview).body).text.trim()
    entries.push({
      id: work.id, time,
      title: work.title, detail: body && body !== work.title ? body : status.label,
      tone: error ? "error" : status.tone, work
    })
  }
  for (const { task, workId } of turns) {
    if (workId) continue
    const title = task.origin.kind === "user" || task.origin.kind === "mock" || task.origin.kind === "schedule"
      ? botTaskPreview(task).trim() : "后台运行异常"
    if (!title && !task.error) continue
    entries.push({
      id: task.id, time: task.updatedAt, title: title || states[task.state],
      detail: task.error || states[task.state], tone: task.error ? "error" : "idle"
    })
  }
  return entries.sort((a, b) => b.time - a.time).slice(0, ACTIVITY_LIMIT)
}
