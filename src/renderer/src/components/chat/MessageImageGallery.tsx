import { useEffect, useEffectEvent, useMemo, useRef, useState } from "react"
import { ChevronDown, ChevronRight } from "lucide-react"
import type { DraftAttachmentImage } from "../../../../shared/file-attachment"
import { loadVisibleMessageImages } from "@/lib/load-visible-message-images"
import { AttachmentPreviewButton } from "./AttachmentPreviewButton"

type ImageReader = () => Promise<DraftAttachmentImage[]>

export function MessageImageGallery({ sourceKey, read }: { sourceKey: string; read: ImageReader }) {
  return <MessageImages key={sourceKey} read={read} />
}

function DocumentImageGroup({ group, images }: { group: string; images: DraftAttachmentImage[] }) {
  const [expanded, setExpanded] = useState(false)
  return (
    <div className="flex max-w-full flex-col items-start gap-1">
      <button
        type="button"
        onClick={() => setExpanded(value => !value)}
        aria-expanded={expanded}
        title={group}
        className="inline-flex items-center gap-0.5 self-start rounded px-1 text-xs text-muted-foreground hover:text-foreground"
      >
        {expanded ? <ChevronDown className="size-3.5" /> : <ChevronRight className="size-3.5" />}
        含 {images.length} 张图
      </button>
      {expanded && (
        <div className="flex max-w-full flex-wrap items-start gap-2">
          {images.map((image, index) => (
            <AttachmentPreviewButton key={index} inline image={image} />
          ))}
        </div>
      )}
    </div>
  )
}

function MessageImages({ read }: { read: ImageReader }) {
  const root = useRef<HTMLDivElement>(null)
  const [images, setImages] = useState<DraftAttachmentImage[] | null>()
  const [attempt, setAttempt] = useState(0)
  const readCurrent = useEffectEvent(read)
  useEffect(() => {
    if (!root.current) return
    return loadVisibleMessageImages(root.current, () => readCurrent(), setImages)
  }, [attempt])

  const rows = useMemo(() => {
    const result: Array<
      | { kind: "image"; image: DraftAttachmentImage }
      | { kind: "group"; group: string; images: DraftAttachmentImage[] }
    > = []
    const groups = new Map<string, DraftAttachmentImage[]>()
    for (const image of images ?? []) {
      if (!image.group) {
        result.push({ kind: "image", image })
        continue
      }
      const list = groups.get(image.group) ?? []
      if (!list.length) {
        groups.set(image.group, list)
        result.push({ kind: "group", group: image.group, images: list })
      }
      list.push(image)
    }
    return result
  }, [images])

  if (images?.length === 0) return null
  return (
    <div
      ref={root}
      data-testid="message-image-gallery"
      className="flex min-h-px max-w-full flex-wrap items-start gap-2"
    >
      {rows.map((row, index) =>
        row.kind === "image" ? (
          <AttachmentPreviewButton key={index} inline image={row.image} />
        ) : (
          <DocumentImageGroup key={index} group={row.group} images={row.images} />
        )
      )}
      {images === null && (
        <button
          type="button"
          className="rounded text-xs text-muted-foreground underline focus-visible:ring-2 focus-visible:ring-ring"
          onClick={() => {
            setImages(undefined)
            setAttempt(value => value + 1)
          }}
        >
          图片加载失败，点击重试
        </button>
      )}
    </div>
  )
}
