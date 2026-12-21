import { ModelSwitcher } from "@/components/chat/ModelSwitcher"
import { BotExecutionDetailsToggle } from "./BotExecutionDetailsToggle"
import { Dialog, DialogContent, DialogHeader, DialogTitle, DialogFooter } from "@/components/ui/dialog"
import { Button } from "@/components/ui/button"
import { resolveBotWorkStatus } from "@/lib/bot/work-status"
import { BotWorkStatus } from "./BotWorkStatus"
import { useRef, useState, type ReactNode } from "react"
import { ArrowUpRight, Check, MoreHorizontal, Pencil, RotateCcw } from "lucide-react"
import { useThreadContext } from "@/lib/thread-context"
import { canOpenBotWorkInChat, openBotWorkThreadChat, resolveBotWorkThreadForNavigation } from "@/lib/bot/work-thread-summary"
import { botErrorMessage } from "@/lib/bot-error-message"
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover"
import type { BotClient } from "../../../../shared/bots/contracts"
import type { BotWorkItem } from "../../../../shared/bots/work"
import type { useBotWorks } from "./use-bot-works"

/** One place for task navigation and lifecycle; the side panel remains a directory. */
export function BotWorkHeader({
  client,
  work,
  controller,
  captureWorkNavigation,
  disabled
}: {
  client: BotClient
  work: BotWorkItem
  controller: ReturnType<typeof useBotWorks>
  captureWorkNavigation?(): () => boolean
  disabled: boolean
}) {
  const threadContext = useThreadContext()
  const [saving, setSaving] = useState(false)
  const [menuOpen, setMenuOpen] = useState(false)
  const [rename, setRename] = useState<{ title: string; version: number } | null>(null)
  const resume = work.state === "completed" || work.dispatchStopped
  const actionLabel = resume ? "继续处理" : "确认完成"
  const ActionIcon = resume ? RotateCcw : Check
  const saveName = async () => {
    if (!rename || !client.board || saving || !rename.title.trim()) return
    setSaving(true)
    setError(undefined)
    try {
      await client.board.updateMeta({ workId: work.id, expectedVersion: rename.version,
        operationId: crypto.randomUUID(), meta: { title: rename.title.trim() } })
      if (current()) {
        setRename(null)
        await controller.refresh()
      }
    } catch (cause) {
      if (current()) setError(botErrorMessage(cause))
    } finally { setSaving(false) }
  }
  const [error, setError] = useState<string>()
  const operation = useRef<{ fingerprint: string; id: string } | undefined>(undefined)
  const busy =
    ["running", "queued", "waiting_user"].includes(work.executionState ?? "") ||
    ["checking", "executing", "waiting"].includes(work.resultReviewState ?? "") ||
    Boolean(work.pendingApprovalRequestId) ||
    work.backgroundBusy ||
    work.pendingPeers > 0 ||
    work.execution?.runActive === true ||
    Boolean(work.execution && Object.values(work.execution.background).some(Boolean))
  const confirm = work.boardStatus === "in_review" && !resume && !busy
  const entrance = controller.current.current.audience
  const current = () =>
    controller.current.current.botId === work.botId &&
    controller.current.current.selectedId === work.id &&
    controller.current.current.audience === entrance
  const openConversation = async () => {
    if (saving || !client.conversations) return
    const isNavigationCurrent = captureWorkNavigation?.()
    const isCurrent = () => current() && isNavigationCurrent?.() !== false
    setMenuOpen(false)
    setSaving(true)
    setError(undefined)
    try {
      const threadId = await resolveBotWorkThreadForNavigation(client, work, isCurrent)
      if (threadId && isCurrent()) await openBotWorkThreadChat(threadContext, threadId)
    } catch (cause) {
      if (isCurrent()) setError(botErrorMessage(cause))
    } finally {
      setSaving(false)
    }
  }
  const apply = async () => {
    if (saving || work.boardStatus === "cancelled") return
    setMenuOpen(false)
    setSaving(true)
    setError(undefined)
    try {
      const action = resume ? "continue" : "complete"
      const fingerprint = JSON.stringify([work.id, work.version, action])
      if (operation.current?.fingerprint !== fingerprint)
        operation.current = { fingerprint, id: crypto.randomUUID() }
      await client.works!.lifecycle({
        botId: work.botId,
        workId: work.id,
        expectedVersion: work.version,
        action,
        operationId: operation.current.id
      })
      operation.current = undefined
      if (current()) await controller.refresh()
    } catch (cause) {
      if (current()) setError(botErrorMessage(cause))
    } finally {
      setSaving(false)
    }
  }
  const canChange = !work.featureSlug && (resume || work.boardStatus !== "blocked") && work.boardStatus !== "todo" &&
    work.boardStatus !== "cancelled" && !disabled && !saving && !busy && work.conversation?.state !== "detached"
  const renderMoreMenu = (modelPicker?: ReactNode) => (
    <Popover open={menuOpen} onOpenChange={setMenuOpen}>
      <PopoverTrigger asChild>
        <button className="bot-icon-button" aria-label="任务更多操作">
          <MoreHorizontal size={17} />
        </button>
      </PopoverTrigger>
      <PopoverContent align="end" data-bot-popup className="bot-workspace-menu rounded-xl">
        {modelPicker}
        <BotExecutionDetailsToggle hostId={client.hostId} menu onToggle={() => setMenuOpen(false)} />
        {client.board && !work.featureSlug && !work.deletionPending && !disabled && work.conversation?.state !== "detached" &&
          <button className="flex w-full items-center gap-2 rounded-md px-2 py-2 text-left text-sm hover:bg-accent"
            onClick={() => { setMenuOpen(false); setError(undefined); setRename({ title: work.title, version: work.version }) }}>
            <Pencil size={14} /> 重命名
          </button>}
        {canOpenBotWorkInChat(client, work) && (
          <button
            className="flex w-full items-center gap-2 rounded-md p-2 text-left text-sm hover:bg-accent disabled:opacity-40"
            disabled={saving}
            onClick={() => void openConversation()}
          >
            <ArrowUpRight size={14} />
            在对话模式打开
          </button>
        )}
        {!work.featureSlug && work.boardStatus !== "cancelled" && !resume && work.boardStatus !== "in_review" && (
          <button
            className="flex w-full items-center gap-2 rounded-md p-2 text-left text-sm hover:bg-accent disabled:opacity-40"
            disabled={!canChange}
            onClick={() => void apply()}
          >
            <Check size={14} />
            完成任务
          </button>
        )}
        {work.source && !work.source.personal &&
          <p className="px-2 py-1.5 text-xs text-muted-foreground">回复和结果将发回原群。</p>}
      </PopoverContent>
    </Popover>
  )
  return (
    <div className="bot-task-toolbar">
      <div className="bot-task-toolbar-row">
        {!work.featureSlug && (resume || confirm) && work.boardStatus !== "cancelled" ? (
          <button type="button" className="bot-task-finish" disabled={!canChange} onClick={() => void apply()}
            title={actionLabel} aria-label={actionLabel}>
            <ActionIcon size={16} aria-hidden="true" />
            <span>{actionLabel}</span>
          </button>
        ) : (
          <span className={work.boardStatus === "in_progress" ? "sr-only" : undefined}>
            <BotWorkStatus status={resolveBotWorkStatus(work)} />
          </span>
        )}
        {work.conversation?.state === "bound" ? (
          <ModelSwitcher
            threadId={work.threadId}
            variant="menu"
            onSelect={() => setMenuOpen(false)}
          >
            {renderMoreMenu}
          </ModelSwitcher>
        ) : (
          renderMoreMenu()
        )}
      </div>
      <Dialog open={!!rename} onOpenChange={open => { if (!open && !saving) { setRename(null); setError(undefined) } }}>
        {rename && <DialogContent className="sm:max-w-sm" aria-describedby={undefined}>
          <DialogHeader><DialogTitle>重命名任务</DialogTitle></DialogHeader>
          <form className="grid gap-4" onSubmit={e => { e.preventDefault(); void saveName() }}>
            <input autoFocus aria-label="任务名称" maxLength={160} value={rename.title}
              className="min-w-0 rounded-xl border bg-background px-3 py-2" disabled={saving}
              onChange={e => setRename({ ...rename, title: e.target.value })} />
            {error && <p role="alert" className="text-sm text-destructive">{error}</p>}
            <DialogFooter><Button type="submit" size="sm" disabled={saving || !rename.title.trim()}>保存</Button></DialogFooter>
          </form>
        </DialogContent>}
      </Dialog>
      {!rename && error && (
        <p role="alert" className="text-xs text-destructive">
          {error}
        </p>
      )}
    </div>
  )
}
