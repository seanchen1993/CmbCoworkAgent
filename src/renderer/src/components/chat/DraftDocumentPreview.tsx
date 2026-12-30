import type { DraftFigureReader } from "./AttachmentImagePreview"
import { botPreviewFigureId } from "../../../../shared/attachment-preview"
import { MAX_CHAT_IMAGE_REFERENCES } from "../../../../shared/file-attachment"
import type { DraftDocumentSnapshot } from "../../../../shared/file-jobs"
import { withoutOriginalReference } from "../../../../shared/attachment-message-parts"
import { sharePreviewReads } from "@/lib/load-visible-message-images"
import { lazy, Suspense, useEffect, useMemo, useRef, useState } from "react"
import { createPortal } from "react-dom"
import { closeDocumentPanel, useDocumentPortal } from "@/lib/document-preview-panel"
import { getDraftDocumentTicket, openDraftOriginal } from "@/lib/draft-document-tickets"
import type { LocalFilePreview } from "../../../../shared/attachment-preview"
import { readableAttachmentName, type FileAttachment } from "../../../../shared/file-attachment"
import type { FileJobScope } from "../../../../shared/file-jobs"
import { DocumentFace } from "./DocumentFace"

const FileViewer = lazy(() =>
  import("@/components/tabs/FileViewer").then((module) => ({ default: module.FileViewer }))
)

export interface DraftPreviewProps {
  position?: number
  scope?: FileJobScope
  restoreFocus?: () => void
}

interface Props extends DraftPreviewProps {
  file: FileAttachment
  read: DraftFigureReader
}

const BotBody = lazy(() => import("./DraftDocumentBody").then(module => ({ default: module.DraftDocumentBody })))

function BotDocumentContent({ file, read }: Props) {
  const ticket = getDraftDocumentTicket(file)
  const [snapshot, setSnapshot] = useState<DraftDocumentSnapshot | null>()
  useEffect(() => {
    if (!ticket || !file.botInputId) return
    let live = true
    void window.api.file.readBotDraftDocument?.(ticket, file.botInputId)
      .then(value => { if (live) setSnapshot(value) }, () => { if (live) setSnapshot(null) })
    return () => { live = false }
  }, [ticket, file.botInputId])
  const pixels = useMemo(() => sharePreviewReads(query => read(file, query)), [file, read])
  const figures = useMemo(() => Array.from({
    length: file.botInputId ? Math.min(MAX_CHAT_IMAGE_REFERENCES, file.embeddedImageCount ?? 0) : 0
  }, (_, i) => ({
    id: botPreviewFigureId(file.botInputId!, i), available: true, group: file.filename,
    filename: file.filename + " · 图片 " + (i + 1), parentAttachmentId: file.botInputId, figureIndex: i
  })), [file])
  const text = snapshot ? { ...file, ...snapshot } : withoutOriginalReference(file)
  return <section data-attachment-preview aria-label={file.filename} className="flex min-h-0 h-full flex-col">
    <h2 className="truncate border-b px-5 py-3 text-sm font-medium">{readableAttachmentName(file.filename)}</h2>
    <Suspense fallback={<p role="status">正在读取文档…</p>}>
      <BotBody file={text} figures={figures} read={pixels} pdf={snapshot?.pdf} />
    </Suspense>
  </section>
}

