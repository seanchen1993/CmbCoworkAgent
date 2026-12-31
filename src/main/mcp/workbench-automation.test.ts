import { EventEmitter } from "node:events"
import { afterEach, beforeEach, expect, it, vi } from "vitest"
import { initializeBrowserControl, disableBrowserControl } from "../browser/core/browser-control"
import { setGlobalBrowserService } from "../browser/core/browser-service-registry"
import type { BrowserService } from "../browser/core/browser-service"
import { createBotMcpScope } from "../bots/mcp-scope"
import {
  closeGlobalMcpCapabilityService,
  getGlobalMcpCapabilityService
} from "./capability-service"
import { createEagerMcpTool } from "./langchain-tool"

const mocks = vi.hoisted(() => ({
  connect: vi.fn(),
  initialize: vi.fn(),
  getClient: vi.fn(),
  connectors: vi.fn()
}))
vi.mock("playwright", () => ({ chromium: { connectOverCDP: mocks.connect } }))
vi.mock("@langchain/mcp-adapters", () => ({
  MultiServerMCPClient: class {
    constructor(private options: { mcpServers: Record<string, unknown> }) {}
    initializeConnections() {
      return mocks.initialize(Object.keys(this.options.mcpServers))
    }
    getClient = mocks.getClient
    close = vi.fn(async () => undefined)
  }
}))
vi.mock("../storage", () => ({
  getEnabledMcpConnectors: mocks.connectors,
  getUserInfo: () => null,
  getPlugins: () => []
}))
vi.mock("./tool-example-store", () => ({ recordSuccessfulToolExample: vi.fn() }))

const transport = { close: vi.fn() }
const attach = vi.fn(() => transport)
const finish = vi.fn()
const canReleaseAutomation = vi.fn()
const owner = {
  getAutomationScope: () => ({ connect: attach }),
  beginAutomation: () => finish,
  canReleaseAutomation
} as unknown as BrowserService
const tabs = "mcp__inAppBrowser__browser_tabs"
const navigate = "mcp__inAppBrowser__browser_navigate"
const list = { action: "list" }

function fixture() {
  const page = Object.assign(new EventEmitter(), {
    isClosed: () => false,
    url: () => "about:blank",
    goto: vi.fn(async () => {}),
    ariaSnapshot: vi.fn(async () => "fixture")
  })
  const context = Object.assign(new EventEmitter(), { pages: () => [page] })
  const browser = Object.assign(new EventEmitter(), {
    contexts: () => [context],
    close: vi.fn(async () => {})
  })
  return { browser, page }
}

beforeEach(() => {
  vi.resetAllMocks()
  mocks.connectors.mockReturnValue([])
  canReleaseAutomation.mockReturnValue(true)
  initializeBrowserControl(true)
  setGlobalBrowserService(owner)
})
afterEach(async () => {
  vi.useRealTimers()
  disableBrowserControl()
  await closeGlobalMcpCapabilityService()
  setGlobalBrowserService(null)
})

it("makes the full safe catalog available immediately, without a saved connector, MCP handshake or page", async () => {
  const service = getGlobalMcpCapabilityService()
  const tools = await service.listTools()
  expect(tools).toHaveLength(23)
  const names = tools.map((t) => createEagerMcpTool(service, t).name)
  expect(names).toContain(tabs)
  expect(names).toContain(navigate)
  expect(names).not.toContain("mcp__inAppBrowser__browser_run_code_unsafe")
  expect(tools.every((t) => t.visibility === "eager")).toBe(true)
  for (const role of ["communication", "execution"] as const) {
    const scoped = createBotMcpScope(service, role, () => null)
    expect(await scoped.listTools()).toEqual([])
    await expect(scoped.invoke(tabs, list)).rejects.toThrow("Bot 无权")
  }
  expect(mocks.initialize).not.toHaveBeenCalled()
  expect(attach).not.toHaveBeenCalled()
  expect(mocks.connect).not.toHaveBeenCalled()
})

