import { X } from "lucide-react"
import { hasPartialDirectText } from "@/lib/attachment-preflight"
import { draftSelectionLabel } from "@/lib/draft-selection"
import type { DraftPreviewProps } from "./DraftDocumentPreview"
import { presentationImageNotice, readableAttachmentName, type FileAttachment } from "../../../../shared/file-attachment"
import { AttachmentImagePreview, type DraftFigureReader } from "./AttachmentImagePreview"

export function DraftAttachmentCard({ file, read, onRemove, disabled, onReselect, reselectDisabled, deferredBatch, ...options }: DraftPreviewProps & {
  file: FileAttachment
  read: DraftFigureReader
  onRemove: () => void
  disabled?: boolean
  onReselect?: () => void
  reselectDisabled?: boolean
  deferredBatch?: boolean
}) {
  const excerpt = !file.fileInfoOnly && file.originalUnavailable && !file.botInputId
  const label = draftSelectionLabel(file)
  // Legacy Bot uploads have no per-recipient text plan. Only the imported excerpt can be sent.
  const limitedBot = file.botInputId && !file.fairText && hasPartialDirectText(file)
  // A deferred batch skips the shared preflight banner, including for older slide decks.
  const slideImages = file.selection?.figures.length ||
    (!file.deferredDocument && (file.embeddedImageCount || file.embeddedImages?.length))
  return <li data-draft-attachment className="group/file relative flex max-w-full shrink-0 flex-col gap-1 text-xs">
    <AttachmentImagePreview attachment={file} read={read} {...options} />
    <button type="button" onClick={onRemove} disabled={disabled}
      aria-label={"移除附件 " + readableAttachmentName(file.filename)} title="移除附件"
      className="absolute right-1 top-1 grid size-6 place-items-center rounded-full border border-border bg-background text-foreground opacity-0 shadow-sm transition-opacity hover:bg-muted focus-visible:opacity-100 group-hover/file:opacity-100 group-focus-within/file:opacity-100 disabled:opacity-50 [@media(hover:none)]:opacity-100">
      <X className="size-3.5" />
    </button>
    {label && <span className="max-w-[120px] truncate text-muted-foreground" title={label}>{label}</span>}
    {limitedBot && <span className="max-w-[120px] text-status-warning">
      {file.content ? "本次只发送正文片段" : "本次不含正文"}
    </span>}
    {deferredBatch && !!slideImages && /\.pp[ts][xm]$/i.test(file.filename) &&
      <span className="max-w-[120px] text-status-warning">{presentationImageNotice}</span>}
    {excerpt && <span className="text-status-warning">仅文本</span>}
    {excerpt && onReselect && <button type="button" className="self-start text-primary hover:underline disabled:opacity-50"
      aria-label={"重新选择原文件 " + readableAttachmentName(file.filename)} disabled={reselectDisabled} onClick={onReselect}>重新选择</button>}
  </li>
}
