/**
 * Tool Search Tool - MCP Tool Discovery and Lazy Loading
 *
 * This module implements a three-tool architecture for handling large MCP tool libraries:
 * - search_tool: Search for lazily loaded MCP tools
 * - inspect_tool: Inspect tool schemas and script signatures
 * - invoke_deferred_tool: Execute a deferred MCP tool or saved tool
 */

import { matchesProviderToolId } from "../../mcp/connector-kind"
import { tool } from "langchain"
import { z } from "zod"
import { CodeExecEngine } from "../../code-exec/engine"
import { LocalProcessRunner } from "../../code-exec/runner"
import {
  getSavedCodeExecTool,
  listSavedCodeExecTools,
  parseCodeExecOutputValue,
  type SavedCodeExecTool
} from "../../code-exec/saved-tool-store"
import type { McpCapabilityService, McpCapabilityTool } from "../../mcp/capability-types"
import {
  getMcpErrorMessage,
  getUsefulMcpResultData,
  projectMcpResultData
} from "../../mcp/result-utils"
import {
  deriveFieldPathsFromJsonSchema,
  deriveFieldPathsFromValue,
  hasProjectionOptions,
  projectResultData,
  type ResultProjectionOptions
} from "../../mcp/result-projection"
import { renderToolHints } from "../../mcp/type-hints"
import { getStoredToolExample } from "../../mcp/tool-example-store"
import { waitForAbort } from "../../utils/wait-for-abort"
import { prepareChineseTokenizer } from "./tool-search/chinese-tokenizer"
import {
  buildMcpToolSearchDoc,
  buildSavedToolSearchDoc,
  findExactToolIdOrNameMatches,
  matchesExactSearchValue,
  searchToolDocs,
  type ToolSearchDoc,
  type ToolSearchCaller
} from "./tool-search/search-strategy"
import { isHookHaltError } from "../../hooks/halt"
import { isFailureFuseHaltError } from "../failure-fuse"

const invokeDeferredToolSchema = z.object({
  tool_id: z
    .string()
    .describe(
      "Exact deferred-only tool_id returned by search_tool or listed in <deferred-tool-ids>"
    ),
  tool_args: z
    .object({})
    .passthrough()
    .describe(
      'Tool arguments matching the schema returned by inspect_tool(caller="invoke_deferred_tool")'
    ),
  required_fields: z
    .array(z.string())
    .max(80)
    .optional()
    .describe(
      "Optional data field paths to keep in the result, e.g. items[].id or data.records[].score"
    ),
  max_result_chars: z
    .number()
    .int()
    .positive()
    .max(200_000)
    .optional()
    .describe("Optional maximum characters returned to the model after field projection"),
  max_array_items: z
    .number()
    .int()
    .positive()
    .max(1_000)
    .optional()
    .describe("Optional maximum items to keep for arrays during projection")
})

interface ToolSearchContext {
  workspacePath: string
  threadId?: string
}

interface ToolSearchOptions {
  codeExecRouteEnabled: boolean
  savedToolsEnabled: boolean
  deferredRouteEnabled: boolean
}

type SearchToolEntry = {
  toolId: string
  source: "mcp" | "saved_tool"
  allowCallers: ToolSearchCaller[]
  description?: string
}

function projectionOptionsFromInput(input: {
  required_fields?: string[]
  max_result_chars?: number
  max_array_items?: number
}): ResultProjectionOptions {
  return {
    requiredFields: input.required_fields,
    maxChars: input.max_result_chars,
    maxArrayItems: input.max_array_items
  }
}

function normalizeStoredExampleDataPath(path: string): string {
  if (path === "data[]") return "[]"
  if (path.startsWith("data[].")) return `[]${path.slice("data[]".length)}`
  if (path.startsWith("data.")) return path.slice("data.".length)
  return path
}

function normalizeExampleFieldPaths(example: unknown): string[] {
  return deriveFieldPathsFromValue(example)
    .map(normalizeStoredExampleDataPath)
    .filter((path) => path !== "ok" && path !== "data" && !path.startsWith("error"))
}

