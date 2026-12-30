import { describe, expect, it } from "vitest"
import { parseDesignSkillCapabilities, validateDesignSkillCapabilities } from "../../../shared/design-skill-capabilities"
import { inferDesignSkillExecutionHints, resolveDesignSkillCapabilities } from "./skill-capabilities"
import { mkdtempSync, writeFileSync, rmSync, mkdirSync, readFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

describe("design skill capabilities", () => {
  it("accepts only host-supported frontmatter values", () => {
    expect(parseDesignSkillCapabilities({ artifact_mode: "group-package", interactive_questions: true })).toEqual({ artifactMode: "group-package", interactiveQuestions: true })
    expect(parseDesignSkillCapabilities({ artifact_mode: "forged", interactive_questions: "false" })).toEqual({ artifactMode: "single-file", interactiveQuestions: false })
    expect(parseDesignSkillCapabilities({})).toEqual({ artifactMode: "auto", interactiveQuestions: "auto" })
    expect(parseDesignSkillCapabilities({ artifact_mode: "auto", interactive_questions: "auto" })).toEqual({ artifactMode: "auto", interactiveQuestions: "auto" })
    expect(() => validateDesignSkillCapabilities({ artifactMode: "forged", interactiveQuestions: true })).toThrow()
    expect(() => validateDesignSkillCapabilities({ artifactMode: "auto" })).toThrow()
  })
  it("reads capabilities from SKILL.md on the host", () => {
    const root = mkdtempSync(join(tmpdir(), "design-skill-cap-"))
    try {
      const file = join(root, "SKILL.md")
      writeFileSync(file, "---\nartifact_mode: group-package\ninteractive_questions: true\n---\nbody")
      expect(resolveDesignSkillCapabilities(file)).toEqual({ artifactMode: "group-package", interactiveQuestions: true })
    } finally { rmSync(root, { recursive: true, force: true }) }
  })
  it("infers generic staging needs from a skill's declared workflow", () => {
    const root = mkdtempSync(join(tmpdir(), "design-skill-hints-"))
    try {
      const file = join(root, "SKILL.md")
      writeFileSync(file, "---\nname: generic\n---\nRun python3 scripts/prepare.py, copy ./assets/ locally, and write multiple pages with relative links.")
      mkdirSync(join(root, "scripts"))
      mkdirSync(join(root, "assets"))
      expect(inferDesignSkillExecutionHints(file)).toEqual({
        requiresStaging: true,
        declaresMultiplePages: true,
        usesSupportScripts: true,
        localAssetRoots: ["assets"]
      })
    } finally { rmSync(root, { recursive: true, force: true }) }
  })
  it("keeps workflow inference generic and path-safe", () => {
    const source = readFileSync(new URL("./skill-capabilities.ts", import.meta.url), "utf8")
    expect(source).toContain("path.join(root, directory)")
    const forbiddenNames = [
      ["resolve", "paths"].join("_") + ".py",
      ["match", "typical", "page"].join("_") + ".py"
    ]
    for (const name of forbiddenNames) expect(source).not.toContain(name)
  })
})

