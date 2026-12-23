import * as React from "react"
import { toast } from "sonner"
import { Dialog, DialogContent, DialogTitle, DialogTrigger } from "@/components/ui/dialog"
import { ImageViewer } from "./ImageViewer"
import { Button } from "@/components/ui/button"
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs"
import {
  OFFICE_PREVIEW_MAX_COLUMNS,
  OFFICE_PREVIEW_MAX_IMAGES,
  OFFICE_PREVIEW_MAX_TOTAL_IMAGE_BYTES,
  isOfficePreviewImage,
  OFFICE_PREVIEW_MAX_NODES,
  OFFICE_PREVIEW_MAX_ROWS,
  OFFICE_PREVIEW_MAX_SHEETS,
  type WorkspaceOfficePreviewData
} from "../../../../shared/workspace-file-preview"

const documentTags = new Set(
  "h1 h2 h3 h4 h5 h6 p br strong b em i u s del sup sub ol ul li blockquote pre code table thead tbody tfoot tr td th caption hr".split(
    " "
  )
)
const transparentTags = new Set(["a", "span", "div"])
const tagClasses: Record<string, string> = {
  h1: "text-2xl font-semibold",
  h2: "text-xl font-semibold",
  h3: "text-lg font-semibold",
  h4: "font-semibold",
  h5: "font-semibold",
  h6: "font-semibold",
  p: "whitespace-pre-wrap leading-7",
  ul: "list-disc space-y-1 pl-6",
  ol: "list-decimal space-y-1 pl-6",
  blockquote: "border-l-2 border-border pl-4 text-muted-foreground",
  pre: "overflow-x-auto rounded-md bg-muted p-3",
  table: "w-full border-collapse text-sm",
  td: "border border-border px-3 py-2 align-top",
  th: "border border-border bg-muted px-3 py-2 text-left font-medium"
}

function OfficeFigure({
  image,
  index,
  ordinal,
  fileName
}: {
  image: ArrayBuffer
  index: number
  ordinal: number
  fileName: string
}) {
  const [source, setSource] = React.useState<{ image: ArrayBuffer; url: string }>()
  const mount = React.useCallback(
    (node: HTMLImageElement | null) => {
      if (!node) return
      const url = URL.createObjectURL(new Blob([image], { type: "image/webp" }))
      node.src = url
      setSource({ image, url })
      return () => URL.revokeObjectURL(url)
    },
    [image]
  )
  const label = `第 ${ordinal} 张图片`
  // Word and slide images may be inline inside a paragraph or table cell.
  return (
    <span role="figure" aria-label={label} data-draft-figure={index} className="my-3 block">
      <Dialog>
        <DialogTrigger asChild>
          <button
            type="button"
            aria-label={`预览图片 ${fileName} · 第 ${ordinal} 张`}
            className="mx-auto flex min-h-10 min-w-10 max-w-full cursor-zoom-in items-center justify-center rounded-md focus-visible:ring-2 focus-visible:ring-ring"
          >
            <img
              ref={mount}
              alt={label}
              className="block max-h-[60vh] max-w-full rounded-md object-contain"
              loading="lazy"
              draggable={false}
            />
          </button>
        </DialogTrigger>
        <DialogContent
          aria-describedby={undefined}
          className="flex h-[85vh] w-[calc(100%-2rem)] max-w-5xl flex-col gap-0 p-2 pt-10"
        >
          <DialogTitle className="sr-only">{fileName}</DialogTitle>
          {source?.image === image && <ImageViewer filePath={fileName} sourceUrl={source.url} />}
        </DialogContent>
      </Dialog>
    </span>
  )
}

// Apply the same per-view image limits to document slots and spreadsheet drawings.
function createFigureRenderer(fileName: string, images: ArrayBuffer[] = []) {
  const used = new Set<number>()
  let imageBytes = 0
  return function renderFigure(key: string, index: number, ordinal = index + 1) {
    const image = index >= 0 && index < OFFICE_PREVIEW_MAX_IMAGES ? images[index] : undefined
    if (
      !isOfficePreviewImage(image) ||
      !Number.isSafeInteger(ordinal) ||
      ordinal < 1 ||
      ordinal > OFFICE_PREVIEW_MAX_NODES ||
      used.has(index) ||
      imageBytes + image.byteLength > OFFICE_PREVIEW_MAX_TOTAL_IMAGE_BYTES
    ) {
      return "（图片不可用，请保存原文件查看）"
    }
    used.add(index)
    imageBytes += image.byteLength
    return (
      <OfficeFigure key={key} fileName={fileName} image={image} index={index} ordinal={ordinal} />
    )
  }
}