function buildProjectedSuccessPayload(
  data: unknown,
  projectionOptions: ResultProjectionOptions,
  extraMetadata?: Record<string, unknown>
): Record<string, unknown> {
  if (!hasProjectionOptions(projectionOptions) && !extraMetadata) {
    return { ok: true, data }
  }

  const projected = projectResultData(data, projectionOptions)
  return {
    ok: true,
    data: projected.data,
    _projection: {
      ...projected.metadata,
      ...(extraMetadata ?? {})
    }
  }
}

interface SearchDocCacheEntry {
  snapshot: string
  docs: ToolSearchDoc[]
}

function buildMcpSearchSnapshot(tools: McpCapabilityTool[]): string {
  return JSON.stringify(
    tools.map((tool) => [
      tool.capabilityId,
      tool.toolId,
      tool.toolName,
      tool.providerDisplayName,
      tool.providerAlias,
      tool.description ?? "",
      tool.visibility
    ])
  )
}

function buildSavedToolSearchSnapshot(tools: SavedCodeExecTool[]): string {
  return JSON.stringify(tools.map((tool) => [tool.toolId, tool.description, tool.dependencies]))
}

function getCachedMcpSearchDocs(
  cache: SearchDocCacheEntry,
  snapshot: string,
  tools: McpCapabilityTool[],
  options: ToolSearchOptions
): ToolSearchDoc[] {
  if (cache.snapshot === snapshot) return cache.docs

  cache.docs = tools.map((tool) =>
    buildMcpToolSearchDoc(tool, {
      allowCallers: getMcpToolAllowCallers(tool, options)
    })
  )
  cache.snapshot = snapshot
  return cache.docs
}

function getCachedSavedToolSearchDocs(
  cache: SearchDocCacheEntry,
  snapshot: string,
  tools: SavedCodeExecTool[]
): ToolSearchDoc[] {
  if (cache.snapshot === snapshot) return cache.docs

  cache.docs = tools.map((tool) => buildSavedToolSearchDoc(tool))
  cache.snapshot = snapshot
  return cache.docs
}

function getMcpToolAllowCallers(
  tool: McpCapabilityTool,
  options: ToolSearchOptions
): ToolSearchCaller[] {
  const allowCallers: ToolSearchCaller[] = []
  if (tool.visibility === "lazy") allowCallers.push("invoke_deferred_tool")
  if (options.codeExecRouteEnabled) allowCallers.push("code_exec")
  return allowCallers
}

function toMcpSearchToolEntry(
  tool: McpCapabilityTool,
  options: ToolSearchOptions
): SearchToolEntry {
  return {
    toolId: tool.toolId,
    source: "mcp",
    allowCallers: getMcpToolAllowCallers(tool, options),
    description: tool.description
  }
}

function toSavedSearchToolEntry(tool: SavedCodeExecTool): SearchToolEntry {
  return {
    toolId: tool.toolId,
    source: "saved_tool",
    allowCallers: ["invoke_deferred_tool"],
    description: tool.description
  }
}

function findExactSearchMatches(
  query: string,
  searchableMcpTools: McpCapabilityTool[],
  savedTools: SavedCodeExecTool[],
  options: ToolSearchOptions,
  maxResults: number
): SearchToolEntry[] {
  const exactMatches = new Map<string, SearchToolEntry>()

  const addMcpMatches = (tools: McpCapabilityTool[]): void => {
    for (const tool of findExactToolIdOrNameMatches(tools, query)) {
      exactMatches.set(tool.toolId, toMcpSearchToolEntry(tool, options))
    }
  }

  const addSavedToolMatches = (): void => {
    for (const tool of savedTools) {
      if (!matchesExactSearchValue(tool.toolId, query)) continue
      exactMatches.set(tool.toolId, toSavedSearchToolEntry(tool))
    }
  }

  addMcpMatches(searchableMcpTools)
  addSavedToolMatches()
  return Array.from(exactMatches.values()).slice(0, maxResults)
}

