import { documentBatchWarning, documentTickets } from "@/lib/attachment-qa"
import { presentationImageNotice, type FileAttachment } from "../../../../shared/file-attachment"
import { ChevronRight, Info } from "lucide-react"
import { useEffect, useLayoutEffect, useState } from "react"
import { attachmentModelName, describeRecipientDelivery, hasTextGap, inspectAttachmentDelivery, type DeliveryCheck } from "@/lib/attachment-preflight"
import type { BotAttachmentRecipient } from "../../../../shared/bots/contracts"

/** Submission and dequeue query the Host again before freezing. */
export function AttachmentDeliveryNotice({ check, name, onPresented, models, selectedModel, onChangeModel, documents }: {
  documents?: readonly FileAttachment[]
  onChangeModel?: () => void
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
  const current = state?.check === check ? state : undefined
  const batchWarning = documents && documentBatchWarning(documents)
  const recipients = current?.recipients ?? []
  const skipped = recipients.filter(item => item.scope.omittedImages)
  const first = recipients[0]
  const partial = recipients.some(item => hasTextGap(item.scope, item.fileSummaries))
  const missingOriginal = recipients.some(item => item.fileSummaries?.some(file => file.excerptOnly))
  const automaticSlides = documents && recipients.some(r => r.scope.capability === "vision") &&
    documentTickets(documents).some(ticket => documents.some(file =>
      file.attachmentId === ticket.attachmentId && /\.pp[ts][xm]$/i.test(file.filename) &&
      (file.embeddedImageCount || file.embeddedImages?.length)))
  const pptx = automaticSlides || recipients.some(item => item.fileSummaries?.some(file =>
    file.mode === "images" && /\.pp[ts][xm]$/i.test(file.filename)))
  const blocked = current?.error?.includes("没有可发送的正文或表格")
  const infoOnly = current?.error?.includes("附件仅含文件信息")
  const switched = !name && selectedModel && first && selectedModel !== first.scope.modelId
  const textReason = first?.scope.capability === "text" ? "当前模型不支持图片" : "暂时无法确认模型能否看图"
  const headline = skipped.length
    ? name ? `有 ${skipped.length} 位成员收不到图片`
      : `${textReason}，${first.scope.omittedImages} 张图片不会发送`
    : partial ? "部分正文不会随消息发送"
    : missingOriginal ? "部分文件只有文字摘要"
    : pptx && !documents?.some(file => file.visualNotice === presentationImageNotice)
      ? "幻灯片原图可能包含被裁掉的内容"
    : undefined
  const error = blocked ? "没有可发送的文字。请补充问题，或换用能看图的模型。"
    : infoOnly ? "请先输入问题，或换成可读取的文件。"
    : current?.error

  // Keep preflight and the submission baseline live even when there is nothing to announce.
  return <div role="status" data-attachment-preflight aria-busy={!current}
    className="flex min-w-0 shrink-0 items-start gap-2 px-1 pb-1 text-xs leading-5 text-muted-foreground empty:hidden">
    {error ? <span>{error}</span> : first && (switched || batchWarning || headline) && <div className="min-w-0">
      {switched && <p>本次消息将使用 {attachmentModelName(first.scope.modelId, models)} 处理</p>}
      {batchWarning && <p>{batchWarning}</p>}
      {headline && <details className="group/plan min-w-0 max-w-full">
        <summary className="flex w-fit max-w-full cursor-pointer list-none items-start gap-1.5 hover:text-foreground [&::-webkit-details-marker]:hidden">
          <Info className="mt-1 size-3 shrink-0" aria-hidden />
          <span className="min-w-0 break-words">{headline}{partial && skipped.length > 0 && "，部分正文不会随消息发送"}</span>
          <ChevronRight className="mt-1 size-3 shrink-0 transition-transform group-open/plan:rotate-90" aria-hidden />
        </summary>
        <div className="mt-1 max-h-[min(10rem,18vh)] space-y-2 overflow-y-auto border-l border-border pl-3 [overflow-wrap:anywhere]">
          {pptx && <p>{presentationImageNotice}</p>}
          {recipients.map(item => {
            const affected = item.fileSummaries?.filter(file =>
              file.excerptOnly ||
              (file.textCoverage && (name || file.textCoverage !== "full")) ||
              (file.imageCount > 0 && (item.scope.omittedImages > 0 || (name && skipped.length > 0))))
            if (!affected?.length) return null
            const [heading, ...files] = describeRecipientDelivery({ ...item, fileSummaries: affected }, name)
            return <div key={item.botId}>
              {name && <div className="font-medium text-foreground">{heading}</div>}
              {files.map((line, i) => <div key={i}>{line}</div>)}
            </div>
          })}
          {current?.allowTextOnly && <p>发送前会请你确认。</p>}
        </div>
      </details>}
    </div>}
    {(blocked || skipped.length > 0) && onChangeModel && (
      <button type="button" className="shrink-0 text-primary hover:underline" onClick={onChangeModel}>
        切换模型
      </button>
    )}
  </div>
}
