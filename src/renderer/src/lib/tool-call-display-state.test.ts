import { describe, expect, it } from "vitest"
import { createElement } from "react"
import { renderToStaticMarkup } from "react-dom/server"
import type { Message, ToolCallStatus } from "@/types"
import { CompactToolDetail } from "@/components/chat/compact-tool-detail"
import { getWorkerToolUiKey } from "./worker-tool-result-key"
import { createCompactToolProjector } from "./compact-tool-projection"
import { filterCoordinatorNoiseMessages } from "./message-display-helpers"
import { resolveChatSearchContiguousTailStart } from "./chat-search-gap-boundary"
import { compactGapToolKeys, compactToolTailIndex, compactSubmissionPreview, getCompactToolResultStatus, hasCompactFileMutationReceipt } from "./tool-call-display-state"

describe("compact history tool results", () => {
  const call = (id: string) => ({ id, name: "execute", args: { command: "pwd" } })
  const messages = [
    { id: "older", role: "assistant", tool_calls: [call("second")] },
    { id: "user", role: "user" },
    { id: "owner", role: "assistant", tool_calls: [call("first"), call("second")] },
    { id: "first-result", role: "tool", tool_call_id: "first" },
    { id: "answer", role: "assistant" }
  ].map(row => ({ ...row, content: "", created_at: new Date(0) })) as Message[]
  it("does not claim an unloaded command produced no output, and shows its result once loaded", () => {
    const entry = { message: messages[2], slot: 1 }
    const render = (
      status: ToolCallStatus,
      result?: { content: string; is_error?: boolean },
      reason?: string,
      isStreaming?: boolean
    ) =>
      renderToStaticMarkup(createElement(CompactToolDetail, {
        entry, toolState: { id: "second", status, reason, updatedAt: new Date(0) }, result, isStreaming
      }))
    expect(render("result_unloaded")).toContain("pwd")
    expect(render("result_unloaded")).not.toContain("没有输出")
    expect(render("result_unloaded", { content: "" })).toContain("没有输出")
    expect(render("running")).not.toContain("没有输出")
    expect(render("queued")).not.toContain("没有输出")
    expect(render("awaiting_approval")).not.toContain("没有输出")
    expect(render("failed", undefined, undefined, true)).toContain("没有输出")
    expect(render("completed", { content: "OUT" })).toContain("OUT")
    expect(render("completed", { content: "" })).toContain("没有输出")
    expect(render("failed", { content: "Command failed", is_error: true })).toContain("Command failed")
    expect(render("rejected", undefined, "明确拒绝")).toContain("明确拒绝")
    expect(render("interrupted", undefined, "明确中断")).toContain("明确中断")
  })
  it("keeps a live-only call after a retained tail containing only assistant prose", () => {
    const display = new Map([["old-call", 0], ["tail-prose", 1], ["live-call", 2]])
    const calls = [{ id: "old-call" }, { id: "live-call" }]
    expect(compactToolTailIndex(calls, display, 1)).toBe(1)
    expect(compactToolTailIndex(calls, display, 2)).toBe(1)
    expect(compactToolTailIndex(calls, display, 3)).toBe(2)
  })
  const quietReceipt: Message = {
    ...messages[3], id: "poll-result", name: "read_worker_state", tool_call_id: "poll"
  }
  const batch: Message = {
    ...messages[2], tool_calls: [{ id: "poll", name: "read_worker_state", args: {} }, call("first"), call("second")]
  }

  it("marks the visible batch when its hidden polling receipt ends the old page", () => {
    const raw = [batch, quietReceipt, { ...messages[3], id: "later-result", tool_call_id: "second" }]
    const display = filterCoordinatorNoiseMessages(raw)
    const tail = resolveChatSearchContiguousTailStart(raw, display, "later-result")
    expect([...compactGapToolKeys(display, tail - 1) ?? []]).toEqual([
      getWorkerToolUiKey(batch.id, "first", 0), getWorkerToolUiKey(batch.id, "second", 1)
    ])
  })

  it("keeps the live approval on the latest side when both stored boundary rows are hidden", () => {
    const raw = [batch, quietReceipt, { ...quietReceipt, id: "hidden-tail" }]
    const live = { ...messages[2], id: "live-owner", tool_calls: [call("second")] }
    const display = [...filterCoordinatorNoiseMessages(raw), live]
    const indexes = new Map(display.map((row, i) => [row.id, i]))
    const displayTail = resolveChatSearchContiguousTailStart(raw, filterCoordinatorNoiseMessages(raw), "hidden-tail")
    const tail = compactToolTailIndex(display, indexes, displayTail)
    expect(display.slice(tail).map(row => row.id)).toEqual([live.id])
    const grouped = createCompactToolProjector()({
      enabled: true, threadId: "thread", messages: display, visibleMessageIndexes: [0, 1],
      structureVersion: 1, changedMessages: [], isLoading: true, gapIndex: displayTail
    })!
    const groups = [...grouped.rows.values()].flatMap(row => [...row.beforeBody, ...row.afterBody])
    expect(groups.filter(item => item.kind === "group").map(group =>
      [...new Set(group.items.map(item => item.messageIndex))]
    )).toEqual([[0], [1]])
  })
  it("identifies only the boundary batch when the page cuts through its parallel results", () => {
    const keys = [getWorkerToolUiKey("owner", "first", 0), getWorkerToolUiKey("owner", "second", 1)]
    expect([...compactGapToolKeys(messages, 2)!]).toEqual(keys)
    expect([...compactGapToolKeys(messages, 3)!]).toEqual(keys)
    expect([...compactGapToolKeys(
      [...messages.slice(0, 4), { ...messages[2], id: "owner-dup" }],
      4,
      new Map([["owner-dup", "owner"]])
    )!]).toEqual(keys)
    expect(compactGapToolKeys(messages, 1)).toBeUndefined()
    expect(compactGapToolKeys(messages, 4)).toBeUndefined()
    expect(compactGapToolKeys(messages, -1, new Set())).toBeUndefined()
    expect(compactGapToolKeys(messages, messages.length, new Set())).toBeUndefined()
    expect(compactGapToolKeys(messages, undefined)).toBeUndefined()
  })
})

