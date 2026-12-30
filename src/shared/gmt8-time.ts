import type { BotScheduleInput } from "./bots/contracts"

const MINUTE = 60_000
const GMT8_OFFSET = 8 * 60 * MINUTE

export const taskWakeupFrequencies: Record<BotScheduleInput["frequency"], string> = {
  once: "单次",
  daily: "每天",
  weekdays: "工作日",
  weekly: "每周",
  interval: "间隔分钟"
}
export const weekdays = ["周日", "周一", "周二", "周三", "周四", "周五", "周六"]

export function describeTaskWakeupTiming(schedule: BotScheduleInput): string {
  if (schedule.frequency === "interval") return `每隔 ${schedule.intervalMinutes} 分钟`
  if (schedule.frequency === "weekly") return `每${weekdays[schedule.weekday ?? 0]} ${schedule.runAtTime}`
  if (schedule.frequency === "once") return taskWakeupFrequencies.once
  return `${taskWakeupFrequencies[schedule.frequency]} ${schedule.runAtTime}`
}

export function formatGmt8Timestamp(date = new Date()): string {
  const gmt8Date = new Date(date.getTime() + GMT8_OFFSET)
  const pad = (value: number): string => String(value).padStart(2, "0")
  return (
    [gmt8Date.getUTCFullYear(), pad(gmt8Date.getUTCMonth() + 1), pad(gmt8Date.getUTCDate())].join(
      "-"
    ) +
    " " +
    [
      pad(gmt8Date.getUTCHours()),
      pad(gmt8Date.getUTCMinutes()),
      pad(gmt8Date.getUTCSeconds())
    ].join(":")
  )
}

export function computeNextTaskWakeupAt(
  input: Pick<BotScheduleInput, "frequency" | "runAt" | "runAtTime" | "weekday" | "intervalMinutes">,
  from: Date
): string | null {
  const now = from.getTime()
  if (input.frequency === "once") {
    const runAt = input.runAt ?? ""
    const at = Date.parse(runAt)
    return /(?:Z|[+-]\d{2}:\d{2})$/.test(runAt) && at > now ? new Date(at).toISOString() : null
  }
  if (input.frequency === "interval") {
    const minutes = input.intervalMinutes && input.intervalMinutes > 0 ? input.intervalMinutes : 5
    return new Date(Math.floor(now / MINUTE) * MINUTE + minutes * MINUTE).toISOString()
  }

  // Shift the calendar to GMT+8 and use UTC accessors so the host timezone is irrelevant.
  const candidate = new Date(now + GMT8_OFFSET)
  const [hour, minute] = /^(?:[01]\d|2[0-3]):[0-5]\d$/.test(input.runAtTime ?? "")
    ? input.runAtTime!.split(":").map(Number) : [9, 0]
  const weekday = input.weekday ?? candidate.getUTCDay()
  candidate.setUTCHours(hour, minute, 0, 0)
  if (candidate.getTime() < now + GMT8_OFFSET) candidate.setUTCDate(candidate.getUTCDate() + 1)
  if (input.frequency === "weekdays") {
    const day = candidate.getUTCDay()
    if (day === 0 || day === 6) candidate.setUTCDate(candidate.getUTCDate() + (day === 0 ? 1 : 2))
  }
  if (input.frequency === "weekly")
    candidate.setUTCDate(candidate.getUTCDate() + (weekday - candidate.getUTCDay() + 7) % 7)
  return new Date(candidate.getTime() - GMT8_OFFSET).toISOString()
}
