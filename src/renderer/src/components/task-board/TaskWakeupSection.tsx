import { useCallback, useId, useState } from "react"
import { Badge } from "@/components/ui/badge"
import { Button } from "@/components/ui/button"
import { Input } from "@/components/ui/input"
import { botErrorMessage } from "@/lib/bot-error-message"
import type { BotClient, BotSchedule, BotScheduleInput, BotTaskWakeup } from "../../../../shared/bots/contracts"
import type { BotBoardWorkItem, SaveBotWorkWakeupInput } from "../../../../shared/bots/work"
import { boardOperation } from "./board-actions"
import { formatBoardTime, hasUnfinishedBoardExecution } from "./board-format"
import { useBoardRead } from "./use-task-board"

const modes: Record<BotTaskWakeup["mode"], string> = {
  remind_only: "仅提醒我",
  check_in: "定时唤醒检查"
}
const frequencies: Record<BotScheduleInput["frequency"], string> = {
  once: "单次", daily: "每天", weekdays: "工作日", weekly: "每周", interval: "间隔分钟"
}
const weekdays = ["周日", "周一", "周二", "周三", "周四", "周五", "周六"]
const selectClass = "h-9 w-full min-w-0 rounded-md border border-input bg-background px-2 text-sm focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring disabled:opacity-50"

function scheduleTime(schedule: BotSchedule): string {
  return schedule.nextRunAt ? `下次 ${formatBoardTime(Date.parse(schedule.nextRunAt))}（北京时间）` : "暂无下次执行"
}

function describeTiming(schedule: BotSchedule): string {
  if (schedule.frequency === "interval") return `每隔 ${schedule.intervalMinutes} 分钟`
  if (schedule.frequency === "weekly") return `每${weekdays[schedule.weekday ?? 0]} ${schedule.runAtTime}`
  if (schedule.frequency === "once") return frequencies.once
  return `${frequencies[schedule.frequency]} ${schedule.runAtTime}`
}

function scheduleInput(workId: string, schedule: BotSchedule): SaveBotWorkWakeupInput {
  return {
    workId, scheduleId: schedule.id, mode: schedule.taskWakeup!.mode, reason: schedule.taskWakeup!.reason,
    enabled: schedule.enabled, frequency: schedule.frequency, runAt: schedule.runAt, runAtTime: schedule.runAtTime,
    weekday: schedule.weekday, intervalMinutes: schedule.intervalMinutes
  }
}

