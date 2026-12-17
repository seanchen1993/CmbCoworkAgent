import { useCallback, useEffect, useMemo, useRef, useState } from "react"
import { CheckCircle2 } from "lucide-react"
import { Button } from "@/components/ui/button"
import { cn } from "@/lib/utils"
import type { BotClient } from "../../../../shared/bots/contracts"
import type { BotBoardPage, BotBoardPendingApproval, BotBoardWorkSummary } from "../../../../shared/bots/work"
import { BOARD_COLUMNS, BOARD_LABELS, formatBoardRelativeTime } from "./board-format"
import type { OpenWorkThread } from "./board-actions"
import { TaskDetailContent } from "./TaskDetailContent"
import { nextBoardQuery, useBoardBots, useBoardRead, useBoardWork } from "./use-task-board"

export interface AttentionPill {
  label: string
  tone: "warning" | "primary"
}

export function attentionWaitingSince(work: Pick<BotBoardWorkSummary, "blockedInfo" | "reviewInfo" | "updatedAt">): number {
  return work.blockedInfo?.sinceAt ?? work.reviewInfo?.sinceAt ?? work.updatedAt
}

export function attentionPillForWork(
  work: Pick<BotBoardWorkSummary, "boardStatus" | "pendingApprovalRequestId" | "blockedInfo" | "featureSnapshot">,
  approvalKind?: BotBoardPendingApproval["kind"]
): AttentionPill {
  if (work.boardStatus === "done" || work.boardStatus === "cancelled")
    return { label: BOARD_LABELS[work.boardStatus], tone: "primary" }
  if (work.pendingApprovalRequestId != null) {
    return approvalKind === "git_commit"
      ? { label: "Git 提交确认", tone: "warning" }
      : { label: "待批准操作", tone: "warning" }
  }
  const featureAttentions = work.featureSnapshot?.attentions ?? []
  if (featureAttentions.some(attention => attention.kind === "question")) {
    return { label: "待回答", tone: "warning" }
  }
  if (featureAttentions.some(attention => attention.kind === "approval")) {
    return approvalKind === "git_commit"
      ? { label: "Git 提交确认", tone: "warning" }
      : { label: "待审批", tone: "warning" }
  }
  if (featureAttentions.some(attention => attention.kind === "human_gate")) {
    return { label: "待门禁", tone: "warning" }
  }
  if (featureAttentions.some(attention => attention.kind === "biz_retry")) {
    return { label: "待重试", tone: "warning" }
  }
  if (work.boardStatus === "blocked") {
    if (work.blockedInfo?.kind === "browser") return { label: "浏览器接管", tone: "warning" }
    if (work.blockedInfo?.kind === "user_input") return { label: "待回答", tone: "warning" }
    return { label: "待处理", tone: "warning" }
  }
  if (featureAttentions.some(attention => attention.kind === "failed")) {
    return { label: "托管失败", tone: "warning" }
  }
  if (work.boardStatus === "in_review") {
    return { label: "待确认成果", tone: "primary" }
  }
  return { label: "待处理", tone: "warning" }
}

export function projectAttentionInboxItems(page: BotBoardPage | undefined): BotBoardWorkSummary[] {
  if (!page) return []
  const byId = new Map<string, BotBoardWorkSummary>()
  for (const status of BOARD_COLUMNS) {
    for (const work of page[status]?.items ?? []) {
      if ((status === "done" || status === "cancelled") && !work.unreadEventId) continue
      if (!byId.has(work.id)) byId.set(work.id, work)
    }
  }
  return [...byId.values()].sort((left, right) => {
    const diff = attentionWaitingSince(left) - attentionWaitingSince(right)
    return diff !== 0 ? diff : left.id.localeCompare(right.id)
  })
}

export function resolveNextInboxSelection(
  items: readonly Pick<BotBoardWorkSummary, "id">[],
  selectedWorkId: string | null,
  previousIds: readonly string[]
): string | null {
  if (!items.length) return null
  if (selectedWorkId && items.some(item => item.id === selectedWorkId)) return selectedWorkId
  if (selectedWorkId) {
    const previousIndex = previousIds.indexOf(selectedWorkId)
    if (previousIndex >= 0) {
      return items[Math.min(previousIndex, items.length - 1)]?.id ?? items[0].id
    }
  }
  return items[0].id
}

export interface TaskAttentionInboxProps {
  client: BotClient
  projectNames?: ReadonlyMap<string, string>
  initialSelectedWorkId?: string | null
  onSelectWork?(workId: string | null): void
  onOpenWorkThread: OpenWorkThread
  onOpenProjectChat?(projectId: string): void
  onOpenAllActive?(): void
}

interface AttentionInboxData {
  items: BotBoardWorkSummary[]
  approvalKinds: Record<string, BotBoardPendingApproval["kind"]>
}

