export interface McpConnectorKindSource {
  kind?: "remote" | "stdio"
  url?: string | null
  command?: string | null
}

export function resolveMcpConnectorKind(
  config?: McpConnectorKindSource | null
): "remote" | "stdio" {
  if (config?.kind === "stdio") return "stdio"
  if (config?.kind === "remote") return "remote"
  return typeof config?.command === "string" && config.command.trim() ? "stdio" : "remote"
}

export type StdioLifecycle = "on-demand" | "idle-5m" | "idle-10m"

// "auto" is an explicit compatibility choice. Omitted settings inherit
// the default on read, including connectors saved before lifecycle support.
export type StdioLifecycleSetting = StdioLifecycle | "auto"

export function isManagedBrowserConnector(name?: string): boolean {
  return name?.trim().toLowerCase() === "in-app-browser"
}

export function parseStdioLifecycle(
  value: unknown,
  name?: string
): StdioLifecycleSetting | undefined {
  if (isManagedBrowserConnector(name)) return undefined
  return value === "auto" || value === "on-demand" || value === "idle-5m" || value === "idle-10m"
    ? value
    : undefined
}

interface StdioTarget extends McpConnectorKindSource {
  args?: string[]
  env?: Record<string, string>
}

// A declaration about one process must not follow a replacement command.
export function sameStdioTarget(a: StdioTarget, b: StdioTarget): boolean {
  return (
    resolveMcpConnectorKind(a) === "stdio" &&
    resolveMcpConnectorKind(b) === "stdio" &&
    a.command === b.command &&
    JSON.stringify(a.args ?? []) === JSON.stringify(b.args ?? []) &&
    Object.keys(a.env ?? {}).length === Object.keys(b.env ?? {}).length &&
    Object.entries(a.env ?? {}).every(([key, value]) => b.env?.[key] === value)
  )
}

interface LifecycleSource extends McpConnectorKindSource {
  name?: string
  stdioLifecycle?: StdioLifecycleSetting
  stdioReconnectSafe?: boolean
}

/** Never infer restart safety from a name, a command, or retryable tool calls. */
export function resolveStdioLifecycle(source: LifecycleSource): StdioLifecycle | undefined {
  if (resolveMcpConnectorKind(source) !== "stdio" || isManagedBrowserConnector(source.name)) {
    return undefined
  }
  const selected = parseStdioLifecycle(source.stdioLifecycle)
  if (selected === "auto") return undefined
  return selected ?? (source.stdioReconnectSafe === true ? "idle-10m" : "on-demand")
}

export const stdioLifecycleLabels: Record<StdioLifecycleSetting, string> = {
  auto: "自动启动（兼容原配置）",
  "on-demand": "按需启动，连接保持到退出",
  "idle-5m": "按需启动，空闲 5 分钟释放",
  "idle-10m": "按需启动，空闲 10 分钟释放"
}

export function stdioLifecycleLabel(source: LifecycleSource): string | undefined {
  if (resolveMcpConnectorKind(source) !== "stdio" || isManagedBrowserConnector(source.name)) {
    return undefined
  }
  const policy = resolveStdioLifecycle(source) ?? "auto"
  return (source.stdioLifecycle ? "" : "默认 · ") + stdioLifecycleLabels[policy]
}

export function matchesProviderToolId(alias: string, id: string): boolean {
  return alias
    ? id.startsWith("mcp__" + alias + "__")
    : id.startsWith("mcp__") && !id.slice(5).includes("__")
}
