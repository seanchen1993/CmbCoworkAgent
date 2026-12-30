import { describe, expect, it, vi } from "vitest"
import { BuiltinRobotManager } from "./manager"

vi.mock("electron", () => ({ app: { isPackaged: true }, BrowserWindow: { getAllWindows: () => [] } }))
vi.mock("../../storage", async importOriginal => ({
  ...await importOriginal<typeof import("../../storage")>(),
  getBuiltinRobotSettings: () => ({ enabled: true, gatewayUrl: "wss://example.test" }),
  getUserInfo: () => ({ ystIdToken: "new-test-token", ystId: "same-account" })
}))

describe("IM login refresh", () => {
  it.each(["token", "account", "endpoint", "superseded"])("revalidates identity on %s change", async mode => {
    const manager = new BuiltinRobotManager()
    const stop = vi.fn()
    const start = vi.fn()
    const reconnect = vi.fn()
    Object.assign(manager, {
      client: { stop, reconnect, isReconnectBlocked: () => mode === "superseded" },
      activeIdentityToken: "previous-test-token",
      activeAccount: mode === "account" ? "other" : "same-account",
      activeEndpoint: mode === "endpoint" ? "wss://other.test" : "wss://example.test",
      startNow: start
    })
    await manager.refreshIdentity()
    expect(reconnect).toHaveBeenCalledTimes(mode === "token" ? 1 : 0)
    expect(stop).toHaveBeenCalledTimes(mode === "token" ? 0 : 1)
    expect(start).toHaveBeenCalledTimes(mode === "token" ? 0 : 1)
  })
})
