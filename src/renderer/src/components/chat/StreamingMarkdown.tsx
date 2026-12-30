import ReactMarkdown, { defaultUrlTransform, type Components } from "react-markdown"
import type { PluggableList } from "unified"
import remarkWindowsFileLinks from "@/lib/remark-windows-file-links"
import type { ChatSearchLocation } from "../../../../shared/chat-search-types"
import { CHAT_MARKDOWN_REMARK_PLUGINS, markChatMarkdownSearchNavigation } from "../../../../shared/markdown-visible-text"
import { ChatSearchContext } from "./ChatSearchContext"
import { Check, Copy } from "lucide-react"
import {
  memo,
  startTransition,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode
} from "react"
import {
  buildStreamingMarkdownRenderPlan,
  getStreamingMarkdownDelayMs,
  jsonPreviewTail,
  MAX_STREAMING_MARKDOWN_RENDER_CHARS
} from "../../lib/streaming-markdown-schedule"
import { getCompactReading, peekCompactReading } from "@/lib/chat-thread-projection-cache"
import {
  getMarkdownLanguageLabel,
  getMarkdownNodeText,
  useMarkdownFilePreviewComponents
} from "./markdown-file-preview-components"
import { isLocalFileLikeHref } from "@/lib/markdown-file-preview-links"
import { remarkBotFileLinks } from "@/lib/bot-file-link-remark"
import { ChatPresentationContext } from "./chat-presentation-context"
import { BotInlineMentionsContext } from "../bots/BotInlineMentionsContext"
import { remarkBotMentions } from "@/lib/bot-mention-remark"
import { rehypeBotTranscript } from "@/lib/bot-transcript-rehype"
import { remarkBotAutolinks } from "@/lib/bot-autolink-remark"
import { rehypeChatHighlight } from "@/lib/markdown-highlight"

interface StreamingMarkdownProps {
  children: string
  isStreaming?: boolean
  threadId?: string
  searchBlockIndex?: number
  searchLocation?: ChatSearchLocation
  botTranscript?: boolean
  expansionMessageId?: string
}

function MarkdownCodeBlock({
  code,
  language,
  className,
  children
}: {
  code: string
  language: string | null
  className?: string
  children: ReactNode
}): React.JSX.Element {
  const [copied, setCopied] = useState(false)

  function handleCopy(): void {
    navigator.clipboard
      .writeText(code)
      .then(() => {
        setCopied(true)
        setTimeout(() => setCopied(false), 1800)
      })
      .catch(() => {
        setCopied(false)
      })
  }

  return (
    <div className="streaming-markdown-code-block">
      <div data-chat-search-ignore className="streaming-markdown-code-header">
        <span className="streaming-markdown-code-language">{language || "text"}</span>
        <button
          type="button"
          className="streaming-markdown-code-copy"
          onClick={handleCopy}
          aria-label={copied ? "已复制代码" : "复制代码"}
        >
          {copied ? <Check className="size-3" /> : <Copy className="size-3" />}
          <span>{copied ? "已复制" : "复制"}</span>
        </button>
      </div>
      <pre className="streaming-markdown-code-pre">
        <code className={className}>{children}</code>
      </pre>
    </div>
  )
}

// Hoisted to module scope so the prop identities stay stable across renders
// (recreating these every render makes react-markdown redo work and churns GC).
const REMARK_PLUGINS = [...CHAT_MARKDOWN_REMARK_PLUGINS, remarkWindowsFileLinks]
function shouldHighlightCode(text: string, streaming: boolean): boolean {
  return !streaming && (text.includes("```") || text.includes("~~~"))
}

const REHYPE_PLUGINS = [rehypeChatHighlight, markChatMarkdownSearchNavigation]
// Streaming skips the expensive syntax-highlighting pass.
const STREAMING_REHYPE_PLUGINS = [markChatMarkdownSearchNavigation]
const BOT_REMARK_PLUGINS = [...REMARK_PLUGINS, remarkBotFileLinks]
const BOT_TRANSCRIPT_REHYPE_PLUGINS = [...REHYPE_PLUGINS, rehypeBotTranscript]
const BOT_STREAM_REHYPE_PLUGINS = [...STREAMING_REHYPE_PLUGINS, rehypeBotTranscript]

