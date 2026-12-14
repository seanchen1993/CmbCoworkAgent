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
