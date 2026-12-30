import fs from "node:fs"
import path from "node:path"
import { parseSkillFrontmatter } from "../../skills/frontmatter"
import {
  parseDesignSkillCapabilities,
  type DesignSkillCapabilities
} from "../../../shared/design-skill-capabilities"

export function readDesignSkillFrontmatter(skillPath: string): Record<string, unknown> {
  if (!skillPath || !fs.existsSync(skillPath)) return {}
  const stat = fs.statSync(skillPath)
  if (!stat.isFile() || fs.realpathSync(skillPath).split(/[\\/]/).at(-1) !== "SKILL.md") return {}
  try {
    return parseSkillFrontmatter(fs.readFileSync(skillPath, "utf8")).frontmatter
  } catch {
    return {}
  }
}

export function resolveDesignSkillCapabilities(skillPath: string): DesignSkillCapabilities {
  return parseDesignSkillCapabilities(readDesignSkillFrontmatter(skillPath))
}

export interface DesignSkillExecutionHints {
  requiresStaging: boolean
  declaresMultiplePages: boolean
  usesSupportScripts: boolean
  localAssetRoots: string[]
}

/**
 * Skills without host frontmatter still need a safe generic way to opt into
 * staging when their own instructions declare a package workflow. This is a
 * conservative structural hint, not a skill-name allowlist. Explicit
 * artifact_mode remains authoritative when present.
 */
export function inferDesignSkillExecutionHints(
  skillPath: string,
  body?: string
): DesignSkillExecutionHints {
  const skillBody = body ?? (fs.existsSync(skillPath) ? fs.readFileSync(skillPath, "utf8") : "")
  const root = fs.existsSync(skillPath) ? fs.realpathSync(skillPath).replace(/[\\/]SKILL\.md$/i, "") : ""
  const localAssetRoots = ["assets", "references"].filter((directory) => {
    const candidate = path.join(root, directory)
    if (!root || !fs.existsSync(candidate)) return false
    const escaped = directory === "assets" ? "assets" : "references"
    return new RegExp(`(?:\\./)?${escaped}(?:/|\\\\)`, "i").test(skillBody)
  })
  const usesSupportScripts = /(?:\bscripts?\/|python3\s+|run_skill_support_script|stage_skill_assets)/i.test(skillBody)
  const declaresMultiplePages = /(?:multi[-\s]?page|multiple pages|多个页面|页面清单|每个页面|子目录|相对路径跳转|relative (?:path|link).*?(?:page|html)|pages?\s+(?:directory|folder|route))/i.test(skillBody)
  return {
    requiresStaging: usesSupportScripts || declaresMultiplePages || localAssetRoots.length > 0,
    declaresMultiplePages,
    usesSupportScripts,
    localAssetRoots
  }
}

