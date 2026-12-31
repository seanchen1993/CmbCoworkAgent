import {
  BotError,
  type BotSchedule,
  type BotScheduleInput,
  type BotTask,
  type BotTaskOrigin
} from "../../shared/bots/contracts"
import { parseSchedule } from "../../shared/bots/validation"
import type { BotWorkLastCheck } from "../../shared/bots/work"
import { describeTaskWakeupTiming, formatGmt8Timestamp } from "../../shared/gmt8-time"

export const MANUAL_TASK_CHECK_PREFIX = "check-now:"
export const BOT_WORK_FOLLOWUP_MIN_SECONDS = 300
export const BOT_WORK_FOLLOWUP_MAX_SECONDS = 315_360_000

export interface BotWorkFollowupInput {
  cancel?: boolean
  frequency?: BotScheduleInput["frequency"]
  runAt?: string
  afterSeconds?: number
  intervalMinutes?: number
  runAtTime?: string
  weekday?: number
  reason?: string
}

export type BotWorkFollowupResult = BotSchedule | { cancelled: true; hadFollowup: boolean }

export function formatBotWorkFollowupClockHint(now: number): string {
  const current = formatGmt8Timestamp(new Date(now))
  const earliest = formatGmt8Timestamp(new Date(now + BOT_WORK_FOLLOWUP_MIN_SECONDS * 1_000))
  return `当前北京时间 ${current}，最早可预约 ${earliest}；相对延时请传 afterSeconds（至少 300 秒）`
}

export function parseBotWorkFollowup(input: BotWorkFollowupInput, now: number): BotScheduleInput | null {
  const { frequency = "once", runAt, afterSeconds, intervalMinutes, runAtTime, weekday } = input
  if (input.cancel === true) {
    if ([input.frequency, runAt, afterSeconds, intervalMinutes, runAtTime, weekday].some(v => v !== undefined))
      throw new BotError("INVALID_INPUT", "取消预约时请勿指定执行时间或频率")
    return null
  }

  const reason = input.reason?.trim()
  if (!reason || reason.length > 500)
    throw new BotError("INVALID_INPUT", "请提供 1 至 500 字的跟进原因")
  if (
    (frequency !== "once" && (runAt !== undefined || afterSeconds !== undefined)) ||
    (frequency !== "interval" && intervalMinutes !== undefined) ||
    (frequency !== "weekly" && weekday !== undefined) ||
    ((frequency === "once" || frequency === "interval") && runAtTime !== undefined)
  )
    throw new BotError("INVALID_INPUT", "执行时间参数与预约频率不匹配")

  const plan = { name: "Bot 预约跟进", message: reason, frequency, enabled: true }
  if (frequency !== "once") return parseSchedule({ ...plan, intervalMinutes, runAtTime, weekday })

  if ((runAt !== undefined) === (afterSeconds !== undefined))
    throw new BotError("INVALID_INPUT", `请提供 runAt 或 afterSeconds 中的一个（${formatBotWorkFollowupClockHint(now)}）`)

  let at = NaN
  if (afterSeconds !== undefined) {
    if (Number.isInteger(afterSeconds) && afterSeconds >= BOT_WORK_FOLLOWUP_MIN_SECONDS &&
        afterSeconds <= BOT_WORK_FOLLOWUP_MAX_SECONDS)
      at = now + afterSeconds * 1_000
  } else if (runAt && /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:\d{2})$/.test(runAt)) {
    at = Date.parse(runAt)
  }
  if (!Number.isFinite(at) || at < now + BOT_WORK_FOLLOWUP_MIN_SECONDS * 1_000)
    throw new BotError("INVALID_INPUT", `预约跟进时间至少需在 5 分钟之后（${formatBotWorkFollowupClockHint(now)}）`)
  return { ...plan, runAt: new Date(at).toISOString() }
}

export function formatTaskWakeups(schedules: readonly BotSchedule[] = []): string {
  return schedules
    .filter(schedule => schedule.enabled && schedule.nextRunAt && schedule.taskWakeup)
    .map(schedule => {
      const source = schedule.taskWakeup!.createdBy === "bot" ? "Bot 预约" : "人类定时计划"
      const next = schedule.taskWakeup!.mode === "check_in" ? "下次预计唤醒时间" : "仅提醒用户，下次提醒时间"
      return `${source}（${describeTaskWakeupTiming(schedule)}），${next}（GMT+8）：${formatGmt8Timestamp(new Date(schedule.nextRunAt!))}`
    })
    .join("；")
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
  lastCheck?: BotWorkLastCheck | null,
  options?: { writable?: boolean; title?: string; activeWakeups?: readonly BotSchedule[] }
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
  const upcoming = formatTaskWakeups(options?.activeWakeups?.filter(plan => plan.taskWakeup?.mode === "check_in"))
  return [
    ...(options?.title ? [`任务标题：${options.title}。`] : []),
    `任务唤醒来源：${source}`,
    `计划时间（GMT+8）：${formatGmt8Timestamp(new Date(wakeup.scheduledAt))}`,
    `实际触发时间（GMT+8）：${formatGmt8Timestamp(new Date(task.createdAt))}`,
    `跟进原因：${wakeup.reason || task.message}`,
    ...(snapshot ? [`上次核查快照（仅供参考）：${JSON.stringify(snapshot)}`] : []),
    "请使用现有工具核实实时状态，不要将上次核查快照当成本轮结果，不要执行未经授权的修改、提交或其他外部操作。",
    ...(options?.writable === false ? ["本轮无法写入任务进展，请按原通知要求直接回复已有核查结果。"] : [
      `使用 ${task.legacyWorkUpdates ? "bot_work_report_outcome" : "bot_work_update"} 汇报实际核查结果。如果仍在等待外部处理，请设置 waitingExternal: true。`,
      upcoming
      ? `${upcoming}。当前已有排定的后续自动唤醒，本轮汇报后无需再次调用 bot_work_set_followup。仅在需要修改周期、改期或取消 Bot 预约时再调用。`
      : "当前无已排定的后续自动唤醒。需要再次检查时，可以调用 bot_work_set_followup。"
    ])
  ].join("\n")
}