export function TaskAttentionInbox({
  client,
  projectNames,
  initialSelectedWorkId = null,
  onSelectWork,
  onOpenWorkThread,
  onOpenProjectChat,
  onOpenAllActive
}: TaskAttentionInboxProps) {
  const board = client.board
  const [selectedWorkId, setSelectedWorkId] = useState<string | null>(initialSelectedWorkId)
  const [readTarget, setReadTarget] = useState<{ id: string; eventId: number; terminal: boolean }>()
  const [previousIds, setPreviousIds] = useState<string[]>([])
  const detailPaneRef = useRef<HTMLDivElement>(null)

  const readInbox = useMemo(() => {
    if (!board) return null
    return async (signal: AbortSignal): Promise<AttentionInboxData> => {
      const page = await board.query({ scope: "attention" })
      for (const status of BOARD_COLUMNS) {
        const column = page[status]
        while (column.nextCursor && !signal.aborted) {
          const more = await board.query(nextBoardQuery({ scope: "attention" }, status, column.nextCursor))
          column.items.push(...more[status].items)
          column.nextCursor = more[status].nextCursor
        }
      }
      const items = projectAttentionInboxItems(page)
      const approvalKinds: Record<string, BotBoardPendingApproval["kind"]> = {}
      if (board.pendingApproval) {
        const approvalWorks = items.filter(
          item =>
            item.pendingApprovalRequestId != null ||
            item.featureSnapshot?.attentions?.some(attention => attention.kind === "approval")
        )
        if (approvalWorks.length) {
          await Promise.all(
            approvalWorks.map(async item => {
              try {
                const pending = await board.pendingApproval!(item.id)
                if (pending) approvalKinds[item.id] = pending.kind
              } catch {
                // Keep default label if detail lookup fails transiently.
              }
            })
          )
        }
      }
      return { items, approvalKinds }
    }
  }, [board])

  const { value: inboxData, error: listError, refresh: refreshList } = useBoardRead(
    client,
    readInbox,
    "无法读取待处理事项。"
  )

  const items = inboxData?.items ?? []
  const approvalKinds = inboxData?.approvalKinds ?? {}

  // Reading removes a terminal row. Keep its detail open until the user selects another task.
  const activeWorkId = readTarget?.terminal ? readTarget.id : resolveNextInboxSelection(items, selectedWorkId, previousIds)

  useEffect(() => {
    if (inboxData && activeWorkId !== initialSelectedWorkId) onSelectWork?.(activeWorkId)
  }, [inboxData, activeWorkId, initialSelectedWorkId, onSelectWork])

  const detail = useBoardWork(client, activeWorkId)
  const { value: bots } = useBoardBots(client)

  const refreshAll = useCallback(() => {
    refreshList()
    detail.refresh()
  }, [refreshList, detail])

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.defaultPrevented || !(event.metaKey || event.ctrlKey) || event.key !== "Enter") return
      const target = (event.target instanceof HTMLElement ? event.target : document.activeElement) as HTMLElement | null
      if (target?.closest("textarea, input, select, [contenteditable='true'], [contenteditable='']")) return
      if (document.querySelector('[role="dialog"]')) return
      const primary = detailPaneRef.current?.querySelector<HTMLButtonElement>(
        "button[data-board-primary-action]:not(:disabled)"
      )
      if (!primary) return
      event.preventDefault()
      primary.click()
    }
    window.addEventListener("keydown", onKeyDown)
    return () => window.removeEventListener("keydown", onKeyDown)
  }, [])

  const projectNameFor = (work: Pick<BotBoardWorkSummary, "projectId" | "workspace">) =>
    (work.projectId ? projectNames?.get(work.projectId) : undefined) ??
    (work.workspace?.kind === "project" ? work.workspace.projectName : undefined)

  if (!board) {
    return <p className="p-5 text-sm text-muted-foreground">当前 Bot 服务未提供任务看板。</p>
  }

  if (inboxData && items.length === 0 && !listError && !readTarget?.terminal) {
    return (
      <section
        aria-label="待处理收件箱"
        className="flex min-h-0 flex-1 flex-col items-center justify-center gap-3 px-6 py-12 text-center"
      >
        <div className="flex size-12 items-center justify-center rounded-full bg-status-nominal/12 text-status-nominal">
          <CheckCircle2 className="size-6" aria-hidden="true" />
        </div>
        <div className="space-y-1">
          <h3 className="text-base font-semibold text-foreground">所有待处理事项已清空</h3>
          <p className="text-sm text-muted-foreground">
            目前没有需要你审批、确认或回答的任务。
          </p>
        </div>
        {onOpenAllActive && (
          <Button size="sm" variant="outline" className="mt-1 rounded-lg" onClick={onOpenAllActive}>
            查看全部任务
          </Button>
        )}
      </section>
    )
  }

  return (
    <section aria-label="待处理收件箱" className="flex min-h-0 min-w-0 flex-1 bg-background">
      {/* Left Queue Pane */}
      <aside
        aria-label="待处理队列"
        className="flex min-h-0 w-80 shrink-0 flex-col border-r border-border bg-muted/15"
      >
        <div className="flex shrink-0 items-center justify-between gap-2 border-b border-border px-3.5 py-2.5 text-xs text-muted-foreground">
          <span className="font-medium text-foreground">
            待处理 <span className="tabular-nums text-muted-foreground">{items.length}</span>
          </span>
          <span className="text-[11px]" title="选中任务后按 ⌘Enter / Ctrl+Enter 执行主确认动作">
            ⌘↵ 快捷确认
          </span>
        </div>

        {listError && (
          <div role="alert" className="flex items-center gap-2 border-b border-border px-3.5 py-2 text-xs text-destructive">
            <span className="min-w-0 flex-1 truncate">{listError}</span>
            <Button size="sm" variant="outline" className="h-6 px-2 text-xs" onClick={refreshList}>
              重试
            </Button>
          </div>
        )}

        {!inboxData && !listError ? (
          <p role="status" className="p-4 text-xs text-muted-foreground">
            正在读取待处理事项…
          </p>
        ) : (
          <div role="listbox" aria-label="收件箱待处理列表" className="min-h-0 flex-1 overflow-y-auto p-1.5 space-y-0.5">
            {items.map(work => {
              const selected = work.id === activeWorkId
              const pill = attentionPillForWork(work, approvalKinds[work.id])
              const projectName = projectNameFor(work)
              const waitingTime = formatBoardRelativeTime(attentionWaitingSince(work))
              return (
                <button
                  key={work.id}
                  type="button"
                  role="option"
                  aria-selected={selected}
                  onClick={() => {
                    setReadTarget(work.unreadEventId ? {
                      id: work.id, eventId: work.unreadEventId,
                      terminal: work.boardStatus === "done" || work.boardStatus === "cancelled"
                    } : undefined)
                    setPreviousIds(items.map(item => item.id))
                    setSelectedWorkId(work.id)
                  }}
                  className={cn(
                    "group relative flex w-full flex-col gap-1.5 rounded-lg px-3 py-2.5 text-left transition-colors",
                    selected
                      ? "bg-accent text-foreground shadow-2xs"
                      : "text-foreground/90 hover:bg-muted/60"
                  )}
                >
                  {selected && (
                    <span
                      aria-hidden="true"
                      className="absolute inset-y-2 left-0 w-0.5 rounded-full bg-primary"
                    />
                  )}
                  {/* Line 1: title + compact waiting time */}
                  <div className="flex items-center justify-between gap-2">
                    {work.unreadEventId && <span aria-label="未读" className="size-2 shrink-0 rounded-full bg-primary" />}
                    <span className="min-w-0 flex-1 truncate text-sm font-medium leading-snug">
                      {work.title}
                    </span>
                    <span className="shrink-0 text-[11px] tabular-nums text-muted-foreground">
                      {waitingTime}
                    </span>
                  </div>
                  {/* Line 2: taskKey (+ projectName) + single concise attention pill */}
                  <div className="flex items-center justify-between gap-2">
                    <span className="min-w-0 flex-1 truncate text-xs text-muted-foreground">
                      <span className="tabular-nums">{work.taskKey}</span>
                      {projectName ? ` · ${projectName}` : ""}
                    </span>
                    <span
                      className={cn(
                        "shrink-0 rounded-full border px-2 py-0.5 text-[11px] font-medium leading-none",
                        pill.tone === "primary"
                          ? "border-primary/25 bg-primary/10 text-primary"
                          : "border-status-warning/35 bg-status-warning/10 text-status-warning"
                      )}
                    >
                      {pill.label}
                    </span>
                  </div>
                </button>
              )
            })}
          </div>
        )}
      </aside>

      {/* Right Detail Pane (reusing TaskDetailContent directly) */}
      <div ref={detailPaneRef} className="flex min-h-0 min-w-0 flex-1 flex-col bg-background">
        {detail.error && (
          <div role="alert" className="flex items-center gap-2 border-b border-border px-5 py-3 text-sm text-destructive">
            <span className="flex-1">{detail.error}</span>
            <Button size="sm" variant="outline" onClick={refreshAll}>
              重试
            </Button>
          </div>
        )}
        {detail.value ? (
          <TaskDetailContent
            key={detail.value.id}
            client={client}
            work={detail.value}
            bot={bots?.find(bot => bot.id === detail.value?.botId)}
            projectName={projectNameFor(detail.value)}
            inDialog={false}
            readEventId={!detail.error && readTarget?.id === detail.value.id ? readTarget.eventId : undefined}
            onChanged={refreshAll}
            onResolved={refreshAll}
            onDeleted={refreshAll}
            onOpenWorkThread={(work, target) => {
              if (target === "parent" && work.projectId && onOpenProjectChat) onOpenProjectChat(work.projectId)
              else onOpenWorkThread(work, target)
            }}
          />
        ) : activeWorkId && !detail.error ? (
          <div className="flex flex-1 items-center justify-center p-6">
            <p role="status" className="text-sm text-muted-foreground">
              正在读取任务详情…
            </p>
          </div>
        ) : null}
      </div>
    </section>
  )
}
