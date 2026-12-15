import { useEffect, useState } from "react"
import { Dialog, DialogContent, DialogTitle, DialogTrigger } from "@/components/ui/dialog"
import type { PreviewFigure } from "../../../../shared/attachment-preview"
import type { PixelReader } from "@/lib/load-visible-message-images"

function FullPreview({ figure, read }: { figure: PreviewFigure; read: PixelReader }) {
  const [url, setUrl] = useState<string | null>()
  useEffect(() => {
    let current = true
    void read({ kind: "full", ids: [figure.id] }).then(items => {
      if (current) setUrl(items.find(item => item.id === figure.id)?.url ?? null)
    }, () => { if (current) setUrl(null) })
    return () => { current = false }
  }, [figure, read])
  if (!url) return <span>{url === null ? "图片不可用" : "正在读取图片…"}</span>
  return <img src={url} alt={figure.filename} className="max-h-[78vh] max-w-full justify-self-center object-contain" />
}

export function AttachmentPreviewButton({ figure, thumbnail, read, inline, tile }: {
  figure: PreviewFigure; thumbnail: string; read: PixelReader; inline: boolean; tile?: boolean
}) {
  const [open, setOpen] = useState(false)
  return <Dialog open={open} onOpenChange={setOpen}>
    <DialogTrigger asChild>
      <button type="button" aria-label={`预览图片 ${figure.filename}`} title={figure.filename}
        className={`overflow-hidden border border-border bg-background focus-visible:ring-2 focus-visible:ring-ring ${tile ? "size-[120px] rounded-xl" : inline ? "size-20 rounded-[10px]" : "size-10 rounded-md"}`}>
        {(tile || !figure.parentAttachmentId) && <span className="sr-only" data-chat-search-text>{figure.filename}</span>}
        <img src={thumbnail} alt={inline ? figure.filename : ""} draggable={false}
          className="block size-full cursor-zoom-in object-cover" />
      </button>
    </DialogTrigger>
    <DialogContent aria-describedby={undefined} className="w-[calc(100%-2rem)] max-w-5xl gap-3 rounded-lg p-4">
      <DialogTitle className="truncate pr-8 text-sm font-medium">{figure.filename}</DialogTitle>
      {open && <FullPreview figure={figure} read={read} />}
    </DialogContent>
  </Dialog>
}
