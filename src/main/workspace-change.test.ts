import { expect, it, vi } from "vitest"
import { deliverWorkspaceChange } from "../preload/workspace-change"

it("isolates thrown and rejected subscriptions and retains synchronous delivery", async () => {
  const log = vi.spyOn(console, "error").mockImplementation(() => {})
  const data = { threadIds: ["t"], workspacePath: "/work", changeType: "file" }
  const healthy = vi.fn()
  try {
    const pending = [
      deliverWorkspaceChange(data, () => {
        throw new Error("sensitive")
      }),
      deliverWorkspaceChange(data, async () => {
        throw new Error("sensitive")
      }),
      deliverWorkspaceChange(null, healthy),
      deliverWorkspaceChange(data, healthy)
    ]
    expect(healthy).toHaveBeenCalledTimes(1)
    await Promise.all(pending)
    expect(log).toHaveBeenCalledTimes(2)
    expect(JSON.stringify(log.mock.calls)).not.toContain("sensitive")
  } finally {
    log.mockRestore()
  }
})
