import { createHash } from "node:crypto"
import { DynamicStructuredTool } from "@langchain/core/tools"
import { z } from "zod"
import { waitForAbort } from "../utils/wait-for-abort"
import { isMcpToolBlocked } from "./aliasing"
import type { McpCapabilityService } from "./capability-types"
import { matchesProviderToolId } from "./connector-kind"
import { toEagerToolResponse } from "./result-utils"

// The deferred route needs discovery, schema inspection and invocation.
// Keep formerly eager providers reachable without granting missing bridge tools.
export function createWorkerMcpTools(
  service: McpCapabilityService,
  blocked: ReadonlySet<string>,
  allowed?: readonly string[],
  activePluginIds?: ReadonlySet<string>
): DynamicStructuredTool[] {
  const canUse = (name: string) => !blocked.has(name) && (!allowed || allowed.includes(name))
  if (canUse("search_tool") && canUse("inspect_tool") && canUse("invoke_deferred_tool")) return []

  const tools: DynamicStructuredTool[] = []
  const pending = service.pendingWorkerProviders?.()
  for (const provider of pending ?? service.deferredProviders?.() ?? []) {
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
      const unavailable = target
        ? "MCP tool unavailable to this worker"
        : "MCP tool unavailable to this worker. For the authorized list, call this same tool " +
          "with exactly {} at the top level (omit tool_id and tool_args). Use only a returned tool_id."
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
            : "Use this tool for " +
              providerDisplayName +
              ". First call this tool with exactly {} (no parameters) to list available methods. " +
              "Then call this same tool with the full tool_id from the list and matching tool_args. " +
              "Never guess a method name.",
          schema: target
            ? z.record(z.string(), z.unknown())
            : z.object({
                tool_id: z
                  .string()
                  .optional()
                  .describe("Omit for discovery. Copy a listed full ID."),
                tool_args: z
                  .record(z.string(), z.unknown())
                  .optional()
                  .describe("Omit for discovery. Supply arguments for the selected method.")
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
              throw new Error(unavailable)
            }
            // An unrelated config update clears the shared catalog but
            // retains unchanged descriptors. Rebuild before checking identity.
            if (pending || !service.deferredProviders?.().includes(provider)) {
              await waitForAbort(service.listTools(), signal)
            }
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
            if (!tool) throw new Error(unavailable)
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
