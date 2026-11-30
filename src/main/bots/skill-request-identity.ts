import { createHash } from "node:crypto"
import { win32 } from "node:path"
import { relocateManagedStoragePath } from "../../shared/requirement-storage-path"
import type { BotTaskOrigin } from "../../shared/bots/contracts"
import type { BotSkillSelection } from "../../shared/bots/skill-selection"
import { activeRequirementStorageMoves } from "../storage-migration/requirement-paths"

export function requestSkill(origin?: BotTaskOrigin): BotSkillSelection | undefined {
  if (origin?.kind !== "user" || !origin.explicitSkill) return
  return origin.requestSkillPath
    ? { ...origin.explicitSkill, path: origin.requestSkillPath }
    : origin.explicitSkill
}

/** Pre-selection desktop messages embed the exact skill marker in their immutable text. */
export function activeBotSkillPath(path: string): string {
  const moves = activeRequirementStorageMoves()
  const matches = moves.some((move) =>
    /^(?:skills|plugins)[\\/].+[\\/]SKILL\.md$/i.test(win32.relative(move.source, path))
  )
  return matches ? relocateManagedStoragePath(path, moves) : path
}

type MapPath = <T extends { path: string }>(value: T) => T

/** A retry may carry the current chooser spelling. Verify the complete original command
 * against each registered generation. Only typed skill/workspace arguments are projected. */
export function skillRequestFingerprints(
  skill: BotSkillSelection | undefined,
  fields: (map: MapPath) => unknown[]
): string[] {
  const digest = (map: MapPath) =>
    createHash("sha256")
      .update(JSON.stringify(fields(map)))
      .digest("hex")
  const fingerprints = [digest((value) => value)]
  if (!skill) return fingerprints
  const moves = activeRequirementStorageMoves()
  for (const move of moves) {
    const skillName = win32.relative(move.target, skill.path)
    if (!/^(?:skills|plugins)[\\/].+[\\/]SKILL\.md$/i.test(skillName)) continue
    for (const promoted of move.legacyRequirementsPromoted ? [false, true] : [false]) {
      const map: MapPath = (value) => {
        const tail = win32.relative(move.target, value.path)
        if (!tail || win32.isAbsolute(tail) || tail === ".." || tail.startsWith("..\\"))
          return value
        const legacy = promoted && /^requirements(?:[\\/]|$)/i.test(tail)
        const from = legacy
          ? win32.join(move.source, "designworkbench", tail)
          : win32.join(move.source, tail)
        if (win32.relative(relocateManagedStoragePath(from, moves), value.path)) return value
        return { ...value, path: from }
      }
      if (map(skill).path !== skill.path) fingerprints.push(digest(map))
    }
  }
  return [...new Set(fingerprints)]
}
