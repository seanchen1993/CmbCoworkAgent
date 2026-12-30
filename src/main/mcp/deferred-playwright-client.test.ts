import { afterEach, expect, it, vi } from "vitest"
import type { BrowserService } from "../browser/core/browser-service"
import { setGlobalBrowserService } from "../browser/core/browser-service-registry"
import { resolveBundledPlaywrightMcpCliPath } from "../browser/cdp/browser-playwright-mcp-connector"
import type { McpConnectorConfig } from "../types"
import {
  closeGlobalMcpCapabilityService,
  getGlobalMcpCapabilityService
} from "./capability-service"
import { createEagerMcpTool } from "./langchain-tool"

const mocks = vi.hoisted(() => ({
  connectors: [] as McpConnectorConfig[],
  getClient: vi.fn(),
  close: vi.fn(async () => {}),
  initialize: vi.fn<(keys: string[]) => Promise<void>>().mockResolvedValue(undefined)
}))

vi.mock("@langchain/mcp-adapters", () => ({
  MultiServerMCPClient: class {
    constructor(private options: { mcpServers: Record<string, unknown> }) {}
    initializeConnections() {
      return mocks.initialize(Object.keys(this.options.mcpServers))
    }
    getClient(id: string) {
      return mocks.getClient(id)
    }
    close = mocks.close
  }
}))
vi.mock("../storage", () => ({
  getMcpConnectors: () => mocks.connectors,
  getEnabledMcpConnectors: () => mocks.connectors,
  getUserInfo: () => null,
  getPlugins: () => []
}))
vi.mock("./tool-example-store", () => ({ recordSuccessfulToolExample: vi.fn() }))

const managed: McpConnectorConfig = {
  id: "managed",
  name: "In-app-browser",
  kind: "stdio",
  enabled: true,
  command: process.execPath,
  args: [resolveBundledPlaywrightMcpCliPath(), "--cdp-endpoint=ws://127.0.0.1:1234/workbench"],
  env: { ELECTRON_RUN_AS_NODE: "1" },
  createdAt: "",
  updatedAt: ""
}
const tabs = "connector:managed:browser_tabs"
const server = () => ({
  listTools: vi.fn(async () => ({ tools: [{ name: "browser_tabs" }] })),
  callTool: vi.fn(async () => ({ content: [{ type: "text", text: "ok" }] }))
})

afterEach(async () => {
  setGlobalBrowserService(null)
  vi.useRealTimers()
  await closeGlobalMcpCapabilityService()
  mocks.connectors = []
  vi.clearAllMocks()
  mocks.getClient.mockReset()
})

it("retires only the idle bundled transport and reconnects once without losing its catalog", async () => {
  vi.useFakeTimers()
  const finish = vi.fn()
  const canReleaseAutomation = vi.fn().mockReturnValueOnce(false).mockReturnValue(true)
  setGlobalBrowserService({ beginAutomation: () => finish, canReleaseAutomation } as unknown as BrowserService)
  mocks.connectors = [managed]
  mocks.getClient.mockImplementation(server)
  const service = getGlobalMcpCapabilityService()
  await service.invoke(tabs, {})
  expect(finish).toHaveBeenCalledOnce()
  await vi.advanceTimersByTimeAsync(60_000)
  expect(canReleaseAutomation).toHaveBeenCalledOnce()
  expect(mocks.close).not.toHaveBeenCalled()
  await vi.advanceTimersByTimeAsync(60_000)
  expect(mocks.close).toHaveBeenCalledOnce()
  expect(await service.getTool(tabs)).toBeDefined()
  expect(mocks.getClient).toHaveBeenCalledOnce()
  await Promise.all([service.invoke(tabs, {}), service.invoke(tabs, {})])
  expect(mocks.getClient).toHaveBeenCalledTimes(2)
  expect(finish).toHaveBeenCalledTimes(3)
})

it("does not disconnect an in-flight call, even across multiple idle windows", async () => {
  vi.useFakeTimers()
  mocks.connectors = [managed]
  const backend = server()
  mocks.getClient.mockResolvedValue(backend)
  const service = getGlobalMcpCapabilityService()
  await service.invoke(tabs, {})
  const gate = Promise.withResolvers<void>()
  const started = Promise.withResolvers<void>()
  backend.callTool.mockImplementationOnce(async () => {
    started.resolve()
    await gate.promise
    return { content: [{ type: "text", text: "done" }] }
  })
  const pending = service.invoke(tabs, {})
  await started.promise
  await vi.advanceTimersByTimeAsync(120_000)
  expect(mocks.close).not.toHaveBeenCalled()
  gate.resolve()
  await pending
  await vi.advanceTimersByTimeAsync(59_999)
  expect(mocks.close).not.toHaveBeenCalled()
  await vi.advanceTimersByTimeAsync(1)
  expect(mocks.close).toHaveBeenCalledOnce()
})