async function getMissingSavedToolDependencies(
  service: McpCapabilityService,
  dependencies: string[],
  signal?: AbortSignal
): Promise<string[]> {
  signal?.throwIfAborted()
  if (dependencies.length === 0) return []

  const availableTools = await service.listTools()
  const availableToolIds = new Set(availableTools.map((tool) => tool.toolId))
  const missing: string[] = []
  for (const dependency of dependencies) {
    signal?.throwIfAborted()
    if (availableToolIds.has(dependency)) continue
    if (
      service
        .deferredProviders?.()
        .some((p) => matchesProviderToolId(p.providerAlias, dependency)) &&
      (await service.getTool(dependency, signal))?.toolId === dependency
    )
      continue
    missing.push(dependency)
  }
  return missing
}

function createCallerSchema(allowedCallers: ToolSearchCaller[], description: string) {
  return z
    .enum(allowedCallers as [ToolSearchCaller, ...ToolSearchCaller[]])
    .optional()
    .default(allowedCallers[0])
    .describe(description)
}

function createSearchCallerSchema(options: ToolSearchOptions) {
  const allowedCallers: ToolSearchCaller[] = options.codeExecRouteEnabled
    ? ["invoke_deferred_tool", "code_exec"]
    : ["invoke_deferred_tool"]

  return z.object({
    query: z
      .string()
      .describe(
        "tool in `<deferred-tool-ids>` or normalized capability phrase. For example: 'github issue create', 'search wiki detail', or '团队 风险 列表'. Prefer full words over abbreviations. For caller=invoke_deferred_tool, search only deferred-only tools."
      ),
    max_results: z.number().optional().default(5).describe("Maximum number of results to return"),
    caller: createCallerSchema(
      allowedCallers,
      options.codeExecRouteEnabled
        ? "Which route this search is for. Use invoke_deferred_tool only to discover deferred tools. Use code_exec only after you have already decided to write a code_exec script and need MCP tool_ids for that script."
        : "Which route this search is for. The only valid value is invoke_deferred_tool, which searches deferred-only tools."
    )
  })
}

function createInspectCallerSchema(allowedCallers: ToolSearchCaller[]) {
  return z.object({
    tool_ids: z.array(z.string()).describe("tool_ids to inspect"),
    caller: createCallerSchema(
      allowedCallers,
      allowedCallers.length === 2
        ? "Which route this inspection is for. Use invoke_deferred_tool only for deferred tools before invoke_deferred_tool. Use code_exec only after you have already decided to write a code_exec script and need MCP schemas or call examples."
        : allowedCallers[0] === "code_exec"
          ? "Which route this inspection is for. The only valid value is code_exec. Use it only when authoring a code_exec script."
          : "Which route this inspection is for. The only valid value is invoke_deferred_tool, which is only for deferred-only tools and saved tools before invoke_deferred_tool."
    )
  })
}

