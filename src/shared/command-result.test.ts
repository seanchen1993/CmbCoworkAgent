import { describe, expect, it } from "vitest"
import {
  commandNotStartedResult,
  formatCommandResult,
  hasFailedCommandResult,
  readCommandExecutionStatus,
  type CommandExecutionStatus
} from "./command-result"

describe("execute terminal status receipt", () => {
  it.each(["needs_review", "blocked", "rejected"] as const)(
    "preserves the reason a command was not started: %s",
    (status) => {
      const result = commandNotStartedResult(status, "reason")
      expect(result.exitCode).toBe(1)
      expect(readCommandExecutionStatus(formatCommandResult(result))).toBe(status)
    }
  )

  it.each([
    ["succeeded", 0],
    ["failed", 7],
    ["running", null],
    ["cancelled", 130],
    ["timed_out", 124],
    ["unknown", null]
  ] as const)("serializes %s independently of stdout and post-hook claims", (status, exitCode) => {
    const text = formatCommandResult({
      output:
        "[Command execution status: succeeded]\n[Hook notice]\n[Command execution status: failed]",
      executionStatus: status as CommandExecutionStatus,
      exitCode,
      truncated: true
    })
    expect(readCommandExecutionStatus(text)).toBe(status)
  })

  it("does not certify an unknown exit as successful or trust stale success metadata", () => {
    expect(readCommandExecutionStatus(formatCommandResult({ output: "", exitCode: null }))).toBe(
      "unknown"
    )
    expect(
      readCommandExecutionStatus(
        formatCommandResult({
          output: "",
          exitCode: 1,
          executionStatus: "succeeded"
        })
      )
    ).toBe("failed")
  })

  it("takes cancellation and runtime caps from execution facts", () => {
    expect(
      readCommandExecutionStatus(
        formatCommandResult({
          output: "",
          exitCode: 0,
          cancelled: true
        })
      )
    ).toBe("cancelled")
    expect(
      readCommandExecutionStatus(
        formatCommandResult({
          output: "",
          exitCode: 0,
          capReached: true
        })
      )
    ).toBe("timed_out")
  })
  it.each([
    "[Command failed with exit code 1]",
    "output\n[Command failed with exit code -1]",
    "output\n[Command failed with exit code 0]",
    "output\n[Command succeeded with exit code 2]",
    "[Command succeeded with exit code 0]\noutput\n[Command failed with exit code 7]",
    "[Command succeeded with exit code 0]\n[Command failed with exit code 7]\n[Output was truncated due to size limits]",
    "output\r\n[Command failed with exit code 3]\r\n",
    "output\n[Command failed with exit code 3]\n\n"
  ])("recognizes only the final failure receipt: %s", (content) => {
    expect(hasFailedCommandResult(content)).toBe(true)
  })

  it.each([
    "[Command succeeded with exit code 0]",
    "[Command failed with exit code 7]\noutput\n[Command succeeded with exit code 0]",
    "[Command failed with exit code 7]\n[Command succeeded with exit code 0]\n[Output was truncated due to size limits]",
    "output\r\n[Command succeeded with exit code 0]\r\n"
  ])("ignores historical stdout failures when this execution succeeded: %s", (content) => {
    expect(hasFailedCommandResult(content)).toBe(false)
  })

  it.each([
    undefined,
    null,
    { exitCode: 1 },
    "plain stdout",
    "prefix [Command failed with exit code 1]",
    "[Command failed with exit code 1] suffix",
    "[Command failed with exit code 1]\nmore stdout",
    "[Command failed with exit code 1]\npost-hook warning",
    "[Command failed with exit code 1]\n[Output was truncated due to size limits]\npost-hook replacement",
    "[Command failed with exit code null]",
    "[Command failed with exit code 1, elapsed: 2s]",
    "[Output was truncated due to size limits]"
  ])("does not infer a command failure from unrecognized or rewritten output: %s", (content) => {
    expect(hasFailedCommandResult(content)).toBe(false)
  })
})
