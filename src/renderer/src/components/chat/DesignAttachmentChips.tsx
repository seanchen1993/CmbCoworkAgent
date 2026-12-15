import { useCallback, useEffect, useRef, useState } from "react"
import { Layers } from "lucide-react"
import { toast } from "sonner"
import {
  formatDesignSnapshotPrompt,
  type DesignComposerHandoff,
  type DesignComposerHandoffs
} from "@/lib/design-attachment-handoff"
import { cn } from "@/lib/utils"
import { designAttachmentGuidance, type DesignAttachmentStatus, type SnapshotRef } from "../../../../shared/design-capability"

export function DesignAttachmentChips({
  threadId,
  running,
  input,
  setInput,
  handoffs,
  prefillReady,
  canPrefill,
  canApplyHandoff,
  onApplyHandoff,
  onClearHandoff,
  onConfirmAttachment,
  className
}: {
  threadId: string
  running: boolean
  input: string
  setInput: (input: string) => void
  handoffs?: DesignComposerHandoffs
  prefillReady: boolean
  canPrefill: boolean
  canApplyHandoff: boolean
  onApplyHandoff: (
    handoff: DesignComposerHandoff,
    action: "prefill" | "insert" | "prompt",
    isAvailable: () => boolean
  ) => Promise<void>
  onClearHandoff: (snapshotId: string) => void
  onConfirmAttachment: (ref: SnapshotRef) => void
  className?: string
}) {
  const [attachments, setAttachments] = useState<SnapshotRef[]>([])
  const [inactive, setInactive] = useState<Exclude<DesignAttachmentStatus, { state: "active" }>[]>([])
  const [renewing, setRenewing] = useState<string>()
  const confirmed = useRef<SnapshotRef[]>([])
  const listRequest = useRef<AbortController | null>(null)
  const attempted = useRef(new Set<string>())
  const [refresh, setRefresh] = useState(0)
  const [revoking, setRevoking] = useState<string>()
  const api = window.api.threads

  const reload = useCallback(() => {
    listRequest.current?.abort()
    setRefresh((version) => version + 1)
  }, [])

  useEffect(() => {
    if (!api.listDesignAttachments) return
    const unsubscribe = api.onDesignAttachmentsChanged?.((changedThreadId) => {
      if (changedThreadId !== threadId) return
      confirmed.current = []
      reload()
    })
    window.addEventListener("focus", reload)
    return () => {
      unsubscribe?.()
      window.removeEventListener("focus", reload)
      confirmed.current = []
    }
  }, [api, reload, threadId])

  useEffect(() => {
    if (!api.listDesignAttachments || revoking !== undefined) return
    const request = new AbortController()
    listRequest.current = request
    void api.listDesignAttachments(threadId).then(
      (refs) => {
        if (request.signal.aborted) return
        confirmed.current = refs
        setAttachments(refs)
        for (const ref of refs) onConfirmAttachment(ref)
      },
      () => {
        if (request.signal.aborted) return
        confirmed.current = []
        setAttachments([])
      }
    )
    if (api.inspectDesignAttachments) {
      void api.inspectDesignAttachments(threadId).then(items => {
        if (!request.signal.aborted) setInactive(items.filter(item => item.state !== "active"))
      }).catch(() => undefined)
    }
    // Keep the last confirmed refs usable while a focus refresh is pending.
    return () => request.abort()
  }, [api, onConfirmAttachment, refresh, revoking, running, threadId])

  const isAttachmentAvailable = useCallback(
    (snapshotId: string) =>
      confirmed.current.some(
        (ref) => ref.snapshotId === snapshotId && Date.parse(ref.expiresAt) > Date.now()
      ),
    []
  )

  useEffect(() => {
    if (!attachments.length) return
    const nextExpiry = Math.min(...attachments.map((ref) => Date.parse(ref.expiresAt)))
    const timer = window.setTimeout(
      () => {
        const now = Date.now()
        const isCurrent = (ref: SnapshotRef) => Date.parse(ref.expiresAt) > now
        confirmed.current = confirmed.current.filter(isCurrent)
        setAttachments((refs) => refs.filter(isCurrent))
        reload()
      },
      Math.max(0, nextExpiry - Date.now())
    )
    return () => window.clearTimeout(timer)
  }, [attachments, reload])

  useEffect(() => {
    if (!prefillReady || !handoffs) return
    const pending = Object.values(handoffs).filter(
      ({ snapshotId }) => !attempted.current.has(snapshotId) && isAttachmentAvailable(snapshotId)
    )
    for (const handoff of pending) attempted.current.add(handoff.snapshotId)
    const [next] = pending
    if (!next || !canPrefill) return
    void onApplyHandoff(next, "prefill", () => isAttachmentAvailable(next.snapshotId))
  }, [attachments, canPrefill, handoffs, isAttachmentAvailable, onApplyHandoff, prefillReady])

  async function revoke(snapshotId: string) {
    listRequest.current?.abort()
    setRevoking(snapshotId)
    confirmed.current = confirmed.current.filter((ref) => ref.snapshotId !== snapshotId)
    try {
      await api.revokeDesignAttachment(threadId, snapshotId)
      onClearHandoff(snapshotId)
      setAttachments((refs) => refs.filter((ref) => ref.snapshotId !== snapshotId))
    } catch {
      toast.error("无法撤销设计附件，请重试")
    } finally {
      setRevoking(undefined)
      reload()
    }
  }

  async function renew(snapshotId: string) {
    if (renewing) return
    setRenewing(snapshotId)
    try {
      const ref = await api.renewDesignAttachment(threadId, snapshotId)
      onConfirmAttachment(ref)
      toast.success("已恢复此会话的设计快照")
    } catch (error) {
      toast.error(error instanceof Error ? error.message : "无法恢复快照，请从画布重新附加")
    } finally {
      setRenewing(undefined)
      reload()
    }
  }

  async function copyPrompt(prompt: string) {
    try {
      await navigator.clipboard.writeText(prompt)
      toast.success("已复制设计提示，仅可在当前编码会话使用", { duration: 1800 })
    } catch {
      toast.error("无法复制设计提示，请重试")
    }
  }

  if (!attachments.length && !inactive.length) return null
  const actionClass =
    "shrink-0 rounded px-1 text-muted-foreground hover:text-foreground disabled:opacity-50"
  return (
    <ul aria-label="设计附件" className={cn("flex flex-wrap gap-1.5 px-3 pt-2.5", className)}>
      {attachments.map((ref) => {
        const handoff = handoffs?.[ref.snapshotId]
        const isAvailable = () => isAttachmentAvailable(ref.snapshotId)
        const promptDisabled = revoking === ref.snapshotId || (Boolean(handoff) && !canApplyHandoff)
        const apply = (action: "insert" | "prompt") => {
          if (handoff) {
            void onApplyHandoff(handoff, action, isAvailable)
            return
          }
          if (!isAvailable()) return
          const prompt = formatDesignSnapshotPrompt(ref)
          if (!input.trim()) setInput(prompt)
          else void copyPrompt(prompt)
        }
        return (
          <li
            key={ref.snapshotId}
            className="inline-flex max-w-full items-center gap-1.5 rounded-md border bg-background px-2 py-1 text-xs"
          >
            <Layers className="size-3.5 shrink-0 text-muted-foreground" aria-hidden="true" />
            <span className="truncate" title={`${ref.snapshotId} · 仅可在当前编码会话使用`}>
              设计快照 · 修订 {ref.source.revision} · {ref.snapshotId.slice(0, 8)}
            </span>
            <button
              type="button"
              className={actionClass}
              disabled={promptDisabled}
              onClick={() => void apply("insert")}
            >
              {handoff ? "插入生成请求" : "使用提示"}
            </button>
            {handoff?.skill && (
              <button
                type="button"
                className={actionClass}
                disabled={promptDisabled}
                onClick={() => void apply("prompt")}
              >
                仅插入提示
              </button>
            )}
            {handoff && (
              <button
                type="button"
                className={actionClass}
                title="仅可在当前编码会话使用"
                onClick={() => { if (isAvailable()) void copyPrompt(handoff.prompt) }}
              >
                复制提示
              </button>
            )}
            <button
              type="button"
              className={actionClass}
              disabled={revoking !== undefined}
              onClick={() => void revoke(ref.snapshotId)}
            >
              {revoking === ref.snapshotId ? "撤销中…" : "撤销"}
            </button>
          </li>
        )
      })}
      {inactive.filter(item => !attachments.some(ref => ref.snapshotId === item.snapshotId)).map(item => (
        <li key={item.snapshotId} className="inline-flex items-center gap-1.5 rounded-md border px-2 py-1 text-xs">
          <span title={item.snapshotId}>{designAttachmentGuidance(item.state)}</span>
          {item.renewable && (
            <button type="button" className={actionClass} disabled={running || renewing !== undefined}
              onClick={() => void renew(item.snapshotId)}>
              {item.state === "workspace-revoked" ? "重新授权设计快照" : "续期设计快照"}
            </button>
          )}
        </li>
      ))}
    </ul>
  )
}
