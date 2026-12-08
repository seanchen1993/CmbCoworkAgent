import { mergeContent, type MessageContent } from "@langchain/core/messages"

import { isCompletedRouteValuePrefix, sameCompletedRouteValue } from "./message-role-identity"

export * from "./message-role-identity"

export interface CompletedMessageContentRouteState {
  matched: boolean
  complete: boolean
  observedContent?: unknown
}

function completedRouteTextContent(content: unknown): string | undefined {
  if (typeof content === "string") return content
  if (!Array.isArray(content)) return undefined
  let text = ""
  for (const block of content) {
    if (typeof block === "string") {
      text += block
      continue
    }
    if (
      !block ||
      typeof block !== "object" ||
      Array.isArray(block) ||
      (block as { type?: unknown }).type !== "text" ||
      typeof (block as { text?: unknown }).text !== "string"
    ) {
      return undefined
    }
    text += (block as { text: string }).text
  }
  return text
}

function mergeCompletedRouteContent(first: unknown, second: unknown): unknown | undefined {
  if (
    (typeof first !== "string" && !Array.isArray(first)) ||
    (typeof second !== "string" && !Array.isArray(second))
  ) {
    return undefined
  }
  try {
    return mergeContent(first as MessageContent, second as MessageContent)
  } catch {
    return undefined
  }
}

/** Merge two true message-mode deltas using LangChain's block-aware rules. */
export function mergeIncrementalMessageContent(
  existing: string | unknown[],
  incoming: string | unknown[]
): string | unknown[] {
  const merged = mergeCompletedRouteContent(existing, incoming)
  return typeof merged === "string" || Array.isArray(merged) ? merged : incoming
}

function completedRouteValueSize(value: unknown): number {
  try {
    return JSON.stringify(value).length
  } catch {
    return 0
  }
}

/**
 * Advances a delayed completed-message route across either delta chunks or
 * cumulative snapshots. The caller owns the route lifetime: a mismatch means
 * the next assistant has started, while a complete match consumes the route.
 */
export function advanceCompletedMessageContentRoute(
  fullContent: unknown,
  observedContent: unknown,
  incomingContent: unknown
): CompletedMessageContentRouteState {
  const fullText = completedRouteTextContent(fullContent)
  const incomingText = completedRouteTextContent(incomingContent)
  const observedText = completedRouteTextContent(observedContent)
  if (
    fullText !== undefined &&
    incomingText !== undefined &&
    (observedContent === undefined || observedText !== undefined)
  ) {
    if (!incomingText && fullText) {
      return { matched: false, complete: false }
    }

    const candidates = new Set<string>([incomingText])
    if (observedText !== undefined) {
      candidates.add(`${observedText}${incomingText}`)
      if (incomingText.startsWith(observedText)) candidates.add(incomingText)
      if (observedText.startsWith(incomingText)) candidates.add(observedText)
    }
    const nextObserved = [...candidates]
      .filter((candidate) => fullText.startsWith(candidate))
      .sort((left, right) => right.length - left.length)[0]
    return nextObserved === undefined
      ? { matched: false, complete: false }
      : {
          matched: true,
          complete: nextObserved === fullText,
          observedContent: nextObserved
        }
  }

  if (Array.isArray(fullContent) && Array.isArray(incomingContent)) {
    const candidates: unknown[] = [incomingContent]
    if (typeof observedContent === "string" || Array.isArray(observedContent)) {
      const merged = mergeCompletedRouteContent(observedContent, incomingContent)
      if (merged !== undefined) candidates.push(merged)
      if (isCompletedRouteValuePrefix(observedContent, incomingContent)) {
        candidates.push(observedContent)
      }
    }
    const nextObserved = candidates
      .filter((candidate) => isCompletedRouteValuePrefix(fullContent, candidate))
      .sort((left, right) => completedRouteValueSize(right) - completedRouteValueSize(left))[0]
    return nextObserved === undefined
      ? { matched: false, complete: false }
      : {
          matched: true,
          complete:
            isCompletedRouteValuePrefix(nextObserved, fullContent) &&
            isCompletedRouteValuePrefix(fullContent, nextObserved),
          observedContent: nextObserved
        }
  }

  const matched = sameCompletedRouteValue(fullContent, incomingContent)
  return {
    matched,
    complete: matched,
    ...(matched ? { observedContent: incomingContent } : {})
  }
}
