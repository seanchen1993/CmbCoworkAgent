import { describe, expect, it } from "vitest"
import { mkdtempSync, mkdirSync, rmSync, writeFileSync, existsSync } from "node:fs"
import { join } from "node:path"
import { tmpdir } from "node:os"
import { createDesignSkillSupportTools } from "./design-skill-tools"

describe("design skill support tools", () => {
  it("stages only local skill assets and rejects traversal", async () => {
    const root = mkdtempSync(join(tmpdir(), "design-skill-tools-"))
    try {
      const skillRoot = join(root, "skill")
      const stageRoot = join(root, "stage")
      mkdirSync(join(skillRoot, "assets", "icons"), { recursive: true })
      mkdirSync(join(skillRoot, "scripts"), { recursive: true })
      mkdirSync(stageRoot, { recursive: true })
      writeFileSync(join(skillRoot, "assets", "icons", "ok.svg"), "<svg />")
      const [runScript, stageAssets] = createDesignSkillSupportTools({ skillRoot, stageRoot })
      await stageAssets.invoke({ sourcePath: "assets/icons", destinationPath: "guide/assets/icons" })
      expect(existsSync(join(stageRoot, "guide/assets/icons/ok.svg"))).toBe(true)
      await expect(stageAssets.invoke({ sourcePath: "../skill/SKILL.md", destinationPath: "escape" })).rejects.toThrow()
      await expect(runScript.invoke({ scriptPath: "../outside.py", args: [] })).rejects.toThrow()
    } finally { rmSync(root, { recursive: true, force: true }) }
  })
})
