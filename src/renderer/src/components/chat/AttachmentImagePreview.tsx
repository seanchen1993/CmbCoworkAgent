import { useEffect, useState } from "react"
import { ChevronDown, ChevronRight, ImageOff } from "lucide-react"
import { AttachmentPreviewButton } from "./AttachmentPreviewButton"
import {
  attachmentImages,
  type DraftAttachmentImage,
  type FileAttachment
} from "../../../../shared/file-attachment"

type ImageReader = (attachment: FileAttachment) => Promise<DraftAttachmentImage[]>

export function AttachmentImagePreview({
  attachment,
  read
}: {
  attachment: FileAttachment
  read: ImageReader
}) {
  const documentImageCount = attachment.embeddedImages?.length ??
    (attachment.botInputId && attachment.embeddedImageCount ? attachment.embeddedImageCount : 0)
  const visual =
    attachmentImages(attachment).length > 0 ||
    Boolean(
      attachment.botInputId &&
      (attachment.embeddedImageCount || /^image\/(png|jpeg|webp)$/.test(attachment.mimeType))
    )
  const [expanded, setExpanded] = useState(false)
  const [result, setResult] = useState<{
    attachment: FileAttachment
    read: ImageReader
    images: DraftAttachmentImage[]
  }>()
  useEffect(() => {
    if (!visual) return
    let current = true
    const setImages = (images: DraftAttachmentImage[]) => {
      if (current) setResult({ attachment, read, images })
    }
    void read(attachment).then(setImages, () => setImages([]))
    return () => {
      current = false
    }
  }, [attachment, read, visual])

  if (!visual || result?.attachment !== attachment || result.read !== read) return null
  if (!result.images.length)
    return (
      <ImageOff className="size-4 shrink-0 text-muted-foreground" aria-label="图片预览不可用" />
    )

  const thumbnails = result.images.map((image, index) => (
    <AttachmentPreviewButton key={index} image={image} />
  ))
  if (!documentImageCount) return <span className="inline-flex shrink-0 gap-1">{thumbnails}</span>

  return (
    <span className="inline-flex shrink-0 items-center gap-1">
      <button
        type="button"
        onClick={() => setExpanded(value => !value)}
        aria-expanded={expanded}
        title="展开/收起文档内嵌图片"
        className="inline-flex items-center gap-0.5 rounded px-1 text-xs text-muted-foreground hover:text-foreground"
      >
        {expanded ? <ChevronDown className="size-3.5" /> : <ChevronRight className="size-3.5" />}
        含 {documentImageCount} 张图
      </button>
      {expanded && <span className="inline-flex shrink-0 gap-1">{thumbnails}</span>}
    </span>
  )
}
