import { createHash } from "crypto"
import { setTimeout as delay } from "node:timers/promises"
import { join } from "path"
import { isDeepStrictEqual } from "node:util"
import type { StdioServerParameters } from "@modelcontextprotocol/sdk/client/stdio.js"
import { builtinPython, pluginCommand, pluginEnv, pluginPythonMode } from "../plugins/python"
import { resolveMarketRuntimePath } from "../services/market-content"
import { MultiServerMCPClient, type Connection } from "@langchain/mcp-adapters"
import { usesBundledPlaywrightCatalog } from "../browser/cdp/browser-playwright-mcp-connector"
import playwrightCatalog from "../browser/cdp/playwright-mcp-catalog.generated.json"
import { shouldSuppressInAppBrowserMcpTool } from "../browser/cdp/in-app-browser-mcp-tools"
import { buildMcpServerConfig } from "../ipc/mcp"
import {
  getEnabledMcpConnectors,
  getMcpConnectors,
  getPlugins,
  getUserInfo,
  parseMcpJsonFile
} from "../storage"
import type { PluginMcpServerConfig } from "../types"
import { waitForAbort } from "../utils/wait-for-abort"
import {
  buildAliasMaps,
  buildCapabilityAliases,
  buildProviderAliases,
  type McpCapabilitySeed
} from "./aliasing"
import { OnDemandStdio } from "./on-demand-stdio"
import {
  matchesProviderToolId,
  resolveStdioLifecycle,
  resolveMcpConnectorKind,
  type StdioLifecycle
} from "./connector-kind"
import { DeferredPlaywrightClient } from "./deferred-playwright-client"
import type {
  McpCapabilityAliasMaps,
  McpDeferredProvider,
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
  aliasSlot?: number
  pluginVersion?: string
  pluginUpdatedAt?: string
  implicitConnector?: boolean
  directOnDemand?: boolean
  policy?: StdioLifecycle
  serverConfig: Record<string, unknown>
  bundledPlaywright?: boolean
}

interface CapabilityCache {
  fingerprint: string
  clients: Map<string, MultiServerMCPClient>
  providers: Map<string, DeferredEntry>
  aliases: Map<string, string>
  seeds: McpCapabilitySeed[]
  revision: number
  browserClients: Map<string, DeferredPlaywrightClient>
  tools: McpCapabilityTool[]
  aliasMaps: McpCapabilityAliasMaps
}

