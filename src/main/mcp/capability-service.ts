import { createHash } from "crypto"
import { setTimeout as delay } from "node:timers/promises"
import { join } from "path"
import { builtinPython, pluginCommand, pluginEnv, pluginPythonMode } from "../plugins/python"
import { resolveMarketRuntimePath } from "../services/market-content"
import { MultiServerMCPClient, type Connection } from "@langchain/mcp-adapters"
import { usesBundledPlaywrightCatalog } from "../browser/cdp/browser-playwright-mcp-connector"
import playwrightCatalog from "../browser/cdp/playwright-mcp-catalog.generated.json"
import { shouldSuppressInAppBrowserMcpTool } from "../browser/cdp/in-app-browser-mcp-tools"
import { buildMcpServerConfig } from "../ipc/mcp"
import { getEnabledMcpConnectors, getPlugins, getUserInfo, parseMcpJsonFile } from "../storage"
import type { PluginMcpServerConfig } from "../types"
import { waitForAbort } from "../utils/wait-for-abort"
import { buildAliasMaps, buildCapabilityAliases, type McpCapabilitySeed } from "./aliasing"
import { resolveMcpConnectorKind } from "./connector-kind"
import { DeferredPlaywrightClient } from "./deferred-playwright-client"
import type {
  McpCapabilityAliasMaps,
  McpFallbackPolicy,
  McpInvocationOptions,
  McpCapabilityService,
  McpCapabilityTool,
  McpInvocationResult
} from "./capability-types"
import { resolveMcpHeaders } from "./headers"
import { normalizeMcpInvocationResult } from "./result-utils"
import { SchemaCache } from "./schema-cache"
import { recordSuccessfulToolExample } from "./tool-example-store"

interface CapabilitySource {
  kind: "connector" | "plugin"
  providerKey: string
  providerDisplayName: string
  visibility: "eager" | "lazy"
  priority: number
  scope: "global" | "plugin-active" | "plugin-installed"
  pluginId?: string
  pythonRoot?: string
  pythonMode?: "builtin" | "system"
  fallback?: McpFallbackPolicy
  serverConfig: Record<string, unknown>
  bundledPlaywright?: boolean
}

interface CapabilityCache {
  fingerprint: string
  client: MultiServerMCPClient | null
  browserClients: Map<string, DeferredPlaywrightClient>
  tools: McpCapabilityTool[]
  aliasMaps: McpCapabilityAliasMaps
}

function toPluginSources(): CapabilitySource[] {
  const plugins = getPlugins().filter((plugin) => plugin.enabled && plugin.mcpServerCount > 0)
  const sources: CapabilitySource[] = []
  const userInfo = getUserInfo()

  for (const plugin of plugins) {
    const configPath = join(plugin.path, ".mcp.json")
    const servers = parseMcpJsonFile(configPath)
    if (!servers) continue
    const pythonMode = Object.values(servers).some(server => server.command)
      ? pluginPythonMode(plugin.path) : undefined

    for (const [serverName, serverConfig] of Object.entries(servers)) {
      sources.push({
        kind: "plugin",
        providerKey: `plugin:${plugin.id}/${serverName}`,
        providerDisplayName: serverName,
        visibility: "eager",
        priority: serverConfig.priority ?? 50,
        scope: serverConfig.scope ?? "plugin-active",
        pluginId: plugin.id,
        pythonRoot: pythonMode && serverConfig.command ? plugin.path : undefined,
        pythonMode: serverConfig.command ? pythonMode : undefined,
        fallback: normalizeFallbackPolicy(serverConfig.fallback),
        serverConfig: buildPluginServerConfig(serverConfig, userInfo)
      })
    }
  }

  return sources
}

function normalizeFallbackPolicy(
  policy: PluginMcpServerConfig["fallback"]
): McpFallbackPolicy | undefined {
  if (!policy?.enabled || policy.safeToRetry !== true) return undefined
  return {
    enabled: true,
    to: policy.to ?? "global",
    match: policy.match ?? "toolNameAndSchema",
    safeToRetry: true
  }
}

function buildPluginServerConfig(
  config: PluginMcpServerConfig,
  userInfo: ReturnType<typeof getUserInfo>
): Record<string, unknown> {
  if (config.command) {
    return buildMcpServerConfig({
      kind: "stdio",
      command: config.command,
      args: config.args,
      env: config.env
    })
  }

  if (config.url) {
    return buildMcpServerConfig({
      kind: "remote",
      url: config.url,
      advanced: {
        headers: resolveMcpHeaders({
          headers: config.headers,
          userInfo,
          injectUserHeaders: config.injectUserHeaders
        }),
        transport: config.transport
      }
    })
  }

  throw new Error("Invalid plugin MCP config: expected command or url")
}

