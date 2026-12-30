import type { McpCapabilityService, McpCapabilityTool } from "../mcp/capability-types"
import type { McpConnectorConfig } from "../types"

type BotMcpRole = "communication" | "execution"

/** The workbench browser has a global target; Bot browsing must use its own owner-bound tools. */
function isWorkbenchComputer(
  tool: Pick<McpCapabilityTool, "providerKey" | "providerDisplayName" | "toolName">
): boolean {
  return /browser|playwright|puppeteer|selenium|computer/i.test(
    `${tool.providerKey} ${tool.providerDisplayName} ${tool.toolName}`
  )
}

/** The picker never needs server addresses, process arguments or credentials. */
export function botConnectorChoices(connectors: McpConnectorConfig[]) {
  return connectors.flatMap(({ id, name, enabled, kind }) =>
    isWorkbenchComputer({ providerKey: id, providerDisplayName: name, toolName: "" })
      ? []
      : [{ id, name, enabled, kind }]
  )
}

function isWebPageReader(tool: McpCapabilityTool): boolean {
  // A connector can have an opaque ID and a plugin can bundle unrelated domain tools.
  // Match the reader's advertised name or dedicated server, not arbitrary description text.
  const readerName =
    /(?:^|[^a-z0-9])(?:web[-_ ]?fetch|(?:fetch|read)[-_ ]?(?:url|web[-_ ]?page))(?:$|[^a-z0-9])/i
  const server = tool.providerKey.slice(tool.providerKey.lastIndexOf("/") + 1)
  if ([tool.toolName, tool.providerDisplayName, server].some((name) => readerName.test(name)))
    return true
  const properties = tool.inputSchema?.properties
  return (
    /^fetch(?:[_-]?(?:html|markdown|text|json))?$/i.test(tool.toolName) &&
    typeof properties === "object" &&
    properties !== null &&
    "url" in properties
  )
}

export function createBotMcpScope(
  base: McpCapabilityService,
  role: BotMcpRole,
  connectorIds: () => string[] | null
): McpCapabilityService {
  function denial(tool: McpCapabilityTool, ids: Set<string> | null) {
    // Plugin servers follow their own activation policy. Legacy tools without a
    // source kind must still match the exact connector ID.
    if (tool.sourceKind !== "plugin" && ids && !ids.has(tool.providerKey))
      return "当前 Bot 会话未获准使用此连接应用"
    if (
      isWorkbenchComputer(tool) ||
      (tool.onDemand && /chrome[-_ ]?devtools/i.test(tool.providerDisplayName))
    )
      return "Bot 无权操作工作台的共享电脑目标，请在对应任务的浏览器中处理"
    if (role === "communication" && isWebPageReader(tool)) return "请将网页读取交给独立任务"
    return null
  }
  function scoped(tool: McpCapabilityTool, ids: Set<string> | null): McpCapabilityTool | null {
    if (denial(tool, ids)) return null
    if (tool.directOnDemand && isWebPageReader(tool)) return { ...tool, directOnDemand: false }
    return role === "execution" && tool.visibility !== "lazy" && isWebPageReader(tool)
      ? { ...tool, visibility: "lazy" }
      : tool
  }
  function catalog(tools: McpCapabilityTool[], ids: string[] | null) {
    const allowed = ids && new Set(ids)
    return tools.map((tool) => scoped(tool, allowed)).filter((tool) => tool !== null)
  }
  function authorize(tool: McpCapabilityTool) {
    const ids = connectorIds()
    const reason = denial(tool, ids && new Set(ids))
    if (reason) throw new Error(reason)
  }

  const deferredProviders = () => {
    const ids = connectorIds()
    const allowed = ids && new Set(ids)
    return (base.deferredProviders?.() ?? []).filter((provider) => {
      // Exclude known workbench or communication-restricted providers before connecting.
      return (
        scoped(
          {
            ...provider,
            onDemand: true,
            toolId: "",
            capabilityId: "",
            toolName: "",
            visibility: "lazy"
          },
          allowed
        ) !== null
      )
    })
  }
  return {
    catalogRevision: base.catalogRevision?.bind(base),
    trackThread: base.trackThread?.bind(base),
    deferredProviders,
    discoverProvider: async (key, signal) => {
      if (!base.discoverProvider || !deferredProviders().some((p) => p.providerKey === key)) {
        throw new Error("Bot 无权启动此 MCP 服务")
      }
      await base.discoverProvider(key, signal)
    },
    scopeKey: () => JSON.stringify(connectorIds()),
    listTools: async () => catalog(await base.listTools(), connectorIds()),
    getSnapshot: base.getSnapshot
      ? async () => {
          const snapshot = await base.getSnapshot!()
          const ids = connectorIds()
          return {
            fingerprint: `${snapshot.fingerprint}:bot-scope-v3:${role}:${JSON.stringify(ids)}`,
            tools: catalog(snapshot.tools, ids)
          }
        }
      : undefined,
    getTool: async (id) => {
      const tool = await base.getTool(id)
      const ids = connectorIds()
      return tool && scoped(tool, ids && new Set(ids))
    },
    invoke: async (id, args, signal) => {
      // Resolve again at invocation: old discovery snapshots and aliases confer no authority.
      signal?.throwIfAborted()
      const tool = await base.getTool(id)
      if (!tool) throw new Error("连接应用工具已不可用")
      authorize(tool)
      return base.invoke(tool.capabilityId, args, signal, { beforeCall: authorize })
    },
    invalidate: (reason) => base.invalidate(reason),
    // The application owns the shared connector pool; a Bot cannot close other users of it.
    close: async () => {}
  }
}
