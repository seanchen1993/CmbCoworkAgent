import { unified } from "unified"
import remarkParse from "remark-parse"
import type { PhrasingContent } from "mdast"
import { CHAT_MARKDOWN_REMARK_PLUGINS, markdownSearchAdmission } from "../../../shared/markdown-visible-text"
import type { BotGroupTextRetry } from "../../../shared/bots/mock-channel"
import { buildImProactiveSegments, segmentImMarkdownText, segmentImReplyText } from "./reply-segmentation"

function createParser() {
  return unified().use(remarkParse).use(CHAT_MARKDOWN_REMARK_PLUGINS).freeze()
}
let parser: ReturnType<typeof createParser> | undefined

/** Only discard styling when the native text preserves the information in the original. */
function inline(nodes: PhrasingContent[], source: string, summary = false): string | undefined {
  let result = ""
  for (const node of nodes) {
    switch (node.type) {
      case "text":
      case "inlineCode":
        result += node.value
        break
      case "break":
        result += "\n"
        break
      case "strong":
      case "emphasis":
      case "link": {
        // Keep named destinations in the card. A bare GFM URL already displays its destination.
        if (node.type === "link" && !summary && source[node.position?.start.offset ?? 0] === "[")
          return undefined
        const text = inline(node.children, source, summary)
        if (text === undefined) return undefined
        result += text
        break
      }
      default:
        return undefined
    }
  }
  return result
}

function inspectMarkdown(text: string): { plain?: string; preview?: string } {
  const admission = markdownSearchAdmission(text)
  if (admission === "literal") return { plain: text }
  if (admission === "truncated") return {}
  try {
    parser ??= createParser()
    const blocks = parser.parse(text).children
    const paragraphs: string[] = []
    for (const block of blocks) {
      const value = block.type === "paragraph" || (blocks.length === 1 && block.type === "heading")
        ? inline(block.children, text) : undefined
      if (value === undefined) {
        const first = blocks.find(node => node.type === "heading") ?? blocks.find(node => node.type === "paragraph")
        const preview = first && inline(first.children, text, true)?.split(/\r?\n/, 1)[0].trim()
        return { preview }
      }
      paragraphs.push(value)
    }
    return { plain: paragraphs.join("\n\n").trim() || text }
  } catch (error) {
    if (error instanceof RangeError) return {}
    throw error
  }
}

function introduction(preview?: string): string {
  if (!preview) return "请看下方的详细内容。"
  const points = Array.from(preview)
  return points.length <= 64 ? preview : points.slice(0, 63).join("") + "…"
}

/** Plan only explicit Bot mentions. Both strings have already passed the IM privacy filter. */
export function planBotGroupMention(
  text: string, mentionText: string | undefined, markdown: boolean, replyLabels?: readonly string[]
): BotGroupTextRetry {
  // The platform renders selected people. Only remove exact, standalone address tokens at
  // the start of a reply. Keep quoted text, inline references and user-authored posts intact.
  if (replyLabels?.length && text.startsWith("@")) {
    const labels = replyLabels.filter(Boolean).sort((a, b) => b.length - a.length)
    let body = text
    while (body.startsWith("@")) {
      const match = labels.find(name => body.startsWith("@" + name) && /\s/.test(body.charAt(name.length + 1)))
      if (!match) break
      body = body.slice(match.length + 1).trimStart()
    }
    if (body) text = body
  }
  const { plain, preview } = inspectMarkdown(text.trim())
  const lead = mentionText
    ? (inspectMarkdown(mentionText).plain ?? mentionText).trim()
    : markdown && plain === undefined ? introduction(preview) : undefined
  if (lead && lead !== plain) {
    return { attempt: 0, mentionLayout: "lead", segments: [lead, ...segmentImMarkdownText(text)] }
  }
  return { attempt: 0, mentionLayout: "text", segments: segmentImReplyText(plain ?? text) }
}

/** The body keeps its entire eight-segment allowance and its own stable idempotency keys. */
export function buildBotGroupMention(id: string, conversationKey: string, plan: BotGroupTextRetry) {
  const deliveryId = plan.attempt ? `${id}:retry:${plan.attempt}` : id
  if (plan.mentionLayout !== "lead")
    return buildImProactiveSegments(deliveryId, conversationKey, plan.segments, "text")
  const lead = plan.firstSegmentAccepted ? [] : plan.segments.slice(0, 1)
  return [
    ...buildImProactiveSegments(deliveryId, conversationKey, lead, "text"),
    ...buildImProactiveSegments(deliveryId + ":body", conversationKey, plan.segments.slice(lead.length), "markdown")
  ]
}
