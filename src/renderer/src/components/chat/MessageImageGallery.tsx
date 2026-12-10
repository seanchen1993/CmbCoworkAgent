import { useEffect, useRef, useState } from "react"
import type { PreviewFigure, PreviewReader } from "../../../../shared/attachment-preview"
import { loadVisibleMessageImages, sharePreviewReads } from "@/lib/load-visible-message-images"
import { AttachmentFigureList } from "./AttachmentFigureList"

export function MessageImageGallery({ sourceKey, read }: { sourceKey: string; read: PreviewReader }) {
  return <MessageFigures key={sourceKey} read={read} />
}

function MessageFigures({ read }: { read: PreviewReader }) {
  const root = useRef<HTMLDivElement>(null)
  const [figures, setFigures] = useState<PreviewFigure[] | null>()
  const [attempt, setAttempt] = useState(0)
  // The keyed component owns exactly one authorized message.
  const [source] = useState(() => ({ manifest: () => read({ kind: "manifest" }), pixels: sharePreviewReads(read) }))
  useEffect(() => {
    if (!root.current) return
    return loadVisibleMessageImages(root.current, source.manifest, setFigures, "0px")
  }, [source, attempt])
  if (figures?.length === 0) return null
  return <div ref={root} data-testid="message-image-gallery" className="flex min-h-px max-w-full flex-wrap items-start gap-2">
    {figures && <AttachmentFigureList inline figures={figures} read={source.pixels} />}
    {figures === null && <button type="button" className="text-xs text-muted-foreground underline"
      onClick={() => { setFigures(undefined); setAttempt(n => n + 1) }}>图片加载失败，点击重试</button>}
  </div>
}
