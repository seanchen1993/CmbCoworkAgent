import { storeRequirementTopics } from "@/lib/requirement-product-store"
import { marketApi } from "@/api/market"
import { invalidateMarketSkillCatalog, invalidateSkillCatalog, isSkillCatalogFresh, readMarketSkillCatalogCache, revalidateMarketSkillCatalog, revalidateSkillCatalog } from "@/lib/app-catalog-cache"
import { useAppStore } from "@/lib/store"
import { isSkillDisabled, normalizeSkillId } from "@/lib/skill-ids"
import {
  isMarketVersionDifferent,
  marketInstalledVersionStorage,
  normalizeMarketVersion
} from "../customize/MarketPanel/MarketUpdateBadge"
import {
  getRequirementSessionSkillNames,
  REQUIREMENT_BOUND_SKILLS
} from "./requirement-session-capabilities"

export type RequirementSkillStatus =
  | { phase: "absent" }
  | { phase: "installed"; version: string }
  | { phase: "installing" }
  | { phase: "updating"; version: string }
  | { phase: "failed"; action: "install" | "update" }

export async function readRequirementSkillCatalog() {
  const snapshot = await revalidateSkillCatalog(useAppStore.getState().pluginVersion).catch(() => null)
  if (isSkillCatalogFresh(snapshot, useAppStore.getState().pluginVersion) && !snapshot.truncated) return snapshot
  // The bounded shared catalog may omit skills; requirement selection and creation need the full list.
  const [localSkills, pluginSkills, disabled] = await Promise.all([
    window.api.skills.list(), window.api.skills.listPlugins(), window.api.skills.getDisabled()
  ])
  return { localSkills, pluginSkills, disabledSkillIds: new Set(disabled.map(normalizeSkillId)) }
}

function readRequirementMarketSkills() {
  const cached = readMarketSkillCatalogCache()
  // Reuse the shared cache; recheck versions only when the snapshot is stale.
  if (cached && Date.now() - cached.updatedAt > 300_000) invalidateMarketSkillCatalog()
  return revalidateMarketSkillCatalog(async () => {
    const response = await marketApi.getSkills()
    if (!response.success || !response.data) throw new Error(response.error || "无法读取公共市场技能")
    return response.data
  })
}

async function installRequirementSkills(
  onStatusChange: (skillId: string, status: RequirementSkillStatus) => void,
  draftMode = false
) {
  const accountRevision = useAppStore.getState().accountRevision
  const boundSkills = [
    ...REQUIREMENT_BOUND_SKILLS,
    ...(draftMode ? [{ id: "prd-draft-guide" }] : [])
  ].map((skill) => ({
    ...skill,
    normalizedName: skill.id.trim().toLowerCase()
  }))
  const [catalog, marketResponse] = await Promise.all([
    readRequirementSkillCatalog(),
    readRequirementMarketSkills().then(snapshot => ({ data: snapshot.items, error: undefined }), error => ({ data: undefined, error: String(error instanceof Error ? error.message : error) }))
  ])
  if (useAppStore.getState().accountRevision !== accountRevision) throw new Error("账号已切换，请重试")
  const installedSkills = catalog.localSkills

  if (!marketResponse.data) {
    const missingSkill = boundSkills.find(
      (boundSkill) =>
        !installedSkills.some(
          (installedSkill) => installedSkill.name.trim().toLowerCase() === boundSkill.normalizedName
        )
    )
    if (!missingSkill) return catalog
    throw new Error(marketResponse.error || "无法读取公共市场技能")
  }

  let changed = false
  try {
    for (const boundSkill of boundSkills) {
      if (useAppStore.getState().accountRevision !== accountRevision) throw new Error("账号已切换，请重试")
      const existingSkill = installedSkills.find(
        (skill) => skill.name.trim().toLowerCase() === boundSkill.normalizedName
      )
      const marketSkill = marketResponse.data.find(
        (item) => item.name.trim().toLowerCase() === boundSkill.normalizedName
      )
      if (!marketSkill) {
        if (existingSkill) continue
        invalidateMarketSkillCatalog()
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

      changed = true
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
  } finally {
    if (changed) invalidateSkillCatalog()
  }
  return changed ? readRequirementSkillCatalog() : catalog
}

// Serialize overlapping installs because draft and PRD share requirement-to-prd.
let skillPreparation = Promise.resolve()
function ensureRequirementSkills(
  onStatusChange: (skillId: string, status: RequirementSkillStatus) => void,
  draftMode = false
) {
  const operation = skillPreparation.then(() => installRequirementSkills(onStatusChange, draftMode))
  skillPreparation = operation.then(() => undefined, () => undefined)
  return operation
}

async function prepareProductDraftSkill() {
  const catalog = await ensureRequirementSkills(() => {}, true)
  const skill = catalog.localSkills.find(item => item.name === "prd-draft-guide")
  if (!skill) throw new Error("未找到 prd-draft-guide 技能")
  if (isSkillDisabled(skill, catalog.disabledSkillIds)) {
    await window.api.skills.setDisabledState("prd-draft-guide", false)
    invalidateSkillCatalog()
  }
  return skill
}

let pendingDraftSkill: ReturnType<typeof prepareProductDraftSkill> | undefined
export function ensureProductDraftSkill() {
  return pendingDraftSkill ??= prepareProductDraftSkill().finally(() => { pendingDraftSkill = undefined })
}

export async function createRequirementWithSkills(
  payload: Omit<Parameters<typeof window.api.requirements.create>[0], "allowedSkillNames">,
  options: {
    selectedSkillPaths?: readonly string[]
    onSkillStatusChange?: (skillId: string, status: RequirementSkillStatus) => void
    draftSkillPrepared?: boolean
  } = {}
) {
  const { localSkills, pluginSkills, disabledSkillIds: disabledSkills } = options.draftSkillPrepared
    ? await readRequirementSkillCatalog()
    : await ensureRequirementSkills(options.onSkillStatusChange ?? (() => {}))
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
  if (payload.domainSelection && !result.existingRequirementIds?.length) {
    await storeRequirementTopics([{ reqId: result.requirement.reqId, ...payload.domainSelection }], true)
  }
  return { ...result, requirement: result.requirement, installedSkills }
}
