import { agentToolStatus } from "../../../shared/command-result"
import type { Message } from "@/types"
import {
  getMessageProviderOccurrence,
  getMessageProviderSourceId,
  getMessageProviderTupleFromMetadata,
  normalizeAppendedMessageIds,
  normalizeCompleteMessageIds
} from "../../../shared/message-role-collision"
import { coalesceSnapshotMessageAliases } from "./snapshot-message-aliases"
import {
  compatibleWorkerProviderIdentity,
  parseWorkerTurnScopedId,
  readWorkerToolResultError,
  workerToolCallSnapshot
} from "./worker-message-content"

export const MAX_WORKER_HISTORY_MESSAGES = 500

/** Both inputs are complete-ID normalized. A scoped message replay is the same
 * worker turn even when a corrected assistant prevents whole-history matching.
 */
export function preserveWorkerHistoryMessageIdentities(
  historyMessages: readonly Message[],
  messages: readonly Message[]
): Message[] {
  const historyById = new Map(historyMessages.map((message) => [message.id, message]))
  return messages.map((message) => {
    if (!message.worker_snapshot_identity || !/^worker-turn-.+-[1-9]\d*::/.test(message.id))
      return message
    const history = historyById.get(message.id)
    if (
      !history ||
      history.role !== message.role ||
      (message.role === "tool" && history.tool_call_id !== message.tool_call_id) ||
      getMessageProviderSourceId(history) !== getMessageProviderSourceId(message) ||
      (getMessageProviderOccurrence(history) ?? 1) !== (getMessageProviderOccurrence(message) ?? 1)
    )
      return message
    return {
      ...message,
      provider_source_id: getMessageProviderSourceId(history),
      provider_occurrence: getMessageProviderOccurrence(history) ?? 1
    }
  })
}

export function hasVisibleWorkerMessageContent(message: Message): boolean {
  if (typeof message.content === "string") return message.content.length > 0
  return Array.isArray(message.content) && message.content.length > 0
}

function checkpointContentText(content: Message["content"]): string {
  if (typeof content === "string") return content
  return content
    .map((block) =>
      block.type === "text" && typeof block.text === "string" ? block.text : ""
    )
    .join("")
}

export function mergeWorkerCheckpointSparseContent(
  historyMessage: Message,
  liveMessage: Message
): Message["content"] {
  if (
    liveMessage.worker_content_source === "snapshot" &&
    !hasVisibleWorkerMessageContent(liveMessage)
  ) {
    return liveMessage.content
  }
  if (!hasVisibleWorkerMessageContent(liveMessage)) return historyMessage.content
  if (
    Array.isArray(historyMessage.content) &&
    typeof liveMessage.content === "string" &&
    checkpointContentText(historyMessage.content) === liveMessage.content
  ) {
    return historyMessage.content
  }
  return liveMessage.content
}

export function canMatchWorkerCheckpointIdentity(left: Message, right: Message): boolean {
  if (!compatibleWorkerProviderIdentity(left, right)) return false
  if (Boolean(left.worker_provider_identity) === Boolean(right.worker_provider_identity))
    return true
  if (left.id === right.id) return true

  // A declared source can equal an unrelated wire ID. Use recorded aliases within the same turn.
  const leftRawId = parseWorkerTurnScopedId(left.id)?.rawId ?? left.id
  const rightRawId = parseWorkerTurnScopedId(right.id)?.rawId ?? right.id
  const leftScope = left.id.slice(0, left.id.length - leftRawId.length)
  const rightScope = right.id.slice(0, right.id.length - rightRawId.length)
  return (
    leftScope === rightScope &&
    (left.worker_provider_wire_ids?.includes(rightRawId) === true ||
      right.worker_provider_wire_ids?.includes(leftRawId) === true)
  )
}

export function checkpointHistoryMessageMatchesSparseLive(
  historyMessage: Message,
  liveMessage: Message
): boolean {
  if (historyMessage.role !== liveMessage.role) return false
  if (!canMatchWorkerCheckpointIdentity(historyMessage, liveMessage)) return false
  if (getMessageProviderSourceId(historyMessage) !== getMessageProviderSourceId(liveMessage)) {
    return false
  }
  if (hasVisibleWorkerMessageContent(liveMessage)) {
    if (typeof liveMessage.content === "string") {
      if (checkpointContentText(historyMessage.content) !== liveMessage.content) return false
    } else if (JSON.stringify(historyMessage.content) !== JSON.stringify(liveMessage.content)) {
      return false
    }
  }
  if (historyMessage.role === "assistant") {
    const liveToolCalls = liveMessage.tool_calls
    if (!liveToolCalls?.length) return true
    const historyToolCalls = historyMessage.tool_calls
    if (!historyToolCalls?.length || historyToolCalls.length < liveToolCalls.length) return false
    const usedHistoryIndexes = new Set<number>()
    return liveToolCalls.every((toolCall, index) => {
      const historyIndex = toolCall.id
        ? historyToolCalls.findIndex(
            (historyToolCall, candidateIndex) =>
              !usedHistoryIndexes.has(candidateIndex) && historyToolCall.id === toolCall.id
          )
        : historyToolCalls.findIndex(
            (historyToolCall, candidateIndex) =>
              !usedHistoryIndexes.has(candidateIndex) &&
              !historyToolCall.id &&
              historyToolCall.name === toolCall.name &&
              (candidateIndex === index || toolCall.name !== undefined)
          )
      if (historyIndex < 0) return false
      const historyToolCall = historyToolCalls[historyIndex]
      if (historyToolCall.name && toolCall.name && historyToolCall.name !== toolCall.name) {
        return false
      }
      usedHistoryIndexes.add(historyIndex)
      return true
    })
  }
  if (historyMessage.role === "tool") {
    return (
      historyMessage.tool_call_id === liveMessage.tool_call_id &&
      (!historyMessage.name || !liveMessage.name || historyMessage.name === liveMessage.name)
    )
  }
  return true
}

