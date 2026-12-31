import { AIMessage, ToolMessage, type BaseMessage } from "@langchain/core/messages"

const canvasWriteTools = new Set(["canvas_batch_edit", "canvas_apply_variables"])

function committedRevision(response: ToolMessage): number | undefined {
  if (response.status === "error" || typeof response.content !== "string") return undefined
  try {
    const receipt = JSON.parse(response.content)
    return receipt?.status === "committed" && Number.isSafeInteger(receipt.revision)
      ? receipt.revision
      : undefined
  } catch {
    return undefined
  }
}

/** Preserve each native tool call and reply at its original position. Only the
 * arguments of preceding, durably committed writes are projected. */
export function projectCanvasHistory(messages: BaseMessage[], keep = 3): BaseMessage[] {
  const replies = new Map<string, number>()
  const compact = new Map<number, Map<number, number>>()
  let committedCount = 0
  for (let index = messages.length - 1; index >= 0; index--) {
    const message = messages[index]
    if (ToolMessage.isInstance(message)) {
      const revision = committedRevision(message)
      if (revision !== undefined) replies.set(message.tool_call_id, revision)
      continue
    }
    if (AIMessage.isInstance(message) && message.tool_calls) {
      const calls = message.tool_calls
      for (let callIndex = calls.length - 1; callIndex >= 0; callIndex--) {
        const call = calls[callIndex]
        if (!call.id || !canvasWriteTools.has(call.name)) continue
        const revision = replies.get(call.id)
        if (revision === undefined) continue
        replies.delete(call.id)
        if (++committedCount > keep) {
          const projected = compact.get(index) ?? new Map<number, number>()
          projected.set(callIndex, revision)
          compact.set(index, projected)
        }
      }
    }
    // A tool reply belongs to this assistant round only, even if a gateway
    // reuses the same tool call ID in a later assistant turn.
    replies.clear()
  }
  if (!compact.size) return messages
  return messages.map((message, index) => {
    const revisions = compact.get(index)
    if (!revisions || !AIMessage.isInstance(message) || !message.tool_calls) return message
    const projected = Object.assign(
      Object.create(Object.getPrototypeOf(message)),
      message
    ) as AIMessage
    projected.tool_calls = message.tool_calls.map((call, callIndex) => {
      const revision = revisions.get(callIndex)
      if (revision === undefined) return call
      const { operations, ...args } = call.args
      if (!Array.isArray(operations)) return call
      const targets = [
        ...new Set(
          operations
            .flatMap((op) => [op?.nodeId, op?.parentId])
            .filter((id): id is string => typeof id === "string")
        )
      ].slice(0, 16)
      return {
        ...call,
        args: {
          ...args,
          operations: [],
          committed: {
            count: operations.length,
            revision,
            targets
          }
        }
      }
    })
    return projected
  })
}