describe("compact workflow result display", () => {
  it("previews the original JSON prefix without reading past the displayed submission", () => {
    for (const text of ["", "a".repeat(152), "a".repeat(153), "a".repeat(154), '"\\\n🚀'.repeat(100)]) {
      for (const args of [{ v: text }, { first: [null, { text }], later: true }, { [text]: 42 }]) {
        const json = JSON.stringify(args)
        expect(compactSubmissionPreview(args)).toBe(json.length > 160 ? json.slice(0, 160) + "…" : json)
      }
    }
    const payload = { first: "a".repeat(4096), get later() { throw new Error("read past preview") } }
    expect(compactSubmissionPreview(payload)).toHaveLength(161)
  })
  const call = { id: "call", name: "workflow" }
  const rejected = JSON.stringify({
    status: "rejected",
    name: "Review changes",
    note: "The user declined to run this workflow. Do not retry; ask the user how they want to proceed."
  }, null, 2)

  it("recognizes workflow validation receipts without marking an independent retry or a file read as failed", () => {
    const mismatch = "StructuredOutput schema mismatch:\n$.v: number is above maximum 1"
    const status = (name: string, content: string) => getCompactToolResultStatus({ name, id: "attempt" }, { content })
    expect(status("workflow", "invalid meta: description: Invalid input")).toBe("failed")
    expect(status("workflow", "Tool execution failed: invalid meta: description: Invalid input\nPlease adjust your approach and try again if appropriate.")).toBe("failed")
    expect(status("workflow", "Tool execution failed: a workflow is already running")).toBeUndefined()
    expect(status("structured_output", mismatch)).toBe("failed")
    expect(status("structured_output", "Accepted")).toBeUndefined()
    expect(status("read_file", mismatch)).toBeUndefined()
  })

  it("recognizes a declined launch with or without appended Hook feedback", () => {
    expect(getCompactToolResultStatus(call, { content: rejected })).toBe("rejected")
    expect(getCompactToolResultStatus(call, { content: `${rejected}\n\n[Hook notice]\nReviewed` })).toBe("rejected")
  })

  it("distinguishes the native incomplete submission receipt from its successful retry", () => {
    const incomplete = "[This tool call did not complete. Call structured_output again, exactly once, " +
      "by itself, with input matching the required JSON Schema.]"
    const status = (name: string, content: string) => getCompactToolResultStatus({ id: "attempt", name }, { content }, "completed")
    expect(status("structured_output", incomplete)).toBe("interrupted")
    expect(status("structured_output", "Recorded")).toBeUndefined()
    expect(status("read_file", incomplete)).toBeUndefined()
  })

  it("leaves successful, failed, and unrecognized receipts to their existing status handling", () => {
    expect(getCompactToolResultStatus(call, { content: '{"status":"launched","runId":"wf_1"}' })).toBeUndefined()
    expect(getCompactToolResultStatus(call, { content: "[Hook blocked] denied", is_error: true })).toBeUndefined()
    expect(getCompactToolResultStatus(call, { content: rejected, is_error: true })).toBeUndefined()
    expect(getCompactToolResultStatus(call, { content: '{"status":"rejected"' })).toBeUndefined()
    expect(getCompactToolResultStatus({ ...call, name: "code_exec" }, { content: rejected })).toBeUndefined()
  })
})

