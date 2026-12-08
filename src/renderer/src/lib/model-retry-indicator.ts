import { liveStreamMessageRole, type LiveStreamMessage } from "./live-stream-messages"

interface RetryMessage extends Pick<LiveStreamMessage, "id" | "type" | "content" | "reasoning"> {
  tool_calls?: readonly unknown[]
}

interface AssistantProgress {
  text: string
  reasoning: string
  calls?: Set<string>
}

export interface RetryBaseline {
  messages: Map<string, AssistantProgress>
  completionGate: boolean
}

function assistantReasoning(message: RetryMessage): string {
  if (typeof message.reasoning === "string" && message.reasoning.trim()) return message.reasoning.trim()
  if (!Array.isArray(message.content)) return ""
  return message.content.flatMap(block => {
    if (!block || typeof block !== "object") return []
    const { type, text, thinking } = block as { type?: string; text?: string; thinking?: string }
    if (type !== "reasoning" && type !== "thinking") return []
    const value = text ?? thinking
    return typeof value === "string" ? [value] : []
  }).join("").trim()
}

function callKeys(calls: readonly unknown[] | undefined): string[] {
  return (calls ?? []).flatMap((call, index) => {
    if (!call || typeof call !== "object") return []
    if ("id" in call && typeof call.id === "string" && call.id) return [call.id]
    if ("name" in call && typeof call.name === "string" && call.name) return [`${index}:${call.name}`]
    return []
  })
}

export function hasNewRetryToolCall(baseline: RetryBaseline, id: string, calls: readonly unknown[]): boolean {
  const previous = baseline.messages.get(id)?.calls
  return baseline.completionGate && callKeys(calls).some(key => !previous?.has(key))
}

function assistantText(message: RetryMessage): string {
  const content = message.content
  if (typeof content === "string") return content.trim()
  if (!Array.isArray(content)) return ""
  return content
    .map((block: unknown) => {
      if (typeof block === "string") return block
      if (!block || typeof block !== "object") return ""
      const { type, text } = block as { type?: unknown; text?: unknown }
      return type === "text" && typeof text === "string" ? text : ""
    })
    .join("")
    .trim()
}

/** Capture the assembled stream state at the retry event, before the next frame. */
export function captureModelRetryBaseline(
  messages: readonly RetryMessage[],
  completionGate = false
): RetryBaseline {
  const baseline: RetryBaseline = { messages: new Map(), completionGate }
  for (const message of messages) {
    if (!message.id || liveStreamMessageRole(message.type) !== "assistant") continue
    baseline.messages.set(message.id, {
      text: assistantText(message),
      reasoning: baseline.completionGate ? assistantReasoning(message) : "",
      calls: completionGate && message.tool_calls?.length ? new Set(callKeys(message.tool_calls)) : undefined
    })
  }
  return baseline
}

export function hasModelRetryProgress(
  baseline: RetryBaseline,
  messages: readonly RetryMessage[]
): boolean {
  return messages.some(message => {
    if (!message.id || liveStreamMessageRole(message.type) !== "assistant") return false
    const previous = baseline.messages.get(message.id)
    const text = assistantText(message)
    if (text && !previous?.text.startsWith(text)) return true
    if (!baseline.completionGate) return false
    const reasoning = assistantReasoning(message)
    return Boolean(reasoning && !previous?.reasoning.startsWith(reasoning)) ||
      Boolean(message.tool_calls?.length && hasNewRetryToolCall(baseline, message.id, message.tool_calls))
  })
}
