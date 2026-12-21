import { lazy, Suspense, useEffect, useMemo, useRef, useState } from "react"
import { createPortal } from "react-dom"
import { closeDocumentPanel, useDocumentPortal } from "@/lib/document-preview-panel"
import { fairTextEnabled } from "@/lib/attachment-write-rollout"
import type { AttachmentSelection } from "../../../../shared/attachment-selection"
import { getDraftDocumentTicket } from "@/lib/draft-document-tickets"
import type { PixelReader } from "@/lib/load-visible-message-images"
import { withoutOriginalReference } from "../../../../shared/attachment-message-parts"
import type { PreviewFigure } from "../../../../shared/attachment-preview"
import type { FileAttachment } from "../../../../shared/file-attachment"
import type { DraftDocumentSnapshot, FileJobScope } from "../../../../shared/file-jobs"
import { DocumentFace } from "./DocumentFace"

const Body = lazy(() =>
  import("./DraftDocumentBody").then((module) => ({ default: module.DraftDocumentBody }))
)

const Selection = lazy(() =>
  import("./DocumentSelection").then(module => ({ default: module.DocumentSelection }))
)

export interface DraftSelectionProps {
  position?: number
  suggestTail?: boolean
  scope?: FileJobScope
  onSelect?: (selection: AttachmentSelection) => void
  restoreFocus?: () => void
}

interface Props extends DraftSelectionProps {
  file: FileAttachment
  fallback: FileAttachment
  figures: PreviewFigure[]
  read: PixelReader
}

function DocumentContent({ file, fallback, figures, read, position, suggestTail, scope, onSelect }: Props) {
  const ticket = getDraftDocumentTicket(file)
  const panel = useRef<HTMLElement>(null)
  useEffect(() => { panel.current?.focus({ preventScroll: true }) }, [])
  const [snapshot, setSnapshot] = useState<DraftDocumentSnapshot | null>()
  useEffect(() => {
    if (!ticket) return
    let active = true
    void window.api.file.readDraftDocument!(ticket).then(
      (data) => {
        if (active) setSnapshot(data)
      },
      () => {
        if (active) setSnapshot(null)
      }
    )
    return () => {
      active = false
    }
  }, [ticket])
  const text = useMemo(
    () =>
      snapshot
        ? { ...file, ...snapshot }
        : fallback.botInputId
          ? withoutOriginalReference(fallback)
          : fallback,
    [file, fallback, snapshot]
  )
  const loading = (
    <p role="status" className="p-5 text-sm text-muted-foreground">
      正在读取文档…
    </p>
  )
  const body = <Body file={text} figures={figures} read={read} pdf={snapshot?.pdf} />
  const selection = file.selection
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
      aria-label={file.filename}
      data-attachment-preview
      className="flex h-full min-h-0 min-w-0 flex-col text-foreground"
    >
      <h2
        className="shrink-0 truncate border-b px-5 py-3 text-sm font-medium"
        title={file.filename}
      >
        {position && <span className="mr-2 text-muted-foreground">附件 {position}</span>}{file.filename}
      </h2>
      {ticket && snapshot === undefined ? (
        loading
      ) : (
        <Suspense fallback={loading}>
          {snapshot === null && (
            <p className="px-5 pt-3 text-xs text-muted-foreground">
              原预览已失效，当前显示草稿中保留的内容。重新添加可刷新预览。
            </p>
          )}
          {selection && scope && fairTextEnabled(selection.entry) ? (
            <Selection file={file} scope={scope} figures={figures} read={read}
              selection={selection} onSelect={onSelect} suggestTail={suggestTail}>
              {body}
            </Selection>
          ) : body}
        </Suspense>
      )}
    </section>
  )
}

export function DraftDocumentPreview(props: Props) {
  const { file, figures } = props
  const { selected, show, target } = useDocumentPortal()
  const open = () => show(props.restoreFocus)
  const label = (file.fileInfoOnly ? "查看文件信息 " : "预览文档 ") + file.filename
  return (
    <>
      <button
        type="button"
        data-file-card
        aria-label={label}
        title={file.fileInfoOnly ? file.filename + " · 模型只能看到文件名和大小，无法读取内容" : label}
        aria-description={file.fileInfoOnly ? "模型只能看到文件名和大小，无法读取内容" : undefined}
        aria-pressed={selected}
        onClick={open}
        className="relative flex w-[120px] flex-col overflow-hidden rounded-xl border border-border/80 bg-background text-left transition-colors hover:border-foreground/30 focus-visible:ring-2 focus-visible:ring-ring aria-pressed:border-primary"
      >
        <DocumentFace filename={file.filename} count={figures.length} sent={false} />
        {file.fileInfoOnly && (
          <span className="absolute inset-x-0 top-[59px] text-center text-[11px] font-medium text-foreground/80">
            仅发文件名和大小
          </span>
        )}
      </button>
      {props.scope && props.suggestTail && file.selection?.text === "auto" &&
        <button type="button" className="self-start text-xs text-primary hover:underline"
          onClick={open}>核对第 {props.position} 份末尾</button>}
      {target && createPortal(<DocumentContent {...props} />, target)}
    </>
  )
}
