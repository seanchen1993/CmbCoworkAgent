import { useEffect, useMemo, useState, type ReactNode } from "react"
import { automaticDraftSelection, draftSelectionLabel, toggleDraftFigure } from "@/lib/draft-selection"
import type { PixelReader } from "@/lib/load-visible-message-images"
import type { PreviewFigure } from "../../../../shared/attachment-preview"
import type { AttachmentSelection } from "../../../../shared/attachment-selection"
import type { FileAttachment } from "../../../../shared/file-attachment"
import type { DraftExcerpt, FileJobScope } from "../../../../shared/file-jobs"
import { FigurePage } from "./AttachmentFigureList"
import { DocumentSearch } from "./DocumentSearch"
import { resolveSheetRange } from "../../../../shared/sheet-range"

const control = "rounded-md border px-2.5 py-1.5 hover:bg-muted aria-pressed:border-primary aria-pressed:text-primary disabled:opacity-50"
type View = "表格选区" | "预览" | "查找选段" | "首尾" | "选图"

interface Props {
  file: FileAttachment
  scope: FileJobScope
  figures: PreviewFigure[]
  read: PixelReader
  selection: AttachmentSelection
  onSelect?: (selection: AttachmentSelection) => void
  suggestTail?: boolean
  children?: ReactNode
}

function excerptScope(scope: FileJobScope, entry: AttachmentSelection["entry"]): FileJobScope {
  const owner = entry === "bot-new" && scope.kind === "bot"
    ? { kind: "bot" as const, botId: scope.botId, groupId: scope.groupId }
    : scope
  return { ...owner, fairText: true, entry }
}

function useDraftExcerpt({ file, scope, selection }: Props) {
  const [data, setData] = useState<DraftExcerpt | null>()
  // This component lives for exactly one card and reader binding. Changing an
  // outgoing selection does not change the source or re-issue the local read.
  const [source] = useState(() => ({ file, scope: excerptScope(scope, selection.entry) }))
  useEffect(() => {
    let live = true
    const request = window.api.file.readDraftExcerpt?.(source.scope, source.file)
    void (request ?? Promise.resolve(null)).then(result => {
      if (live) setData(result)
    }, () => { if (live) setData(null) })
    return () => { live = false }
  }, [source])
  return data
}

function SheetSelection(props: Props) {
  const { selection, onSelect } = props
  const data = useDraftExcerpt(props)
  const workbook = data?.workbook
  const selected = typeof selection.text === "object" && "sheet" in selection.text
    ? selection.text : undefined
  const [number, setNumber] = useState(selected?.sheet)
  const [input, setInput] = useState(selected?.range ?? "")
  const sheet = number ?? workbook?.sheets[0]?.sheet
  const range = input.trim().toUpperCase()
  const preview = useMemo(() => {
    if (!workbook || !sheet || !range) return
    try {
      return resolveSheetRange(workbook, { sheet, range })
    } catch (error) {
      return { error: error instanceof Error ? error.message : "无法核对该范围" }
    }
  }, [workbook, sheet, range])
  const ready = !!preview && "text" in preview
  const confirmed = selected?.sheet === sheet && selected?.range === range
  return <div className="min-h-0 flex-1 space-y-3 overflow-auto px-5 py-4 text-sm">
    {data === undefined ? <p role="status">正在核对工作表…</p> : !workbook?.sheets.length ? (
      <p role="status">表格选区已失效或无法保留，请缩小表格后重新添加。</p>
    ) : <>
      <label className="block">工作表和可选范围
        <select className="mt-1 block w-full rounded-md border bg-background p-2"
          value={sheet} onChange={event => setNumber(Number(event.currentTarget.value))}>
          {workbook.sheets.map(item => <option key={item.sheet} value={item.sheet}>
            第 {item.sheet} 张表 · {item.name} · {item.bounds}
          </option>)}
        </select>
      </label>
      {workbook.partial && <p className="text-xs text-status-warning">
        仅保留了部分表格区域，不能选择列出范围以外的内容。
      </p>}
      <label className="block">单元格或矩形范围
        <input className="mt-1 block w-full rounded-md border bg-background p-2"
          value={input} placeholder="例如 A1 或 B2:D8"
          onChange={event => setInput(event.currentTarget.value)} />
      </label>
      <p className="text-xs leading-5 text-muted-foreground">
        仅发送下方列出的值。跳过隐藏区域、合并单元格和图片。公式仅读取已有缓存，不重新计算。
      </p>
      {preview && ("error" in preview
        ? <p role="status" className="text-status-warning">{preview.error}</p>
        : <pre className="max-h-72 select-text overflow-auto rounded-md border p-3 text-xs leading-6">{preview.text}</pre>)}
      <button type="button" className={control} aria-pressed={confirmed}
        disabled={!onSelect || !ready || confirmed}
        onClick={() => sheet && ready && onSelect?.({
          entry: selection.entry, text: { sheet, range }, figures: []
        })}>
        {confirmed && ready ? "已选择此范围" : "只发此范围"}
      </button>
      {!confirmed && <p className="text-xs leading-5 text-muted-foreground">
        点击“只发此范围”后，新选区才会生效。
      </p>}
    </>}
  </div>
}

