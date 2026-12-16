import { useEffect, useLayoutEffect, useState } from "react"
import { attachmentModelName, describeRecipientDelivery, inspectAttachmentDelivery, type DeliveryCheck } from "@/lib/attachment-preflight"
import type { BotAttachmentRecipient } from "../../../../shared/bots/contracts"

/** Submission and dequeue query the Host again before freezing. */
export function AttachmentDeliveryNotice({ check, name, onPresented, models, selectedModel }: {
  onPresented: (recipients: BotAttachmentRecipient[] | undefined) => void
  models?: readonly { id: string; name: string }[]
  selectedModel?: string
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
        const model = attachmentModelName(recipient.scope.modelId, models)
        const [summary, ...files] = describeRecipientDelivery(recipient, name ?? (() => model))
        const switched = !name && selectedModel && selectedModel !== recipient.scope.modelId
        const needsAttention = recipient.scope.omittedImages > 0 || recipient.scope.textPlan?.partial ||
          recipient.fileSummaries?.some(file => file.excerptOnly || file.mode === "omitted" ||
            (file.mode === "images" && /\.pptx$/i.test(file.filename)))
        if (needsAttention || !files.length)
          return <div key={recipient.botId} className="whitespace-pre-line">{[summary, ...files].join("\n")}</div>
        return <details key={recipient.botId} className="max-w-full text-xs">
          <summary className="w-fit max-w-full cursor-pointer break-words hover:text-foreground">
            {switched ? `本次消息将使用 ${model} 处理` : name ? summary : "附件详情"}
          </summary>
          {!name && <div>{summary}</div>}
          <div className="whitespace-pre-line">{files.join("\n")}</div>
        </details>
      })}
        {state.allowTextOnly && <div>发送时需确认，可更换模型或保留草稿。</div>}</>}
  </div>
}