describe("compact file result display", () => {
  const status = (name: string, content: unknown, is_error = false) =>
    getCompactToolResultStatus({ id: "call", name }, { content, is_error })

  it.each(["grep", "ls", "glob"])("recognizes sandbox and cancellation receipts for %s", (name) => {
    expect(status(name, "[Hook blocked] policy declined")).toBe("failed")
    expect(status(name, `Tool call ${name} with id call was cancelled - another message came in before it could be completed.`)).toBe("interrupted")
    expect(status(name, "/workspace/[Hook blocked] filename.txt")).toBeUndefined()
    expect(status(name, "\n/workspace/notes:\n  1: [Hook blocked] example")).toBeUndefined()
  })

  it.each([
    ["write_file", "文件写入被用户拒绝。", "rejected"],
    ["write_file", "该市场资源受保护，仅上传者或原文白名单用户可在授权安装后查看、编辑或导出", "failed"],
    ["edit_file", "只读沙箱模式下禁止编辑文件 'notes'。如需编辑请以管理员身份运行或切换沙箱模式。", "failed"],
    ["write_file", "Memory storage is managed by the background summarizer. Direct write to 'notes' is blocked; use the Memory panel or let the conversation summary persist it.", "failed"],
    ["edit_file", "文件编辑被用户拒绝。\n\n[Hook notice] not applied", "rejected"],
    ["edit_file", "文件编辑已取消。", "interrupted"],
    ["read_file", "Tool call read_file with id call was cancelled - another message came in before it could be completed.", "interrupted"],
    ["edit_file", "Error editing file '/repo/retry.ts': Could not find oldString", "failed"],
    ["write_file", "Cannot write to /repo/retry.ts because it already exists. Read and then make an edit, or write to a new path.", "failed"],
    ["write_file", "Cannot write to /repo/alias because it is a symlink. Symlinks are not allowed.", "failed"],
    ["write_file", "Cannot write to /repo/retry.ts because it already exists. Read and then make an edit, or write to a new path.\n[Hook notice] inspected", "failed"],
    ["read_file", "Error reading file '/repo/retry.ts': ENOENT\n\n[Hook context]\nretry", "failed"],
    ["read_file", "Error: Access denied — '/repo/.git' is restricted by sandbox policy.", "failed"],
    ["read_file", "Error: Access denied — '/repo/new\n\n[Hook output]line/.git' is restricted by sandbox policy.", "failed"],
    ["read_file", "Error: Line offset 99 exceeds file length (2 lines)\n\n[Hook notice] retry", "failed"],
    ["read_file", "Error: Line offset 1.25e+21 exceeds file length (2 lines)", "failed"],
    ["read_file", "Error: offset must be a non-negative integer", "failed"],
    ["read_file", "Error: limit must be a positive integer", "failed"],
    ["ls", "Error listing '/skills/one': skill is disabled", "failed"],
    ["ls", "Error: Access denied — this directory is restricted by sandbox policy.", "failed"],
    ["read_file", "Error: limit must be less than or equal to 20000", "failed"]
  ])("recognizes %s receipt %s", (name, content, expected) => {
    expect(status(name, content)).toBe(expected)
    expect(hasCompactFileMutationReceipt(name, content)).toBe(false)
  })

  it.each([
    ["write_file", "Successfully wrote to '/repo/retry.ts'"],
    ["edit_file", "Successfully replaced 1 occurrence(s) in '/repo/new\n\n[Hook output]line.ts'\n\n[Hook output]\nError: lint found an issue"],
    ["edit_file", "Successfully replaced 0 occurrence(s) in '/repo/empty.ts'"],
    ["edit_file", "edit_file '/repo/retry.ts' succeeded. File is persisted on disk — do not retry; address the hook feedback below in your next turn.\n[Hook requested review] run lint"]
  ])("confirms an applied %s", (name, content) => {
    expect(status(name, content)).toBe("completed")
    expect(hasCompactFileMutationReceipt(name, content)).toBe(true)
  })

  it("keeps unverified mutation receipts and arbitrary output out of failure matching", () => {
    expect(status("edit_file", "success")).toBeUndefined()
    expect(hasCompactFileMutationReceipt("edit_file", "success")).toBe(false)
    expect(status("read_file", "     1\tError reading file '/repo/retry.ts': example text in a file")).toBeUndefined()
    expect(status("read_file", [
      "     1\tError: Access denied — '/repo/.git' is restricted by sandbox policy.",
      "     2\tError: Line offset 99 exceeds file length (2 lines)"
    ].join("\n"))).toBeUndefined()
    expect(status("read_file", "Error: example text")).toBeUndefined()
    expect(status("code_exec", '{"stage":"runtime","error":"arbitrary JSON","logs":[]}')).toBeUndefined()
    expect(status("write_file", { error: "structured transport failure" }, true)).toBe("failed")
    expect(getCompactToolResultStatus(
      { id: "call", name: "edit_file" }, { content: "interrupted stream", is_error: true }, "interrupted"
    )).toBe("interrupted")
  })
})

