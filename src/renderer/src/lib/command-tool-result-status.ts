import type { ToolCall, ToolCallStatus, ToolResult } from "@/types"
import { isShellTaskMonitorToolName, readCommandExecutionStatus } from "../../../shared/command-result"
import { botTaskOutputState } from "./bot-tool-result-status"

/** Native execution receipts take precedence over generic tool-call completion. */
export function commandToolResultStatus(
  tool: Pick<ToolCall, "name"> & Partial<Pick<ToolCall, "id">>,
  result?: Pick<ToolResult, "content" | "is_error">
): ToolCallStatus | undefined {
  if ((tool.name !== "execute" && !isShellTaskMonitorToolName(tool.name)) || !result) return undefined
  if (
    tool.id &&
    result.content ===
      `Tool call ${tool.name} with id ${tool.id} was cancelled - another message came in before it could be completed.`
  ) {
    return "interrupted"
  }
  const state = readCommandExecutionStatus(result.content)
  if (state === "needs_review") return "needs_review"
  if (state === "blocked") return "blocked"
  if (state === "rejected") return "rejected"
  if (state === "cancelled") return "interrupted"
  if (state === "timed_out") return "timed_out"
  if (result.is_error || state === "failed") return "failed"
  if (state === "running") return "running"
  if (state === "succeeded") return "completed"
  if (isShellTaskMonitorToolName(tool.name)) {
    const taskState = botTaskOutputState(result.content)
    if (taskState === "succeeded") return "completed"
    if (taskState === "failed") return "failed"
    if (taskState === "interrupted") return "interrupted"
    if (taskState === "pending") return "running"
  }
  // Receiving output proves that the tool returned, not that its command succeeded.
  return "unknown"
}
