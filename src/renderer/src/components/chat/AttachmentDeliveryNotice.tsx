import { ChevronRight, Info } from "lucide-react"
import { useEffect, useLayoutEffect, useState } from "react"
import { attachmentModelName, describeRecipientDelivery, inspectAttachmentDelivery, type DeliveryCheck } from "@/lib/attachment-preflight"
import type { BotAttachmentRecipient } from "../../../../shared/bots/contracts"

/** Submission and dequeue query the Host again before freezing. */
export function AttachmentDeliveryNotice({ check, name, onPresented, models, selectedModel, onChangeModel }: {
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
  const recipients = current?.recipients ?? []
  const skipped = recipients.filter(item => item.scope.omittedImages)
  const first = recipients[0]
  const info = first?.fileSummaries?.filter(file => file.mode === "info") ?? []
  const partial = recipients.some(item => item.scope.textPlan?.partial)
  const missingOriginal = recipients.some(item => item.fileSummaries?.some(file => file.excerptOnly))
  const pptx = recipients.some(item => item.fileSummaries?.some(file =>
    file.mode === "images" && /\.pptx$/i.test(file.filename)))
  const blocked = current?.error?.includes("没有可发送的正文或表格")
  const infoOnly = current?.error?.includes("附件仅含文件信息")
  const switched = !name && selectedModel && first && selectedModel !== first.scope.modelId
  const attention = Boolean(skipped.length || info.length || partial || missingOriginal || pptx)
  const details = recipients.map(item => describeRecipientDelivery(item,
    name ?? (() => attachmentModelName(item.scope.modelId, models))))
  const textReason = first?.scope.capability === "text" ? "当前模型不支持图片" : "暂时无法确认模型能否看图"
  const headline = skipped.length
    ? name ? `有 ${skipped.length} 位成员收不到图片`
      : `${textReason}，${first.scope.omittedImages} 张图片不会发送`
    : info.length ? `${info.length} 个文件只发送文件名和大小`
    : partial ? "部分附件内容不会发送"
    : missingOriginal ? "部分文件只有文字摘要"
    : pptx ? "幻灯片中的图片可能与原文不同"
    : switched ? `本次消息将使用 ${attachmentModelName(first.scope.modelId, models)} 处理`
    : "附件详情"
  const summary = partial && (skipped.length || info.length) ? headline + "，部分正文不会发送" : headline
  const error = blocked ? "没有可发送的文字。请补充问题，或换用能看图的模型。"
    : infoOnly ? "模型只能看到文件名和大小。请先输入问题，或换成可读取的文件。"
    : current?.error

  return <div role="status" className="flex min-w-0 shrink-0 items-start gap-2 px-1 pb-1 text-xs leading-5 text-muted-foreground">
    {!current ? "正在检查附件…" : error ? <span>{error}</span> : !!recipients.length && (
      <details className="group/plan min-w-0 max-w-full">
        <summary className="flex w-fit max-w-full cursor-pointer list-none items-start gap-1.5 hover:text-foreground [&::-webkit-details-marker]:hidden">
          {attention && <Info className="mt-1 size-3 shrink-0" aria-hidden />}
          <span className="min-w-0 break-words">{summary}</span>
          {attention && <span className="shrink-0">详情</span>}
          <ChevronRight className="mt-1 size-3 shrink-0 transition-transform group-open/plan:rotate-90" aria-hidden />
        </summary>
        <div className="mt-1 max-h-[min(10rem,18vh)] space-y-2 overflow-y-auto border-l border-border pl-3 [overflow-wrap:anywhere]">
          {details.map(([heading, ...files], index) => <div key={index}>
            <div className="font-medium text-foreground">{heading}</div>
            {files.map((line, i) => <div key={i}>{line}</div>)}
          </div>)}
          {current.allowTextOnly && <p>发送前会请你确认。</p>}
        </div>
      </details>
    )}
    {(blocked || skipped.length > 0) && onChangeModel && (
      <button type="button" className="shrink-0 text-primary hover:underline" onClick={onChangeModel}>
        切换模型
      </button>
    )}
  </div>
}
