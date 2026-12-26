import { lazy, Suspense, useEffect, useMemo, useRef, useState } from "react"
import { Bot, ChevronDown, ChevronRight, Plus, Search, Settings2 } from "lucide-react"
import { toast } from "sonner"
import { Button } from "@/components/ui/button"
import { Input } from "@/components/ui/input"
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover"
import { Switch } from "@/components/ui/switch"
import { cn } from "@/lib/utils"
import { botErrorMessage } from "@/lib/bot-error-message"
import type { BotClient } from "../../../../shared/bots/contracts"
import type { BotBoardScope, BotBoardWorkSummary, BotWorkBoardStatus } from "../../../../shared/bots/work"
import { ACTIVE_BOARD_COLUMNS, BOARD_COLUMNS, BOARD_LABELS, boardStatusTargets } from "./board-format"
import { TaskCard } from "./TaskCard"
import {
  boardCreationState,
  boardOperation,
  boardMoveAction,
  type BoardMovePrompt,
  completeAgedBoardWorks,
  EMPTY_BOARD_PREFERENCES,
  splitBoardColumn,
  type BoardPreferences,
  type OpenWorkThread
} from "./board-actions"
import { useBoardBots, useProjectBotConfig, useTaskBoard } from "./use-task-board"

const TaskCreateDialog = lazy(() => import("./TaskCreateDialog").then(module => ({ default: module.TaskCreateDialog })))
const TaskDetailDrawer = lazy(() => import("./TaskDetailDrawer").then(module => ({ default: module.TaskDetailDrawer })))

