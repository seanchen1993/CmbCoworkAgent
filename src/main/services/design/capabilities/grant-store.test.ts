import { afterEach, expect, it, vi } from "vitest"
import { DESIGN_GRANT_TTL, DesignCapabilityGrantStore, type DesignGrantOwner } from "./grant-store"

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

it("expires grants after thirty minutes and aborts the owning work", () => {
  const now = vi.spyOn(Date, "now").mockReturnValue(1)
  const grant = grants.issue(owner, "/design", "session", "push")
  expect(grant.expiresAt).toBe(1 + DESIGN_GRANT_TTL)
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
