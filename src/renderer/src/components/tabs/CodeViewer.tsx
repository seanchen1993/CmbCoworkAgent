import { useCallback, useEffect, useState, useMemo } from "react"
import { ScrollArea } from "@/components/ui/scroll-area"
import { VirtualList } from "@/components/ui/virtual-list"
import { shouldSoftWrapCodePreview } from "@/lib/code-preview-layout"
import { requestCodeHighlight } from "./code-highlight-client"
import { restorePreviewScrollPosition, type PreviewScrollPosition } from "@/lib/preview-scroll-position"

interface CodeViewerProps {
  filePath: string
  content: string
  hideHeader?: boolean
  showLineNumbers?: boolean
  firstLineNumber?: number
  scrollPosition?: PreviewScrollPosition
}

const VIRTUAL_SCROLL_LINE_THRESHOLD = 100
const CODE_LINE_HEIGHT = 22
const CODE_OVERSCAN_LINES = 16
const MAX_HIGHLIGHT_CONTENT_CHARS = 64 * 1024
const LINE_NUMBER_CLASS = "w-14 shrink-0 select-none border-r border-border/60 px-2 text-right text-xs text-muted-foreground/60"

// Map file extensions to Shiki language identifiers (only languages we've loaded)
const SUPPORTED_LANGS = new Set([
  "typescript",
  "tsx",
  "javascript",
  "jsx",
  "python",
  "json",
  "css",
  "html",
  "markdown",
  "yaml",
  "bash",
  "sql"
])

export function getCodePreviewLanguage(filePath: string): string | null {
  const fileName = filePath.split(/[/\\]/).pop() || filePath
  const ext = fileName.includes(".") ? fileName.split(".").pop()?.toLowerCase() : undefined
  const langMap: Record<string, string> = {
    ts: "typescript",
    tsx: "tsx",
    js: "javascript",
    jsx: "jsx",
    mjs: "javascript",
    cjs: "javascript",
    py: "python",
    json: "json",
    css: "css",
    html: "html",
    htm: "html",
    md: "markdown",
    mdx: "markdown",
    yaml: "yaml",
    yml: "yaml",
    sh: "bash",
    bash: "bash",
    zsh: "bash",
    sql: "sql"
  }

  const lang = ext ? langMap[ext] : null
  return lang && SUPPORTED_LANGS.has(lang) ? lang : null
}

