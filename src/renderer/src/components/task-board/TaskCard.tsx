import { FeatureBadges } from "./TaskFeatureSection"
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
  const { approval, origin, running, subtitle, statusSubtitle, nextWakeup } = projectBoardCard(work)
  return (
    <button type="button" draggable={Boolean(onDragStart)} onDragStart={onDragStart} onDragEnd={onDragEnd}
      onClick={onOpen} className="w-full min-w-0 rounded-lg border border-border bg-card p-3 text-left shadow-sm transition-colors hover:border-primary/50 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring">
      <span className="flex flex-wrap items-center gap-1.5">
        <span className="mr-auto text-xs font-medium tabular-nums text-muted-foreground">{work.taskKey}</span>
        <Badge variant="secondary">{origin}</Badge>
      </span>
      <span className="mt-2 block break-words text-sm font-medium">{work.title}</span>
      {subtitle && <span title={subtitle} className="mt-1 block text-xs text-muted-foreground">
        {statusSubtitle && nextWakeup ? <span className="flex min-w-0 items-baseline gap-1">
          <span className="min-w-0 truncate">{statusSubtitle}</span>
          <span aria-hidden="true">·</span>
          <span className="shrink-0">{nextWakeup}</span>
        </span> : <span className="line-clamp-2">{subtitle}</span>}
      </span>}
      {work.featureSnapshot && <FeatureBadges snapshot={work.featureSnapshot} />}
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
