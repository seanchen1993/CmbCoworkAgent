import { createHash } from "crypto"
import { setTimeout as delay } from "node:timers/promises"
import { join } from "path"
import type { Connection, MultiServerMCPClient } from "@langchain/mcp-adapters"
import { shouldSuppressInAppBrowserMcpTool } from "../browser/cdp/in-app-browser-mcp-tools"
import { buildMcpServerConfig } from "../ipc/mcp"
import { getEnabledMcpConnectors, getPlugins, getUserInfo, parseMcpJsonFile } from "../storage"
import type { PluginMcpServerConfig } from "../types"
import { waitForAbort } from "../utils/wait-for-abort"
import { buildAliasMaps, buildCapabilityAliases, type McpCapabilitySeed } from "./aliasing"
import { resolveMcpConnectorKind } from "./connector-kind"
import type {
  McpCapabilityAliasMaps,
  McpFallbackPolicy,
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
  fallback?: McpFallbackPolicy
  serverConfig: Record<string, unknown>
  account: [string, string]
}

interface CapabilityCache {
  fingerprint: string
  tools: McpCapabilityTool[]
  aliasMaps: McpCapabilityAliasMaps
}

interface ProviderConnection {
  source: CapabilitySource
  fingerprint: string
  client: MultiServerMCPClient
  seeds: McpCapabilitySeed[]
  activeCalls: number
  retired: boolean
  closing?: Promise<void>
}

type ProviderFilter = (
  source: Pick<CapabilitySource, "providerKey" | "pluginId" | "providerDisplayName">
) => boolean

