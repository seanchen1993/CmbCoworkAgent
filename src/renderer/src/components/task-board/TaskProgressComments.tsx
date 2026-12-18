import { memo, useCallback, useLayoutEffect, useRef, useState, type FormEvent, type ReactNode, type Ref } from "react"
import {
  ArrowDown, ArrowUp, Bot, CheckCircle2, ChevronDown, CircleCheck, CircleDashed, CirclePause,
  CirclePlay, CircleX, ClipboardCheck, History, Info, LoaderCircle, MessagesSquare, RotateCcw, UserRound, XCircle
} from "lucide-react"
import { BotAvatar } from "../bots/BotAvatar"
import { BotDeliveredFile } from "../bots/BotDeliveredFile"
import { Button } from "@/components/ui/button"
import { MarkdownPreview } from "@/components/ui/MarkdownPreview/MarkdownPreview"
import { cn } from "@/lib/utils"
import { botErrorMessage } from "@/lib/bot-error-message"
import type { UserInputResponse } from "@/types"
import type { BotClient } from "../../../../shared/bots/contracts"
import type { BotFeatureSession } from "../../../../shared/bots/feature"
import { BOARD_LABELS, formatBoardTime, isBoardWorkRunning } from "./board-format"
import type { BoardBotProfile, BotBoardAttachment, BotBoardEvent, BotBoardWorkItem, BotBoardWorkOperation, BotWorkQuestion } from "../../../../shared/bots/work"
import {
  boardOperation,
  FEATURE_SESSION_PHASE_LABELS,
  isFeatureBoardWork,
  NEW_FEATURE_SESSION_TARGET,
  sendBoardProgress
} from "./board-actions"

const CommentBody = memo(function CommentBody({ body }: { body: string }) {
  const [expanded, setExpanded] = useState(false)
  // Limit the rendered excerpt rather than clipping focusable Markdown links.
  const excerpt = body.slice(0, 420).split("\n", 8).join("\n")
  const long = excerpt.length < body.length
  return <>
    <MarkdownPreview content={long && !expanded ? excerpt.trimEnd() + "…" : body}
      showHeader={false} showModeToggle={false} botDelivery
      className="min-w-0 [overflow-wrap:anywhere] [&_.markdown-preview]:p-0 [&_.streaming-markdown>:first-child]:mt-0 [&_.streaming-markdown>:last-child]:mb-0 [&_.streaming-markdown_p]:my-1.5 [&_.streaming-markdown_li]:my-0.5" />
    {long && <button type="button" aria-expanded={expanded} onClick={() => setExpanded(value => !value)}
      className="mt-1.5 inline-flex items-center gap-1 rounded py-0.5 text-xs font-medium text-muted-foreground hover:text-foreground">
      {expanded ? "收起" : "展开全文"}<ChevronDown className={cn("size-3.5", expanded && "rotate-180")} />
    </button>}
  </>
})

export function TaskDeliveryFiles({ client, botId, attachments }: {
  client: BotClient
  botId: string
  attachments: BotBoardAttachment[]
}) {
  return <div className="mt-2 flex flex-wrap gap-2">
    {attachments.map(({ file, source }) => (
      <BotDeliveredFile key={`${source.assistantMessageId}:${source.callId}:${source.fileIndex}`}
        client={client} botId={botId} threadId={source.threadId} filePath={file.filePath}
        attachmentPath={file.attachmentPath} size={file.size} source={source} />
    ))}
  </div>
}

