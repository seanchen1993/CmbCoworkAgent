import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react"
import { findDraftText, mapDraftRange } from "@/lib/draft-selection"
import type { FileAttachment } from "../../../../shared/file-attachment"
import type { DraftSearchResult, FileJobScope } from "../../../../shared/file-jobs"

const button = "rounded-md border px-2 py-1 hover:bg-muted disabled:opacity-50"
type Range = { start: number; end: number }

/** A draft hit is relative to parser text, never the rich preview or the much
 * shorter model candidate. Sent cards have no scope and only search saved text. */
export function DocumentSearch({
  file,
  scope,
  onSelect
}: {
  file: FileAttachment
  scope?: FileJobScope
  onSelect?: (range: Range | (Range & { kind: "search" })) => void
}) {
  const source = useRef<HTMLTextAreaElement>(null)
  const request = useRef(0)
  const [query, setQuery] = useState("")
  const [loading, setLoading] = useState(false)
  const [result, setResult] = useState<DraftSearchResult | null>()
  const [match, setMatch] = useState<Range | null>()
  const [range, setRange] = useState<Range>()
  const hit = result?.hit
  const content = hit?.content ?? file.content
  const display = useMemo(() => content.replace(/\r\n?/g, "\n"), [content])
  const disabled = loading || !query.trim()

  useEffect(
    () => () => {
      request.current++
    },
    []
  )
  useLayoutEffect(() => {
    if (match && source.current) {
      source.current.focus()
      source.current.setSelectionRange(match.start, match.end)
    }
  }, [match])

  const reset = (next: string) => {
    request.current++
    setQuery(next)
    setLoading(false)
    setResult(undefined)
    setMatch(undefined)
    setRange(undefined)
  }

  const find = async (backward = false) => {
    const element = source.current
    if (!element || disabled) return
    const id = ++request.current
    let data: DraftSearchResult | null = null
    if (scope && window.api.file.searchDraft) {
      setLoading(true)
      try {
        data = await window.api.file.searchDraft(scope, file, {
          query,
          backward,
          cursor: hit && (backward ? hit.start : hit.end)
        })
      } catch {
        // Revoked or legacy readers can still search what is already on this card.
      }
      if (id !== request.current) return
      setLoading(false)
    }
    setResult(data)
    const next = data?.hit
    if (next) {
      const start = next.start - next.offset
      const end = next.end - next.offset
      const position = next.content.slice(0, start).replace(/\r\n?/g, "\n").length
      setMatch({ start: position, end: position + query.length })
      setRange({ start, end })
      return
    }
    const localMatch = data
      ? undefined
      : findDraftText(
          file.content.replace(/\r\n?/g, "\n"),
          query,
          hit ? 0 : element.selectionStart,
          hit ? 0 : element.selectionEnd,
          backward
        )
    setMatch(localMatch ?? null)
    setRange(localMatch && mapDraftRange(file.content, localMatch.start, localMatch.end))
  }

  const selected =
    range &&
    (hit
      ? { kind: "search" as const, start: hit.offset + range.start, end: hit.offset + range.end }
      : range)
  return (
    <section className="flex min-h-0 flex-1 flex-col gap-2 overflow-auto px-5 py-3 text-xs">
      <div className="flex flex-wrap items-center gap-1.5">
        <input
          aria-label="查找已提取正文"
          type="search"
          placeholder="查找已提取正文"
          value={query}
          maxLength={scope ? 128 : undefined}
          className="min-w-24 flex-1 rounded-md border bg-background px-2 py-1.5"
          onChange={(event) => reset(event.currentTarget.value)}
          onKeyDown={(event) => {
            if (event.key === "Enter" && !event.nativeEvent.isComposing && event.keyCode !== 229) {
              event.preventDefault()
              void find(event.shiftKey)
            }
          }}
        />
        <button
          type="button"
          className={button}
          disabled={disabled}
          onClick={() => void find(true)}
        >
          上一处
        </button>
        <button type="button" className={button} disabled={disabled} onClick={() => void find()}>
          下一处
        </button>
      </div>
      <p className="leading-5 text-muted-foreground" role="status">
        {loading ? (
          "正在查找…"
        ) : result ? (
          <>
            {hit ? "命中位置 · " + hit.location + "。" : "已查范围内未找到。"}
            {result.partial ? "仅查找部分提取文本" : "已查找导入时提取的文本"}（{result.length}{" "}
            字符）。
          </>
        ) : (
          <>
            {scope && result === null && "导入索引不可用，请重新添加原文件。"}
            {match === null && "可见范围内未找到。"}
            {scope && result === undefined
              ? "输入关键词，查找导入时保留的文本。"
              : file.truncated && "这里只能查找部分正文。"}
          </>
        )}
        {onSelect && "拖动或按 Shift 加方向键选字。选段不含图片。"}
      </p>
      <textarea
        ref={source}
        readOnly
        spellCheck={false}
        aria-label="已提取正文"
        className="min-h-20 flex-1 resize-none rounded-md border bg-background p-3 text-sm leading-6"
        value={display}
        onSelect={(event) => {
          const { selectionStart, selectionEnd } = event.currentTarget
          setRange(mapDraftRange(content, selectionStart, selectionEnd))
        }}
      />
      <div className="flex flex-wrap gap-2">
        {onSelect && (
          <button
            type="button"
            className={button}
            disabled={!selected || loading}
            onClick={() => selected && onSelect(selected)}
          >
            只发选段{selected && "（第 " + (selected.start + 1) + "–" + selected.end + " 字符）"}
          </button>
        )}
        {hit && (
          <button type="button" className={button} onClick={() => reset("")}>
            返回草稿正文
          </button>
        )}
      </div>
    </section>
  )
}
