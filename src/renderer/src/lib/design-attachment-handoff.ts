import type { SkillMetadata } from "@/types"
import type { SnapshotRef } from "../../../shared/design-capability"
import type { ThreadIncarnationSnapshot } from "../../../shared/thread-incarnation"
import { findEnabledSkillSelection } from "./skill-ids"

export type DesignSkillIdentity = Pick<SkillMetadata, "name" | "path" | "pluginId">

export interface DesignComposerHandoff {
  snapshotId: string
  expiresAt: string
  threadId: string
  incarnation: ThreadIncarnationSnapshot
  workspacePath: string
  prompt: string
  skill?: DesignSkillIdentity
}

export type DesignComposerHandoffs = Readonly<Record<string, DesignComposerHandoff>>

export function formatDesignSnapshotPrompt({ snapshotId, source }: SnapshotRef, instructions = "") {
  const prompt = `请基于设计快照 ${snapshotId}（修订 ${source.revision}）实现选区。先用 design_get_context 查看设计，再按需导出基线代码和读取参考素材。`
  return instructions.trim() ? `${prompt}\n\n${instructions.trim()}` : prompt
}

export function findDesignHandoffSkill(
  identity: DesignSkillIdentity,
  skills: readonly SkillMetadata[],
  disabledSkillIds: ReadonlySet<string>
): SkillMetadata | undefined {
  const match = findEnabledSkillSelection(identity, skills, disabledSkillIds)
  return match?.pluginId === identity.pluginId ? match : undefined
}
