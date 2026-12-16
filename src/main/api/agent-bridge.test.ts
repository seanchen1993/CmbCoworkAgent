import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import type { ApprovalRequest } from "../types"

const mocks = vi.hoisted(() => ({
  notifyRenderer: vi.fn()
}))

vi.mock("../renderer-notifications", () => ({ notifyRenderer: mocks.notifyRenderer }))
vi.mock("electron", () => ({ BrowserWindow: class {} }))
vi.mock("uuid", () => ({ v4: vi.fn(() => "uuid") }))
vi.mock("../services/thread-service", () => ({ createThreadService: vi.fn() }))
vi.mock("../ipc/agent", () => ({
  abortAgentRunForApi: vi.fn(),
  getAgentThreadActivity: vi.fn()
}))
vi.mock("../agent/agent-run-service", () => ({
  createBrowserWindowAgentRunDelivery: vi.fn(),
  startAgentRun: vi.fn()
}))
vi.mock("../agent/api-run-flags", () => ({
  setThreadYoloOverride: vi.fn(),
  setThreadSandboxDisabled: vi.fn()
}))
vi.mock("../db", () => ({
  getThread: vi.fn(),
  getThreadMessageCount: vi.fn(),
  getThreadMessages: vi.fn(),
  getThreadSubagentBucketIdPage: vi.fn(),
  getThreadSubagentManifestPage: vi.fn()
}))
import { getAgentThreadActivity } from "../ipc/agent"
import {
  getThreadMessages,
  getThreadSubagentBucketIdPage,
  getThreadSubagentManifestPage
} from "../db"
import { apiGetThreadMessages, apiDecideThreadApproval } from "./agent-bridge"
import { approvalDecisionBroker } from "../agent/approval-decision-broker"

const approvalIds = ["approval-a", "approval-owned-by-b", "approval-once"]

function registerApproval(id: string, threadId: string): ReturnType<typeof vi.fn> {
  const resolve = vi.fn()
  const request: ApprovalRequest = {
    id,
    operation: "write_file",
    safety_level: "needs_approval",
    cwd: "/workspace",
    reason: "write a test file",
    allowed_decisions: ["approve", "reject"],
    allowed_approval_types: ["approve", "reject"],
    tool_call: {
      id: `tool-${id}`,
      name: "write_file",
      args: { file_path: "/workspace/result.txt", content: "ok" }
    }
  }
  approvalDecisionBroker.register({
    request,
    threadId,
    runtimeThreadId: threadId,
    resolve
  })
  return resolve
}

