import { useLayoutEffect, useRef, useState } from "react"
import { FileQuestion } from "lucide-react"
import type {
  AttachmentQaApi,
  AttachmentQaReady,
  AttachmentQaRecord,
  AttachmentQaSummary,
  AttachmentQaTarget
} from "../../../../shared/attachment-qa"
import type { FileJobScope } from "../../../../shared/file-jobs"
import type { FileAttachment } from "../../../../shared/file-attachment"
import { AttachmentQaSession, qaDraft } from "@/lib/attachment-qa"

export type Mode = "draft" | "history"
export interface Options {
  owner: string
  scope: FileJobScope | null
  files: readonly FileAttachment[]
  policy: string
  blocked: boolean
  hasReferences?: boolean
  members?: { id: string; name: string; modelRef?: unknown }[]
}
interface View {
  api: AttachmentQaApi
  target: AttachmentQaTarget
}

const action =
  "inline-flex items-center gap-1 rounded-md px-2 py-1 hover:bg-muted disabled:opacity-50"
const primary = "rounded-xl bg-button px-3 py-1 text-button-foreground disabled:opacity-50"

function message(error: unknown) {
  return error instanceof Error
    ? error.message.replace(/^Error invoking remote method '[^']+': (?:Error: )?/, "")
    : "操作失败，请重新打开附件问答。"
}

export function QaPanel({
  api,
  initial,
  scope,
  files,
  members,
  blocked,
  hasReferences,
  end
}: Options & { api: AttachmentQaApi; scope: FileJobScope; initial: Mode; end(): void }) {
  const [mode, setMode] = useState(initial)
  const [recipient, setRecipient] = useState(members?.[0]?.id)
  const [resume, setResume] = useState<string>()
  const target = recipient ? { scope, recipient } : { scope }
  const draft = qaDraft(files, scope.entry)
  if (blocked) draft.problems.push("请先完成附件处理，或移除未就绪的附件。")
  if (hasReferences) draft.problems.push("工作区引用未导入。请移除引用并通过添加文件重新导入。")

  return (
    <section
      aria-label="附件问答面板"
      className="mx-auto flex max-h-[60vh] min-w-0 max-w-3xl flex-col gap-2 overflow-y-auto rounded-2xl border border-border bg-background-elevated p-3 text-xs leading-5 [overflow-wrap:anywhere]"
      onKeyDown={(event) => event.stopPropagation()}
      onPaste={(event) => event.stopPropagation()}
      onDrop={(event) => {
        event.preventDefault()
        event.stopPropagation()
      }}
      onDragOver={(event) => event.preventDefault()}
    >
      <div className="flex shrink-0 flex-wrap items-center gap-1">
        <strong className="inline-flex items-center gap-1 text-sm">
          <FileQuestion size={16} />
          附件问答
        </strong>
        {members && (
          <label>
            仅发给
            <select
              aria-label="问答接收人"
              className="mx-1 max-w-40 rounded bg-muted px-1"
              value={recipient}
              onChange={(event) => {
                setRecipient(event.target.value)
                setResume(undefined)
              }}
            >
              {members.map((member) => (
                <option key={member.id} value={member.id}>
                  {member.name}
                </option>
              ))}
            </select>
          </label>
        )}
        <button
          type="button"
          className={action + " ml-auto"}
          onClick={() => {
            setResume(undefined)
            setMode(mode === "history" && !resume ? "draft" : "history")
          }}
        >
          {mode === "history" && !resume ? "新问答" : "问答历史"}
        </button>
        <button type="button" aria-label="结束附件问答" className={action} onClick={end}>
          结束
        </button>
      </div>
      <p className="shrink-0 text-muted-foreground">
        普通草稿和附件仍在，结束后不会自动发送。首次授权起在本机保存问答和原件 30
        天，移除草稿附件不会删除历史，请在问答历史删除。
      </p>
      {mode === "history" && !resume ? (
        <QaHistory key={recipient} api={api} target={target} resume={setResume} />
      ) : !resume && draft.problems.length ? (
        <div role="alert" className="overflow-y-auto text-status-warning">
          {draft.problems.map((problem, i) => (
            <p key={i}>{problem}</p>
          ))}
        </div>
      ) : (
        <QaEditor
          key={JSON.stringify([recipient, resume])}
          api={api}
          target={target}
          source={resume ? { id: resume } : { tickets: draft.tickets }}
        />
      )}
    </section>
  )
}

