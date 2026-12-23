import { X } from "lucide-react"
import { draftSelectionLabel } from "@/lib/draft-selection"
import type { DraftSelectionProps } from "./DraftDocumentPreview"
import type { FileAttachment } from "../../../../shared/file-attachment"
import { AttachmentImagePreview, type DraftFigureReader } from "./AttachmentImagePreview"

export function DraftAttachmentCard({ file, read, onRemove, disabled, onReselect, reselectDisabled, pendingText, canReadMore, textPreview, ...options }: DraftSelectionProps & {
  file: FileAttachment
  textPreview?: FileAttachment
  read: DraftFigureReader
  onRemove: () => void
  disabled?: boolean
  onReselect?: () => void
  reselectDisabled?: boolean
  pendingText?: boolean
  canReadMore?: boolean
}) {
  const excerpt = !file.fileInfoOnly && file.originalUnavailable && !file.botInputId
  // A Bot draft has a shared preview. Only the recipient preflight knows each delivered length.
  // A text budget refresh must not replace the image reader and close an expanded gallery.
  const text = file.attachmentId && file.draftTextToken &&
    textPreview?.attachmentId === file.attachmentId && textPreview.draftTextToken === file.draftTextToken
    ? textPreview : file
  const partial = !canReadMore && !pendingText && text.truncated && !file.draftImageOnly &&
    !(file.fairText && file.botInputId) &&
    (!file.selection || file.selection.text === "auto")
  const label = draftSelectionLabel(file)
  const warning = [text.visualNotice, partial && (text.content.length ? "仅发送部分正文" : "未发送附件正文"),
    excerpt && "仅文本"].filter(Boolean).join(" · ")
  return <li data-draft-attachment className="group/file relative flex max-w-full shrink-0 flex-col gap-1 text-xs">
    <AttachmentImagePreview attachment={file} read={read}
      {...options} onSelect={disabled ? undefined : options.onSelect}
      preview={!file.selection && text.content.length > file.content.length ? text : file} />
    <button type="button" onClick={onRemove} disabled={disabled}
      aria-label={"移除附件 " + file.filename} title="移除附件"
      className="absolute right-1 top-1 grid size-6 place-items-center rounded-full border border-border bg-background text-foreground opacity-0 shadow-sm transition-opacity hover:bg-muted focus-visible:opacity-100 group-hover/file:opacity-100 group-focus-within/file:opacity-100 disabled:opacity-50 [@media(hover:none)]:opacity-100">
      <X className="size-3.5" />
    </button>
    {label && <span className="max-w-[120px] truncate text-muted-foreground" title={label}>{label}</span>}
    {warning && <span className="max-w-[120px] break-words text-status-warning" title={warning}>{warning}</span>}
    {excerpt && onReselect && <button type="button" className="self-start text-primary hover:underline disabled:opacity-50"
      aria-label={"重新选择原文件 " + file.filename} disabled={reselectDisabled} onClick={onReselect}>重新选择</button>}
  </li>
}