/** Project inert nodes into React; no source attributes or resource elements are copied. */
function projectOfficeNodes(
  nodes: ArrayLike<ChildNode>,
  figure: ReturnType<typeof createFigureRenderer>
) {
  let remaining = OFFICE_PREVIEW_MAX_NODES
  let truncated = false
  const visit = (
    children: ArrayLike<ChildNode>,
    depth: number,
    path: string
  ): React.ReactNode[] => {
    const result: React.ReactNode[] = []
    for (let index = 0; index < children.length; index++) {
      if (remaining-- <= 0 || depth > 64) {
        truncated = true
        break
      }
      const node = children[index]
      if (node.nodeType === 3) {
        result.push(node.textContent ?? "")
        continue
      }
      if (node.nodeType !== 1) continue
      const element = node as Element
      const tag = element.tagName.toLowerCase()
      if (!documentTags.has(tag) && !transparentTags.has(tag)) continue
      const key = `${path}-${index}`
      const slot = tag === "span" ? element.getAttribute("data-office-image") : null
      if (slot !== null && !element.childNodes.length) {
        const index = /^(?:0|[1-9]\d{0,2})$/.test(slot) ? Number(slot) : -1
        const original = element.getAttribute("data-office-ordinal")
        const ordinal = original === null ? undefined : Number(original)
        result.push(
          original !== null && String(ordinal) !== original
            ? "（图片不可用，请保存原文件查看）"
            : figure(key, index, ordinal)
        )
        continue
      }
      const content = visit(element.childNodes, depth + 1, key)
      if (transparentTags.has(tag)) {
        result.push(...content)
        continue
      }
      const props: Record<string, unknown> = { key, className: tagClasses[tag] }
      if (tag === "td" || tag === "th") {
        for (const [attribute, prop] of [
          ["colspan", "colSpan"],
          ["rowspan", "rowSpan"]
        ]) {
          const value = element.getAttribute(attribute) ?? ""
          if (/^[1-9]\d{0,2}$/.test(value) && Number(value) <= 100) props[prop] = Number(value)
        }
      }
      result.push(React.createElement(tag, props, ...(tag === "br" || tag === "hr" ? [] : content)))
    }
    return result
  }
  const projected = visit(nodes, 0, "office")
  return { nodes: projected, truncated }
}

function projectOfficeHtml(html: string, fileName: string, images?: ArrayBuffer[]) {
  // Template descendants stay inert, including images. Prevent input closing our wrapper.
  const document = new DOMParser().parseFromString(
    `<template>${html.replace(/<\/template/gi, "&lt;/template")}</template>`,
    "text/html"
  )
  return projectOfficeNodes(
    document.querySelector("template")?.content.childNodes ?? [],
    createFigureRenderer(fileName, images)
  )
}

type Cell = { row: number; column: number }
type CellRange = { anchor: Cell; focus: Cell }

type Workbook = Extract<WorkspaceOfficePreviewData, { kind: "spreadsheet" }>