export function isCompleteWorkerSnapshotCoveringHistory(
  historyMessages: readonly Message[],
  liveMessages: readonly Message[]
): boolean {
  if (historyMessages.length === 0 || liveMessages.length < historyMessages.length) return false

  const normalizedHistoryMessages = normalizeCompleteMessageIds(historyMessages)
  const liveOffset = liveMessages.length - historyMessages.length
  return historyMessages.every(
    (message, index) => {
      const liveMessage = liveMessages[liveOffset + index]
      const normalizedHistoryMessage = normalizedHistoryMessages[index]
      return (
        checkpointHistoryMessageMatchesSparseLive(message, liveMessage) &&
        workerSameRoleOccurrencesAlign(normalizedHistoryMessage, liveMessage)
      )
    }
  )
}

export function getWorkerSameRoleOccurrence(message: Message): number {
  return getMessageProviderOccurrence(message) ?? 1
}

export function isExplicitWorkerOccurrenceAfter(
  historyMessage: Message,
  liveMessage: Message
): boolean {
  return (
    historyMessage.role === liveMessage.role &&
    getMessageProviderSourceId(historyMessage) === getMessageProviderSourceId(liveMessage) &&
    getMessageProviderOccurrence(liveMessage) !== undefined &&
    getWorkerSameRoleOccurrence(liveMessage) > getWorkerSameRoleOccurrence(historyMessage)
  )
}

function workerSameRoleOccurrencesAlign(
  historyMessage: Message,
  liveMessage: Message
): boolean {
  const historyHasOccurrence = getMessageProviderOccurrence(historyMessage) !== undefined
  const liveHasOccurrence = getMessageProviderOccurrence(liveMessage) !== undefined
  if (!historyHasOccurrence && !liveHasOccurrence) return true
  return getWorkerSameRoleOccurrence(historyMessage) === getWorkerSameRoleOccurrence(liveMessage)
}

export function normalizeWorkerMessagesAfterHistory(
  historyMessages: readonly Message[],
  messages: readonly Message[]
): Message[] {
  return normalizeAppendedMessageIds(normalizeCompleteMessageIds(historyMessages), messages, {
    splitAssistantAfterTool: true,
    forceAppend: true
  })
}

type SerializedCheckpointMessage = {
  id?: string | string[]
  _getType?: () => string
  type?: string
  content?: Message["content"]
  tool_calls?: Message["tool_calls"]
  tool_call_id?: string
  name?: string
  status?: string
  is_error?: boolean
  additional_kwargs?: Record<string, unknown>
  kwargs?: {
    id?: string
    type?: string
    content?: Message["content"]
    tool_calls?: Message["tool_calls"]
    tool_call_id?: string
    name?: string
    status?: string
    is_error?: boolean
    additional_kwargs?: Record<string, unknown>
  }
}

function createWorkerSnapshotFallbackMessageId(index: number): string {
  return `worker-snapshot-${index}`
}

function createWorkerTurnScopedMessageId(
  workerThreadId: string,
  rawId: string,
  workerTurn: number
): string {
  const prefix = `worker-turn-${workerThreadId}-${workerTurn}::`
  return rawId.startsWith(prefix) ? rawId : `${prefix}${rawId}`
}

function messageRoleFromCheckpoint(message: SerializedCheckpointMessage): Message["role"] {
  if (typeof message._getType === "function") {
    const type = message._getType()
    if (type === "human") return "user"
    if (type === "tool") return "tool"
    if (type === "system") return "system"
    return "assistant"
  }

  const classId = Array.isArray(message.id) ? message.id : []
  const className = classId[classId.length - 1] || ""
  if (className.includes("HumanMessage")) return "user"
  if (className.includes("ToolMessage")) return "tool"
  if (className.includes("SystemMessage")) return "system"
  if (className.includes("AIMessage")) return "assistant"

  const type = message.type ?? message.kwargs?.type
  if (type === "human" || type === "user") return "user"
  if (type === "tool") return "tool"
  if (type === "system") return "system"
  return "assistant"
}

