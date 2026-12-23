import { useLayoutEffect, useMemo, useRef, useState } from "react"
import { findPreviewText } from "@/lib/file-preview-search"

const button = "rounded-md border px-2 py-1 hover:bg-muted disabled:opacity-50"
type Range = { start: number; end: number }

/** Read-only search within the displayed document. */
export function DocumentSearch({ content }: { content: string }) {
  const source = useRef<HTMLTextAreaElement>(null)
  const [query, setQuery] = useState("")
  const [match, setMatch] = useState<Range | null>()
  const display = useMemo(() => content.replace(/\r\n?/g, "\n"), [content])
  const disabled = !query.trim()

  useLayoutEffect(() => {
    if (match && source.current) {
      source.current.focus()
      source.current.setSelectionRange(match.start, match.end)
    }
  }, [match])

  const find = (backward = false) => {
    const element = source.current
    if (!element || disabled) return
    setMatch(findPreviewText(display, query, element.selectionStart, element.selectionEnd, backward) ?? null)
  }

  return (
    <section className="flex min-h-0 flex-1 flex-col gap-2 overflow-auto px-5 py-3 text-xs">
      <div className="flex flex-wrap items-center gap-1.5">
        <input
          aria-label="查找已提取正文"
          type="search"
          placeholder="查找已提取正文"
          value={query}
          className="min-w-24 flex-1 rounded-md border bg-background px-2 py-1.5"
          onChange={(event) => {
            setQuery(event.currentTarget.value)
            setMatch(undefined)
          }}
          onKeyDown={(event) => {
            if (event.key === "Enter" && !event.nativeEvent.isComposing && event.keyCode !== 229) {
              event.preventDefault()
              find(event.shiftKey)
            }
          }}
        />
        <button
          type="button"
          className={button}
          disabled={disabled}
          onClick={() => find(true)}
        >
          上一处
        </button>
        <button type="button" className={button} disabled={disabled} onClick={() => find()}>
          下一处
        </button>
      </div>
      <p className="leading-5 text-muted-foreground" role="status">
        {match === null && "预览中未找到。"}
      </p>
      <textarea
        ref={source}
        readOnly
        spellCheck={false}
        aria-label="已提取正文"
        className="min-h-20 flex-1 resize-none rounded-md border bg-background p-3 text-sm leading-6"
        value={display}
      />
    </section>
  )
}
