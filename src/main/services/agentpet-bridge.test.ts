import { mkdtemp, readFile, rm, stat } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { describe, expect, it, vi } from "vitest"
import { ApprovalDecisionBroker, type ApprovalBrokerRegistration } from "../agent/approval-decision-broker"
import { createPetApprovalController, petApproval } from "./agentpet-approval"
import { startAgentPetBridge } from "./agentpet-bridge"

const registration = (operation: "execute" | "git_push" = "execute"): ApprovalBrokerRegistration => ({
  threadId: "thread-a",
  runtimeThreadId: "runtime-a",
  resolve: vi.fn(),
  request: {
    id: "request-a", operation, command: "echo hello", cwd: "/work",
    safety_level: "needs_approval",
    tool_call: { id: "tool-a", name: "execute", args: {} },
    allowed_decisions: ["approve", "reject"],
    allowed_approval_types: ["approve", "reject", "approve_permanent"]
  }
})

describe("AgentPet bridge", () => {
  it("accepts authenticated local navigation and never accepts browser origins or persistent decisions", async () => {
    const root = await mkdtemp(join(tmpdir(), "agentpet-bridge-test-"))
    const openThread = vi.fn((id: string) => id === "thread-a")
    const confirm = vi.fn(async () => "processed")
    const stop = await startAgentPetBridge(root, { approvals: () => [], openThread, confirm })
    try {
      const filename = join(root, "agentpet-bridge.json")
      const { port, token } = JSON.parse(await readFile(filename, "utf8"))
      if (process.platform !== "win32") expect((await stat(filename)).mode & 0o777).toBe(0o600)
      const base = `http://127.0.0.1:${port}`
      const headers = { Authorization: `Bearer ${token}` }
      expect((await fetch(base + "/approvals")).status).toBe(403)
      expect((await fetch(base + "/approvals", { headers: { ...headers, Origin: "http://localhost" } })).status).toBe(403)
      expect(await (await fetch(base + "/approvals", { headers })).json()).toEqual([])
      expect(await (await fetch(base + "/open-thread", {
        method: "POST", headers, body: JSON.stringify({ threadId: "thread-a" })
      })).json()).toEqual({ opened: true })
      expect(openThread).toHaveBeenCalledWith("thread-a")
      expect((await fetch(base + "/approval", {
        method: "POST", headers,
        body: JSON.stringify({ threadId: "thread-a", requestId: "request-a", type: "approve_permanent" })
      })).status).toBe(400)
      expect(confirm).not.toHaveBeenCalled()
    } finally {
      stop()
      await rm(root, { recursive: true, force: true })
    }
  })

  it("requires native confirmation and consumes a decision once", async () => {
    const broker = new ApprovalDecisionBroker()
    const item = registration()
    broker.register(item)
    const nativeConfirm = vi.fn().mockResolvedValueOnce(false).mockResolvedValueOnce(true)
    const decide = createPetApprovalController(broker, () => false, nativeConfirm)
    expect(await decide(item.request.id, "other-thread", "approve")).toBe("expired")
    expect(await decide(item.request.id, item.threadId, "approve")).toBe("cancelled")
    expect(item.resolve).not.toHaveBeenCalled()
    expect(await decide(item.request.id, item.threadId, "approve")).toBe("processed")
    expect(item.resolve).toHaveBeenCalledExactlyOnceWith({ type: "approve", tool_call_id: "tool-a" })
    expect(await decide(item.request.id, item.threadId, "approve")).toBe("expired")
  })

  it("does not settle stale requests or take over original detailed approval flows", async () => {
    const broker = new ApprovalDecisionBroker()
    const item = registration()
    broker.register(item)
    const nativeConfirm = vi.fn(async () => { broker.unregister(item.request.id); return true })
    const decide = createPetApprovalController(broker, () => false, nativeConfirm)
    expect(await decide(item.request.id, item.threadId, "reject")).toBe("expired")
    expect(item.resolve).not.toHaveBeenCalled()
    const git = registration("git_push")
    broker.register(git)
    expect(petApproval(git, false).actions).toEqual([])
    expect(petApproval(item, true).actions).toEqual([])
    const retry = registration()
    retry.request.retry_reason = "sandbox retry"
    expect(petApproval(retry, false).actions).toEqual([])
    expect(await decide(git.request.id, git.threadId, "approve")).toBe("open-thread")
  })
})