describe("compact script outcomes", () => {
  it("distinguishes a pre-execution refusal from a command printing that diagnostic", () => {
    const call = { id: "shell", name: "execute" }
    for (const diagnostic of ["Command was not started. Remove shell detachment (& / Start-Process / start)",
      "execute blocked: this is a read-only agent — only read-only commands are allowed.",
      "Command was not started: the effective command detaches its shell.",
      "Command forbidden: isolated worktree pushes must run in the foreground for explicit approval",
      "Error: Invalid cwd: '/work/other' resolves outside the workspace.",
      "[Hook blocked] policy declined\nwith additional details"]) {
      expect(getCompactToolResultStatus(call, { content: diagnostic })).toBe("failed")
      expect(getCompactToolResultStatus(call, { content: diagnostic + "\n[Command succeeded with exit code 0]" })).toBeUndefined()
    }
    for (const content of ["Tool call execute with id shell was cancelled - another message came in before it could be completed.",
      "Background task was cancelled before it started.",
      "Background task was not started because the application is shutting down."]) {
      expect(getCompactToolResultStatus(call, { content })).toBe("interrupted")
      expect(getCompactToolResultStatus(call, { content: content + "\n[Command succeeded with exit code 0]" })).toBeUndefined()
    }
    const failed = { content: "Command rejected by user.\n[Command failed with exit code 1]" }
    expect(getCompactToolResultStatus(call, {
      content: "Tool call execute with id other was cancelled - another message came in before it could be completed."
    })).toBeUndefined()
    expect(getCompactToolResultStatus(call, failed)).toBe("failed")
    expect(getCompactToolResultStatus(call, failed, "rejected")).toBe("rejected")
    expect(getCompactToolResultStatus(call, failed, "interrupted")).toBe("interrupted")
  })

  it.each(["edit_file", "write_file"])("recognizes the native file-access refusal for %s", (name) => {
    expect(getCompactToolResultStatus({ id: "f", name }, {
      content: "Access denied — '/workspace/link/file.txt' resolves outside the isolated workspace."
    })).toBe("failed")
  })

  const call = { id: "script", name: "code_exec" }
  const result = { content: "Code execution rejected by user." }
  it("preserves a known rejection without treating arbitrary script output as an outcome", () => {
    expect(getCompactToolResultStatus(call, result, "rejected")).toBe("rejected")
    expect(getCompactToolResultStatus(call, result, "failed")).toBe("failed")
    expect(getCompactToolResultStatus(call, result, "running")).toBeUndefined()
  })
})
