import { memo, useCallback, useMemo, useState } from "react"
import ReactMarkdown from "react-markdown"
import remarkGfm from "remark-gfm"
import remarkBreaks from "remark-breaks"
import { CodeViewer } from "@/components/tabs/CodeViewer"
import { PDFViewer } from "@/components/tabs/PDFViewer"
import { getFileType } from "@/lib/file-types"
import type { PixelReader } from "@/lib/load-visible-message-images"
import { PREVIEW_PAGE_SIZE, type PreviewFigure } from "../../../../shared/attachment-preview"
import { draftDocumentParts, draftTableRows } from "../../../../shared/draft-document-parts"
import type { FileAttachment } from "../../../../shared/file-attachment"
import { FigurePage } from "./AttachmentFigureList"

interface DocumentProps {
  file: FileAttachment
  figures: PreviewFigure[]
  read: PixelReader
  pdf?: ArrayBuffer
}

// FigurePage schedules only visible images. Coalesce those reads so Bot attachments
// don't require a separate pass over the same original for each visible figure.
function visibleThumbnailReader(read: PixelReader): PixelReader {
  let batch: { ids: Set<string>; result: Promise<PreviewFigure[]> } | undefined
  return (query) => {
    if (query.kind !== "thumbnail" || query.ids.length !== 1) return read(query)
    if (!batch || batch.ids.size >= PREVIEW_PAGE_SIZE) {
      const ids = new Set<string>()
      const result = new Promise<void>((resolve) => setTimeout(resolve, 0)).then(() => {
        if (batch?.ids === ids) batch = undefined
        return read({ kind: "thumbnail", ids: [...ids] })
      })
      batch = { ids, result }
    }
    const [id] = query.ids
    batch.ids.add(id)
    return batch.result.then((items) => items.filter((item) => item.id === id))
  }
}

function DocumentFigure({
  figure,
  read,
  index
}: {
  figure: PreviewFigure
  read: PixelReader
  index: number
}) {
  const items = useMemo(() => [figure], [figure])
  return (
    <figure
      data-draft-figure={index}
      aria-label={"图 " + (index + 1)}
      className="my-3 flex min-h-36 flex-col items-center justify-center gap-1 [&_button:has(img)]:h-auto [&_button:has(img)]:w-64 [&_button:has(img)]:max-w-full [&_img]:max-h-64 [&_img]:object-contain"
    >
      <FigurePage figures={items} read={read} inline />
      <figcaption className="text-xs text-muted-foreground">图 {index + 1}</figcaption>
    </figure>
  )
}