function DocumentContent({ file, position, scope }: Props) {
  const ticket = getDraftDocumentTicket(file)
  const panel = useRef<HTMLElement>(null)
  useEffect(() => { panel.current?.focus({ preventScroll: true }) }, [])
  const [preview, setPreview] = useState<LocalFilePreview | null>()
  // Keep one read per card even when the composer renders a fresh scope object.
  const [source] = useState(() => ({ file, scope }))
  const [attempt, setAttempt] = useState(0)
  useEffect(() => {
    if (source.file.fileInfoOnly) return
    return openDraftOriginal(ticket, source.scope, source.file, setPreview)
  }, [ticket, attempt, source])
  const loading = (
    <p role="status" className="p-5 text-sm text-muted-foreground">
      正在读取文档…
    </p>
  )
  const displayName = readableAttachmentName(file.filename)
  const retry = <button type="button" className="self-start text-sm text-primary hover:underline"
    onClick={() => { setPreview(undefined); setAttempt(n => n + 1) }}>重试预览</button>
  const body = file.fileInfoOnly ? (
    <div data-draft-document-body className="space-y-2 overflow-auto px-5 py-4 text-sm leading-6">
      <p className="font-medium">暂不支持预览此格式</p>
      <p>文件大小为 {file.size.toLocaleString()} 字节。</p>
      {/\.(?:zip|rar|7z|tar|gz)$/i.test(file.filename) && (
        <p>请先解压，再添加需要阅读的文件。</p>
      )}
      {/\.doc$/i.test(file.filename) && (
        <p>请用 Word 或 WPS 将文档另存为 .docx 后重新添加。直接修改后缀无效。</p>
      )}
    </div>
  ) : preview === undefined ? loading : preview === null ? (
    <div role="status" className="space-y-3 p-5 text-sm text-muted-foreground">
      <p>找不到原文件或文件已更改，请重新添加文件。</p>
      {retry}
    </div>
  ) : (
    <div data-draft-document-body className="flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden">
      <FileViewer filePath={displayName} localPreview={preview} />
      {preview.unavailable && <div className="px-5">{retry}</div>}
    </div>
  )
  return (
    <section
      ref={panel} tabIndex={-1}
      onKeyDown={event => {
        event.stopPropagation()
        if (event.key === "Escape" && !event.defaultPrevented && !event.nativeEvent.isComposing &&
            event.keyCode !== 229 && !document.querySelector('[data-cmb-modal-dialog="true"]')) {
          event.preventDefault()
          closeDocumentPanel()
        }
      }}
      onPaste={event => event.stopPropagation()}
      aria-label={displayName}
      data-attachment-preview
      className="flex h-full min-h-0 min-w-0 flex-col text-foreground"
    >
      <h2
        className="shrink-0 truncate border-b px-5 py-3 text-sm font-medium"
        title={displayName}
      >
        {position && <span className="mr-2 text-muted-foreground">附件 {position}</span>}{displayName}
      </h2>
      <Suspense fallback={loading}>{body}</Suspense>
    </section>
  )
}

export function DraftDocumentPreview(props: Props) {
  const { file, scope } = props
  const Content = file.botInputId || file.originalUnavailable ? BotDocumentContent : DocumentContent
  const { selected, show, target } = useDocumentPortal()
  const displayName = readableAttachmentName(file.filename)
  const open = () => show(props.restoreFocus)
  const label = (file.fileInfoOnly ? "查看文件信息 " : "预览文档 ") + displayName
  return (
    <>
      <button
        type="button"
        data-file-card
        aria-label={label}
        title={file.fileInfoOnly ? displayName : label}
        aria-description={file.fileInfoOnly ? "模型只能看到文件名和大小，无法读取内容" : undefined}
        aria-pressed={selected}
        onClick={open}
        className="relative flex w-[120px] flex-col overflow-hidden rounded-xl border border-border/80 bg-background text-left transition-colors hover:border-foreground/30 focus-visible:ring-2 focus-visible:ring-ring aria-pressed:border-primary"
      >
        <DocumentFace filename={displayName} count={0} sent={false} infoOnly={file.fileInfoOnly} />
      </button>
      {target && createPortal(<Content key={JSON.stringify([
        getDraftDocumentTicket(file)?.token, file.attachmentId, file.botInputId,
        file.sourceSeal, file.draftTextToken, file.filename, file.size, scope?.kind,
        scope?.kind === "design" ? scope.designSessionId : scope?.kind === "design-draft" ? scope.draftId : scope?.threadId,
        ...(scope?.kind === "bot" ? [scope.botId, scope.groupId, scope.workId] : [])
      ])} {...props} />, target)}
    </>
  )
}
