export const rejectedCommandReceipt =
  /^Command rejected by user\.\r?\n\[Command failed with exit code 1\]$/

export type CommandOutcome = "rejected" | "failed"

export function readCommandOutcome(value: unknown): CommandOutcome | undefined {
  return value === "rejected" || value === "failed" ? value : undefined
}

/** Only the nested transcript uses these display statuses. Keep the SDK status intact. */
export function agentToolStatus(
  name: string | undefined,
  status: string | undefined,
  metadata?: Record<string, unknown>
): string | undefined {
  const outcome = name === "execute" && readCommandOutcome(metadata?.cmb_command_outcome)
  return outcome ? "cmb_command_" + outcome : status
}

/** Execute appends its status after stdout and before the optional truncation notice. */
export function commandExitStatus(result: unknown): "completed" | "failed" | undefined {
  if (typeof result !== "string") return undefined
  const match =
    /(?:^|\r?\n)\[Command (succeeded|failed) with exit code (-?\d+)\](?:\r?\n\[Output was truncated(?: due to size limits)?\])?(?:\r?\n)*$/.exec(
      result
    )
  if (!match) return undefined
  return match[1] === "failed" || Number.parseInt(match[2], 10) !== 0 ? "failed" : "completed"
}

export function hasFailedCommandResult(result: unknown): boolean {
  return commandExitStatus(result) === "failed"
}
