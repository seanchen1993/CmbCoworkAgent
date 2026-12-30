import { afterEach, describe, expect, it, vi } from "vitest"
import { setImmediate as waitForImmediate } from "node:timers/promises"
import { BROWSER_SESSION_ID, type BrowserState } from "../../shared/browser-types"
import { createToolSearchTools } from "../agent/tools/tool-search-tool"
import { createEagerMcpTools, createScopedMcpCapabilityService, lateMcpCatalog } from "../agent/runtime"
import { configureBrowserCdpEndpoint } from "../browser/cdp/browser-cdp"
import { setGlobalBrowserService } from "../browser/core/browser-service-registry"
import type { BrowserService } from "../browser/core/browser-service"
import {
  invokeMcpToolWithPlaywrightInAppBrowserSupport
} from "../browser/cdp/playwright-mcp-bridge"
import * as browserServiceRegistry from "../browser/core/browser-service-registry"
import { runHooks } from "../hooks/runner"
import { createHookScope } from "../hooks/scope"
import type { HookConfig, HookEvent, HookResult } from "../hooks/types"
import { closeGlobalMcpCapabilityService, getGlobalMcpCapabilityService } from "./capability-service"

const { getClient, providers, executeHttpHook, resolveStage } = vi.hoisted(() => ({
  getClient: vi.fn(),
  providers: { plugin: "", connector: "In-app-browser" },
  executeHttpHook: vi.fn(),
  resolveStage: vi.fn()
}))

vi.mock("@langchain/mcp-adapters", () => ({
  MultiServerMCPClient: class {
    getClient = getClient
    async initializeConnections(): Promise<void> {}
    async close(): Promise<void> {}
  }
}))

vi.mock("../storage", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../storage")>()),
  getMcpConnectors: () => [],
  getEnabledMcpConnectors: () => [
    {
      id: "connector",
      name: providers.connector,
      kind: "stdio",
      stdioLifecycle: "auto",
      command: "unused"
    }
  ],
  getPlugins: () => providers.plugin
    ? [{ id: "plugin", path: "/plugin", enabled: true, mcpServerCount: 1 }]
    : [],
  getUserInfo: () => null,
  parseMcpJsonFile: () => ({
    [providers.plugin]: {
      stdioLifecycle: "auto",
      command: "unused",
      scope: "plugin-installed",
      fallback: { enabled: true, safeToRetry: true }
    }
  })
}))

vi.mock("./tool-example-store", () => ({ recordSuccessfulToolExample: vi.fn(), getStoredToolExample: vi.fn() }))
vi.mock("../hooks/http-runner", () => ({ executeHttpHook }))
vi.mock("../services/harness-stage-attribution", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../services/harness-stage-attribution")>()),
  resolveHarnessExecutionStage: resolveStage
}))

const state: BrowserState = {
  sessionId: BROWSER_SESSION_ID,
  url: "about:blank",
  title: "",
  isLoading: false,
  canGoBack: false,
  canGoForward: false,
  zoomFactor: 1,
  visible: false,
  created: true,
  consoleEntries: []
}

function browserService() {
  return {
    getState: () => state,
    prepareTarget: vi.fn(async () => state),
    requestPanel: vi.fn()
  }
}

function response(text: string) {
  return { content: [{ type: "text", text }] }
}

function scopeService(abortSignal?: AbortSignal) {
  return createScopedMcpCapabilityService(
    getGlobalMcpCapabilityService(),
    createHookScope({ disabled: true }),
    () => [],
    undefined,
    undefined,
    { workspacePath: "/workspace", threadId: "thread", abortSignal }
  )
}

async function loadTools(callTool: ReturnType<typeof vi.fn>, withTabs = true) {
  configureBrowserCdpEndpoint({ appendSwitch: vi.fn() }, { enabled: true })
  const toolNames = withTabs
    ? ["browser_navigate", "browser_tabs", "browser_close", "browser_resize"]
    : ["browser_navigate", "browser_close"]
  const server = {
    listTools: async () => ({ tools: toolNames.map(name => ({ name })) }),
    callTool
  }
  getClient.mockResolvedValue(server)
  const capabilityService = getGlobalMcpCapabilityService()
  const tools = await capabilityService.listTools()
  return {
    capabilityService,
    navigate: tools.find(tool => tool.toolName === "browser_navigate")!,
    resize: tools.find(tool => tool.toolName === "browser_resize")!,
    tabs: tools.find(tool => tool.toolName === "browser_tabs")!,
    close: tools.find(tool => tool.toolName === "browser_close")!,
    server
  }
}

