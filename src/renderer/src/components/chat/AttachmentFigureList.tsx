import { useEffect, useMemo, useRef, useState } from "react"
import { previewSlots } from "@/lib/attachment-cards"
import { DocumentFace } from "./DocumentFace"
import { PREVIEW_PAGE_SIZE, type PreviewFigure } from "../../../../shared/attachment-preview"
import { loadVisibleMessageImages, type PixelReader } from "@/lib/load-visible-message-images"
import { AttachmentPreviewButton } from "./AttachmentPreviewButton"

function FigurePage({ figures, read, inline, tile }: { figures: PreviewFigure[]; read: PixelReader; inline: boolean; tile?: boolean }) {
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
          ? <AttachmentPreviewButton key={figure.id} figure={figure} tile={tile} thumbnail={pixel.url} inline={inline} read={read} />
          : <span key={figure.id} className="max-w-[120px] break-all text-xs text-muted-foreground">{figure.filename}（图片不可用）</span>
      })}
  </span>
}

function DocumentFigures({ filename, figures, read, inline }: {
  filename: string; figures: PreviewFigure[]; read?: PixelReader; inline: boolean
}) {
  const [page, setPage] = useState<number | null>(null)
  const start = (page ?? 0) * PREVIEW_PAGE_SIZE
  const visible = useMemo(() => figures.slice(start, start + PREVIEW_PAGE_SIZE), [figures, start])
  const card = inline
    ? "flex w-[202px] max-w-full items-center gap-2.5 rounded-2xl border border-border/80 bg-background p-1.5 pr-3 text-left"
    : "flex w-[120px] flex-col overflow-hidden rounded-xl border border-border/80 bg-background"
  const face = <DocumentFace filename={filename} count={figures.length} sent={inline} />
  if (!figures.length || !read) return <span className={inline ? "flex w-full justify-end" : undefined}>
    <span data-file-card title={filename} className={card}>{face}</span>
  </span>
  const label = "含 " + figures.length + " 张图"
  return <span className={"flex max-w-full flex-col gap-1.5 " + (inline ? "w-full items-end" : "items-start")}>
    <button type="button" data-file-card aria-expanded={page !== null} title={filename + " · " + label}
      aria-label={filename + " · " + label}
      className={card + " transition-colors hover:border-foreground/30 focus-visible:ring-2 focus-visible:ring-ring"}
      onClick={() => setPage(page === null ? 0 : null)}>
      {face}
    </button>
    {page !== null && <>
      <span className="flex max-w-full flex-wrap gap-1"><FigurePage key={page} figures={visible} read={read} inline={inline} /></span>
      {figures.length > PREVIEW_PAGE_SIZE && <span className="inline-flex items-center gap-1 text-xs">
        <button type="button" disabled={page === 0} onClick={() => setPage(page - 1)}>上一页</button>
        <span>{page + 1} / {Math.ceil(figures.length / PREVIEW_PAGE_SIZE)}</span>
        <button type="button" disabled={start + PREVIEW_PAGE_SIZE >= figures.length} onClick={() => setPage(page + 1)}>下一页</button>
      </span>}
    </>}
  </span>
}

export function PlainAttachmentCards({ names }: { names: string[] }) {
  return <>{names.map((name, i) =>
    <DocumentFigures key={i} filename={name} figures={[]} inline />)}</>
}

export function AttachmentFigureList({ figures, read, inline = false, draftName, names }: {
  figures: PreviewFigure[]; read: PixelReader; inline?: boolean; draftName?: string; names?: string[]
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
  if (!inline && !groups.length && draftName)
    return <DocumentFigures filename={draftName} figures={[]} inline={false} />
  // Labels can add text-only cards, never authorize a read or combine figure groups.
  const labels = groups.map(([first]) => first.group ?? first.filename)
  const slots = names ? previewSlots(names, labels) : []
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
    : <DocumentFigures key={items.length ? "doc:" + items[0].parentAttachmentId : "plain:" + index}
        filename={filename} figures={items} read={read} inline={inline} />)}</>
}
