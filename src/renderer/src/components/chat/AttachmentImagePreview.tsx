import { useEffect, useMemo, useState } from "react"
import { ChevronDown, ChevronRight, ImageOff } from "lucide-react"
import { AttachmentPreviewButton } from "./AttachmentPreviewButton"
import {
  attachmentImages,
  type DraftAttachmentImage,
  type FileAttachment
} from "../../../../shared/file-attachment"

type ImageReader = (attachment: FileAttachment) => Promise<DraftAttachmentImage[]>

interface PreviewProps {
  attachment: FileAttachment
  read: ImageReader
}

type ReadThumbnails = () => Promise<DraftAttachmentImage[]>

function DraftThumbnails({ read }: { read: ReadThumbnails }) {
  const [result, setResult] = useState<{
    read: ReadThumbnails
    images: DraftAttachmentImage[]
  }>()
  useEffect(() => {
    let current = true
    const setImages = (images: DraftAttachmentImage[]) => {
      if (current) setResult({ read, images })
    }
    void read().then(setImages, () => setImages([]))
    return () => {
      current = false
    }
  }, [read])

  if (result?.read !== read) return null
  if (!result.images.length)
    return (
      <ImageOff className="size-4 shrink-0 text-muted-foreground" aria-label="图片预览不可用" />
    )

  return (
    <span className="inline-flex shrink-0 gap-1">
      {result.images.map((image, index) => <AttachmentPreviewButton key={index} image={image} />)}
    </span>
  )
}

export function AttachmentImagePreview({ attachment, read }: PreviewProps) {
  const readThumbnails = useMemo(() => {
    let pending: Promise<DraftAttachmentImage[]> | undefined
    return () => {
      // A rapid reopen can share the in-flight authorized read. Settled pixels live in the child.
      pending ??= read(attachment).finally(() => { pending = undefined })
      return pending
    }
  }, [attachment, read])
  const [opened, setOpened] = useState<PreviewProps>()
  if (opened && (opened.attachment !== attachment || opened.read !== read)) {
    setOpened(undefined)
  }
  const documentImageCount = attachment.embeddedImages?.length ??
    (attachment.botInputId ? attachment.embeddedImageCount ?? 0 : 0)
  if (!documentImageCount) {
    const direct = attachmentImages(attachment).length > 0 ||
      (attachment.botInputId && /^image\/(png|jpeg|webp)$/.test(attachment.mimeType))
    return direct ? <DraftThumbnails read={readThumbnails} /> : null
  }
  const expanded = opened?.attachment === attachment && opened.read === read

  return (
    <span className="inline-flex shrink-0 items-center gap-1">
      <button
        type="button"
        onClick={() => setOpened(expanded ? undefined : { attachment, read })}
        aria-expanded={expanded}
        title="展开/收起文档内嵌图片"
        className="inline-flex items-center gap-0.5 rounded px-1 text-xs text-muted-foreground hover:text-foreground"
      >
        {expanded ? <ChevronDown className="size-3.5" /> : <ChevronRight className="size-3.5" />}
        含 {documentImageCount} 张图
      </button>
      {expanded && <DraftThumbnails read={readThumbnails} />}
    </span>
  )
}
