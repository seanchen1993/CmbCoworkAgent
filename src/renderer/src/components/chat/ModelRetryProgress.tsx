import { useEffect, useState } from "react"
import { Clock } from "lucide-react"
import { MODEL_RETRY_UNLIMITED, type ModelRetryInfo } from "../../../../shared/model-retry-settings"

function formatRemaining(ms: number): string {
  const seconds = Math.max(0, Math.ceil(ms / 1000))
  if (seconds < 60) return `${seconds} 秒`
  const minutes = Math.floor(seconds / 60)
  const remainder = seconds % 60
  return remainder ? `${minutes} 分 ${remainder} 秒` : `${minutes} 分钟`
}

export function ModelRetryProgress({ retry, surface = "chat" }: {
  retry: ModelRetryInfo
  surface?: "chat" | "bot" | "design"
}): React.JSX.Element {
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
  const action = maxRetries === MODEL_RETRY_UNLIMITED ? `进行第 ${attempt} 次重试` : `重试 ${attempt}/${maxRetries}`
  const stage = finalWait ? "即将达到重试时限"
    : !waiting ? `正在${action}`
    : remaining > 0 ? `等待 ${formatRemaining(remaining)}后${action}` : `即将${action}`
  // Announce the schedule once per phase. The visible timer can be read on demand.
  const announcement = waiting && !finalWait ? `将在 ${formatRemaining(delayMs)}后${action}` : stage
  const endTime = deadlineAt === undefined ? "" : new Date(deadlineAt).toLocaleTimeString("zh-CN", { hour12: false })

  return (
    <div className={`flex items-start gap-2 border text-xs ${surface === "design"
      ? "mb-2 rounded-[9px] border-status-warning bg-[color-mix(in_srgb,var(--status-warning)_10%,var(--background-elevated))] px-[9px] py-[7px] leading-[1.45] text-status-warning"
      : "rounded-md border-status-warning/30 bg-status-warning/10 px-3 py-2 text-status-warning-foreground"}`}>
      {surface === "bot"
        ? <Clock aria-hidden="true" className="mt-0.5 size-3 shrink-0 text-status-warning" />
        : <span aria-hidden="true" className="mt-0.5 inline-block size-3 shrink-0 animate-spin rounded-full border-2 border-status-warning border-t-transparent motion-reduce:animate-none" />}
      <span role="status" aria-atomic="true" className="sr-only">
        {reason}，{announcement}{endTime && `，重试截至 ${endTime}`}。
      </span>
      <span aria-live="off" className="min-w-0 flex-1 break-words">
        模型暂时不可用（{reason}），{stage}
        {deadlineAt !== undefined && <>（<span role="timer">剩余 {formatRemaining(deadlineAt - clock)}</span>）</>}…
      </span>
    </div>
  )
}
