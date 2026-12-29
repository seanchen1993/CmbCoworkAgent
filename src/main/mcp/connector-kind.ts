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

// Missing policy deliberately preserves the existing startup and visibility settings.
export type StdioLifecycle = "on-demand" | "idle-5m" | "idle-10m"

export function isManagedBrowserConnector(name?: string): boolean {
  return name?.trim().toLowerCase() === "in-app-browser"
}

export function parseStdioLifecycle(value: unknown, name?: string): StdioLifecycle | undefined {
  if (isManagedBrowserConnector(name)) return undefined
  return value === "on-demand" || value === "idle-5m" || value === "idle-10m" ? value : undefined
}

export const stdioLifecycleLabels: Record<StdioLifecycle, string> = {
  "on-demand": "按需启动，连接保持到退出",
  "idle-5m": "按需启动，空闲 5 分钟释放",
  "idle-10m": "按需启动，空闲 10 分钟释放"
}

export function matchesProviderToolId(alias: string, id: string): boolean {
  return alias
    ? id.startsWith("mcp__" + alias + "__")
    : id.startsWith("mcp__") && !id.slice(5).includes("__")
}
