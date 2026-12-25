import fs from "node:fs"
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