function SpreadsheetTable({
  preview,
  sheet,
  fileName
}: {
  preview: Workbook
  sheet: Workbook["sheets"][number] | undefined
  fileName: string
}) {
  const rows = sheet?.rows.slice(0, OFFICE_PREVIEW_MAX_ROWS) ?? []
  const columns = Math.min(
    OFFICE_PREVIEW_MAX_COLUMNS,
    rows.reduce((count, row) => Math.max(count, row.length), 0)
  )
  const drawings = React.useMemo(() => {
    const byRow = new Map<number, React.ReactNode[]>()
    const figure = createFigureRenderer(fileName, preview.images)
    for (const drawing of sheet?.drawings?.slice(0, OFFICE_PREVIEW_MAX_NODES) ?? []) {
      if (drawing.row < 0 || drawing.row > rows.length) continue
      const row = byRow.get(drawing.row) ?? []
      const key = `drawing-${drawing.row}-${row.length}`
      row.push(
        drawing.image === undefined ? (
          <p key={key} className="text-muted-foreground">
            {drawing.reason || "图片不可用"}
          </p>
        ) : (
          figure(key, drawing.image, drawing.ordinal)
        )
      )
      byRow.set(drawing.row, row)
    }
    return byRow
  }, [fileName, preview.images, rows.length, sheet])
  // Drawings follow the anchored row. Keep them outside sticky headers, selection and copy.
  const drawingRow = (row: number) =>
    drawings.has(row) && (
      <tr>
        <td colSpan={columns + 1} className="border border-border px-3 py-2">
          <div className="sticky left-0 w-fit max-w-[min(36rem,70vw)]">{drawings.get(row)}</div>
        </td>
      </tr>
    )
  // A long first cell is still readable in full; repeating it in every row's
  // accessible name must not multiply the bounded preview payload.
  const columnLabels = Array.from({ length: columns }, (_, column) => {
    const header = rows[0]?.[column] ?? ""
    return (
      (header.length > 80 ? `${header.slice(0, 80).replace(/[\uD800-\uDBFF]$/, "")}…` : header) ||
      `第 ${column + 1} 列`
    )
  })
  const root = React.useRef<HTMLDivElement>(null)
  const surface = React.useRef<HTMLDivElement>(null)
  const [state, setState] = React.useState<{
    preview: WorkspaceOfficePreviewData
    range: CellRange | null
    expanded: boolean
  }>({ preview, range: null, expanded: false })
  if (state.preview !== preview) setState({ preview, range: null, expanded: false })
  const range = state.preview === preview ? state.range : null
  const expanded = state.preview === preview && state.expanded
  const valueAt = (cell: Cell) => rows[cell.row]?.[cell.column] ?? ""
  const labelAt = (cell: Cell) => `预览第 ${cell.row + 1} 行 · ${columnLabels[cell.column]}`
  const bounds = range && {
    top: Math.min(range.anchor.row, range.focus.row),
    bottom: Math.max(range.anchor.row, range.focus.row),
    left: Math.min(range.anchor.column, range.focus.column),
    right: Math.max(range.anchor.column, range.focus.column)
  }
  const selected = (cell: Cell) =>
    Boolean(
      bounds &&
      cell.row >= bounds.top &&
      cell.row <= bounds.bottom &&
      cell.column >= bounds.left &&
      cell.column <= bounds.right
    )
  const focusCell = (cell: Cell) => {
    const button = root.current?.querySelector<HTMLButtonElement>(
      `[data-office-row="${cell.row}"][data-office-column="${cell.column}"]`
    )
    button?.focus({ preventScroll: true })
    button?.scrollIntoView({ block: "nearest", inline: "nearest" })
  }
  const choose = (cell: Cell, extend = false, initialAnchor = cell) => {
    setState({
      preview,
      range: { anchor: extend ? (range?.anchor ?? initialAnchor) : cell, focus: cell },
      expanded: false
    })
    focusCell(cell)
  }
  const selectionText = () => {
    if (!bounds) return ""
    const escape = (value: string) =>
      /[\t\r\n"]/.test(value) ? `"${value.replace(/"/g, '""')}"` : value
    return rows
      .slice(bounds.top, bounds.bottom + 1)
      .map((row) =>
        Array.from({ length: bounds.right - bounds.left + 1 }, (_, offset) =>
          escape(row[bounds.left + offset] ?? "")
        ).join("\t")
      )
      .join("\n")
  }
  const copy = async () => {
    if (!range) return
    const text = selectionText()
    try {
      await navigator.clipboard.writeText(text)
      toast.success("已复制所选单元格")
    } catch {
      toast.error("复制失败，请重试")
    }
  }
  // Radix's outer dialog handles Escape at document capture. Give this preview's
  // selection the first Escape, without intercepting another dialog or later Escapes.
  React.useEffect(() => {
    if (!range) return
    const onEscape = (event: KeyboardEvent) => {
      const scope = root.current
      if (
        event.key !== "Escape" ||
        event.defaultPrevented ||
        event.isComposing ||
        !(event.target instanceof Node) ||
        !scope?.contains(event.target)
      )
        return
      event.preventDefault()
      event.stopPropagation()
      setState({ preview, range: null, expanded: false })
      surface.current?.focus({ preventScroll: true })
    }
    window.addEventListener("keydown", onEscape, true)
    return () => window.removeEventListener("keydown", onEscape, true)
  }, [preview, range])
  const cellButton = (cell: Cell) => {
    const value = valueAt(cell)
    const valueLabel =
      value === ""
        ? "空单元格"
        : value.length > 120
          ? `${value.slice(0, 120).replace(/[\uD800-\uDBFF]$/, "")}…`
          : value
    const active = range?.focus.row === cell.row && range.focus.column === cell.column
    return (
      <button
        type="button"
        data-office-row={cell.row}
        data-office-column={cell.column}
        aria-label={`${labelAt(cell)}：${valueLabel}`}
        title={value || undefined}
        tabIndex={active || (!range && cell.row === 0 && cell.column === 0) ? 0 : -1}
        className={`block min-h-9 w-full truncate px-3 py-2 text-left font-normal focus-visible:outline focus-visible:outline-2 focus-visible:-outline-offset-2 ${selected(cell) ? "bg-accent text-accent-foreground" : "hover:bg-accent/50"}`}
        onClick={(event) => choose(cell, event.shiftKey)}
      >
        {value || "\u00a0"}
      </button>
    )
  }
  return (
    <div
      ref={root}
      className="flex min-h-0 flex-1 flex-col"
      onKeyDown={(event) => {
        if (event.nativeEvent.isComposing || event.altKey) return
        const target = event.target as HTMLElement
        const cell = target.closest<HTMLButtonElement>("[data-office-row]")
        if (!cell && target !== surface.current) return
        if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === "c" && range) {
          event.preventDefault()
          event.stopPropagation()
          void copy()
          return
        }
        if (event.ctrlKey || event.metaKey || !rows.length || !columns) return
        const delta = (
          { ArrowUp: [-1, 0], ArrowDown: [1, 0], ArrowLeft: [0, -1], ArrowRight: [0, 1] } as Record<
            string,
            number[]
          >
        )[event.key]
        if (!delta) return
        event.preventDefault()
        event.stopPropagation()
        const current = range?.focus ?? {
          row: Number(cell?.dataset.officeRow ?? 0),
          column: Number(cell?.dataset.officeColumn ?? 0)
        }
        choose(
          {
            row: Math.max(0, Math.min(rows.length - 1, current.row + delta[0])),
            column: Math.max(0, Math.min(columns - 1, current.column + delta[1]))
          },
          event.shiftKey,
          current
        )
      }}
    >
      {range && (
        <div
          className="shrink-0 border-b border-border bg-muted/40 px-4 py-2"
          role="group"
          aria-label="所选单元格"
        >
          <div className="flex items-center gap-2 text-xs text-muted-foreground">
            <span className="min-w-0 flex-1 truncate">
              {labelAt(range.focus)}
              {bounds && (bounds.top !== bounds.bottom || bounds.left !== bounds.right)
                ? `（${bounds.bottom - bounds.top + 1} 行 × ${bounds.right - bounds.left + 1} 列）`
                : ""}
            </span>
            <Button
              size="sm"
              variant="ghost"
              onClick={() => setState({ ...state, expanded: !expanded })}
              aria-expanded={expanded}
            >
              {expanded ? "收起完整值" : "展开完整值"}
            </Button>
            <Button size="sm" variant="ghost" onClick={() => void copy()}>
              复制所选单元格
            </Button>
          </div>
          <div
            aria-label="单元格完整值"
            className={
              expanded
                ? "max-h-40 overflow-auto whitespace-pre-wrap break-all text-sm"
                : "truncate whitespace-pre text-sm"
            }
          >
            {valueAt(range.focus) || "\u00a0"}
          </div>
        </div>
      )}
      <div
        ref={surface}
        tabIndex={-1}
        className="min-h-0 flex-1 overflow-auto p-4 focus-visible:outline-none"
      >
        {rows.length && columns ? (
          <table
            role="grid"
            aria-label={sheet?.name}
            aria-multiselectable="true"
            className="table-fixed border-collapse text-sm"
            style={{ width: 48 + columns * 176, minWidth: "100%" }}
          >
            <colgroup>
              <col style={{ width: 48 }} />
              {Array.from({ length: columns }, (_, column) => (
                <col key={column} style={{ width: 176 }} />
              ))}
            </colgroup>
            <thead className="sticky top-0 z-10 bg-muted">
              <tr>
                <th
                  scope="col"
                  className="border border-border px-2 text-xs font-normal"
                  title="预览行号"
                >
                  #
                </th>
                {Array.from({ length: columns }, (_, column) => (
                  <th
                    key={column}
                    scope="col"
                    aria-selected={selected({ row: 0, column })}
                    className="border border-border text-left"
                  >
                    {cellButton({ row: 0, column })}
                  </th>
                ))}
              </tr>
            </thead>
            <tbody>
              {drawingRow(0)}
              {rows.slice(1).map((_, index) => (
                <React.Fragment key={index}>
                  <tr>
                    <th
                      scope="row"
                      className="border border-border bg-muted/40 px-2 text-right text-xs font-normal text-muted-foreground"
                    >
                      {index + 2}
                    </th>
                    {Array.from({ length: columns }, (_, column) => (
                      <td
                        key={column}
                        role="gridcell"
                        aria-selected={selected({ row: index + 1, column })}
                        className="border border-border"
                      >
                        {cellButton({ row: index + 1, column })}
                      </td>
                    ))}
                  </tr>
                  {drawingRow(index + 1)}
                </React.Fragment>
              ))}
              {drawingRow(rows.length)}
            </tbody>
          </table>
        ) : drawings.size ? (
          Array.from(drawings.values())
        ) : (
          <p className="text-muted-foreground">工作表为空。</p>
        )}
      </div>
    </div>
  )
}

export function OfficeFilePreview({
  preview,
  filePath
}: {
  preview: WorkspaceOfficePreviewData
  filePath: string
}) {
  const [selection, setSelection] = React.useState({ preview, index: 0 })
  const selectedSheet = selection.preview === preview ? selection.index : 0
  if (selection.preview !== preview) setSelection({ preview, index: 0 })
  const fileName = filePath.split(/[\\/]/).pop() ?? filePath
  const document = React.useMemo(
    () =>
      preview.kind === "spreadsheet"
        ? null
        : projectOfficeHtml(preview.html, fileName, preview.images),
    [fileName, preview]
  )
  if (document) {
    return (
      <article
        className="right-panel-scroll min-h-0 flex-1 select-text overflow-auto p-6 [overflow-wrap:anywhere]"
        role="document"
        aria-label={fileName}
      >
        <div className="space-y-4 break-words">{document.nodes}</div>
        {!document.nodes.length && <p className="text-muted-foreground">文档没有可预览的内容。</p>}
        {document.truncated && (
          <p role="status" className="mt-4 text-sm text-muted-foreground">
            内容较多，仅展示部分内容。请下载查看完整文档。
          </p>
        )}
      </article>
    )
  }
  if (preview.kind !== "spreadsheet") return null
  const sheets = preview.sheets.slice(0, OFFICE_PREVIEW_MAX_SHEETS)
  const sheet = sheets[selectedSheet] ?? sheets[0]
  const rows = sheet?.rows.slice(0, OFFICE_PREVIEW_MAX_ROWS) ?? []
  const truncated =
    preview.truncated ||
    preview.sheets.length > sheets.length ||
    sheet?.truncated ||
    (sheet?.drawings?.length ?? 0) > OFFICE_PREVIEW_MAX_NODES ||
    (sheet?.rows.length ?? 0) > rows.length ||
    rows.some((row) => row.length > OFFICE_PREVIEW_MAX_COLUMNS)
  return (
    <Tabs
      value={String(selectedSheet)}
      onValueChange={(value) => setSelection({ preview, index: Number(value) })}
      className="flex min-h-0 flex-1 flex-col"
      role="region"
      aria-label={fileName}
    >
      <TabsList
        className="h-auto shrink-0 justify-start overflow-x-auto rounded-none border-b border-border bg-transparent px-3 py-2"
        aria-label="工作表"
      >
        {sheets.map((item, index) => (
          <TabsTrigger key={index} value={String(index)} className="shrink-0">
            {item.name}
          </TabsTrigger>
        ))}
      </TabsList>
      <TabsContent
        value={String(selectedSheet)}
        className="mt-0 flex min-h-0 flex-1 flex-col overflow-hidden focus-visible:ring-inset"
      >
        {preview.notice && (
          <p role="status" className="shrink-0 px-4 py-2 text-sm text-muted-foreground">
            {preview.notice}
          </p>
        )}
        <SpreadsheetTable fileName={fileName} key={selectedSheet} preview={preview} sheet={sheet} />
        {truncated && (
          <p role="status" className="shrink-0 px-4 py-2 text-sm text-muted-foreground">
            内容较多，仅展示部分行、列或工作表。请下载查看完整工作簿。
          </p>
        )}
      </TabsContent>
    </Tabs>
  )
}
