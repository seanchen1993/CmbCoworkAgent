import "../bots/bots.css"
import { useCallback, useRef, useState } from "react"
import * as DialogPrimitive from "@radix-ui/react-dialog"
import { MessageSquare, Pencil, X } from "lucide-react"
import { Badge } from "@/components/ui/badge"
import { Button } from "@/components/ui/button"
import { Switch } from "@/components/ui/switch"
import { Dialog, DialogDescription, DialogOverlay, DialogPortal, DialogTitle } from "@/components/ui/dialog"
import { Input } from "@/components/ui/input"
import { MarkdownPreview } from "@/components/ui/MarkdownPreview/MarkdownPreview"
import { UserInputRequestDialog } from "@/components/chat/UserInputRequestDialog"
import type { UserInputResponse } from "@/types"
import { botErrorMessage } from "@/lib/bot-error-message"
import { splitBotInlineReasoning } from "@/lib/bot-inline-reasoning"
import type { BotClient } from "../../../../shared/bots/contracts"
import { botWorkBrowserScope, type BotBoardWorkItem } from "../../../../shared/bots/work"
import { BotBrowserHelpCard } from "../bots/BotBrowserHelpCard"
import { BOARD_LABELS, ORIGIN_LABELS, formatBoardTime, hasUnfinishedBoardExecution, projectBoardCard } from "./board-format"
import { answerBoardQuestion, boardOperation, openBoardExecution, readBoardQuestion, type OpenWorkThread } from "./board-actions"
import { useBoardRead, useProjectBotConfig } from "./use-task-board"
import { TaskProgressComments } from "./TaskProgressComments"
import { TaskFeatureSection } from "./TaskFeatureSection"
import { TaskWakeupSection } from "./TaskWakeupSection"

function TaskDelivery({ conclusion }: { conclusion: NonNullable<BotBoardWorkItem["resultConclusion"]> }) {
  const [expanded, setExpanded] = useState(false)
  const body = splitBotInlineReasoning(conclusion.detail ?? conclusion.summary).body
  const lines = body.split("\n")
  const long = body.length > 800 || lines.length > 12
  const content = long && !expanded ? `${lines.slice(0, 12).join("\n").slice(0, 800)}\n\n…` : body
  return (
    <section className="space-y-2 border-t border-border pt-4">
      <h3 className="text-sm font-semibold">交付成果</h3>
      {conclusion.unavailableDependency && conclusion.detail &&
        <p className="text-sm text-status-warning">成果所需的服务当前不可用。</p>}
      <MarkdownPreview content={content} showHeader={false} showModeToggle={false} botDelivery
        className="[&_.markdown-preview]:p-0" />
      {long && <Button type="button" variant="ghost" size="sm" aria-expanded={expanded}
        onClick={() => setExpanded(value => !value)}>{expanded ? "收起" : "展开全文"}</Button>}
    </section>
  )
}