// react-markdown's default URL sanitizer treats a Windows drive letter and
// custom local schemes as unsafe protocols (for example, `C:/repo/a.ts` and
// `codex-file:///repo/a.ts`) and clears the href before our link component can
// resolve it. Preserve only path-like hrefs for threaded messages; all other
// URLs continue through the package's protocol allowlist.
function transformStreamingMarkdownUrl(value: string, key: string): string {
  if (key === "href" && isLocalFileLikeHref(value)) return value
  return defaultUrlTransform(value)
}

// During streaming the parent re-renders on every token. Re-parsing the full
// Markdown each time is ~O(n²) over a long answer, so the refresh interval grows
// with the accumulated text. That keeps parse work near a fixed CPU budget while
// preserving the existing 50 ms cadence for short answers. Completion still
// flushes immediately below and restores syntax highlighting.

export function useThrottledStreamingText(text: string, isStreaming: boolean): string {
  const [throttled, setThrottled] = useState(text)
  const textRef = useRef(text)
  const flushedRef = useRef(text)
  const timerRef = useRef<ReturnType<typeof setTimeout> | null>(null)

  useEffect(() => {
    textRef.current = text

    // Not streaming: the final text is returned directly below, so just drop any
    // pending flush — no state update needed.
    if (!isStreaming) {
      if (timerRef.current) {
        clearTimeout(timerRef.current)
        timerRef.current = null
      }
      return
    }
    // Streaming: trailing-edge throttle. If a flush is already scheduled, let it
    // pick up the latest text via textRef when it fires.
    if (timerRef.current) return
    timerRef.current = setTimeout(() => {
      timerRef.current = null
      if (flushedRef.current !== textRef.current) {
        flushedRef.current = textRef.current
        startTransition(() => setThrottled(textRef.current))
      }
    }, getStreamingMarkdownDelayMs(text.length))
  }, [text, isStreaming])

  useEffect(
    () => () => {
      if (timerRef.current) clearTimeout(timerRef.current)
    },
    []
  )

  // While streaming, render the throttled snapshot. Completion exposes the latest
  // full text to the bounded render planner below without another state update.
  return isStreaming ? throttled : text
}

function BotTable({ children }: { children: ReactNode }) {
  const wrap = useRef<HTMLDivElement>(null)
  useEffect(() => {
    const el = wrap.current
    if (!el || typeof ResizeObserver === "undefined") return
    const update = () => {
      const overflow = el.scrollWidth - el.clientWidth
      el.toggleAttribute("data-more-left", el.scrollLeft > 1)
      el.toggleAttribute("data-more-right", overflow - el.scrollLeft > 1)
      if (overflow > 1) {
        el.tabIndex = 0
        el.setAttribute("aria-label", "表格，可左右滚动")
        el.title = "左右滚动查看更多"
      } else {
        el.removeAttribute("tabindex")
        el.removeAttribute("aria-label")
        el.removeAttribute("title")
      }
    }
    const observer = new ResizeObserver(update)
    observer.observe(el)
    if (el.firstElementChild) observer.observe(el.firstElementChild)
    el.addEventListener("scroll", update, { passive: true })
    return () => {
      observer.disconnect()
      el.removeEventListener("scroll", update)
    }
  }, [])
  return <div className="streaming-markdown-table-wrap bot-table" role="group" ref={wrap}>{children}</div>
}