function QaHistory({ api, target, resume }: View & { resume(id: string): void }) {
  const [records, setRecords] = useState<AttachmentQaSummary[]>()
  const [detail, setDetail] = useState<AttachmentQaRecord>()
  const [error, setError] = useState("")
  const [confirmId, setConfirmId] = useState<string>()
  const [busy, setBusy] = useState(false)
  // The surrounding key unmounts this entire view on every target change.
  const [initialTarget] = useState(target)
  useLayoutEffect(() => {
    let live = true
    void api.list(initialTarget).then(
      (rows) => {
        if (live) setRecords(rows)
      },
      (cause) => {
        if (live) setError(message(cause))
      }
    )
    return () => {
      live = false
    }
  }, [api, initialTarget])

  async function visit(id: string, remove = false) {
    if (busy) return
    setBusy(true)
    setError("")
    try {
      if (remove) {
        await api.remove(target, id)
        setRecords((rows) => rows?.filter((row) => row.id !== id))
        setDetail(undefined)
      } else setDetail(await api.read(target, id))
    } catch (cause) {
      setError(message(cause))
    } finally {
      setConfirmId(undefined)
      setBusy(false)
    }
  }

  return (
    <div className="min-h-0 space-y-2 overflow-y-auto">
      {error && (
        <p role="alert" className="text-destructive">
          {error}
        </p>
      )}
      {!records && !error && <p role="status">正在查看问答历史…</p>}
      {records?.length === 0 && <p>当前会话和接收人还没有保存的问答。</p>}
      {detail && (
        <button
          type="button"
          className={action}
          disabled={busy}
          onClick={() => {
            setDetail(undefined)
            setConfirmId(undefined)
          }}
        >
          返回列表
        </button>
      )}
      {(detail ? [detail] : records)?.map((row) => (
        <div key={row.id} className="space-y-1 rounded-lg bg-muted/50 p-2">
          <button
            type="button"
            data-testid="attachment-qa-record"
            disabled={busy || !!detail}
            className="block w-full text-left"
            onClick={() => void visit(row.id)}
          >
            <strong>{row.files.join("、")}</strong>
            <div>
              {row.recipient} · {row.model} · {row.images ? "允许看图" : "仅文字"}
            </div>
            <div className="text-muted-foreground">
              {new Date(row.created).toLocaleString()} ·{" "}
              {new Date(row.expires).toLocaleDateString()} 到期
            </div>
          </button>
          {detail && <QaTurns record={detail} />}
          {confirmId === row.id ? (
            <>
              将删除这次问答及其本机原件，无法撤回已发送的内容。
              <button
                type="button"
                aria-label="确认删除附件问答"
                className={action + " text-destructive"}
                disabled={busy}
                onClick={() => void visit(row.id, true)}
              >
                确认删除
              </button>
              <button
                type="button"
                className={action}
                disabled={busy}
                onClick={() => setConfirmId(undefined)}
              >
                取消
              </button>
            </>
          ) : (
            <>
              {detail && (
                <button
                  type="button"
                  aria-label="继续附件问答"
                  className={primary}
                  disabled={busy}
                  onClick={() => resume(row.id)}
                >
                  继续问答
                </button>
              )}
              <button
                type="button"
                aria-label="删除附件问答"
                className={action}
                disabled={busy}
                onClick={() => setConfirmId(row.id)}
              >
                删除
              </button>
            </>
          )}
        </div>
      ))}
    </div>
  )
}

export function QaTurns({ record }: { record: AttachmentQaRecord }) {
  return record.turns.map((turn, i) => (
    <div key={i} data-testid="attachment-qa-turn" className="space-y-1 py-2">
      <p className="whitespace-pre-wrap font-medium">{turn.question}</p>
      <p className="whitespace-pre-wrap text-sm">{turn.answer}</p>
      {turn.status !== "answered" && (
        <p className="text-status-warning">
          {turn.status === "unknown"
            ? "结果未知，请核对。不会自动重发。"
            : turn.status === "failed"
              ? "回答失败。可选择支持工具的模型、减少材料或结束后自行直发。"
              : "已停止，已发送内容无法撤回。"}
        </p>
      )}
      <p className="text-muted-foreground">
        {record.recipient} ·{" "}
        {turn.evidence.length
          ? turn.evidence.join("、")
          : turn.status === "answered"
            ? "未读取附件正文或图片"
            : "没有已确认的读取位置"}
      </p>
    </div>
  ))
}

