import { createWorkerMcpTools } from "./worker-tools"
import { initialMcpCatalog } from "./startup"
import {
  blockedToolNamesForAccess,
  registryAgentBlockedTools
} from "../agent/coordinator-worker-access"
import { createCodeExecTool } from "../agent/tools/code-exec-tool"
import { CodeExecBridge } from "../code-exec/bridge"
import { CodeExecEngine } from "../code-exec/engine"
import * as saved from "../code-exec/saved-tool-store"
import { createInvokeDeferredTool } from "../agent/tools/tool-search-tool"
import { afterEach, describe, expect, it, vi } from "vitest"
import { Client } from "@modelcontextprotocol/sdk/client/index.js"
import { withMcpRun, hasMcpRun, holdMcpRun } from "./run-activity"
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js"
import { setTimeout as delay } from "node:timers/promises"
import {
  createAgentToolGuardMiddleware,
  createScopedMcpCapabilityService,
  lateMcpCatalog,
  pinCheckpointer,
  wrapRuntimeToolErrors
} from "../agent/runtime"
import { HookHaltError } from "../hooks/halt"
import { FailureFuseHaltError } from "../agent/failure-fuse"
import { createToolSearchTools } from "../agent/tools/tool-search-tool"
import { createHookScope } from "../hooks/scope"
import { createBotMcpScope } from "../bots/mcp-scope"
import {
  getPreviewMcpCapabilityService,
  getObservedMcpSlot,
  getGlobalMcpCapabilityService,
  closeGlobalMcpCapabilityService
} from "./capability-service"
import type { McpConnectorConfig, PluginMcpServerConfig } from "../types"
import type { StdioLifecycleSetting } from "./connector-kind"
import { parseMcpImportConfig } from "./config-import"
import * as python from "../plugins/python"

const settings = vi.hoisted(() => ({
  sources: [] as McpConnectorConfig[],
  pluginUpdatedAt: "2026-01-01T00:00:00Z",
  plugin: undefined as PluginMcpServerConfig | undefined
}))

vi.mock("../storage", async (original) => ({
  ...(await original<typeof import("../storage")>()),
  getMcpConnectors: () => settings.sources,
  getEnabledMcpConnectors: () => settings.sources.filter((c) => c.enabled),
  getPlugins: () =>
    settings.plugin
      ? [
          {
            id: "files",
            enabled: true,
            mcpServerCount: 1,
            path: ".",
            version: "1",
            updatedAt: settings.pluginUpdatedAt
          }
        ]
      : [],
  parseMcpJsonFile: () => ({ Indexer: settings.plugin }),
  getUserInfo: () => null
}))
vi.mock("./tool-example-store", () => ({
  recordSuccessfulToolExample: vi.fn(),
  getStoredToolExample: vi.fn()
}))

// Real pipe, SDK handshake, pagination and child lifetime. No install, disk or network.
const server = String.raw`
let calls = 0
if (process.env.IGNORE_EOF) setInterval(() => {}, 1000)
require("node:readline").createInterface({ input: process.stdin }).on("line", line => {
  const {method,id,params} = JSON.parse(line)
  function reply(result) { console.log(JSON.stringify({jsonrpc:"2.0",id,result})) }
  if(method === "initialize") setTimeout(() => reply({
    protocolVersion:params.protocolVersion, capabilities:{tools:{}},
    serverInfo:{name:"mock",version:"1"}
  }),Number(process.env.INIT_MS||0))
  if(method === "tools/list") reply(process.env.EMPTY ? {tools:[]} : {
    tools:[{name:params?.cursor?"second":"first",inputSchema:{type:"object",properties:{}}}],
    nextCursor:params?.cursor?undefined:"two"
  })
  if(method === "tools/call") {
    if(params.arguments.crash) process.exit(3)
    if(process.env.FAIL) {
      console.log(JSON.stringify({jsonrpc:"2.0",id,error:{code:-32000,message:"ECONNRESET"}}))
      return
    }
    if(params.arguments.mixed) {
      reply({content:[{type:"text",text:"summary"}],structuredContent:{rows:[2,3],other:"hidden"}})
      return
    }
    if(params.arguments.media) {
      reply({content:[{type:"text",text:"preview"},{type:"image",data:"aW1hZ2U=",mimeType:"image/png"}]})
      return
    }
    const text = process.env.LABEL+":"+process.pid+":"+ ++calls
    setTimeout(() => reply({content:[{type:"text",text}]}),params.arguments.delay||0)
  }
})
`

function add(id: string, policy: StdioLifecycleSetting | undefined, name = id) {
  const source: McpConnectorConfig = {
    id,
    name,
    kind: "stdio",
    enabled: true,
    stdioLifecycle: policy,
    command: process.execPath,
    args: ["-e", server],
    env: { LABEL: id },
    createdAt: "",
    updatedAt: ""
  }
  settings.sources.push(source)
  return source
}

function scope(
  base = getGlobalMcpCapabilityService(),
  hooks = createHookScope({ disabled: true })
) {
  return createScopedMcpCapabilityService(base, hooks, () => [], undefined, undefined, {
    workspacePath: ".",
    threadId: "test"
  })
}

afterEach(async () => {
  vi.useRealTimers()
  await closeGlobalMcpCapabilityService()
  vi.restoreAllMocks()
  settings.sources = []
  settings.plugin = undefined
  settings.pluginUpdatedAt = "2026-01-01T00:00:00Z"
})

