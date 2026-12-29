import { createHash } from "node:crypto"
import { DynamicStructuredTool } from "@langchain/core/tools"
import { z } from "zod"
import { isMcpToolBlocked } from "./aliasing"
import type { McpCapabilityService } from "./capability-types"
import { matchesProviderToolId } from "./connector-kind"
import { toEagerToolResponse } from "./result-utils"

// Restricted agents used to receive eager MCP schemas, but cannot have the
// deferred bridge (which also runs saved scripts). Bind each tool to exactly
// one previously eager provider. Building the worker must never start it.
export function createWorkerMcpTools(
  service: McpCapabilityService,
  blocked: ReadonlySet<string>,
  allowed?: readonly string[],
  activePluginIds?: ReadonlySet<string>
): DynamicStructuredTool[] {
  if (
    !blocked.has("invoke_deferred_tool") &&
    (!allowed || allowed.includes("invoke_deferred_tool"))
  )
    return []

  const tools: DynamicStructuredTool[] = []
  for (const provider of service.deferredProviders?.() ?? []) {
    // A plugin-active server could be called lazily to activate it in a
    // normal turn, but it was never eager in a worker before activation.
    const active = () =>
      !provider.activePluginId || activePluginIds?.has(provider.activePluginId.toLowerCase())
    if (!provider.directOnDemand || !active()) continue
    const { providerKey, providerAlias, providerDisplayName } = provider
    const suffix = createHash("sha256").update(providerKey).digest("hex").slice(0, 12)
    const name = "mcp_server_" + providerAlias.slice(0, 36) + "_" + suffix
    const targets = allowed
      ? allowed.filter((id) => matchesProviderToolId(providerAlias, id))
      : [undefined]
    for (const target of targets) {
      if (blocked.has(target ?? name)) continue
      const checkAccess = () => {
        if (!active() || !service.deferredProviders?.().includes(provider)) {
          throw new Error("MCP server changed or unavailable in this scope")
        }
      }
      tools.push(
        new DynamicStructuredTool({
          name: target ?? name,
          description: target
            ? "Call " + target + " on " + providerDisplayName
            : "MCP server " +
              providerDisplayName +
              ". Call with {} to list its available tools and schemas, then provide tool_id and tool_args to call one.",
          schema: target
            ? z.record(z.string(), z.unknown())
            : z.object({
                tool_id: z.string().optional(),
                tool_args: z.record(z.string(), z.unknown()).optional()
              }),
          responseFormat: "content_and_artifact",
          func: async (input, _manager, config) => {
            const signal = config?.signal
            signal?.throwIfAborted()
            const id = target ?? input.tool_id
            if (
              id !== undefined &&
              (typeof id !== "string" ||
                !matchesProviderToolId(providerAlias, id) ||
                blocked.has(id))
            ) {
              throw new Error("MCP tool unavailable to this worker")
            }
            // An unrelated config update clears the shared catalog but
            // retains unchanged descriptors. Rebuild before checking identity.
            if (!service.deferredProviders?.().includes(provider)) await service.listTools()
            signal?.throwIfAborted()
            checkAccess()
            await service.discoverProvider!(providerKey, signal)
            const visible = (await service.listTools()).filter(
              (t) =>
                t.providerKey === providerKey && t.directOnDemand && !isMcpToolBlocked(t, blocked)
            )
            signal?.throwIfAborted()
            checkAccess()
            if (id === undefined) {
              return [
                JSON.stringify(
                  visible.map((t) => ({
                    tool_id: t.toolId,
                    description: t.description,
                    input_schema: t.inputSchema
                  }))
                ),
                []
              ]
            }
            const tool = visible.find((t) => t.toolId === id)
            if (!tool) throw new Error("MCP tool unavailable to this worker")
            const args = target ? input : (input.tool_args ?? {})
            return toEagerToolResponse(
              await service.invoke(tool.capabilityId, args as Record<string, unknown>, signal)
            )
          }
        })
      )
    }
  }
  return tools
}