export function createSearchTool(service: McpCapabilityService, options: ToolSearchOptions) {
  const directory = () =>
    (service.deferredProviders?.() ?? []).map((p) => ({
      name: p.providerDisplayName,
      query: "provider:" + (p.providerAlias || "id-" + p.providerKey)
    }))
  const providers = directory()
  const providerHint = providers.length
    ? " To list tools for one on-demand server, use its exact query. Servers: " +
      JSON.stringify(providers)
    : ""
  const lazyMcpDocCache: SearchDocCacheEntry = { snapshot: "", docs: [] }
  const allMcpDocCache: SearchDocCacheEntry = { snapshot: "", docs: [] }
  const savedToolDocCache: SearchDocCacheEntry = { snapshot: "", docs: [] }

  return tool(
    async (input, config) => {
      const caller = String(input.caller ?? "invoke_deferred_tool")
      const isCodeExecCaller = options.codeExecRouteEnabled && caller === "code_exec"
      let allMcpTools = await service.listTools()
      const query = input.query.trim()
      if (
        /^mcp__\w+$/.test(query) &&
        !allMcpTools.some((tool) => tool.toolId === query) &&
        service.deferredProviders?.().some((p) => matchesProviderToolId(p.providerAlias, query))
      ) {
        // Match the same scoped, qualified IDs as inspect and saved scripts.
        if (await service.getTool(query, config?.signal)) allMcpTools = await service.listTools()
      }
      const provider = service
        .deferredProviders?.()
        .find(
          (p) => input.query.trim() === "provider:" + (p.providerAlias || "id-" + p.providerKey)
        )
      if (provider && service.discoverProvider) {
        await service.discoverProvider(provider.providerKey, config?.signal)
        const tools = (await service.listTools())
          .filter(
            (t) =>
              t.providerKey === provider.providerKey &&
              (isCodeExecCaller || t.visibility === "lazy")
          )
          .map((t) => ({
            tool_id: t.toolId,
            source: "mcp",
            allow_callers: getMcpToolAllowCallers(t, options),
            description: (t.description ?? "").slice(0, 200)
          }))
        const limit = Math.max(1, Math.min(100, Math.floor(input.max_results ?? 5)))
        return JSON.stringify({
          tools: tools.slice(0, limit),
          ...(tools.length > limit && {
            total: tools.length,
            hint: "Search by capability phrase to narrow these newly indexed tools."
          })
        })
      }
      const searchableMcpTools = allMcpTools.filter(
        (tool) => isCodeExecCaller || tool.visibility === "lazy"
      )
      const savedTools =
        !options.savedToolsEnabled || isCodeExecCaller ? [] : listSavedCodeExecTools()
      const exactMatches = findExactSearchMatches(
        input.query,
        searchableMcpTools,
        savedTools,
        options,
        input.max_results ?? 5
      )

      if (exactMatches.length > 0) {
        return JSON.stringify(
          {
            tools: exactMatches.map((tool) => ({
              tool_id: tool.toolId,
              source: tool.source,
              allow_callers: tool.allowCallers,
              description: (tool.description ?? "").slice(0, 200)
            }))
          },
          null,
          2
        )
      }

      const mcpCache = isCodeExecCaller ? allMcpDocCache : lazyMcpDocCache
      const mcpSnapshot = buildMcpSearchSnapshot(searchableMcpTools)
      const savedSnapshot = savedTools.length ? buildSavedToolSearchSnapshot(savedTools) : ""
      config?.signal?.throwIfAborted()
      const preparing = prepareChineseTokenizer(
        input.query,
        mcpCache.snapshot === mcpSnapshot ? "" : mcpSnapshot,
        savedToolDocCache.snapshot === savedSnapshot ? "" : savedSnapshot
      )
      if (preparing) await waitForAbort(preparing, config?.signal)
      const mcpDocs = getCachedMcpSearchDocs(mcpCache, mcpSnapshot, searchableMcpTools, options)
      const savedDocs = savedTools.length
        ? getCachedSavedToolSearchDocs(savedToolDocCache, savedSnapshot, savedTools)
        : []

      const tools: SearchToolEntry[] = searchToolDocs(
        [...mcpDocs, ...savedDocs],
        input.query,
        input.max_results ?? 5
      ).map((doc) => ({
        toolId: doc.toolId,
        source: doc.source,
        allowCallers: doc.allowCallers,
        description: doc.description
      }))

      return JSON.stringify(
        {
          ...(directory().length ? { on_demand_servers: directory() } : {}),
          tools: tools.map((tool) => ({
            tool_id: tool.toolId,
            source: tool.source,
            allow_callers: tool.allowCallers,
            description: (tool.description ?? "").slice(0, 200)
          }))
        },
        null,
        2
      )
    },
    {
      name: "search_tool",
      description:
        (options.codeExecRouteEnabled
          ? "Search deferred tools by capability phrase or exact tool_id. For caller=invoke_deferred_tool, search only deferred tools. For caller=code_exec, search MCP tools only after you have already decided to author a code_exec script. Returns each tool's source and allow_callers."
          : "Search deferred tools for invoke_deferred_tool by capability phrase or exact tool_id. Search only deferred tools. Returns each tool's source and allow_callers.") +
        providerHint,
      schema: createSearchCallerSchema(options)
    }
  )
}