function messageFromCheckpoint(
  message: SerializedCheckpointMessage,
  index: number,
  workerThreadId?: string,
  workerTurn?: number
): Message | null {
  const additionalKwargs = message.additional_kwargs ?? message.kwargs?.additional_kwargs
  if (additionalKwargs?.cmb_internal_coordinator_notification === true) return null

  const role = messageRoleFromCheckpoint(message)
  if (role === "system") return null

  const rawContent = message.content ?? message.kwargs?.content
  const content: Message["content"] =
    typeof rawContent === "string" || Array.isArray(rawContent) ? rawContent : ""
  const toolCalls = message.tool_calls ?? message.kwargs?.tool_calls
  const toolCallId = message.tool_call_id ?? message.kwargs?.tool_call_id
  const toolName = message.name ?? message.kwargs?.name
  const toolStatus = message.status ?? message.kwargs?.status
  const displayStatus = agentToolStatus(toolName, toolStatus, additionalKwargs)
  const isToolError = readWorkerToolResultError(
    toolStatus,
    message.is_error,
    message.kwargs?.is_error,
    typeof additionalKwargs?.is_error === "boolean" ? additionalKwargs.is_error : undefined
  )
  const wireId = message.kwargs?.id ?? (typeof message.id === "string" ? message.id : undefined)
  const rawMessageId = wireId ?? createWorkerSnapshotFallbackMessageId(index)
  const messageId =
    workerThreadId && workerTurn
      ? createWorkerTurnScopedMessageId(workerThreadId, rawMessageId, workerTurn)
      : rawMessageId
  const providerTuple = getMessageProviderTupleFromMetadata(additionalKwargs)

  return {
    id: messageId,
    role,
    content,
    ...(providerTuple && {
      ...providerTuple,
      worker_provider_identity: true,
      ...(wireId &&
        !wireId.startsWith("worker-snapshot-") && {
          worker_provider_wire_ids: [parseWorkerTurnScopedId(wireId)?.rawId ?? wireId]
        }),
      provider_source_id:
        workerThreadId && workerTurn
          ? createWorkerTurnScopedMessageId(
              workerThreadId,
              providerTuple.provider_source_id,
              workerTurn
            )
          : providerTuple.provider_source_id
    }),
    ...(role === "assistant" && Array.isArray(toolCalls) && workerToolCallSnapshot(toolCalls)),
    ...(role === "tool" && toolCallId && { tool_call_id: toolCallId }),
    ...(role === "tool" && toolName && { name: toolName }),
    ...(role === "tool" && displayStatus && { status: displayStatus }),
    ...(role === "tool" && isToolError !== undefined && { is_error: isToolError }),
    created_at: new Date()
  }
}

export function buildWorkerCheckpointHistory(
  rawMessages: readonly unknown[],
  workerThreadId: string
): { messages: Message[]; truncatedCount: number } {
  let workerTurn = 0
  const workerTurnByIndex = rawMessages.map((rawMessage) => {
    if (
      rawMessage &&
      typeof rawMessage === "object" &&
      !Array.isArray(rawMessage) &&
      messageRoleFromCheckpoint(rawMessage as SerializedCheckpointMessage) === "user" &&
      (rawMessage as SerializedCheckpointMessage).additional_kwargs
        ?.cmb_internal_coordinator_notification !== true &&
      (rawMessage as SerializedCheckpointMessage).kwargs?.additional_kwargs
        ?.cmb_internal_coordinator_notification !== true
    ) {
      workerTurn += 1
    }
    return workerTurn > 0 ? workerTurn : undefined
  })
  const startIndex = Math.max(0, rawMessages.length - MAX_WORKER_HISTORY_MESSAGES)
  const indexedMessages = rawMessages
    .map((rawMessage, absoluteIndex) => {
      if (!rawMessage || typeof rawMessage !== "object" || Array.isArray(rawMessage)) return null
      const message = messageFromCheckpoint(
        rawMessage as SerializedCheckpointMessage,
        absoluteIndex,
        workerThreadId,
        workerTurnByIndex[absoluteIndex]
      )
      return message ? { absoluteIndex, message } : null
    })
    .filter((entry): entry is { absoluteIndex: number; message: Message } => entry !== null)
  const prefixLength = indexedMessages.findIndex((entry) => entry.absoluteIndex >= startIndex)
  if (prefixLength === -1) return { messages: [], truncatedCount: startIndex }
  const prefix = indexedMessages.slice(0, prefixLength).map((entry) => entry.message)
  const tail = coalesceSnapshotMessageAliases(
    indexedMessages.slice(prefixLength).map((entry) => entry.message)
  )
  const messages = normalizeCompleteMessageIds([...prefix, ...tail]).slice(prefixLength)
  return { messages, truncatedCount: startIndex }
}
