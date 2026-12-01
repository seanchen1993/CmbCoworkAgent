import { beforeEach, describe, expect, it, vi } from "vitest"
import { ApprovalStore } from "./approval-store"

const storage = vi.hoisted(() => ({
  addApprovalRule: vi.fn(),
  getApprovalRules: vi.fn(() => [] as Array<{ pattern: string; decision: string }>)
}))
vi.mock("../storage", () => storage)

beforeEach(() => vi.clearAllMocks())

describe("shell approval context", () => {
  it("binds session approval keys to Shell, policy and capability", () => {
    const store = new ApprovalStore()
    const context = { shellSyntax: "posix", policyVersion: "2", capability: "ordinary" }
    const key = store.makeKey("command", "/repo", "none", context)
    for (const change of [
      { shellSyntax: "powershell" },
      { policyVersion: "3" },
      { capability: "worktree" }
    ]) {
      expect(store.makeKey("command", "/repo", "none", { ...context, ...change })).not.toBe(key)
    }
  })

  it("does not use legacy or other-Shell permanent approvals for a scoped request", async () => {
    const store = new ApprovalStore()
    store.put("echo value", "approved_permanent")
    const approve = vi.fn().mockResolvedValue("approved_permanent")
    await store.withCachedApproval("first", "echo value", approve, {
      scope: "posix-v2",
      commandForPatternMatch: "echo value"
    })
    expect(approve).toHaveBeenCalledTimes(1)
    await store.withCachedApproval("same", "echo value", approve, {
      scope: "posix-v2",
      commandForPatternMatch: "echo value"
    })
    expect(approve).toHaveBeenCalledTimes(1)
    await store.withCachedApproval("other", "echo value", approve, {
      scope: "powershell-v2",
      commandForPatternMatch: "echo value"
    })
    expect(approve).toHaveBeenCalledTimes(2)
  })
})