export function createInspectTool(service: McpCapabilityService, options: ToolSearchOptions) {
  const allowedCallers: ToolSearchCaller[] = [
    ...(options.deferredRouteEnabled ? ["invoke_deferred_tool" as const] : []),
    ...(options.codeExecRouteEnabled ? ["code_exec" as const] : [])
  ]

  return tool(
    async (input, config) => {
      config?.signal?.throwIfAborted()
      const caller = String(input.caller ?? allowedCallers[0])
      const loadedTools = await Promise.all(
        input.tool_ids.map(async (idOrAlias) => {
          const savedTool = getSavedCodeExecTool(idOrAlias, { includeDisabled: true })
          if (savedTool) {
            if (!options.savedToolsEnabled) {
              return {
                tool_id: savedTool.toolId,
                source: "saved_tool",
                allow_callers: ["invoke_deferred_tool"],
                error: "Saved tools are disabled in settings."
              }
            }

            if (!savedTool.enabled) {
              return {
                tool_id: savedTool.toolId,
                source: "saved_tool",
                allow_callers: ["invoke_deferred_tool"],
                error: "Saved tool is disabled."
              }
            }

            if (caller === "code_exec") {
              return {
                tool_id: savedTool.toolId,
                source: "saved_tool",
                allow_callers: ["invoke_deferred_tool"],
                error:
                  "Saved code_exec tools cannot be called from code_exec. Load the underlying MCP tool instead."
              }
            }

            return {
              tool_id: savedTool.toolId,
              source: "saved_tool",
              allow_callers: ["invoke_deferred_tool"],
              schema: savedTool.inputSchema
            }
          }

          const resolved = await service.getTool(idOrAlias, config?.signal)
          if (!resolved) {
            return {
              tool_id: idOrAlias,
              source: "mcp",
              allow_callers: [],
              error:
                caller === "code_exec"
                  ? "Only MCP tools may be inspected for code_exec. Saved tools, built-in tools, and other non-MCP tools are not allowed."
                  : "Tool not found"
            }
          }

          if (caller === "invoke_deferred_tool" && resolved.visibility !== "lazy") {
            return {
              tool_id: resolved.toolId,
              source: "mcp",
              allow_callers: getMcpToolAllowCallers(resolved, options),
              error:
                "This MCP tool is already directly callable from the tool list. Call it directly instead of using the deferred workflow."
            }
          }

          const loadedTool: Record<string, unknown> = {
            tool_id: resolved.toolId,
            source: "mcp",
            allow_callers: getMcpToolAllowCallers(resolved, options),
            schema: resolved.inputSchema,
            output_schema: resolved.outputSchema
          }

          if (caller === "invoke_deferred_tool") {
            const fieldHints = deriveFieldPathsFromJsonSchema(resolved.outputSchema)
            const storedExample = getStoredToolExample(resolved)
            const exampleFieldPaths = storedExample
              ? normalizeExampleFieldPaths(storedExample.resultExample)
              : []

            if (fieldHints.length > 0) loadedTool.field_hints = fieldHints
            if (exampleFieldPaths.length > 0) loadedTool.example_field_paths = exampleFieldPaths
          }

          if (caller === "code_exec") {
            const storedExample = getStoredToolExample(resolved)
            const hints = renderToolHints(resolved)

            loadedTool.code_exec = {
              call_example: hints.callExample,
              ...(storedExample ? { result_example: storedExample.resultExample } : {})
            }
          }

          return loadedTool
        })
      )

      return JSON.stringify(
        {
          loaded_tools: loadedTools
        },
        null,
        2
      )
    },
    {
      name: "inspect_tool",
      description:
        allowedCallers.length === 2
          ? "Inspect discovered tool_ids. Use caller=invoke_deferred_tool only for deferred-only tools and saved tools before invoke_deferred_tool. Use caller=code_exec only after you have already decided to write a code_exec script and need MCP schemas or call examples. Do not use inspect_tool before an ordinary direct call to a callable tool."
          : allowedCallers[0] === "code_exec"
            ? "Inspect discovered MCP tool_ids only when authoring a code_exec script. Returns loaded_tools[] with schema, output_schema, and code_exec call hints. Do not use inspect_tool before an ordinary direct call to a callable tool."
            : "Inspect discovered deferred-only tool_ids and saved tool_ids before invoke_deferred_tool. Do not use inspect_tool for ordinary direct calls to tools already present in the callable tool list.",
      schema: createInspectCallerSchema(allowedCallers)
    }
  )
}

