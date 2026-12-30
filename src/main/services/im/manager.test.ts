import { describe, expect, it, vi } from "vitest"
import { botImScopeId } from "../../bots/im-gateway-store"
import { BuiltinRobotManager } from "./manager"

vi.mock("electron", () => ({ app: { isPackaged: true }, BrowserWindow: { getAllWindows: () => [] } }))
vi.mock("../../storage", async importOriginal => ({
  ...await importOriginal<typeof import("../../storage")>(),
  getBuiltinRobotSettings: () => ({ enabled: true, gatewayUrl: "wss://example.test" }),
  getUserInfo: () => ({ ystIdToken: "current" })
}))

describe("manual robot reconnect", () => {
  it.each(["same", "identity", "gateway", "blocked", "disconnect"])("preserves a wait only across a transport change (%s)", async mode => {
    const manager = new BuiltinRobotManager()
    const channel = { realm: botImScopeId(mode === "gateway" ? "previous" : "wss://example.test"), stop: vi.fn() }
    const client = { stop: vi.fn(), reconnect: vi.fn(), isReconnectBlocked: () => mode === "blocked" }
    const start = vi.fn()
    Object.assign(manager, { client, botChannel: channel, activeIdentityToken: mode === "identity" ? "old" : "current",
      startNow: start, getStatus: vi.fn() })
    if (mode === "disconnect") await manager.disconnect()
    else await manager.reconnect()
    expect(client.reconnect).toHaveBeenCalledTimes(mode === "same" ? 1 : 0)
    expect(channel.stop).toHaveBeenCalledTimes(mode === "same" ? 0 : 1)
    expect(start).toHaveBeenCalledTimes(mode === "same" || mode === "disconnect" ? 0 : 1)
  })
})
