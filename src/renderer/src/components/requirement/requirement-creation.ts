import { marketApi } from "@/api/market"
import { isSkillDisabled, normalizeSkillId } from "@/lib/skill-ids"
import {
  isMarketVersionDifferent,
  marketInstalledVersionStorage,
  normalizeMarketVersion
} from "../customize/MarketPanel/MarketUpdateBadge"
import {
  enableRequirementSessionExperts,
  getRequirementSessionCapabilities,
  getRequirementSessionSkillNames,
  REQUIREMENT_BOUND_SKILLS
} from "./requirement-session-capabilities"

export type RequirementSkillStatus =
  | { phase: "absent" }
  | { phase: "installed"; version: string }
  | { phase: "installing" }
  | { phase: "updating"; version: string }
  | { phase: "failed"; action: "install" | "update" }

async function ensureRequirementSkills(
  onStatusChange: (skillId: string, status: RequirementSkillStatus) => void
): Promise<void> {
  const boundSkills = REQUIREMENT_BOUND_SKILLS.map((skill) => ({
    ...skill,
    normalizedName: skill.id.trim().toLowerCase()
  }))
  const [installedSkills, marketResponse] = await Promise.all([
    window.api.skills.list(),
    marketApi.getSkills()
  ])

  if (!marketResponse.success || !marketResponse.data) {
    const missingSkill = boundSkills.find(
      (boundSkill) =>
        !installedSkills.some(
          (installedSkill) => installedSkill.name.trim().toLowerCase() === boundSkill.normalizedName
        )
    )
    if (!missingSkill) return
    throw new Error(marketResponse.error || "无法读取公共市场技能")
  }

  for (const boundSkill of boundSkills) {
    const existingSkill = installedSkills.find(
      (skill) => skill.name.trim().toLowerCase() === boundSkill.normalizedName
    )
    const marketSkill = marketResponse.data.find(
      (item) => item.name.trim().toLowerCase() === boundSkill.normalizedName
    )
    if (!marketSkill) {
      if (existingSkill) continue
      throw new Error(`公共市场未找到技能「${boundSkill.id}」`)
    }

    const recordedVersion = marketInstalledVersionStorage.getVersion(boundSkill.id, "skill")
    const installedVersion = normalizeMarketVersion(existingSkill?.version || recordedVersion)
    const marketVersion = normalizeMarketVersion(marketSkill.version)
    const needsInstall =
      !existingSkill ||
      !installedVersion ||
      (Boolean(marketVersion) && isMarketVersionDifferent(installedVersion, marketVersion))

    if (!needsInstall) {
      onStatusChange(boundSkill.id, {
        phase: "installed",
        version: installedVersion || existingSkill?.version || "v1.0.0"
      })
      continue
    }

    onStatusChange(
      boundSkill.id,
      existingSkill
        ? { phase: "updating", version: installedVersion || existingSkill.version }
        : { phase: "installing" }
    )

    if (existingSkill) {
      const deleteResult = await window.api.skills.delete(existingSkill.path)
      if (!deleteResult.success) {
        throw new Error(deleteResult.error || `删除旧版技能「${boundSkill.id}」失败`)
      }
    }

    const installResult = await marketApi.downloadItem(
      boundSkill.id,
      "skill",
      false,
      marketSkill.featured === "精品",
      marketSkill,
      { allowNestedNameDuplicates: true }
    )
    if (!installResult.success) {
      throw new Error(installResult.error || `安装技能「${boundSkill.id}」失败`)
    }
    marketInstalledVersionStorage.setVersion(boundSkill.id, "skill", marketSkill.version)
    onStatusChange(boundSkill.id, {
      phase: "installed",
      version: normalizeMarketVersion(marketSkill.version) || marketSkill.version || "v1.0.0"
    })
  }
}

export async function createRequirementWithSkills(
  payload: Omit<Parameters<typeof window.api.requirements.create>[0], "allowedSkillNames">,
  options: {
    selectedSkillPaths?: readonly string[]
    onSkillStatusChange?: (skillId: string, status: RequirementSkillStatus) => void
    onExpertsEnabled?: (experts: string[]) => void
  } = {}
) {
  const capabilities = getRequirementSessionCapabilities()
  await Promise.all([
    ensureRequirementSkills(options.onSkillStatusChange ?? (() => {})),
    enableRequirementSessionExperts(capabilities.experts).then(() =>
      options.onExpertsEnabled?.(capabilities.experts)
    )
  ])
  const [localSkills, pluginSkills, disabledSkillIds] = await Promise.all([
    window.api.skills.list(),
    window.api.skills.listPlugins(),
    window.api.skills.getDisabled()
  ])
  const disabledSkills = new Set(disabledSkillIds.map(normalizeSkillId))
  const installedSkills = [...localSkills, ...pluginSkills].filter((skill) =>
    !isSkillDisabled(skill, disabledSkills)
  )
  const allowedSkillNames = getRequirementSessionSkillNames(
    installedSkills,
    options.selectedSkillPaths
  )
  const result = await window.api.requirements.create({ ...payload, allowedSkillNames })
  if (!result.success || !result.requirement) {
    throw new Error(result.error || "创建需求失败")
  }
  return { requirement: result.requirement, installedSkills }
}