function QaEditor(props: View & { source: Parameters<AttachmentQaApi["prepare"]>[2] }) {
  const [{ api, target, source }] = useState(props)
  const session = useRef<AttachmentQaSession | null>(null)
  const [ready, setReady] = useState<AttachmentQaReady>()
  const [record, setRecord] = useState<AttachmentQaRecord>()
  const [question, setQuestion] = useState("")
  const [images, setImages] = useState(false)
  const [asking, setAsking] = useState(false)
  const [error, setError] = useState("")
  const transcript = useRef<HTMLDivElement>(null)

  useLayoutEffect(() => {
    const next = new AttachmentQaSession(api)
    session.current = next
    void next.prepare(target, source).then(
      (info) => {
        if (info && next === session.current) {
          setReady(info)
          setRecord(info.history)
          setImages(info.history?.images ?? false)
        }
      },
      (cause) => {
        if (session.current === next) setError(message(cause))
        next.close()
      }
    )
    return () => {
      session.current = null
      next.close()
    }
  }, [api, target, source])

  useLayoutEffect(() => {
    if (transcript.current) transcript.current.scrollTop = transcript.current.scrollHeight
  }, [record])

  function stop() {
    session.current?.close()
    session.current = null
    setError(
      asking
        ? "已停止等待。已发送的内容无法撤回，请在问答历史核对结果。"
        : "已取消读取。请重新打开问答。"
    )
    setAsking(false)
  }

  const canAsk = ready && !error && !asking && question.trim() && (ready.hasText || images)
  async function ask() {
    const current = session.current
    if (!canAsk || !current) return
    setAsking(true)
    try {
      const result = await current.ask(question.trim(), images)
      if (current !== session.current || !result) return
      setRecord(result)
      setQuestion("")
      if (result.turns.at(-1)?.status !== "answered") {
        current.close()
        setError("本次读取已结束。请在问答历史核对后继续，或重新打开问答。")
      }
    } catch (cause) {
      if (current !== session.current) return
      current.close()
      setError(message(cause))
    } finally {
      if (current === session.current) setAsking(false)
    }
  }

  return (
    <>
      {ready && (
        <div className="shrink-0 space-y-1">
          <strong>
            {ready.recipient} · {ready.model}
          </strong>
          <ol className="max-h-20 overflow-y-auto">
            {ready.files.map((file, i) => (
              <li key={i}>
                {i + 1}. {file}
              </li>
            ))}
          </ol>
          <p>
            首次提问会单独确认。模型可收到文件名、问题、近期问答及附件中任何可提取的文字。
            一次提问可能多次请求。
          </p>
          {ready.hasImages &&
            (ready.vision ? (
              <label className="inline-flex items-center gap-1">
                <input
                  type="checkbox"
                  aria-label="允许读取图片"
                  checked={images}
                  disabled={!!record || asking || !!error}
                  onChange={(e) => setImages(e.target.checked)}
                />
                允许模型按图号查看图片{!ready.hasText && "（含纯图文件，必选）"}
              </label>
            ) : (
              <p className="text-status-warning">
                当前模型不支持读取图片。
                {!ready.hasText && "请结束后移除纯图文件或改用视觉模型。"}
              </p>
            ))}
          {!!ready.missing.length && (
            <p className="max-h-16 overflow-y-auto text-status-warning">
              读取范围提示 · {ready.missing.join("、")}
            </p>
          )}
        </div>
      )}
      {record && (
        <div ref={transcript} className="min-h-24 overflow-y-auto border-t border-border">
          <QaTurns record={record} />
        </div>
      )}
      {error && (
        <p role="alert" className="shrink-0 text-destructive">
          {error} 可结束后重新进入。
        </p>
      )}
      <div className="flex shrink-0 items-end gap-2">
        <textarea
          aria-label="附件问题"
          autoFocus
          rows={2}
          maxLength={4096}
          className="min-w-0 flex-1 resize-none rounded-lg bg-muted px-3 py-2 text-sm"
          placeholder={record ? "继续追问…" : "输入附件问题…"}
          value={question}
          readOnly={asking || !!error}
          onChange={(event) => setQuestion(event.target.value)}
          onKeyDown={(event) => {
            if (
              event.key !== "Enter" ||
              event.shiftKey ||
              event.nativeEvent.isComposing ||
              event.keyCode === 229
            )
              return
            event.preventDefault()
            if (!event.repeat) void ask()
          }}
        />
        {!error && (!ready || asking) ? (
          <button type="button" aria-label="停止附件问答" className={action} onClick={stop}>
            {asking ? "等待回答" : "准备附件"} · 停止
          </button>
        ) : (
          <button
            type="button"
            aria-label="提交附件问题"
            className={primary}
            disabled={!canAsk}
            onClick={() => void ask()}
          >
            提问
          </button>
        )}
      </div>
    </>
  )
}