function ProgressEvent({ event, previous, isLatest, hideBlockedDetail, actionHint, bot, client, botId }: {
  event: BotBoardEvent
  previous?: BotBoardEvent
  isLatest?: boolean
  hideBlockedDetail?: boolean
  actionHint?: string
  bot?: BoardBotProfile
  client: BotClient
  botId: string
}) {
  const name = event.actor === "user" ? "你" : event.actor === "bot" ? bot?.name || "Bot" : "系统"
  const stamp = formatBoardTime(event.createdAt)
  const time = <time title={stamp} dateTime={new Date(event.createdAt).toISOString()}
    className="shrink-0 text-xs tabular-nums text-muted-foreground">{stamp.slice(11, 16)}</time>
  if (event.kind === "status" && event.fromStatus && event.toStatus) {
    const from = BOARD_LABELS[event.fromStatus]
    const to = BOARD_LABELS[event.toStatus]
    const [Icon, action] = ({
      todo: [CircleDashed, "移回了待办"],
      in_progress: [CirclePlay, event.fromStatus === "todo" ? "开始了任务" :
        event.fromStatus === "done" ? "重新打开了任务" : "将任务改为进行中"],
      in_review: [ClipboardCheck, event.actor === "bot" ? "提交了成果，等待验收" : "将任务改为审核中"],
      blocked: [CirclePause, "将任务标记为已阻塞"],
      done: [CircleCheck, "标记任务为已完成"],
      cancelled: [CircleX, "取消了任务"]
    } as const)[event.toStatus]
    const suppressBlockedDetail = Boolean(isLatest && hideBlockedDetail)
    const showBlockedDetail = !suppressBlockedDetail && event.toStatus === "blocked" && Boolean(event.body.trim()) &&
      !(event.actor === "bot" && previous?.kind === "comment" && previous.actor === "bot")
    const showActionHint = !suppressBlockedDetail && event.toStatus === "blocked" && isLatest && Boolean(actionHint?.trim())
    return <div>
      <div title={`${name}将状态从「${from}」改为「${to}」`}
        className="flex items-center gap-2.5 py-0.5 text-xs text-muted-foreground">
        <div className="flex size-7 shrink-0 items-center justify-center bg-background" aria-hidden="true">
          <Icon className={cn("size-4", event.toStatus === "done" && "text-status-nominal",
            event.toStatus === "blocked" && "text-status-warning")} />
        </div>
        <div className="flex min-w-0 items-center gap-1">
          <span className="truncate">{name}</span>
          <span className="shrink-0">{action}</span>
        </div>
        {time}
      </div>
      {(showBlockedDetail || showActionHint) && (
        <div className="mt-1 space-y-1 pl-9 text-xs text-muted-foreground">
          {showBlockedDetail && <p className="whitespace-pre-wrap break-words text-foreground/90">{event.body}</p>}
          {showActionHint && <p className="whitespace-pre-wrap break-words">{actionHint}</p>}
        </div>
      )}
    </div>
  }
  return <div className="flex items-start gap-2.5">
    <div className="flex size-7 shrink-0 items-center justify-center bg-background ring-4 ring-background" aria-hidden="true">
      {event.actor === "bot" && bot ? <BotAvatar color={bot.color} shape={bot.shape} animated={false} size={27} /> :
        <span className="flex size-7 items-center justify-center rounded-full bg-foreground/[0.065] text-muted-foreground">
          {event.actor === "user" ? <UserRound className="size-4" /> :
            event.actor === "bot" ? <Bot className="size-4" /> : <Info className="size-4" />}
        </span>}
    </div>
    <div className="min-w-0 flex-1">
      <div className="mb-0.5 flex h-7 items-center gap-2">
        <span className="truncate text-sm font-semibold" title={name}>{name}</span>
        {time}
      </div>
      <CommentBody body={event.body} />
      {!!event.attachments?.length && <TaskDeliveryFiles client={client} botId={botId} attachments={event.attachments} />}
    </div>
  </div>
}

