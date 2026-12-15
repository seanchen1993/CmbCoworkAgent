import { useState, type FormEvent, type Ref } from "react"
import { SendHorizontal, X } from "lucide-react"
import { Button } from "@/components/ui/button"
import { MarkdownPreview } from "@/components/ui/MarkdownPreview/MarkdownPreview"
import { cn } from "@/lib/utils"
import { botErrorMessage } from "@/lib/bot-error-message"
import type { UserInputResponse } from "@/types"
import type { BotClient } from "../../../../shared/bots/contracts"
import type { BotFeatureSession } from "../../../../shared/bots/feature"
import { BOARD_LABELS, formatBoardTime } from "./board-format"
import type { BotBoardEvent, BotBoardWorkItem, BotBoardWorkOperation, BotWorkQuestion } from "../../../../shared/bots/work"
import {
  boardOperation,
  FEATURE_SESSION_PHASE_LABELS,
  isFeatureBoardWork,
  NEW_FEATURE_SESSION_TARGET,
  sendBoardProgress
} from "./board-actions"

export function TaskCommentTimeline({ messages, error, onRetry, onMore }: {
  messages?: BotBoardEvent[]
  error?: string
  onRetry(): void
  onMore?: () => void
}) {
  return (
    <section className="space-y-3" aria-label="进展与讨论">
      {error && <div className="flex items-center gap-2 text-sm text-destructive" role="alert">
        {error}<Button size="sm" variant="outline" onClick={onRetry}>重试</Button>
      </div>}
      {onMore && <Button variant="ghost" size="sm" onClick={onMore}>查看更早记录</Button>}
      {!error && !messages?.length && <p className="py-6 text-center text-sm text-muted-foreground">
        {messages ? "暂无进展与讨论记录。" : "正在读取任务进展…"}
      </p>}
      <ol className="space-y-3">
        {messages?.map(event => {
          const author = event.actor === "user" ? "你" : event.actor === "bot" ? "Bot" : "系统"
          const time = <time className="shrink-0 tabular-nums" title={formatBoardTime(event.createdAt)}>
            {formatBoardTime(event.createdAt).slice(5, 16)}
          </time>
          if (event.kind === "status" && event.fromStatus && event.toStatus) {
            return <li key={event.id} className="flex justify-between gap-2 px-2 text-xs text-muted-foreground">
              <span>{author}将状态从「{BOARD_LABELS[event.fromStatus]}」改为「{BOARD_LABELS[event.toStatus]}」</span>
              {time}
            </li>
          }
          return <li key={event.id} className={cn("space-y-1.5 rounded-xl border px-3.5 py-2.5",
            event.actor === "user" ? "border-primary/20 bg-primary/5" : "border-border/80 bg-muted/25")}>
            <div className="flex justify-between text-xs text-muted-foreground">{author}{time}</div>
            <MarkdownPreview content={event.body} showHeader={false} showModeToggle={false}
              botDelivery className="[&_.markdown-preview]:p-0 text-sm" />
          </li>
        })}
      </ol>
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
  onExitRevisionMode,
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
  onExitRevisionMode?(): void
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
  let placeholder = isRevision
    ? "输入修改意见，发送后退回给 Bot 返工…"
    : boardStatus === "in_review"
      ? "提问或补充要求…"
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
          ...(featureTarget ? { targetThreadId: featureTarget.targetThreadId } : {})
        })
      })
      setSendStatus(isRevision ? "修改意见已发送，Bot 将继续返工。" : result)
      setDraft("")
      setAttempt(undefined)
      onExitRevisionMode?.()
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
      className={cn(
        "shrink-0 space-y-2 border-t border-border bg-background px-4 py-3 transition-colors",
        isRevision && "bg-primary/5"
      )}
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
      {isRevision && (
        <div className="flex items-center justify-between gap-2 text-xs text-primary">
          <span className="font-medium">正在填写修改意见（发送后将退回给 Bot 返工）</span>
          {onExitRevisionMode && (
            <button
              type="button"
              onClick={onExitRevisionMode}
              className="inline-flex items-center gap-0.5 rounded px-1 py-0.5 text-muted-foreground hover:bg-muted hover:text-foreground"
              aria-label="退出修改意见模式"
            >
              <X className="size-3" />
            </button>
          )}
        </div>
      )}
      <div
        className={cn(
          "flex items-end gap-2 rounded-xl border border-input bg-background px-3 py-2 transition-shadow focus-within:ring-2 focus-within:ring-ring/40",
          isRevision && "border-primary/60 ring-2 ring-primary/20"
        )}
      >
        <textarea
          ref={inputRef}
          rows={2}
          aria-label="评论或补充指令"
          className="max-h-32 min-h-[2.5rem] w-full flex-1 resize-none bg-transparent text-sm outline-none placeholder:text-muted-foreground disabled:opacity-50"
          placeholder={placeholder}
          value={draft}
          maxLength={30000}
          disabled={sending || disabled}
          onChange={event => setDraft(event.target.value)}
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
          className="shrink-0 rounded-lg"
          disabled={sending || disabled || !draft.trim()}
        >
          <SendHorizontal className="size-3.5" aria-hidden="true" />
          {sending ? "发送中…" : isRevision ? "提交意见" : "发送"}
        </Button>
      </div>
      {sendError && <p role="alert" className="text-xs text-destructive">{sendError}</p>}
      {sendStatus && <p role="status" className="text-xs text-muted-foreground">{sendStatus}</p>}
    </form>
  )
}
