import type { Message, ToolCall, ToolCallState } from "../types"
import { getWorkerToolUiKey, type ToolResultAssociation } from "./worker-tool-result-key"

function areStructuredValuesEqual(left: unknown, right: unknown): boolean {
  if (Object.is(left, right)) return true
  if (typeof left !== typeof right || left === null || right === null) return false

  if (Array.isArray(left) || Array.isArray(right)) {
    if (!Array.isArray(left) || !Array.isArray(right) || left.length !== right.length) {
      return false
    }
    return left.every((value, index) => areStructuredValuesEqual(value, right[index]))
  }

  if (typeof left !== "object" || typeof right !== "object") return false
  if (left instanceof Date || right instanceof Date) {
    return left instanceof Date && right instanceof Date && left.getTime() === right.getTime()
  }

  const leftRecord = left as Record<string, unknown>
  const rightRecord = right as Record<string, unknown>
  const leftKeys = Object.keys(leftRecord)
  const rightKeys = Object.keys(rightRecord)
  if (leftKeys.length !== rightKeys.length) return false

  return leftKeys.every(
    (key) =>
      Object.prototype.hasOwnProperty.call(rightRecord, key) &&
      areStructuredValuesEqual(leftRecord[key], rightRecord[key])
  )
}

export function areToolCallRenderFieldsEqual(left?: ToolCall, right?: ToolCall): boolean {
  return left === right || Boolean(left && right &&
    left.id === right.id &&
    left.name === right.name &&
    areStructuredValuesEqual(left.args, right.args))
}

function areToolCallsEqual(left: Message["tool_calls"], right: Message["tool_calls"]): boolean {
  if (left === right) return true
  if (!left || !right || left.length !== right.length) return false
  return left.every((toolCall, index) => areToolCallRenderFieldsEqual(toolCall, right[index]))
}

export function areMessageRenderFieldsEqual(
  left: Message | null | undefined,
  right: Message | null | undefined
): boolean {
  if (left === right) return true
  if (!left || !right) return false
  return (
    left.id === right.id &&
    left.role === right.role &&
    left.contextLabel === right.contextLabel &&
    left.reasoning === right.reasoning &&
    left.hasChatImages === right.hasChatImages &&
    left.attachmentDeliveryStatus === right.attachmentDeliveryStatus &&
    areStructuredValuesEqual(left.attachmentDelivery, right.attachmentDelivery) &&
    areStructuredValuesEqual(left.botHistoryInputOrigin, right.botHistoryInputOrigin) &&
    areStructuredValuesEqual(left.botHistoryDeliveryScope, right.botHistoryDeliveryScope) &&
    left.content_preview_notice === right.content_preview_notice &&
    areStructuredValuesEqual(left.content, right.content) &&
    areToolCallsEqual(left.tool_calls, right.tool_calls)
  )
}

/**
 * Keep only transcript rows that can change tool-result association or tool-card state.
 * Reasoning-only and ordinary assistant-content updates intentionally disappear from
 * this projection so their high-frequency stream snapshots cannot invalidate tool maps.
 */
export function isToolDerivationMessage(message: Message): boolean {
  return (
    message.role === "user" ||
    (message.role === "assistant" && Boolean(message.tool_calls?.length)) ||
    (message.role === "tool" && Boolean(message.tool_call_id))
  )
}

export function selectToolDerivationMessages(messages: readonly Message[]): Message[] {
  return messages.filter(isToolDerivationMessage)
}

export function areToolDerivationMessagesEqual(
  left: readonly Message[],
  right: readonly Message[]
): boolean {
  if (left === right) return true
  if (left.length !== right.length) return false

  return left.every((message, index) => {
    const other = right[index]
    if (!other || message.id !== other.id || message.role !== other.role) return false
    if (message.role === "user") return true
    if (message.role === "assistant") {
      return areToolCallsEqual(message.tool_calls, other.tool_calls) &&
        areStructuredValuesEqual(message.legacy_checkpoint_tool_outcomes, other.legacy_checkpoint_tool_outcomes)
    }
    return (
      message.tool_call_id === other.tool_call_id &&
      message.name === other.name &&
      message.status === other.status &&
      message.is_error === other.is_error &&
      areStructuredValuesEqual(message.content, other.content)
    )
  })
}

