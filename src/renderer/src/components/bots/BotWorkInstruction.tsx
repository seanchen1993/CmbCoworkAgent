import { useLayoutEffect, useRef, useState } from "react"
import { ChevronDown, ChevronUp } from "lucide-react"
import type { BotDefinition } from "../../../../shared/bots/contracts"
import { BotAvatar } from "./BotAvatar"

// Two 22px lines. Chat search expands the same container before jumping to a hit.
const COLLAPSED_HEIGHT = 44

export function BotWorkInstruction({ bot, label, text }: { bot?: BotDefinition; label: string; text: string }): React.JSX.Element {
  const contentRef = useRef<HTMLDivElement>(null)
  const [expanded, setExpanded] = useState(false)
  const [overflow, setOverflow] = useState(false)

  useLayoutEffect(() => {
    const content = contentRef.current
    if (!content) return
    const measure = (): void => setOverflow(content.scrollHeight > COLLAPSED_HEIGHT + 1)
    measure()
    if (typeof ResizeObserver === "undefined") return
    const observer = new ResizeObserver(measure)
    observer.observe(content)
    return () => observer.disconnect()
  }, [text])

  return (
    <section className="bot-work-instruction" aria-label="Bot 交办说明">
      <div className="bot-work-instruction-label" title={label}>
        {bot && <BotAvatar shape={bot.shape} color={bot.color} size={17} animated={false} />}
        <span>{bot?.name || label}</span>
      </div>
      <div className="bot-work-instruction-bubble">
        <div ref={contentRef}
          data-chat-search-user-content-collapse-threshold={COLLAPSED_HEIGHT}
          className="bot-work-instruction-text"
          style={overflow && !expanded ? {
            maxHeight: COLLAPSED_HEIGHT, overflow: "hidden", display: "-webkit-box",
            WebkitBoxOrient: "vertical", WebkitLineClamp: 2
          } : undefined}>
          {text}
        </div>
        {overflow && (
          <button type="button" data-chat-search-expand-user-content aria-expanded={expanded}
            onClick={() => setExpanded(value => !value)}>
            {expanded ? "收起" : "展开"}
            {expanded ? <ChevronUp size={14} /> : <ChevronDown size={14} />}
          </button>
        )}
      </div>
    </section>
  )
}