const MARKDOWN_COMPONENTS: Components = {
  // `node` is destructured out so it isn't spread onto the DOM element.
  // eslint-disable-next-line @typescript-eslint/no-unused-vars
  table: function MarkdownTable({ node: _node, children, ...props }) {
    if (useContext(ChatPresentationContext) === "bot") {
      return <BotTable><table {...props}>{children}</table></BotTable>
    }
    return (
      <div className="streaming-markdown-table-wrap">
        <table {...props}>{children}</table>
      </div>
    )
  },
  pre({ children }) {
    return <>{children}</>
  },
  // eslint-disable-next-line @typescript-eslint/no-unused-vars
  code({ node: _node, className, children, ...props }) {
    const rawCode = getMarkdownNodeText(children)
    const language = getMarkdownLanguageLabel(className)
    const isBlock = !!language || rawCode.includes("\n")

    if (isBlock) {
      return (
        <MarkdownCodeBlock
          code={rawCode.replace(/\n$/, "")}
          language={language}
          className={className}
        >
          {children}
        </MarkdownCodeBlock>
      )
    }

    return (
      <code className="streaming-markdown-inline-code" {...props}>
        {children}
      </code>
    )
  }
}

const MarkdownFragment = memo(function MarkdownFragment({
  text,
  highlightCode,
  threadId,
  botTranscript = false,
  start = 0
}: {
  text: string
  highlightCode: boolean
  threadId?: string
  botTranscript?: boolean
  start?: number
}): React.JSX.Element {
  const botPresentation = useContext(ChatPresentationContext) === "bot"
  const inlineMentions = useContext(BotInlineMentionsContext)
  const renderCodeBlock = useMemo(
    () =>
      function RenderMarkdownCode({
        rawCode,
        language,
        className,
        children
      }: {
        rawCode: string
        language: string | null
        className?: string
        children: ReactNode
      }) {
        return (
          <MarkdownCodeBlock
            code={rawCode.replace(/\n$/, "")}
            language={language}
            className={className}
          >
            {children}
          </MarkdownCodeBlock>
        )
      },
    []
  )
  const components = useMarkdownFilePreviewComponents({
    baseComponents: MARKDOWN_COMPONENTS,
    threadId,
    text,
    renderCodeBlock
  })
  const mentionComponents = useMemo<Components>(
    () =>
      inlineMentions
        ? {
            ...components,
            span: ({ node, children, ...props }) => {
              const index = Number(node?.properties?.["data-bot-mention"])
              const mention = Number.isInteger(index) ? inlineMentions.mentions[index] : undefined
              if (!mention) return <span {...props}>{children}</span>
              return mention.botId && inlineMentions.canOpen(mention.botId) ? (
                <button
                  type="button"
                  className="bot-inline-mention"
                  onClick={() => inlineMentions.open(mention.botId!)}
                >
                  {inlineMentions.renderLabel?.(mention) ?? children}
                </button>
              ) : (
                <span className="bot-inline-mention">
                  {inlineMentions.renderLabel?.(mention) ?? children}
                </span>
              )
            }
          }
        : components,
    [components, inlineMentions]
  )
  const remarkPlugins = useMemo<PluggableList>(() => {
    const base = botPresentation && threadId ? BOT_REMARK_PLUGINS : REMARK_PLUGINS
    const plugins = botTranscript ? [...base, remarkBotAutolinks] : base
    return inlineMentions
      ? [...plugins, [remarkBotMentions, { mentions: inlineMentions.mentions, start }]]
      : plugins
  }, [botPresentation, botTranscript, threadId, inlineMentions, start])

  return (
    <div
      data-chat-search-text
      data-chat-search-source-start={start}
      data-chat-search-source-end={start + text.length}
    >
      <ReactMarkdown
        remarkPlugins={remarkPlugins}
        rehypePlugins={
          botTranscript
            ? highlightCode
              ? BOT_TRANSCRIPT_REHYPE_PLUGINS
              : BOT_STREAM_REHYPE_PLUGINS
            : highlightCode
              ? REHYPE_PLUGINS
              : STREAMING_REHYPE_PLUGINS
        }
        components={mentionComponents}
        urlTransform={threadId ? transformStreamingMarkdownUrl : undefined}
      >
        {text}
      </ReactMarkdown>
    </div>
  )
})