function Passages(props: Props) {
  const { selection, onSelect } = props
  const data = useDraftExcerpt(props)
  return <div className="min-h-0 flex-1 space-y-3 overflow-auto px-5 py-4 text-sm">
    {data === undefined ? <p role="status">正在核对首尾位置…</p> : !data ? (
      <p role="status">无法核对首尾位置，请重新添加原文件。</p>
    ) : (["tail", "head"] as const).map(key => {
      const part = data[key]
      const label = key === "tail" ? "末尾" : "开头"
      if (!part) return <p key={key} className="text-muted-foreground">
        {(key === "tail" && data.unavailable) || `无法核对${label}，请改选已提取的正文。`}
      </p>
      return <section key={key} className="space-y-2 rounded-lg border p-3">
        <h3 className="font-medium">{label} · {part.location}</h3>
        <p className="max-h-64 select-text overflow-auto whitespace-pre-wrap leading-6 [overflow-wrap:anywhere]">{part.text}</p>
        <button type="button" className={control} aria-pressed={selection.text === key}
          disabled={!onSelect} onClick={() => onSelect?.({ entry: selection.entry, text: key, figures: [] })}>
          只发{label}这段
        </button>
      </section>
    })}
  </div>
}

function FigureSelection({ figures, read, selection, onSelect }: Props) {
  const [number, setNumber] = useState(selection.figures[0] <= figures.length ? selection.figures[0] : 1)
  const item = useMemo(() => [figures[number - 1]], [figures, number])
  const selected = selection.text === "none" && selection.figures.includes(number)
  const last = selected && selection.figures.length === 1
  return <div className="min-h-0 flex-1 space-y-3 overflow-auto px-5 py-4 text-sm">
    <label>按提取顺序定位
      <select aria-label="定位图片" value={number} className="ml-2 rounded-md border bg-background px-2 py-1"
        onChange={event => setNumber(Number(event.currentTarget.value))}>
        {figures.map((figure, i) => <option key={figure.id} value={i + 1}>图 {i + 1}</option>)}
      </select>
    </label>
    <div className="flex min-h-32 items-center justify-center rounded-lg border p-2 [&_button:has(img)]:h-auto [&_button:has(img)]:w-72 [&_button:has(img)]:max-w-full [&_img]:max-h-80 [&_img]:object-contain">
      <FigurePage key={number} figures={item} read={read} inline />
    </div>
    <button type="button" className={control} aria-pressed={selected} disabled={!onSelect || last || !item[0]?.available}
      onClick={() => onSelect?.(toggleDraftFigure(selection, number))}>
      {last ? "已选" : selected ? "取消选择" : selection.text === "none" ? "同时发送" : "只发"}图 {number}
    </button>
    <p className="text-xs leading-5 text-muted-foreground">
      选图后不带正文。{last && "至少保留一张图。换图请先选择其他图片，再取消这张。若不发送此文件，请移除附件。"}
    </p>
  </div>
}

