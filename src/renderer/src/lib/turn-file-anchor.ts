import type { Message } from "@/types"
import { isImRemoteControlTranscriptMessageId } from "../../../shared/im-remote-transcript"
import type { TurnFileSummary } from "../../../shared/turn-file-changes"

export interface CompletedTurnFileAnchor {
  userId: string
  messageId: string
}

export function resolveTurnFileAnchors(
  messages: readonly Pick<Message, "id" | "role" | "ordinal">[],
  visibleIndexes: readonly number[],
  gapIndex: number | undefined,
  tailIncomplete: boolean,
  summaries?: ReadonlyMap<string, Pick<TurnFileSummary, "notificationBoundary" | "leadingMessageId"> | null>,
  completedAnchor?: CompletedTurnFileAnchor
): Map<number, string> {
  const anchors = new Map<number, string>()
  let turnId: string | undefined
  let lastVisibleIndex: number | undefined
  let lastAssistantIndex: number | undefined
  let visibleOffset = 0
  let boundary: TurnFileSummary["notificationBoundary"]
  let completedMessageId: string | undefined
  const firstId = messages[0]?.id
  const leadingMessageId = firstId ? summaries?.get(firstId)?.leadingMessageId : undefined

  function finishTurn() {
    // While the notification boundary is being persisted, only the previous
    // reply we actually displayed can close this turn.
    if (completedMessageId) return
    // Keep the card with the assistant and its actions when system notices follow the reply.
    const anchor = turnId === leadingMessageId ? lastAssistantIndex : lastAssistantIndex ?? lastVisibleIndex
    if (turnId !== undefined && anchor !== undefined) anchors.set(anchor, turnId)
  }

  function startTurn(userId?: string) {
    turnId = userId
    boundary = userId === undefined ? undefined : summaries?.get(userId)?.notificationBoundary
    completedMessageId = !boundary && completedAnchor?.userId === userId
      ? completedAnchor?.messageId : undefined
    lastVisibleIndex = undefined
    lastAssistantIndex = undefined
  }

  if (firstId && leadingMessageId === firstId) startTurn(firstId)
  for (let index = 0; index < messages.length; index += 1) {
    const { id, role, ordinal } = messages[index]
    // Hidden user rows still start turns. A gap discards any unfinished turn.
    if (index === gapIndex) {
      startTurn(role === "user" ? id : undefined)
    } else if (role === "user" || (boundary && ordinal !== undefined && ordinal >= boundary.ordinal)) {
      finishTurn()
      startTurn(role === "user" ? id : undefined)
    }
    if (visibleIndexes[visibleOffset] === index) {
      visibleOffset += 1
      if (role !== "tool" && !isImRemoteControlTranscriptMessageId(id)) {
        lastVisibleIndex = index
        // A live reply outside durable history can only own a bounded partial
        // turn's card when it matches that turn's saved final reply.
        const unverifiedLeadingReply = turnId === leadingMessageId && boundary &&
          ordinal === undefined && id !== boundary.lastOwnedMessageId
        if (role === "assistant" && !unverifiedLeadingReply) lastAssistantIndex = index
      }
    }
    if (id === boundary?.lastOwnedMessageId || id === completedMessageId) {
      completedMessageId = undefined
      finishTurn()
      startTurn()
    }
  }
  if (!tailIncomplete) finishTurn()
  return anchors
}
