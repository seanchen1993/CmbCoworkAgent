import { useEffect, useRef, useState } from "react"
import type { PreviewFigure, PreviewReader, SentDocumentReader } from "../../../../shared/attachment-preview"
import { loadVisibleMessageImages, sharePreviewReads } from "@/lib/load-visible-message-images"
import { Check, Clock3 } from "lucide-react"
import { deliveryReceiptLabel, describeDelivery, hasTextGap } from "@/lib/attachment-preflight"
import type { AttachmentDeliveryScope, AttachmentReceiptStatus } from "../../../../shared/attachment-delivery"
import { AttachmentFigureList, PlainAttachmentCards } from "./AttachmentFigureList"

export function AttachmentReceipt({ scope, status }: {
  scope: AttachmentDeliveryScope; status?: AttachmentReceiptStatus
}) {
  if (status === "stopped-unconfirmed" || status === "stopped-unsent")
    return <span data-attachment-receipt className="order-last text-xs text-muted-foreground">
      {deliveryReceiptLabel(status)}
    </span>
  const label = deliveryReceiptLabel(status) + " · " + describeDelivery(scope)
  if (scope.omittedImages && (!status || status === "pending" || status === "confirmed"))
    return <span data-attachment-receipt className="order-last text-xs text-muted-foreground" title={label}>
      {deliveryReceiptLabel(status)} · {scope.omittedImages} 张图片未发送
      {hasTextGap(scope) && " · 正文不完整"}
    </span>
  if (status && status !== "pending" && status !== "confirmed")
    return <div data-attachment-receipt className="max-w-full break-words text-xs text-status-warning">{label}</div>
  const Icon = status === "confirmed" ? Check : Clock3
  return <details data-attachment-receipt className="group/receipt order-last max-w-full text-xs text-muted-foreground">
    <summary className="ml-auto flex w-fit cursor-pointer items-center gap-1 hover:text-foreground" title={label}>
      <Icon className="size-3.5" aria-hidden />
      <span className="sr-only group-open/receipt:not-sr-only">{label}</span>
    </summary>
  </details>
}

export function MessageImageGallery({ sourceKey, read, names, infoPositions, readDocument }: {
  sourceKey: string; read: PreviewReader; names?: string[]; infoPositions?: number[]; readDocument?: SentDocumentReader
}) {
  return <MessageFigures key={sourceKey} read={read} names={names} infoPositions={infoPositions} readDocument={readDocument} />
}

function MessageFigures({ read, names, infoPositions, readDocument }: { read: PreviewReader; names?: string[]; infoPositions?: number[]; readDocument?: SentDocumentReader }) {
  const root = useRef<HTMLDivElement>(null)
  const [figures, setFigures] = useState<PreviewFigure[] | null>()
  const [attempt, setAttempt] = useState(0)
  // The keyed component owns exactly one authorized message.
  const [source] = useState(() => ({ manifest: () => read({ kind: "manifest" }), pixels: sharePreviewReads(read), readDocument }))
  useEffect(() => {
    if (!root.current) return
    return loadVisibleMessageImages(root.current, source.manifest, setFigures, "0px")
  }, [source, attempt])
  if (!names?.length && figures?.length === 0) return null
  return <div ref={root} data-testid="message-image-gallery" className="flex min-h-px min-w-px max-w-full flex-wrap justify-end gap-2">
    {figures && <AttachmentFigureList inline readDocument={source.readDocument} names={names} infoPositions={infoPositions} figures={figures} read={source.pixels} />}
    {!figures && names && <PlainAttachmentCards names={names} infoPositions={infoPositions} />}
    {figures === null && <button type="button" className="text-xs text-muted-foreground underline"
      onClick={() => { setFigures(undefined); setAttempt(n => n + 1) }}>图片加载失败，点击重试</button>}
  </div>
}
