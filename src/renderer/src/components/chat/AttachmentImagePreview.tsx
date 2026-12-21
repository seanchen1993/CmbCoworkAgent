import { useMemo, useState } from "react"
import { botPreviewFigureId, type PreviewFigure, type PreviewPixels } from "../../../../shared/attachment-preview"
import { attachmentImages, MAX_CHAT_IMAGE_REFERENCES, type FileAttachment } from "../../../../shared/file-attachment"
import { sharePreviewReads } from "@/lib/load-visible-message-images"
import { FigurePage } from "./AttachmentFigureList"
import { DraftDocumentPreview, type DraftSelectionProps } from "./DraftDocumentPreview"

export type DraftFigureReader = (file: FileAttachment, query: PreviewPixels) => Promise<PreviewFigure[]>

export function AttachmentImagePreview({ attachment, read, preview, ...options }: DraftSelectionProps & {
  attachment: FileAttachment
  read: DraftFigureReader
  preview: FileAttachment
}) {
  const source = useMemo(() => {
    const refs = attachmentImages(attachment)
    const input = attachment.botInputId
    const recorded = input ? attachment.embeddedImageCount ?? 0 : attachment.embeddedImages?.length ?? 0
    const count = Number.isInteger(recorded) && recorded > 0 && recorded <= MAX_CHAT_IMAGE_REFERENCES ? recorded : 0
    const direct = input ? /^image\/(png|jpeg|webp)$/.test(attachment.mimeType) : Boolean(attachment.image)
    const figures = Array.from({ length: count || (direct ? 1 : 0) }, (_, index): PreviewFigure => ({
      id: input ? botPreviewFigureId(input, index) : refs[index].id, available: true,
      filename: refs[index]?.filename ?? (count ? attachment.filename + " · 图片 " + (index + 1) : attachment.filename),
      ...(count ? { group: attachment.filename, parentAttachmentId: input ?? refs[0].id, figureIndex: index } : {})
    }))
    return { direct, figures, pixels: sharePreviewReads(query => read(attachment, query)) }
  }, [attachment, read])
  // A change of range keeps the portal, the original preview ticket and the current scroll.
  const identity = attachment.selection && (attachment.draftTextToken || attachment.botInputId)
  const [binding, setBinding] = useState({ source, identity, read, version: 0 })
  if (binding.source !== source &&
    (!identity || binding.identity !== identity || binding.read !== read)) {
    setBinding({ source, identity, read, version: binding.version + 1 })
    return null
  }
  if (source.direct) return <FigurePage key={binding.version} figures={source.figures}
    read={source.pixels} inline={false} tile />
  return <DraftDocumentPreview key={binding.version} file={attachment} fallback={preview} {...options}
    figures={binding.source.figures} read={binding.source.pixels} />
}
