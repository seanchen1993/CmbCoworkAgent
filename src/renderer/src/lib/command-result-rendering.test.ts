import { createElement } from "react"
import { renderToStaticMarkup } from "react-dom/server"
import { describe, expect, it } from "vitest"
import { ToolCallRenderer } from "../components/chat/ToolCallRenderer"
import { formatCommandResult } from "../../../shared/command-result"

describe("execute status rendering", () => {
  const render = (result: string, name = "execute") =>
    renderToStaticMarkup(
      createElement(ToolCallRenderer, {
        toolCall: {
          id: "execute-1",
          name,
          args: { command: 'for f in file; do cat "$f"; done' }
        },
        result,
        status: "completed",
        threadId: "thread",
        isStreaming: false
      })
    )

  it("overrides a generic completed status with the failed exit shown in the screenshot", () => {
    const html = render(
      "Command forbidden: unsupported shell syntax\n[Command failed with exit code 1]"
    )
    expect(html).toContain("ERROR")
    expect(html).not.toContain("Command completed")
    expect(html).not.toContain(">OK<")
  })

  it.each([
    ["needs_review", "REVIEW"],
    ["blocked", "BLOCKED"],
    ["rejected", "REJECTED"],
    ["running", "RUNNING"],
    ["cancelled", "INTERRUPTED"],
    ["timed_out", "TIMEOUT"],
    ["unknown", "UNKNOWN"]
  ] as const)("keeps %s visible without claiming command completion", (executionStatus, label) => {
    const html = render(formatCommandResult({ output: "", exitCode: null, executionStatus }))
    expect(html).toContain(label)
    expect(html).not.toContain("Command completed")
    expect(html).not.toContain(">OK<")
  })

  it("shows success only after a successful native receipt", () => {
    const html = render(formatCommandResult({ output: "done", exitCode: 0 }))
    expect(html).toContain(">OK<")
    expect(html).toContain("Command completed")
    expect(render("legacy output")).toContain("UNKNOWN")
  })

  it.each(["monitor", "task_output"])("renders %s terminal failures from history", (name) => {
    const html = render("out\n[Command failed with exit code 7, elapsed: 2s]", name)
    expect(html).toContain("ERROR")
    expect(html).not.toContain(">OK<")
    expect(render("out\n[Command execution status: timed_out]", name)).toContain("TIMEOUT")
  })
})
