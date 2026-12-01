import { useCallback, useMemo, useState, type FormEvent, type Ref } from "react"
import { Button } from "@/components/ui/button"
import { botErrorMessage } from "@/lib/bot-error-message"
import type { UserInputResponse } from "@/types"
import type { BotClient } from "../../../../shared/bots/contracts"
import type { BotBoardWorkItem, BotBoardWorkOperation, BotWorkQuestion } from "../../../../shared/bots/work"
import { BOARD_COMMENT_HISTORY_LIMIT, boardOperation, projectBoardCommentHistory, sendBoardProgress } from "./board-actions"
import { useBoardRead } from "./use-task-board"

export function TaskProgressComments({
  client, work, onChanged, question, onAnswer, inputRef, disabled
}: {
  client: BotClient
  work: BotBoardWorkItem
  onChanged(): void
  question: BotWorkQuestion | null
  onAnswer(response: UserInputResponse): Promise<void>
  inputRef: Ref<HTMLTextAreaElement>
  disabled: boolean
}) {
  const [draft, setDraft] = useState("")
  const [sending, setSending] = useState(false)
  const [sendError, setSendError] = useState("")
  const [sendStatus, setSendStatus] = useState("")
  const [attempt, setAttempt] = useState<{ message: string; operation: BotBoardWorkOperation }>()
  const { threadId, threadInitialized, boardStatus, updatedAt } = work
  const historyScope = useMemo(() => ({ client, threadId }), [client, threadId])
  const history = useMemo(() => ({ threadId, updatedAt }), [threadId, updatedAt])
  const readHistory = useCallback(async () => {
    const messages = await window.api.threads.getMessagesPage(history.threadId, {
      limit: BOARD_COMMENT_HISTORY_LIMIT, byteBudget: 128 * 1024
    })
    return projectBoardCommentHistory(messages.messages)
  }, [history])
  const { value: messages, error: historyError, refresh } = useBoardRead(
    client, threadInitialized ? readHistory : null, "无法读取任务进展。", historyScope
  )
  const canComment = Boolean(client.board) && boardStatus !== "todo" && boardStatus !== "done" &&
    boardStatus !== "cancelled" && !(boardStatus === "blocked" && work.blockedInfo?.kind === "browser")
  const questionCount = question?.request.questions.length ?? 0
  let placeholder = boardStatus === "in_review" ? "输入意见直接发给 Bot 返工…" : "输入评论或补充指令…"
  if (questionCount === 1) placeholder = "直接输入回答当前问题，或在上方选择选项…"
  if (questionCount > 1) placeholder = "请先在上方回答当前问题；此处发送将作为补充评论排队"

  const submit = async (event: FormEvent) => {
    event.preventDefault()
    const board = client.board
    const message = draft.trim()
    if (!board || !canComment || !message || sending || disabled) return
    setSending(true)
    setSendError("")
    setSendStatus("")
    try {
      const result = await sendBoardProgress(question, message, onAnswer, () => {
        const operation = attempt?.message === message && attempt.operation.expectedVersion === work.version
          ? attempt.operation : boardOperation(work)
        setAttempt({ message, operation })
        return board.comment({ ...operation, message })
      })
      setSendStatus(result)
      setDraft("")
      setAttempt(undefined)
      if (threadInitialized) refresh()
    } catch (cause) {
      setSendError(botErrorMessage(cause, questionCount === 1 ? "未能提交回答，草稿已保留。" : "未能发送评论，草稿已保留。"))
    } finally {
      setSending(false)
      onChanged()
    }
  }

  if (!threadInitialized && !canComment) return null
  return (
    <section className="space-y-3 border-t border-border pt-4" aria-label="进展与评论">
      <h3 className="text-sm font-semibold">进展与评论</h3>
      {historyError && <div className="flex items-center gap-2 text-sm text-destructive" role="alert">
        <span>{historyError}</span>
        <Button size="sm" variant="outline" onClick={refresh}>重试</Button>
      </div>}
      {!historyError && !messages?.length && <p className="text-sm text-muted-foreground">
        {threadInitialized && !messages ? "正在读取任务进展…" : "暂无对话记录。"}
      </p>}
      {Boolean(messages?.length) && <ol className="max-h-64 space-y-2 overflow-y-auto pr-1">
        {messages?.map(({ id, role, content }) => (
          <li key={id} className="space-y-1 rounded-md border border-border bg-muted/25 px-3 py-2">
            <span className="text-xs font-medium text-muted-foreground">{role === "user" ? "你" : "Bot"}</span>
            <p className="whitespace-pre-wrap break-words text-sm">{content}</p>
          </li>
        ))}
      </ol>}
      {canComment && <form className="space-y-2" onSubmit={event => void submit(event)}>
        <textarea ref={inputRef} aria-label="评论或补充指令"
          className="min-h-20 w-full resize-y rounded-md border border-input bg-transparent px-3 py-2 text-sm outline-none focus-visible:ring-1 focus-visible:ring-ring disabled:opacity-50"
          placeholder={placeholder}
          value={draft} maxLength={30000} disabled={sending || disabled}
          onChange={event => setDraft(event.target.value)}
          onKeyDown={event => {
            if (event.key !== "Enter" || event.shiftKey || event.nativeEvent.isComposing ||
                event.nativeEvent.keyCode === 229) return
            event.preventDefault()
            event.currentTarget.form?.requestSubmit()
          }} />
        {sendError && <p role="alert" className="text-sm text-destructive">{sendError}</p>}
        {sendStatus && <p role="status" className="text-sm text-muted-foreground">{sendStatus}</p>}
        <div className="flex justify-end">
          <Button type="submit" size="sm" disabled={sending || disabled || !draft.trim()}>
            {sending ? "正在发送…" : "发送"}
          </Button>
        </div>
      </form>}
    </section>
  )
}
