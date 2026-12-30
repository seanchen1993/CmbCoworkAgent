import { previewSearchText } from "@/lib/file-preview-search"
import { draftSearchDisplay } from "../../../../shared/draft-document-parts"
import { SelectedImages } from "./AttachmentFigureList"
import { readableAttachmentName } from "../../../../shared/file-attachment"
import { lazy, Suspense, useEffect, useMemo, useState } from "react"
import { createPortal } from "react-dom"
import { closeDocumentPanel, useDocumentPortal } from "@/lib/document-preview-panel"
import type { PixelReader } from "@/lib/load-visible-message-images"
import type { PreviewFigure, SentDocument, SentDocumentReader } from "../../../../shared/attachment-preview"
import { DocumentFace } from "./DocumentFace"

const FileViewer = lazy(() => import("@/components/tabs/FileViewer").then(module => ({ default: module.FileViewer })))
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

  // A narrowed receipt has only the approved selection. Its gallery uses
  // existing message image grants, never an unscoped original.
  const content = useMemo(() => {
    if (!document || document.file.fileInfoOnly) return ""
    return document.preview ? previewSearchText(document.preview) : draftSearchDisplay(document.file)
  }, [document])
  const title = readableAttachmentName(document?.file.filename ?? name)
  const loading = <p role="status" className="p-5 text-sm text-muted-foreground">正在读取文档…</p>
  return <section data-sent-document aria-label={title}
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
      {!document && <p className="p-5 text-muted-foreground">
        找不到原文件或文件已更改，请重新添加文件。
      </p>}
      {content &&
        <button type="button" className="self-end px-5 py-2 text-xs text-primary hover:underline"
          onClick={() => setSearching(value => !value)}>{searching ? "返回预览" : "查找正文"}</button>}
      {document && (searching ? <Search content={content} /> : document.pdf && !document.preview ? (
        <Body file={document.file} figures={figures} read={read} pdf={document.pdf} />
      ) : (
        <div data-draft-document-body className="flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden">
          {(document.preview || content || document.file.fileInfoOnly) && (
            <FileViewer filePath={title} localPreview={document.preview ?? (document.file.fileInfoOnly
              ? { unavailable: "暂不支持预览此格式" } : { text: content, truncated: document.file.truncated })} />
          )}
          {!document.preview && !document.file.fileInfoOnly && (
            <SelectedImages figures={document.figures ?? figures} read={read} file={document.file} />
          )}
        </div>
      ))}
    </Suspense>}
  </section>
}

export function SentDocumentCard(props: Props) {
  const { figures, read, readDocument, position } = props
  const filename = readableAttachmentName(props.filename)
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
    {target && read && createPortal(<SentContent key={JSON.stringify([position, props.filename, figures[0]?.parentAttachmentId])}
      {...props} read={read} />, target)}
  </span>
}