function toConnectorSources(): CapabilitySource[] {
  const userInfo = getUserInfo()

  return getEnabledMcpConnectors().map((connector) => {
    const isStdio = resolveMcpConnectorKind(connector) === "stdio"

    return {
      kind: "connector" as const,
      providerKey: connector.id,
      providerDisplayName: connector.name || connector.id,
      visibility: connector.lazyLoad ? "lazy" : "eager",
      priority: 100,
      scope: "global" as const,
      bundledPlaywright: usesBundledPlaywrightCatalog(connector),
      serverConfig: isStdio
        ? buildMcpServerConfig({
            kind: "stdio",
            command: connector.command,
            args: connector.args,
            env: connector.env
          })
        : buildMcpServerConfig({
            kind: "remote",
            url: connector.url,
            advanced: {
              ...connector.advanced,
              headers: resolveMcpHeaders({
                headers: connector.advanced?.headers,
                userInfo
              })
            }
          })
    }
  })
}

function buildFingerprint(sources: CapabilitySource[]): string {
  const payload = JSON.stringify(
    [...sources]
      .sort((left, right) => left.providerKey.localeCompare(right.providerKey))
      .map((source) => ({
        kind: source.kind,
        providerKey: source.providerKey,
        providerDisplayName: source.providerDisplayName,
        visibility: source.visibility,
        priority: source.priority,
        scope: source.scope,
        pluginId: source.pluginId,
        pythonRoot: source.pythonRoot,
        pythonMode: source.pythonMode,
        fallback: source.fallback,
        bundledPlaywrightVersion: source.bundledPlaywright ? playwrightCatalog.version : undefined,
        serverConfig: source.serverConfig
      }))
  )

  return createHash("sha256").update(payload).digest("hex")
}

function shouldRetryMcpInvocationError(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error)
  return (
    message.includes("terminated") || message.includes("disconnected") || message.includes("ECONN")
  )
}

async function invokeToolWithRetry(
  callTool: (request: { name: string; arguments: Record<string, unknown> }) => Promise<unknown>,
  request: { name: string; arguments: Record<string, unknown> },
  signal?: AbortSignal,
  retries = 1
): Promise<unknown> {
  signal?.throwIfAborted()
  try {
    return await callTool(request)
  } catch (error) {
    signal?.throwIfAborted()
    if (retries <= 0 || !shouldRetryMcpInvocationError(error)) {
      throw error
    }
    await delay(500, undefined, { signal })
    return invokeToolWithRetry(callTool, request, signal, retries - 1)
  }
}

async function listServerTools(
  client: MultiServerMCPClient,
  providerKey: string
): Promise<Array<Record<string, unknown>>> {
  const serverClient = await client.getClient(providerKey)
  if (!serverClient) {
    console.warn(`[MCP] No connected client is available for provider "${providerKey}"`)
    return []
  }

  const tools: Array<Record<string, unknown>> = []
  let cursor: string | undefined

  do {
    const response = await (
      serverClient as {
        listTools(input?: {
          cursor?: string
        }): Promise<{ tools?: Array<Record<string, unknown>>; nextCursor?: string }>
      }
    ).listTools(cursor ? { cursor } : undefined)

    tools.push(...(response.tools ?? []))
    cursor = response.nextCursor
  } while (cursor)

  return tools
}

class ManagedMcpCapabilityService implements McpCapabilityService {
  private cache: CapabilityCache | null = null
  private initPromise: Promise<void> | null = null
  private generation = 0
  private closed = false
  private readonly schemaCache = new SchemaCache()

  async listTools(): Promise<McpCapabilityTool[]> {
    await this.ensureInitialized()
    return [...(this.cache?.tools ?? [])]
  }

  async getSnapshot(): Promise<{ fingerprint: string; tools: McpCapabilityTool[] }> {
    await this.ensureInitialized()
    return {
      fingerprint: this.cache?.fingerprint ?? "",
      tools: [...(this.cache?.tools ?? [])]
    }
  }

  async getTool(idOrAlias: string): Promise<McpCapabilityTool | null> {
    if (!idOrAlias.trim()) return null
    await this.ensureInitialized()
    return this.resolveTool(idOrAlias)
  }

