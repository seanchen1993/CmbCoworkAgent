import type { BotWorkBoardStatus, BotWorkSummary } from "../../../../shared/bots/work"
import { splitBotInlineReasoning } from "../bot-inline-reasoning"

interface BotWorkStatusPresentation {
  label: string
  tone: "active" | "attention" | "complete" | "error" | "idle"
  icon: "running" | "queued" | "waiting" | "review" | "blocked" | "complete" | "alert" | "stopped" | "ready" | "idle"
  summary?: string
}

export function getConversationTaskLifecycleAction(
  work: Pick<BotWorkSummary, "boardStatus" | "state" | "dispatchStopped"> | undefined
): "continue" | "complete" | null {
  if (!work || work.boardStatus === "cancelled") return null
  return work.state === "completed" || work.dispatchStopped ? "continue" : "complete"
}

export function isWorkLifecycleBusy(work: BotWorkSummary): boolean {
  return ["running", "queued", "waiting_user"].includes(work.executionState ?? "") ||
    ["checking", "executing", "waiting"].includes(work.resultReviewState ?? "") ||
    Boolean(work.pendingApprovalRequestId || work.backgroundBusy || work.execution?.runActive) ||
    work.pendingPeers > 0 || Boolean(work.execution && Object.values(work.execution.background).some(Boolean))
}

export function canCompleteFromPreview(work: BotWorkSummary): boolean {
  return work.taskOriginKind === "chat" && !work.featureSlug && !work.dispatchStopped &&
    work.state === "active" && (work.boardStatus === "in_review" || work.boardStatus === "in_progress") &&
    !work.deletionPending && !work.deletionCommitted && !work.resultNeedsUser && !work.userControl &&
    (!work.conversation || work.conversation.state === "bound") &&
    !work.execution?.waitingFor.length && !isWorkLifecycleBusy(work)
}

export const BOARD_LABELS: Record<BotWorkBoardStatus, string> = {
  todo: "待办",
  in_progress: "进行中",
  in_review: "审核中",
  blocked: "已阻塞",
  done: "已完成",
  cancelled: "已取消"
}

export function isBoardWorkRunning(work: BotWorkSummary): boolean {
  if (work.pendingApprovalRequestId != null || work.boardStatus === "blocked") return false
  if (work.projectId && work.featureSlug && work.featureSnapshot) {
    const hasBlockingAttention = work.featureSnapshot.attentions.some(
      attention =>
        attention.kind === "approval" ||
        attention.kind === "question" ||
        attention.kind === "human_gate" ||
        attention.kind === "biz_retry"
    )
    if (hasBlockingAttention) return false
    if (work.featureSnapshot.sessionRunning || work.featureSnapshot.managedRun?.status === "running") return true
    if (work.featureSnapshot.sessions?.some(session => session.phase === "running")) return true
  }
  return work.execution ? work.execution.phase === "running" : work.executionState === "running"
}

export function boardRuntimeLabel(work: BotWorkSummary) {
  const running = isBoardWorkRunning(work)
  if (work.featureSlug && running) return "正在执行"
  if (work.boardStatus === "cancelled" || work.boardStatus === "done" || work.state === "completed") return
  if (work.pendingApprovalRequestId || work.execution?.waitingFor?.length || work.executionState === "waiting_user" ||
      work.resultNeedsUser || work.featureSnapshot?.attentions.length) return "待你处理"
  const serviceOnly = work.readyServiceState === "result_ready" ||
    (work.resultConclusion?.kind === "ready" && work.resultConclusion.backgroundServicesOnly)
  if (work.resultReviewState === "checking") return work.combiningResults ? "正在汇总" : "核查中"
  if (running) return "正在执行"
  if (work.resultReviewState === "waiting") return work.combiningResults ? "等待汇总" : "等待核查"
  if (work.executionState === "queued" || work.execution?.phase === "queued" ||
      work.userControl?.heldInputs) return "排队中"
  if (work.pendingPeers > 0 || (!serviceOnly && (work.backgroundBusy || work.execution?.phase === "background")))
    return "正在执行"
  return undefined
}

export function boardProgress(work: BotWorkSummary): string | undefined {
  if (work.pendingApprovalRequestId) return "待你批准本机操作"
  if (work.blockedInfo?.kind === "user_input") return "需要你回答问题"
  if (work.blockedInfo?.kind === "browser") return "浏览器等待接管"
  if (work.boardStatus === "blocked") return work.blockedInfo?.reason ?? "需要你处理"
  if (work.boardStatus === "in_review") return work.reviewInfo?.summary || work.lastCheck?.summary || "待你验收"
  if (work.resultNeedsUser) return work.resultNeedsUser
  if (work.resultConclusion?.unavailableDependency) return splitBotInlineReasoning(work.resultConclusion.summary).body
  if (work.state !== "completed" && work.dispatchStopped) return "已暂停"
  if (work.userControl) return "人工接管中"
  const previous = isBoardWorkRunning(work) ? undefined : work.resultConclusion?.summary
  const raw = work.lastCheck?.summary || work.latestComment?.summary || previous
  return raw ? splitBotInlineReasoning(raw).body.trim().split("\n")[0] : undefined
}

export function resolveBotWorkStatus(work: BotWorkSummary): BotWorkStatusPresentation {
  const status = work.boardStatus ?? (work.state === "completed" ? "done" : "in_progress")
  const runtime = boardRuntimeLabel(work)
  const summary = boardProgress(work)
  const label = runtime ? BOARD_LABELS[status] + " · " + runtime : BOARD_LABELS[status]
  const base = { label, ...(summary !== undefined ? { summary } : {}) }
  if (status === "cancelled") return { ...base, tone: "idle", icon: "stopped" }
  if (status === "done") return { ...base, tone: "complete", icon: "complete" }
  if (runtime === "正在执行" || runtime === "正在汇总" || runtime === "核查中") return { ...base, tone: "active", icon: "running" }
  if (runtime === "排队中" || runtime === "等待汇总" || runtime === "等待核查") return { ...base, tone: "idle", icon: "queued" }
  if (runtime === "待你处理") return { ...base, tone: "attention", icon: "waiting" }
  if (work.deletionPending || work.resultReviewState === "interrupted" ||
      work.resultConclusion?.unavailableDependency || work.executionState === "failed" ||
      work.executionState === "interrupted" || work.executionState === "outcome_unknown")
    return { ...base, tone: "error", icon: "alert" }
  if (status === "in_review") return { ...base, tone: "attention", icon: "review" }
  if (status === "blocked") return { ...base, tone: "attention", icon: "blocked" }
  return { ...base, tone: "idle", icon: work.dispatchStopped ? "stopped" : "idle" }
}
