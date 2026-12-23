import { useEffect, useState } from "react"
import { Dialog, DialogContent, DialogTitle, DialogTrigger } from "@/components/ui/dialog"
import { readableAttachmentName } from "../../../../shared/file-attachment"
import type { PreviewFigure } from "../../../../shared/attachment-preview"
import type { PixelReader } from "@/lib/load-visible-message-images"

function FullPreview({ figure, read, name }: { figure: PreviewFigure; read: PixelReader; name: string }) {
  const [url, setUrl] = useState<string | null>()
  useEffect(() => {
    let current = true
    void read({ kind: "full", ids: [figure.id] }).then(items => {
      if (current) setUrl(items.find(item => item.id === figure.id)?.url ?? null)
    }, () => { if (current) setUrl(null) })
    return () => { current = false }
  }, [figure, read])
  if (!url) return <span>{url === null ? "图片不可用" : "正在读取图片…"}</span>
  return <img src={url} alt={name} className="max-h-[78vh] max-w-full justify-self-center object-contain" />
}

export function AttachmentPreviewButton({ figure, thumbnail, read, inline, tile, documentImage }: {
  documentImage?: { name: string; position?: number }
  figure: PreviewFigure; thumbnail: string; read: PixelReader; inline: boolean; tile?: boolean
}) {
  const [open, setOpen] = useState(false)
  const name = readableAttachmentName(documentImage?.name ?? figure.filename)
  const position = documentImage?.position
  const label = position ? `${name} · 第 ${position} 张` : name
  return <Dialog open={open} onOpenChange={setOpen}>
    <DialogTrigger asChild>
      <button type="button" aria-label={`预览图片 ${label}`} title={name}
        className={`overflow-hidden border border-border bg-background focus-visible:ring-2 focus-visible:ring-ring ${tile ? "size-[120px] rounded-xl" : inline ? "size-20 rounded-[10px]" : "size-10 rounded-md"}`}>
        {!documentImage && (tile || !figure.parentAttachmentId) && <span className="sr-only" data-chat-search-text>{name}</span>}
        <img src={thumbnail} alt={inline ? name : ""} draggable={false}
          className="block size-full cursor-zoom-in object-cover" />
      </button>
    </DialogTrigger>
    <DialogContent aria-describedby={undefined} className="w-[calc(100%-2rem)] max-w-5xl gap-3 rounded-lg p-4">
      <DialogTitle className="truncate pr-8 text-sm font-medium">{name}</DialogTitle>
      {open && <FullPreview figure={figure} read={read} name={name} />}
    </DialogContent>
  </Dialog>
}