  async invoke(
    idOrAlias: string,
    args: Record<string, unknown>,
    signal?: AbortSignal,
    options?: McpInvocationOptions
  ): Promise<McpInvocationResult> {
    signal?.throwIfAborted()
    await waitForAbort(this.ensureInitialized(), signal)
    signal?.throwIfAborted()

    const cache = this.cache
    const tool = this.resolveTool(idOrAlias)
    if (!cache || !tool) {
      throw new Error(`MCP tool not found: ${idOrAlias}`)
    }

    const browser = cache.browserClients.get(tool.providerKey)
    const dispatch = () => this.dispatch(cache, tool, args, signal, options)
    return browser ? browser.use(dispatch) : dispatch()
  }

  private async dispatch(
    cache: CapabilityCache,
    tool: McpCapabilityTool,
    args: Record<string, unknown>,
    signal?: AbortSignal,
    options?: McpInvocationOptions
  ): Promise<McpInvocationResult> {
    const client = cache.browserClients.get(tool.providerKey) ?? cache.client
    if (!client) {
      throw new Error("MCP runtime is not initialized")
    }
    const serverClient = await waitForAbort(client.getClient(tool.providerKey), signal)
    if (!serverClient) {
      throw new Error(`MCP client is unavailable for provider ${tool.providerDisplayName}`)
    }

    const raw = await invokeToolWithRetry(
      async (request) => {
        if (this.cache !== cache) throw new Error("MCP configuration changed before invocation")
        options?.beforeCall?.(tool)
        if (!signal) return serverClient.callTool(request)
        // The SDK retains its abort listener after a request settles. Give
        // each attempt its own signal and disconnect it from the side at settlement.
        const requestController = new AbortController()
        const abortRequest = () => requestController.abort(signal.reason)
        signal.addEventListener("abort", abortRequest, { once: true })
        try {
          return await serverClient.callTool(request, undefined, {
            signal: requestController.signal
          })
        } finally {
          signal.removeEventListener("abort", abortRequest)
        }
      },
      {
        name: tool.toolName,
        arguments: args
      },
      signal
    )
    signal?.throwIfAborted()

    const result = normalizeMcpInvocationResult(tool.capabilityId, raw)

    try {
      recordSuccessfulToolExample(tool, result)
    } catch (error) {
      console.warn(`[MCP] failed to persist tool example for "${tool.toolId}":`, error)
    }

    return result
  }

  async invalidate(reason?: string): Promise<void> {
    if (reason) {
      console.log(`[MCP] invalidate requested: ${reason}`)
    }

    const previous = this.cache
    this.generation++
    this.cache = null
    this.schemaCache.clear()

    if (previous) await this.closeClients(previous)
  }

  async close(): Promise<void> {
    this.closed = true
    await this.invalidate("close")
    await this.initPromise
  }

  private async ensureInitialized(): Promise<void> {
    while (!this.closed) {
      const sources = this.readSources()
      const fingerprint = buildFingerprint(sources)
      if (this.cache?.fingerprint === fingerprint) return
      if (!this.initPromise) {
        this.initPromise = this.rebuild(sources, fingerprint, this.generation).finally(() => {
          this.initPromise = null
        })
      }
      await this.initPromise
      if (this.cache?.fingerprint === fingerprint) return
    }
    throw new Error("MCP capability service has been closed")
  }

  private readSources(): CapabilitySource[] {
    return [...toConnectorSources(), ...toPluginSources()]
  }

  private resolveTool(idOrAlias: string): McpCapabilityTool | null {
    const maps = this.cache?.aliasMaps
    if (!maps) return null

    const capability = maps.capabilityById.get(idOrAlias)
    if (capability) return capability

    const toolId = maps.toolIds.get(idOrAlias)
    if (toolId) return toolId

    return null
  }

  private async closeClients(
    cache: Pick<CapabilityCache, "client" | "browserClients">
  ): Promise<void> {
    const results = await Promise.allSettled([
      cache.client?.close(),
      ...Array.from(cache.browserClients.values(), (browser) => browser.close())
    ])
    for (const result of results) {
      if (result.status === "rejected") console.warn("[MCP] failed to close client:", result.reason)
    }
  }