function TaskDetails({ client, work, onOpenWorkThread, onChanged, onOpenBoardWork }: {
  client: BotClient
  work: BotBoardWorkItem
  onOpenWorkThread: OpenWorkThread
  onChanged(): void
  onOpenBoardWork?(workId: string): void
}) {
  const [titleDraft, setTitleDraft] = useState<string | null>(null)
  const [goalDraft, setGoalDraft] = useState<string | null>(null)
  const commentInput = useRef<HTMLTextAreaElement>(null)
  const [confirmCancel, setConfirmCancel] = useState(false)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState("")
  const [activeFeatureWorkId, setActiveFeatureWorkId] = useState<string>()
  const [answering, setAnswering] = useState(false)
  const [answeredRequestId, setAnsweredRequestId] = useState<string>()
  const [questionSendError, setQuestionSendError] = useState<{ requestId: string; message: string }>()
  const board = client.board
  const status = work.boardStatus
  const { value: projectConfig } = useProjectBotConfig(client, work.projectId ?? undefined)
  const spaceImConfigured = Boolean(work.projectId && projectConfig?.imChannels?.some(
    channel => channel.syncEnabled && channel.state === "active"))
  const blocked = status === "blocked" ? work.blockedInfo : null
  const waitingForQuestion = blocked?.kind === "user_input"
  const blockedRequestId = waitingForQuestion ? blocked.requestId : undefined
  const { id: workId, botId } = work
  const readQuestion = useCallback(() => readBoardQuestion(client, workId, botId, blockedRequestId),
    [client, workId, botId, blockedRequestId])
  const { value: pendingQuestion, error: questionReadError, refresh: refreshQuestion } = useBoardRead(
    client, status === "in_progress" || waitingForQuestion ? readQuestion : null, "无法读取待回答的问题。"
  )
  const question = !questionReadError && pendingQuestion?.request.requestId !== answeredRequestId ? pendingQuestion ?? null : null
  const sendError = questionSendError?.requestId === question?.request.requestId ? questionSendError?.message : undefined
  const answerQuestion = async (response: UserInputResponse) => {
    if (!question || answering || response.requestId !== question.request.requestId)
      throw new Error("问题已处理或已失效，请核对原任务。")
    setAnswering(true)
    setQuestionSendError(undefined)
    try {
      await answerBoardQuestion(client, work, question.taskId, response)
      setAnsweredRequestId(response.requestId)
    } finally {
      setAnswering(false)
      refreshQuestion()
    }
  }
  const pending = hasUnfinishedBoardExecution(work)
  const { subtitle } = projectBoardCard(work)
  const run = async (action: () => Promise<unknown>, done?: () => void) => {
    if (busy) return
    setBusy(true)
    setError("")
    setActiveFeatureWorkId(undefined)
    try {
      await action()
      done?.()
    } catch (cause) {
      setError(botErrorMessage(cause, "操作未完成，请重试。"))
    } finally {
      onChanged()
      setBusy(false)
    }
  }
  const act = (action: "start" | "complete" | "acceptReview" | "cancel" | "reopen") => {
    if (board) void run(async () => {
      try {
        return await board[action](boardOperation(work))
      } catch (cause) {
        if (action === "reopen" && work.projectId && work.featureSlug) {
          const features = await board.listImportableFeatures(work.projectId).catch(() => [])
          const active = features.find(feature => feature.slug === work.featureSlug)?.activeWorkId
          if (active && active !== work.id) setActiveFeatureWorkId(active)
        }
        throw cause
      }
    }, () => setConfirmCancel(false))
  }

  return (
    <>
      <div className="flex flex-wrap items-center gap-2">
        <Badge variant="secondary">{BOARD_LABELS[status]}</Badge>
        <Badge variant="outline">{ORIGIN_LABELS[work.taskOriginKind]}</Badge>
        <span className="ml-auto text-xs tabular-nums text-muted-foreground">{work.taskKey}</span>
      </div>
      {titleDraft !== null && status !== "cancelled" ? (
        <form className="flex flex-wrap items-center gap-2" onSubmit={event => {
          event.preventDefault()
          const title = titleDraft.trim()
          if (board && title)
            void run(() => board.updateMeta({ ...boardOperation(work), meta: { title } }), () => setTitleDraft(null))
        }}>
          <DialogTitle className="sr-only">{work.title}</DialogTitle>
          <Input className="min-w-36 flex-1" aria-label="任务标题" autoFocus maxLength={160}
            value={titleDraft} onChange={event => setTitleDraft(event.target.value)} disabled={busy} />
          <Button type="submit" size="sm" disabled={busy || !titleDraft.trim()}>保存</Button>
          <Button type="button" size="sm" variant="ghost" disabled={busy} onClick={() => setTitleDraft(null)}>取消</Button>
        </form>
      ) : (
        <div className="flex items-start gap-2">
          <DialogTitle className="min-w-0 break-words text-xl leading-snug">{work.title}</DialogTitle>
          {status !== "cancelled" && <Button type="button" size="icon" variant="ghost"
            className="size-7 shrink-0" aria-label="编辑标题" title="编辑标题" disabled={busy || !board}
            onClick={() => setTitleDraft(work.title)}><Pencil className="size-4" /></Button>}
        </div>
      )}
      <span title={work.threadInitialized ? undefined : "启动后可查看执行对话"} className="self-start">
        <Button size="sm" variant="outline" disabled={!work.threadInitialized}
          onClick={() => openBoardExecution(work, onOpenWorkThread)}>
          <MessageSquare className="size-4" />查看执行对话
        </Button>
      </span>
      {!work.threadInitialized && status === "todo" && <p className="text-xs text-muted-foreground">启动后可查看执行对话</p>}

      {status === "in_progress" && work.pendingApprovalRequestId != null && (
        <div role="status" className="flex flex-wrap items-center gap-2 rounded-md border border-status-warning/40 bg-status-warning/10 p-3 text-sm text-status-warning">
          <span className="flex-1">待你批准本机操作</span>
          <span className="text-xs">请打开执行对话处理。</span>
        </div>
      )}
      <div className="flex flex-wrap gap-2">
        {status === "todo" && <Button size="sm" disabled={busy} onClick={() => act("start")}>交给 Bot 启动</Button>}
        {status === "in_progress" && work.pendingApprovalRequestId == null && (
          pending
            ? <Button size="sm" variant="outline" disabled={busy || !client.works?.stop}
                onClick={() => void run(() => client.works!.stop!(work.botId, work.id))}>暂停/停止</Button>
            : <Button size="sm" disabled={busy} onClick={() => act("complete")}>标记完成</Button>
        )}
        {status === "in_review" && <>
          <Button size="sm" disabled={busy} onClick={() => act("acceptReview")}>验收通过</Button>
          <Button size="sm" variant="outline" disabled={busy} onClick={() => commentInput.current?.focus()}>打回返工</Button>
        </>}
        {status === "done" && <Button size="sm" disabled={busy} onClick={() => act("reopen")}>重新打开</Button>}
        {status !== "done" && status !== "cancelled" &&
          <Button size="sm" variant="ghost" className="text-destructive" disabled={busy} onClick={() => setConfirmCancel(true)}>取消任务</Button>}
      </div>
      {confirmCancel && status !== "done" && status !== "cancelled" && (
        <div className="space-y-2 rounded-md border border-destructive/30 p-3">
          <p className="text-sm">取消后将停止执行，并保留任务历史。</p>
          <div className="flex gap-2">
            <Button size="sm" variant="destructive" disabled={busy} onClick={() => act("cancel")}>确认取消任务</Button>
            <Button size="sm" variant="outline" disabled={busy} onClick={() => setConfirmCancel(false)}>返回</Button>
          </div>
        </div>
      )}
      {(blocked || question) && (
        <section className="space-y-2 rounded-md border border-border p-3 [--bot-agent-bubble:var(--muted)] [--bot-hover:var(--accent)] [--bot-line:var(--border)] [--bot-muted:var(--muted-foreground)] [--bot-panel:var(--background)] [--bot-text:var(--foreground)]">
          {blocked && <p className="whitespace-pre-wrap break-words text-sm">{blocked.reason}</p>}
          {blocked?.actionHint && <p className="whitespace-pre-wrap break-words text-sm text-muted-foreground">{blocked.actionHint}</p>}
          {(waitingForQuestion || question) && <div className="space-y-2" aria-busy={answering}>
            {(questionReadError || sendError) && <p role="alert" className="text-sm text-destructive">{questionReadError || sendError}</p>}
            {questionReadError && <Button size="sm" variant="outline" onClick={refreshQuestion}>重新读取问题</Button>}
            {answering && <p role="status" className="text-sm text-muted-foreground">正在提交回答…</p>}
            {question && <div inert={answering}>
              <UserInputRequestDialog key={question.request.requestId} request={question.request} presentation="bot"
                useComposerForSingleAnswer onSubmit={response => {
                  void answerQuestion(response).catch(cause => setQuestionSendError({
                    requestId: response.requestId, message: botErrorMessage(cause, "无法提交回答。")
                  })).finally(onChanged)
                }} />
            </div>}
            {!questionReadError && pendingQuestion == null && <p className="text-sm text-muted-foreground">
              {pendingQuestion === undefined ? "正在读取待回答的问题…" : "当前没有待回答的问题。"}
            </p>}
          </div>}
          {blocked?.kind === "browser" && <BotBrowserHelpCard client={client} scopeId={botWorkBrowserScope(work.id, work.botId)} instruction={blocked.reason} />}
          {blocked?.kind === "legacy_needs_user" &&
            <Button size="sm" variant="outline" onClick={() => onOpenWorkThread(work, "parent")}>前往原主会话处理</Button>}
          {blocked && !waitingForQuestion && blocked.kind !== "browser" && blocked.kind !== "legacy_needs_user" &&
            <p className="text-sm text-muted-foreground">可在下方发送评论，补充指令或请 Bot 重试。</p>}
        </section>
      )}
      {status !== "blocked" && subtitle && work.pendingApprovalRequestId == null &&
        <p className="break-words text-sm text-muted-foreground">{subtitle}</p>}
      {activeFeatureWorkId && onOpenBoardWork && <Button size="sm" variant="outline"
        onClick={() => onOpenBoardWork(activeFeatureWorkId)}>查看活跃任务</Button>}
      {error && <p role="alert" className="text-sm text-destructive">{error}</p>}

      <section className="space-y-3 border-t border-border pt-4" aria-label="任务信息">
        <div className="flex items-center justify-between gap-2">
          <h3 className="text-sm font-semibold">任务信息</h3>
          {status === "todo" && goalDraft === null && <Button size="sm" variant="ghost"
            disabled={busy || !board} onClick={() => setGoalDraft(work.goal)}>编辑</Button>}
        </div>
        {status === "todo" && goalDraft !== null ? (
          <form className="grid gap-2" onSubmit={event => {
            event.preventDefault()
            const goal = goalDraft.trim()
            if (board && goal)
              void run(() => board.updateMeta({ ...boardOperation(work), meta: { goal } }), () => setGoalDraft(null))
          }}>
            <label className="text-sm font-medium" htmlFor="task-edit-goal">目标说明</label>
            <textarea className="min-h-20 w-full resize-y rounded-md border border-input bg-transparent px-3 py-2 text-sm outline-none focus-visible:ring-1 focus-visible:ring-ring disabled:opacity-50"
              id="task-edit-goal" value={goalDraft} onChange={event => setGoalDraft(event.target.value)} disabled={busy} maxLength={30000} />
            <div className="flex gap-2">
              <Button type="submit" size="sm" disabled={busy || !goalDraft.trim()}>保存</Button>
              <Button type="button" size="sm" variant="ghost" disabled={busy} onClick={() => setGoalDraft(null)}>取消</Button>
            </div>
          </form>
        ) : <p className="whitespace-pre-wrap break-words text-sm">{work.goal}</p>}
        {board && spaceImConfigured && <label className="flex items-center justify-between gap-2 text-sm">
          同步进展到招乎
          <Switch checked={work.syncToGroup} disabled={busy || status === "done" || status === "cancelled"}
            onCheckedChange={syncToGroup => void run(() => board.updateMeta({ ...boardOperation(work), meta: { syncToGroup } }))} />
        </label>}
      </section>
      {board && work.projectId && work.featureSlug && <TaskFeatureSection client={client} work={work} />}
      {board && <TaskWakeupSection client={client} work={work} onChanged={onChanged} disabled={busy || answering} />}
      {work.resultConclusion && <TaskDelivery key={work.resultPublicationId} conclusion={work.resultConclusion} />}
      {work.lastCheck && (
        <section className="space-y-2 border-t border-border pt-4">
          <h3 className="text-sm font-semibold">最近核查进展</h3>
          <p className="text-xs text-muted-foreground">{formatBoardTime(work.lastCheck.checkedAt)}（北京时间）</p>
          <p className="whitespace-pre-wrap break-words text-sm">{work.lastCheck.summary}</p>
        </section>
      )}
      <TaskProgressComments client={client} work={work} onChanged={onChanged} question={question} onAnswer={answerQuestion}
        inputRef={commentInput} disabled={busy || answering || (waitingForQuestion && (pendingQuestion === undefined || !!questionReadError))} />
    </>
  )
}

