import { createHash } from "node:crypto"
import type {
  McpCapabilityAliasMaps,
  McpCapabilityTool,
  McpFallbackPolicy,
  McpSourceKind,
  McpSourceScope,
  McpToolVisibility
} from "./capability-types"

export interface McpCapabilitySeed {
  directOnDemand?: boolean
  onDemand?: boolean
  capabilityId: string
  providerKey: string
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

const RESERVED_HELPER_NAMES = new Set(["$call", "$meta"])
const MCP_TOOL_PREFIX = "mcp"

function splitIntoTokens(value: string): string[] {
  const normalized = value
    .replace(/([a-z0-9])([A-Z])/g, "$1 $2")
    .replace(/([A-Z]+)([A-Z][a-z])/g, "$1 $2")
    .replace(/[^a-zA-Z0-9]+/g, " ")
    .trim()

  return normalized
    .split(/\s+/)
    .map((part) => part.trim())
    .filter(Boolean)
}

function ensureIdentifier(value: string, fallback: string): string {
  const cleaned = value.replace(/[^a-zA-Z0-9_]/g, "")
  const base = cleaned || fallback
  return /^[0-9]/.test(base) ? `_${base}` : base
}

export function mcpProviderAliasBase(value: string): string {
  const tokens = splitIntoTokens(value)
  if (tokens.length === 0) return ""

  const [first, ...rest] = tokens
  return ensureIdentifier(
    [
      first.toLowerCase(),
      ...rest.map((part) => part.charAt(0).toUpperCase() + part.slice(1).toLowerCase())
    ].join(""),
    ""
  )
}

function toSnakeCase(value: string, fallback: string): string {
  const tokens = splitIntoTokens(value)
  if (tokens.length === 0) return fallback
  return ensureIdentifier(tokens.map((part) => part.toLowerCase()).join("_"), fallback)
}

function makeUniqueAlias(baseAlias: string, used: Set<string>, fallback: string): string {
  const sanitizedBase = ensureIdentifier(baseAlias, fallback)
  let candidate = sanitizedBase
  let suffix = 2

  while (used.has(candidate) || RESERVED_HELPER_NAMES.has(candidate)) {
    candidate = `${sanitizedBase}_${suffix}`
    suffix += 1
  }

  used.add(candidate)
  return candidate
}

function sourceRank(tool: Pick<McpCapabilityTool, "sourceKind">): number {
  return tool.sourceKind === "connector" ? 1 : 0
}

export function toMcpToolId(providerAlias: string, displayMethodAlias: string): string {
  const normalizedProviderAlias = providerAlias.trim()
    ? ensureIdentifier(providerAlias, "provider")
    : ""
  const normalizedMethodAlias = ensureIdentifier(displayMethodAlias, "tool")
  return normalizedProviderAlias
    ? `${MCP_TOOL_PREFIX}__${normalizedProviderAlias}__${normalizedMethodAlias}`
    : `${MCP_TOOL_PREFIX}__${normalizedMethodAlias}`
}

type ProviderName = Pick<McpCapabilitySeed, "providerKey" | "providerDisplayName" | "onDemand"> & {
  aliasSlot?: number
  // A historical name can make a cold ID ambiguous without owning a slot.
  unlisted?: boolean
}

// Allocate once on connector creation. A new plugin, a lower-sorting UUID or
// a policy switch must not take over a saved script's qualified ID.
export function nextProviderAliasSlot(name: string, existing: ProviderName[]): number {
  const base = mcpProviderAliasBase(name)
  const occupied = new Set<number>()
  let unassigned = 0
  for (const provider of existing) {
    if (mcpProviderAliasBase(provider.providerDisplayName) !== base) continue
    if (provider.aliasSlot && !occupied.has(provider.aliasSlot)) occupied.add(provider.aliasSlot)
    else unassigned++
  }
  let slot = 1
  while (occupied.has(slot) || unassigned) {
    if (!occupied.has(slot)) unassigned--
    slot++
  }
  return slot
}

export function buildProviderAliases(seeds: ProviderName[]): Map<string, string> {
  const providerAliasByKey = new Map<string, string>()
  const usedProviderAliases = new Set<string>()
  const providers = Array.from(new Map(seeds.map((s) => [s.providerKey, s])).values()).sort(
    (a, b) =>
      Number(Boolean(b.aliasSlot)) - Number(Boolean(a.aliasSlot)) ||
      a.providerKey.localeCompare(b.providerKey)
  )
  // mcp__method can mean either a scoped short name or a non-Latin
  // provider's canonical ID. Only keep it if cold discovery is unambiguous.
  const listed = providers.filter((p) => !p.unlisted)
  const qualify = providers.length > 1 && providers.some((p) => p.onDemand)
  // A legacy service may have been offline when the old IDs were assigned.
  // If there is no observed slot at opt-in, a collision among unslotted
  // providers cannot be resolved by sorting: that could retarget saved calls.
  const unassigned = new Map<string, ProviderName[]>()
  for (const provider of providers) {
    if (provider.aliasSlot) continue
    const name = mcpProviderAliasBase(provider.providerDisplayName)
    const group = unassigned.get(name) ?? []
    group.push(provider)
    unassigned.set(name, group)
  }
  const ambiguous = new Set(
    [...unassigned.values()]
      .filter((group) => group.length > 1 && group.some((p) => p.onDemand))
      .flatMap((group) => group.map((p) => p.providerKey))
  )
  for (const { providerKey, providerDisplayName, aliasSlot } of listed) {
    const base =
      mcpProviderAliasBase(providerDisplayName) ||
      (qualify || ambiguous.has(providerKey) ? "_local" : "")
    if (!base) {
      providerAliasByKey.set(providerKey, "")
      continue
    }
    const preferred = ambiguous.has(providerKey)
      ? base + "_id_" + createHash("sha256").update(providerKey).digest("hex").slice(0, 12)
      : aliasSlot && aliasSlot > 1
        ? base + "_" + aliasSlot
        : base
    providerAliasByKey.set(providerKey, makeUniqueAlias(preferred, usedProviderAliases, base))
  }

  return providerAliasByKey
}

export function buildCapabilityAliases(
  seeds: McpCapabilitySeed[],
  providerAliasByKey = buildProviderAliases(seeds)
): McpCapabilityTool[] {
  const toolsByProvider = new Map<string, McpCapabilitySeed[]>()
  for (const seed of seeds) {
    const bucket = toolsByProvider.get(seed.providerKey)
    if (bucket) {
      bucket.push(seed)
    } else {
      toolsByProvider.set(seed.providerKey, [seed])
    }
  }

  const resolved = new Map<string, McpCapabilityTool>()
  const usedToolIds = new Set<string>()

  for (const [providerKey, providerTools] of Array.from(toolsByProvider.entries()).sort(
    ([left], [right]) => left.localeCompare(right)
  )) {
    const providerAlias = providerAliasByKey.get(providerKey) ?? ""
    const usedDisplayAliases = new Set<string>()

    for (const seed of [...providerTools].sort((left, right) => {
      if (left.toolName === right.toolName) {
        return left.capabilityId.localeCompare(right.capabilityId)
      }
      return left.toolName.localeCompare(right.toolName)
    })) {
      const baseDisplayMethodAlias = makeUniqueAlias(
        toSnakeCase(seed.toolName, "tool"),
        usedDisplayAliases,
        "tool"
      )
      let displayMethodAlias = baseDisplayMethodAlias
      let toolId = toMcpToolId(providerAlias, displayMethodAlias)
      let suffix = 2

      while (usedToolIds.has(toolId)) {
        displayMethodAlias = `${baseDisplayMethodAlias}_${suffix}`
        toolId = toMcpToolId(providerAlias, displayMethodAlias)
        suffix += 1
      }

      usedToolIds.add(toolId)

      resolved.set(seed.capabilityId, {
        ...(seed.onDemand && { onDemand: true }),
        ...(seed.directOnDemand && { directOnDemand: true }),
        capabilityId: seed.capabilityId,
        toolId,
        canonicalToolId: toolId,
        providerKey: seed.providerKey,
        providerAlias,
        providerDisplayName: seed.providerDisplayName,
        toolName: seed.toolName,
        description: seed.description,
        inputSchema: seed.inputSchema,
        outputSchema: seed.outputSchema,
        visibility: seed.visibility,
        sourceKind: seed.sourceKind,
        scope: seed.scope,
        priority: seed.priority,
        pluginId: seed.pluginId,
        fallback: seed.fallback
      })
    }
  }

  return seeds
    .map((seed) => resolved.get(seed.capabilityId))
    .filter((tool): tool is McpCapabilityTool => Boolean(tool))
}

export function buildAliasMaps(tools: McpCapabilityTool[]): McpCapabilityAliasMaps {
  const maps: McpCapabilityAliasMaps = {
    capabilityById: new Map(),
    toolIds: new Map(),
    canonicalToolIds: new Map()
  }

  for (const tool of tools) {
    maps.capabilityById.set(tool.capabilityId, tool)
    maps.toolIds.set(tool.toolId, tool)
    if (tool.canonicalToolId) {
      maps.canonicalToolIds.set(tool.canonicalToolId, tool)
    }
  }

  return maps
}

export function primaryMcpToolId(providerAlias: string, toolName: string): string {
  return toMcpToolId(providerAlias, toSnakeCase(toolName, "tool"))
}

export function isMcpToolBlocked(
  tool: Pick<McpCapabilityTool, "toolName" | "toolId" | "capabilityId" | "canonicalToolId">,
  blocked?: ReadonlySet<string>
): boolean {
  if (!blocked?.size) return false
  const short = primaryMcpToolId("", tool.toolName)
  return (
    blocked.has(tool.toolId) ||
    blocked.has(tool.capabilityId) ||
    blocked.has(short) ||
    blocked.has(tool.canonicalToolId ?? tool.toolId)
  )
}

export function buildScopedToolAliases(
  tools: McpCapabilityTool[],
  getEffectivePriority: (tool: McpCapabilityTool) => number,
  allowShortAliases = true
): McpCapabilityTool[] {
  const byToolName = new Map<string, McpCapabilityTool[]>()
  for (const tool of tools) {
    const bucket = byToolName.get(tool.toolName)
    if (bucket) {
      bucket.push(tool)
    } else {
      byToolName.set(tool.toolName, [tool])
    }
  }

  const orderedGroups = Array.from(byToolName.entries()).sort(
    ([leftName, leftGroup], [rightName, rightGroup]) => {
      const leftAlias = toSnakeCase(leftName, "tool")
      const rightAlias = toSnakeCase(rightName, "tool")
      const aliasCompare = leftAlias.localeCompare(rightAlias)
      if (aliasCompare !== 0) return aliasCompare
      const nameCompare = leftName.localeCompare(rightName)
      if (nameCompare !== 0) return nameCompare
      const leftFirstId =
        [...leftGroup].sort((left, right) => left.capabilityId.localeCompare(right.capabilityId))[0]
          ?.capabilityId ?? ""
      const rightFirstId =
        [...rightGroup].sort((left, right) =>
          left.capabilityId.localeCompare(right.capabilityId)
        )[0]?.capabilityId ?? ""
      return leftFirstId.localeCompare(rightFirstId)
    }
  )

  const usedToolIds = new Set<string>()
  const result: McpCapabilityTool[] = []
  for (const [toolName, group] of orderedGroups) {
    const ranked = [...group].sort((left, right) => {
      const priorityCompare = getEffectivePriority(right) - getEffectivePriority(left)
      if (priorityCompare !== 0) return priorityCompare
      const sourceCompare = sourceRank(right) - sourceRank(left)
      if (sourceCompare !== 0) return sourceCompare
      return left.capabilityId.localeCompare(right.capabilityId)
    })

    const hasLegacyCollision = allowShortAliases && group.length > 1
    const shortAliasTool = ranked.find(
      (tool) => tool.visibility === "eager" && tool.sourceKind === "connector"
    )
    const shortBase = toMcpToolId("", toSnakeCase(toolName, "tool"))
    for (const tool of ranked) {
      const canonicalToolId = tool.canonicalToolId ?? tool.toolId
      let nextToolId = canonicalToolId
      if (
        hasLegacyCollision &&
        shortAliasTool?.capabilityId === tool.capabilityId &&
        !usedToolIds.has(shortBase)
      ) {
        nextToolId = shortBase
      }
      let suffix = 2
      while (usedToolIds.has(nextToolId)) {
        nextToolId = `${canonicalToolId}_${suffix}`
        suffix += 1
      }
      usedToolIds.add(nextToolId)
      result.push({
        ...tool,
        canonicalToolId,
        toolId: nextToolId,
        priority: getEffectivePriority(tool)
      })
    }
  }

  return result.sort((left, right) => {
    const priorityCompare = (right.priority ?? 0) - (left.priority ?? 0)
    if (priorityCompare !== 0) return priorityCompare
    return left.toolId.localeCompare(right.toolId)
  })
}
