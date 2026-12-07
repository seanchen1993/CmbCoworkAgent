import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import { afterEach, beforeEach, expect, it } from "vitest"
import type { DesignArtifactPackageRef } from "../../../../shared/design-package"
import { createDesignState, type DesignSessionSnapshot } from "../../../../shared/managed-design-session"
import { prepareHtmlSessionInput } from "./html-session-input"

let workspace: string
const signal = new AbortController().signal
const source = {
  type: "html-session" as const, sessionId: "ds_original", expectedArtifactRevision: 4, variationId: "b" as const
}

beforeEach(async () => {
  workspace = await mkdtemp(join(tmpdir(), "html-to-canvas-"))
})
afterEach(async () => {
  await rm(workspace, { recursive: true, force: true })
})

function snapshot(html: string, artifactPath?: string, artifactPackage?: DesignArtifactPackageRef): DesignSessionSnapshot {
  return {
    id: source.sessionId, workspacePath: workspace, seq: 0, lastSeenSeq: 0, activeRunId: null,
    meta: { id: source.sessionId, title: "Original title", createdAt: 1, updatedAt: 1 },
    state: { ...createDesignState(), html, artifactPath: artifactPath ?? null, artifactPackage, artifactRevision: 4 }
  }
}

it.each(["flat", "package"] as const)("replays the committed HTML with %s assets at their original paths", async layout => {
  const entry = layout === "package" ? "pages/detail.html" : "index.html"
  const root = layout === "package"
    ? join(workspace, ".cmb-design", "ds_original_design-main", "packages", "pkg_1234", "files")
    : join(workspace, "legacy-design")
  const file = join(root, entry)
  const asset = join(dirname(file), "assets", "style.css")
  await mkdir(dirname(asset), { recursive: true })
  await writeFile(file, "<h1>Old disk copy</h1>")
  await writeFile(asset, "h1{color:purple}")
  await writeFile(join(root, "artifact.json"), "{}")
  const ref = layout === "package"
    ? { version: "pkg_1234", entryPath: entry, assetCount: 1, sourceKind: "zip" as const } : undefined
  const state = snapshot('<link rel="stylesheet" href="assets/style.css"><h1 id="variation-b">Latest edit</h1>', file, ref)
  const scratch = join(workspace, "scratch")
  const input = await prepareHtmlSessionInput(state, source, scratch, signal)
  expect(input.entry).toBe(entry)
  expect(input.files).toHaveLength(2)
  expect(await readFile(join(scratch, entry), "utf8")).toContain("Latest edit")
  expect(await readFile(join(scratch, entry), "utf8")).toContain("#variation-a{display:none!important;}")
  expect(await readFile(join(scratch, dirname(entry), "assets/style.css"), "utf8")).toBe("h1{color:purple}")
  expect(await readFile(file, "utf8")).toContain("Old disk copy")
})

it("uses a mounted static projection for script-rendered standalone HTML", async () => {
  const scratch = join(workspace, "scratch")
  const input = await prepareHtmlSessionInput(snapshot("<main></main><script>renderApp()</script>"),
    { ...source, renderedPreview: { html: "<main>Already rendered</main>", width: 800, height: 600 } }, scratch, signal)
  expect(input).toEqual({ entry: "index.html", files: ["index.html"], viewport: { width: 800, height: 600 } })
  expect(await readFile(join(scratch, "index.html"), "utf8")).toContain("Already rendered")
})

it("rejects a symlinked artifact entry", async () => {
  const outside = join(workspace, "outside.html")
  const link = join(workspace, "linked.html")
  await writeFile(outside, "<h1>Do not read</h1>")
  await symlink(outside, link)
  await expect(prepareHtmlSessionInput(snapshot("<h1>Page</h1>", link), source, join(workspace, "scratch"), signal))
    .rejects.toThrow("符号链接")
})