export function TaskDetailDrawer({ client, work, error, onClose, onChanged, onOpenWorkThread, onOpenBoardWork }: {
  client: BotClient
  work?: BotBoardWorkItem
  error?: string
  onClose(): void
  onChanged(): void
  onOpenBoardWork?(workId: string): void
  onOpenWorkThread: OpenWorkThread
}) {
  return (
    <Dialog open onOpenChange={open => { if (!open) onClose() }}>
      <DialogPortal>
        <DialogOverlay />
        <DialogPrimitive.Content data-cmb-modal-dialog="true"
          className="fixed inset-y-0 right-0 z-50 flex w-full max-w-lg flex-col border-l border-border bg-background shadow-xl outline-none [-webkit-app-region:no-drag] motion-safe:animate-in motion-safe:slide-in-from-right motion-safe:duration-200">
          <header className="flex items-center justify-between border-b border-border px-5 py-3">
            {work ? <span className="text-sm text-muted-foreground">任务详情</span> : <DialogTitle>任务详情</DialogTitle>}
            <DialogDescription className="sr-only">查看和处理任务</DialogDescription>
            <DialogPrimitive.Close asChild><Button size="icon" variant="ghost" aria-label="关闭任务详情"><X className="size-4" /></Button></DialogPrimitive.Close>
          </header>
          <div className="flex min-h-0 flex-1 flex-col gap-4 overflow-auto p-5">
            {error && <div className="flex items-center gap-2" role="alert">
              <span className="text-sm text-destructive">{error}</span>
              <Button size="sm" variant="outline" onClick={onChanged}>重试</Button>
            </div>}
            {work ? <TaskDetails key={work.id} client={client} work={work} onChanged={onChanged} onOpenBoardWork={onOpenBoardWork} onOpenWorkThread={onOpenWorkThread} />
              : !error && <p role="status" className="text-sm text-muted-foreground">正在读取任务…</p>}
          </div>
        </DialogPrimitive.Content>
      </DialogPortal>
    </Dialog>
  )
}
