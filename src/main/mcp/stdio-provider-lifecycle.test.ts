import { afterEach, expect, it, vi } from "vitest"
import { mkdtemp, readFile, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import {
  closeGlobalMcpCapabilityService,
  getGlobalMcpCapabilityService,
  invalidateGlobalMcpCapabilityService
} from "./capability-service"

const fixture = vi.hoisted(() => ({
  connectors: [] as Array<{
    id: string; name: string; kind: "stdio"; command: string; args: string[]
  }>
}))
vi.mock("../storage", () => ({
  getEnabledMcpConnectors: () => fixture.connectors,
  getUserInfo: () => null,
  getPlugins: () => []
}))
vi.mock("./tool-example-store", () => ({ recordSuccessfulToolExample: vi.fn() }))

// A local stdio MCP server. The PID returned via callTool identifies the actual process.
const server = `
  const lines = require("node:readline").createInterface({ input: process.stdin })
  lines.on("line", line => {
    const { id, method, params } = JSON.parse(line)
    if (id === undefined) return
    let result
    if (method === "initialize") {
      result = { protocolVersion: params.protocolVersion, capabilities: { tools: {} },
        serverInfo: { name: "test", version: "1" } }
    } else if (method === "tools/list") {
      result = { tools: [{ name: "pid", description: String(process.pid), inputSchema: { type: "object" } }] }
    } else if (method === "tools/call") {
      if (params.arguments?.crashLog) {
        require("node:fs").appendFileSync(params.arguments.crashLog, String(process.pid) + "\\n")
        process.exit(7)
      }
      if (params.arguments?.exitAfterReply) setTimeout(() => process.exit(8), 50)
      result = { content: [{ type: "text", text: String(process.pid) }] }
    } else {
      result = {}
    }
    process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id, result }) + "\\n")
  })
`

function addConnector(id: string): void {
  fixture.connectors.push({ id, name: id, kind: "stdio", command: process.execPath, args: ["-e", server] })
}

function running(pid: number): boolean {
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ESRCH") return false
    throw error
  }
}

afterEach(async () => {
  await closeGlobalMcpCapabilityService()
  fixture.connectors.length = 0
})

it("keeps the same stdio process when another provider is added and reaps it on removal", async () => {
  const service = getGlobalMcpCapabilityService()
  const readPid = async (id: string) =>
    Number((await service.invoke(`connector:${id}:pid`, {})).text)
  addConnector("first")
  const pid = await readPid("first")
  expect(pid).toBeGreaterThan(0)
  addConnector("second")
  await invalidateGlobalMcpCapabilityService("create", p => p.providerKey === "second")
  const second = await readPid("second")
  expect(second).toBeGreaterThan(0)
  expect(second).not.toBe(pid)
  expect(await readPid("first")).toBe(pid)
  fixture.connectors.shift()
  await invalidateGlobalMcpCapabilityService("delete", p => p.providerKey === "first")
  await vi.waitFor(() => expect(running(pid)).toBe(false), { timeout: 3000 })
  expect(await readPid("second")).toBe(second)
  await closeGlobalMcpCapabilityService()
  await vi.waitFor(() => expect(running(second)).toBe(false), { timeout: 3000 })
}, 20_000)

it("replaces a stdio provider that exits while idle when another connector is added", async () => {
  const service = getGlobalMcpCapabilityService()
  addConnector("ephemeral")
  const id = "connector:ephemeral:pid"
  const pid = Number((await service.invoke(id, { exitAfterReply: true })).text)
  await vi.waitFor(() => expect(running(pid)).toBe(false))
  addConnector("additional")
  await invalidateGlobalMcpCapabilityService("create", p => p.providerKey === "additional")
  const replacement = Number((await service.invoke(id, {})).text)
  expect(replacement).toBeGreaterThan(0)
  expect(replacement).not.toBe(pid)
  expect((await service.getTool(id))?.description).toBe(String(replacement))
}, 20_000)

