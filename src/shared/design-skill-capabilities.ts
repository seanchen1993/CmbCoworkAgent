export type DesignSkillArtifactMode = "auto" | "single-file" | "group-package"

export interface DesignSkillCapabilities {
  artifactMode: DesignSkillArtifactMode
  interactiveQuestions: "auto" | boolean
}

export const DEFAULT_DESIGN_SKILL_CAPABILITIES: DesignSkillCapabilities = {
  artifactMode: "auto",
  interactiveQuestions: "auto"
}

export const SAFE_FALLBACK_DESIGN_SKILL_CAPABILITIES: DesignSkillCapabilities = {
  artifactMode: "single-file",
  interactiveQuestions: false
}

const ARTIFACT_MODES = new Set<DesignSkillArtifactMode>(["auto", "single-file", "group-package"])

export function validateDesignSkillCapabilities(value: unknown): DesignSkillCapabilities {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new Error("设计技能能力声明无效")
  }
  const input = value as Record<string, unknown>
  if (!ARTIFACT_MODES.has(input.artifactMode as DesignSkillArtifactMode)) {
    throw new Error("设计技能 artifact_mode 无效")
  }
  if (input.interactiveQuestions !== "auto" && typeof input.interactiveQuestions !== "boolean") {
    throw new Error("设计技能 interactive_questions 无效")
  }
  return {
    artifactMode: input.artifactMode as DesignSkillArtifactMode,
    interactiveQuestions: input.interactiveQuestions
  }
}

/** Host-owned parsing. Unknown model/user supplied values safely fall back to defaults. */
export function parseDesignSkillCapabilities(frontmatter: unknown): DesignSkillCapabilities {
  const values = frontmatter && typeof frontmatter === "object" && !Array.isArray(frontmatter)
    ? frontmatter as Record<string, unknown>
    : {}
  const artifactMode = values.artifact_mode
  const interactive = values.interactive_questions
  const validArtifactMode = typeof artifactMode === "string" && ARTIFACT_MODES.has(artifactMode as DesignSkillArtifactMode)
  const invalidArtifactMode = artifactMode !== undefined && !validArtifactMode
  const validInteractive = interactive === undefined || interactive === "auto" || typeof interactive === "boolean" || (typeof interactive === "string" && (interactive.toLowerCase() === "true" || interactive.toLowerCase() === "false"))
  return {
    artifactMode: invalidArtifactMode
      ? SAFE_FALLBACK_DESIGN_SKILL_CAPABILITIES.artifactMode
      : typeof artifactMode === "string"
        ? artifactMode as DesignSkillArtifactMode
        : DEFAULT_DESIGN_SKILL_CAPABILITIES.artifactMode,
    interactiveQuestions: !validInteractive
      ? SAFE_FALLBACK_DESIGN_SKILL_CAPABILITIES.interactiveQuestions
      : interactive === undefined || interactive === "auto"
        ? DEFAULT_DESIGN_SKILL_CAPABILITIES.interactiveQuestions
        : typeof interactive === "boolean"
          ? interactive
          : interactive.toLowerCase() === "true"
  }
}