export function createToolDerivationMessageSelector(): (
  messages: readonly Message[]
) => readonly Message[] {
  let stableMessages: readonly Message[] = []
  return (messages) => {
    const candidate = selectToolDerivationMessages(messages)
    if (!areToolDerivationMessagesEqual(stableMessages, candidate)) {
      stableMessages = candidate
    }
    return stableMessages
  }
}

export interface IncrementalToolDerivationProjection {
  messages: readonly Message[]
  version: number
}

/**
 * Updates tool-relevant slots without filtering the complete transcript on an
 * ordinary assistant content frame. Structural changes use the canonical full
 * projection; tool-result content changes replace only their existing slot.
 */
export function createIncrementalToolDerivationProjector(): (
  messages: readonly Message[],
  changedMessages: readonly Message[],
  structureVersion: number,
  excludedIds?: ReadonlyMap<string, string>
) => IncrementalToolDerivationProjection {
  let previousStructureVersion = -1
  let previousMessages: readonly Message[] | undefined
  let previousExcludedIds: ReadonlyMap<string, string> | undefined
  let projected: Message[] = []
  let indexById = new Map<string, number>()
  let version = 0

  const rebuild = (
    messages: readonly Message[],
    excludedIds: ReadonlyMap<string, string> | undefined
  ): IncrementalToolDerivationProjection => {
    projected = messages.filter((message) =>
      !excludedIds?.has(message.id) && isToolDerivationMessage(message)
    )
    indexById = new Map(projected.map((message, index) => [message.id, index]))
    version += 1
    return { messages: projected, version }
  }

  return (messages, changedMessages, structureVersion, excludedIds) => {
    if (
      messages !== previousMessages ||
      structureVersion !== previousStructureVersion ||
      excludedIds !== previousExcludedIds
    ) {
      previousMessages = messages
      previousStructureVersion = structureVersion
      previousExcludedIds = excludedIds
      return rebuild(messages, excludedIds)
    }

    let changed = false
    for (const message of changedMessages) {
      const projectedIndex = indexById.get(message.id)
      const relevant = !excludedIds?.has(message.id) && isToolDerivationMessage(message)
      if (relevant !== (projectedIndex !== undefined)) {
        return rebuild(messages, excludedIds)
      }
      if (!relevant || projectedIndex === undefined || projected[projectedIndex] === message) {
        continue
      }
      projected[projectedIndex] = message
      changed = true
    }
    if (changed) version += 1
    return { messages: projected, version }
  }
}

function areToolResultAssociationsEqual(
  left: ToolResultAssociation | undefined,
  right: ToolResultAssociation | undefined
): boolean {
  if (left === right) return true
  if (!left || !right) return false
  return left.is_error === right.is_error && areStructuredValuesEqual(left.content, right.content)
}

function areToolCallStatesEqual(
  left: ToolCallState | undefined,
  right: ToolCallState | undefined
): boolean {
  if (left === right) return true
  if (!left || !right) return false
  return (
    left.id === right.id &&
    left.status === right.status &&
    left.phase === right.phase &&
    left.name === right.name &&
    left.command === right.command &&
    left.filePath === right.filePath &&
    left.reason === right.reason &&
    left.operation === right.operation &&
    left.code === right.code &&
    left.timeoutMs === right.timeoutMs &&
    areStructuredValuesEqual(left.args, right.args)
  )
}

interface ToolRenderInputs {
  toolResults?: ReadonlyMap<string, ToolResultAssociation>
  toolCallStates?: ReadonlyMap<string, ToolCallState>
  pendingApprovalToolCallKeys?: ReadonlySet<string>
}

export function areToolRenderInputsForKeyEqual(
  key: string,
  previous: ToolRenderInputs,
  next: ToolRenderInputs
): boolean {
  return (
    areToolResultAssociationsEqual(previous.toolResults?.get(key), next.toolResults?.get(key)) &&
    areToolCallStatesEqual(previous.toolCallStates?.get(key), next.toolCallStates?.get(key)) &&
    Boolean(previous.pendingApprovalToolCallKeys?.has(key)) ===
      Boolean(next.pendingApprovalToolCallKeys?.has(key))
  )
}

export function areMessageToolRenderInputsEqual(
  message: Pick<Message, "id" | "tool_calls">,
  previous: ToolRenderInputs,
  next: ToolRenderInputs
): boolean {
  return !message.tool_calls?.length || message.tool_calls.every((toolCall, index) =>
    areToolRenderInputsForKeyEqual(getWorkerToolUiKey(message.id, toolCall.id, index), previous, next)
  )
}
