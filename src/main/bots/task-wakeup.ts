import type { BotTask, BotTaskOrigin } from "../../shared/bots/contracts"
import type { BotWorkLastCheck } from "../../shared/bots/work"
import { formatGmt8Timestamp } from "../../shared/gmt8-time"

export const MANUAL_TASK_CHECK_PREFIX = "check-now:"
export const BOT_WORK_FOLLOWUP_MIN_SECONDS = 300
export const BOT_WORK_FOLLOWUP_MAX_SECONDS = 315_360_000

export interface BotWorkFollowupInput {
  runAt?: string
  afterSeconds?: number
  reason: string
}

export function formatBotWorkFollowupClockHint(now: number): string {
  const current = formatGmt8Timestamp(new Date(now))
  const earliest = formatGmt8Timestamp(new Date(now + BOT_WORK_FOLLOWUP_MIN_SECONDS * 1_000))
  return `当前北京时间 ${current}，最早可预约 ${earliest}；相对延时请传 afterSeconds（至少 300 秒）`
}

export interface BotTaskReminder {
  scheduleId: string
  workId: string
  botId: string
  projectId: string | null
  title: string
  message: string
  scheduledAt: string
}

export function taskWakeupUserMessage(
  task: Pick<BotTask, "createdAt" | "message" | "legacyWorkUpdates">,
  origin: Extract<BotTaskOrigin, { kind: "schedule" }>,
  lastCheck?: BotWorkLastCheck | null
): string {
  const wakeup = origin.taskWakeup!
  const source = origin.scheduleId.startsWith(MANUAL_TASK_CHECK_PREFIX) ? "手动立即检查"
    : wakeup.createdBy === "bot" ? "Bot 自主预约跟进" : "人类定时计划"
  const snapshot = lastCheck && {
    checkedAt: formatGmt8Timestamp(new Date(lastCheck.checkedAt)),
    status: lastCheck.status,
    summary: lastCheck.summary,
    waitingOn: lastCheck.waitingOn,
    lastSuccessAt: lastCheck.lastSuccessAt == null ? undefined : formatGmt8Timestamp(new Date(lastCheck.lastSuccessAt))
  }
  return [
    `任务唤醒来源：${source}`,
    `计划时间（GMT+8）：${formatGmt8Timestamp(new Date(wakeup.scheduledAt))}`,
    `实际触发时间（GMT+8）：${formatGmt8Timestamp(new Date(task.createdAt))}`,
    `跟进原因：${wakeup.reason || task.message}`,
    ...(snapshot ? [`上次核查快照（仅供参考）：${JSON.stringify(snapshot)}`] : []),
    "请使用现有工具核实实时状态，不要将上次核查快照当成本轮结果，不要执行未经授权的修改、提交或其他外部操作。",
    `使用 ${task.legacyWorkUpdates ? "bot_work_report_outcome" : "bot_work_update"} 汇报实际核查结果。如果仍在等待外部处理，请设置 waitingExternal: true。需要再次检查时，可以调用 bot_work_set_followup。`
  ].join("\n")
}