function WakeupForm({ schedule, workId, disabled, onCancel, onSave }: {
  schedule?: BotSchedule
  workId: string
  disabled: boolean
  onCancel(): void
  onSave(input: SaveBotWorkWakeupInput): void
}) {
  const id = useId()
  const bot = schedule?.taskWakeup?.createdBy === "bot"
  const [mode, setMode] = useState<BotTaskWakeup["mode"]>(schedule?.taskWakeup?.mode ?? "remind_only")
  const [frequency, setFrequency] = useState<BotScheduleInput["frequency"]>(schedule?.frequency ?? "once")
  const [runAt, setRunAt] = useState(() => schedule?.runAt
    ? formatBoardTime(Date.parse(schedule.runAt)).slice(0, 16).replace(" ", "T") : "")
  const [runAtTime, setRunAtTime] = useState(schedule?.runAtTime ?? "09:00")
  const [weekday, setWeekday] = useState(schedule?.weekday ?? 1)
  const [intervalMinutes, setIntervalMinutes] = useState(String(schedule?.intervalMinutes ?? 30))
  const [reason, setReason] = useState(schedule?.taskWakeup?.reason ?? "")
  return (
    <form className="grid gap-3 rounded-md border border-border bg-muted/20 p-3" onSubmit={event => {
      event.preventDefault()
      onSave({
        workId, scheduleId: schedule?.id, mode, frequency, enabled: schedule?.enabled ?? true,
        ...(frequency === "once" ? {
          runAt: /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}$/.test(runAt) ? `${runAt}:00+08:00` : `${runAt}+08:00`
        }
          : frequency === "interval" ? { intervalMinutes: Number(intervalMinutes) }
          : { runAtTime, ...(frequency === "weekly" ? { weekday } : {}) }),
        reason: reason.trim() || undefined
      })
    }}>
      {!bot && <div className="grid grid-cols-2 gap-2">
        <label className="grid gap-1.5 text-xs font-medium" htmlFor={`${id}-mode`}>唤醒方式
          <select id={`${id}-mode`} className={selectClass} value={mode} disabled={disabled}
            onChange={event => setMode(event.target.value as BotTaskWakeup["mode"])}>
            {Object.entries(modes).map(([value, label]) => <option key={value} value={value}>{label}</option>)}
          </select>
        </label>
        <label className="grid gap-1.5 text-xs font-medium" htmlFor={`${id}-frequency`}>频率
          <select id={`${id}-frequency`} className={selectClass} value={frequency} disabled={disabled}
            onChange={event => setFrequency(event.target.value as BotScheduleInput["frequency"])}>
            {Object.entries(frequencies).map(([value, label]) => <option key={value} value={value}>{label}</option>)}
          </select>
        </label>
      </div>}
      {frequency === "weekly" && <label className="grid gap-1.5 text-xs font-medium" htmlFor={`${id}-weekday`}>星期
        <select id={`${id}-weekday`} className={selectClass} value={weekday} disabled={disabled}
          onChange={event => setWeekday(Number(event.target.value))}>
          {weekdays.map((label, value) => <option key={value} value={value}>{label}</option>)}
        </select>
      </label>}
      {frequency === "interval" ? <label className="grid gap-1.5 text-xs font-medium" htmlFor={`${id}-interval`}>间隔（分钟）
        <Input id={`${id}-interval`} type="number" min={5} max={525600} step={1} required value={intervalMinutes}
          onChange={event => setIntervalMinutes(event.target.value)} disabled={disabled} />
      </label> : <label className="grid gap-1.5 text-xs font-medium" htmlFor={`${id}-time`}>执行时间（北京时间）
        {frequency === "once" ? <Input id={`${id}-time`} type="datetime-local" required value={runAt}
          onChange={event => setRunAt(event.target.value)} disabled={disabled} />
          : <Input id={`${id}-time`} type="time" required value={runAtTime}
            onChange={event => setRunAtTime(event.target.value)} disabled={disabled} />}
      </label>}
      {!bot && <label className="grid gap-1.5 text-xs font-medium" htmlFor={`${id}-reason`}>原因（可选）
        <Input id={`${id}-reason`} value={reason} maxLength={500} disabled={disabled}
          onChange={event => setReason(event.target.value)} />
      </label>}
      <div className="flex gap-2">
        <Button type="submit" size="sm" disabled={disabled}>保存</Button>
        <Button type="button" variant="ghost" size="sm" disabled={disabled} onClick={onCancel}>取消</Button>
      </div>
    </form>
  )
}

