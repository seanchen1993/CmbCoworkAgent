import { getWorkerToolUiKey, resolveToolResultOwnership } from "../../shared/tool-result-ownership"
import type { ToolOwnershipMessage } from "../../shared/tool-result-ownership"

export function resultStatus(result: { status?: unknown; is_error?: unknown }) {
  switch (result.status) {
    case "rejected":
      return "rejected"
    case "interrupted":
    case "cancelled":
    case "canceled":
      return "interrupted"
    case "error":
    case "failed":
      return "failed"
    default:
      return result.is_error === true ? "failed" : "completed"
  }
}

type ExecutionMessage = Omit<ToolOwnershipMessage, "tool_calls"> & {
  status?: string
  is_error?: boolean
  reasoning?: string
  tool_calls?: { id?: string; name?: string }[]
}

// Resolve in durable order before applying the HTTP timestamp sort. A call ID
// alone is not unique across turns or worker executions.
export function withExecutionStatus<T extends ExecutionMessage>(messages: T[], active: boolean) {
  const results = resolveToolResultOwnership(messages)
  const lastUser = messages.findLastIndex((message) => message.role === "user")
  const tasks = new Map<string, string>()
  const projected = messages.map((message, index) => {
    if (message.role === "tool") return { ...message, tool_status: resultStatus(message) }
    if (message.role !== "assistant") return message
    const tool_calls = message.tool_calls?.map((call, slot) => {
      const result = results.get(getWorkerToolUiKey(message.id, call.id, slot))
      const status = result
        ? resultStatus(result)
        : active && index >= lastUser
          ? "running"
          : "unknown"
      if (call.name === "task" && call.id) {
        tasks.set(call.id, tasks.has(call.id) ? "unknown" : status)
      }
      return { ...call, status }
    })
    return {
      ...message,
      ...(message.reasoning !== undefined && { reasoning_content: message.reasoning }),
      ...(tool_calls && { tool_calls })
    }
  })
  return { messages: projected, tasks }
}