describe("HTTP message history", () => {
  beforeEach(() => {
    vi.mocked(getAgentThreadActivity).mockReturnValue({
      foreground: true,
      workflow: false,
      coordinator: false,
      background_shell: false,
      active: true
    })
    vi.mocked(getThreadSubagentBucketIdPage).mockReturnValue({ subagentIds: [], hasMore: false })
  })

  it("resolves repeated call IDs before sorting and keeps old incomplete calls unknown", async () => {
    const call = { id: "repeat", name: "read", args: {} }
    const created_at = new Date(1)
    const rows = [
      {
        id: "a",
        role: "assistant" as const,
        content: "",
        reasoning: "visible",
        created_at,
        tool_calls: [call, { ...call, id: "old" }]
      },
      {
        id: "b",
        role: "tool" as const,
        content: "error",
        is_error: true,
        tool_call_id: "repeat",
        created_at
      },
      { id: "c", role: "user" as const, content: "next", created_at },
      {
        id: "d",
        role: "assistant" as const,
        content: "",
        created_at,
        tool_calls: [call, { ...call, id: "live" }]
      },
      {
        id: "e",
        role: "tool" as const,
        content: "ok",
        tool_call_id: "repeat",
        created_at: new Date(0)
      }
    ]
    vi.mocked(getThreadMessages).mockReturnValueOnce(rows)
    expect((await apiGetThreadMessages("t")).messages).toMatchObject([
      { id: "e", tool_status: "completed" },
      {
        id: "a",
        reasoning_content: "visible",
        tool_calls: [{ status: "failed" }, { status: "unknown" }]
      },
      { id: "b", tool_status: "failed" },
      { id: "c" },
      { id: "d", tool_calls: [{ status: "completed" }, { status: "running" }] }
    ])
    expect(call).not.toHaveProperty("status")
  })

  it("pages only this thread's stored executions without exposing prompt or storage metadata", async () => {
    vi.mocked(getThreadMessages).mockReturnValueOnce([
      {
        role: "assistant",
        id: "m",
        content: "",
        created_at: new Date(),
        tool_calls: [{ name: "task", id: "call", args: {} }]
      }
    ])
    vi.mocked(getThreadSubagentBucketIdPage).mockReturnValueOnce({
      subagentIds: ["call::execution-2"],
      hasMore: true,
      nextAfterSubagentId: "call::execution-2"
    })
    vi.mocked(getThreadSubagentManifestPage).mockReturnValueOnce({
      start: 3,
      end: 7,
      ordinals: [3, 4, 5, 6],
      total: 7,
      hasMore: true,
      nextBefore: 3,
      messages: [
        { id: "secret", role: "system", content: "secret" },
        {
          id: "c",
          role: "assistant",
          content: "preview",
          content_ref: "secret",
          content_is_projection: true,
          reasoning: "summary",
          tool_calls: [{ id: "read", name: "read", args: {}, extra: "secret" }]
        },
        { id: "r", role: "tool", tool_call_id: "read", content: "out", status: "interrupted" },
        {
          id: "subagent-final-call::execution-2",
          role: "assistant",
          content: "failed",
          status: "error"
        }
      ]
    })
    const page = await apiGetThreadMessages("thread", { after: "prev" })
    expect(getThreadSubagentBucketIdPage).toHaveBeenCalledWith("thread", "prev", 16)
    expect(getThreadSubagentManifestPage).toHaveBeenCalledWith(
      "thread",
      "call::execution-2",
      undefined,
      50
    )
    expect(page.next_subagent_after).toBe("call::execution-2")
    expect(page.subagents).toMatchObject([
      {
        id: "call::execution-2",
        tool_call_id: "call",
        status: "failed",
        next_before: 3,
        messages: [
          {
            content: "preview",
            reasoning_content: "summary",
            truncated: true,
            tool_calls: [{ status: "interrupted" }]
          },
          { tool_status: "interrupted" },
          { content: "failed" }
        ]
      }
    ])
    expect(JSON.stringify(page)).not.toContain("secret")
  })
})

describe("HTTP approval bridge", () => {
  beforeEach(() => {
    mocks.notifyRenderer.mockClear()
    for (const id of approvalIds) approvalDecisionBroker.unregister(id)
  })

  afterEach(() => {
    for (const id of approvalIds) approvalDecisionBroker.unregister(id)
  })

  it("closes the matching desktop approval card after a successful decision", () => {
    const resolve = registerApproval("approval-a", "thread-a")
    const result = apiDecideThreadApproval("thread-a", "approval-a", "approve")

    expect(result).toMatchObject({
      accepted: true,
      thread_id: "thread-a",
      approval_id: "approval-a",
      action: "approve"
    })
    expect(mocks.notifyRenderer).toHaveBeenCalledOnce()
    expect(mocks.notifyRenderer).toHaveBeenCalledWith("approval:resolved:thread-a", {
      requestId: "approval-a",
      decision: "approve"
    })
    expect(resolve).toHaveBeenCalledOnce()
    expect(approvalDecisionBroker.get("approval-a")).toBeNull()
  })

  it("rejects a cross-thread decision without consuming the approval", () => {
    const resolve = registerApproval("approval-owned-by-b", "thread-b")

    const result = apiDecideThreadApproval("thread-a", "approval-owned-by-b", "approve")

    expect(result).toMatchObject({
      accepted: false,
      status: 409,
      error: "approval_thread_mismatch"
    })
    expect(resolve).not.toHaveBeenCalled()
    expect(approvalDecisionBroker.get("approval-owned-by-b")).not.toBeNull()
    expect(mocks.notifyRenderer).not.toHaveBeenCalled()
  })

  it("consumes an approval exactly once", () => {
    const resolve = registerApproval("approval-once", "thread-a")

    const first = apiDecideThreadApproval("thread-a", "approval-once", "approve")
    const second = apiDecideThreadApproval("thread-a", "approval-once", "approve")

    expect(first).toMatchObject({ accepted: true })
    expect(second).toMatchObject({
      accepted: false,
      status: 404,
      error: "approval_not_found"
    })
    expect(resolve).toHaveBeenCalledOnce()
    expect(mocks.notifyRenderer).toHaveBeenCalledOnce()
  })
})