function toPluginSources(userInfo: ReturnType<typeof getUserInfo>): CapabilitySource[] {
  const plugins = getPlugins().filter((plugin) => plugin.enabled && plugin.mcpServerCount > 0)
  const sources: CapabilitySource[] = []

  for (const plugin of plugins) {
    const configPath = join(plugin.path, ".mcp.json")
    const servers = parseMcpJsonFile(configPath)
    if (!servers) continue

    for (const [serverName, serverConfig] of Object.entries(servers)) {
      sources.push({
        kind: "plugin",
        account: [userInfo?.sapId ?? "", userInfo?.ystId ?? ""],
        providerKey: `plugin:${plugin.id}/${serverName}`,
        providerDisplayName: serverName,
        visibility: "eager",
        priority: serverConfig.priority ?? 50,
        scope: serverConfig.scope ?? "plugin-active",
        pluginId: plugin.id,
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

function toConnectorSources(userInfo: ReturnType<typeof getUserInfo>): CapabilitySource[] {
  return getEnabledMcpConnectors().map((connector) => {
    const isStdio = resolveMcpConnectorKind(connector) === "stdio"

    return {
      kind: "connector" as const,
      account: [userInfo?.sapId ?? "", userInfo?.ystId ?? ""],
      providerKey: connector.id,
      providerDisplayName: connector.name || connector.id,
      visibility: connector.lazyLoad ? "lazy" : "eager",
      priority: 100,
      scope: "global" as const,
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
        account: source.account,
        providerKey: source.providerKey,
        providerDisplayName: source.providerDisplayName,
        visibility: source.visibility,
        priority: source.priority,
        scope: source.scope,
        pluginId: source.pluginId,
        fallback: source.fallback,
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
  serverClient: NonNullable<Awaited<ReturnType<MultiServerMCPClient["getClient"]>>>
): Promise<Array<Record<string, unknown>>> {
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

class McpDiscoveryInvalidatedError extends Error {}

class ManagedMcpCapabilityService implements McpCapabilityService {
  private cache: CapabilityCache | null = null
  private initPromise: Promise<void> | null = null
  private readonly providers = new Map<string, ProviderConnection>()
  private readonly draining = new Set<ProviderConnection>()
  private generation = 0
  private closed = false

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
    signal?: AbortSignal
  ): Promise<McpInvocationResult> {
    signal?.throwIfAborted()
    await waitForAbort(this.ensureInitialized(), signal)
    signal?.throwIfAborted()

    const tool = this.resolveTool(idOrAlias)
    if (!tool) {
      throw new Error(`MCP tool not found: ${idOrAlias}`)
    }

    const provider = this.providers.get(tool.providerKey)
    if (!provider || provider.retired) throw new Error("MCP provider is unavailable")
    provider.activeCalls++
    let raw: unknown
    try {
      const serverClient = await waitForAbort(provider.client.getClient(tool.providerKey), signal)
      if (!serverClient) {
        throw new Error(`MCP client is unavailable for provider ${tool.providerDisplayName}`)
      }

      raw = await invokeToolWithRetry(
        async (request) => {
          if (provider.retired) throw new Error("MCP provider configuration changed")
          if (!signal) return serverClient.callTool(request)
          // The SDK retains its abort listener after a request settles. Give
          // each attempt its own signal and disconnect it from the side at settlement.
          const requestController = new AbortController()
          const abortRequest = () => requestController.abort(signal.reason)
          signal.addEventListener("abort", abortRequest, { once: true })
          try {
            return await serverClient.callTool(request, undefined, { signal: requestController.signal })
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
    } finally {
      provider.activeCalls--
      if (provider.retired && provider.activeCalls === 0) await this.closeProvider(provider)
    }
    signal?.throwIfAborted()

    const result = normalizeMcpInvocationResult(tool.capabilityId, raw)

    try {
      recordSuccessfulToolExample(tool, result)
    } catch (error) {
      console.warn(`[MCP] failed to persist tool example for "${tool.toolId}":`, error)
    }

    return result
  }

  async invalidate(reason?: string, affected?: ProviderFilter): Promise<void> {
    if (reason) console.log(`[MCP] invalidate requested: ${reason}`)
    this.generation++
    this.cache = null
    const retiring = [...this.providers.values()].filter(p => !affected || affected(p.source))
    await Promise.all(retiring.map(p => this.retireProvider(p)))
  }

  async close(): Promise<void> {
    this.closed = true
    await this.invalidate("close")
    await Promise.all([...this.draining].map(p => this.closeProvider(p)))
    await this.initPromise?.catch(() => {})
  }

  private closeProvider(provider: ProviderConnection): Promise<void> {
    provider.retired = true
    provider.closing ??= provider.client.close()
      .catch(error => console.warn("[MCP] failed to close provider", error))
      .finally(() => this.draining.delete(provider))
    return provider.closing
  }

  private async retireProvider(provider: ProviderConnection): Promise<void> {
    if (provider.retired) return provider.closing
    if (this.providers.get(provider.source.providerKey) === provider) {
      this.providers.delete(provider.source.providerKey)
    }
    provider.retired = true
    this.draining.add(provider)
    if (provider.activeCalls === 0) await this.closeProvider(provider)
  }

  private async ensureInitialized(): Promise<void> {
    while (!this.closed) {
      const sources = this.readSources()
      const fingerprint = buildFingerprint(sources)
      if (this.cache?.fingerprint === fingerprint) return
      if (this.initPromise) {
        try {
          await this.initPromise
        } catch (error) {
          if (!(error instanceof McpDiscoveryInvalidatedError)) throw error
        }
        continue
      }
      this.cache = null
      const pending = this.rebuild(sources, fingerprint, this.generation)
      this.initPromise = pending
      try {
        await pending
        return
      } finally {
        if (this.initPromise === pending) this.initPromise = null
      }
    }
    throw new Error("MCP runtime is closed")
  }

  private readSources(): CapabilitySource[] {
    const user = getUserInfo()
    return [...toConnectorSources(user), ...toPluginSources(user)]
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

  private async openProvider(
    source: CapabilitySource, fingerprint: string
  ): Promise<ProviderConnection | undefined> {
    const { MultiServerMCPClient } = await import("./adapter")
    const client = new MultiServerMCPClient({
      throwOnLoadError: false,
      onConnectionError: ({ serverName, error }) => {
        console.error(`[MCP] failed to connect "${serverName}":`, error)
      },
      useStandardContentBlocks: true,
      mcpServers: { [source.providerKey]: source.serverConfig as Connection }
    })
    const provider: ProviderConnection = {
      source, fingerprint, client, seeds: [], activeCalls: 0, retired: false
    }
    try {
      // getClient initializes the transport before returning its protocol client.
      const serverClient = await client.getClient(source.providerKey)
      if (!serverClient) {
        console.warn(`[MCP] No connected client is available for provider "${source.providerKey}"`)
        await this.closeProvider(provider)
        return undefined
      }
      if (source.serverConfig.transport === "stdio") {
        const previousClose = serverClient.onclose
        serverClient.onclose = () => {
          try {
            previousClose?.call(serverClient)
          } finally {
            if (!provider.retired) {
              if (this.providers.get(source.providerKey) === provider) {
                this.cache = null
                this.generation++
              }
              void this.retireProvider(provider)
            }
          }
        }
      }
      const serverTools = await listServerTools(serverClient)
      const schemaCache = new SchemaCache()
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

        provider.seeds.push({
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
              ? schemaCache.get(rawTool.inputSchema as Record<string, unknown>)
              : undefined,
          outputSchema:
            rawTool.outputSchema && typeof rawTool.outputSchema === "object"
              ? schemaCache.get(rawTool.outputSchema as Record<string, unknown>)
              : undefined,
          visibility: source.visibility,
          sourceKind: source.kind,
          scope: source.scope,
          priority: source.priority,
          pluginId: source.pluginId,
          fallback: source.fallback
        })
      }
      return provider
    } catch (error) {
      await this.closeProvider(provider)
      throw error
    }
  }

  private async rebuild(sources: CapabilitySource[], fingerprint: string, generation: number): Promise<void> {
    const expected = new Map(sources.map(source => [source.providerKey, buildFingerprint([source])]))
    const retiring = [...this.providers.values()].filter(
      provider => expected.get(provider.source.providerKey) !== provider.fingerprint
    )
    await Promise.all(retiring.map(provider => this.retireProvider(provider)))
    const assertCurrent = () => {
      if (this.closed || this.generation !== generation) throw new McpDiscoveryInvalidatedError("MCP configuration changed")
    }
    const opened: ProviderConnection[] = []
    try {
      const seeds: McpCapabilitySeed[] = []
      for (const source of sources) {
        assertCurrent()
        let provider = this.providers.get(source.providerKey)
        if (!provider) {
          provider = await this.openProvider(source, expected.get(source.providerKey)!)
          if (!provider) continue
          opened.push(provider)
          assertCurrent()
          if (provider.retired) throw new McpDiscoveryInvalidatedError("MCP provider disconnected during discovery")
          this.providers.set(source.providerKey, provider)
        }
        for (const seed of provider.seeds) seeds.push(seed)
      }
      assertCurrent()
      if (buildFingerprint(this.readSources()) !== fingerprint) {
        throw new McpDiscoveryInvalidatedError("MCP configuration changed during discovery")
      }
      const tools = buildCapabilityAliases(seeds).sort((left, right) => {
        const providerCompare = left.providerDisplayName.localeCompare(right.providerDisplayName)
        return providerCompare || left.toolName.localeCompare(right.toolName)
      })
      this.cache = { fingerprint, tools, aliasMaps: buildAliasMaps(tools) }
    } catch (error) {
      // Preserve previously published connections. Release clients acquired for a failed catalog.
      await Promise.all(opened.map(provider => this.retireProvider(provider)))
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

export async function invalidateGlobalMcpCapabilityService(reason?: string, affected?: ProviderFilter): Promise<void> {
  if (!globalCapabilityService) return
  await globalCapabilityService.invalidate(reason, affected)
}

export async function closeGlobalMcpCapabilityService(): Promise<void> {
  if (!globalCapabilityService) return
  const previous = globalCapabilityService
  globalCapabilityService = null
  await previous.close()
}
