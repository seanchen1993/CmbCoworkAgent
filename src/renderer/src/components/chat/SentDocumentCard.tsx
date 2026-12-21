import { lazy, Suspense, useEffect, useState } from "react"
import { createPortal } from "react-dom"
import { closeDocumentPanel, useDocumentPortal } from "@/lib/document-preview-panel"
import { sentPreviewHint } from "@/lib/draft-selection"
import type { PixelReader } from "@/lib/load-visible-message-images"
import type { PreviewFigure, SentDocument, SentDocumentReader } from "../../../../shared/attachment-preview"
import { DocumentFace } from "./DocumentFace"

const Body = lazy(() => import("./DraftDocumentBody").then(module => ({ default: module.DraftDocumentBody })))
const Search = lazy(() => import("./DocumentSearch").then(module => ({ default: module.DocumentSearch })))

interface Props {
  position: number
  filename: string
  infoOnly?: boolean
  figures: PreviewFigure[]
  read?: PixelReader
  readDocument?: SentDocumentReader
}

function SentContent({ filename, position, figures, read, readDocument }: Props & { read: PixelReader }) {
  const [document, setDocument] = useState<SentDocument | null>()
  const [failed, setFailed] = useState(false)
  const [searching, setSearching] = useState(false)
  const [attempt, setAttempt] = useState(0)
  const parentAttachmentId = figures[0]?.parentAttachmentId
  const name = figures[0]?.group ?? filename
  useEffect(() => {
    if (!readDocument) return
    let live = true
    void readDocument({ position, filename: name, parentAttachmentId }).then(result => {
      if (live) setDocument(result)
    }, () => { if (live) setFailed(true) })
    return () => { live = false }
  }, [readDocument, position, name, parentAttachmentId, attempt])

  const title = document?.file.filename ?? name
  const hint = sentPreviewHint(document?.file)
  const loading = <p role="status" className="p-5 text-sm text-muted-foreground">正在读取文档…</p>
  return <section data-sent-document aria-label={name}
    onKeyDown={event => {
      if (event.key === "Escape" && !event.nativeEvent.isComposing && event.keyCode !== 229 &&
          !event.defaultPrevented && !window.document.querySelector('[data-cmb-modal-dialog="true"]')) {
        event.stopPropagation()
        event.preventDefault()
        closeDocumentPanel()
      }
    }}
    className="flex min-h-0 flex-1 flex-col text-sm text-foreground">
    <h2 title={title} className="shrink-0 truncate border-b px-5 py-3 font-medium">{title}</h2>
    {failed ? <p className="p-5 text-muted-foreground">
      无法读取这条消息的附件。
      <button type="button" className="text-primary hover:underline"
        onClick={() => { setFailed(false); setAttempt(n => n + 1) }}>重新读取</button>
    </p> : readDocument && document === undefined ? loading : <Suspense fallback={loading}>
      {document?.file.selectionLocation && <p className="px-5 pt-2 text-xs text-muted-foreground">
        所选范围 · {document.file.selectionLocation}
      </p>}
      {hint && <p className="px-5 pt-2 text-xs leading-5 text-muted-foreground">{hint}</p>}
      {document?.file.content && !document.file.fileInfoOnly &&
        <button type="button" className="self-end px-5 py-2 text-xs text-primary hover:underline"
          onClick={() => setSearching(value => !value)}>{searching ? "返回预览" : "查找已保留正文"}</button>}
      {searching && document ? <Search file={document.file} /> : (document || figures.length > 0) && <Body
        file={document?.file ?? { filename: name, filePath: "", content: "", truncated: false, size: 0, mimeType: "" }}
        figures={figures} read={read} pdf={document?.pdf} />}
    </Suspense>}
  </section>
}

export function SentDocumentCard(props: Props) {
  const { filename, figures, read, readDocument, position } = props
  const { selected, show, target } = useDocumentPortal()
  const card = "flex w-[202px] max-w-full items-center gap-2.5 rounded-2xl border border-border/80 bg-background p-1.5 pr-3 text-left"
  const infoOnly = !figures.length && props.infoOnly
  const face = <DocumentFace filename={filename} count={figures.length} sent infoOnly={infoOnly} />
  const label = (infoOnly ? "查看文件信息 " + filename + " · 仅发文件名和大小" : "预览文档 " + filename) + (figures.length ? " · 含 " + figures.length + " 张图" : "")
  return <span className="flex w-full max-w-full justify-end">
    {read && (readDocument || figures.length > 0) ? (
      <button type="button" data-file-card aria-pressed={selected} title={label} aria-label={label}
        className={card + " transition-colors hover:border-foreground/30 focus-visible:ring-2 focus-visible:ring-ring aria-pressed:border-primary"}
        onClick={event => {
          const trigger = event.currentTarget
          show(() => { if (trigger.isConnected) trigger.focus({ preventScroll: true }) })
        }}>{face}</button>
    ) : <span data-file-card title={filename} className={card}>{face}</span>}
    {target && read && createPortal(<SentContent key={JSON.stringify([position, filename, figures[0]?.parentAttachmentId])}
      {...props} read={read} />, target)}
  </span>
}