it("rediscovers a crashed stdio process without replaying its interrupted side effect", async () => {
  const dir = await mkdtemp(join(tmpdir(), "cmb-mcp-exit-"))
  const crashLog = join(dir, "calls.txt")
  try {
    addConnector("crashing")
    addConnector("healthy")
    const service = getGlobalMcpCapabilityService()
    const readPid = async (id: string) =>
      Number((await service.invoke(`connector:${id}:pid`, {})).text)
    const original = await readPid("crashing")
    const healthy = await readPid("healthy")
    await expect(service.invoke("connector:crashing:pid", { crashLog })).rejects.toThrow()
    await vi.waitFor(() => expect(running(original)).toBe(false))

    const replacement = await readPid("crashing")
    expect(replacement).not.toBe(original)
    expect((await service.getTool("connector:crashing:pid"))?.description).toBe(String(replacement))
    expect(await readPid("healthy")).toBe(healthy)
    expect(await readFile(crashLog, "utf8")).toBe(String(original) + "\n")
  } finally {
    await closeGlobalMcpCapabilityService()
    await rm(dir, { recursive: true, force: true })
  }
}, 20_000)

it.each(["initialize", "tools/list", "next-page"])(
  "reaps a stdio provider blocked at %s when the service closes",
  async (stage) => {
    const dir = await mkdtemp(join(tmpdir(), "cmb-mcp-opening-"))
    const marker = join(dir, "waiting")
    const script = `
      const lines = require("node:readline").createInterface({ input: process.stdin })
      lines.on("line", line => {
        const { id, method, params } = JSON.parse(line)
        if (id === undefined) return
        if (method === process.argv[1] || params?.cursor === "next") {
          require("node:fs").writeFileSync(process.argv[2], String(process.pid))
          return
        }
        const result = method === "initialize"
          ? { protocolVersion: params.protocolVersion, capabilities: { tools: {} },
              serverInfo: { name: "blocked", version: "1" } }
          : { tools: [], nextCursor: "next" }
        process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id, result }) + "\\n")
      })
    `
    fixture.connectors.push({
      id: "waiting", name: "waiting", kind: "stdio", command: process.execPath,
      args: ["-e", script, stage, marker]
    })
    let pid: number | undefined
    try {
      const listing = expect(getGlobalMcpCapabilityService().listTools()).rejects.toThrow("closed")
      await vi.waitFor(async () => {
        pid = Number(await readFile(marker, "utf8"))
        expect(pid).toBeGreaterThan(0)
      }, { timeout: 5000 })
      // No response to the pending request is generated by this server.
      await Promise.all([closeGlobalMcpCapabilityService(), listing])
      expect(running(pid!)).toBe(false)
    } finally {
      await closeGlobalMcpCapabilityService()
      if (pid && running(pid)) process.kill(pid)
      await rm(dir, { recursive: true, force: true })
    }
  }, 8000
)

it("retries a failed second discovery page on the next request", async () => {
  const dir = await mkdtemp(join(tmpdir(), "cmb-mcp-list-retry-"))
  const script = `
    const fs = require("node:fs")
    const lines = require("node:readline").createInterface({ input: process.stdin })
    lines.on("line", line => {
      const { id, method, params } = JSON.parse(line)
      if (id === undefined) return
      const reply = { jsonrpc: "2.0", id }
      if (method === "initialize") {
        reply.result = { protocolVersion: params.protocolVersion, capabilities: { tools: {} },
          serverInfo: { name: "retry", version: "1" } }
      } else if (!params?.cursor) {
        reply.result = { tools: [], nextCursor: "next" }
      } else if (!fs.existsSync(process.argv[1])) {
        fs.writeFileSync(process.argv[1], "once")
        reply.error = { code: -32603, message: "temporary list failure" }
      } else {
        reply.result = { tools: [{ name: "recovered", inputSchema: { type: "object" } }] }
      }
      process.stdout.write(JSON.stringify(reply) + "\\n")
    })
  `
  fixture.connectors.push({
    id: "retry", name: "retry", kind: "stdio", command: process.execPath,
    args: ["-e", script, join(dir, "failed-once")]
  })
  try {
    const service = getGlobalMcpCapabilityService()
    await expect(service.listTools()).rejects.toThrow("temporary list failure")
    expect((await service.listTools()).map(tool => tool.toolName)).toEqual(["recovered"])
  } finally {
    await closeGlobalMcpCapabilityService()
    await rm(dir, { recursive: true, force: true })
  }
})
