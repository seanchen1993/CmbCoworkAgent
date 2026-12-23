export const REQUIREMENT_DEFAULT_SKILL_NAMES = ["requirement-to-prd", "requirement-workbench", "devclaw-in-app-browser"]

export function getRequirementAllowedSkillNames(metadata: Record<string, unknown>): string[] | undefined {
  if (typeof metadata.requirementId !== "string") return undefined
  if (metadata.requirementSkillPolicy === "all") return undefined
  if (metadata.allowedSkillNames === undefined) return REQUIREMENT_DEFAULT_SKILL_NAMES
  if (Array.isArray(metadata.allowedSkillNames) && metadata.allowedSkillNames.length === 0) return REQUIREMENT_DEFAULT_SKILL_NAMES
  const names = Array.isArray(metadata.allowedSkillNames)
    ? metadata.allowedSkillNames.filter((name): name is string => typeof name === "string" && name.trim().length > 0)
    : []
  if (names.length === 0) throw new Error("需求会话的允许技能名单为空或无效")
  return names
}
