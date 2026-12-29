import { ToolMessage } from "@langchain/core/messages"
import { describe, expect, it } from "vitest"
import {
  serializeWorkflowAgentSnapshotMessages,
  WORKFLOW_AGENT_SNAPSHOT_CONTENT_CAP as cap
} from "./agent-snapshot"

describe("bounded workflow command receipts", () => {
  const stdout = "x".repeat(cap) + "private tail"
  const serialize = (row: unknown) =>
    serializeWorkflowAgentSnapshotMessages({ messages: [row] })![0] as {
      kwargs: { content: string }
    }

  it.each([
    "\n[Command failed with exit code 7]",
    "\n[Command succeeded with exit code 0]",
    "\r\n[Command failed with exit code -1]\n[Output was truncated due to size limits]"
  ])("preserves only the command footer across repeated snapshots for %s", (footer) => {
    const msg = new ToolMessage({ name: "execute", tool_call_id: "cmd", content: stdout + footer })
    const row = serialize(msg)
    const { content } = row.kwargs
    expect(content.length).toBeLessThanOrEqual(cap)
    expect(content).toContain("…[truncated ")
    expect(content).not.toContain("private tail")
    expect(content.endsWith(footer.trimStart())).toBe(true)
    expect(serialize(row).kwargs.content).toBe(content)
    expect(msg.content).toBe(stdout + footer)
  })

  it("does not rescue quoted output, nested arguments, other tools or incomplete identities", () => {
    const content = stdout + "\n[Command failed with exit code 7]"
    const args = { content, name: "execute", tool_call_id: "cmd" }
    for (const kwargs of [
      { ...args, name: "read_file" },
      { ...args, tool_call_id: "" },
      { ...args, content: content + "\nmore" }
    ]) {
      expect(serialize({ kwargs }).kwargs.content).toMatch(/…\[truncated \d+ chars\]$/)
    }
    const row = serialize({ kwargs: { tool_calls: [{ args }] } })
    expect(JSON.stringify(row)).not.toContain("exit code")
  })
})
