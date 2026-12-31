import { BOARD_LABELS, boardProgress, boardRuntimeLabel, isBoardWorkRunning } from "@/lib/bot/work-status"
import {
  BOT_WORK_BOARD_STATUSES,
  type BotBoardWorkSummary,
  type BotWorkBoardStatus,
  type BotWorkOriginKind,
  type BotWorkSummary
} from "../../../../shared/bots/work"
import { formatGmt8Timestamp } from "../../../../shared/gmt8-time"

export const BOARD_COLUMNS = BOT_WORK_BOARD_STATUSES
export const ACTIVE_BOARD_COLUMNS = ["todo", "in_progress", "in_review", "blocked"] as const
export { BOARD_LABELS, isBoardWorkRunning }
export const ORIGIN_LABELS: Record<BotWorkOriginKind, string> = {
  chat: "Bot 创建",
  manual: "手动创建",
  feature: "特性卡"
}

const minute = 60_000
const day = 24 * 60 * minute
const gmt8Offset = 8 * 60 * minute

export function formatBoardTime(timestamp: number): string {
  return formatGmt8Timestamp(new Date(timestamp))
}

export function formatBoardRelativeTime(timestamp: number, now = Date.now()): string {
  const elapsed = Math.max(0, now - timestamp)
  if (elapsed < minute) return "刚刚"
  const calendarDays = Math.floor((now + gmt8Offset) / day) - Math.floor((timestamp + gmt8Offset) / day)
  if (calendarDays === 1) return "昨天"
  if (calendarDays > 1) return `${calendarDays} 天前`
  return elapsed < 60 * minute
    ? `${Math.floor(elapsed / minute)} 分钟前`
    : `${Math.floor(elapsed / (60 * minute))} 小时前`
}

export function isAgedChatWork(work: Pick<BotBoardWorkSummary, "taskOriginKind" | "updatedAt">, now = Date.now()): boolean {
  return work.taskOriginKind === "chat" && now - work.updatedAt > 7 * day
}

export function hasUnfinishedBoardExecution(work: BotWorkSummary): boolean {
  return Boolean(work.execution?.runActive || isBoardWorkRunning(work) || work.backgroundBusy ||
    work.pendingPeers > 0 || work.resultReviewState === "checking" || work.resultReviewState === "executing" ||
    work.resultReviewState === "waiting" || work.userControl?.heldInputs ||
    ["queued", "waiting_user"].includes(work.executionState ?? ""))
}

export function projectBoardCard(work: BotBoardWorkSummary) {
  const approval = work.pendingApprovalRequestId != null ? "待你批准操作" : null
  const running = isBoardWorkRunning(work)
  const runtime = boardRuntimeLabel(work)
  const progress = !work.featureSlug && (work.boardStatus === "done" || work.boardStatus === "cancelled")
    ? BOARD_LABELS[work.boardStatus] : boardProgress(work)
  const stageInSubtitle = !progress && Boolean(work.featureSnapshot?.stageName)
  const subtitle = progress || (work.featureSnapshot?.stageName ?? (work.boardStatus === "todo" && !running ? "尚未开始" : "暂无进展"))
  const nextWakeup = work.boardStatus === "in_progress" && !work.dispatchStopped &&
    work.nextWakeupAt != null && work.nextWakeupMode
    ? `${work.nextWakeupMode === "remind_only" ? "下次提醒" : "下次执行"} ${formatBoardTime(work.nextWakeupAt).slice(5, 16)}`
    : null
  return { origin: ORIGIN_LABELS[work.taskOriginKind], approval, running, runtime, nextWakeup, subtitle, stageInSubtitle }
}

export function boardStatusTargets(work: BotBoardWorkSummary): BotWorkBoardStatus[] {
  if (work.featureSlug || work.deletionPending || work.deletionCommitted ||
      work.pendingApprovalRequestId || hasUnfinishedBoardExecution(work)) return []
  switch (work.boardStatus) {
    case "todo": return ["in_progress", "cancelled"]
    case "in_progress": return ["in_review", "blocked", "done", "cancelled"]
    case "in_review": return ["in_progress", "done", "cancelled"]
    case "blocked": return ["user_input", "browser"].includes(work.blockedInfo?.kind ?? "")
      ? ["cancelled"] : ["in_progress", "cancelled"]
    case "done": return ["in_progress"]
    case "cancelled": return []
  }
}