export function createInvokeDeferredTool(
  service: McpCapabilityService,
  context: ToolSearchContext,
  options: ToolSearchOptions
) {
  const engine = new CodeExecEngine(new LocalProcessRunner(service))

  return tool(
    async (input, config) => {
      config?.signal?.throwIfAborted()
      const projectionOptions = projectionOptionsFromInput(input)
      const savedTool = getSavedCodeExecTool(input.tool_id, { includeDisabled: true })
      if (savedTool) {
        if (!options.savedToolsEnabled) {
          return JSON.stringify(
            {
              ok: false,
              error: "Saved tools are disabled in settings."
            },
            null,
            2
          )
        }

        if (!savedTool.enabled) {
          return JSON.stringify(
            {
              ok: false,
              error: "Saved tool is disabled."
            },
            null,
            2
          )
        }

        const missingDependencies = await getMissingSavedToolDependencies(
          service,
          savedTool.dependencies,
          config?.signal
        )
        config?.signal?.throwIfAborted()
        if (missingDependencies.length > 0) {
          const dependencyList = missingDependencies.join(", ")
          return JSON.stringify(
            {
              ok: false,
              error:
                `Saved tool dependency unavailable: ${dependencyList}. ` +
                "The underlying MCP connector or tool is not currently enabled. " +
                "Re-enable the connector, then retry this saved tool."
            },
            null,
            2
          )
        }

        const result = await engine.execute({
          signal: config?.signal,
          code: savedTool.code,
          params: input.tool_args ?? {},
          timeoutMs: savedTool.timeoutMs,
          workspacePath: context.workspacePath,
          threadId: context.threadId
        })

        if (!result.ok) {
          return JSON.stringify(
            {
              ok: false,
              error: result.error || result.output
            },
            null,
            2
          )
        }

        const data = parseCodeExecOutputValue(result.output)
        const requiredFields = projectionOptions.requiredFields?.filter(Boolean) ?? []
        const requiredFieldsIgnored =
          requiredFields.length > 0 && (typeof data !== "object" || data === null)

        const savedToolProjectionOptions = requiredFieldsIgnored
          ? {
              maxChars: projectionOptions.maxChars,
              maxArrayItems: projectionOptions.maxArrayItems
            }
          : projectionOptions

        return JSON.stringify(
          buildProjectedSuccessPayload(
            data,
            savedToolProjectionOptions,
            requiredFieldsIgnored
              ? {
                  requiredFieldsIgnored: true,
                  ignoredReason:
                    "Saved tool output is plain text, so required_fields could not be applied."
                }
              : undefined
          ),
          null,
          2
        )
      }

      const resolvedTool = await service.getTool(input.tool_id, config?.signal)
      config?.signal?.throwIfAborted()
      if (!resolvedTool) {
        return JSON.stringify(
          {
            ok: false,
            error: `Tool not found: ${input.tool_id}`
          },
          null,
          2
        )
      }

      if (resolvedTool.visibility !== "lazy") {
        return JSON.stringify(
          {
            ok: false,
            error: `Tool ${resolvedTool.toolId} is already directly callable from the tool list. Call it directly instead of using invoke_deferred_tool.`
          },
          null,
          2
        )
      }

      try {
        const result = resolvedTool.onDemand
          ? await service.invoke(resolvedTool.capabilityId, input.tool_args ?? {}, config?.signal)
          : await service.invoke(input.tool_id, input.tool_args ?? {})

        if (result.isError) {
          return JSON.stringify(
            {
              ok: false,
              error: getMcpErrorMessage(result)
            },
            null,
            2
          )
        }

        if (!hasProjectionOptions(projectionOptions)) {
          // Previously direct tools can return screenshots alongside text.
          // Keep native content blocks instead of dropping or stringifying media.
          if (
            resolvedTool.directOnDemand &&
            result.contentBlocks?.some(
              (block) =>
                block && typeof block === "object" && "type" in block && block.type !== "text"
            )
          )
            return result.contentBlocks
          return JSON.stringify(
            {
              ok: true,
              data: getUsefulMcpResultData(result),
              // Hook and fallback notices are appended to the original text.
              // A structured payload must not hide them after migration.
              ...(resolvedTool.directOnDemand &&
                result.structuredContent !== undefined &&
                result.text && { text: result.text })
            },
            null,
            2
          )
        }

        const projected = projectMcpResultData(result, projectionOptions)
        return JSON.stringify(
          {
            ok: true,
            data: projected.data,
            _projection: projected.metadata
          },
          null,
          2
        )
      } catch (error) {
        if (isHookHaltError(error) || isFailureFuseHaltError(error)) throw error
        const message = error instanceof Error ? error.message : String(error)
        return JSON.stringify(
          {
            ok: false,
            error: message
          },
          null,
          2
        )
      }
    },
    {
      name: "invoke_deferred_tool",
      description:
        'Execute a deferred-only MCP tool or saved tool by tool_id. You must inspect the tool first with inspect_tool(caller="invoke_deferred_tool") and use the exact returned schema. Do not use this for tools that are already directly callable from the tool list. Returns { ok: true, data } on success or { ok: false, error } on failure.',
      schema: invokeDeferredToolSchema
    }
  )
}