export function ProjectTaskBoard({
  scope, projectId, client, embedded = false, onOpenWorkThread, onOpenProjectChat, onRequestBindBot,
  preferences = EMPTY_BOARD_PREFERENCES, onPreferencesChange, deletedProject = false, hideViewSettings = false
}: {
  embedded?: boolean
  scope: BotBoardScope
  projectId?: string
  client: BotClient
  onOpenWorkThread: OpenWorkThread
  onOpenProjectChat?: (projectId: string) => void
  onRequestBindBot?: (projectId: string) => void
  preferences?: BoardPreferences
  onPreferencesChange?: (patch: Partial<BoardPreferences>) => void
  deletedProject?: boolean
  hideViewSettings?: boolean
}) {
  const [localPreferences, setLocalPreferences] = useState(preferences)
  const { search, hideChatOrigin, selectedWorkId, showClosedColumns = false } = onPreferencesChange ? preferences : localPreferences
  const update = (patch: Partial<BoardPreferences>) => {
    if (onPreferencesChange) onPreferencesChange(patch)
    else setLocalPreferences(current => ({ ...current, ...patch }))
  }
  const { value: bots, error: botsError, refresh: refreshBots } = useBoardBots(client)
  const botById = useMemo(() => new Map(bots?.map(bot => [bot.id, bot] as const)), [bots])
  const config = useProjectBotConfig(client, deletedProject ? undefined : projectId)
  const [settledSearch, setSettledSearch] = useState(search)
  useEffect(() => {
    const timer = setTimeout(() => setSettledSearch(search), search.trim() ? 250 : 0)
    return () => clearTimeout(timer)
  }, [search])
  const query = useTaskBoard(client, scope, projectId, search.trim() ? settledSearch : "", hideChatOrigin, selectedWorkId)
  const { page, error, loadMore, loadingMore, filtersPending, appliedHideChatOrigin, detail } = query
  const [creating, setCreating] = useState(false)
  const [showAged, setShowAged] = useState(false)
  const [batching, setBatching] = useState(false)
  const [dragged, setDragged] = useState<BotBoardWorkSummary | null>(null)
  const [movePrompt, setMovePrompt] = useState<{ id: string; prompt: BoardMovePrompt }>()
  const [starting, setStarting] = useState(false)
  const [mutatingCardId, setMutatingCardId] = useState<string | null>(null)
  const inFlightDeleteIdsRef = useRef<Set<string>>(new Set())
  const hiddenDeletedIdsRef = useRef<Set<string>>(new Set())
  const [hiddenDeletedIds, setHiddenDeletedIds] = useState<ReadonlySet<string>>(() => new Set())
  const board = client.board
  const creation = boardCreationState(projectId, config.value, deletedProject)
  const refresh = () => {
    query.refresh()
    detail.refresh()
  }
  const start = async (work: BotBoardWorkSummary) => {
    if (!board || starting || work.boardStatus !== "todo") return
    setStarting(true)
    try {
      await board.start(boardOperation(work))
    } catch (cause) {
      toast.error(botErrorMessage(cause, "无法启动任务。"))
    } finally {
      setStarting(false)
      refresh()
    }
  }
  const move = async (work: BotBoardWorkSummary, target: BotWorkBoardStatus) => {
    const action = boardMoveAction(work, target)
    if (!board || !action || mutatingCardId || deletedProject) return
    const prompt = target === "done" && work.nextWakeupAt != null ? "finish" : action
    if (prompt === "cancel" || prompt === "block" || prompt === "revise" || prompt === "finish") {
      setMovePrompt({ id: work.id, prompt })
      update({ selectedWorkId: work.id })
      return
    }
    setMutatingCardId(work.id)
    try {
      const input = boardOperation(work)
      if (action === "review" || action === "unblock")
        await board.correctStatus({ ...input, status: action === "review" ? "in_review" : "in_progress" })
      else if (action !== "cancel" && action !== "block" && action !== "revise") await board[action](input)
    } catch (cause) {
      toast.error(botErrorMessage(cause, "无法更新任务状态。"))
    } finally {
      setMutatingCardId(null)
      refresh()
    }
  }
  const completeAged = async (aged: BotBoardWorkSummary[]) => {
    if (!board || batching || !aged.length) return
    setBatching(true)
    try {
      const result = await completeAgedBoardWorks(board, aged)
      toast.success(`已完成 ${result.completed} 个任务${result.skipped ? `，跳过 ${result.skipped} 个任务` : ""}`)
    } catch (cause) {
      toast.error(botErrorMessage(cause, "批量标记完成失败，请核对任务状态。"))
    } finally {
      setBatching(false)
      refresh()
    }
  }
  const cancelCard = async (work: BotBoardWorkSummary) => {
    if (!board || mutatingCardId) return
    setMutatingCardId(work.id)
    try {
      await board.cancel(boardOperation(work))
    } catch (cause) {
      toast.error(botErrorMessage(cause, "无法取消任务。"))
    } finally {
      setMutatingCardId(null)
      refresh()
    }
  }
  useEffect(() => {
    if (!page || !hiddenDeletedIdsRef.current.size) return
    const presentIds = new Set<string>()
    for (const status of BOARD_COLUMNS) {
      for (const item of page[status].items) presentIds.add(item.id)
    }
    let changed = false
    for (const id of [...hiddenDeletedIdsRef.current]) {
      if (!inFlightDeleteIdsRef.current.has(id) && !presentIds.has(id)) {
        hiddenDeletedIdsRef.current.delete(id)
        changed = true
      }
    }
    if (changed) setHiddenDeletedIds(new Set(hiddenDeletedIdsRef.current))
  }, [page])
  const deleteCard = async (work: BotBoardWorkSummary) => {
    if (!board?.delete || hiddenDeletedIdsRef.current.has(work.id)) return
    inFlightDeleteIdsRef.current.add(work.id)
    hiddenDeletedIdsRef.current.add(work.id)
    setHiddenDeletedIds(new Set(hiddenDeletedIdsRef.current))
    if (selectedWorkId === work.id) update({ selectedWorkId: null })
    try {
      await board.delete(boardOperation(work))
      inFlightDeleteIdsRef.current.delete(work.id)
      refresh()
    } catch (cause) {
      inFlightDeleteIdsRef.current.delete(work.id)
      hiddenDeletedIdsRef.current.delete(work.id)
      setHiddenDeletedIds(new Set(hiddenDeletedIdsRef.current))
      toast.error(botErrorMessage(cause, "无法删除任务。"))
      refresh()
    }
  }
  const renderCard = (work: BotBoardWorkSummary) => (
    <TaskCard key={work.id} work={work} bot={botById.get(work.botId)}
      busy={mutatingCardId === work.id}
      onOpen={() => update({ selectedWorkId: work.id })}
      onQuickStart={work.boardStatus === "todo" && !deletedProject && !starting ? () => void start(work) : undefined}
      onCancel={board && !deletedProject ? () => void cancelCard(work) : undefined}
      onDelete={board?.delete ? () => void deleteCard(work) : undefined}
      onDragStart={!deletedProject && !mutatingCardId && !starting && boardStatusTargets(work).length ? event => {
        event.dataTransfer.effectAllowed = "move"
        event.dataTransfer.setData("application/x-cmb-board-task", work.id)
        setDragged(work)
      } : undefined} onDragEnd={() => setDragged(null)} />
  )
  const closedCount = (page?.done.items.length ?? 0) + (page?.cancelled.items.length ?? 0)
  const closedHasMore = Boolean(page?.done.nextCursor || page?.cancelled.nextCursor)
  const columns = showClosedColumns ? BOARD_COLUMNS : ACTIVE_BOARD_COLUMNS

  if (!board) return <p className="p-5 text-sm text-muted-foreground">当前 Bot 服务未提供任务看板。</p>
  return (
    <section aria-label="任务看板" className={cn("flex min-h-0 min-w-0 flex-1 flex-col", !embedded && "bg-background")}>
      <div className={cn("flex shrink-0 flex-wrap items-center gap-3 px-4 py-3", !embedded && "border-b border-border")}>
        <div className="relative min-w-32 flex-1 sm:max-w-60">
          <Search aria-hidden="true" className="pointer-events-none absolute left-2.5 top-2.5 size-4 text-muted-foreground" />
          <Input className="h-9 pl-8" aria-label="搜索任务" placeholder="搜索任务" value={search} maxLength={160}
            onChange={event => update({ search: event.target.value })} />
        </div>
        <label className="inline-flex cursor-pointer items-center gap-2 text-sm">
          <Switch checked={hideChatOrigin} onCheckedChange={checked => update({ hideChatOrigin: checked })} />
          隐藏聊天交办
        </label>
        {embedded ? (
          <label className="inline-flex cursor-pointer items-center gap-2 text-sm">
            <Switch checked={showClosedColumns} onCheckedChange={checked => update({ showClosedColumns: checked })} />
            显示已完成和已取消的任务
          </label>
        ) : !hideViewSettings && (
          <Popover>
            <PopoverTrigger asChild>
              <Button type="button" size="icon" variant="ghost" className="size-8 text-muted-foreground hover:text-foreground" aria-label="视图设置" title="视图设置">
                <Settings2 className="size-4" aria-hidden="true" />
              </Button>
            </PopoverTrigger>
            <PopoverContent align="start" className="w-60 rounded-xl p-1.5" aria-label="视图设置">
              <p className="px-2 py-1 text-xs font-medium text-muted-foreground">任务列表</p>
              <label className="flex cursor-pointer items-center justify-between gap-2 rounded-lg px-2 py-1.5 text-xs text-foreground transition-colors hover:bg-muted">
                <span>
                  显示已完成/已取消任务
                  {closedCount > 0 && <span className="ml-1 tabular-nums text-muted-foreground">({closedCount}{closedHasMore ? "+" : ""})</span>}
                </span>
                <Switch checked={showClosedColumns} onCheckedChange={checked => update({ showClosedColumns: checked })} />
              </label>
            </PopoverContent>
          </Popover>
        )}
        <Button className="ml-auto" size="sm" variant={embedded ? "outline" : "default"} disabled={creation !== "ready"} onClick={() => setCreating(true)}>
          <Plus className="size-4" />新建任务
        </Button>
      </div>
      {creation === "bind" && projectId && onRequestBindBot && (
        <div className="mx-4 mt-3 flex flex-wrap items-center gap-3 rounded-lg border border-dashed border-border bg-muted/25 p-3">
          <Bot aria-hidden="true" className="size-5 text-muted-foreground" />
          <p className="flex-1 text-sm">先选一个负责 Bot，即可创建项目任务。</p>
          <Button size="sm" variant="outline" onClick={() => onRequestBindBot(projectId)}>绑定负责 Bot</Button>
        </div>
      )}
      {config.error && <div role="alert" className="flex items-center gap-2 px-4 pt-3 text-sm text-destructive">
        {config.error}<Button size="sm" variant="outline" onClick={config.refresh}>重试</Button>
      </div>}
      {error && <div role="alert" className="flex items-center gap-2 px-4 pt-3 text-sm text-destructive">
        {error}<Button size="sm" variant="outline" onClick={query.refresh}>重试</Button>
      </div>}
      {!page && !error && <p role="status" className="px-4 pt-3 text-sm text-muted-foreground">正在读取任务…</p>}
      <div className={cn("flex min-h-0 flex-1 gap-3 overflow-x-auto px-4 pb-3", !embedded && "pt-3")}>
        {columns.map(status => {
          const column = page?.[status]
          const items = hiddenDeletedIds.size
            ? (column?.items ?? []).filter(item => !hiddenDeletedIds.has(item.id))
            : (column?.items ?? [])
          const { visible, aged } = splitBoardColumn(items, appliedHideChatOrigin)
          const acceptsDrag = dragged !== null && boardStatusTargets(dragged).includes(status)
          return (
            <section key={status} aria-label={BOARD_LABELS[status]}
              className={cn(
                "flex min-w-60 flex-1 flex-col rounded-xl border border-border bg-muted/30",
                showClosedColumns && "min-w-56",
                embedded && "min-w-[210px] bg-muted/50",
                acceptsDrag && "border-primary bg-primary/5"
              )}
              onDragOver={acceptsDrag ? event => {
                event.preventDefault()
                event.dataTransfer.dropEffect = "move"
              } : undefined}
              onDrop={acceptsDrag ? event => {
                event.preventDefault()
                if (event.dataTransfer.getData("application/x-cmb-board-task") === dragged.id) void move(dragged, status)
                setDragged(null)
              } : undefined}>
              <div className="flex shrink-0 items-center gap-2 px-3 py-2.5">
                {embedded && <span aria-hidden="true" className={cn("size-2 rounded-full", {
                  todo: "bg-muted-foreground/60", in_progress: "bg-status-info", in_review: "bg-status-warning",
                  blocked: "bg-destructive", done: "bg-status-nominal", cancelled: "bg-muted-foreground/60"
                }[status])} />}
                <h3 className="text-sm font-semibold">{BOARD_LABELS[status]}</h3>
                {column && <span className="text-xs tabular-nums text-muted-foreground">{visible.length + aged.length}{column.nextCursor ? "+" : ""}</span>}
              </div>
              <div className="min-h-0 flex-1 space-y-2 overflow-y-auto px-2 pb-2">
                {visible.map(renderCard)}
                {aged.length > 0 && <div className="space-y-2 rounded-lg border border-border p-2">
                  <button type="button" aria-expanded={showAged} onClick={() => setShowAged(value => !value)}
                    className="flex w-full items-center gap-1 text-left text-xs font-medium text-muted-foreground hover:text-foreground">
                    {showAged ? <ChevronDown className="size-4" /> : <ChevronRight className="size-4" />}
                    7 天无活动 · {aged.length}
                  </button>
                  {showAged && aged.map(renderCard)}
                  <Button size="sm" variant="ghost" className="w-full text-xs" disabled={batching}
                    onClick={() => void completeAged(aged)}>{batching ? "正在标记完成…" : "批量标记完成"}</Button>
                </div>}
                {column?.nextCursor && <Button size="sm" variant="ghost" className="w-full text-xs"
                  disabled={loadingMore !== null || filtersPending} onClick={() => loadMore(status)}>
                  {loadingMore === status ? "加载中…" : "加载更多"}
                </Button>}
              </div>
            </section>
          )
        })}
      </div>
      <Suspense fallback={null}>
        {creating && creation === "ready" && <TaskCreateDialog key={projectId} client={client} projectId={projectId}
          projectBot={projectId && config.value ? botById.get(config.value.defaultBotId) : undefined}
          bots={bots} botsError={botsError} refreshBots={refreshBots} onClose={() => setCreating(false)}
          onCreate={async input => {
            await board.createDraft(input)
            query.refresh()
          }} />}
        {selectedWorkId && <TaskDetailDrawer client={client} work={detail.value} error={detail.error}
          bot={detail.value && botById.get(detail.value.botId)}
          initialPrompt={movePrompt?.id === selectedWorkId ? movePrompt.prompt : undefined}
          onClose={() => { setMovePrompt(undefined); update({ selectedWorkId: null }) }} onChanged={refresh}
          onOpenWorkThread={(work, target) => {
            if (target === "parent" && work.projectId && onOpenProjectChat) onOpenProjectChat(work.projectId)
            else onOpenWorkThread(work, target)
          }} />}
      </Suspense>
    </section>
  )
}
