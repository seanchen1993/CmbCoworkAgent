import { commandExitStatus } from "../../../shared/command-result"
import { hasCompactFileMutationReceipt } from "../../../shared/turn-file-changes"
import type { Message, ToolCall, ToolCallState, ToolCallStatus, ToolResult } from "@/types"
import {
  isCoordinatorWorkerToolName,
  normalizeCoordinatorWorkerToolArgsForDisplay
} from "@/lib/coordinator-worker-tool-args"
import { getWorkerToolUiKey } from "./worker-tool-result-key"

const appendedHookFeedback = /\r?\n\r?\n\[Hook (?:output|context|notice|requested review|stopped turn)\b/

function withoutAppendedHookFeedback(content: string): string {
  const feedbackAt = content.search(appendedHookFeedback)
  return (feedbackAt < 0 ? content : content.slice(0, feedbackAt)).trim()
}

export { hasCompactFileMutationReceipt }

// Use display order: the newest tool call can still exist only in the live stream.
export function compactToolTailIndex(
  toolMessages: readonly Pick<Message, "id">[],
  displayIndexes: ReadonlyMap<string, number>,
  firstTailIndex: number
): number {
  const first = toolMessages.findIndex(({ id }) => (displayIndexes.get(id) ?? -1) >= firstTailIndex)
  return first < 0 ? toolMessages.length : first
}

// A historical page can end at the call or between the replies to a parallel batch.
export function compactGapToolKeys(
  messages: readonly Message[],
  lastIndex?: number,
  hiddenIds?: ReadonlySet<string> | ReadonlyMap<string, string>
): Set<string> | undefined {
  if (lastIndex === undefined || !(lastIndex >= 0 && lastIndex < messages.length)) return
  let index = lastIndex
  while (index >= 0 && messages[index] && (messages[index].role === "tool" || hiddenIds?.has(messages[index].id))) index--
  const owner = messages[index]
  if (owner?.role !== "assistant" || !owner.tool_calls?.length) return
  return new Set(owner.tool_calls.map((call, slot) => getWorkerToolUiKey(owner.id, call.id, slot)))
}

// The collapsed submission shows only the first 160 characters of the JSON payload.
// Account for one extra character to distinguish an exact fit from a truncated preview.
export function compactSubmissionPreview(args: Record<string, unknown>): string {
  const limit = 160
  let text = ""
  function append(part: string): void {
    text += part.slice(0, limit + 1 - text.length)
  }
  function write(value: unknown): void {
    if (text.length > limit) return
    if (typeof value === "string") {
      append(JSON.stringify(value.slice(0, limit + 2 - text.length)))
    } else if (Array.isArray(value)) {
      append("[")
      for (let index = 0; index < value.length && text.length <= limit; index++) {
        if (index) append(",")
        write(value[index])
      }
      append("]")
    } else if (value !== null && typeof value === "object") {
      append("{")
      let first = true
      for (const key in value) {
        if (text.length > limit) break
        if (!Object.prototype.hasOwnProperty.call(value, key)) continue
        const field = (value as Record<string, unknown>)[key]
        if (field === undefined) continue
        if (!first) append(",")
        first = false
        write(key)
        append(":")
        write(field)
      }
      append("}")
    } else {
      append(typeof value === "bigint" ? JSON.stringify(String(value)) : JSON.stringify(value) ?? "null")
    }
  }
  write(args)
  return text.length > limit ? text.slice(0, limit) + "…" : text
}

export function compactEditOccurrences(result: unknown): number | undefined {
  if (!hasCompactFileMutationReceipt("edit_file", result) || typeof result !== "string") return undefined
  const count = /^Successfully replaced (\d+) occurrence\(s\) in /.exec(result)?.[1]
  const value = Number(count)
  return Number.isSafeInteger(value) && value > 0 ? value : undefined
}

// The script validator can return a diagnostic in a plain ToolMessage.
export function workflowDraftDiagnostic(content: unknown): string | undefined {
  if (typeof content !== "string") return undefined
  const diagnostic = content.replace(/^(?:Tool execution failed: |Error: )/, "")
  if (/^(?:invalid meta:|meta must be a pure literal:|workflow script (?:is empty|is too large:|has a syntax error:|body failed to compile:)|`export const meta = \{ name, description, phases \}` must be the FIRST statement|import\/export statements are not allowed in the script body|dynamic import\(\) and import\.meta are not allowed|(?:new Date|Date(?:\.now)?|Math\.random)\(\) is unavailable in workflow scripts)/i.test(diagnostic)) {
    return diagnostic.split("\n", 1)[0]
  }
  return undefined
}

export function getCompactToolResultStatus(
  call: Pick<ToolCall, "id" | "name">,
  result: Pick<ToolResult, "content" | "is_error">,
  previousStatus?: ToolCallStatus
): ToolCallStatus | undefined {
  const { name, id } = call
  // Both tools can return validation feedback as a normal message, leaving the model free to retry.
  if (name === "structured_output") {
    if (result.content === "[This tool call did not complete. Call structured_output again, exactly once, " +
        "by itself, with input matching the required JSON Schema.]") return "interrupted"
    return result.is_error || (typeof result.content === "string" && result.content.startsWith("StructuredOutput schema mismatch:\n"))
      ? "failed" : undefined
  }
  if (name === "workflow") {
    if (workflowDraftDiagnostic(result.content)) return "failed"
    // Declining a launch returns a normal tool message with a native rejection receipt.
    if (result.is_error || typeof result.content !== "string" || !result.content.startsWith("{")) return undefined
    try {
      const receipt = JSON.parse(withoutAppendedHookFeedback(result.content))
      return receipt?.status === "rejected" ? "rejected" : undefined
    } catch {
      return undefined
    }
  }
  if (name === "execute" && typeof result.content === "string") {
    const output = result.content
    // A command which actually ran has a separate exit-code line after stdout.
    const exitStatus = commandExitStatus(output.length > 256 ? " " + output.slice(-256) : output)
    if (!result.is_error && exitStatus === "completed") return undefined
    if (!exitStatus && (output === `Tool call execute with id ${id} was cancelled - another message came in before it could be completed.` ||
        output === "Background task was cancelled before it started." ||
        output === "Background task was not started because the application is shutting down.")) return "interrupted"
    if (!result.is_error && !exitStatus &&
        !/^(?:Command was not started[.:] |execute blocked: this is a read-only agent|Command forbidden: |\[Hook blocked\] |Error: Invalid cwd: )/.test(output)) return undefined
    return previousStatus === "rejected" || previousStatus === "interrupted" ? previousStatus : "failed"
  }
  if (name === "code_exec") {
    // A script may legitimately print the same strings as a failed or rejected invocation.
    return previousStatus === "rejected" || previousStatus === "interrupted" || previousStatus === "failed"
      ? previousStatus : undefined
  }
  const isWrite = name === "write_file"
  const isEdit = name === "edit_file"
  const isSearch = name === "ls" || name === "glob" || name === "grep"
  if (!isWrite && !isEdit && name !== "read_file" && !isSearch) return undefined
  if (!result.is_error && hasCompactFileMutationReceipt(name, result.content)) return "completed"
  if (previousStatus === "rejected" || previousStatus === "interrupted") return previousStatus
  if (typeof result.content !== "string") return result.is_error ? "failed" : undefined

  // DeepAgents wraps backend error text in a successful ToolMessage. Match the
  // backend's own receipts and leave other legacy results to the transport status.
  const content = result.content
  // A normal search listing can be large. Only the sandbox/SDK diagnostics start this way.
  if (isSearch) {
    if (content === `Tool call ${name} with id ${id} was cancelled - another message came in before it could be completed.`)
      return "interrupted"
    if (result.is_error || content.startsWith("[Hook blocked] ") || (name === "ls" && (
      content === "Error: Access denied — this directory is restricted by sandbox policy." ||
      (content.startsWith("Error listing '") && content.endsWith("': skill is disabled"))
    ))) return "failed"
    return undefined
  }
  // A successful read can be large and begins with numbered lines or a preview header.
  if (name === "read_file" && !result.is_error &&
      !content.startsWith("Error") && !content.startsWith("Tool call ")) return undefined
  const output = withoutAppendedHookFeedback(content)
  if (output === `Tool call ${name} with id ${id} was cancelled - another message came in before it could be completed.`)
    return "interrupted"

  if (isWrite || isEdit) {
    const action = isWrite ? "写入" : "编辑"
    if (output === `文件${action}被用户拒绝。`) return "rejected"
    if (output === `文件${action}已取消。`) return "interrupted"
  }
  if (result.is_error) return "failed"
  if (name === "read_file") {
    const readFailure = /^Error reading (?:file|skill) '.+': /s.test(output) ||
      /^Error: Access denied — '.+?' is restricted by sandbox policy\.(?=\s*$|\r?\n\r?\n\[Hook (?:output|context|notice|requested review|stopped turn)\])/s.test(content) ||
      /^Error: Line offset (?:\d+|\d(?:\.\d+)?e\+\d+) exceeds file length \(\d+ lines\)$/.test(output) ||
      /^Error: (?:offset must be a non-negative integer|limit must be (?:a positive integer|less than or equal to \d+))$/.test(output)
    return readFailure ? "failed" : undefined
  }
  const couldNotWrite = isWrite && output.startsWith("Cannot write to ")
  const operation = isWrite ? "Error writing file '" : "Error editing file '"
  return couldNotWrite || output.startsWith(operation) || content.startsWith("Access denied — '") ||
    output.startsWith("该市场资源受保护，") || output.startsWith("只读沙箱模式下") ||
    output.startsWith("Memory storage is managed by the background summarizer. Direct ") ||
    output.startsWith("[Hook blocked] ")
    ? "failed" : undefined
}

export function findLegacyApprovalUserMessageId(
  messages: readonly Message[],
  approvalKeys: ReadonlySet<string>,
  toolStates: ReadonlyMap<string, ToolCallState>,
  tailStart: number
): string | undefined {
  if (!approvalKeys.size) return undefined
  const unmatched = new Set(approvalKeys)
  for (let index = messages.length - 1; index >= tailStart; index--) {
    const message = messages[index]
    // The newest user boundary in the resident tail is the only candidate owner.
    if (message.role === "user") return unmatched.size ? undefined : message.id
    if (!unmatched.size || message.role !== "assistant") continue
    message.tool_calls?.forEach((call, slot) => {
      const key = getWorkerToolUiKey(message.id, call.id, slot)
      if (toolStates.get(key)?.status === "awaiting_approval") unmatched.delete(key)
    })
  }
  return undefined
}

export function isResultlessCompletedToolCall(toolCall: {
  name?: string
  args?: Record<string, unknown>
}): boolean {
  return toolCall.name === "write_todos" && Array.isArray(toolCall.args?.todos)
}

export function normalizeToolCallForDisplay<
  T extends { name: string; args?: Record<string, unknown> }
>(toolCall: T): T {
  if (!toolCall.args || !isCoordinatorWorkerToolName(toolCall.name)) return toolCall
  return {
    ...toolCall,
    args: normalizeCoordinatorWorkerToolArgsForDisplay(toolCall.name, toolCall.args)
  }
}

export function hydrateToolCall(
  toolCall: { id: string; name: string; args?: Record<string, unknown> },
  toolState?: ToolCallState
): { id: string; name: string; args: Record<string, unknown> } {
  return {
    ...toolCall,
    name: toolCall.name || toolState?.name || "execute",
    args: {
      ...(toolState?.args || {}),
      ...(toolCall.args || {})
    }
  }
}
