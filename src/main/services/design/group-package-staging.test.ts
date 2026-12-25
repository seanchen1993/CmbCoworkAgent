import { describe, expect, it } from "vitest"
import { mkdtempSync, readFileSync, existsSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import {
  createPrivateStage,
  writePageArtifacts,
  discardUnselectedPages,
  rollbackStage,
  discoverStagedHtmlPages
} from "./group-package-staging"

describe("group package staging", () => {
  it("writes pages and discards unselected HTML before commit", async () => {
    const root = mkdtempSync(join(tmpdir(), "group-stage-test-"))
    try {
      const stage = await createPrivateStage(root, "run")
      await writePageArtifacts(stage, [{ routePath: "a/a.html", html: "A" }, { routePath: "b/b.html", html: "B" }])
      await discardUnselectedPages(stage, ["a/a.html"])
      expect(readFileSync(join(stage.root, "a/a.html"), "utf8")).toBe("A")
      expect(existsSync(join(stage.root, "b/b.html"))).toBe(false)
      await rollbackStage(stage)
    } finally { rmSync(root, { recursive: true, force: true }) }
  })

  it("preserves Stage 1 insight HTML while discarding unselected solution pages", async () => {
    const root = mkdtempSync(join(tmpdir(), "group-stage-insight-test-"))
    try {
      const stage = await createPrivateStage(root, "run")
      await writePageArtifacts(stage, [
        { routePath: "routes/keep.html", html: "keep" },
        { routePath: "routes/drop.html", html: "drop" },
        { routePath: "insight/summary.html", html: "insight" }
      ])
      await discardUnselectedPages(stage, ["routes/keep.html"], ["insight/summary.html"])
      expect(existsSync(join(stage.root, "routes/keep.html"))).toBe(true)
      expect(existsSync(join(stage.root, "routes/drop.html"))).toBe(false)
      expect(readFileSync(join(stage.root, "insight/summary.html"), "utf8")).toBe("insight")
      expect((await discoverStagedHtmlPages(stage)).map((page) => page.routePath)).toEqual([
        "insight/summary.html",
        "routes/keep.html"
      ])
      await rollbackStage(stage)
    } finally { rmSync(root, { recursive: true, force: true }) }
  })
})

