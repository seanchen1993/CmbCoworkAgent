import { Badge } from "@/components/ui/badge"
import type { BotDefinition } from "../../../../shared/bots/contracts"
import type { BotBoardWorkSummary } from "../../../../shared/bots/work"
import { BotAvatar } from "../bots/BotAvatar"
import { formatBoardRelativeTime, formatBoardTime, projectBoardCard } from "./board-format"

export function TaskCard({ work, bot, onOpen, onDragStart, onDragEnd }: {
  work: BotBoardWorkSummary
  bot?: BotDefinition
  onOpen(): void
  onDragStart?(event: React.DragEvent): void
  onDragEnd?(): void
}) {
  const { approval, origin, running, subtitle } = projectBoardCard(work)
  return (
    <button type="button" draggable={Boolean(onDragStart)} onDragStart={onDragStart} onDragEnd={onDragEnd}
      onClick={onOpen} className="w-full min-w-0 rounded-lg border border-border bg-card p-3 text-left shadow-sm transition-colors hover:border-primary/50 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring">
      <span className="flex flex-wrap items-center gap-1.5">
        <span className="mr-auto text-xs font-medium tabular-nums text-muted-foreground">{work.taskKey}</span>
        <Badge variant="secondary">{origin}</Badge>
      </span>
      <span className="mt-2 block break-words text-sm font-medium">{work.title}</span>
      {subtitle && <span className="mt-1 line-clamp-2 text-xs text-muted-foreground">{subtitle}</span>}
      {approval && <Badge variant="outline" className="mt-2 border-status-warning/40 bg-status-warning/10 text-status-warning">{approval}</Badge>}
      <span className="mt-3 flex items-center gap-1.5 text-xs text-muted-foreground">
        {bot && <BotAvatar color={bot.color} shape={bot.shape} size={21} animated={running} busy={running} />}
        <span className="min-w-0 flex-1 truncate">{bot?.name ?? "负责 Bot"}</span>
        {running && <span className="size-1.5 shrink-0 rounded-full bg-status-nominal motion-safe:animate-pulse" aria-label="正在运行" />}
        <span className="shrink-0" title={formatBoardTime(work.updatedAt)}>{formatBoardRelativeTime(work.updatedAt)}</span>
      </span>
    </button>
  )
}
