export type CommandExecutionStatus =
  | "needs_review"
  | "blocked"
  | "rejected"
  | "running"
  | "succeeded"
  | "failed"
  | "cancelled"
  | "timed_out"
  | "unknown"

export interface CommandExecutionResult {
  output: string
  exitCode: number | null
  truncated?: boolean
  executionStatus?: CommandExecutionStatus
  cancelled?: boolean
  capReached?: boolean
}

export const SHELL_TASK_MONITOR_TOOL_NAME = "monitor"
export const SHELL_TASK_OUTPUT_TOOL_NAME = "task_output"
export const SHELL_TASK_MONITOR_TOOL_NAMES = [
  SHELL_TASK_MONITOR_TOOL_NAME,
  SHELL_TASK_OUTPUT_TOOL_NAME
] as const

export function isShellTaskMonitorToolName(
  name: string | undefined
): name is (typeof SHELL_TASK_MONITOR_TOOL_NAMES)[number] {
  return name === SHELL_TASK_MONITOR_TOOL_NAME || name === SHELL_TASK_OUTPUT_TOOL_NAME
}

export function appendCommandStatus(output: string, status: CommandExecutionStatus): string {
  return `${output}\n[Command execution status: ${status}]`
}

/** Status comes from the executor, before output and hook feedback are serialized. */
export function commandExecutionStatus(
  result: Pick<CommandExecutionResult, "exitCode" | "executionStatus" | "capReached" | "cancelled">
): CommandExecutionStatus {
  if (result.cancelled) return "cancelled"
  if (result.capReached) return "timed_out"
  if (result.executionStatus && result.executionStatus !== "succeeded")
    return result.executionStatus
  if (result.exitCode === 0) return "succeeded"
  if (typeof result.exitCode === "number") return "failed"
  return "unknown"
}

export function commandNotStartedResult(
  executionStatus: "needs_review" | "blocked" | "rejected" | "cancelled",
  reason: string
): { output: string; exitCode: 1; truncated: false; executionStatus: CommandExecutionStatus } {
  return { output: reason, exitCode: 1, truncated: false, executionStatus }
}

/** Append the authoritative receipt after stdout and all post-hook feedback. */
export function formatCommandResult(result: CommandExecutionResult): string {
  const parts = [result.output]
  if (typeof result.exitCode === "number") {
    const outcome = result.exitCode === 0 ? "succeeded" : "failed"
    parts.push(`\n[Command ${outcome} with exit code ${result.exitCode}]`)
  }
  if (result.truncated) parts.push("\n[Output was truncated due to size limits]")
  return appendCommandStatus(parts.join(""), commandExecutionStatus(result))
}

/**
 * Only the final host receipt is a status. Earlier stdout may quote receipts.
 * Legacy history uses the existing exit-code trailer when no new receipt exists.
 */
export function readCommandExecutionStatus(result: unknown): CommandExecutionStatus | undefined {
  if (typeof result !== "string") return undefined
  const state =
    /(?:^|\r?\n)\[Command execution status: (needs_review|blocked|rejected|running|succeeded|failed|cancelled|timed_out|unknown)\](?:\r?\n)*$/.exec(
      result
    )
  if (state) return state[1] as CommandExecutionStatus
  const match =
    /(?:^|\r?\n)\[Command (succeeded|failed) with exit code (-?\d+)\](?:\r?\n\[Output was truncated(?: due to size limits)?\])?(?:\r?\n)*$/.exec(
      result
    )
  if (!match) return undefined
  return match[1] === "succeeded" && match[2] === "0" ? "succeeded" : "failed"
}

export function hasFailedCommandResult(result: unknown): boolean {
  const state = readCommandExecutionStatus(result)
  return (
    state === "failed" ||
    state === "blocked" ||
    state === "rejected" ||
    state === "cancelled" ||
    state === "timed_out"
  )
}
