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
export const BOARD_LABELS: Record<BotWorkBoardStatus, string> = {
  todo: "待办",
  in_progress: "进行中",
  in_review: "审核中",
  blocked: "已阻塞",
  done: "已完成",
  cancelled: "已取消"
}
export const ORIGIN_LABELS: Record<BotWorkOriginKind, string> = {
  chat: "聊天交办",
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

export function hasUnfinishedBoardExecution(work: BotWorkSummary): boolean {
  return Boolean(work.execution?.runActive || isBoardWorkRunning(work) || work.backgroundBusy ||
    work.pendingPeers > 0 || work.resultReviewState === "checking" || work.resultReviewState === "executing" ||
    work.resultReviewState === "waiting" || work.userControl?.heldInputs ||
    ["queued", "waiting_user"].includes(work.executionState ?? ""))
}

export function projectBoardCard(work: BotBoardWorkSummary) {
  const approval = work.pendingApprovalRequestId != null ? "待你批准操作" : null
  const running = isBoardWorkRunning(work)
  let subtitle: string | null = null
  if (work.featureSlug && running) {
    subtitle = "正在处理中…"
  } else if (work.boardStatus === "in_review") {
    subtitle = work.reviewInfo?.summary ? `待你验收 · ${work.reviewInfo.summary}` : "待你验收"
  } else if (work.boardStatus === "blocked") {
    const kind = work.blockedInfo?.kind
    subtitle = kind === "user_input" ? "需要你回答问题"
      : kind === "browser" ? "浏览器等待接管"
      : work.blockedInfo?.reason ?? "需要你处理"
  } else if (work.boardStatus === "in_progress") {
    if (approval) subtitle = "待你批准本机操作"
    else if (work.userControl) subtitle = "人工接管中"
    else if (running) subtitle = "正在处理中…"
    else if (work.dispatchStopped) subtitle = "已暂停"
    else if (work.lastCheck?.status === "waiting_external") {
      subtitle = `等待外部：${work.lastCheck.waitingOn || work.lastCheck.summary}`
    } else if (work.lastCheck) subtitle = `最近核查进展：${work.lastCheck.summary}`
  }
  const nextWakeup = work.boardStatus === "in_progress" && !approval && !running && !work.execution?.runActive &&
    work.nextWakeupAt != null && work.nextWakeupMode
    ? `${work.nextWakeupMode === "remind_only" ? "下次提醒" : "下次核查"} ${formatBoardTime(work.nextWakeupAt).slice(5, 16)}`
    : null
  return {
    origin: ORIGIN_LABELS[work.taskOriginKind], approval, running, nextWakeup, statusSubtitle: subtitle,
    subtitle: subtitle && nextWakeup ? `${subtitle} · ${nextWakeup}` : subtitle || nextWakeup
  }
}
