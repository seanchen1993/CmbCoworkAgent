export type McpToolVisibility = "eager" | "lazy"
export type McpSourceKind = "connector" | "plugin"
export type McpSourceScope = "global" | "plugin-active" | "plugin-installed"

export interface McpFallbackPolicy {
  enabled: boolean
  to?: "global"
  match?: "toolNameAndSchema" | "toolName"
  safeToRetry?: boolean
}

export interface McpDeferredProvider {
  sourceKind?: McpSourceKind
  /** Eligible for an explicitly authorized plugin fallback before migration. */
  implicitConnector?: boolean
  /** Implicit policy on a server previously exposed directly to workers. */
  directOnDemand?: boolean
  providerKey: string
  providerDisplayName: string
  providerAlias: string
  activePluginId?: string
}

export interface McpCapabilityTool {
  directOnDemand?: boolean
  onDemand?: boolean
  capabilityId: string
  toolId: string
  canonicalToolId?: string
  providerKey: string
  providerAlias: string
  providerDisplayName: string
  toolName: string
  description?: string
  inputSchema?: Record<string, unknown>
  outputSchema?: Record<string, unknown>
  visibility: McpToolVisibility
  sourceKind?: McpSourceKind
  scope?: McpSourceScope
  priority?: number
  pluginId?: string
  fallback?: McpFallbackPolicy
}

export interface McpInvocationResult {
  capabilityId: string
  fallbackCapabilityId?: string
  raw: unknown
  text: string
  structuredContent?: unknown
  contentBlocks?: unknown[]
  isError: boolean
}

export interface McpCapabilityService {
  /** Per-consumer access can change independently of the shared provider catalog. */
  scopeKey?(): string
  catalogRevision?(): number
  trackThread?(key: string, threadId: string, busy: (id: string) => boolean): void
  hasDeferredProviders?(): boolean
  /** Names only, for binding restricted attachment workers while the catalog loads. */
  pendingWorkerProviders?(): McpDeferredProvider[] | undefined
  deferredProviders?(): McpDeferredProvider[]
  discoverProvider?(providerKey: string, signal?: AbortSignal): Promise<void>
  listTools(): Promise<McpCapabilityTool[]>
  getSnapshot?(): Promise<{ fingerprint: string; tools: McpCapabilityTool[] }>
  getTool(idOrAlias: string, signal?: AbortSignal): Promise<McpCapabilityTool | null>
  invoke(
    idOrAlias: string,
    args: Record<string, unknown>,
    signal?: AbortSignal,
    options?: McpInvocationOptions
  ): Promise<McpInvocationResult>
  invalidate(reason?: string): Promise<void>
  close(): Promise<void>
}

export interface McpInvocationOptions {
  requireBrowserTarget?: true
  /** Recheck after connecting, and before each transport retry. */
  beforeCall?(tool: McpCapabilityTool): void
}

export interface McpCapabilityAliasMaps {
  capabilityById: Map<string, McpCapabilityTool>
  toolIds: Map<string, McpCapabilityTool>
  canonicalToolIds: Map<string, McpCapabilityTool>
}