export function TaskCommentTimeline({ client, work, messages, bot, error, onRetry, onMore, loadingMore, children }: {
  client: BotClient
  work: BotBoardWorkItem
  children?: ReactNode
  messages?: BotBoardEvent[]
  bot?: BoardBotProfile
  error?: string
  onRetry(): void
  onMore?: () => void
  loadingMore?: boolean
}) {
  const scroll = useRef<HTMLDivElement>(null)
  const following = useRef(true)
  const [away, setAway] = useState(false)
  const anchor = useRef<{ id: number; top: number } | null>(null)
  const running = isBoardWorkRunning(work)
  const firstId = messages?.[0]?.id
  const last = messages?.at(-1)
  const toLatest = useCallback(() => {
    const node = scroll.current
    if (node) node.scrollTop = node.scrollHeight
    following.current = true
    setAway(false)
  }, [])
  const trackPosition = useCallback(() => {
    const node = scroll.current
    if (!node) return
    const distance = node.scrollHeight - node.scrollTop - node.clientHeight
    following.current = distance < 40
    setAway(distance > 120)
  }, [])
  useLayoutEffect(() => {
    const node = scroll.current
    if (!node) return
    // Keep the last reply visible as the drawer or composer changes size.
    // Expanding a long comment instead leaves the start of its text in place.
    const observer = new ResizeObserver(entries => {
      if (following.current && entries.some(entry => entry.target === node)) toLatest()
      else trackPosition()
    })
    observer.observe(node)
    const list = node.querySelector("ol")
    if (list) observer.observe(list)
    return () => observer.disconnect()
  }, [toLatest, trackPosition])
  // A prepend must not move the item the reader was viewing, even when a
  // date separator or the history button disappears on the last page.
  useLayoutEffect(() => {
    const node = scroll.current
    const point = anchor.current
    if (!node || !point || firstId === point.id) return
    const row = node.querySelector<HTMLElement>(`[data-event-id="${point.id}"]`)
    if (row) node.scrollTop += row.getBoundingClientRect().top - point.top
    anchor.current = null
  }, [firstId])
  useLayoutEffect(() => {
    if (following.current || last?.actor === "user") toLatest()
  }, [last?.id, last?.actor, last?.attachments?.length, running, toLatest])
  const today = formatBoardTime(Date.now()).slice(0, 10)
  const yesterday = formatBoardTime(Date.now() - 86400000).slice(0, 10)
  return (
    <section className="relative min-h-0 flex-1" aria-label="进展与讨论">
      <div ref={scroll} className="h-full overflow-y-auto overscroll-contain px-5 py-4 [overflow-anchor:none]" onScroll={trackPosition}>
        {children && <div className="mb-4">{children}</div>}
        {error && <div className="mb-3 flex items-center justify-center gap-2 text-sm text-destructive" role="alert">
          {error}<Button size="sm" variant="outline" onClick={onRetry}>重试</Button>
        </div>}
        {onMore && !error && <button type="button" disabled={loadingMore}
          className="mx-auto mb-3 flex items-center gap-1.5 rounded-lg px-2 py-1 text-xs text-muted-foreground hover:bg-muted hover:text-foreground"
          onClick={() => {
            const row = scroll.current?.querySelector<HTMLElement>("[data-event-id]")
            if (row && firstId != null) anchor.current = { id: firstId, top: row.getBoundingClientRect().top }
            onMore()
          }}>
          <History className="size-3.5" />{loadingMore ? "正在加载…" : "查看更早记录"}
        </button>}
        {!error && !messages?.length && !running && !children && <div className="flex min-h-full flex-col items-center justify-center gap-3 text-sm text-muted-foreground" role="status">
          <MessagesSquare className="size-7 stroke-[1.5] opacity-60" />
          {messages ? "还没有进展与讨论" : "正在读取任务进展…"}
        </div>}
        <ol>
          {messages?.map((event, index) => {
            const day = formatBoardTime(event.createdAt).slice(0, 10)
            const showDate = index ? day !== formatBoardTime(messages[index - 1].createdAt).slice(0, 10) : day !== today
            return <li key={event.id} data-event-id={event.id} className="relative pb-4 last:pb-0">
              {showDate && <div className="mb-4 flex items-center gap-3 text-xs text-muted-foreground">
                <span className="h-px flex-1 bg-border/70" />
                {day === today ? "今天" : day === yesterday ? "昨天" : day}
                <span className="h-px flex-1 bg-border/70" />
              </div>}
              <div className="relative">
                {index < messages.length - 1 && <div className="absolute -bottom-4 left-3.5 top-5 w-px bg-border/80" />}
                <div className="relative">
                  <ProgressEvent
                    event={event}
                    previous={index > 0 ? messages[index - 1] : undefined}
                    isLatest={index === messages.length - 1}
                    hideBlockedDetail={work.boardStatus === "blocked" &&
                      (work.blockedInfo?.kind === "user_input" || work.blockedInfo?.kind === "browser")}
                    actionHint={work.boardStatus === "blocked" ? work.blockedInfo?.actionHint : undefined}
                    bot={bot}
                    client={client}
                    botId={work.botId}
                  />
                </div>
              </div>
            </li>
          })}
          {running && <li className="flex items-center gap-2.5 text-xs text-muted-foreground">
            {bot ? <BotAvatar color={bot.color} shape={bot.shape} size={27} mood="work" /> :
              <LoaderCircle className="mx-1.5 size-4 animate-spin" aria-hidden="true" />}
            <span role="status">正在处理…</span>
          </li>}
        </ol>
      </div>
      {away && <button type="button" onClick={toLatest} title="回到最新" aria-label="回到最新"
        className="absolute bottom-3 right-5 flex size-8 items-center justify-center rounded-full border border-border bg-background shadow-sm hover:bg-muted">
        <ArrowDown className="size-4" />
      </button>}
    </section>
  )
}

