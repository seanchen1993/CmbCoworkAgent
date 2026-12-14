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
  const [confirmMode, setConfirmMode] = useState<"cancel" | "delete" | null>(null)
  const { approval, origin, running, subtitle, statusSubtitle, nextWakeup } = projectBoardCard(work)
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
  const showMenu = !work.featureSlug && (canCancel || canDelete || showDisabledDeleteHint)
  const handleMenuOpenChange = (open: boolean) => {
    setMenuOpen(open)
    if (!open) setConfirmMode(null)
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
        <span className={cn("flex flex-wrap items-center gap-1.5", showMenu && "pr-7")}>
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
                "absolute right-2 top-2 inline-flex size-6 items-center justify-center rounded-md text-muted-foreground transition-opacity hover:bg-muted hover:text-foreground focus-visible:opacity-100 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring",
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
            {confirmMode === "cancel" && canCancel ? (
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
                    onClick={() => setConfirmMode(null)}
                  >
                    返回
                  </Button>
                </div>
              </div>
            ) : confirmMode === "delete" && canDelete ? (
              <div className="space-y-2 p-1.5">
                <p className="text-xs text-foreground">彻底删除后无法恢复。</p>
                <div className="flex gap-1.5">
                  <Button
                    type="button"
                    size="sm"
                    variant="destructive"
                    className="h-7 flex-1 text-xs"
                    disabled={busy}
                    onClick={() => {
                      handleMenuOpenChange(false)
                      onDelete?.()
                    }}
                  >
                    确认删除
                  </Button>
                  <Button
                    type="button"
                    size="sm"
                    variant="outline"
                    className="h-7 text-xs"
                    disabled={busy}
                    onClick={() => setConfirmMode(null)}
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
                    onClick={() => setConfirmMode("cancel")}
                    className="flex w-full items-center gap-2 rounded-lg px-2 py-1.5 text-left text-xs text-foreground transition-colors hover:bg-muted"
                  >
                    <XCircle className="size-3.5 text-muted-foreground" aria-hidden="true" />
                    <span>取消任务</span>
                  </button>
                )}
                {(canDelete || showDisabledDeleteHint) && (
                  <button
                    type="button"
                    disabled={busy || !canDelete}
                    title={showDisabledDeleteHint ? "停止本轮后可删除" : undefined}
                    onClick={() => {
                      if (!canDelete) return
                      setConfirmMode("delete")
                    }}
                    className={cn(
                      "flex w-full flex-col rounded-lg px-2 py-1.5 text-left text-xs transition-colors",
                      canDelete
                        ? "text-destructive hover:bg-destructive/10"
                        : "cursor-not-allowed text-muted-foreground opacity-60"
                    )}
                  >
                    <span className="flex items-center gap-2">
                      <Trash2 className="size-3.5" aria-hidden="true" />
                      删除任务
                    </span>
                    {showDisabledDeleteHint && (
                      <span className="mt-0.5 pl-5 text-[11px] text-muted-foreground">停止本轮后可删除</span>
                    )}
                  </button>
                )}
              </div>
            )}
          </PopoverContent>
        </Popover>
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
