import { afterEach, describe, expect, it, vi } from "vitest"
import {
  closeGlobalMcpCapabilityService,
  getGlobalMcpCapabilityService,
  invalidateGlobalMcpCapabilityService
} from "./capability-service"

const mocks = vi.hoisted(() => ({
  connectors: [] as Array<{ id: string; name: string; command: string; kind: "stdio" }>,
  user: { sapId: "first" },
  construct: vi.fn(),
  list: vi.fn(),
  observed: vi.fn(),
  originalClose: vi.fn(),
  invoke: vi.fn(),
  close: vi.fn()
}))
vi.mock("../storage", () => ({
  getEnabledMcpConnectors: () => mocks.connectors,
  getUserInfo: () => mocks.user,
  getPlugins: () => []
}))
vi.mock("../ipc/mcp", () => ({
  buildMcpServerConfig: (source: { command: string }) => ({ transport: "stdio", command: source.command })
}))
vi.mock("./tool-example-store", () => ({ recordSuccessfulToolExample: vi.fn() }))
vi.mock("./capability-provider-client", () => ({
  McpToolDiscoveryError: class extends Error {},
  CapabilityProviderClient: class {
    readonly key: string
    constructor(config: { command: string }) {
      this.key = config.command
      mocks.construct(this.key)
    }
    async discover() {
      const client = await this.getClient()
      return { client, tools: (await client.listTools()).tools }
    }
    async getClient() {
      const server = {
        onclose: mocks.originalClose,
        listTools: () => mocks.list(this.key),
        callTool: (request: unknown) => mocks.invoke(this.key, request)
      }
      mocks.observed(this.key, server)
      return server
    }
    async close() { mocks.close(this.key) }
  }
}))

function addProvider(id: string) {
  mocks.connectors.push({ id, name: id, command: id, kind: "stdio" })
}

afterEach(async () => {
  await closeGlobalMcpCapabilityService()
  mocks.connectors.length = 0
  mocks.user.sapId = "first"
  vi.resetAllMocks()
})

describe("MCP provider lifetime", () => {
  it("retains unchanged connections and discovers a new source once across concurrent reads", async () => {
    const service = getGlobalMcpCapabilityService()
    expect(await service.listTools()).toEqual([])
    expect(mocks.construct).not.toHaveBeenCalled()
    mocks.list.mockResolvedValue({ tools: [{ name: "lookup" }] })
    addProvider("a")
    await service.listTools()
    addProvider("b")
    await invalidateGlobalMcpCapabilityService("create", p => p.providerKey === "b")
    const [tools, same] = await Promise.all([service.listTools(), service.listTools()])
    expect(tools).toEqual(same)
    expect(tools.map(t => t.providerKey)).toEqual(["a", "b"])
    expect(mocks.construct.mock.calls).toEqual([["a"], ["b"]])
    expect(mocks.list.mock.calls).toEqual([["a"], ["b"]])
    expect(mocks.close).not.toHaveBeenCalled()
  })

  it("refreshes an unchanged configuration explicitly and isolates credentials between users", async () => {
    addProvider("a")
    const service = getGlobalMcpCapabilityService()
    mocks.list.mockResolvedValueOnce({ tools: [{ name: "before" }] })
      .mockResolvedValueOnce({ tools: [{ name: "after" }] })
      .mockResolvedValueOnce({ tools: [{ name: "other" }] })
    expect((await service.listTools())[0].toolName).toBe("before")
    await service.invalidate()
    expect((await service.listTools())[0].toolName).toBe("after")
    mocks.user.sapId = "second"
    expect((await service.listTools())[0].toolName).toBe("other")
    expect(mocks.close).toHaveBeenCalledTimes(2)
  })

  it("finishes an already dispatched invocation while excluding the removed provider from new calls", async () => {
    addProvider("a")
    addProvider("b")
    const service = getGlobalMcpCapabilityService()
    mocks.list.mockResolvedValue({ tools: [{ name: "run" }] })
    const started = Promise.withResolvers<void>()
    const done = Promise.withResolvers<unknown>()
    mocks.invoke.mockImplementationOnce(() => { started.resolve(); return done.promise })
    const [tool] = await service.listTools()
    const call = service.invoke(tool.capabilityId, {})
    await started.promise
    mocks.connectors.shift()
    await invalidateGlobalMcpCapabilityService("delete", p => p.providerKey === "a")
    await expect(service.invoke(tool.capabilityId, {})).rejects.toThrow("not found")
    expect(mocks.close).not.toHaveBeenCalled()
    done.resolve({ content: [{ type: "text", text: "ok" }] })
    expect((await call).text).toBe("ok")
    expect(mocks.close.mock.calls).toEqual([["a"]])
    expect(mocks.invoke).toHaveBeenCalledOnce()
  })

  it("closes a stale discovery and serves a concurrent reader with the new generation", async () => {
    addProvider("old")
    const service = getGlobalMcpCapabilityService()
    const started = Promise.withResolvers<void>()
    const done = Promise.withResolvers<{ tools: Array<{ name: string }> }>()
    mocks.list.mockImplementationOnce(() => { started.resolve(); return done.promise })
      .mockResolvedValue({ tools: [{ name: "new" }] })
    const first = expect(service.listTools()).rejects.toThrow("configuration changed")
    await started.promise
    mocks.connectors.length = 0
    addProvider("replacement")
    await service.invalidate()
    const second = service.listTools()
    done.resolve({ tools: [{ name: "old" }] })
    await first
    expect((await second).map(t => t.toolName)).toEqual(["new"])
    expect(mocks.close.mock.calls).toEqual([["old"]])
  })

  it("ignores late close notifications from a replaced stdio provider", async () => {
    addProvider("a")
    const service = getGlobalMcpCapabilityService()
    mocks.list.mockResolvedValue({ tools: [{ name: "run" }] })
    await service.listTools()
    const old = mocks.observed.mock.calls[0][1]
    await invalidateGlobalMcpCapabilityService("update", p => p.providerKey === "a")
    await service.listTools()
    old.onclose()
    expect(mocks.originalClose).toHaveBeenCalledOnce()
    expect(await service.getTool("connector:a:run")).not.toBeNull()
    expect(mocks.construct).toHaveBeenCalledTimes(2)
    expect(mocks.close).toHaveBeenCalledOnce()
  })
})

it("closes before loading a discovery transport and rejects outstanding readers", async () => {
  addProvider("never-opened")
  const service = getGlobalMcpCapabilityService()
  const first = expect(service.listTools()).rejects.toThrow("closed")
  const second = expect(service.getSnapshot!()).rejects.toThrow("closed")
  await Promise.all([service.close(), first, second])
  expect(mocks.construct).not.toHaveBeenCalled()
})

it("closes without waiting for a late discovery and never publishes its result", async () => {
  addProvider("late")
  const service = getGlobalMcpCapabilityService()
  const started = Promise.withResolvers<void>()
  const result = Promise.withResolvers<{ tools: Array<{ name: string }> }>()
  mocks.list.mockImplementationOnce(() => { started.resolve(); return result.promise })
  const listing = expect(service.listTools()).rejects.toThrow("closed")
  await started.promise
  await Promise.all([service.close(), listing])
  expect(mocks.close.mock.calls).toEqual([["late"]])
  result.resolve({ tools: [{ name: "obsolete" }] })
  await expect(service.getTool("connector:late:obsolete")).rejects.toThrow("closed")
  expect(mocks.invoke).not.toHaveBeenCalled()
})
