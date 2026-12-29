import { randomUUID } from "node:crypto"
import { listAllSkills, listPluginSkills } from "../ipc/skills"
import { normalizeSkillId } from "../skills/ids"
import { getDisabledSkills } from "../storage"
import type { SkillMetadata } from "../types"
import {
  getHarnessProjectAdapterSnapshot,
  inspectHarnessManagedFeatureStatus
} from "../harness-board/service"
import { formatSkillUseBlock, SKILL_USE_TAG_NAME } from "../../shared/skill-use-block"
import {
  isSkillOwnedByBoundPlugin,
  isSkillVisibleForProjectMode,
  type ProjectModeSkillScope
} from "../../shared/skill-visibility"

export interface PreparedBotFeatureSessionMessage {
  modelMessage: string
  displayMessage: string
  userMessageId: string
  skillName?: string
  skillDescription?: string
}

function isPluginSkill(skill: SkillMetadata): boolean {
  return Boolean(skill.pluginId?.trim() || skill.pluginName?.trim())
}

function isLocalSkillDisabled(
  skill: SkillMetadata,
  disabledSkillIds: ReadonlySet<string>
): boolean {
  if (isPluginSkill(skill)) return false
  const id = normalizeSkillId(skill.id || skill.relativePath || skill.name)
  const name = normalizeSkillId(skill.name)
  for (const disabledId of disabledSkillIds) {
    if (id && (id === disabledId || id.startsWith(`${disabledId}/`))) return true
  }
  return Boolean(name && disabledSkillIds.has(name))
}

async function resolveBotFeatureStageSkill(
  projectId: string,
  slashSkill: string
): Promise<SkillMetadata | null> {
  const normalizedSlashSkill = normalizeSkillId(slashSkill)
  if (!normalizedSlashSkill) return null

  const [localSkills, pluginSkills] = await Promise.all([listAllSkills(), listPluginSkills()])
  const disabledSkillIds = new Set(getDisabledSkills().map(normalizeSkillId))
  const preferredPlugin = await getHarnessProjectAdapterSnapshot(projectId)
  const visibilityScope: ProjectModeSkillScope = {
    projectMode: true,
    boundPluginId: preferredPlugin?.id,
    boundPluginName: preferredPlugin?.name
  }
  const matches = [...localSkills, ...pluginSkills].filter((skill) => {
    if (normalizeSkillId(skill.name) !== normalizedSlashSkill) return false
    if (isLocalSkillDisabled(skill, disabledSkillIds)) return false
    return isSkillVisibleForProjectMode(skill, visibilityScope)
  })
  return (
    matches.find((skill) => isSkillOwnedByBoundPlugin(skill, visibilityScope)) ?? matches[0] ?? null
  )
}

/**
 * Align Bot/Board-created native Feature sessions with project-mode "New Session":
 * read the current stage's `nextAction.slashSkill` and prepend/append its `<skill-use>` block.
 * Gracefully falls back to plain message when no slashSkill or matching skill is available.
 */
export async function prepareBotFeatureSessionMessage(
  projectId: string,
  featureId: string,
  message?: string,
  followupGoal?: string
): Promise<PreparedBotFeatureSessionMessage> {
  const explicitMessage = message?.trim() ?? ""
  const userMessageId = randomUUID()
  const appendGoal = (text: string) => followupGoal ? text + "\n\n跟进要求：" + followupGoal : text
  let fallbackMessage = appendGoal(explicitMessage || "请推进当前特性阶段")

  try {
    const status = await inspectHarnessManagedFeatureStatus(projectId, featureId)
    const nextAction = status?.nextAction
    if (!explicitMessage && nextAction?.userMessage?.trim()) {
      fallbackMessage = appendGoal(nextAction.userMessage.trim())
    }
    const slashSkill = nextAction?.slashSkill?.trim()
    if (!slashSkill || fallbackMessage.includes(`<${SKILL_USE_TAG_NAME}>`)) {
      return {
        modelMessage: fallbackMessage,
        displayMessage: fallbackMessage,
        userMessageId
      }
    }
    const skill = await resolveBotFeatureStageSkill(projectId, slashSkill)
    if (!skill) {
      return {
        modelMessage: fallbackMessage,
        displayMessage: fallbackMessage,
        userMessageId
      }
    }
    const skillBlock = formatSkillUseBlock({
      name: skill.name,
      path: skill.path,
      description: skill.description,
      metadata: skill.metadata,
      allowedTools: skill.allowedTools
    })
    const modelMessage = [fallbackMessage, skillBlock].filter(Boolean).join("\n\n")
    return {
      modelMessage,
      displayMessage: modelMessage,
      userMessageId,
      skillName: skill.name,
      skillDescription: skill.description
    }
  } catch {
    return {
      modelMessage: fallbackMessage,
      displayMessage: fallbackMessage,
      userMessageId
    }
  }
}