export function CodeViewer({
  filePath,
  content: rawContent,
  hideHeader = false,
  showLineNumbers = false,
  firstLineNumber = 1,
  scrollPosition
}: CodeViewerProps) {
  // In the card's source view the final newline terminates the last displayed line.
  const content = showLineNumbers && rawContent.endsWith("\n")
    ? rawContent.slice(0, rawContent.endsWith("\r\n") ? -2 : -1)
    : rawContent
  const [highlighted, setHighlighted] = useState<{ key: string; html: string } | null>(null)
  const scrollAreaRef = useCallback((root: HTMLDivElement | null) =>
    restorePreviewScrollPosition(
      root?.querySelector<HTMLElement>("[data-radix-scroll-area-viewport]") ?? null,
      scrollPosition,
      { axis: "vertical" }
    ), [scrollPosition])
  // Short highlighted files scroll horizontally inside Shiki's pre element.
  const highlightedRef = useCallback((root: HTMLDivElement | null) =>
    restorePreviewScrollPosition(root?.querySelector("pre") ?? null, scrollPosition, { axis: "horizontal" }),
    [scrollPosition])

  const language = useMemo(() => getCodePreviewLanguage(filePath), [filePath])
  const lines = useMemo(() => content.split(showLineNumbers ? /\r?\n/ : "\n"), [content, showLineNumbers])
  const shouldSoftWrap = useMemo(() => shouldSoftWrapCodePreview(lines), [lines])
  const shouldVirtualize = lines.length > VIRTUAL_SCROLL_LINE_THRESHOLD
  const lineCount = lines.length
  const highlightKey =
    language !== null && !shouldVirtualize && content.length <= MAX_HIGHLIGHT_CONTENT_CHARS
      ? `${language}\u0000${content}`
      : null
  const highlightedHtml = useMemo(() => {
    if (!highlighted || highlighted.key !== highlightKey) return null
    if (!showLineNumbers) return highlighted.html
    let lineNumber = firstLineNumber
    // Shiki escapes source text and wraps each rendered line in its own span.
    return highlighted.html.replaceAll('<span class="line">', () => {
      const number = lineNumber++
      return `<span class="line"><span aria-hidden="true" data-source-line-number="${number}" class="absolute inset-y-0 left-0 ${LINE_NUMBER_CLASS}">${number}</span>`
    })
  }, [highlighted, highlightKey, firstLineNumber, showLineNumbers])

  const renderLine = (line: string, index: number, wrap = false) => {
    const lineNumber = index + (showLineNumbers ? firstLineNumber : 1)
    return (
      <div key={index} className={`flex hover:bg-background-interactive ${wrap ? "" : "min-w-max"}`}>
        <span
          aria-hidden={showLineNumbers ? true : undefined}
          data-source-line-number={showLineNumbers ? lineNumber : undefined}
          className={`sticky left-0 z-10 bg-background leading-[22px] ${LINE_NUMBER_CLASS} ${wrap ? "" : "h-[22px]"}`}
        >
          {lineNumber}
        </span>
        <span className={`px-4 leading-[22px] text-foreground ${wrap ? "min-w-0 whitespace-pre-wrap [overflow-wrap:anywhere]" : "whitespace-pre"}`}>
          {line || " "}
        </span>
      </div>
    )
  }

  // Highlight code with Shiki
  useEffect(() => {
    if (!highlightKey || !language) return
    const request = requestCodeHighlight(content, language)
    void request.promise
      .then((html) => setHighlighted({ key: highlightKey, html }))
      .catch(() => undefined)
    return request.cancel
  }, [content, highlightKey, language])

  return (
    <div className="flex h-full flex-1 flex-col min-h-0 overflow-hidden">
      {!showLineNumbers && !hideHeader && <div className="flex items-center gap-2 px-4 py-2 border-b border-border bg-background/50 text-xs text-muted-foreground shrink-0">
        <span className="truncate">{filePath}</span>
        <span className="text-muted-foreground/50">•</span>
        <span>{lineCount} lines</span>
        <span className="text-muted-foreground/50">•</span>
        <span className="text-muted-foreground/70">{language || "plain text"}</span>
      </div>}

      {/* File content with syntax highlighting */}
      {shouldVirtualize ? (
        <VirtualList
          className="bg-background font-mono text-sm leading-[22px]"
          itemHeight={CODE_LINE_HEIGHT}
          items={lines}
          maxHeight="100%"
          initialViewportHeight={700}
          overscanCount={CODE_OVERSCAN_LINES}
          scrollPosition={scrollPosition}
          renderItem={renderLine}
        />
      ) : (
        <ScrollArea ref={scrollPosition ? scrollAreaRef : undefined} className="flex-1 min-h-0">
          <div className="shiki-wrapper">
            {highlightedHtml ? (
              <div
                ref={showLineNumbers && scrollPosition ? highlightedRef : undefined}
                className={`shiki-content ${shouldSoftWrap ? "shiki-content-soft-wrap" : ""} ${showLineNumbers ? "[&_.line]:relative [&_.line]:pl-[4.5rem]" : ""}`}
                dangerouslySetInnerHTML={{ __html: highlightedHtml }}
              />
            ) : showLineNumbers ? (
              <div className="py-4 font-mono text-sm">
                {lines.map((line, index) => renderLine(line, index, true))}
              </div>
            ) : (
              // Fallback plain text rendering
              <pre className="p-4 text-sm font-mono leading-relaxed whitespace-pre-wrap break-all">
                {content}
              </pre>
            )}
          </div>
        </ScrollArea>
      )}
    </div>
  )
}
