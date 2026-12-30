import { createServer } from "node:http"
import { once } from "node:events"
import { expect, it, vi } from "vitest"
import type { McpConnectorConfig } from "../types"
import {
  closeGlobalMcpCapabilityService,
  getGlobalMcpCapabilityService
} from "./capability-service"

const connectors = vi.hoisted(() => [] as McpConnectorConfig[])
vi.mock("../storage", () => ({
  getMcpConnectors: () => connectors,
  getEnabledMcpConnectors: () => connectors.filter((item) => item.enabled),
  getUserInfo: () => null,
  getPlugins: () => []
}))
vi.mock("./tool-example-store", () => ({ recordSuccessfulToolExample: vi.fn() }))

it.each([
  ["shutdown", 0],
  ["reopen", 0],
  ["disable", 1],
  ["shutdown", 1],
  ["disable", 2],
  ["shutdown", 2]
] as const)(
  "cancels HTTP discovery on %s during list %i and reconnects",
  async (mode, stallAt) => {
    let lists = 0
    const handshakes: string[] = []
    let release: (() => void) | undefined
    let disconnected = false
    const server = createServer(async (req, res) => {
      if (req.method !== "POST") return res.writeHead(405).end()
      let body = ""
      for await (const chunk of req) body += chunk
      const { method, params, id } = JSON.parse(body)
      if (id == null) return res.writeHead(202).end()
      const reply = (result: unknown) => {
        res.writeHead(200, { "Content-Type": "application/json" })
        res.end(JSON.stringify({ jsonrpc: "2.0", id, result }))
      }
      if (method === "initialize") {
        handshakes.push(req.url!)
        const ready = () =>
          reply({
            protocolVersion: params.protocolVersion,
            capabilities: { tools: {} },
            serverInfo: { name: "fixture", version: "1" }
          })
        if (stallAt === 0 && !release)
          release = () => {
            if (!res.writableEnded && !res.destroyed) ready()
          }
        else ready()
      } else if (method === "tools/list") {
        const manifest = (name: string) => ({ tools: [{ name, inputSchema: { type: "object" } }] })
        if (++lists !== stallAt) return reply(manifest("fresh"))
        res.once("close", () => {
          disconnected = !res.writableEnded
        })
        release = () => {
          if (!res.writableEnded && !res.destroyed) reply(manifest("old"))
        }
      } else if (method === "tools/call") {
        reply({ content: [{ type: "text", text: params.name }] })
      }
    })
    server.listen(0, "127.0.0.1")
    await once(server, "listening")
    const address = server.address()
    if (!address || typeof address === "string") throw new Error("No test port")
    const remote: McpConnectorConfig = {
      id: "remote",
      name: "Remote",
      kind: "remote",
      enabled: true,
      url: `http://127.0.0.1:${address.port}/mcp`,
      advanced: { transport: "streamable-http" },
      createdAt: "",
      updatedAt: ""
    }
    connectors.push(remote)
    if (!stallAt) connectors.push({ ...remote, id: "second", url: remote.url + "/second" })
    const service = getGlobalMcpCapabilityService()
    const pending = service.listTools().then(
      () => "published",
      () => "cancelled"
    )
    let stopped: Promise<void> | undefined
    try {
      await vi.waitFor(() => expect(release).toBeDefined(), { timeout: 5000 })
      for (const source of connectors) source.enabled = false
      if (stallAt === 0) {
        // The adapter has not registered the transport yet. A second invalidation
        // or a fresh catalog must still wait for the old handshake to drain.
        await service.invalidate()
        remote.enabled = true
        let done = false
        stopped = (
          mode === "shutdown" ? closeGlobalMcpCapabilityService() : service.listTools()
        ).then(() => {
          done = true
        })
        await new Promise((resolve) => setTimeout(resolve, 120))
        const premature = done || handshakes.length > 1
        release?.()
        await stopped
        await pending
        expect(handshakes).not.toContain("/mcp/second")
        expect(premature).toBe(false)
      } else {
        stopped = mode === "disable" ? service.invalidate() : closeGlobalMcpCapabilityService()
        await vi.waitFor(() => expect(disconnected).toBe(true), { timeout: 3000 })
        await stopped
      }
      expect(await pending).toBe("cancelled")
      remote.enabled = true
      const next = getGlobalMcpCapabilityService()
      const [tool] = await next.listTools()
      expect(tool.toolName).toBe("fresh")
      expect((await next.invoke(tool.capabilityId, {})).text).toContain("fresh")
      expect(handshakes).toEqual(["/mcp", "/mcp"])
      expect((await next.listTools()).map((item) => item.toolName)).toEqual(["fresh"])
    } finally {
      release?.()
      await stopped
      await pending
      await closeGlobalMcpCapabilityService()
      connectors.length = 0
      server.closeAllConnections()
      server.close()
    }
  },
  15000
)