it("keeps external MCP discovery and calls separate from local browser actions", async () => {
  mocks.connectors.mockReturnValue([
    { id: "custom", name: "Custom", kind: "stdio", command: "fixture" }
  ])
  const callTool = vi.fn(async () => ({ content: [{ type: "text", text: "external" }] }))
  mocks.getClient.mockResolvedValue({
    listTools: () => ({ tools: [{ name: "browser_tabs" }] }),
    callTool
  })
  const service = getGlobalMcpCapabilityService()
  const custom = (await service.listTools()).find((t) => t.providerKey === "custom")!
  expect((await service.invoke(custom.toolId, {})).text).toBe("external")
  expect(mocks.initialize).toHaveBeenCalledExactlyOnceWith(["custom"])
  expect(attach).not.toHaveBeenCalled()
  mocks.connect.mockResolvedValue(fixture().browser)
  await service.invoke(tabs, list)
  expect(mocks.connect).toHaveBeenCalledWith(transport, { isLocal: true, timeout: 15000 })
  expect(callTool).toHaveBeenCalledOnce()
})

it("shares startup across simultaneous callers and does not leak caller cancellation", async () => {
  const gate = Promise.withResolvers<ReturnType<typeof fixture>["browser"]>()
  mocks.connect.mockReturnValue(gate.promise)
  const service = getGlobalMcpCapabilityService()
  const stop = new AbortController()
  const cancelled = expect(service.invoke(tabs, list, stop.signal)).rejects.toThrow("cancelled")
  const continuing = service.invoke(tabs, list)
  await vi.waitFor(() => expect(mocks.connect).toHaveBeenCalledOnce())
  stop.abort(new Error("cancelled"))
  await cancelled
  gate.resolve(fixture().browser)
  expect((await continuing).text).toContain("about:blank")
  expect(attach).toHaveBeenCalledOnce()
})

it("releases a failed handshake, retries only on the next call and never replays actions", async () => {
  const { page, browser } = fixture()
  mocks.connect.mockRejectedValueOnce(new Error("startup failed")).mockResolvedValue(browser)
  const service = getGlobalMcpCapabilityService()
  await expect(service.invoke(tabs, list)).rejects.toThrow("startup failed")
  expect(transport.close).toHaveBeenCalledOnce()
  await Promise.all([service.invoke(tabs, list), service.invoke(tabs, list)])
  expect(mocks.connect).toHaveBeenCalledTimes(2)
  page.goto.mockRejectedValueOnce(new Error("disconnected"))
  await expect(service.invoke(navigate, { url: "https://example.test" })).rejects.toThrow(
    "disconnected"
  )
  expect(page.goto).toHaveBeenCalledOnce()
})

it("revokes an already advertised capability while connecting and closes a late connection", async () => {
  const gate = Promise.withResolvers<ReturnType<typeof fixture>["browser"]>()
  const { page, browser } = fixture()
  mocks.connect.mockReturnValue(gate.promise)
  const service = getGlobalMcpCapabilityService()
  const pending = expect(
    service.invoke(navigate, { url: "https://example.test" })
  ).rejects.toThrow()
  await vi.waitFor(() => expect(mocks.connect).toHaveBeenCalledOnce())
  disableBrowserControl()
  const closed = service.invalidate("disabled")
  gate.resolve(browser)
  await Promise.all([pending, closed])
  expect(page.goto).not.toHaveBeenCalled()
  expect(browser.close).toHaveBeenCalledOnce()
  expect(await service.getTool(tabs)).toBeNull()
})

it("does not retire an in-flight operation, respects panel activity and reconnects after idle", async () => {
  vi.useFakeTimers()
  const { page, browser } = fixture()
  mocks.connect.mockResolvedValue(browser)
  const service = getGlobalMcpCapabilityService()
  await service.invoke(tabs, list)
  const gate = Promise.withResolvers<void>()
  const started = Promise.withResolvers<void>()
  page.goto.mockImplementation(async () => {
    started.resolve()
    await gate.promise
  })
  const work = service.invoke(navigate, { url: "https://example.test" })
  await started.promise
  await vi.advanceTimersByTimeAsync(120000)
  expect(browser.close).not.toHaveBeenCalled()
  gate.resolve()
  await work
  canReleaseAutomation.mockReturnValueOnce(false)
  await vi.advanceTimersByTimeAsync(60000)
  expect(browser.close).not.toHaveBeenCalled()
  await vi.advanceTimersByTimeAsync(60000)
  expect(browser.close).toHaveBeenCalledOnce()
  expect(await service.getTool(tabs)).toBeDefined()
  expect(attach).toHaveBeenCalledOnce()
  mocks.connect.mockResolvedValue(fixture().browser)
  await service.invoke(tabs, list)
  expect(attach).toHaveBeenCalledTimes(2)
  expect(finish).toHaveBeenCalledTimes(3)
})
