import { commitRequirementRelations, getRequirementRelations } from "./requirement-product-store"
import type { CreateZhaohuGroupResult } from "../../../shared/bots/im-create-group"

export type RequirementZhaohuGroup =
  | { status: "connected"; botId: string; bindingId: string; conversationId?: string }
  | { status: "pending"; botId?: string; operationId?: string }

export function requirementGroupReceipt(result: CreateZhaohuGroupResult): RequirementZhaohuGroup | null {
  if (result.status === "pending") return { status: "pending", botId: result.botId, operationId: result.operationId }
  if (result.status === "connected" && result.botId && result.bindingId) {
    return { status: "connected", botId: result.botId, bindingId: result.bindingId, conversationId: result.conversationId }
  }
  return null
}

export function getRequirementZhaohuGroup(requirementId: string): RequirementZhaohuGroup | null {
  return getRequirementRelations().requirements[requirementId]?.zhaohuGroup ?? null
}

export function saveRequirementZhaohuGroup(requirementId: string, group: RequirementZhaohuGroup): Promise<void> {
  return commitRequirementRelations(current => {
    const relation = current.requirements[requirementId] ?? { designSessions: {}, developmentThreads: {} }
    if (relation.zhaohuGroup) return current
    return { ...current, requirements: { ...current.requirements, [requirementId]: { ...relation, zhaohuGroup: group } } }
  })
}

// Only migrate a previously tried requirement when it is opened; no startup scan.
const legacyKey = (id: string) => `requirement:zhaohu-group:${id}`
export function readLegacyRequirementGroup(id: string): RequirementZhaohuGroup | null {
  try {
    const value = JSON.parse(localStorage.getItem(legacyKey(id)) ?? "null")
    return typeof value?.botId === "string" && value.botId && typeof value.bindingId === "string" && value.bindingId
      ? { status: "connected", botId: value.botId, bindingId: value.bindingId } : null
  } catch { return null }
}

export async function migrateLegacyRequirementGroup(id: string, group: RequirementZhaohuGroup): Promise<void> {
  await saveRequirementZhaohuGroup(id, group)
  localStorage.removeItem(legacyKey(id))
}
