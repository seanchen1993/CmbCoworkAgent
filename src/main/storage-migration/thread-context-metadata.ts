import { clearThreadGitContextCache } from "../services/workspace-metadata"

interface ContextReferences {
  path(value: string, key: string): string
  hasOldRoot(value: string): boolean
  coordinatorSkillPath(value: string): string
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
    if (refs.hasOldRoot(JSON.stringify([key, item])))
      throw new Error("协调器技能选择含尚未识别的托管路径字段：" + field + "." + key)
  }
  const next = refs.coordinatorSkillPath(value.skillPath)
  if (next === value.skillPath) return false
  value.skillPath = next
  return true
}

/** Returns undefined for fields handled by the general thread metadata converter. */
export function convertThreadContextField(
  metadata: Record<string, unknown>,
  field: string,
  refs?: ContextReferences
): boolean | undefined {
  const value = metadata[field]
  switch (field) {
    case "gitRoot": {
      if (typeof value !== "string") return undefined
      if (!refs) return false
      const next = refs.path(value, field)
      if (next === value) return false
      metadata[field] = next
      return true
    }
    case "gitContext":
    case "cachedGitRoot":
    case "cachedGitContextWorkspacePath":
      if (!refs || value === undefined || !refs.hasOldRoot(JSON.stringify(value))) return false
      clearThreadGitContextCache(metadata)
      return true
    case "coordinatorSelectedSkill":
    case "coordinatorExplicitSelectedSkill":
      return refs ? migrateSelection(value, field, refs) : false
    case "coordinatorNotificationSelectedSkills": {
      if (!refs || !refs.hasOldRoot(JSON.stringify(value))) return false
      if (!isRecord(value)) throw new Error("无法核对协调器通知技能选择：" + field)
      let changed = false
      for (const selection of Object.values(value)) {
        if (migrateSelection(selection, field, refs)) changed = true
      }
      return changed
    }
    default:
      return undefined
  }
}
