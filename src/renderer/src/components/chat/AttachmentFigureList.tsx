import { useEffect, useMemo, useRef, useState } from "react"
import { ChevronDown, ChevronRight } from "lucide-react"
import { PREVIEW_PAGE_SIZE, type PreviewFigure } from "../../../../shared/attachment-preview"
import { loadVisibleMessageImages, type PixelReader } from "@/lib/load-visible-message-images"
import { AttachmentPreviewButton } from "./AttachmentPreviewButton"

function FigurePage({ figures, read, inline }: { figures: PreviewFigure[]; read: PixelReader; inline: boolean }) {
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
          className={inline ? "inline-block h-28 w-56 max-w-full" : "inline-block size-9"} />
        return pixel?.url
          ? <AttachmentPreviewButton key={figure.id} figure={figure} thumbnail={pixel.url} inline={inline} read={read} />
          : <span key={figure.id} className="text-xs text-muted-foreground">{figure.filename}（图片不可用）</span>
      })}
  </span>
}

function DocumentFigures({ figures, read, inline }: { figures: PreviewFigure[]; read: PixelReader; inline: boolean }) {
  const [page, setPage] = useState<number | null>(null)
  const start = (page ?? 0) * PREVIEW_PAGE_SIZE
  const visible = useMemo(() => figures.slice(start, start + PREVIEW_PAGE_SIZE), [figures, start])
  const group = figures[0].group
  return <span className="inline-flex max-w-full flex-wrap items-center gap-1">
    <button type="button" aria-expanded={page !== null} title={group}
      className="inline-flex items-center gap-1 rounded px-1 text-xs text-muted-foreground"
      onClick={() => setPage(page === null ? 0 : null)}>
      {page === null ? <ChevronRight className="size-3.5" /> : <ChevronDown className="size-3.5" />}
      {inline && <span>{group} · </span>}含 {figures.length} 张图
    </button>
    {page !== null && <>
      <FigurePage key={page} figures={visible} read={read} inline={inline} />
      {figures.length > PREVIEW_PAGE_SIZE && <span className="inline-flex items-center gap-1 text-xs">
        <button type="button" disabled={page === 0} onClick={() => setPage(page - 1)}>上一页</button>
        <span>{page + 1} / {Math.ceil(figures.length / PREVIEW_PAGE_SIZE)}</span>
        <button type="button" disabled={start + PREVIEW_PAGE_SIZE >= figures.length} onClick={() => setPage(page + 1)}>下一页</button>
      </span>}
    </>}
  </span>
}

export function AttachmentFigureList({ figures, read, inline = false }: {
  figures: PreviewFigure[]; read: PixelReader; inline?: boolean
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
  return <>{groups.map(items => items[0].parentAttachmentId
    ? <DocumentFigures key={"doc:" + items[0].parentAttachmentId} figures={items} read={read} inline={inline} />
    : <FigurePage key={items[0].id} figures={items} read={read} inline={inline} />)}</>
}