interface DeferredEntry {
  fingerprint: string
  descriptor: McpDeferredProvider
  connection: OnDemandStdio
  seeds?: McpCapabilitySeed[]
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
      const policy = serverConfig.command ? resolveStdioLifecycle(serverConfig) : undefined
      sources.push({
        policy,
        directOnDemand: Boolean(policy && !serverConfig.stdioLifecycle),
        kind: "plugin",
        pluginVersion: plugin.version,
        // A same-version reinstall can replace the executable in place.
        pluginUpdatedAt: policy ? plugin.updatedAt : undefined,
        providerKey: `plugin:${plugin.id}/${serverName}`,
        providerDisplayName: serverName,
        visibility: policy ? "lazy" : "eager",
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

// Both automatic and deferred plugins resolve their runtime only when connecting.
async function pluginStdioConfig(source: CapabilitySource) {
  const config = source.serverConfig as Connection
  if (!source.pythonRoot || config.transport !== "stdio") {
    throw new Error("Expected a plugin stdio configuration")
  }
  const runtime = source.pythonMode === "builtin" ? await builtinPython() : undefined
  const root = resolveMarketRuntimePath(source.pythonRoot)
  const expand = (value: string) => value.replace(/\$\{(?:CLAUDE_)?PLUGIN_ROOT\}/g, () => root)
  return {
    ...config,
    command: pluginCommand(expand(config.command), runtime),
    args: config.args.map(expand),
    cwd: root,
    env: pluginEnv(
      Object.fromEntries(Object.entries(config.env ?? {}).map(([key, value]) => [key, expand(value)])),
      runtime
    )
  }
}

function toConnectorSources(): CapabilitySource[] {
  const userInfo = getUserInfo()

  return getEnabledMcpConnectors().map((connector) => {
    const isStdio = resolveMcpConnectorKind(connector) === "stdio"
    // The built-in browser requires its eager schemas for target selection.
    const policy = resolveStdioLifecycle(connector)

    return {
      kind: "connector" as const,
      providerKey: connector.id,
      aliasSlot: connector.aliasSlot,
      providerDisplayName: connector.name || connector.id,
      policy,
      implicitConnector: Boolean(policy && !connector.stdioLifecycle),
      directOnDemand: Boolean(policy && !connector.stdioLifecycle && !connector.lazyLoad),
      visibility: policy || connector.lazyLoad ? "lazy" : "eager",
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
        policy: source.policy,
        directOnDemand: source.directOnDemand,
        implicitConnector: source.implicitConnector,
        aliasSlot: source.aliasSlot,
        pluginVersion: source.pluginVersion,
        pluginUpdatedAt: source.pluginUpdatedAt,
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
  // Config changes invalidate the catalog. A process belongs to its own
  // source fingerprint and can outlive changes to unrelated catalog entries.
  private readonly providers = new Map<string, DeferredEntry>()
  private readonly retiring = new Set<Promise<void>>()
  private shutdown?: Promise<void>
  private revision = 0
  private closed = false
  private initializing?: { controller: AbortController; work: Promise<void> }
  private pendingWorkers?: Map<string, McpDeferredProvider>
  private readonly schemaCache = new SchemaCache()

  async listTools(): Promise<McpCapabilityTool[]> {
    await this.ensureInitialized()
    return [...(this.cache?.tools ?? [])]
  }

  async getSnapshot(): Promise<{ fingerprint: string; tools: McpCapabilityTool[] }> {
    await this.ensureInitialized()
    return {
      fingerprint: this.cache ? this.cache.fingerprint + ":" + this.cache.revision : "",
      tools: [...(this.cache?.tools ?? [])]
    }
  }

  // undefined means there has not been a catalog yet. null means this
  // connector owned no qualified ID (empty manifest or unqualified name).
  observedSlot(key: string): number | null | undefined {
    if (!this.cache) return undefined
    const alias = this.cache.aliases.get(key)
    if (!alias) return null
    if (alias.includes("_id_")) return undefined
    return Number(alias.match(/.+_(\d+)$/)?.[1] ?? 1)
  }

  catalogRevision(): number {
    return this.revision
  }

  trackThread(key: string, threadId: string, busy: (id: string) => boolean): void {
    this.providers.get(key)?.connection.trackThread(threadId, busy)
  }

  deferredProviders(): McpDeferredProvider[] {
    return Array.from(this.cache?.providers.values() ?? [], (entry) => entry.descriptor)
  }

  pendingWorkerProviders(): McpDeferredProvider[] | undefined {
    if (!this.pendingWorkers || this.initializing?.controller.signal.aborted) return undefined
    return [...this.pendingWorkers.values()]
  }

  async discoverProvider(providerKey: string, signal?: AbortSignal): Promise<void> {
    signal?.throwIfAborted()
    const expected = this.cache?.providers.get(providerKey)
    await waitForAbort(this.ensureInitialized(), signal)
    const entry = this.cache?.providers.get(providerKey)
    if (expected && entry !== expected) throw new Error("MCP provider changed, refresh the catalog")
    if (!entry) throw new Error("MCP provider unavailable")
    if (!entry.seeds?.length) await entry.connection.discover(signal)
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

    const entry = cache.providers.get(tool.providerKey)
    if (entry) {
      // Reconnection refreshes the manifest. Never replay a call whose outcome is unknown.
      const result = await entry.connection.use(async (server) => {
        const current = entry.seeds?.find((seed) => seed.capabilityId === tool.capabilityId)
        if (!current || !isDeepStrictEqual(current.inputSchema, tool.inputSchema)) {
          throw new Error("MCP tool changed during reconnect. Inspect the tool again.")
        }
        if (this.providers.get(tool.providerKey) !== entry)
          throw new Error("MCP configuration changed")
        options?.beforeCall?.(tool)
        // Don't let listeners left by the SDK accumulate on a long-lived run signal.
        const requestSignal = signal ? AbortSignal.any([signal]) : undefined
        return server.callTool({ name: tool.toolName, arguments: args }, undefined, {
          signal: requestSignal
        })
      }, signal)
      return this.recordResult(tool, result)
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
    const client = cache.browserClients.get(tool.providerKey) ?? cache.clients.get(tool.providerKey)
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

    return this.recordResult(tool, raw)
  }

  private recordResult(tool: McpCapabilityTool, raw: unknown): McpInvocationResult {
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

    const pending = this.initializing
    pending?.controller.abort(
      new Error(this.closed ? "MCP runtime is closed" : "MCP configuration changed during initialization")
    )
    this.revision++
    const previous = this.cache
    this.cache = null
    this.schemaCache.clear()
    let sources: CapabilitySource[] = []
    if (!this.closed && this.providers.size) {
      try {
        sources = this.readSources()
      } catch {
        // Fail closed when the new authorization/configuration cannot be read.
      }
    }
    if (previous) this.trackRetirement(this.releaseLegacy(previous))
    await Promise.all([
      this.retireChanged(sources),
      // Shutdown owns the pending adapter until its handshake and cleanup have finished.
      this.closed ? pending?.work.catch(() => undefined) : undefined
    ])
  }

  private trackRetirement(work: Promise<void>): void {
    const pending = work.finally(() => this.retiring.delete(pending))
    this.retiring.add(pending)
  }

  private async retireChanged(sources: CapabilitySource[]): Promise<void> {
    const expected = new Map(
      sources.filter((s) => s.policy).map((s) => [s.providerKey, buildFingerprint([s])])
    )
    for (const [key, entry] of this.providers) {
      if (expected.get(key) === entry.fingerprint) continue
      this.providers.delete(key)
      this.trackRetirement(entry.connection.close())
    }
    // A previous invalidation may already have removed the owner while
    // its SDK transport is still waiting for EOF or sending SIGTERM.
    await Promise.all(this.retiring)
  }

  private async releaseLegacy(cache: CapabilityCache): Promise<void> {
    const results = await Promise.allSettled([
      ...Array.from(cache.clients.values(), (client) => client.close()),
      ...Array.from(cache.browserClients.values(), (browser) => browser.close())
    ])
    for (const result of results) {
      if (result.status === "rejected") console.warn("[MCP] failed to close client:", result.reason)
    }
  }

  close(): Promise<void> {
    this.closed = true
    return (this.shutdown ??= this.invalidate("close"))
  }

  private async ensureInitialized(): Promise<void> {
    while (!this.closed) {
      const sources = this.readSources()
      const fingerprint = buildFingerprint(sources)
      if (this.cache?.fingerprint === fingerprint) return
      const pending = this.initializing
      if (pending) {
        // New callers join cleanup, without inheriting a superseded catalog's error.
        if (pending.controller.signal.aborted) await pending.work.catch(() => undefined)
        else await pending.work
        continue
      }
      const controller = new AbortController()
      const work = this.rebuild(sources, fingerprint, controller.signal)
      this.initializing = { controller, work }
      try {
        await work
        controller.signal.throwIfAborted()
        return
      } finally {
        this.pendingWorkers = undefined
        this.initializing = undefined
      }
    }
    throw new Error("MCP runtime is closed")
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

  private collectSeeds(source: CapabilitySource, serverTools: Record<string, unknown>[]) {
    const seeds: McpCapabilitySeed[] = []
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
        ...(source.policy && { onDemand: true }),
        ...(source.directOnDemand && { directOnDemand: true }),
        visibility: source.visibility,
        sourceKind: source.kind,
        scope: source.scope,
        priority: source.priority,
        pluginId: source.pluginId,
        fallback: source.fallback
      })
    }
    return seeds
  }

  private updateCatalog(cache: CapabilityCache): void {
    const seeds = [
      ...cache.seeds,
      ...Array.from(cache.providers.values()).flatMap((p) => p.seeds ?? [])
    ]
    cache.tools = buildCapabilityAliases(seeds, cache.aliases).sort(
      (left, right) =>
        left.providerDisplayName.localeCompare(right.providerDisplayName) ||
        left.toolName.localeCompare(right.toolName)
    )
    cache.aliasMaps = buildAliasMaps(cache.tools)
    cache.revision = ++this.revision
  }

  private async rebuild(sources: CapabilitySource[], fingerprint: string, signal: AbortSignal) {
    const legacy = sources.filter((source) => !source.policy && !source.bundledPlaywright)
    const cache: CapabilityCache = {
      fingerprint,
      clients: new Map(),
      providers: new Map(),
      browserClients: new Map(),
      aliases: new Map(),
      seeds: [],
      tools: [],
      revision: 0,
      aliasMaps: buildAliasMaps([])
    }
    try {
      // Reserve aliases before any deferred provider starts. Discovery order must
      // never decide which server receives a saved tool's calls.
      const deferred = sources.filter((source) => source.policy)
      // Disabling a deferred connector must not retarget its saved calls
      // to another connector sharing the same normalized name.
      const reserved = getMcpConnectors()
        .filter((c) => !c.enabled)
        .map((c) => ({
          unlisted: (!c.stdioLifecycle || c.stdioLifecycle === "auto") && !c.aliasSlot,
          providerKey: c.id,
          providerDisplayName: c.name || c.id,
          aliasSlot: c.aliasSlot,
          onDemand: Boolean(resolveStdioLifecycle(c))
        }))
      const aliases = (known?: Set<string>) => buildProviderAliases([
        ...reserved,
        ...sources.map((source) => ({
          ...source,
          unlisted: !source.policy && !source.aliasSlot && known?.has(source.providerKey) === false,
          onDemand: Boolean(source.policy)
        }))
      ])
      const describe = (source: CapabilitySource, providerAlias: string): McpDeferredProvider => {
        const { providerKey, providerDisplayName } = source
        return {
          sourceKind: source.kind,
          providerKey,
          providerDisplayName,
          providerAlias,
          ...(source.directOnDemand && { directOnDemand: true }),
          ...(source.implicitConnector && { implicitConnector: true }),
          activePluginId: source.scope === "plugin-active" ? source.pluginId : undefined
        }
      }
      // Attachment turns can bind worker tools during a slow handshake or process retirement.
      // Reserve names only. A call must see the identical descriptor in the final catalog.
      if (deferred.some((source) => source.directOnDemand)) {
        const proposed = aliases()
        this.pendingWorkers = new Map()
        for (const source of deferred) {
          if (!source.directOnDemand) continue
          const alias = proposed.get(source.providerKey)!
          const live = this.providers.get(source.providerKey)
          const unchanged =
            live?.descriptor.providerAlias === alias && live.fingerprint === buildFingerprint([source])
          this.pendingWorkers.set(
            source.providerKey,
            unchanged ? live.descriptor : describe(source, alias)
          )
        }
      }
      await this.retireChanged(sources)
      signal.throwIfAborted()
      for (const source of sources) {
        if (!source.bundledPlaywright) continue
        cache.browserClients.set(
          source.providerKey,
          new DeferredPlaywrightClient(source.providerKey, source.serverConfig as Connection)
        )
        cache.seeds.push(...this.collectSeeds(source, playwrightCatalog.tools))
      }
      // A multi-server adapter continues to the next endpoint after a late handshake.
      // Keep the original serial order, with an invalidation check between providers.
      for (const source of legacy) {
        signal.throwIfAborted()
        let config = source.serverConfig as Connection
        if (source.pythonRoot) {
          try {
            config = await pluginStdioConfig(source)
          } catch (error) {
            console.error("[MCP] 插件 Python 启动失败", source.providerKey, error)
            continue
          }
          signal.throwIfAborted()
        }
        const client = new MultiServerMCPClient({
          throwOnLoadError: false,
          onConnectionError: ({ serverName, error }) => {
            signal.throwIfAborted()
            console.error(`[MCP] failed to connect "${serverName}":`, error)
          },
          useStandardContentBlocks: true,
          mcpServers: { [source.providerKey]: config }
        })
        cache.clients.set(source.providerKey, client)
        // The adapter issues its own tools/list before initialization resolves.
        // Close registered transports immediately, then sweep late handshakes in catch.
        let cancelling: Promise<void> | undefined
        const cancel = () => {
          cancelling = client.close().catch((error) => console.warn("[MCP] close failed:", error))
        }
        signal.addEventListener("abort", cancel, { once: true })
        try {
          await client.initializeConnections()
          signal.throwIfAborted()
          // Keep the transport cancellable while draining the final tools/list on shutdown.
          const tools = await listServerTools(client, source.providerKey)
          signal.throwIfAborted()
          cache.seeds.push(...this.collectSeeds(source, tools))
        } catch (error) {
          signal.throwIfAborted()
          throw error
        } finally {
          signal.removeEventListener("abort", cancel)
          await cancelling
        }
      }

      signal.throwIfAborted()
      if (fingerprint !== buildFingerprint(this.readSources())) {
        throw new Error("MCP configuration changed during initialization")
      }
      cache.aliases = aliases(new Set(cache.seeds.map((seed) => seed.providerKey)))
      for (const source of deferred) {
        const { providerKey, policy, serverConfig } = source
        if (!policy) continue
        const retained = this.providers.get(providerKey)
        const alias = cache.aliases.get(providerKey)!
        const pending = this.pendingWorkers?.get(providerKey)
        const descriptor = pending?.providerAlias === alias ? pending : describe(source, alias)
        if (retained) {
          if (retained.descriptor.providerAlias !== descriptor.providerAlias)
            retained.descriptor = descriptor
          cache.providers.set(providerKey, retained)
          continue
        }
        const config = source.pythonRoot
          ? () => pluginStdioConfig(source)
          : (serverConfig as StdioServerParameters)
        const entry: DeferredEntry = {
          descriptor,
          fingerprint: buildFingerprint([source]),
          connection: new OnDemandStdio(config, policy, (tools) => {
            const current = this.readSources().find((s) => s.providerKey === providerKey)
            if (
              this.providers.get(providerKey) !== entry ||
              !current ||
              entry.fingerprint !== buildFingerprint([current])
            ) {
              throw new Error("MCP configuration changed during discovery")
            }
            entry.seeds = this.collectSeeds(source, tools)
            if (this.cache?.providers.get(providerKey) === entry) this.updateCatalog(this.cache)
          })
        }
        this.providers.set(providerKey, entry)
        cache.providers.set(providerKey, entry)
      }
      this.updateCatalog(cache)
      const previous = this.cache
      this.cache = cache
      if (previous) await this.releaseLegacy(previous)
    } catch (error) {
      await this.releaseLegacy(cache)
      throw error
    }
  }
}

let globalCapabilityService: ManagedMcpCapabilityService | null = null

export function getObservedMcpSlot(id?: string): number | null | undefined {
  return id ? globalCapabilityService?.observedSlot(id) : undefined
}

export function getGlobalMcpCapabilityService(): McpCapabilityService {
  if (!globalCapabilityService) {
    globalCapabilityService = new ManagedMcpCapabilityService()
  }
  return globalCapabilityService
}

/** Saved-script previews run outside a turn and have no active plugin scope. */
export function getPreviewMcpCapabilityService(): McpCapabilityService {
  const base = getGlobalMcpCapabilityService()
  const allowed = (tool: McpCapabilityTool) =>
    !tool.onDemand || tool.directOnDemand || tool.scope !== "plugin-active"
  return {
    listTools: async () => (await base.listTools()).filter(allowed),
    getTool: async (id) => {
      const tool = await base.getTool(id)
      return tool && allowed(tool) ? tool : null
    },
    invoke: async (id, args, signal) => {
      let tool = await base.getTool(id)
      if (!tool) {
        const provider = base
          .deferredProviders?.()
          .find(
            (p) =>
              (!p.activePluginId || p.directOnDemand) && matchesProviderToolId(p.providerAlias, id)
          )
        if (provider && base.discoverProvider) {
          await base.discoverProvider(provider.providerKey, signal)
          tool = await base.getTool(id)
          if (tool?.providerKey !== provider.providerKey)
            throw new Error("MCP preview target unavailable")
        }
      }
      if (!tool || !allowed(tool))
        throw new Error("MCP plugin not active in preview or tool unavailable")
      return base.invoke(tool.capabilityId, args, signal)
    },
    invalidate: (reason) => base.invalidate(reason),
    close: async () => {}
  }
}

export async function invalidateGlobalMcpCapabilityService(reason?: string): Promise<void> {
  if (!globalCapabilityService) return
  await globalCapabilityService.invalidate(reason)
}

export async function closeGlobalMcpCapabilityService(): Promise<void> {
  if (!globalCapabilityService) return
  const previous = globalCapabilityService
  await previous.close()
  if (globalCapabilityService === previous) globalCapabilityService = null
}