describe("stdio lifecycle", () => {
  it("preserves a restricted attachment worker while a disabled stdio process exits", async () => {
    const slow = add("slow", "on-demand")
    slow.env!.IGNORE_EOF = "1"
    add("tickets", undefined)
    await scope().invoke("mcp__slow__first", {})
    slow.enabled = false
    const disabling = getGlobalMcpCapabilityService().invalidate("mcp:setEnabled")
    try {
      const service = scope()
      expect(await initialMcpCatalog(service)).toBeUndefined()
      const workers = createWorkerMcpTools(service, registryAgentBlockedTools([], "none"))
      expect(workers).toHaveLength(1)
      expect(await workers[0].invoke({})).toContain("mcp__tickets__first")
    } finally {
      await disabling
    }
  })

  it.each(["ready", "replaced"] as const)(
    "binds a restricted worker during slow attachment discovery and checks identity (%s)",
    async (outcome) => {
      add("slow", "auto").env!.INIT_MS = "750"
      const direct = add("tickets", undefined)
      add("lazy", "on-demand")
      const service = scope()
      const start = vi.spyOn(StdioClientTransport.prototype, "start")
      expect(await initialMcpCatalog(service)).toBeUndefined()
      expect(service.deferredProviders!()).toEqual([])
      const blocked = registryAgentBlockedTools(["search_tool", "mcp__second"], "full")
      const workers = createWorkerMcpTools(service, blocked)
      expect(workers.map((tool) => tool.name)).toEqual([expect.stringMatching(/^mcp_server_tickets_/)])
      expect(createWorkerMcpTools(service, new Set())).toEqual([])
      expect(createWorkerMcpTools(service, registryAgentBlockedTools([], "read_only"))).toHaveLength(1)
      expect(start).toHaveBeenCalledOnce()
      if (outcome === "replaced") {
        direct.env = { LABEL: "replacement" }
        settings.sources[0].enabled = false
        await getGlobalMcpCapabilityService().invalidate("mcp:update")
        await expect(workers[0].invoke({})).rejects.toThrow()
        expect(start).toHaveBeenCalledOnce()
        return
      }
      const list = await workers[0].invoke({})
      expect(list).toContain("mcp__tickets__first")
      expect(list).not.toContain("mcp__tickets__second")
      expect(await workers[0].invoke({ tool_id: "mcp__tickets__first" })).toContain("tickets:")
      expect(start).toHaveBeenCalledTimes(2)
    }
  )

  it("isolates a failed interpreter check and retries without falling back to system Python", async () => {
    vi.spyOn(python, "pluginPythonMode").mockReturnValue("builtin")
    const runtime = vi.spyOn(python, "builtinPython")
      .mockRejectedValueOnce(new Error("missing runtime"))
      .mockResolvedValue({ python: process.execPath, vendor: ".", extra: "." })
    const start = vi.spyOn(StdioClientTransport.prototype, "start")
    add("other", undefined)
    settings.plugin = {
      command: "python", args: ["-e", server], env: { LABEL: "plugin" }, scope: "plugin-installed"
    }
    const service = scope()
    await expect(service.getTool("mcp__indexer__first")).rejects.toThrow("missing runtime")
    expect(start).not.toHaveBeenCalled()
    expect((await service.invoke("mcp__other__first", {})).text).toContain("other:")
    expect((await service.invoke("mcp__indexer__first", {})).text).toContain("plugin:")
    expect(runtime).toHaveBeenCalledTimes(2)
  })

  it("keeps scoped cold search and exact calls available after attachment startup times out", async () => {
    const start = vi.spyOn(StdioClientTransport.prototype, "start")
    add("tickets", undefined)
    add("other", undefined)
    const context = { workspacePath: ".", threadId: "test" }
    const late = lateMcpCatalog(scope(), new Set(["mcp__second"]), context)
    const [search, , invoke] = (await createToolSearchTools(
      late, context, { savedToolsEnabled: false }, { tools: [], pending: true }
    )) as { invoke(input: unknown): Promise<string> }[]
    expect(await search.invoke({ query: "ordinary" })).toContain("provider:tickets")
    expect(start).not.toHaveBeenCalled()
    const result = await search.invoke({ query: "provider:tickets" })
    expect(result).toContain("mcp__tickets__first")
    expect(result).not.toContain("mcp__tickets__second")
    expect(start).toHaveBeenCalledOnce()
    expect(await invoke.invoke({ tool_id: "mcp__other__first", tool_args: {} })).toContain("other:")
    expect(start).toHaveBeenCalledTimes(2)
    await expect(late.invoke("mcp__other__second", {})).rejects.toThrow("unavailable")
  })

  it.each(["auto", "on-demand"] as const)(
    "resolves the plugin interpreter and root at connection time for %s",
    async (stdioLifecycle) => {
      vi.spyOn(python, "pluginPythonMode").mockReturnValue("builtin")
      const runtime = vi.spyOn(python, "builtinPython").mockResolvedValue({
        python: process.execPath, vendor: ".", extra: "."
      })
      settings.plugin = {
        command: "python3",
        args: ["-e", server],
        env: { LABEL: "root=${CLAUDE_PLUGIN_ROOT}" },
        scope: "plugin-installed",
        stdioLifecycle
      }
      const service = scope()
      await service.listTools()
      if (stdioLifecycle === "on-demand") {
        expect(runtime).not.toHaveBeenCalled()
        await service.discoverProvider!("plugin:files/Indexer")
      }
      const [first] = await service.listTools()
      expect((await service.invoke(first.toolId, {})).text).toContain("root=.:")
      expect(runtime).toHaveBeenCalledOnce()
    }
  )

  it("never spawns a disabled plugin after deferred interpreter validation", async () => {
    const start = vi.spyOn(StdioClientTransport.prototype, "start")
    const pending = Promise.withResolvers<python.PluginPython>()
    vi.spyOn(python, "pluginPythonMode").mockReturnValue("builtin")
    const runtime = vi.spyOn(python, "builtinPython").mockReturnValue(pending.promise)
    settings.plugin = { command: "python", args: ["-e", server], scope: "plugin-installed" }
    const service = getGlobalMcpCapabilityService()
    await service.listTools()
    const lookup = expect(service.discoverProvider!("plugin:files/Indexer")).rejects.toThrow(
      "disabled or reconfigured"
    )
    await vi.waitFor(() => expect(runtime).toHaveBeenCalledOnce())
    settings.plugin = undefined
    await service.invalidate("plugin:disable")
    pending.resolve({ python: process.execPath, vendor: ".", extra: "." })
    await lookup
    expect(start).not.toHaveBeenCalled()
  })

  it("rechecks the Bot connector grant for cold discovery, cached tools and reconnect", async () => {
    add("one", "idle-5m")
    const start = vi.spyOn(StdioClientTransport.prototype, "start")
    let ids: string[] = []
    const bot = scope(createBotMcpScope(getGlobalMcpCapabilityService(), "execution", () => ids))
    await bot.listTools()
    expect(bot.deferredProviders!()).toEqual([])
    await expect(bot.discoverProvider!("one")).rejects.toThrow()
    expect(start).not.toHaveBeenCalled()
    ids = ["one"]
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] })
    await bot.discoverProvider!("one")
    const [tool] = await bot.listTools()
    ids = []
    expect(await bot.listTools()).toEqual([])
    ids = ["one"]
    expect(await bot.listTools()).toHaveLength(2)
    vi.advanceTimersByTime(300000)
    vi.useRealTimers()
    vi.spyOn(Client.prototype, "listTools").mockImplementationOnce(async () => {
      ids = []
      return { tools: [{ name: tool.toolName, inputSchema: { type: "object", properties: {} } }] }
    })
    const dispatch = vi.spyOn(Client.prototype, "callTool")
    await expect(bot.invoke(tool.toolId, {})).rejects.toThrow("未获准")
    expect(start).toHaveBeenCalledTimes(2)
    expect(dispatch).not.toHaveBeenCalled()
  })

  it("keeps plugin scope independent of an empty Bot connector allowlist", async () => {
    add("blocked", "on-demand")
    settings.plugin = {
      command: process.execPath,
      args: ["-e", server],
      scope: "plugin-installed",
      stdioLifecycle: "on-demand"
    }
    const bot = scope(createBotMcpScope(getGlobalMcpCapabilityService(), "execution", () => []))
    await bot.listTools()
    expect(bot.deferredProviders!().map((p) => p.providerKey)).toEqual(["plugin:files/Indexer"])
    await bot.discoverProvider!("plugin:files/Indexer")
    expect((await bot.listTools()).map((t) => t.sourceKind)).toEqual(["plugin", "plugin"])
  })

  it("keeps a cold search bridge and only starts the selected server, even with duplicate names", async () => {
    const start = vi.spyOn(StdioClientTransport.prototype, "start")
    add("a", "idle-5m", "Chrome DevTools").aliasSlot = 1
    add("b", "idle-10m", "Chrome DevTools").aliasSlot = 2
    const service = scope()
    const bridge = (await createToolSearchTools(
      service,
      { workspacePath: "." },
      { savedToolsEnabled: false }
    )) as {
      name: string
      invoke(input: unknown): Promise<string>
      description: string
    }[]
    const [search, inspect, invoke] = bridge
    expect(search.description).toContain("provider:chromeDevTools_2")
    expect(await service.listTools()).toEqual([])
    await search.invoke({ query: "ordinary file analysis" })
    expect(start).not.toHaveBeenCalled()
    const query = "provider:chromeDevTools_2"
    const [result] = await Promise.all([search.invoke({ query }), search.invoke({ query })])
    expect(start).toHaveBeenCalledTimes(1)
    const tools = JSON.parse(result).tools
    expect(tools).toHaveLength(2)
    const limited = JSON.parse(await search.invoke({ query, max_results: 1 }))
    expect(limited.tools).toHaveLength(1)
    expect(limited.total).toBe(2)
    const id = tools[1].tool_id
    expect(await inspect.invoke({ tool_ids: [id] })).toContain(id)
    expect(await invoke.invoke({ tool_id: id, tool_args: {} })).toContain("b:")
    await search.invoke({ query: "provider:chromeDevTools" })
    expect(start).toHaveBeenCalledTimes(2)
    expect((await service.invoke(id, {})).text).toMatch(/^b:/)
  })

  it.each([
    ["idle-5m", 5],
    ["idle-10m", 10],
    [undefined, 10]
  ] as const)("retains metadata and reopens after %s", async (policy, mins) => {
    const source = add("test", policy)
    if (!policy) source.stdioReconnectSafe = true
    const service = scope()
    await service.listTools()
    const start = vi.spyOn(StdioClientTransport.prototype, "start")
    const close = vi.spyOn(StdioClientTransport.prototype, "close")
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] })
    await service.discoverProvider!("test")
    const tool = (await service.listTools())[0]
    const first = await service.invoke(tool.toolId, {})
    const pid = Number(first.text.split(":")[1])
    vi.advanceTimersByTime(mins * 60_000 - 1)
    expect(close).not.toHaveBeenCalled()
    await getGlobalMcpCapabilityService().listTools()
    vi.advanceTimersByTime(1)
    expect(close).toHaveBeenCalledTimes(1)
    await close.mock.results[0].value
    expect(() => process.kill(pid, 0)).toThrow()
    expect((await scope().listTools())[0].toolId).toBe(tool.toolId)
    expect(start).toHaveBeenCalledTimes(1)
    for (let i = 0; i < 3; i++) {
      const [a, b] = await Promise.all([
        service.invoke(tool.toolId, {}),
        scope().invoke(tool.toolId, {})
      ])
      expect(a.text.split(":")[1]).toBe(b.text.split(":")[1])
      expect(start).toHaveBeenCalledTimes(i + 2)
      vi.advanceTimersByTime(mins * 60_000)
      await close.mock.results[i + 1].value
    }
  })

  it("upgrades missing policies without starting processes for chat, then resolves one exact ID", async () => {
    const start = vi.spyOn(StdioClientTransport.prototype, "start")
    const browser = add("browser", undefined, "Chrome DevTools")
    delete browser.kind
    add("other", undefined).lazyLoad = true
    settings.plugin = {
      command: process.execPath,
      args: ["-e", server],
      stdioLifecycle: "on-demand"
    }
    const service = scope()
    const [search, inspect, invoke] = (await createToolSearchTools(
      service,
      { workspacePath: "." },
      { savedToolsEnabled: false }
    )) as { invoke(input: unknown): Promise<string> }[]
    expect(await service.listTools()).toEqual([])
    const generic = await search.invoke({ query: "ordinary file analysis" })
    expect(generic).toContain("provider:chromeDevTools")
    expect(generic).not.toContain("indexer")
    expect(await service.getTool("mcp__indexer__first")).toBeNull()
    expect(start).not.toHaveBeenCalled()
    const id = "mcp__chromeDevTools__first"
    expect(await search.invoke({ query: id })).toContain(id)
    expect(await inspect.invoke({ tool_ids: [id] })).toContain(id)
    const result = await invoke.invoke({ tool_id: id, tool_args: {} })
    expect(result).toContain("browser:")
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] })
    const before = await service.invoke(id, {})
    vi.advanceTimersByTime(60 * 60_000)
    expect((await scope().invoke(id, {})).text.split(":")[1]).toBe(before.text.split(":")[1])
    expect(start).toHaveBeenCalledTimes(1)
    const hooks = createHookScope({ disabled: false })
    hooks.activatePlugin("files")
    expect(
      await scope(getGlobalMcpCapabilityService(), hooks).getTool("mcp__indexer__first")
    ).toBeTruthy()
    expect(start).toHaveBeenCalledTimes(2)
    expect(await service.getTool("mcp__indexer__first")).toBeNull()
  })

  it("restores cold direct providers for a role with invoke but no search", async () => {
    const start = vi.spyOn(StdioClientTransport.prototype, "start")
    const tickets = add("tickets", undefined)
    add("weather", undefined)
    add("lazy", undefined).lazyLoad = true
    add("explicit", "on-demand")
    const service = scope()
    await service.listTools()
    const blocked = registryAgentBlockedTools(["search_tool", "inspect_tool", "mcp__first"], "full")
    expect(blocked.has("invoke_deferred_tool")).toBe(false)
    const workers = createWorkerMcpTools(service, blocked)
    expect(workers).toHaveLength(2)
    const entry = workers.find((t) => t.name.startsWith("mcp_server_tickets_"))!
    expect(createWorkerMcpTools(service, new Set([...blocked, entry.name]))).toHaveLength(1)
    for (const id of ["{}", "list_tools", "mcp__weather__second", "saved_script"]) {
      await expect(entry.invoke({ tool_id: id })).rejects.toThrow("omit tool_id and tool_args")
    }
    expect(start).not.toHaveBeenCalled()
    const allowed = "mcp__tickets__second"
    const catalog = await entry.invoke({})
    expect(catalog).toContain(allowed)
    expect(catalog).not.toContain("mcp__tickets__first")
    await expect(entry.invoke({ tool_id: "mcp__tickets__first" })).rejects.toThrow(
      "omit tool_id and tool_args"
    )
    expect(await entry.invoke({ tool_id: allowed })).toMatch(/^tickets:\d+:1$/)
    tickets.enabled = false
    await getGlobalMcpCapabilityService().invalidate("mcp:update")
    await expect(entry.invoke({ tool_id: allowed })).rejects.toThrow()
    expect(start).toHaveBeenCalledTimes(1)
  })

  it("respects the host allowlist when search alone is missing", async () => {
    add("tickets", undefined)
    const service = scope()
    await service.listTools()
    const id = "mcp__tickets__second"
    const allowed = ["invoke_deferred_tool", "inspect_tool", id]
    expect(createWorkerMcpTools(service, new Set(), ["invoke_deferred_tool"])).toEqual([])
    const complete = [...allowed, "search_tool"]
    expect(createWorkerMcpTools(service, new Set(), complete)).toEqual([])
    expect(
      createWorkerMcpTools(service, new Set(["inspect_tool"]), complete).map((t) => t.name)
    ).toEqual([id])
    expect(createWorkerMcpTools(service, new Set([id]), allowed)).toEqual([])
    const entries = createWorkerMcpTools(service, new Set(), allowed)
    expect(entries.map((entry) => entry.name)).toEqual([id])
    expect(await entries[0].invoke({})).toContain("tickets:")
  })

  it("keeps direct-only access in constrained and registry workers without opening a script route", async () => {
    const start = vi.spyOn(StdioClientTransport.prototype, "start")
    const source = add("direct", undefined)
    add("other", undefined)
    add("lazy", undefined).lazyLoad = true
    add("explicit", "on-demand")
    settings.plugin = { command: process.execPath, args: ["-e", server] }
    const service = scope()
    await service.listTools()
    const denied = "mcp__direct__first"
    const allowed = "mcp__direct__second"
    expect(createWorkerMcpTools(service, new Set())).toEqual([])
    expect(createWorkerMcpTools(service, new Set(), ["read_file"])).toEqual([])
    expect(start).not.toHaveBeenCalled()
    for (const blocked of [
      blockedToolNamesForAccess({ workload: "read_only" }),
      blockedToolNamesForAccess({ workload: "verify" }),
      blockedToolNamesForAccess({ ownedFiles: ["f"] }),
      registryAgentBlockedTools(["search_tool"], "full"),
      registryAgentBlockedTools(["inspect_tool"], "full"),
      registryAgentBlockedTools([], "none"),
      registryAgentBlockedTools([], "read_only")
    ]) {
      blocked.add(denied)
      const workers = createWorkerMcpTools(service, blocked)
      expect(workers).toHaveLength(2)
      const direct = workers.find((t) => t.name.startsWith("mcp_server_direct_"))!
      for (const id of [denied, "mcp__other__first", "saved_script", "connector:direct:second"]) {
        await expect(direct.invoke({ tool_id: id })).rejects.toThrow()
      }
      const list = await direct.invoke({})
      expect(list).toContain(allowed)
      expect(list).not.toContain(denied)
      expect(await direct.invoke({ tool_id: allowed, tool_args: {} })).toContain("direct:")
    }
    const [exact] = createWorkerMcpTools(service, new Set(), [allowed])
    expect(exact.name).toBe(allowed)
    expect(await exact.invoke({})).toContain("direct:")
    const blocked = registryAgentBlockedTools(["mcp__first", "connector:direct:second"], "none")
    const direct = createWorkerMcpTools(service, blocked)[0]
    expect(await direct.invoke({})).toBe("[]")
    await expect(direct.invoke({ tool_id: allowed })).rejects.toThrow()
    expect(start).toHaveBeenCalledTimes(1)
    add("unrelated", undefined)
    await getGlobalMcpCapabilityService().invalidate("mcp:create")
    expect(await exact.invoke({})).toContain("direct:")
    expect(start).toHaveBeenCalledTimes(1)
    settings.sources.pop()
    source.lazyLoad = true
    await getGlobalMcpCapabilityService().invalidate("mcp:update")
    await expect(exact.invoke({})).rejects.toThrow()
    await service.listTools()
    expect(createWorkerMcpTools(service, blocked)).toHaveLength(1)
    expect(start).toHaveBeenCalledTimes(1)
  })

  it("never exposes Bot browser or lazy-only reader methods to restricted workers", async () => {
    add("browser", undefined, "Chrome DevTools")
    add("fetch", undefined, "Web Fetch")
    const base = getGlobalMcpCapabilityService()
    const denied = registryAgentBlockedTools([], "none")
    const communication = scope(createBotMcpScope(base, "communication", () => null))
    await communication.listTools()
    expect(createWorkerMcpTools(communication, denied)).toEqual([])
    const execution = scope(createBotMcpScope(base, "execution", () => null))
    await execution.listTools()
    const workers = createWorkerMcpTools(execution, denied)
    expect(workers).toHaveLength(1)
    expect(await workers[0].invoke({})).toBe("[]")
    await expect(workers[0].invoke({ tool_id: "mcp__webFetch__first" })).rejects.toThrow()
  })

  it("rejects a legacy short ID that could belong to a now unavailable provider", async () => {
    add("disabled", undefined, "English").enabled = false
    add("local", undefined, "文档")
    const service = scope()
    expect(await service.getTool("mcp__first")).toBeNull()
    expect((await service.invoke("mcp___local__first", {})).text).toContain("local:")
  })

  it("keeps native image blocks alongside text through the default deferred route", async () => {
    add("screen", undefined)
    const service = scope()
    const [, , invoke] = (await createToolSearchTools(
      service,
      { workspacePath: "." },
      { savedToolsEnabled: false }
    )) as { invoke(input: unknown): Promise<unknown> }[]
    const result = await invoke.invoke({
      type: "tool_call",
      id: "call",
      name: "invoke_deferred_tool",
      args: { tool_id: "mcp__screen__first", tool_args: { media: true } }
    })
    expect(result).toMatchObject({
      content: [
        { type: "text", text: "preview" },
        { type: "image", source_type: "base64", mime_type: "image/png", data: "aW1hZ2U=" }
      ]
    })
  })

  it("applies a registry agent's own denials through the shared bridge without affecting siblings", async () => {
    const id = "mcp__direct__first"
    add("direct", undefined)
    const service = scope()
    const guard = createAgentToolGuardMiddleware([id], "full")
    const guarded = guard.wrapToolCall as unknown as (
      request: unknown,
      next: () => Promise<unknown>
    ) => Promise<unknown>
    const request = { toolCall: { name: "invoke_deferred_tool", id: "t", args: { tool_id: id } } }
    const start = vi.spyOn(StdioClientTransport.prototype, "start")
    await expect(guarded(request, () => service.invoke(id, {}))).rejects.toThrow("unavailable")
    expect(start).not.toHaveBeenCalled()
    const first = await service.invoke(id, {})
    await Promise.all([
      expect(guarded(request, () => service.invoke(first.capabilityId, {}))).rejects.toThrow(
        "unavailable"
      ),
      expect(service.invoke(id, {})).resolves.toMatchObject({ capabilityId: first.capabilityId })
    ])
    expect((await service.listTools()).length).toBe(2)
  })

  it("retains the original summary and fallback notice with structured data unless projected", async () => {
    add("backup", undefined)
    settings.plugin = {
      command: process.execPath,
      args: ["-e", server],
      env: { FAIL: "1" },
      scope: "plugin-installed",
      fallback: { enabled: true, safeToRetry: true, to: "global" }
    }
    const bridge = (await createToolSearchTools(
      scope(),
      { workspacePath: "." },
      { savedToolsEnabled: false }
    )) as { name: string; invoke(input: unknown): Promise<string> }[]
    wrapRuntimeToolErrors(bridge)
    const input = { tool_id: "mcp__indexer__first", tool_args: { mixed: true } }
    const raw = JSON.parse(await bridge[2].invoke(input))
    expect(raw.data).toEqual({ rows: [2, 3], other: "hidden" })
    expect(raw.text).toContain("summary")
    expect(raw.text).toContain("[MCP fallback]")
    expect(raw.text).toContain("mcp__backup__first")
    const projected = JSON.parse(await bridge[2].invoke({ ...input, required_fields: ["rows"] }))
    expect(projected.data).toEqual({ rows: [2, 3] })
    expect(projected).not.toHaveProperty("text")
  })

  it.each(["single", "unsafe", "multiple", "blocked", "explicit", "bot-denied"])(
    "handles %s cold global fallback without broad startup",
    async (mode) => {
      const start = vi.spyOn(StdioClientTransport.prototype, "start")
      add("backup", mode === "explicit" ? "on-demand" : undefined)
      if (mode === "multiple") add("unrelated", undefined)
      settings.plugin = {
        command: process.execPath,
        args: ["-e", server],
        env: { FAIL: "1" },
        scope: "plugin-installed",
        fallback: { enabled: true, safeToRetry: mode !== "unsafe", to: "global" }
      }
      const base = getGlobalMcpCapabilityService()
      const service = createScopedMcpCapabilityService(
        mode === "bot-denied" ? createBotMcpScope(base, "execution", () => []) : base,
        createHookScope({ disabled: true }),
        () => [],
        undefined,
        undefined,
        {
          workspacePath: ".",
          threadId: "t",
          blockedTools: new Set(mode === "blocked" ? ["mcp__backup__first"] : [])
        }
      )
      await service.listTools()
      expect(start).not.toHaveBeenCalled()
      const result = service.invoke("mcp__indexer__first", {})
      if (mode === "single") {
        expect((await result).fallbackCapabilityId).toBe("connector:backup:first")
      } else {
        await expect(result).rejects.toThrow("ECONNRESET")
      }
      expect(start).toHaveBeenCalledTimes(mode === "single" ? 2 : 1)
    }
  )

  it.each([undefined, "plugin-active"] as const)(
    "keeps MCP-only plugin discovery, activation and previews for %s",
    async (pluginScope) => {
      const start = vi.spyOn(StdioClientTransport.prototype, "start")
      settings.plugin = {
        command: process.execPath,
        args: ["-e", server],
        env: { LABEL: "plugin" },
        scope: pluginScope
      }
      const hooks = createHookScope({ disabled: false })
      const service = scope(getGlobalMcpCapabilityService(), hooks)
      const bridge = (await createToolSearchTools(
        service,
        { workspacePath: "." },
        { savedToolsEnabled: false }
      )) as { name: string; invoke(input: unknown): Promise<string> }[]
      wrapRuntimeToolErrors(bridge)
      const [search, inspect, invoke] = bridge
      const id = "mcp__indexer__first"
      const workers = () =>
        createWorkerMcpTools(
          service,
          registryAgentBlockedTools([], "none"),
          undefined,
          hooks.activePluginIds
        )
      expect(await search.invoke({ query: "ordinary" })).toContain("provider:indexer")
      expect(workers()).toEqual([])
      expect(start).not.toHaveBeenCalled()
      expect(await search.invoke({ query: "provider:indexer" })).toContain(id)
      expect(await inspect.invoke({ tool_ids: [id] })).toContain(id)
      expect(hooks.activePluginIds.size).toBe(0)
      expect(workers()).toEqual([])
      expect(await invoke.invoke({ tool_id: id, tool_args: {} })).toContain("plugin:")
      expect(hooks.activePluginIds.has("files")).toBe(true)
      const [direct] = workers()
      expect(await direct.invoke({ tool_id: id })).toContain("plugin:")
      hooks.pruneActivations({
        keepPluginId: () => false,
        keepSkillName: () => false,
        keepSkillPath: () => false
      })
      await expect(direct.invoke({ tool_id: id })).rejects.toThrow("unavailable")
      expect(start).toHaveBeenCalledTimes(1)
      await closeGlobalMcpCapabilityService()
      expect((await getPreviewMcpCapabilityService().invoke(id, {})).text).toContain("plugin:")
      expect(start).toHaveBeenCalledTimes(2)
    }
  )

  it("propagates hook and failure fuse halts through both runtime wrapper layers", async () => {
    add("direct", undefined)
    const service = scope()
    const bridge = (await createToolSearchTools(
      service,
      { workspacePath: "." },
      { savedToolsEnabled: false }
    )) as { name: string; invoke(input: unknown): Promise<unknown> }[]
    wrapRuntimeToolErrors(bridge)
    const toolId = "mcp__direct__first"
    for (const error of [
      new HookHaltError({
        hookEvent: "PreToolUse",
        result: {
          exitCode: 0,
          stdout: "",
          stderr: "",
          blocked: true,
          continue: false,
          stopReason: "stop"
        },
        fallbackReason: "stop"
      }),
      new FailureFuseHaltError({
        action: "halt",
        fingerprint: "test",
        count: 3,
        threshold: 3,
        reason: "stop",
        toolName: toolId,
        lastError: "boom"
      })
    ]) {
      vi.spyOn(service, "invoke").mockRejectedValueOnce(error)
      await expect(
        bridge[2].invoke({
          type: "tool_call",
          name: "invoke_deferred_tool",
          id: "t",
          args: { tool_id: toolId, tool_args: {} }
        })
      ).rejects.toBe(error)
    }
  })

  it("keeps legacy eager/lazy connectors available and preserves their IDs", async () => {
    add("old", "auto", "Test")
    add("lazy", "auto").lazyLoad = true
    add("z", "on-demand", "Test")
    const service = scope()
    const before = await service.listTools()
    expect(before).toHaveLength(4)
    expect(before.filter((t) => t.visibility === "eager")).toHaveLength(2)
    await service.discoverProvider!("z")
    expect((await service.listTools()).filter((t) => !t.onDemand)).toEqual(before)
    const id = before.find((t) => t.providerKey === "old")!.toolId
    expect((await service.invoke(id, {})).text).toMatch(/^old:/)
  })

  it("cancels one waiting session without losing shared discovery, does not replay a crash", async () => {
    add("one", "on-demand").env!.INIT_MS = "150"
    const start = vi.spyOn(StdioClientTransport.prototype, "start")
    const first = scope(),
      second = scope()
    await Promise.all([first.listTools(), second.listTools()])
    const controller = new AbortController()
    const waiting = first.discoverProvider!("one", controller.signal)
    const other = second.discoverProvider!("one")
    await delay(20)
    controller.abort()
    await expect(waiting).rejects.toMatchObject({ name: "AbortError" })
    await other
    const id = (await second.listTools())[0].toolId
    await expect(second.invoke(id, { crash: true })).rejects.toThrow()
    expect(start).toHaveBeenCalledTimes(1)
    expect((await second.invoke(id, {})).text).toMatch(/^one:/)
    expect(start).toHaveBeenCalledTimes(2)
  })

  it("waits for SDK shutdown on handshake failure before retry and exit", async () => {
    const source = add("error", "on-demand")
    source.args = [
      "-e",
      `
      setInterval(() => {}, 1000)
      require("node:readline").createInterface({ input: process.stdin }).on("line", line => {
        const { id } = JSON.parse(line)
        console.log(JSON.stringify({ jsonrpc: "2.0", id, error: { code: -32603, message: "failed handshake" } }))
      })
    `
    ]
    const closed: number[] = []
    const close = StdioClientTransport.prototype.close
    vi.spyOn(StdioClientTransport.prototype, "close").mockImplementation(function (
      this: StdioClientTransport
    ) {
      if (this.pid) closed.push(this.pid)
      return close.call(this)
    })
    const service = scope()
    await service.listTools()
    await expect(service.discoverProvider!("error")).rejects.toThrow("failed handshake")
    expect(closed).toHaveLength(1)
    expect(() => process.kill(closed[0], 0)).toThrow()
    const retry = expect(service.discoverProvider!("error")).rejects.toThrow("failed handshake")
    await vi.waitFor(() => expect(closed).toHaveLength(2), { timeout: 3000 })
    await closeGlobalMcpCapabilityService()
    expect(() => process.kill(closed[1], 0)).toThrow()
    await retry
  }, 15000)

  it.each(["shutdown", "reopen"])(
    "awaits an overlapping disable before %s",
    async (action) => {
      const source = add("slow", "on-demand")
      source.env!.IGNORE_EOF = "1"
      const service = scope()
      const id = "mcp__slow__first"
      const pid = Number((await service.invoke(id, {})).text.split(":")[1])
      source.enabled = false
      const disabling = getGlobalMcpCapabilityService().invalidate("mcp:setEnabled")
      expect(() => process.kill(pid, 0)).not.toThrow()
      if (action === "shutdown") {
        const closing = closeGlobalMcpCapabilityService()
        await expect(getGlobalMcpCapabilityService().listTools()).rejects.toThrow("closed")
        await Promise.all([closing, closeGlobalMcpCapabilityService()])
      } else {
        source.enabled = true
        delete source.env!.IGNORE_EOF
        const next = await scope().invoke(id, {})
        expect(Number(next.text.split(":")[1])).not.toBe(pid)
      }
      expect(() => process.kill(pid, 0)).toThrow()
      await disabling
    },
    10000
  )

  it("retires a handshake on disable and refuses stale provider selection", async () => {
    add("one", "on-demand").env!.INIT_MS = "1000"
    const service = scope()
    await service.listTools()
    const start = vi.spyOn(StdioClientTransport.prototype, "start")
    const discovery = expect(service.discoverProvider!("one")).rejects.toThrow()
    await vi.waitFor(() => expect(start).toHaveBeenCalledTimes(1))
    settings.sources = []
    await getGlobalMcpCapabilityService().invalidate("disabled")
    await discovery
    await expect(service.discoverProvider!("one")).rejects.toThrow()
    expect(await scope().listTools()).toEqual([])
  })

  it("enforces Bot and plugin scope before starting, including warm catalogs", async () => {
    add("browser", "on-demand", "Chrome Browser")
    settings.plugin = {
      command: process.execPath,
      args: ["-e", server],
      stdioLifecycle: "on-demand"
    }
    const global = getGlobalMcpCapabilityService()
    const bot = scope(createBotMcpScope(global, "communication", () => null))
    const start = vi.spyOn(StdioClientTransport.prototype, "start")
    await bot.listTools()
    expect(bot.deferredProviders!()).toEqual([])
    await expect(bot.discoverProvider!("browser")).rejects.toThrow()
    await expect(bot.discoverProvider!("plugin:files/Indexer")).rejects.toThrow()
    expect(start).not.toHaveBeenCalled()
    const hooks = createHookScope({ disabled: false })
    hooks.activatePlugin("files")
    const active = scope(global, hooks)
    await active.listTools()
    await active.discoverProvider!("plugin:files/Indexer")
    const tool = (await active.listTools())[0]
    expect(await scope().listTools()).toEqual([])
    await expect(scope().invoke(tool.capabilityId, {})).rejects.toThrow()
    await expect(scope().getTool(tool.toolId)).resolves.toBeNull()
    const preview = getPreviewMcpCapabilityService()
    expect(await preview.listTools()).toEqual([])
    await expect(preview.invoke(tool.toolId, {})).rejects.toThrow("plugin not active")
  })

  it("defers idle release between calls in an active thread, then releases after completion", async () => {
    add("one", "idle-5m")
    const service = scope()
    const close = vi.spyOn(StdioClientTransport.prototype, "close")
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] })
    const unpin = pinCheckpointer("test")
    try {
      await service.invoke("mcp__one__first", {})
      vi.advanceTimersByTime(600000)
      expect(close).not.toHaveBeenCalled()
    } finally {
      unpin()
    }
    vi.advanceTimersByTime(300000)
    expect(close).toHaveBeenCalledTimes(1)
    await close.mock.results[0].value
  })

  it("supports saved canonical calls on a cold catalog, without starting other servers", async () => {
    add("one", "on-demand")
    add("two", "on-demand")
    const start = vi.spyOn(StdioClientTransport.prototype, "start")
    expect((await getPreviewMcpCapabilityService().invoke("mcp__two__first", {})).text).toMatch(
      /^two:/
    )
    expect(start).toHaveBeenCalledTimes(1)
    expect((await scope().getTool("mcp__one__second"))?.providerKey).toBe("one")
    expect(start).toHaveBeenCalledTimes(2)
  })

  it("closes owned processes at shutdown, even after one caller cancels during a shared call", async () => {
    add("one", "on-demand")
    const service = scope()
    const id = "mcp__one__first"
    const pid = Number((await service.invoke(id, {})).text.split(":")[1])
    const controller = new AbortController()
    const first = service.invoke(id, { delay: 150 }, controller.signal)
    const second = scope().invoke(id, { delay: 150 })
    await delay(30)
    controller.abort()
    await expect(first).rejects.toMatchObject({ name: "AbortError" })
    expect((await second).text).toContain(":" + pid + ":")
    await closeGlobalMcpCapabilityService()
    expect(() => process.kill(pid, 0)).toThrow()
    await expect(service.invoke(id, {})).rejects.toThrow()
  })

  it("refreshes a previously empty plugin bridge after activation and respects tool denials", async () => {
    settings.plugin = {
      command: process.execPath,
      args: ["-e", server],
      stdioLifecycle: "on-demand"
    }
    const hooks = createHookScope({ disabled: false })
    const service = createScopedMcpCapabilityService(
      getGlobalMcpCapabilityService(),
      hooks,
      () => [],
      undefined,
      undefined,
      { workspacePath: ".", threadId: "test", blockedTools: new Set(["mcp__indexer__first"]) }
    )
    const [search] = (await createToolSearchTools(
      service,
      { workspacePath: "." },
      { savedToolsEnabled: false }
    )) as {
      invoke(input: unknown): Promise<string>
    }[]
    expect(await search.invoke({ query: "provider:indexer" })).not.toContain("mcp__indexer")
    hooks.activatePlugin("files")
    const results = await search.invoke({ query: "provider:indexer" })
    expect(results).toContain("mcp__indexer__second")
    expect(results).not.toContain("mcp__indexer__first")
    await expect(service.invoke("mcp__indexer__first", {})).rejects.toThrow()
    await expect(service.invoke("plugin:files/Indexer:first", {})).rejects.toThrow()
  })

  it("does not leave a launcher or its stdio child running on close", async () => {
    const source = add("launcher", "idle-10m")
    source.args = [
      "-e",
      'require("node:child_process").spawn(process.execPath,["-e",' +
        JSON.stringify(server) +
        '],{stdio:"inherit",windowsHide:true})'
    ]
    const start = vi.spyOn(StdioClientTransport.prototype, "start")
    const result = await scope().invoke("mcp__launcher__first", {})
    const child = Number(result.text.split(":")[1])
    const parent = (start.mock.contexts[0] as StdioClientTransport).pid!
    expect(parent).toBeGreaterThan(0)
    expect(child).not.toBe(parent)
    expect(child).toBeGreaterThan(0)
    await closeGlobalMcpCapabilityService()
    expect(() => process.kill(parent, 0)).toThrow()
    expect(() => process.kill(child, 0)).toThrow()
  })

  it.each(["disabled", "empty"])(
    "does not give a historical %s provider a slot for an unrelated policy",
    async (state) => {
      const hidden = add("a", "auto", "Cloud Files")
      if (state === "disabled") hidden.enabled = false
      else hidden.env!.EMPTY = "1"
      add("b", "auto", "cloud-files")
      add("c", "auto", "CloudFiles")
      const global = getGlobalMcpCapabilityService()
      const service = scope(global)
      const preview = getPreviewMcpCapabilityService()
      const old = (await service.listTools()).find(
        (tool) => tool.toolId === "mcp__cloudFiles_2__first"
      )!
      expect(old.providerKey).toBe("c")
      const other = add("d", "on-demand", "External")
      for (const enabled of [true, false, true]) {
        other.enabled = enabled
        await global.invalidate("mcp:toggle")
        expect((await service.invoke(old.toolId, {})).text).toMatch(/^c:/)
        expect((await preview.invoke(old.toolId, {})).text).toMatch(/^c:/)
      }
    }
  )

  it.each(["disabled", "empty"])(
    "keeps live slots when the %s legacy service itself opts in",
    async (state) => {
      const a = add("a", "auto", "Cloud Files")
      if (state === "disabled") a.enabled = false
      else a.env!.EMPTY = "1"
      add("b", "auto", "cloud-files")
      add("c", "auto", "CloudFiles")
      const service = scope()
      const id = "mcp__cloudFiles_2__first"
      expect((await service.invoke(id, {})).text).toMatch(/^c:/)
      expect(getObservedMcpSlot("a")).toBeNull()
      expect(getObservedMcpSlot("c")).toBe(2)
      a.aliasSlot = 3 // storage appends an unlisted provider, covered in stdio-policy.test
      a.stdioLifecycle = "on-demand"
      await getGlobalMcpCapabilityService().invalidate("mcp:update")
      for (const caller of [service, getPreviewMcpCapabilityService()]) {
        expect((await caller.invoke(id, {})).text).toMatch(/^c:/)
      }
      await closeGlobalMcpCapabilityService()
      expect((await scope().invoke(id, {})).text).toMatch(/^c:/)
    }
  )

  it("rejects ambiguous historical IDs if no live catalog existed at opt-in", async () => {
    add("a", "on-demand", "Cloud Files").env!.EMPTY = "1"
    add("b", "auto", "cloud-files")
    add("c", "auto", "CloudFiles")
    expect(getObservedMcpSlot("a")).toBeUndefined()
    const service = scope()
    for (const caller of [service, getPreviewMcpCapabilityService()]) {
      await expect(caller.invoke("mcp__cloudFiles_2__first", {})).rejects.toThrow("unavailable")
    }
    const c = (await service.listTools()).find((t) => t.providerKey === "c")!
    expect(c.toolId).toContain("mcp__cloudFiles_id_")
    await closeGlobalMcpCapabilityService()
    expect((await scope().invoke(c.toolId, {})).text).toMatch(/^c:/)
  })

  it.each(["disabled", "empty"])(
    "accounts for an %s legacy sibling before resolving a cold ID",
    async (state) => {
      const a = add("a", "auto", "Cloud Files")
      const b = add("b", "auto", "cloud-files")
      b.env!.EMPTY = "1"
      const id = "mcp__cloudFiles__first"
      expect((await getPreviewMcpCapabilityService().invoke(id, {})).text).toMatch(/^a:/)
      await closeGlobalMcpCapabilityService()
      if (state === "disabled") a.enabled = false
      else a.env!.EMPTY = "1"
      delete b.env!.EMPTY
      b.stdioLifecycle = "on-demand"
      const service = scope()
      const preview = getPreviewMcpCapabilityService()
      const start = vi.spyOn(StdioClientTransport.prototype, "start")
      for (const caller of [service, preview]) {
        await expect(caller.invoke(id, {})).rejects.toThrow("unavailable")
      }
      expect(start).toHaveBeenCalledTimes(state === "disabled" ? 0 : 1)
      await service.discoverProvider!("b")
      const current = (await service.listTools()).find((t) => t.providerKey === "b")!
      expect(current.toolId).toContain("mcp__cloudFiles_id_")
      a.enabled = true
      delete a.env!.EMPTY
      await getGlobalMcpCapabilityService().invalidate("mcp:update")
      for (const caller of [service, preview]) {
        await expect(caller.invoke(id, {})).rejects.toThrow("unavailable")
        expect((await caller.invoke(current.toolId, {})).text).toMatch(/^b:/)
      }
    }
  )

  it("refreshes an empty manifest only on targeted discovery, sharing the live process", async () => {
    add("one", "on-demand")
    const start = vi.spyOn(StdioClientTransport.prototype, "start")
    const list = vi.spyOn(Client.prototype, "listTools").mockResolvedValueOnce({ tools: [] })
    const service = scope()
    await service.listTools()
    await service.discoverProvider!("one")
    expect(await service.listTools()).toEqual([])
    expect(list).toHaveBeenCalledTimes(1)
    await Promise.all([service.discoverProvider!("one"), service.discoverProvider!("one")])
    expect(await service.listTools()).toHaveLength(2)
    expect(list).toHaveBeenCalledTimes(3)
    expect(start).toHaveBeenCalledOnce()
  })

  it("keeps a legacy canonical ID when a colliding cold provider sorts first", async () => {
    add("z", "auto", "Test")
    const global = getGlobalMcpCapabilityService()
    const service = scope(global)
    const id = "mcp__test__first"
    expect((await service.getTool(id))?.providerKey).toBe("z")
    add("a", "on-demand", "test").aliasSlot = 2
    await global.invalidate("mcp:create")
    await service.listTools()
    expect(service.deferredProviders!()[0].providerAlias).toBe("test_2")
    await service.discoverProvider!("a")
    expect((await service.invoke(id, {})).text).toMatch(/^z:/)
    expect((await service.invoke("mcp__test_2__first", {})).text).toMatch(/^a:/)
  })

  it("retains a live call, its process and its catalog across edits to another provider", async () => {
    const source = add("one", "on-demand")
    const global = getGlobalMcpCapabilityService()
    const service = scope(global)
    const id = "mcp__one__first"
    const first = await service.invoke(id, {})
    const pid = Number(first.text.split(":")[1])
    const calls = vi.spyOn(Client.prototype, "callTool")
    const active = service.invoke(id, { delay: 300 })
    await vi.waitFor(() => expect(calls).toHaveBeenCalledTimes(1))
    const b = add("two", "idle-5m")
    await global.invalidate("mcp:create")
    expect((await active).text).toBe("one:" + pid + ":2")
    expect((await service.invoke(id, {})).text).toBe("one:" + pid + ":3")
    b.env = { LABEL: "updated" }
    await global.invalidate("mcp:update")
    expect((await service.invoke(id, {})).text).toBe("one:" + pid + ":4")
    source.env = { LABEL: "new" }
    await global.invalidate("mcp:update")
    expect(() => process.kill(pid, 0)).toThrow()
    expect((await service.invoke(id, {})).text).toMatch(/^new:/)
  })

  it("accepts an equivalent input schema with reordered keys after idle reconnect", async () => {
    add("one", "idle-5m")
    const service = scope()
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] })
    const id = "mcp__one__first"
    const first = await service.invoke(id, {})
    vi.advanceTimersByTime(300000)
    vi.spyOn(Client.prototype, "listTools").mockResolvedValueOnce({
      tools: [{ name: "first", inputSchema: { properties: {}, type: "object" } }]
    })
    const next = await service.invoke(id, {})
    expect(next.text).toMatch(/^one:/)
    expect(next.text.split(":")[1]).not.toBe(first.text.split(":")[1])
  })

  it.each(["missing", "changed"])(
    "rejects a stale call after reconnect if the definition is %s",
    async (mode) => {
      add("one", "idle-5m")
      const service = scope()
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] })
      const id = "mcp__one__first"
      await service.invoke(id, {})
      const calls = vi.spyOn(Client.prototype, "callTool")
      vi.advanceTimersByTime(300000)
      vi.spyOn(Client.prototype, "listTools").mockResolvedValueOnce({
        tools:
          mode === "missing"
            ? []
            : [
                {
                  name: "first",
                  inputSchema: { type: "object", properties: { value: { type: "string" } } }
                }
              ]
      })
      await expect(service.invoke(id, {})).rejects.toThrow("changed during reconnect")
      expect(calls).not.toHaveBeenCalled()
      const updated = (await service.listTools()).find((tool) => tool.toolId === id)
      if (mode === "missing") {
        expect(updated).toBeUndefined()
        await service.discoverProvider!("one")
        expect(await service.getTool(id)).not.toBeNull()
        expect(calls).not.toHaveBeenCalled()
      } else expect(updated?.inputSchema?.properties).toHaveProperty("value")
    }
  )

  it("protects overlapping nested runs at idle boundaries and forgets them at the last release", async () => {
    add("one", "idle-5m")
    const service = scope()
    const close = vi.spyOn(StdioClientTransport.prototype, "close")
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] })
    const releaseFirst = holdMcpRun("test")
    const releaseLast = holdMcpRun("test")
    try {
      await service.invoke("mcp__one__first", {})
      releaseFirst()
      expect(hasMcpRun("test")).toBe(true)
      vi.advanceTimersByTime(300000)
      expect(close).not.toHaveBeenCalled()
    } finally {
      releaseLast()
    }
    expect(hasMcpRun("test")).toBe(false)
    vi.advanceTimersByTime(300000)
    expect(close).toHaveBeenCalledTimes(1)
    await close.mock.results[0].value
  })

  it("does not pass an unknown preview alias through to global invocation", async () => {
    const base = getGlobalMcpCapabilityService()
    const invoke = vi.spyOn(base, "invoke")
    await expect(getPreviewMcpCapabilityService().invoke("missing", {})).rejects.toThrow(
      "unavailable"
    )
    expect(invoke).not.toHaveBeenCalled()
  })

  it.each(["duplicate", "single non-Latin"])("preserves qualified IDs for %s", async (mode) => {
    const first = add("a", "auto", mode === "duplicate" ? "Chrome DevTools" : "文档")
    if (mode === "duplicate") add("b", "auto", "chrome-dev-tools").lazyLoad = true
    const global = getGlobalMcpCapabilityService()
    const service = scope(global)
    const old = await global.listTools()
    expect(getObservedMcpSlot(first.id)).toBe(mode === "duplicate" ? 1 : null)
    first.aliasSlot = 1
    first.stdioLifecycle = "on-demand"
    await global.invalidate("mcp:update")
    for (const tool of old) {
      expect((await service.invoke(tool.toolId, {})).text.split(":")[0]).toBe(tool.providerKey)
      expect(
        (await getPreviewMcpCapabilityService().invoke(tool.toolId, {})).text.split(":")[0]
      ).toBe(tool.providerKey)
    }
  })

  it.each(["中文", "Cloud", "three"])(
    "does not retarget scoped short calls after switching %s",
    async (mode) => {
      const a = add("a", "auto", "English")
      const b = add("b", "auto", mode)
      if (mode === "three") add("c", "auto", "third")
      const global = getGlobalMcpCapabilityService()
      const service = scope(global)
      const old = (await service.listTools()).find((t) => t.toolId === "mcp__first")!
      expect(old.providerKey).toBe("a")
      const changed = mode === "three" ? a : b
      changed.stdioLifecycle = "on-demand"
      await global.invalidate("mcp:update")
      const preview = getPreviewMcpCapabilityService()
      for (const warm of [false, true]) {
        if (warm) await service.discoverProvider!(changed.id)
        await expect(service.invoke(old.toolId, {})).rejects.toThrow("unavailable")
        await expect(preview.invoke(old.toolId, {})).rejects.toThrow("unavailable")
        expect(await service.getTool(old.toolId)).toBeNull()
      }
      expect((await service.invoke(old.canonicalToolId!, {})).text).toMatch(/^a:/)
      for (const tool of await service.listTools()) {
        expect((await preview.invoke(tool.toolId, {})).text.split(":")[0]).toBe(tool.providerKey)
      }
    }
  )

  it("retires only the replaced plugin on a same-version reinstall", async () => {
    add("other", "on-demand")
    settings.plugin = {
      command: process.execPath,
      args: ["-e", server],
      env: { LABEL: "plugin" },
      scope: "plugin-installed",
      stdioLifecycle: "on-demand"
    }
    const global = getGlobalMcpCapabilityService()
    const service = scope(global)
    const id = "mcp__indexer__first"
    const other = "mcp__other__first"
    const pid = async (tool: string) => Number((await service.invoke(tool, {})).text.split(":")[1])
    const first = await pid(id)
    const unchanged = await pid(other)
    settings.pluginUpdatedAt = "2026-01-02T00:00:00Z"
    await global.invalidate("plugin:update")
    expect(() => process.kill(first, 0)).toThrow()
    expect((await service.listTools()).some((tool) => tool.toolId === id)).toBe(false)
    expect(await pid(other)).toBe(unchanged)
    await service.discoverProvider!("plugin:files/Indexer")
    expect((await service.listTools()).some((tool) => tool.toolId === id)).toBe(true)
    expect(await pid(id)).not.toBe(first)
  })

  it("prevents newly enabled plugins claiming existing connector IDs", async () => {
    add("c", "on-demand", "Indexer").aliasSlot = 1
    const global = getGlobalMcpCapabilityService()
    const service = scope(global)
    const id = "mcp__indexer__first"
    expect((await service.invoke(id, {})).text).toMatch(/^c:/)
    settings.plugin = {
      command: process.execPath,
      args: ["-e", server],
      env: { LABEL: "plugin" },
      scope: "plugin-installed",
      stdioLifecycle: "on-demand"
    }
    await global.invalidate("plugin:enable")
    expect((await service.invoke(id, {})).text).toMatch(/^c:/)
    const second = "mcp__indexer_2__first"
    const pid = Number((await service.invoke(second, {})).text.split(":")[1])
    expect((await getPreviewMcpCapabilityService().invoke(id, {})).text).toMatch(/^c:/)
    settings.plugin = undefined
    await global.invalidate("plugin:disable")
    expect(() => process.kill(pid, 0)).toThrow()
    await expect(service.invoke(second, {})).rejects.toThrow("unavailable")
    expect((await service.invoke(id, {})).text).toMatch(/^c:/)
  })

  it("reserves an assigned connector ID through empty, disabled and restored manifests", async () => {
    const connector = add("c", "auto", "Indexer")
    connector.aliasSlot = 1
    settings.plugin = {
      command: process.execPath,
      args: ["-e", server],
      env: { LABEL: "plugin" },
      scope: "plugin-installed",
      stdioLifecycle: "on-demand"
    }
    const global = getGlobalMcpCapabilityService()
    const service = scope(global)
    const preview = getPreviewMcpCapabilityService()
    const id = "mcp__indexer__first"
    const pluginId = "mcp__indexer_2__first"
    expect((await service.invoke(id, {})).text).toMatch(/^c:/)
    for (const state of ["empty", "disabled", "restored"]) {
      connector.enabled = state !== "disabled"
      connector.env = state === "empty" ? { LABEL: "c", EMPTY: "1" } : { LABEL: "c" }
      await global.invalidate("mcp:update")
      for (const warm of [false, true]) {
        if (warm) expect((await service.invoke(pluginId, {})).text).toMatch(/^plugin:/)
        for (const caller of [service, preview]) {
          if (state === "restored") expect((await caller.invoke(id, {})).text).toMatch(/^c:/)
          else await expect(caller.invoke(id, {})).rejects.toThrow("unavailable")
        }
      }
    }
  })

  it("does not interpret shared unqualified IDs as an observed numeric slot", async () => {
    add("b", "auto", "文档")
    add("c", "auto", "索引")
    await scope().listTools()
    expect(getObservedMcpSlot("b")).toBeNull()
    expect(getObservedMcpSlot("c")).toBeNull()
  })

  it("keeps disabled aliases reserved and avoids collisions with a literal Provider", async () => {
    const first = add("a", "on-demand", "文档")
    add("b", "on-demand", "索引")
    add("c", "auto", "Provider")
    const global = getGlobalMcpCapabilityService()
    const service = scope(global)
    const literal = "mcp__provider__first"
    expect((await service.invoke(literal, {})).text).toMatch(/^c:/)
    const descriptors = global.deferredProviders!()
    const ids = descriptors.map((p) => "mcp__" + p.providerAlias + "__first")
    expect((await service.invoke(ids[0], {})).text).toMatch(/^a:/)
    first.enabled = false
    await global.invalidate("mcp:toggle")
    await expect(service.invoke(ids[0], {})).rejects.toThrow("unavailable")
    expect((await service.invoke(ids[1], {})).text).toMatch(/^b:/)
    expect((await service.invoke(literal, {})).text).toMatch(/^c:/)
  })

  it("passes ad hoc cancellation through to the code execution runner", async () => {
    const controller = new AbortController()
    const run = vi
      .spyOn(CodeExecEngine.prototype, "execute")
      .mockImplementation(async (request) => {
        expect(request.signal).toBeDefined()
        controller.abort()
        expect(request.signal?.aborted).toBe(true)
        return { ok: true, output: "done", logs: [] }
      })
    const tool = createCodeExecTool({
      workspacePath: ".",
      capabilityService: scope(),
      readYoloMode: () => true
    })
    await expect(tool.invoke({ code: "return 1" }, { signal: controller.signal })).rejects.toThrow()
    expect(run).toHaveBeenCalledOnce()
  })

  it("cancels a saved script during dependency discovery without starting more providers", async () => {
    add("one", "idle-5m").env!.INIT_MS = "350"
    add("two", "idle-5m")
    vi.spyOn(saved, "getSavedCodeExecTool").mockReturnValue({
      enabled: true,
      dependencies: ["mcp__one__first", "mcp__two__first"],
      code: "return 0"
    } as saved.SavedCodeExecTool)
    const run = vi.spyOn(CodeExecEngine.prototype, "execute")
    const start = vi.spyOn(StdioClientTransport.prototype, "start")
    const service = scope()
    const invoke = createInvokeDeferredTool(
      service,
      { workspacePath: "." },
      {
        codeExecRouteEnabled: false,
        savedToolsEnabled: true,
        deferredRouteEnabled: true
      }
    )
    const controller = new AbortController()
    const waiting = invoke.invoke(
      { tool_id: "saved__test", tool_args: {} },
      { signal: controller.signal }
    )
    await vi.waitFor(() => expect(start).toHaveBeenCalledTimes(1))
    controller.abort()
    await expect(waiting).rejects.toThrow()
    await service.discoverProvider!("one")
    await delay(30)
    expect(start).toHaveBeenCalledTimes(1)
    expect(run).not.toHaveBeenCalled()
  })

  it.each(["disconnect", "shutdown"])("cancels cold HTTP bridge work on %s", async (mode) => {
    add("one", "idle-5m").env!.INIT_MS = "350"
    const start = vi.spyOn(StdioClientTransport.prototype, "start")
    const calls = vi.spyOn(Client.prototype, "callTool")
    const service = scope()
    const bridge = new CodeExecBridge(service)
    const { bridgeUrl, token } = await bridge.start()
    try {
      const controller = new AbortController()
      const response = fetch(bridgeUrl + "/call", {
        method: "POST",
        headers: { Authorization: "Bearer " + token },
        body: JSON.stringify({ idOrAlias: "mcp__one__first" }),
        signal: controller.signal
      }).catch(() => null)
      await vi.waitFor(() => expect(start).toHaveBeenCalledTimes(1))
      if (mode === "disconnect") controller.abort()
      else await bridge.close()
      await response
      await service.discoverProvider!("one")
      await delay(30)
      expect(calls).not.toHaveBeenCalled()
    } finally {
      await bridge.close()
    }
  })

  it("releases Design thread leases on success and failure", async () => {
    const run = async () => {
      expect(hasMcpRun("design")).toBe(true)
    }
    await withMcpRun("design", run)
    expect(hasMcpRun("design")).toBe(false)
    await expect(
      withMcpRun("design", async () => {
        await run()
        throw Error("stopped")
      })
    ).rejects.toThrow("stopped")
    expect(hasMcpRun("design")).toBe(false)
  })

  it("imports only recognized local policies", () => {
    const rawJson = JSON.stringify({
      mcpServers: {
        local: { command: "test", stdioLifecycle: "idle-5m" },
        other: { command: "test", stdioLifecycle: "bad" },
        remote: { url: "https://example.com", stdioLifecycle: "idle-5m" }
      }
    })
    expect(
      parseMcpImportConfig({ rawJson }).connectors.map((c) => c.connector.stdioLifecycle)
    ).toEqual(["idle-5m", undefined, undefined])
  })
})
