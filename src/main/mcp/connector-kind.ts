/** Pre-native versions persisted the workbench as a CLI connector. Ignore only
 * the app-generated shapes, including paths from other installs and platforms. */
export function isLegacyWorkbenchConnector(
  config: McpConnectorKindSource & {
    name: string
    args?: string[]
    env?: Record<string, string>
  }
): boolean {
  if (
    config.name.trim().toLowerCase() !== "in-app-browser" ||
    resolveMcpConnectorKind(config) !== "stdio"
  )
    return false
  const args = config.args ?? []
  if (/^npx(?:\.cmd)?$/i.test(config.command ?? "")) {
    const idx = args[1] === "--prefer-offline" ? 2 : 1
    return (
      args[0] === "-y" &&
      /^@playwright\/mcp(?:@[\d.]+)?$/.test(args[idx] ?? "") &&
      (args.length === idx + 1 ||
        (args.length === idx + 2 && args[idx + 1].startsWith("--cdp-endpoint=")))
    )
  }
  return (
    config.env?.ELECTRON_RUN_AS_NODE === "1" &&
    /(?:^|[\\/])@playwright[\\/]mcp[\\/]cli\.js$/i.test(args[0] ?? "") &&
    (args.length === 1 || (args.length === 2 && args[1].startsWith("--cdp-endpoint=")))
  )
}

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