function canCommentOnWork(work: BotBoardWorkItem) {
  const { boardStatus } = work
  if (boardStatus === "cancelled") return false
  if (isFeatureBoardWork(work)) return work.featureSnapshot?.featureStatus !== "archived"
  return boardStatus !== "todo" && boardStatus !== "done" &&
    !(boardStatus === "blocked" && work.blockedInfo?.kind === "browser")
}

export interface FeatureComposerTarget {
  sessions: BotFeatureSession[]
  targetThreadId: string
  locked: boolean
  onSelectTarget(threadId: string): void
}

export function TaskStickyComposer({
  client,
  work,
  onChanged,
  onSent,
  question,
  onAnswer,
  inputRef,
  disabled,
  revisionMode = false,
  reviewActions,
  blockedActions,
  featureTarget
}: {
  client: BotClient
  work: BotBoardWorkItem
  onChanged(): void
  onSent?(): void
  question: BotWorkQuestion | null
  onAnswer(response: UserInputResponse): Promise<void>
  inputRef: Ref<HTMLTextAreaElement>
  disabled: boolean
  revisionMode?: boolean
  reviewActions?: {
    onAccept(): void
    onSetRevisionMode(next: boolean): void
    acceptDisabled: boolean
    primaryAccept?: boolean
  }
  blockedActions?: {
    questionMode: boolean
    onSetQuestionMode(next: boolean): void
    onCancel(): void
    cancelDisabled: boolean
  }
  featureTarget?: FeatureComposerTarget
}) {
  const [draft, setDraft] = useState("")
  const [sending, setSending] = useState(false)
  const [sendError, setSendError] = useState("")
  const [sendStatus, setSendStatus] = useState("")
  const [attempt, setAttempt] = useState<{ message: string; operation: BotBoardWorkOperation }>()
  const { boardStatus } = work
  if (!client.board || !canCommentOnWork(work)) return null

  const questionCount = question?.request.questions.length ?? 0
  const isRevision = revisionMode && boardStatus === "in_review"
  const isBlockedContinue = Boolean(!featureTarget && boardStatus === "blocked" && blockedActions && !blockedActions.questionMode)
  const isBlockedQuestion = Boolean(!featureTarget && boardStatus === "blocked" && blockedActions && blockedActions.questionMode)
  const emphasizeComposer = isRevision || isBlockedContinue
  const submitLabel = sending ? "发送中…" : isRevision ? "退回修改" : isBlockedContinue ? "继续执行" : "发送"
  let placeholder = isRevision
    ? "输入修改要求，退回 Bot 返工…"
    : isBlockedContinue
      ? "输入补充说明或新指令，解除阻塞并继续…"
      : isBlockedQuestion
        ? "针对当前阻塞原因提问…"
        : boardStatus === "in_review"
          ? "针对当前成果提问…"
          : featureTarget
            ? "发送补充说明或纠偏指令到目标项目会话…"
            : "给 Bot 补充说明或指令…"
  if (questionCount === 1) placeholder = "直接输入回答当前问题，或在上方选择选项…"
  if (questionCount > 1) placeholder = "请先在上方回答当前问题；此处发送将作为补充评论排队"

  const submit = async (event: FormEvent) => {
    event.preventDefault()
    const board = client.board
    const message = draft.trim()
    if (!board || !message || sending || disabled) return
    setSending(true)
    setSendError("")
    setSendStatus("")
    try {
      const result = await sendBoardProgress(question, message, onAnswer, () => {
        const operation = attempt?.message === message && attempt.operation.expectedVersion === work.version
          ? attempt.operation : boardOperation(work)
        setAttempt({ message, operation })
        if (isRevision && work.reviewInfo && board.rejectReview) {
          return board.rejectReview({ ...operation, feedback: message })
        }
        return board.comment({
          ...operation,
          message,
          ...(!featureTarget && boardStatus === "in_review" && !isRevision ? { questionOnly: true } : {}),
          ...(isBlockedQuestion ? { keepBlocked: true } : {}),
          ...(featureTarget ? { targetThreadId: featureTarget.targetThreadId } : {})
        })
      })
      setSendStatus(isRevision ? "已退回修改。" : isBlockedContinue ? "已补充说明，任务恢复进行中。" : result)
      setDraft("")
      setAttempt(undefined)
      if (isRevision) reviewActions?.onSetRevisionMode(false)
      onSent?.()
    } catch (cause) {
      setSendError(botErrorMessage(cause, questionCount === 1 ? "未能提交回答，草稿已保留。" : "未能发送消息，草稿已保留。"))
    } finally {
      setSending(false)
      onChanged()
    }
  }

  const selectableSessions = featureTarget
    ? featureTarget.sessions.filter(session => session.phase !== "unavailable")
    : []

  return (
    <form
      className="shrink-0 space-y-2 bg-background px-4 pb-4 pt-2"
      onSubmit={event => void submit(event)}
    >
      {featureTarget && (
        <div
          aria-label="发送目标会话"
          className="flex items-center gap-1.5 text-xs text-muted-foreground"
        >
          {featureTarget.locked ? (
            <>
              <span className="shrink-0">发往：</span>
              <span className="min-w-0 truncate font-medium text-foreground/90">
                当前托管会话（托管中 · 仅可纠偏本会话）
              </span>
            </>
          ) : (
            <>
              <label htmlFor={`feature-target-${work.id}`} className="shrink-0">
                发往：
              </label>
              <select
                id={`feature-target-${work.id}`}
                aria-label="选择发送目标会话"
                value={featureTarget.targetThreadId}
                disabled={sending || disabled}
                onChange={event => featureTarget.onSelectTarget(event.target.value)}
                className="h-6 min-w-0 flex-1 truncate rounded-md border border-border/80 bg-muted/35 px-2 text-xs font-medium text-foreground outline-none focus-visible:ring-1 focus-visible:ring-ring disabled:opacity-50"
              >
                {selectableSessions.map(session => (
                  <option key={session.threadId} value={session.threadId}>
                    {session.title} · {FEATURE_SESSION_PHASE_LABELS[session.phase]}
                  </option>
                ))}
                <option value={NEW_FEATURE_SESSION_TARGET}>＋ 新建当前阶段会话</option>
              </select>
            </>
          )}
        </div>
      )}
      {!featureTarget && boardStatus === "in_review" && reviewActions && (
        <div className="flex items-center justify-between gap-2">
          <div role="group" aria-label="回复方式" className="flex rounded-lg bg-muted p-0.5">
            {[false, true].map(revise => (
              <button
                key={String(revise)}
                type="button"
                aria-pressed={isRevision === revise}
                disabled={sending || disabled || (revise && reviewActions.acceptDisabled)}
                onClick={() => reviewActions.onSetRevisionMode(revise)}
                className={cn(
                  "inline-flex h-7 items-center gap-1 whitespace-nowrap rounded-md px-2 text-xs font-medium disabled:opacity-50",
                  isRevision === revise ? "bg-background text-foreground shadow-sm" : "text-muted-foreground hover:text-foreground"
                )}
              >
                {revise && <RotateCcw className="size-3.5" aria-hidden="true" />}
                {revise ? "退回修改" : "提问"}
              </button>
            ))}
          </div>
          <Button
            type="button"
            size="sm"
            className="rounded-lg"
            data-board-primary-action={reviewActions.primaryAccept ? "accept-review" : undefined}
            disabled={reviewActions.acceptDisabled}
            onClick={reviewActions.onAccept}
          >
            <CheckCircle2 className="size-3.5" aria-hidden="true" />
            确认完成
          </Button>
        </div>
      )}
      {!featureTarget && boardStatus === "blocked" && blockedActions && (
        <div className="flex items-center justify-between gap-2">
          <div role="group" aria-label="回复方式" className="flex rounded-lg bg-muted p-0.5">
            {[false, true].map(ask => (
              <button
                key={String(ask)}
                type="button"
                aria-pressed={blockedActions.questionMode === ask}
                disabled={sending || disabled}
                onClick={() => blockedActions.onSetQuestionMode(ask)}
                className={cn(
                  "inline-flex h-7 items-center gap-1 whitespace-nowrap rounded-md px-2 text-xs font-medium disabled:opacity-50",
                  blockedActions.questionMode === ask ? "bg-background text-foreground shadow-sm" : "text-muted-foreground hover:text-foreground"
                )}
              >
                {!ask && <RotateCcw className="size-3.5" aria-hidden="true" />}
                {ask ? "提问" : "补充并继续"}
              </button>
            ))}
          </div>
          <Button
            type="button"
            size="sm"
            variant="outline"
            className="rounded-lg"
            disabled={blockedActions.cancelDisabled}
            onClick={blockedActions.onCancel}
          >
            <XCircle className="size-3.5" aria-hidden="true" />
            取消任务
          </Button>
        </div>
      )}
      <div
        className={cn(
          "flex items-end gap-2 rounded-2xl border border-border bg-[var(--bot-elevated,var(--background))] py-2 pl-4 pr-2 shadow-sm transition-colors focus-within:border-foreground/35 dark:border-white/15 dark:focus-within:border-white/40",
          emphasizeComposer && "border-primary/50 ring-1 ring-primary/20 focus-within:border-primary/50 dark:border-primary/50 dark:focus-within:border-primary/50"
        )}
      >
        <textarea
          ref={inputRef}
          rows={1}
          aria-label="评论或补充指令"
          className="max-h-32 min-h-8 min-w-0 flex-1 resize-none bg-transparent py-1.5 text-sm leading-5 outline-none [field-sizing:content] placeholder:text-muted-foreground disabled:opacity-50"
          placeholder={placeholder}
          value={draft}
          maxLength={30000}
          disabled={sending || disabled}
          onChange={event => {
            setDraft(event.target.value)
            setSendStatus("")
            setSendError("")
          }}
          onKeyDown={event => {
            if (event.key !== "Enter" || event.shiftKey || event.nativeEvent.isComposing ||
                event.nativeEvent.keyCode === 229) return
            event.preventDefault()
            event.currentTarget.form?.requestSubmit()
          }}
        />
        <Button
          type="submit"
          size="sm"
          aria-label={submitLabel}
          title={submitLabel + "（Enter），Shift + Enter 换行"}
          className={cn("h-8 shrink-0 rounded-full", !emphasizeComposer && "size-8 p-0 disabled:opacity-35")}
          disabled={sending || disabled || !draft.trim()}
        >
          {sending ? <LoaderCircle className="size-4 animate-spin" aria-hidden="true" /> :
            emphasizeComposer ? submitLabel : <ArrowUp className="size-4" aria-hidden="true" />}
        </Button>
      </div>
      {sendError && <p role="alert" className="text-xs text-destructive">{sendError}</p>}
      {sendStatus && <p role="status" className={cn("text-xs text-muted-foreground",
        !featureTarget && sendStatus === "评论已发送。" && "sr-only")}>{sendStatus}</p>}
    </form>
  )
}
