import { useMemo } from "react"
import { botPreviewFigureId, type PreviewFigure, type PreviewPixels } from "../../../../shared/attachment-preview"
import type { FileAttachment } from "../../../../shared/file-attachment"
import { sharePreviewReads } from "@/lib/load-visible-message-images"
import { FigurePage } from "./AttachmentFigureList"
import { DraftDocumentPreview, type DraftPreviewProps } from "./DraftDocumentPreview"

export type DraftFigureReader = (file: FileAttachment, query: PreviewPixels) => Promise<PreviewFigure[]>

export function AttachmentImagePreview({ attachment, read, ...options }: DraftPreviewProps & {
  attachment: FileAttachment
  read: DraftFigureReader
}) {
  const image = useMemo(() => {
    const input = attachment.botInputId
    const id = input
      ? /^image\/(png|jpeg|webp)$/.test(attachment.mimeType) && botPreviewFigureId(input, 0)
      : attachment.image?.id
    if (!id) return
    return {
      id,
      figures: [{ id, filename: attachment.image?.filename ?? attachment.filename, available: true }],
      pixels: sharePreviewReads(query => read(attachment, query))
    }
  }, [attachment, read])

  if (image) return <FigurePage key={image.id} figures={image.figures} read={image.pixels} inline={false} tile />
  return <DraftDocumentPreview file={attachment} read={read} {...options} />
}