export function DocumentSelection(props: Props) {
  const { file, selection, figures, suggestTail, onSelect } = props
  const excel = /\.xlsx?$/i.test(file.filename)
  const [view, setView] = useState<View>(
    excel && typeof selection.text === "object" && "sheet" in selection.text ? "表格选区" :
    suggestTail || selection.text === "tail" || selection.text === "head"
    ? "首尾" : selection.text === "none" && figures.length ? "选图" : typeof selection.text === "object" ? "查找选段" : "预览")
  const views: View[] = ["预览"]
  if (excel) views.push("表格选区")
  if (file.content || (file.truncated && !file.draftImageOnly)) views.push("查找选段")
  views.push("首尾")
  if (figures.length) views.push("选图")
  const auto = selection.text === "auto"
  const [expanded, setExpanded] = useState(!auto)
  const reset = automaticDraftSelection(file, selection.entry)
  const label = draftSelectionLabel(file)
  return <>
    <div className="max-h-[45%] shrink-0 space-y-2 overflow-auto border-b px-5 py-3 text-xs">
      <button type="button" className={control} aria-expanded={expanded}
        onClick={() => setExpanded(!expanded)}>调整发送范围</button>
      {suggestTail && !expanded && auto && (
        <button type="button" className={control} onClick={() => {
          setView("首尾")
          setExpanded(true)
        }}>核对末尾</button>
      )}
      {!auto && label && <p role="status" className="break-words leading-5">{label}</p>}
      {expanded && <>
      <div className="flex flex-wrap gap-1.5">
        {views.map(tab => <button key={tab} type="button" className={control}
          aria-pressed={tab === view} onClick={() => setView(tab)}>{tab === "首尾" ? "开头与末尾" : tab}</button>)}
      </div>
      <div className="flex flex-wrap gap-1.5">
        {!auto && <button type="button" className={control} disabled={!onSelect}
          onClick={() => onSelect?.(reset)}>恢复自动</button>}
        {!file.truncated && <button type="button" className={control} aria-pressed={selection.text === "all"}
          disabled={!onSelect} onClick={() => onSelect?.({
            entry: selection.entry, text: "all", figures: figures.map((_, i) => i + 1)
          })}>
          {figures.length ? `发送正文和图片（${figures.length} 张图）` : "直接发送全部正文"}
        </button>}
      </div>
      {!auto && <p className="leading-5 text-muted-foreground">
        {reset.figures.length ? `恢复自动会重新选择全部 ${reset.figures.length} 张图。`
          : "恢复自动后，模型可能读取整份文档。"}
      </p>}
      {view !== "预览" && <p className="leading-5 text-muted-foreground">
        选择只对本次发送生效，不影响历史消息和已有文件权限。
      </p>}
      </>}
      {/\.pdf$/i.test(file.filename) && <p className="leading-5 text-muted-foreground">
        PDF 文字层可能含不可见文字。
      </p>}
    </div>
    {(!expanded || view === "预览") && props.children}
    {expanded && view === "首尾" && <Passages {...props} />}
    {expanded && view === "表格选区" && <SheetSelection {...props} />}
    {expanded && view === "选图" && <FigureSelection {...props} />}
    {expanded && view === "查找选段" && <DocumentSearch file={file} scope={excerptScope(props.scope, selection.entry)}
      key={JSON.stringify([file.draftTextToken, file.botInputId, selection.entry, props.scope.kind,
        props.scope.threadId, props.scope.kind === "thread" ? props.scope.workspacePath :
          [props.scope.botId, props.scope.groupId, props.scope.workId]])}
      onSelect={onSelect && (range => onSelect({ entry: selection.entry, text: range, figures: [] }))} />}
  </>
}
