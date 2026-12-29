import { afterEach, describe, expect, it, vi } from "vitest"
import { CanvasPluginNetworkBroker } from "./plugin-network"
import type { CanvasPluginRecord } from "../../../../shared/design-canvas-plugin"

const plugin = (permissions: CanvasPluginRecord["grantedPermissions"], domains: string[], mode: "none" | "allowlist" = "allowlist"): CanvasPluginRecord => ({
  id: "com.example.net", manifest: { networkAccess: { mode, domains } } as CanvasPluginRecord["manifest"], source: "local_zip", status: "installed_enabled", rootDir: "/tmp/plugin", version: "1.0.0", signature: "unsigned", enabled: true, grantedPermissions: permissions, networkDomains: domains, installedAt: "", updatedAt: ""
})

afterEach(() => vi.restoreAllMocks())

describe("CanvasPluginNetworkBroker", () => {
  it("denies missing permission, non-allowlisted host, and localhost", async () => {
    const broker = new CanvasPluginNetworkBroker({ allowHttpForTests: true })
    await expect(broker.fetch(plugin([], ["example.com"]), { url: "http://example.com" })).rejects.toThrow("PERMISSION_DENIED")
    await expect(broker.fetch(plugin(["network"], ["example.com"]), { url: "http://other.example" })).rejects.toThrow("NETWORK_BLOCKED")
    await expect(broker.fetch(plugin(["network"], ["localhost"]), { url: "http://localhost" })).rejects.toThrow("NETWORK_BLOCKED")
  })
  it("requires allowlist mode and rejects expanded private ranges", async () => {
    const broker = new CanvasPluginNetworkBroker({ allowHttpForTests: true })
    for (const host of ["0.0.0.0", "100.64.0.1", "::ffff:127.0.0.1"]) {
      await expect(broker.fetch(plugin(["network"], [host]), { url: `http://${host.includes(":") ? `[${host}]` : host}` })).rejects.toThrow("NETWORK_BLOCKED")
    }
    await expect(broker.fetch(plugin(["network"], ["example.com"], "none"), { url: "http://example.com" })).rejects.toThrow("NETWORK_BLOCKED")
    await expect(broker.fetch(plugin(["network"], ["*.example.com"]), { url: "http://api.example.com" })).rejects.toThrow("NETWORK_BLOCKED")
  })
  it("limits redirects and revocation takes effect immediately", async () => {
    const fetchMock = vi.fn(async () => new Response(null, { status: 302, headers: { location: "https://93.184.216.34/next" } }))
    vi.stubGlobal("fetch", fetchMock)
    const broker = new CanvasPluginNetworkBroker({ maxRedirects: 1 })
    const allowed = plugin(["network"], ["93.184.216.34"])
    await expect(broker.fetch(allowed, { url: "https://93.184.216.34" })).rejects.toThrow("NETWORK_BLOCKED")
    allowed.grantedPermissions = []
    await expect(broker.fetch(allowed, { url: "https://93.184.216.34" })).rejects.toThrow("PERMISSION_DENIED")
  })
})

