import { useEffect, useRef, useState } from "react"
import { FileText, Loader2, Users } from "lucide-react"
import { Dialog, DialogContent, DialogDescription, DialogTitle } from "@/components/ui/dialog"
import { botErrorMessage } from "@/lib/bot-error-message"
import { botFileSize, deliveryLabel } from "@/lib/bot-library-view"
import type { BotClient } from "../../../../shared/bots/contracts"
import {
  imFileScope,
  type BotImConversation,
  type BotImFileSource
} from "../../../../shared/bots/im-channel"
import type { BotFileDeliveryStatus } from "../../../../shared/bots/mock-channel"

export function BotImFileShare({
  client,
  group,
  source,
  name,
  size,
  onClose,
  onSent
}: {
  client: BotClient
  group: BotImConversation
  source: BotImFileSource
  name: string
  size: number
  onClose(): void
  onSent?(receipt: BotFileDeliveryStatus): void
}) {
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState("")
  const [receipt, setReceipt] = useState<BotFileDeliveryStatus>()
  const sending = useRef(false)
  const scope = imFileScope(group)
  const blocked = !scope || !group.connected || !client.im?.sendGroupFile
  const send = async () => {
    if (sending.current || !scope || !client.im?.sendGroupFile || blocked) return
    sending.current = true
    setBusy(true)
    setError("")
    try {
      if (receipt?.state === "failed" && client.im.retryFile) {
        await client.im.retryFile(group.botId, receipt.id, group.id)
        setReceipt({ ...receipt, state: "pending", retrying: true })
      } else {
        const result = await client.im.sendGroupFile(scope, source)
        if (onSent) onSent(result)
        else setReceipt(result)
      }
    } catch (e) {
      setError(botErrorMessage(e, "文件发送失败，请重试。"))
    } finally {
      setBusy(false)
      sending.current = false
    }
  }

  // Library shares have no message turn. Observe the same durable outbox receipt as a card.
  const watching =
    receipt && ["pending", "sending", "accepted"].includes(receipt.state) ? receipt.id : undefined
  const { botId, bindingId, bindingVersion, threadId } = scope ?? {}
  useEffect(() => {
    const im = client.im
    if (!watching || !botId || !bindingId || bindingVersion === undefined || !threadId ||
        (!im?.groupFileStatuses && !im?.fileStatuses)) return
    const target = { botId, bindingId, bindingVersion, threadId }
    let disposed = false
    let timer: ReturnType<typeof setTimeout> | undefined
    const refresh = () => {
      if (timer) return
      timer = setTimeout(async () => {
        timer = undefined
        try {
          const rows = im.groupFileStatuses
            ? await im.groupFileStatuses(target, [], watching)
            : await im.fileStatuses!(target.botId, target.threadId, watching)
          const latest = rows.find((item) => item.id === watching)
          if (!disposed && latest) setReceipt(latest)
        } catch {
          /* Keep the last verified state. */
        }
      }, 250)
    }
    const unsubscribe = client.subscribe(refresh)
    refresh()
    return () => {
      disposed = true
      clearTimeout(timer)
      unsubscribe()
    }
  }, [client, watching, botId, bindingId, bindingVersion, threadId])

  const retry = receipt?.state === "failed" && client.im?.retryFile
  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open && !busy) onClose()
      }}
    >
      <DialogContent className="bot-dialog bot-share-dialog" data-bot-popup>
        <DialogTitle>发送到群</DialogTitle>
        <DialogDescription className="sr-only">
          仅发送选中的文件，聊天记录不会一起发送。
        </DialogDescription>
        <section className="bot-share-work-result">
          <div className="bot-share-caption">接收群</div>
          <div className="bot-share-recipient">
            <Users size={16} />
            <strong>{group.title}</strong>
          </div>
          <div className="bot-share-caption">文件</div>
          <div className="bot-im-file-confirm">
            <FileText size={19} strokeWidth={1.5} />
            <span>{name}</span>
            <small>{botFileSize(size)}</small>
          </div>
          <p className="mt-3 text-xs text-muted-foreground" role="status">
            {receipt
              ? deliveryLabel(receipt)
              : blocked
                ? "招乎群未连接，请连接后重试。"
                : "只发文件，不附带聊天记录，也不触发 Bot 回复。"}
          </p>
          {error && (
            <p role="alert" className="mt-2 text-xs text-destructive">
              {error}
            </p>
          )}
          <div className="bot-share-actions">
            <button type="button" disabled={busy} onClick={onClose}>
              {receipt ? "关闭" : "取消"}
            </button>
            {(!receipt || retry) && (
              <button
                type="button"
                disabled={busy || blocked}
                className="bot-share-submit inline-flex items-center gap-2"
                onClick={() => void send()}
              >
                {busy && <Loader2 className="animate-spin" size={15} />}
                {busy ? "发送中…" : retry ? "重试发送" : "发送到群"}
              </button>
            )}
          </div>
        </section>
      </DialogContent>
    </Dialog>
  )
}
