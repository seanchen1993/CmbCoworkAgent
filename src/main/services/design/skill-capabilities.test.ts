import { describe, expect, it } from "vitest"
import { parseDesignSkillCapabilities, validateDesignSkillCapabilities } from "../../../shared/design-skill-capabilities"
import { resolveDesignSkillCapabilities } from "./skill-capabilities"
import { mkdtempSync, writeFileSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

describe("design skill capabilities", () => {
  it("accepts only host-supported frontmatter values", () => {
    expect(parseDesignSkillCapabilities({ artifact_mode: "group-package", interactive_questions: true })).toEqual({ artifactMode: "group-package", interactiveQuestions: true })
    expect(parseDesignSkillCapabilities({ artifact_mode: "forged", interactive_questions: "false" })).toEqual({ artifactMode: "single-file", interactiveQuestions: false })
    expect(() => validateDesignSkillCapabilities({ artifactMode: "forged", interactiveQuestions: true })).toThrow()
  })
  it("reads capabilities from SKILL.md on the host", () => {
    const root = mkdtempSync(join(tmpdir(), "design-skill-cap-"))
    try {
      const file = join(root, "SKILL.md")
      writeFileSync(file, "---\nartifact_mode: group-package\ninteractive_questions: true\n---\nbody")
      expect(resolveDesignSkillCapabilities(file)).toEqual({ artifactMode: "group-package", interactiveQuestions: true })
    } finally { rmSync(root, { recursive: true, force: true }) }
  })
})

