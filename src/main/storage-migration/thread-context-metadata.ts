import { clearThreadGitContextCache } from "../services/workspace-metadata"
import { coordinatorMetadataFields } from "../agent/coordinator-turn-metadata"

interface ContextReferences {
  path?(value: string, key: string): string
  hasOldRoot(value: string): boolean
  coordinatorSkillPath?(value: string): string
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value)
}

const skillText = new Set(["skillName", "description", "whenToUse", "allowedTools"])

function migrateSelection(value: unknown, field: string, refs: ContextReferences): boolean {
  if (!refs.hasOldRoot(JSON.stringify(value))) return false
  if (
    !isRecord(value) ||
    typeof value.skillName !== "string" ||
    typeof value.skillPath !== "string"
  )
    throw new Error("无法核对协调器技能选择：" + field)
  for (const [key, item] of Object.entries(value)) {
    if (key === "skillPath" || (skillText.has(key) && typeof item === "string")) continue
    if (refs.hasOldRoot(JSON.stringify([key, item]))) {
      const label = /^[\p{L}\p{N}_$-]{1,64}$/u.test(key) ? key : "其他字段"
      throw new Error("协调器技能选择含尚未识别的托管路径字段：" + field + "." + label)
    }
  }
  if (!refs.coordinatorSkillPath) return false
  const next = refs.coordinatorSkillPath(value.skillPath)
  if (next === value.skillPath) return false
  value.skillPath = next
  return true
}

/** Returns undefined for fields handled by the general thread metadata converter. */
export function convertThreadContextField(
  metadata: Record<string, unknown>,
  field: string,
  refs: ContextReferences
): boolean | undefined {
  const value = metadata[field]
  switch (field) {
    case "gitRoot": {
      if (typeof value !== "string") return undefined
      if (!refs.path) return false
      const next = refs.path(value, field)
      if (next === value) return false
      metadata[field] = next
      return true
    }
    case "gitContext":
    case "cachedGitRoot":
    case "cachedGitContextWorkspacePath":
      if (!refs.path || value === undefined || !refs.hasOldRoot(JSON.stringify(value))) return false
      clearThreadGitContextCache(metadata)
      return true
  }
  if (!Object.prototype.hasOwnProperty.call(coordinatorMetadataFields, field)) return undefined
  const policy = coordinatorMetadataFields[field as keyof typeof coordinatorMetadataFields]
  switch (policy) {
    case "turnPrompt":
      if (typeof value !== "string") return undefined
      if (!refs.path || !refs.hasOldRoot(value)) return false
      // The coordinator rebuilds this prompt from its worker records on start and resume.
      delete metadata[field]
      return true
    case "skill":
      return migrateSelection(value, field, refs)
    case "notificationSkills": {
      if (!refs.hasOldRoot(JSON.stringify(value))) return false
      if (!isRecord(value)) throw new Error("无法核对协调器通知技能选择：" + field)
      let changed = false
      for (const selection of Object.values(value)) {
        if (migrateSelection(selection, field, refs)) changed = true
      }
      return changed
    }
    default:
      return policy satisfies never
  }
}
