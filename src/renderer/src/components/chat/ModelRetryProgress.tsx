import { useEffect, useState } from "react"
import { Loader2 } from "lucide-react"
import { MODEL_RETRY_UNLIMITED, type ModelRetryInfo } from "../../../../shared/model-retry-settings"

function formatRemaining(ms: number): string {
  const seconds = Math.max(0, Math.ceil(ms / 1000))
  if (seconds < 60) return `${seconds} 秒`
  const minutes = Math.floor(seconds / 60)
  const remainder = seconds % 60
  return remainder ? `${minutes} 分 ${remainder} 秒` : `${minutes} 分钟`
}

export function ModelRetryProgress({ retry }: { retry: ModelRetryInfo }): React.JSX.Element {
  const { attempt, maxRetries, reason, delayMs, phase, retryAt, deadlineAt } = retry
  const [clock, setClock] = useState(Date.now)
  useEffect(() => {
    if (retryAt === undefined && deadlineAt === undefined) return
    setClock(Date.now())
    const timer = window.setInterval(() => setClock(Date.now()), 1_000)
    return () => window.clearInterval(timer)
  }, [retryAt, deadlineAt, phase])

  const waiting = phase === "waiting" || (phase === undefined && delayMs > 0)
  const finalWait = waiting && retryAt !== undefined && deadlineAt !== undefined && retryAt >= deadlineAt
  const remaining = retryAt === undefined ? delayMs : Math.min(delayMs, retryAt - clock)
  const stage = finalWait ? "即将达到重试时限"
    : !waiting ? "正在重新请求模型"
    : remaining > 0 ? `${formatRemaining(remaining)}后重试` : "即将重试"
  const count = maxRetries === MODEL_RETRY_UNLIMITED ? `第 ${attempt} 次` : `第 ${attempt} / ${maxRetries} 次`
  // Announce the schedule once per phase. The visible timer can be read on demand.
  const announcement = finalWait ? "等待重试时限结束"
    : waiting ? `将在 ${formatRemaining(delayMs)}后重试` : "正在重新请求模型"
  const endTime = deadlineAt === undefined ? "" : new Date(deadlineAt).toLocaleTimeString("zh-CN", { hour12: false })

  return (
    <div className="flex items-start gap-2 rounded-md border border-status-warning/25 bg-status-warning/[0.06] px-3 py-2 text-xs leading-5 text-foreground">
      <Loader2 aria-hidden="true" className="mt-0.5 size-4 shrink-0 animate-spin text-status-warning motion-reduce:animate-none" />
      <span role="status" aria-atomic="true" className="sr-only">
        {reason}，{announcement}。{!finalWait && count}{endTime && `，重试截至 ${endTime}`}。
      </span>
      <div aria-live="off" className="flex min-w-0 flex-wrap items-baseline gap-x-2">
        <span className="font-medium">{stage}</span>
        {!finalWait && <span className="tabular-nums text-foreground/75">{count}</span>}
        {deadlineAt !== undefined && <span role="timer" className="tabular-nums text-foreground/75">剩余 {formatRemaining(deadlineAt - clock)}</span>}
        <span className="min-w-0 break-words text-foreground/75">{reason}</span>
      </div>
    </div>
  )
}
