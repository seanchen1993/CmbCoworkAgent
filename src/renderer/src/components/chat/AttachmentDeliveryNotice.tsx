import { useEffect, useLayoutEffect, useState } from "react"
import { describeRecipientDelivery, inspectAttachmentDelivery, type DeliveryCheck } from "@/lib/attachment-preflight"
import type { BotAttachmentRecipient } from "../../../../shared/bots/contracts"

/** Submission and dequeue query the Host again before freezing. */
export function AttachmentDeliveryNotice({ check, name, onPresented }: {
  onPresented: (recipients: BotAttachmentRecipient[] | undefined) => void
  check: DeliveryCheck
  name?: (id: string) => string
}) {
  const [state, setState] = useState<{ check: DeliveryCheck; error?: string;
    recipients?: BotAttachmentRecipient[]; allowTextOnly?: boolean }>()
  useEffect(() => {
    let current = true
    const timer = setTimeout(() => {
      void inspectAttachmentDelivery(check).then(result => {
        if (current) setState({ check, ...result })
      }, cause => {
        if (current) setState({ check, error: cause instanceof Error ? cause.message : "附件发送范围暂不可用" })
      })
    }, 180)
    return () => { current = false; clearTimeout(timer) }
  }, [check])
  useLayoutEffect(() => {
    if (state?.check === check && state.recipients) onPresented(state.recipients)
  }, [state, check, onPresented])
  useLayoutEffect(() => () => onPresented(undefined), [onPresented])
  return <div role="status" className="text-xs text-muted-foreground">
    {state?.check !== check ? "正在核对附件发送范围…" : state.error ||
      <>{state.recipients?.map(recipient => {
        const [summary, ...files] = describeRecipientDelivery(recipient, name)
        const needsAttention = recipient.scope.omittedImages > 0 ||
          recipient.fileSummaries?.some(file => file.excerptOnly || file.mode === "omitted")
        if (needsAttention || !files.length)
          return <div key={recipient.botId} className="whitespace-pre-line">{[summary, ...files].join("\n")}</div>
        return <details key={recipient.botId}>
          <summary className="cursor-pointer">{summary} · 查看投递详情</summary>
          <div className="whitespace-pre-line">{files.join("\n")}</div>
        </details>
      })}
        {state.allowTextOnly && <div>发送时需确认，可更换模型或保留草稿。</div>}</>}
  </div>
}