export const StreamingMarkdown = memo(function StreamingMarkdown({
  children,
  isStreaming = false,
  threadId,
  searchBlockIndex = 0,
  searchLocation,
  botTranscript = false,
  expansionMessageId
}: StreamingMarkdownProps): React.JSX.Element {
  const text = useThrottledStreamingText(children, isStreaming)
  const [expandedText, setExpandedText] = useState<string | null>()
  const isExpanded = useMemo(() => {
    if (isStreaming) return false
    if (expandedText !== undefined) return expandedText === text
    return Boolean(threadId && expansionMessageId && text.length > MAX_STREAMING_MARKDOWN_RENDER_CHARS &&
      peekCompactReading(threadId)?.isMarkdownExpanded(expansionMessageId, searchBlockIndex, text))
  }, [expandedText, expansionMessageId, isStreaming, searchBlockIndex, text, threadId])

  // Per-token parent renders reuse this tree until the throttle fires. Extremely
  // long live answers use two bounded fragments: the stable head remains memoized
  // and only the active tail is reparsed. Completion stays bounded until the user
  // explicitly expands the full document, avoiding a large synchronous done spike.
  const rendered = useMemo(() => {
    const plan = buildStreamingMarkdownRenderPlan(text, isStreaming, isExpanded)
    const setExpanded = (expanded: boolean) => {
      if (threadId && expansionMessageId) {
        getCompactReading(threadId).setMarkdownExpanded(expansionMessageId, searchBlockIndex, text, expanded)
      }
      setExpandedText(expanded ? text : null)
    }
    if (plan.renderFullDocument) {
      return (
        <>
          <ChatSearchContext location={searchLocation} />
          {!isStreaming && isExpanded && (
            <button
              data-chat-search-ignore
              type="button"
              className="mb-3 rounded-md border border-border/60 bg-muted/40 px-3 py-2 text-xs text-muted-foreground hover:bg-muted/70"
              onClick={() => setExpanded(false)}
            >
              收起长内容
            </button>
          )}
          <MarkdownFragment
            text={plan.head}
            highlightCode={shouldHighlightCode(plan.head, isStreaming)}
            threadId={threadId}
            botTranscript={botTranscript}
          />
        </>
      )
    }

    const tailCode = jsonPreviewTail(text, plan.head, plan.tail)
    const tailStart = text.length - plan.tail.length
    return (
      <>
        <MarkdownFragment
          text={plan.head}
          highlightCode={shouldHighlightCode(plan.head, isStreaming)}
          threadId={threadId}
          botTranscript={botTranscript}
        />
        <div
          data-chat-search-ignore
          className="my-3 rounded-md border border-border/60 bg-muted/40 px-3 py-2 text-xs text-muted-foreground"
          role="status"
        >
          {isStreaming ? "流式内容较长，已临时" : "内容较长，已"}折叠中间
          {plan.omittedCharacters.toLocaleString()} 个字符{isStreaming ? "。" : "以保持页面流畅。"}
          {!isStreaming && (
            <button
              type="button"
              data-chat-search-expand-markdown
              aria-expanded={false}
              className="ml-2 underline underline-offset-2 hover:text-foreground"
              onClick={() => setExpanded(true)}
            >
              展开全文
            </button>
          )}
        </div>
        <ChatSearchContext location={searchLocation} />
        {tailCode === undefined ? (
          <MarkdownFragment
            text={plan.tail}
            start={tailStart}
            highlightCode={shouldHighlightCode(plan.tail, isStreaming)}
            threadId={threadId}
            botTranscript={botTranscript}
          />
        ) : (
          <div data-chat-search-text data-chat-search-source-start={tailStart}
            data-chat-search-source-end={text.length}>
            <MarkdownCodeBlock code={tailCode} language="json" className="language-json">
              {tailCode}
            </MarkdownCodeBlock>
          </div>
        )}
      </>
    )
  }, [text, isStreaming, isExpanded, threadId, searchLocation, botTranscript, expansionMessageId, searchBlockIndex])

  return (
    <div
      className="streaming-markdown"
      data-chat-expanded-markdown={Boolean(expansionMessageId && isExpanded) || undefined}
      data-chat-search-block-index={searchBlockIndex}
      data-bot-transcript={botTranscript || undefined}
    >
      {rendered}
    </div>
  )
})
