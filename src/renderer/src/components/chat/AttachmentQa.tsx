import { QaTurns } from "./LegacyAttachmentTurns"
import { listArchiveEntries } from "@/lib/attachment-qa"
import { useLayoutEffect, useState } from "react"
import type {
  AttachmentQaApi,
  AttachmentQaRecord,
  AttachmentQaSummary,
  AttachmentQaTarget
} from "../../../../shared/attachment-qa"
import type { FileJobScope } from "../../../../shared/file-jobs"

const action =
  "inline-flex items-center gap-1 rounded-md px-2 py-1 hover:bg-muted disabled:opacity-50"

type ArchiveEntry = AttachmentQaSummary & { target: AttachmentQaTarget }

export function AttachmentArchive({ scope, members }: { scope: FileJobScope; members?: string[] }) {
  const api = window.api.file?.attachmentQa
  const [open, setOpen] = useState(false)
  const [revision, setRevision] = useState(0)
  useLayoutEffect(() => {
    if (!api || !open) return
    const reset = () => setRevision((value) => value + 1)
    const offAccount = window.api.models.onUserInfoChanged(reset)
    const offModel = window.api.models.onChanged(reset)
    return () => {
      offAccount()
      offModel()
    }
  }, [api, open])
  if (!api || scope.kind === "bot" || !scope.fairText || !scope.entry || scope.entry === "bot-new") return null
  const targets = members ? members.map((recipient) => ({ scope, recipient })) : [{ scope }]
  return (
    <details
      className="min-w-0 rounded-lg px-2 py-2 text-sm [overflow-wrap:anywhere]"
      onToggle={(event) => setOpen(event.currentTarget.open)}
    >
      <summary className="cursor-pointer font-medium">会话附件</summary>
      {open && <Archive key={JSON.stringify([targets, revision])} api={api} targets={targets} />}
    </details>
  )
}

function Archive({ api, targets }: { api: AttachmentQaApi; targets: AttachmentQaTarget[] }) {
  const [records, setRecords] = useState<ArchiveEntry[]>()
  const [detail, setDetail] = useState<AttachmentQaRecord>()
  const [error, setError] = useState("")
  const [confirmId, setConfirmId] = useState<string>()
  const [busy, setBusy] = useState(false)
  const [partial, setPartial] = useState(false)
  const [initialTargets] = useState(targets)
  useLayoutEffect(() => {
    let live = true
    void listArchiveEntries(api, initialTargets)
      .then((result) => {
        if (!live) return
        setPartial(result.partial)
        setRecords(result.rows)
      })
      .catch(() => {
        if (live) setError("无法读取会话附件，请收起后重试。")
      })
    return () => {
      live = false
    }
  }, [api, initialTargets])

  async function visit(id: string, remove = false) {
    const target = records?.find((row) => row.id === id)?.target
    if (!target || busy) return
    setBusy(true)
    setError("")
    try {
      if (remove) {
        await api.remove(target, id)
        setRecords((rows) => rows?.filter((row) => row.id !== id))
        setDetail(undefined)
      } else setDetail(await api.read(target, id))
    } catch {
      setError("无法访问这条记录，请检查它是否已过期或被删除。")
    } finally {
      setConfirmId(undefined)
      setBusy(false)
    }
  }

  if (!records) return <p role="status">{error || "正在读取…"}</p>
  if (!records.length && !partial) return <p className="text-muted-foreground">暂无本机保存的附件</p>
  return (
    <div className="mt-2 max-h-[40vh] space-y-2 overflow-y-auto text-xs">
      {partial && (
        <p role="status">部分群成员的附件暂时无法加载，请收起后重试。</p>
      )}
      {error && (
        <p role="alert" className="text-destructive">
          {error}
        </p>
      )}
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
      {(detail ? [detail] : records).map((row) => (
        <div key={row.id} className="space-y-1 rounded-lg bg-muted/50 p-2">
          <button
            type="button"
            data-testid="attachment-qa-record"
            disabled={busy || !!detail || row.inline}
            className="block w-full text-left"
            onClick={() => void visit(row.id)}
          >
            <strong>{row.files.join("、")}</strong>
            {!row.inline && <div>旧版问答 · {row.recipient}</div>}
            {row.inline && initialTargets[0]?.recipient && <div>{row.recipient}</div>}
            <div className="text-muted-foreground">
              本机已保存 · {new Date(row.created).toLocaleString()}
            </div>
            <div className="text-muted-foreground">
              {new Date(row.expires).toLocaleDateString()} 到期
            </div>
          </button>
          {detail && <QaTurns record={detail} />}
          {confirmId === row.id ? (
            <>
              {row.inline ? "将删除本机原件。" : "将删除这次问答及其本机原件。"}
              已发送的内容无法撤回。
              <button
                type="button"
                aria-label={row.inline ? "确认删除本机原件" : "确认删除附件问答"}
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
            <button
              type="button"
              aria-label={row.inline ? "删除本机原件" : "删除附件问答"}
              className={action}
              disabled={busy}
              onClick={() => setConfirmId(row.id)}
            >
              删除
            </button>
          )}
        </div>
      ))}
    </div>
  )
}
