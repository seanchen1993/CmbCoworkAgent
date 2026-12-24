import { afterEach, expect, it, vi } from "vitest"
import type { BrowserService } from "../browser/core/browser-service"
import { setGlobalBrowserService } from "../browser/core/browser-service-registry"
import { resolveBundledPlaywrightMcpCliPath } from "../browser/cdp/browser-playwright-mcp-connector"
import type { McpConnectorConfig } from "../types"
import {
  closeGlobalMcpCapabilityService,
  getGlobalMcpCapabilityService,
  releaseGlobalBrowserMcpSession
} from "./capability-service"
import { createEagerMcpTool } from "./langchain-tool"

const mocks = vi.hoisted(() => ({
  connectors: [] as McpConnectorConfig[],
  getClient: vi.fn(),
  configs: [] as Array<Record<string, unknown>>,
  close: vi.fn(async () => {}),
  initialize: vi.fn<(keys: string[]) => Promise<void>>().mockResolvedValue(undefined)
}))

vi.mock("@langchain/mcp-adapters", () => ({
  MultiServerMCPClient: class {
    constructor(private options: { mcpServers: Record<string, unknown> }) {
      mocks.configs.push(options.mcpServers)
    }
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
  mocks.configs.length = 0
})

it("uses a separate scoped MCP transport for each task", async () => {
  const finishA = vi.fn()
  const finishB = vi.fn()
  const beginA = vi.fn(() => finishA)
  const beginB = vi.fn(() => finishB)
  setGlobalBrowserService({
    forSession: (id: string) => ({ beginAutomation: id === "thread-a" ? beginA : beginB })
  } as unknown as BrowserService)
  mocks.connectors = [managed]
  mocks.getClient.mockImplementation(server)
  const service = getGlobalMcpCapabilityService()
  await service.invoke(tabs, {}, undefined, { sessionId: "thread-a" })
  await service.invoke(tabs, {}, undefined, { sessionId: "thread-b" })
  await service.invoke(tabs, {}, undefined, { sessionId: "thread-a" })
  const endpoints = mocks.configs.map((config) =>
    (config.managed as { args: string[] }).args.find((arg) => arg.startsWith("--cdp-endpoint="))
  )
  expect(endpoints).toEqual([
    "--cdp-endpoint=ws://127.0.0.1:1234/workbench/thread-a",
    "--cdp-endpoint=ws://127.0.0.1:1234/workbench/thread-b"
  ])
  expect(beginA).toHaveBeenCalledTimes(2)
  expect(beginB).toHaveBeenCalledOnce()
  expect(finishA).toHaveBeenCalledTimes(2)
  expect(finishB).toHaveBeenCalledOnce()

  await releaseGlobalBrowserMcpSession("thread-a")
  await service.invoke(tabs, {}, undefined, { sessionId: "thread-a" })
  expect(mocks.configs).toHaveLength(3)
  expect(mocks.close).toHaveBeenCalledOnce()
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

it("retires a task transport using that task's idle state", async () => {
  vi.useFakeTimers()
  const rootIdle = vi.fn(() => false)
  const taskIdle = vi.fn(() => true)
  setGlobalBrowserService({
    forSession: () => ({ beginAutomation: () => vi.fn() }),
    getExistingSession: () => ({ canRetireIdleConnection: taskIdle }),
    canReleaseAutomation: rootIdle
  } as unknown as BrowserService)
  mocks.connectors = [managed]
  mocks.getClient.mockImplementation(server)
  const service = getGlobalMcpCapabilityService()
  await service.invoke(tabs, {}, undefined, { sessionId: "thread-a" })
  await vi.advanceTimersByTimeAsync(60_000)
  expect(taskIdle).toHaveBeenCalledOnce()
  expect(rootIdle).not.toHaveBeenCalled()
  expect(mocks.close).toHaveBeenCalledOnce()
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
