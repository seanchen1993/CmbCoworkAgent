import { useState } from "react"
import { MoreHorizontal, Play, Trash2, XCircle } from "lucide-react"
import { FeatureBadges } from "./TaskFeatureSection"
import { Badge } from "@/components/ui/badge"
import { Button } from "@/components/ui/button"
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover"
import { cn } from "@/lib/utils"
import type { BoardBotProfile, BotBoardWorkSummary } from "../../../../shared/bots/work"
import { BotAvatar } from "../bots/BotAvatar"
import { formatBoardRelativeTime, formatBoardTime, projectBoardCard } from "./board-format"

function cardAccentBorder(work: BotBoardWorkSummary, running: boolean, approval: string | null): string {
  if (work.boardStatus === "blocked" || approval) return "border-l-status-warning"
  if (work.boardStatus === "in_review") return "border-l-primary"
  if (running) return "border-l-status-info"
  return "border-l-border"
}

export function TaskCard({
  work,
  bot,
  busy = false,
  onOpen,
  onQuickStart,
  onCancel,
  onDelete,
  onDragStart,
  onDragEnd
}: {
  work: BotBoardWorkSummary
  bot?: BoardBotProfile
  busy?: boolean
  onOpen(): void
  onQuickStart?(): void
  onCancel?(): void
  onDelete?(): void
  onDragStart?(event: React.DragEvent): void
  onDragEnd?(): void
}) {
  const [menuOpen, setMenuOpen] = useState(false)
  const [confirmCancel, setConfirmCancel] = useState(false)
  const { approval, origin, running, subtitle, runtime, nextWakeup, stageInSubtitle } = projectBoardCard(work)
  const accent = cardAccentBorder(work, running, approval)
  const canQuickStart = !work.featureSlug && work.boardStatus === "todo" && Boolean(onQuickStart)
  const runningOrBusy = running ||
    Boolean(approval) ||
    Boolean(work.pendingApprovalRequestId) ||
    work.featureSnapshot?.managedRun?.status === "running"
  const canCancel = Boolean(onCancel) && work.boardStatus !== "done" && work.boardStatus !== "cancelled"
  const canDelete = Boolean(onDelete) && (
    work.boardStatus === "todo" ||
    (work.boardStatus === "in_progress" && !runningOrBusy) ||
    work.boardStatus === "done" ||
    work.boardStatus === "cancelled"
  )
  const showDisabledDeleteHint = Boolean(onDelete) && work.boardStatus === "in_progress" && runningOrBusy
  const showQuickDelete = !work.featureSlug && canDelete
  const showMenu = !work.featureSlug && (canCancel || showDisabledDeleteHint)
  const actionCount = (showMenu ? 1 : 0) + (showQuickDelete ? 1 : 0)
  const handleMenuOpenChange = (open: boolean) => {
    setMenuOpen(open)
    if (!open) setConfirmCancel(false)
  }
  return (
    <div className="group relative">
      <button
        type="button"
        draggable={!work.featureSlug && Boolean(onDragStart)}
        onDragStart={work.featureSlug ? undefined : onDragStart}
        onDragEnd={onDragEnd}
        onClick={onOpen}
        className={cn(
          "w-full min-w-0 rounded-lg border border-l-2 border-border bg-card p-3 text-left shadow-sm transition-colors hover:border-primary/50 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring",
          accent
        )}
      >
        <span className={cn("flex flex-wrap items-center gap-1.5", actionCount === 2 ? "pr-14" : actionCount === 1 && "pr-7")}>
          <span className="mr-auto text-xs font-medium tabular-nums text-muted-foreground">{work.taskKey}</span>
          <Badge variant="secondary" className="normal-case">{origin}</Badge>
        </span>
        <span className="mt-2 block break-words text-sm font-medium">{work.title}</span>
        <span title={subtitle} className="mt-1 block truncate text-xs text-muted-foreground">{subtitle}</span>
        {nextWakeup && <span className="mt-1 block text-xs text-muted-foreground">{nextWakeup}</span>}
        {work.featureSnapshot && (
          <FeatureBadges
            snapshot={work.featureSnapshot}
            boardStatus={work.boardStatus}
            hideStageName={stageInSubtitle}
          />
        )}
        <span className="mt-3 flex items-center gap-1.5 text-xs text-muted-foreground">
          {bot && <BotAvatar color={bot.color} shape={bot.shape} size={21} animated={running} busy={running} />}
          <span className="min-w-0 flex-1 truncate">{bot?.name ?? "负责 Bot"}</span>
          {running && <span className="size-1.5 shrink-0 rounded-full bg-status-nominal motion-safe:animate-pulse" aria-hidden="true" />}
          {runtime && <span title={approval ?? undefined} className="shrink-0">{runtime}</span>}
          <span className="shrink-0" title={formatBoardTime(work.updatedAt)}>{formatBoardRelativeTime(work.updatedAt)}</span>
        </span>
      </button>
      {(showMenu || showQuickDelete) && (
        <div className="absolute right-2 top-2 flex items-center gap-0.5">
          {showMenu && (
            <Popover open={menuOpen} onOpenChange={handleMenuOpenChange}>
              <PopoverTrigger asChild>
                <button
                  type="button"
                  disabled={busy}
                  aria-label={`更多操作 ${work.title}`}
                  title="更多操作"
                  onClick={event => event.stopPropagation()}
                  onPointerDown={event => event.stopPropagation()}
                  className={cn(
                    "inline-flex size-6 items-center justify-center rounded-md text-muted-foreground transition-opacity hover:bg-muted hover:text-foreground focus-visible:opacity-100 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring",
                    menuOpen ? "opacity-100 bg-muted text-foreground" : "opacity-60 group-hover:opacity-100"
                  )}
                >
                  <MoreHorizontal className="size-3.5" aria-hidden="true" />
                </button>
              </PopoverTrigger>
              <PopoverContent
                align="end"
                className="w-48 rounded-xl p-1.5"
                aria-label={`任务 ${work.title} 操作菜单`}
                onClick={event => event.stopPropagation()}
              >
                {confirmCancel && canCancel ? (
                  <div className="space-y-2 p-1.5">
                    <p className="text-xs text-foreground">确认取消任务「{work.title}」？</p>
                    <div className="flex gap-1.5">
                      <Button
                        type="button"
                        size="sm"
                        variant="destructive"
                        className="h-7 flex-1 text-xs"
                        disabled={busy}
                        onClick={() => {
                          handleMenuOpenChange(false)
                          onCancel?.()
                        }}
                      >
                        确认取消
                      </Button>
                      <Button
                        type="button"
                        size="sm"
                        variant="outline"
                        className="h-7 text-xs"
                        disabled={busy}
                        onClick={() => setConfirmCancel(false)}
                      >
                        返回
                      </Button>
                    </div>
                  </div>
                ) : (
                  <div className="space-y-0.5">
                    {canCancel && (
                      <button
                        type="button"
                        disabled={busy}
                        onClick={() => setConfirmCancel(true)}
                        className="flex w-full items-center gap-2 rounded-lg px-2 py-1.5 text-left text-xs text-foreground transition-colors hover:bg-muted"
                      >
                        <XCircle className="size-3.5 text-muted-foreground" aria-hidden="true" />
                        <span>取消任务</span>
                      </button>
                    )}
                    {showDisabledDeleteHint && (
                      <button
                        type="button"
                        disabled
                        title="停止本轮后可删除"
                        className="flex w-full cursor-not-allowed flex-col rounded-lg px-2 py-1.5 text-left text-xs text-muted-foreground opacity-60 transition-colors"
                      >
                        <span className="flex items-center gap-2">
                          <Trash2 className="size-3.5" aria-hidden="true" />
                          删除任务
                        </span>
                        <span className="mt-0.5 pl-5 text-[11px] text-muted-foreground">停止本轮后可删除</span>
                      </button>
                    )}
                  </div>
                )}
              </PopoverContent>
            </Popover>
          )}
          {showQuickDelete && (
            <button
              type="button"
              disabled={busy}
              aria-label={`删除任务 ${work.title}`}
              title="删除任务"
              onClick={event => {
                event.stopPropagation()
                onDelete?.()
              }}
              onPointerDown={event => event.stopPropagation()}
              className="inline-flex size-6 items-center justify-center rounded-md text-muted-foreground opacity-60 transition-opacity hover:bg-destructive/10 hover:text-destructive focus-visible:opacity-100 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring group-hover:opacity-100"
            >
              <Trash2 className="size-3.5" aria-hidden="true" />
            </button>
          )}
        </div>
      )}
      {canQuickStart && (
        <button
          type="button"
          aria-label={`开始执行 ${work.title}`}
          title="开始执行"
          onClick={event => {
            event.stopPropagation()
            onQuickStart?.()
          }}
          className="absolute right-2.5 bottom-2.5 inline-flex items-center gap-1 rounded-md border border-primary/30 bg-background/95 px-2 py-0.5 text-xs font-medium text-primary opacity-0 shadow-xs backdrop-blur-xs transition-opacity hover:bg-primary hover:text-primary-foreground focus-visible:opacity-100 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring group-hover:opacity-100"
        >
          <Play className="size-3 fill-current" aria-hidden="true" />
          开始
        </button>
      )}
    </div>
  )
}