it.each([false, true])(
  "discovers a saved HTTP connector without starting it (lazy visibility %s)",
  async (lazyLoad) => {
    mocks.connectors = [
      {
        ...managed,
        lazyLoad,
        args: [resolveBundledPlaywrightMcpCliPath(), "--cdp-endpoint=http://127.0.0.1:1234"]
      }
    ]
    const service = getGlobalMcpCapabilityService()
    const [snapshot, tool] = await Promise.all([service.getSnapshot!(), service.getTool(tabs)])
    expect(snapshot.tools.length).toBeGreaterThan(0)
    expect(tool?.visibility).toBe(lazyLoad ? "lazy" : "eager")
    const visible = snapshot.tools.filter((item) => item.visibility === "eager")
    const modelTools = visible.map((item) => createEagerMcpTool(service, item))
    expect(modelTools.some((item) => item.name === tool?.toolId)).toBe(!lazyLoad)
    expect(mocks.initialize).not.toHaveBeenCalled()
    expect(mocks.getClient).not.toHaveBeenCalled()
  }
)

it("separates the managed catalog from ordinary cold stdio providers", async () => {
  mocks.connectors = [
    managed,
    { ...managed, id: "files", name: "Files", args: ["unused"] }
  ]
  const service = getGlobalMcpCapabilityService()
  expect((await service.getTool(tabs))?.visibility).toBe("eager")
  expect(service.deferredProviders!().map((p) => p.providerKey)).toEqual(["files"])
  expect(mocks.initialize).not.toHaveBeenCalled()
  expect(mocks.getClient).not.toHaveBeenCalled()
  mocks.getClient.mockResolvedValue(server())
  await service.invoke(tabs, {})
  expect(mocks.getClient).toHaveBeenCalledExactlyOnceWith("managed")
})

it("keeps live discovery for custom browser configs alongside the bundled catalog", async () => {
  const custom = {
    ...managed,
    id: "custom",
    env: { ...managed.env, PLAYWRIGHT_MCP_CAPS: "vision" }
  }
  mocks.connectors = [managed, custom]
  mocks.getClient.mockResolvedValue(server())
  const service = getGlobalMcpCapabilityService()
  const tools = await service.listTools()
  expect(tools.some((tool) => tool.capabilityId === tabs && tool.visibility === "eager")).toBe(true)
  expect(mocks.initialize).toHaveBeenCalledExactlyOnceWith(["custom"])
  expect(mocks.getClient).toHaveBeenCalledExactlyOnceWith("custom")
  const customTool = tools.find((tool) => tool.providerKey === "custom")!
  await service.invoke(customTool.toolId, {})
  expect(mocks.getClient.mock.calls.flat()).toEqual(["custom", "custom"])
})

it("retries a failed handshake on the next invocation and shares a successful connection", async () => {
  mocks.connectors = [managed]
  const backend = server()
  mocks.getClient.mockRejectedValueOnce(new Error("handshake failed")).mockResolvedValue(backend)
  const service = getGlobalMcpCapabilityService()
  await expect(service.invoke(tabs, {})).rejects.toThrow("handshake failed")
  expect(mocks.close).toHaveBeenCalledTimes(1)
  await Promise.all([service.invoke(tabs, {}), service.invoke(tabs, {})])
  expect(mocks.getClient).toHaveBeenCalledTimes(2)
  expect(backend.callTool).toHaveBeenCalledTimes(2)
})

it("disabling during first use retires the pending connection before it can dispatch", async () => {
  mocks.connectors = [managed]
  const backend = server()
  let finish!: (value: ReturnType<typeof server>) => void
  mocks.getClient.mockImplementationOnce(
    () =>
      new Promise((resolve) => {
        finish = resolve
      })
  )
  const service = getGlobalMcpCapabilityService()
  const pending = expect(service.invoke(tabs, {})).rejects.toThrow(/closed|unavailable|changed/)
  await vi.waitFor(() => expect(mocks.getClient).toHaveBeenCalledTimes(1))
  mocks.connectors = []
  const invalidated = service.invalidate()
  finish(backend)
  await Promise.all([invalidated, pending])
  expect(backend.callTool).not.toHaveBeenCalled()
  expect(mocks.close).toHaveBeenCalledTimes(1)
  expect(await service.listTools()).toEqual([])
  mocks.connectors = [managed]
  expect(await service.getTool(tabs)).toBeTruthy()
  expect(mocks.getClient).toHaveBeenCalledTimes(1)
})

it("cancelling one caller leaves the shared first connection available to the other", async () => {
  mocks.connectors = [managed]
  const backend = server()
  let finish!: (value: ReturnType<typeof server>) => void
  mocks.getClient.mockImplementationOnce(
    () =>
      new Promise((resolve) => {
        finish = resolve
      })
  )
  const service = getGlobalMcpCapabilityService()
  const controller = new AbortController()
  const cancelled = expect(service.invoke(tabs, {}, controller.signal)).rejects.toThrow("cancelled")
  const continuing = service.invoke(tabs, {})
  await vi.waitFor(() => expect(mocks.getClient).toHaveBeenCalledTimes(1))
  controller.abort(new Error("cancelled"))
  await cancelled
  finish(backend)
  expect((await continuing).text).toBe("ok")
  expect(backend.callTool).toHaveBeenCalledTimes(1)
})