export async function createToolSearchTools(
  service: McpCapabilityService,
  context: ToolSearchContext,
  options?: Partial<ToolSearchOptions>,
  initial?: { tools: McpCapabilityTool[]; pending: boolean }
): Promise<unknown[]> {
  const codeExecRouteEnabled = options?.codeExecRouteEnabled === true
  const savedToolsEnabled = options?.savedToolsEnabled !== false
  const tools = initial?.tools ?? await service.listTools()
  const savedTools = savedToolsEnabled ? listSavedCodeExecTools() : []
  const lazyTools = tools.filter((tool) => tool.visibility === "lazy")
  const hasMcpTools = tools.length > 0
  const hasLazyTools =
    lazyTools.length > 0 ||
    initial?.pending === true ||
    (service.hasDeferredProviders?.() ?? Boolean(service.deferredProviders?.().length))
  const hasSavedTools = savedTools.length > 0
  const needsDeferredBridge = hasLazyTools || hasSavedTools
  const shouldInjectInspectTool = needsDeferredBridge || (codeExecRouteEnabled && hasMcpTools)

  if (!shouldInjectInspectTool) return []

  if (!needsDeferredBridge) {
    return [
      createInspectTool(service, {
        codeExecRouteEnabled,
        savedToolsEnabled,
        deferredRouteEnabled: false
      })
    ]
  }

  return [
    createSearchTool(service, {
      codeExecRouteEnabled,
      savedToolsEnabled,
      deferredRouteEnabled: true
    }),
    createInspectTool(service, {
      codeExecRouteEnabled,
      savedToolsEnabled,
      deferredRouteEnabled: true
    }),
    createInvokeDeferredTool(service, context, {
      codeExecRouteEnabled,
      savedToolsEnabled,
      deferredRouteEnabled: true
    })
  ]
}
