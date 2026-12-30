import { it, expect, vi } from "vitest"
import { resolve, join } from "node:path"
import { fileSkills } from "./skills"

const hooks = vi.hoisted(() => ({ block: false }))
vi.mock("../storage", async (original) => ({
  ...(await original<typeof import("../storage")>()),
  getSkillsDir: () => resolve("skills"),
  getSkillsSources: () => [resolve("skills")],
  getEnabledHooks: () =>
    hooks.block
      ? [
          {
            id: "block",
            type: "command",
            matcher: "attachment-pdf",
            event: "PreSkillUse",
            command: 'node -e "process.exit(2)"',
            enabled: true,
            timeout: 5000,
            createdAt: "",
            updatedAt: ""
          }
        ]
      : []
}))
const files = [{ name: "a.pdf", position: 1, unscanned: true as const, imageCount: 0 }]
it("respects global skill denials and disabled roots in a private task", async () => {
  const load = async (disabledSkillDirs: string[]) => {
    const skills = await fileSkills(
      {
        disabledSkillDirs,
        disabledSkillIds: [],
        disabledSkillIdSet: new Set(),
        disabledSkillDirKeys: new Set(),
        denyAllStandaloneSkills: false,
        catalogGlobalRevision: 0
      },
      new AbortController().signal
    )
    await skills.load(files)
    return skills.text
  }
  expect(await load([])).toContain("PDF 附件核对")
  expect(await load([join(resolve("skills"), "attachment-pdf")])).toBe("")
  hooks.block = true
  expect(await load([])).toBe("")
}, 15000)