export function TaskWakeupSection({ client, work, onChanged, disabled }: {
  client: BotClient
  work: BotBoardWorkItem
  onChanged(): void
  disabled: boolean
}) {
  const board = client.board
  const workId = work.id
  const read = useCallback(() => board!.listWakeups(workId), [board, workId])
  const { value, error: readError, refresh } = useBoardRead(
    client, board?.listWakeups ? read : null, "无法读取任务定时计划。"
  )
  const [editing, setEditing] = useState<BotSchedule | "new" | null>(null)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState("")
  if (!board) return null
  const locked = busy || disabled
  const editable = work.boardStatus !== "done" && work.boardStatus !== "cancelled"
  const canCheck = work.boardStatus === "in_progress" && !hasUnfinishedBoardExecution(work)
  const followup = value?.find(schedule => schedule.enabled && schedule.taskWakeup?.createdBy === "bot")
  const plans = value?.filter(schedule => schedule.taskWakeup?.createdBy === "user") ?? []
  const run = async (action: () => Promise<unknown>, closeForm = false) => {
    if (locked) return
    setBusy(true)
    setError("")
    try {
      await action()
      if (closeForm) setEditing(null)
      refresh()
      onChanged()
    } catch (cause) {
      setError(botErrorMessage(cause, "无法更新任务定时计划。"))
    } finally {
      setBusy(false)
    }
  }
  const showForm = (schedule?: BotSchedule) => <WakeupForm key={schedule?.id ?? "new"} schedule={schedule} workId={workId}
    disabled={locked} onCancel={() => setEditing(null)} onSave={input => void run(() => board.saveWakeup(input), true)} />
  return (
    <section className="space-y-3 border-t border-border pt-4 first:border-t-0 first:pt-0" aria-label="定时计划">
      <div className="flex items-center justify-between gap-2">
        <h3 className="text-sm font-semibold">定时计划</h3>
        {canCheck && <Button type="button" size="sm" variant="outline" disabled={locked || work.dispatchStopped}
          title={work.dispatchStopped ? "任务已暂停" : undefined}
          onClick={() => void run(() => board.checkNow(boardOperation(work)))}>立即检查</Button>}
      </div>
      {(error || readError) && <p role="alert" className="text-xs text-destructive">{error || readError}</p>}
      {!value && !readError && <p role="status" className="text-xs text-muted-foreground">正在读取定时计划…</p>}
      {followup && <div className="space-y-2 rounded-md border border-border bg-muted/30 p-3">
        <h4 className="text-sm font-medium">🤖 Bot 预约的下一次检查</h4>
        <p className="text-xs tabular-nums text-muted-foreground">{scheduleTime(followup)}</p>
        {followup.taskWakeup?.reason && <p className="break-words text-sm">{followup.taskWakeup.reason}</p>}
        {editable && (editing !== "new" && editing?.id === followup.id ? showForm(followup)
          : <div className="flex flex-wrap gap-2">
            <Button type="button" size="sm" variant="outline" disabled={locked} onClick={() => setEditing(followup)}>改期</Button>
            <Button type="button" size="sm" variant="ghost" disabled={locked}
              onClick={() => void run(() => board.deleteWakeup({ workId, scheduleId: followup.id }))}>取消预约</Button>
          </div>)}
      </div>}
      {plans.length > 0 && <ul className="space-y-2">
        {plans.map(schedule => <li key={schedule.id} className="space-y-2 rounded-md border border-border p-3">
          <div className="flex flex-wrap items-center gap-2">
            <Badge variant="secondary">{modes[schedule.taskWakeup!.mode]}</Badge>
            <span className="text-xs font-medium">{describeTiming(schedule)}</span>
            {!schedule.enabled && <span className="text-xs text-muted-foreground">已停用</span>}
          </div>
          {schedule.enabled && <p className="text-xs tabular-nums text-muted-foreground">{scheduleTime(schedule)}</p>}
          {schedule.taskWakeup?.reason && <p className="break-words text-sm">{schedule.taskWakeup.reason}</p>}
          {editable && (editing !== "new" && editing?.id === schedule.id ? showForm(schedule)
            : <div className="flex flex-wrap gap-2">
              <Button type="button" size="sm" variant="outline" disabled={locked} aria-pressed={schedule.enabled}
                onClick={() => void run(() => board.saveWakeup({
                  ...scheduleInput(workId, schedule), enabled: !schedule.enabled
                }))}>{schedule.enabled ? "停用" : "启用"}</Button>
              <Button type="button" size="sm" variant="ghost" disabled={locked} onClick={() => setEditing(schedule)}>编辑</Button>
              <Button type="button" size="sm" variant="ghost" disabled={locked}
                onClick={() => void run(() => board.deleteWakeup({ workId, scheduleId: schedule.id }))}>删除</Button>
            </div>)}
        </li>)}
      </ul>}
      {editable && (editing === "new" ? showForm()
        : <Button type="button" size="sm" variant="outline" disabled={locked} onClick={() => setEditing("new")}>＋ 添加定时计划</Button>)}
      {!editable && value && !plans.length && !followup &&
        <p className="text-xs text-muted-foreground">没有定时计划。</p>}
    </section>
  )
}
