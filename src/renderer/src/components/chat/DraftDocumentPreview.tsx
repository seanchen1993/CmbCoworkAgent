import { lazy, Suspense, useEffect, useMemo, useState } from "react"
import { createPortal } from "react-dom"
import { useDocumentPortal } from "@/lib/document-preview-panel"
import { getDraftDocumentTicket } from "@/lib/draft-document-tickets"
import type { PixelReader } from "@/lib/load-visible-message-images"
import { withoutOriginalReference } from "../../../../shared/attachment-message-parts"
import type { PreviewFigure } from "../../../../shared/attachment-preview"
import type { FileAttachment } from "../../../../shared/file-attachment"
import type { DraftDocumentSnapshot } from "../../../../shared/file-jobs"
import { DocumentFace } from "./DocumentFace"

const Body = lazy(() =>
  import("./DraftDocumentBody").then((module) => ({ default: module.DraftDocumentBody }))
)

interface Props {
  file: FileAttachment
  fallback: FileAttachment
  figures: PreviewFigure[]
  read: PixelReader
}

function DocumentContent({ file, fallback, figures, read }: Props) {
  const ticket = getDraftDocumentTicket(file)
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
  return (
    <section
      aria-label={file.filename}
      data-attachment-preview
      className="flex h-full min-h-0 min-w-0 flex-col text-foreground"
    >
      <h2
        className="shrink-0 truncate border-b px-5 py-3 text-sm font-medium"
        title={file.filename}
      >
        {file.filename}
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
          <Body file={text} figures={figures} read={read} pdf={snapshot?.pdf} />
        </Suspense>
      )}
    </section>
  )
}

export function DraftDocumentPreview(props: Props) {
  const { file, figures } = props
  const { selected, show, target } = useDocumentPortal()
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
        onClick={() => show()}
        className="relative flex w-[120px] flex-col overflow-hidden rounded-xl border border-border/80 bg-background text-left transition-colors hover:border-foreground/30 focus-visible:ring-2 focus-visible:ring-ring aria-pressed:border-primary"
      >
        <DocumentFace filename={file.filename} count={figures.length} sent={false} />
        {file.fileInfoOnly && (
          <span className="absolute inset-x-0 top-[59px] text-center text-[11px] font-medium text-foreground/80">
            仅发文件名和大小
          </span>
        )}
      </button>
      {target && createPortal(<DocumentContent {...props} />, target)}
    </>
  )
}