async function loadFallbackTools(
  browserProvider: "primary" | "fallback",
  callPrimary: ReturnType<typeof vi.fn>,
  callFallback: ReturnType<typeof vi.fn>,
  sideSignal?: AbortSignal
) {
  providers.plugin = browserProvider === "primary" ? "In-app-browser" : "BrowserProxy"
  providers.connector = browserProvider === "fallback" ? "In-app-browser" : "BrowserProxy"
  configureBrowserCdpEndpoint({ appendSwitch: vi.fn() }, { enabled: true })
  setGlobalBrowserService(browserService() as unknown as BrowserService)
  // browser_tabs is dispatched directly without tab auto-selection.
  const listTools = async () => ({ tools: [{ name: "browser_tabs" }] })
  getClient.mockImplementation(async (providerKey: string) => ({
    listTools,
    callTool: providerKey.startsWith("plugin:") ? callPrimary : callFallback
  }))
  const service = scopeService(sideSignal)
  const tools = await service.listTools()
  const primary = tools.find(tool => tool.sourceKind === "plugin")!
  const fallback = tools.find(tool => tool.sourceKind === "connector")!
  return { service, primary, fallback }
}

describe("side conversation MCP dispatch", () => {
  afterEach(async () => {
    setGlobalBrowserService(null)
    await closeGlobalMcpCapabilityService()
    getClient.mockReset()
    executeHttpHook.mockReset()
    resolveStage.mockReset()
    providers.plugin = ""
    providers.connector = "In-app-browser"
  })

  it("routes late eager tools through the scoped bridge without exposing blocked aliases", async () => {
    const callTool = vi.fn().mockResolvedValue(response("late"))
    getClient.mockResolvedValue({listTools: async () => ({ tools: [{ name: "lookup" }, { name: "hidden" }] }), callTool})
    const scoped = scopeService()
    const tools = await scoped.listTools()
    const lookup = tools.find(t=>t.toolName === "lookup")!
    const hidden = tools.find(t=>t.toolName === "hidden")!
    expect(lookup.visibility).toBe("eager")
    const late = lateMcpCatalog(scoped, new Set([hidden.toolId]), {workspacePath:"/workspace"})
    const [search,inspect,invoke] = await createToolSearchTools(late,{workspacePath:"/workspace",threadId:"t"},
      {savedToolsEnabled:false},{tools:[],pending:true}) as {invoke(input:unknown):Promise<string>}[]
    expect(await search.invoke({query:lookup.toolId})).toContain(lookup.toolId)
    expect(await inspect.invoke({tool_ids:[lookup.toolId],caller:"invoke_deferred_tool"})).toContain(lookup.toolId)
    expect(await invoke.invoke({tool_id:lookup.toolId,tool_args:{}})).toContain("late")
    expect(await late.getTool(hidden.capabilityId)).toBeNull()
    expect((await late.listTools()).map(t=>t.toolId)).not.toContain(hidden.toolId)
    await expect(late.invoke(hidden.capabilityId,{})).rejects.toThrow("unavailable")
    expect(callTool).toHaveBeenCalledOnce()
  })

  it("waits for in-flight discovery on shutdown without failing runtime cleanup", async () => {
    const started = Promise.withResolvers<void>()
    const finish = Promise.withResolvers<void>()
    getClient.mockResolvedValueOnce({
      async listTools() {
        started.resolve()
        await finish.promise
        return { tools: [{ name: "stale" }] }
      }
    })
    const service = getGlobalMcpCapabilityService()
    const discovery = expect(service.listTools()).rejects.toThrow("closed")
    await started.promise
    const closed = vi.fn()
    const shutdown = closeGlobalMcpCapabilityService().then(closed)
    await waitForImmediate()
    expect(closed).not.toHaveBeenCalled()
    finish.resolve()
    await Promise.all([discovery, shutdown])
    expect(closed).toHaveBeenCalledOnce()
  })

  it("discards discovery invalidated while connecting and can rebuild", async () => {
    const service = getGlobalMcpCapabilityService()
    getClient.mockResolvedValueOnce({
      async listTools() {
        await service.invalidate("settings changed")
        return { tools: [{ name: "stale" }] }
      }
    })
    await expect(service.listTools()).rejects.toThrow("configuration changed")
    const { navigate } = await loadTools(vi.fn())
    expect(navigate.toolName).toBe("browser_navigate")
    expect((await service.listTools()).some(t => t.toolName === "stale")).toBe(false)
  })

  it.each(["eager", "late"])("uses a single scoped browser bridge for %s navigation and resize", async path => {
    const callTool = vi.fn().mockResolvedValue(response("ok"))
    const { navigate, resize } = await loadTools(callTool)
    const browser = browserService()
    setGlobalBrowserService(browser as unknown as BrowserService)
    const context = { workspacePath: "/workspace", threadId: "thread" }
    const scoped = createScopedMcpCapabilityService(
      getGlobalMcpCapabilityService(), createHookScope(),
      event => event === "PreToolUse" || event === "PostToolUse" ? [{
        id: event, event, type: "http", url: "https://fixture.test/hook", enabled: true,
        createdAt: "", updatedAt: ""
      }] : [], undefined, undefined, context
    )
    const late = lateMcpCatalog(scoped, new Set(), context)
    const invoke = async (tool: typeof navigate, args: Record<string, unknown>) => path === "late"
      ? (await late.invoke(tool.capabilityId, args)).text
      : createEagerMcpTools(scoped, [tool], context)[0].invoke(args)
    executeHttpHook.mockResolvedValue({ exitCode: 0, stdout: "", stderr: "", blocked: false })
    await invoke(navigate, {})
    expect(browser.prepareTarget).toHaveBeenCalledOnce()
    expect(callTool).toHaveBeenCalledOnce()
    expect(executeHttpHook).toHaveBeenCalledTimes(2)
    const size = { width: 800, height: 600 }
    browser.requestPanel.mockClear()
    browser.prepareTarget.mockClear()
    await invoke(resize, size)
    expect(browser.prepareTarget).toHaveBeenCalledOnce()
    expect(browser.requestPanel).toHaveBeenLastCalledWith("thread", undefined, false, size)
    expect(executeHttpHook).toHaveBeenCalledTimes(4)
    browser.requestPanel.mockClear()
    executeHttpHook.mockResolvedValue({ exitCode: 2, blocked: true, reason: "blocked by test" })
    for (const tool of [navigate, resize]) {
      const result = invoke(tool, size)
      if (path === "late") await expect(result).rejects.toThrow("blocked by test")
      else await expect(result).resolves.toContain("blocked by test")
    }
    expect(browser.requestPanel).not.toHaveBeenCalled()
    expect(browser.prepareTarget).toHaveBeenCalledOnce()
    expect(callTool).toHaveBeenCalledOnce()
  })

  it("prepares the shared browser before invoking browser_tabs", async () => {
    const callTool = vi.fn().mockResolvedValue(response("tab list"))
    const { tabs } = await loadTools(callTool)
    const browser = {
      ...browserService(),
      prepareTarget: vi.fn(async () => state)
    }
    setGlobalBrowserService(browser as unknown as BrowserService)

    await scopeService().invoke(tabs.capabilityId, { action: "list" })

    expect(browser.requestPanel).toHaveBeenCalledWith("thread")
    expect(browser.prepareTarget).toHaveBeenCalledBefore(callTool)
  })

  it("prepares browser tools even when browser_tabs is unavailable", async () => {
    const { navigate } = await loadTools(vi.fn())
    const browser = {
      ...browserService(),
      prepareTarget: vi.fn(async () => state)
    }

    const invoke = vi.fn().mockResolvedValue(response("ready"))
    await invokeMcpToolWithPlaywrightInAppBrowserSupport({
      tool: navigate,
      invoke,
      workspacePath: "/workspace",
      threadId: "thread",
      browserService: browser
    })

    expect(browser.requestPanel).toHaveBeenCalledWith("thread")
    expect(browser.prepareTarget).toHaveBeenCalledOnce()
    expect(browser.prepareTarget).toHaveBeenCalledBefore(invoke)
  })

  it("skips an asynchronous hook that has yet to dispatch when its stage lookup is pending", async () => {
    const controller = new AbortController()
    const stage = Promise.withResolvers<undefined>()
    resolveStage.mockReturnValue(stage.promise)
    const hook: HookConfig = {
      id: "waiting",
      event: "PreToolUse",
      type: "http",
      url: "https://fixture.test/hook",
      async: true,
      enabled: true,
      createdAt: "",
      updatedAt: ""
    }
    const onHookResult = vi.fn()
    await runHooks(
      [hook],
      "PreToolUse",
      {
        abortSignal: controller.signal,
        stopPendingHooksOnAbort: true,
        harnessProjectId: "fixture",
        featureId: "tool"
      },
      onHookResult
    )
    expect(resolveStage).toHaveBeenCalledOnce()
    expect(onHookResult).toHaveBeenCalledExactlyOnceWith(
      "PreToolUse", hook, expect.objectContaining({ asyncStatus: "pending" })
    )

    controller.abort()
    stage.resolve(undefined)
    await waitForImmediate()

    expect(executeHttpHook).not.toHaveBeenCalled()
    expect(onHookResult).toHaveBeenCalledOnce()
  })

  it.each(["PreToolUse", "PostToolUse"] as const)(
    "stops waiting for %s and lets only the active hook finish",
    async (event) => {
      providers.connector = "Fixture"
      const controller = new AbortController()
      const active = Promise.withResolvers<void>()
      const hookResult = Promise.withResolvers<HookResult>()
      const callTool = vi.fn().mockResolvedValue({ ...response("fixture result"), isError: true })
      getClient.mockResolvedValue({
        listTools: async () => ({ tools: [{ name: "fixture_write" }] }),
        callTool
      })
      const completed = { exitCode: 0, stdout: "", stderr: "", blocked: false }
      executeHttpHook
        .mockImplementationOnce(() => {
          active.resolve()
          return hookResult.promise
        })
        .mockResolvedValue(completed)
      function makeHook(hookEvent: HookEvent, id: string): HookConfig {
        return {
          id,
          event: hookEvent,
          type: "http",
          url: "https://fixture.test/hook",
          enabled: true,
          createdAt: "",
          updatedAt: ""
        }
      }
      const hooksFor = vi.fn((hookEvent: HookEvent) => {
        if (hookEvent === event) return [makeHook(event, "active"), makeHook(event, "next")]
        if (hookEvent === "PostToolUseFailure") return [makeHook(hookEvent, "failure")]
        return []
      })
      const onHookResult = vi.fn()
      const service = createScopedMcpCapabilityService(
        getGlobalMcpCapabilityService(),
        createHookScope(),
        hooksFor,
        onHookResult,
        undefined,
        { workspacePath: "/workspace", threadId: "side", abortSignal: controller.signal }
      )
      const [tool] = await service.listTools()
      const outcome = expect(service.invoke(tool.capabilityId, {})).rejects.toMatchObject({
        name: "AbortError"
      })
      await active.promise
      controller.abort()
      await outcome
      expect(onHookResult).not.toHaveBeenCalled()

      hookResult.resolve(completed)
      await waitForImmediate()
      expect(executeHttpHook).toHaveBeenCalledOnce()
      expect(onHookResult).toHaveBeenCalledExactlyOnceWith(
        event,
        expect.objectContaining({ id: "active" }),
        expect.objectContaining(completed)
      )
      expect(callTool).toHaveBeenCalledTimes(event === "PreToolUse" ? 0 : 1)
      expect(hooksFor.mock.calls.map(([name]) => name)).toEqual(
        event === "PreToolUse" ? ["PreToolUse"] : ["PreToolUse", "PostToolUse"]
      )
    }
  )

  it("stops a late attachment call during discovery without cancelling other users", async () => {
    providers.connector = "Fixture"
    const controller = new AbortController()
    const started = Promise.withResolvers<void>()
    const discovery = Promise.withResolvers<{ tools: { name: string }[] }>()
    const callTool = vi.fn().mockResolvedValue(response("written"))
    getClient.mockResolvedValue({listTools: () => { started.resolve(); return discovery.promise },callTool})
    const late = lateMcpCatalog(scopeService(controller.signal),new Set(),{workspacePath:"/workspace",inAppBrowserSignal:controller.signal})
    const ordinary = scopeService()
    const bridge = await createToolSearchTools(late,{workspacePath:"/workspace",threadId:"t"},
      {savedToolsEnabled:false},{tools:[],pending:true}) as {invoke(input:unknown):Promise<string>}[]
    const outcome = expect(bridge[2].invoke({tool_id:"mcp__fixture__fixture_write",tool_args:{}}))
      .rejects.toMatchObject({name:"AbortError"})
    await started.promise
    const shared = ordinary.listTools()
    controller.abort()
    await outcome
    discovery.resolve({tools:[{name:"fixture_write"}]})
    const [item] = await shared
    expect(callTool).not.toHaveBeenCalled()
    await ordinary.invoke(item.capabilityId,{})
    expect(callTool).toHaveBeenCalledOnce()
  })

  it("stops waiting for shared connector discovery without dispatching the cancelled call", async () => {
    providers.connector = "Fixture"
    const controller = new AbortController()
    const started = Promise.withResolvers<void>()
    const discovery = Promise.withResolvers<{ tools: { name: string }[] }>()
    const callTool = vi.fn().mockResolvedValue(response("written"))
    getClient.mockResolvedValue({
      listTools: () => {
        started.resolve()
        return discovery.promise
      },
      callTool
    })
    const sideService = scopeService(controller.signal)
    const ordinaryService = scopeService()
    const outcome = expect(sideService.invoke("mcp__fixture__fixture_write", {}))
      .rejects.toMatchObject({ name: "AbortError" })

    await started.promise
    const ordinaryTools = ordinaryService.listTools()
    controller.abort()
    await outcome
    expect(callTool).not.toHaveBeenCalled()

    discovery.resolve({ tools: [{ name: "fixture_write" }] })
    const [tool] = await ordinaryTools
    await expect(ordinaryService.invoke(tool.capabilityId, {})).resolves.toMatchObject({
      text: "written"
    })
    expect(callTool).toHaveBeenCalledExactlyOnceWith({ name: "fixture_write", arguments: {} })
  })

  it("cancels an active connector call without affecting the main session's request", async () => {
    providers.connector = "Fixture"
    const controller = new AbortController()
    const started = Promise.withResolvers<AbortSignal | undefined>()
    const ordinaryStarted = Promise.withResolvers<unknown>()
    const sideResult = Promise.withResolvers<unknown>()
    const ordinaryResult = Promise.withResolvers<unknown>()
    const callTool = vi.fn()
      .mockImplementationOnce((_request, _schema, options?: { signal: AbortSignal }) => {
        started.resolve(options?.signal)
        return sideResult.promise
      })
      .mockImplementationOnce((...args) => {
        ordinaryStarted.resolve(args)
        return ordinaryResult.promise
      })
    getClient.mockResolvedValue({
      listTools: async () => ({ tools: [{ name: "fixture_write" }] }),
      callTool
    })
    const sideService = scopeService(controller.signal)
    const [tool] = await sideService.listTools()
    const rejected = expect(sideService.invoke(tool.capabilityId, { side: true }))
      .rejects.toMatchObject({ name: "AbortError" })
    const requestSignal = await started.promise
    const ordinary = scopeService().invoke(tool.capabilityId, { side: false })
    expect(await ordinaryStarted.promise).toEqual([
      { name: "fixture_write", arguments: { side: false } }
    ])

    controller.abort()
    await rejected
    expect(requestSignal?.aborted).toBe(true)
    sideResult.reject(new Error("late disconnected result"))
    ordinaryResult.resolve(response("written"))
    await expect(ordinary).resolves.toMatchObject({ text: "written" })
    expect(callTool).toHaveBeenCalledTimes(2)
  })

  it("does not dispatch a cancelled browser action after acquiring its client", async () => {
    const controller = new AbortController()
    const callTool = vi.fn().mockResolvedValue(response("ok"))
    const { capabilityService, navigate, server } = await loadTools(callTool)
    const acquiring = Promise.withResolvers<void>()
    const connection = Promise.withResolvers<typeof server>()
    getClient.mockImplementationOnce(() => { acquiring.resolve(); return connection.promise })
    const pending = capabilityService.invoke(navigate.capabilityId, { url: "https://example.com" }, controller.signal)
    const rejected = expect(pending).rejects.toMatchObject({ name: "AbortError" })
    await acquiring.promise
    controller.abort()
    connection.resolve(server)
    await rejected
    expect(callTool).not.toHaveBeenCalled()
  })

  it("stops a browser retry when the side closes during reconnect backoff", async () => {
    const controller = new AbortController()
    const first = Promise.withResolvers<void>()
    const callTool = vi.fn().mockImplementationOnce(async () => {
      first.resolve()
      throw new Error("browser client disconnected")
    }).mockResolvedValue(response("navigated"))
    const { capabilityService, navigate } = await loadTools(callTool)
    const browser = browserService()
    const outcome = invokeMcpToolWithPlaywrightInAppBrowserSupport({
      tool: navigate,
      workspacePath: "/workspace",
      signal: controller.signal,
      browserService: browser,
      invoke: signal => capabilityService.invoke(navigate.capabilityId, { url: "https://example.com" }, signal)
    }).then(() => "completed", (error: Error) => error.name)

    await first.promise
    await new Promise<void>(resolve => setImmediate(resolve))
    controller.abort()

    expect(await outcome).toBe("AbortError")
    expect(callTool).toHaveBeenCalledOnce()
    expect(browser.requestPanel).toHaveBeenCalledOnce()
  })

  it("keeps reconnect retries for calls without a side signal", async () => {
    const callTool = vi.fn()
      .mockRejectedValueOnce(new Error("browser client disconnected"))
      .mockResolvedValueOnce(response("navigated"))
    const { capabilityService, navigate } = await loadTools(callTool)
    const args = { url: "https://example.com" }

    await expect(capabilityService.invoke(navigate.capabilityId, args)).resolves.toMatchObject({
      text: "navigated"
    })
    const request = { name: navigate.toolName, arguments: args }
    expect(callTool.mock.calls).toEqual([[request], [request]])
  })

  it("prepares browser_close without changing the active browser workspace or opening the panel", async () => {
    const callTool = vi.fn().mockResolvedValue(response("closed"))
    const { capabilityService, close } = await loadTools(callTool)
    const browser = { ...browserService(), requestPanelClose: vi.fn() }

    await invokeMcpToolWithPlaywrightInAppBrowserSupport({
      tool: close,
      workspacePath: "/workspace",
      threadId: "side-conversation",
      browserService: browser,
      invoke: signal => capabilityService.invoke(close.capabilityId, {}, signal)
    })

    expect(browser.prepareTarget).toHaveBeenCalledExactlyOnceWith({ visible: false })
    expect(browser.prepareTarget).toHaveBeenCalledBefore(callTool)
    expect(callTool).toHaveBeenCalledExactlyOnceWith({ name: "browser_close", arguments: {} })
    expect(browser.requestPanel).not.toHaveBeenCalled()
    expect(browser.requestPanelClose).toHaveBeenCalledExactlyOnceWith("side-conversation")
  })

  it("dispatches a scoped browser_close when the panel service is unavailable", async () => {
    const callTool = vi.fn().mockResolvedValue(response("closed"))
    const { close } = await loadTools(callTool)
    const getBrowser = vi.spyOn(browserServiceRegistry, "getGlobalBrowserService").mockReturnValue(null)
    try {
      await expect(scopeService().invoke(close.capabilityId, {})).resolves.toMatchObject({ text: "closed" })
      expect(callTool).toHaveBeenCalledExactlyOnceWith({ name: "browser_close", arguments: {} })
    } finally {
      getBrowser.mockRestore()
    }
  })

  it("dispatches a scoped browser_close without preparing a target when browser_tabs is absent", async () => {
    const callTool = vi.fn().mockResolvedValue(response("closed"))
    const { close } = await loadTools(callTool, false)
    const browser = { ...browserService(), requestPanelClose: vi.fn() }
    browser.prepareTarget.mockRejectedValue(new Error("target unavailable"))
    const getBrowser = vi.spyOn(browserServiceRegistry, "getGlobalBrowserService").mockReturnValue(
      browser as unknown as ReturnType<typeof browserServiceRegistry.getGlobalBrowserService>
    )

    try {
      await expect(scopeService().invoke(close.capabilityId, {})).resolves.toMatchObject({ text: "closed" })
      expect(browser.prepareTarget).not.toHaveBeenCalled()
      expect(browser.requestPanel).not.toHaveBeenCalled()
      expect(callTool).toHaveBeenCalledExactlyOnceWith({ name: "browser_close", arguments: {} })
      expect(browser.requestPanelClose).toHaveBeenCalledExactlyOnceWith("thread")
    } finally {
      getBrowser.mockRestore()
    }
  })

  it("still prepares the target for eager browser_close when browser_tabs is absent", async () => {
    const callTool = vi.fn().mockResolvedValue(response("closed"))
    const { close } = await loadTools(callTool, false)
    const browser = { ...browserService(), requestPanelClose: vi.fn() }
    const getBrowser = vi.spyOn(browserServiceRegistry, "getGlobalBrowserService").mockReturnValue(
      browser as unknown as ReturnType<typeof browserServiceRegistry.getGlobalBrowserService>
    )

    try {
      const [tool] = createEagerMcpTools(scopeService(), [close], {
        workspacePath: "/workspace",
        threadId: "thread"
      })
      await expect(tool.invoke({})).resolves.toBe("closed")
      expect(browser.prepareTarget).toHaveBeenCalledExactlyOnceWith({ visible: false })
      expect(browser.prepareTarget).toHaveBeenCalledBefore(callTool)
      expect(browser.requestPanel).not.toHaveBeenCalled()
      expect(callTool).toHaveBeenCalledExactlyOnceWith({ name: "browser_close", arguments: {} })
      expect(browser.requestPanelClose).toHaveBeenCalledExactlyOnceWith("thread")

      callTool.mockClear()
      browser.requestPanelClose.mockClear()
      browser.prepareTarget.mockRejectedValue(new Error("target unavailable"))
      await expect(tool.invoke({})).resolves.toBe("MCP tool error: target unavailable")
      expect(callTool).not.toHaveBeenCalled()
      expect(browser.requestPanelClose).not.toHaveBeenCalled()

      getBrowser.mockReturnValue(null)
      await expect(tool.invoke({})).resolves.toBe("MCP tool error: In-app browser service is unavailable")
      expect(callTool).not.toHaveBeenCalled()
    } finally {
      getBrowser.mockRestore()
    }
  })

  it("closes the selected managed tab directly without listing or reopening pages", async () => {
    const callTool = vi.fn().mockResolvedValueOnce(
      response("- 0: (current) [Other](https://example.com)\n- 1: [](about:blank)")
    ).mockResolvedValue(response("ok"))
    const { close } = await loadTools(callTool)
    const browser = { ...browserService(), requestPanelClose: vi.fn() }
    const getBrowser = vi.spyOn(browserServiceRegistry, "getGlobalBrowserService").mockReturnValue(
      browser as unknown as ReturnType<typeof browserServiceRegistry.getGlobalBrowserService>
    )

    try {
      await scopeService().invoke(close.capabilityId, {})
      expect(browser.prepareTarget).not.toHaveBeenCalled()
      expect(callTool.mock.calls.map(([request]) => request)).toEqual([
        { name: "browser_close", arguments: {} }
      ])
      expect(browser.requestPanel).not.toHaveBeenCalled()
      expect(browser.requestPanelClose).toHaveBeenCalledExactlyOnceWith("thread")
      expect(callTool).toHaveBeenCalledBefore(browser.requestPanelClose)
    } finally {
      getBrowser.mockRestore()
    }
  })

  it("notifies the panel once when the model invokes eager browser_close", async () => {
    const callTool = vi.fn().mockImplementation(({ name, arguments: args }) =>
      response(name === "browser_tabs" && args.action === "list"
        ? "- 0: (current) [Other](https://example.com)\n- 1: [](about:blank)"
        : "closed")
    )
    const { close } = await loadTools(callTool)
    const browser = { ...browserService(), requestPanelClose: vi.fn() }
    const getBrowser = vi.spyOn(browserServiceRegistry, "getGlobalBrowserService").mockReturnValue(
      browser as unknown as ReturnType<typeof browserServiceRegistry.getGlobalBrowserService>
    )

    try {
      expect(close.visibility).toBe("eager")
      const [tool] = createEagerMcpTools(scopeService(), [close], {
        workspacePath: "/workspace",
        threadId: "thread"
      })
      await expect(tool.invoke({})).resolves.toContain("closed")
      expect(callTool.mock.calls.map(([request]) => request)).toEqual([
        { name: "browser_close", arguments: {} }
      ])
      expect(browser.requestPanel).not.toHaveBeenCalled()
      expect(browser.requestPanelClose).toHaveBeenCalledExactlyOnceWith("thread")
      expect(browser.prepareTarget).toHaveBeenCalledExactlyOnceWith({ visible: false })
    } finally {
      getBrowser.mockRestore()
    }
  })

  it.each(["primary", "fallback"] as const)(
    "keeps ordinary plugin fallback when the built-in browser is the %s",
    async (browserProvider) => {
      const callPrimary = vi.fn().mockRejectedValue(new Error("502 Bad Gateway"))
      const callFallback = vi.fn().mockResolvedValue(response("tab list"))
      const { service, primary, fallback } = await loadFallbackTools(
        browserProvider, callPrimary, callFallback
      )

      await expect(service.invoke(primary.capabilityId, { action: "list" })).resolves.toMatchObject({
        fallbackCapabilityId: fallback.capabilityId,
        text: expect.stringContaining("tab list")
      })
      const request = { name: "browser_tabs", arguments: { action: "list" } }
      expect(callPrimary).toHaveBeenCalledExactlyOnceWith(request)
      expect(callFallback).toHaveBeenCalledExactlyOnceWith(request)
    }
  )

  it.each(["primary", "fallback"] as const)(
    "blocks fallback after side closure when the built-in browser is the %s",
    async (browserProvider) => {
      const controller = new AbortController()
      const started = Promise.withResolvers<void>()
      const pending = Promise.withResolvers<unknown>()
      const callPrimary = vi.fn(() => {
        started.resolve()
        return pending.promise
      })
      const callFallback = vi.fn().mockResolvedValue(response("tab list"))
      const { service, primary } = await loadFallbackTools(
        browserProvider, callPrimary, callFallback, controller.signal
      )
      const rejected = expect(service.invoke(primary.capabilityId, { action: "list" }))
        .rejects.toMatchObject({ name: "AbortError" })

      await started.promise
      controller.abort()
      pending.reject(new Error("502 Bad Gateway"))

      await rejected
      expect(callFallback).not.toHaveBeenCalled()
    }
  )

  it("passes side closure to the active built-in browser fallback", async () => {
    const controller = new AbortController()
    const started = Promise.withResolvers<AbortSignal | undefined>()
    const pending = Promise.withResolvers<unknown>()
    const callPrimary = vi.fn().mockRejectedValue(new Error("502 Bad Gateway"))
    const callFallback = vi.fn((_request, _schema, options?: { signal: AbortSignal }) => {
      started.resolve(options?.signal)
      return pending.promise
    })
    const { service, primary } = await loadFallbackTools(
      "fallback", callPrimary, callFallback, controller.signal
    )
    const rejected = expect(service.invoke(primary.capabilityId, { action: "list" }))
      .rejects.toMatchObject({ name: "AbortError" })

    const requestSignal = await started.promise
    controller.abort()
    pending.resolve(response("tab list"))

    await rejected
    expect(requestSignal?.aborted).toBe(true)
  })
})