  private async rebuild(
    sources: CapabilitySource[],
    fingerprint: string,
    generation: number
  ): Promise<void> {
    console.log(
      "[MCP] capability sources",
      sources.map((source) => source.providerDisplayName)
    )

    const mcpServers: Record<string, Connection> = {}
    const browserClients = new Map<string, DeferredPlaywrightClient>()
    // Resolve only on connection creation. A broken opt-in must not disable other servers.
    let python: ReturnType<typeof builtinPython> | undefined
    for (const source of sources) {
      const config = source.serverConfig as Connection
      if (source.pythonRoot && config.transport === "stdio") {
        try {
          const runtime = source.pythonMode === "builtin" ? await (python ??= builtinPython()) : undefined
          const root = resolveMarketRuntimePath(source.pythonRoot)
          const expand = (s: string) => s.replace(/\$\{(?:CLAUDE_)?PLUGIN_ROOT\}/g, () => root)
          mcpServers[source.providerKey] = {
            ...config,
            command: pluginCommand(expand(config.command), runtime),
            args: config.args?.map(expand),
            cwd: root,
            env: pluginEnv(Object.fromEntries(Object.entries(config.env ?? {}).map(([key, value]) =>
              [key, expand(value)])), runtime)
          }
        } catch (error) {
          console.error("[MCP] 插件 Python 启动失败", source.providerKey, error)
        }
      } else if (source.bundledPlaywright) {
        browserClients.set(
          source.providerKey,
          new DeferredPlaywrightClient(source.providerKey, config)
        )
      } else {
        mcpServers[source.providerKey] = config
      }
    }

    const client = Object.keys(mcpServers).length
      ? new MultiServerMCPClient({
          throwOnLoadError: false,
          onConnectionError: ({ serverName, error }) => {
            console.error(`[MCP] failed to connect "${serverName}":`, error)
          },
          useStandardContentBlocks: true,
          mcpServers
        })
      : null

    try {
      await client?.initializeConnections()
      const seeds: McpCapabilitySeed[] = []

      for (const source of sources) {
        if (source.pythonRoot && !mcpServers[source.providerKey]) continue
        const serverTools: Array<Record<string, unknown>> = source.bundledPlaywright
          ? playwrightCatalog.tools
          : await listServerTools(client!, source.providerKey)
        console.log(`[MCP] "${source.providerDisplayName}" returned ${serverTools.length} tools`)
        for (const rawTool of serverTools) {
          const toolName = typeof rawTool.name === "string" ? rawTool.name : ""
          if (!toolName) continue
          if (
            shouldSuppressInAppBrowserMcpTool({
              providerDisplayName: source.providerDisplayName,
              toolName
            })
          ) {
            continue
          }

          seeds.push({
            capabilityId:
              source.kind === "plugin"
                ? `${source.providerKey}:${toolName}`
                : `connector:${source.providerKey}:${toolName}`,
            providerKey: source.providerKey,
            providerDisplayName: source.providerDisplayName,
            toolName,
            description: typeof rawTool.description === "string" ? rawTool.description : "",
            inputSchema:
              rawTool.inputSchema && typeof rawTool.inputSchema === "object"
                ? this.schemaCache.get(rawTool.inputSchema as Record<string, unknown>)
                : undefined,
            outputSchema:
              rawTool.outputSchema && typeof rawTool.outputSchema === "object"
                ? this.schemaCache.get(rawTool.outputSchema as Record<string, unknown>)
                : undefined,
            visibility: source.visibility,
            sourceKind: source.kind,
            scope: source.scope,
            priority: source.priority,
            pluginId: source.pluginId,
            fallback: source.fallback
          })
        }
      }

      const tools = buildCapabilityAliases(seeds).sort((left, right) => {
        const providerCompare = left.providerDisplayName.localeCompare(right.providerDisplayName)
        if (providerCompare !== 0) return providerCompare
        return left.toolName.localeCompare(right.toolName)
      })

      // Shutdown waits for disposal. Only the waiting queries should reject as closed.
      if (this.closed) {
        await this.closeClients({ client, browserClients })
        return
      }
      if (generation !== this.generation || fingerprint !== buildFingerprint(this.readSources())) {
        throw new Error("MCP configuration changed during initialization")
      }
      const previous = this.cache
      this.cache = {
        fingerprint,
        client,
        browserClients,
        tools,
        aliasMaps: buildAliasMaps(tools)
      }

      if (previous) await this.closeClients(previous)

      console.log(`[MCP] capability service ready with ${tools.length} tools`)
    } catch (error) {
      console.error("[MCP] capability rebuild failed:", error)
      await this.closeClients({ client, browserClients })
      throw error
    }
  }
}

let globalCapabilityService: ManagedMcpCapabilityService | null = null

export function getGlobalMcpCapabilityService(): McpCapabilityService {
  if (!globalCapabilityService) {
    globalCapabilityService = new ManagedMcpCapabilityService()
  }
  return globalCapabilityService
}

export async function invalidateGlobalMcpCapabilityService(reason?: string): Promise<void> {
  if (!globalCapabilityService) return
  await globalCapabilityService.invalidate(reason)
}

export async function closeGlobalMcpCapabilityService(): Promise<void> {
  const previous = globalCapabilityService
  globalCapabilityService = null
  await previous?.close()
}
