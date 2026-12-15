import type { SkillMetadata } from "@/types"
import { designAttachmentGuidance, type SnapshotRef } from "../../../shared/design-capability"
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

const generatedDirectiveTail = /^（修订 \d+）实现选区。先用 design_get_context 查看设计，再按需导出基线代码和读取参考素材。/
const snapshotDirective = /^\s*请基于设计快照[ \t]+([0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12})(?![0-9a-f-])/i

export function referencedDesignSnapshots(text: string): string[] {
  return [...new Set(text.split("\n").flatMap(line => {
    const id = snapshotDirective.exec(line)?.[1]
    return id ? [id.toLowerCase()] : []
  }))]
}

export function removeDesignSnapshotDirectives(text: string, ids: readonly string[]): string {
  const removed = new Set(ids)
  return text.split("\n").flatMap(line => {
    const match = snapshotDirective.exec(line)
    if (!match || !removed.has(match[1].toLowerCase())) return [line]
    const remaining = line.slice(match[0].length).replace(generatedDirectiveTail, "").trim()
    return remaining ? [remaining] : []
  }).join("\n").trim()
}

export async function validateDesignDraft(threadId: string, ids: string[]): Promise<string | undefined> {
  if (!ids.length) return undefined
  if (ids.length > 32) return "此草稿引用了过多设计快照，请减少引用后重试。"
  try {
    const states = await window.api.threads.inspectDesignAttachments(threadId, ids)
    for (const id of ids) {
      const state = states.find(item => item.snapshotId === id)
      if (!state) return designAttachmentGuidance("unknown")
      if (state.state !== "active") return designAttachmentGuidance(state.state)
      if (Date.parse(state.ref.expiresAt) <= Date.now()) return designAttachmentGuidance("expired")
    }
  } catch {
    return "暂时无法确认设计快照权限，请重试或移除引用。"
  }
  return undefined
}

export function findDesignHandoffSkill(
  identity: DesignSkillIdentity,
  skills: readonly SkillMetadata[],
  disabledSkillIds: ReadonlySet<string>
): SkillMetadata | undefined {
  const match = findEnabledSkillSelection(identity, skills, disabledSkillIds)
  return match?.pluginId === identity.pluginId ? match : undefined
}
