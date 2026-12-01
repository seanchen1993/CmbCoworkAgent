import { describe, expect, it } from "vitest"
import { formatCommandResult } from "../../../shared/command-result"
import { commandToolResultStatus } from "./command-tool-result-status"

describe("command status in ordinary and Bot conversations", () => {
  const tool = { name: "execute", id: "execute-1" }

  it.each([
    ["succeeded", "completed", 0],
    ["failed", "failed", 1],
    ["needs_review", "needs_review", 1],
    ["blocked", "blocked", 1],
    ["rejected", "rejected", 1],
    ["running", "running", null],
    ["cancelled", "interrupted", 130],
    ["timed_out", "timed_out", 124],
    ["unknown", "unknown", null]
  ] as const)(
    "renders the authoritative %s receipt as %s",
    (executionStatus, expected, exitCode) => {
      expect(
        commandToolResultStatus(tool, {
          content: formatCommandResult({
            output: "[Command execution status: succeeded]",
            exitCode,
            executionStatus
          })
        })
      ).toBe(expected)
    }
  )

  it("handles the original forbidden screenshot without an is_error flag", () => {
    expect(
      commandToolResultStatus(tool, {
        content: "Command forbidden: unsupported shell syntax\n[Command failed with exit code 1]"
      })
    ).toBe("failed")
  })

  it("leaves unverified historical output unknown", () => {
    for (const content of ["ordinary output", "Command forbidden: quoted text", undefined, {}]) {
      expect(commandToolResultStatus(tool, { content })).toBe("unknown")
    }
    expect(commandToolResultStatus(tool)).toBeUndefined()
  })

  it("does not reinterpret other tools or file contents", () => {
    expect(
      commandToolResultStatus(
        { name: "read_file" },
        {
          content: "[Command failed with exit code 1]",
          is_error: true
        }
      )
    ).toBeUndefined()
  })

  it.each(["monitor", "task_output"])("maps legacy %s polling receipts", (name) => {
    const task = { name }
    expect(
      commandToolResultStatus(task, {
        content: "output\n[Command failed with exit code 7, elapsed: 3s]"
      })
    ).toBe("failed")
    expect(
      commandToolResultStatus(task, {
        content: "output\n[Command succeeded with exit code 0, elapsed: 3s]"
      })
    ).toBe("completed")
    expect(
      commandToolResultStatus(task, {
        content: JSON.stringify({ retrieval_status: "not_ready", elapsed: 1, command: "build" })
      })
    ).toBe("running")
    expect(commandToolResultStatus(task, {
      content: "Task monitoring aborted: conversation was cancelled by user."
    })).toBe("interrupted")
  })

  it("honors explicit errors and exact framework cancellation", () => {
    expect(
      commandToolResultStatus(tool, {
        content: formatCommandResult({ output: "", exitCode: 0 }),
        is_error: true
      })
    ).toBe("failed")
    expect(
      commandToolResultStatus(tool, {
        content:
          "Tool call execute with id execute-1 was cancelled - another message came in before it could be completed."
      })
    ).toBe("interrupted")
  })
})