function documentText(text: string, filename: string, cells: { remaining: number }) {
  if (/\.(?:xlsx?|csv|tsv)$/i.test(filename)) {
    const rows = draftTableRows(text, /\.tsv$/i.test(filename) ? "\t" : ",", cells.remaining)
    if (rows) {
      for (const row of rows) cells.remaining -= row.length
      return (
        <div className="my-2 overflow-x-auto">
          <table className="min-w-full border-collapse text-sm leading-6">
            <tbody>
              {rows.map((row, i) => (
                <tr key={i} className="even:bg-muted/30">
                  {row.map((cell, j) => (
                    <td
                      key={j}
                      className="min-w-20 max-w-80 whitespace-pre-wrap border border-border px-3 py-1.5 align-top"
                    >
                      {cell}
                    </td>
                  ))}
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )
    }
  }
  return <span className="whitespace-pre-wrap">{text}</span>
}

const ExtractedDocument = memo(function ExtractedDocument({ file, figures, read }: DocumentProps) {
  const pixels = useMemo(() => visibleThumbnailReader(read), [read])
  const { content, filename } = file
  const { parts, unplaced } = draftDocumentParts(file, figures.length)
  const figure = (index: number) => {
    const item = figures[index]
    return item
      ? <DocumentFigure key={item.id} figure={item} index={index} read={pixels} />
      : <span key={"missing-" + index} className="text-muted-foreground">图片不可用</span>
  }
  const markdown = /\.(?:mdx?|markdown)$/i.test(filename)
  const renderMarkdown = markdown && !figures.length && content.length <= 32768
  const source = !figures.length && !renderMarkdown && getFileType(filename).type === "code"
  const cells = { remaining: 4096 }
  return (
    <>
      {(file.truncated || file.visualNotice) && (
        <p className="shrink-0 px-5 pt-3 text-xs text-muted-foreground">
          {file.truncated && (content ? "仅预览部分正文" : "这份文档的正文预览受限。")}{" "}
          {file.visualNotice}
        </p>
      )}
      {source && content ? (
        <CodeViewer filePath={filename} content={content} hideHeader showLineNumbers />
      ) : (
        <article className="right-panel-scroll min-h-0 flex-1 select-text overflow-auto overscroll-contain px-5 py-4 text-sm leading-7 [overflow-wrap:anywhere]">
          {!content && !figures.length && !file.truncated && <p>暂无可预览的正文。</p>}
          {renderMarkdown ? (
            <div className="markdown-preview streaming-markdown">
              {/* Keep Markdown formatting, never fetch images or follow links from an upload. */}
              <ReactMarkdown
                remarkPlugins={[remarkGfm, remarkBreaks]}
                components={{
                  img: ({ alt }) => <span>{alt || "外部图片未加载"}</span>,
                  a: ({ children }) => <span>{children}</span>
                }}
              >
                {content}
              </ReactMarkdown>
            </div>
          ) : (
            parts.map((part, i) =>
              typeof part === "string" ? (
                <div key={i}>{documentText(part, filename, cells)}</div>
              ) : (
                figure(part)
              )
            )
          )}
          {unplaced.length > 0 && content && (
            <p className="mt-3 text-xs text-muted-foreground">附图（未记录正文位置）</p>
          )}
          {unplaced.map(figure)}
        </article>
      )}
    </>
  )
})

function PdfDocument({ pdf, ...props }: DocumentProps & { pdf: ArrayBuffer }) {
  const [source, setSource] = useState<{ pdf: ArrayBuffer; url: string }>()
  const [text, setText] = useState(false)
  const mount = useCallback(
    (node: HTMLDivElement | null) => {
      if (!node) return
      const url = URL.createObjectURL(new Blob([pdf], { type: "application/pdf" }))
      setSource({ pdf, url })
      return () => URL.revokeObjectURL(url)
    },
    [pdf]
  )
  return (
    <div ref={mount} className="flex min-h-0 flex-1 flex-col">
      <button
        type="button"
        className="self-end px-4 py-2 text-xs text-primary hover:underline"
        onClick={() => setText(!text)}
      >
        {text ? "查看原始页面" : "查看提取内容"}
      </button>
      {text ? (
        <ExtractedDocument {...props} />
      ) : (
        source?.pdf === pdf && <PDFViewer filePath={props.file.filename} sourceUrl={source.url} />
      )}
    </div>
  )
}

export function DraftDocumentBody(props: DocumentProps) {
  const { file, pdf } = props
  return (
    <div data-draft-document-body className="flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden">
      {file.fileInfoOnly ? (
        <div className="space-y-2 overflow-auto px-5 py-4 text-sm leading-6">
          <p className="font-medium">模型看不到文件内容</p>
          <p>这个文件无法提取正文，只能发送文件名和大小（{file.size.toLocaleString()} 字节）。</p>
          {/\.(?:zip|rar|7z|tar|gz)$/i.test(file.filename) && (
            <p>请先解压，再添加需要阅读的文件。</p>
          )}
          {/\.doc$/i.test(file.filename) && (
            <p>请用 Word 或 WPS 将文档另存为 .docx 后重新添加。直接修改后缀无效。</p>
          )}
        </div>
      ) : pdf && /\.pdf$/i.test(file.filename) && navigator.pdfViewerEnabled !== false ? (
        <PdfDocument {...props} pdf={pdf} />
      ) : (
        <ExtractedDocument {...props} />
      )}
    </div>
  )
}
