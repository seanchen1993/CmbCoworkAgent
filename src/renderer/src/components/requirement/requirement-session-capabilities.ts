import { BadgeCheck, FileText, type LucideIcon } from "lucide-react"
import { invalidateSkillCatalog } from "@/lib/app-catalog-cache"
import { REQUIREMENT_DEFAULT_SKILL_NAMES } from "../../../../shared/requirement-skills"

export type RequirementSessionCapabilityItem = {
  id: string
  label: string
  icon: LucideIcon
}

export const REQUIREMENT_BOUND_EXPERTS: RequirementSessionCapabilityItem[] = [
  {
    id: "analyst",
    label: "需求分析师",
    icon: BadgeCheck
  }
]

export const REQUIREMENT_BOUND_SKILLS: RequirementSessionCapabilityItem[] = [
  {
    id: "requirement-to-prd",
    label: "需求文档3.0标准化",
    icon: FileText
  }
]

export const REQUIREMENT_WORKBENCH_SKILL_ID = "requirement-workbench"

export type RequirementSessionCapabilities = {
  experts: string[]
  skills: string[]
}

export function getRequirementSessionCapabilities(): RequirementSessionCapabilities {
  return {
    experts: REQUIREMENT_BOUND_EXPERTS.map((item) => item.id),
    skills: REQUIREMENT_DEFAULT_SKILL_NAMES
  }
}

export function isRequirementSkillOrChild(path: string, parentPath: string): boolean {
  const root = parentPath.replace(/[/\\]SKILL\.md$/, "")
  return path === parentPath || path.startsWith(`${root}/`) || path.startsWith(`${root}\\`)
}

export function getRequirementSessionSkillNames(
  installedSkills: ReadonlyArray<{ name: string; path: string }>,
  selectedSkillPaths: readonly string[] = []
): string[] {
  const defaultSkillNames = getRequirementSessionCapabilities().skills
  const defaultSkillPaths = installedSkills
    .filter((skill) => defaultSkillNames.includes(skill.name))
    .map((skill) => skill.path)
  return [...new Set([
    ...defaultSkillNames,
    ...installedSkills
      .filter((skill) =>
        [...defaultSkillPaths, ...selectedSkillPaths].some((path) =>
          isRequirementSkillOrChild(skill.path, path)
        )
      )
      .map((skill) => skill.name)
  ])]
}

export async function enableRequirementSessionExperts(experts: readonly string[]): Promise<void> {
  await Promise.all(experts.map((name) => window.api.expertAgents.setEnabled(name, true)))
}

export async function enableRequirementSessionSkills(skills: readonly string[]): Promise<void> {
  await Promise.all(skills.map((skillId) => window.api.skills.setDisabledState(skillId, false)))
  invalidateSkillCatalog()
}

export async function ensureRequirementSessionCapabilities(): Promise<RequirementSessionCapabilities> {
  const capabilities = getRequirementSessionCapabilities()
  await Promise.all([
    enableRequirementSessionExperts(capabilities.experts),
    enableRequirementSessionSkills(capabilities.skills)
  ])
  return capabilities
}
