import { afterEach, expect, it, vi } from "vitest"
import { DESIGN_GRANT_TTL, DESIGN_PUSH_GRANT_TTL, DesignCapabilityGrantStore, type DesignGrantOwner } from "./grant-store"

const owner: DesignGrantOwner = {
  threadId: "coding-thread",
  incarnation: { token: "original", legacyCreatedAt: 1 },
  workspacePath: "/project"
}
const grants = new DesignCapabilityGrantStore()
afterEach(() => vi.restoreAllMocks())

it("binds push and pull grants to the thread incarnation and canonical workspace", () => {
  const push = grants.issue(owner, "/design", "session", "push")
  const pull = grants.issue(owner, "/project", "session", "pull")
  try {
    expect(grants.get(owner, push.id)).toBe(push)
    expect(grants.list(owner)).toEqual([push, pull])
    expect(() => grants.issue(owner, "/design", "session", "pull")).toThrow(
      expect.objectContaining({ code: "ACCESS_DENIED" })
    )
    for (const other of [
      { ...owner, threadId: "other" },
      { ...owner, workspacePath: "/other" },
      { ...owner, incarnation: { ...owner.incarnation, token: "replacement" } }
    ]) {
      expect(() => grants.get(other, push.id)).toThrow(
        expect.objectContaining({ code: "ACCESS_DENIED" })
      )
    }
    grants.workspaceChanged(owner.threadId, owner.workspacePath)
    expect(push.signal.aborted).toBe(false)
    grants.workspaceChanged(owner.threadId, "/other")
    expect(push.signal.reason).toMatchObject({ code: "ACCESS_DENIED" })
    expect(pull.signal.aborted).toBe(true)
  } finally {
    grants.revokeThread(owner.threadId)
  }
})

it.each([
  ["pull", "/project", DESIGN_GRANT_TTL],
  ["push", "/design", DESIGN_PUSH_GRANT_TTL]
] as const)("expires %s grants at their deadline and aborts the owning work", (mode, source, ttl) => {
  const now = vi.spyOn(Date, "now").mockReturnValue(1)
  const grant = grants.issue(owner, source, "session", mode)
  expect(grant.expiresAt).toBe(1 + ttl)
  now.mockReturnValue(grant.expiresAt)
  expect(() => grants.get(owner, grant.id)).toThrow(
    expect.objectContaining({ code: "CONTEXT_EXPIRED" })
  )
  expect(grant.signal.reason).toMatchObject({ code: "CONTEXT_EXPIRED" })
  expect(grants.list(owner)).toEqual([])
})

it("enforces per-thread and global quotas and restores capacity on revoke", () => {
  const store = new DesignCapabilityGrantStore()
  try {
    const first = store.issue(owner, "/design", "session", "push")
    for (let index = 1; index < 4; index++) store.issue(owner, "/design", "session", "push")
    expect(() => store.issue(owner, "/design", "session", "push")).toThrow(
      expect.objectContaining({ code: "LIMIT_EXCEEDED" })
    )
    for (let index = 4; index < 32; index++) {
      store.issue({ ...owner, threadId: String(index) }, "/design", "session", "push")
    }
    const extra = { ...owner, threadId: "extra" }
    expect(() => store.issue(extra, "/design", "session", "push")).toThrow(
      expect.objectContaining({ code: "LIMIT_EXCEEDED" })
    )
    store.revoke(first.id)
    expect(store.issue(extra, "/design", "session", "push").signal.aborted).toBe(false)
  } finally {
    store.close()
  }
})

it("does not expire a grant when a clamped timer fires before its deadline", () => {
  vi.useFakeTimers()
  vi.setSystemTime(1)
  const store = new DesignCapabilityGrantStore()
  try {
    const deadline = 2_147_483_648
    const grant = store.issue(owner, "/design", "session", "push", {
      id: "long-lived", expiresAt: Date.now() + deadline, version: 1
    })
    vi.advanceTimersByTime(deadline - 1)
    expect(grant.signal.aborted).toBe(false)
    vi.advanceTimersByTime(1)
    expect(grant.signal.reason).toMatchObject({ code: "CONTEXT_EXPIRED" })
  } finally {
    store.close()
    vi.useRealTimers()
  }
})
