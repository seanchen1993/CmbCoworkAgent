import { CircleAlert, CircleCheck, CircleDashed, CircleDot, CirclePause, CircleStop, Clock3, Loader2 } from "lucide-react"
import type { resolveBotWorkStatus } from "@/lib/bot/work-status"

type WorkStatus = ReturnType<typeof resolveBotWorkStatus>

const botWorkStatusIcons = {
  running: Loader2,
  queued: Clock3,
  waiting: CirclePause,
  review: CircleDot,
  blocked: CirclePause,
  complete: CircleCheck,
  alert: CircleAlert,
  stopped: CircleStop,
  ready: CircleDot,
  idle: CircleDashed
}

export function BotWorkStatusIcon({ status }: { status: WorkStatus }) {
  const Icon = botWorkStatusIcons[status.icon]
  return <Icon
    aria-hidden="true"
    className={status.icon === "running" ? "bot-work-state-icon motion-safe:animate-spin" : "bot-work-state-icon"}
    data-tone={status.tone}
    data-icon={status.icon}
    size={16}
  />
}

export function BotWorkStatus({ status, service }: { status: WorkStatus; service?: boolean }) {
  const label = service ? status.label + " · 服务运行中" : status.label
  return (
    <span className="bot-work-status" role="status" title={label}>
      <BotWorkStatusIcon status={status} />
      <span>{label}</span>
    </span>
  )
}
