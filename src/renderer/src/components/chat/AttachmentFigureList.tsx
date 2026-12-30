import { useEffect, useMemo, useRef, useState } from "react"
import { type FileAttachment, displayedFigureNumber, readableAttachmentName } from "../../../../shared/file-attachment"
import { previewSlots } from "@/lib/attachment-cards"
import { SentDocumentCard } from "./SentDocumentCard"
import type { PreviewFigure, SentDocumentReader } from "../../../../shared/attachment-preview"
import { loadVisibleMessageImages, type PixelReader } from "@/lib/load-visible-message-images"
import { AttachmentPreviewButton } from "./AttachmentPreviewButton"

/** An explicit image-only selection is a receipt gallery, not a document. */
export function SelectedImages({ file, figures, read }: {
  file: FileAttachment; figures: PreviewFigure[]; read: PixelReader
}) {
  if (!figures.length) return null
  const name = readableAttachmentName(file.filename)
  return <div className="min-h-0 flex-1 overflow-auto p-4">
    {figures.map((figure, i) => {
      const position = file.documentFigureNumbers?.[i] ??
        (file.wordDrawingOrder ? displayedFigureNumber(file, i) : undefined)
      return <figure key={figure.id} data-draft-figure={i} className="my-3 flex justify-center"
        aria-label={position ? "第 " + position + " 张图片" : "文档附图"}>
        <FigurePage figures={[figure]} read={read} inline documentImage={{ name, position }} />
      </figure>
    })}
  </div>
}

export function FigurePage({ figures, read, inline, tile, documentImage }: {
  figures: PreviewFigure[]
  read: PixelReader
  inline: boolean
  tile?: boolean
  documentImage?: { name: string; position?: number }
}) {
  const root = useRef<HTMLSpanElement>(null)
  const [result, setResult] = useState<PreviewFigure[] | null>()
  const [attempt, setAttempt] = useState(0)
  useEffect(() => {
    if (!root.current) return
    const ids = figures.filter(item => item.available).map(item => item.id)
    return loadVisibleMessageImages(root.current, () => ids.length ? read({ kind: "thumbnail", ids }) : Promise.resolve([]),
      setResult, "0px", true)
  }, [figures, read, attempt])
  return <span ref={root} className="inline-flex min-h-px min-w-px max-w-full flex-wrap gap-1">
    {result === null ? <button type="button" onClick={() => { setResult(undefined); setAttempt(n => n + 1) }}>图片加载失败，重试</button>
      : figures.map(figure => {
        const pixel = result?.find(item => item.id === figure.id)
        if (figure.available && result === undefined) return <span key={figure.id} aria-hidden
          className={tile ? "size-[120px] rounded-xl bg-muted" : inline ? "size-20 rounded-lg bg-muted" : "size-10 bg-muted"} />
        return pixel?.url
          ? <AttachmentPreviewButton key={figure.id} figure={figure}
              documentImage={documentImage} tile={tile} thumbnail={pixel.url} inline={inline} read={read} />
          : <span key={figure.id} className="max-w-[120px] break-all text-xs text-muted-foreground">{documentImage ? "图片不可用" : figure.filename + "（图片不可用）"}</span>
      })}
  </span>
}

export function PlainAttachmentCards({ names, infoPositions }: { names: string[]; infoPositions?: number[] }) {
  return <>{names.map((name, i) =>
    <SentDocumentCard key={i} filename={name} infoOnly={infoPositions?.includes(i)} position={i} figures={[]} />)}</>
}

export function AttachmentFigureList({ figures, read, inline = false, names, infoPositions, readDocument }: {
  figures: PreviewFigure[]; read: PixelReader; inline?: boolean; names?: string[]; infoPositions?: number[]; readDocument?: SentDocumentReader
}) {
  const groups = useMemo(() => {
    const rows: PreviewFigure[][] = []
    const documents = new Map<string, PreviewFigure[]>()
    for (const item of figures) {
      if (!item.parentAttachmentId) { rows.push([item]); continue }
      let row = documents.get(item.parentAttachmentId)
      if (!row) { row = []; documents.set(item.parentAttachmentId, row); rows.push(row) }
      row.push(item)
    }
    return rows
  }, [figures])
  // Labels can add text-only cards, never authorize a read or combine figure groups.
  const labels = groups.map(([first]) => first.group ?? first.filename)
  const slots = names ? previewSlots(names, labels, groups.map(([first]) => first.cardPosition)) : []
  const cards = (names ?? []).map(filename => ({ filename, items: [] as PreviewFigure[] }))
  groups.forEach((items, i) => {
    const slot = slots[i]
    if (slot >= 0) cards[slot].items = items
    else {
      const detached = names?.length && items[0].parentAttachmentId
      cards.push({ filename: detached ? "独立配图 · " + labels[i] : labels[i], items })
    }
  })
  return <>{cards.map(({ filename, items }, index) => items.length && !items[0].parentAttachmentId
    ? <FigurePage key={"photo:" + items[0].id} figures={items} read={read} inline={inline} tile={!inline} />
    : <SentDocumentCard key={items.length ? "doc:" + items[0].parentAttachmentId : "plain:" + index}
        position={index} filename={filename} infoOnly={infoPositions?.includes(index)} figures={items} read={read} readDocument={readDocument} />)}</>
}
