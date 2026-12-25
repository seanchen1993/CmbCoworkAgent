import { afterEach, describe, expect, it, vi } from "vitest"
import { mkdtempSync, readFileSync, writeFileSync, existsSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { commitGroupPackage, commitStagedGroupPackage } from "./group-package-commit"
import { createPrivateStage } from "./group-package-staging"
import type { DesignGroupRoute } from "../../../shared/design-group-route"

const roots: string[] = []
afterEach(() => { for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }) })

describe("group package commit", () => {
  it("delegates the whole group commit as one unit", () => {
    const store = { commitGroupPackage: vi.fn() }
    const input = { groupId: "g", runId: "r", sessions: [], routes: [], deliverables: [] }
    commitGroupPackage(store, input)
    expect(store.commitGroupPackage).toHaveBeenCalledWith(input)
  })

  it("validates staged pages, installs them, commits Markdown, and cleans the stage", async () => {
    const root = mkdtempSync(join(tmpdir(), "group-commit-test-")); roots.push(root)
    const stage = await createPrivateStage(root, "run")
    writeFileSync(join(stage.routesRoot, "home.html"), '<html><body>home</body></html>')
    writeFileSync(join(stage.deliverablesRoot, "summary.md"), "# summary")
    const route: DesignGroupRoute = {
      groupId: "g", routePath: "routes/home.html", sessionId: "ds_home", pageRole: "screen",
      sourceEntryPath: "index.html", revision: 1, createdAt: 1, updatedAt: 1
    }
    const store = { commitGroupPackage: vi.fn() }
    const installed: string[] = []
    await commitStagedGroupPackage(store, {
      groupId: "g", runId: "r", sessions: [{ id: "ds_home" }], routes: [route],
      deliverables: [{ relativePath: "summary.md", mimeType: "text/markdown", content: "# summary" }],
      stage,
      installPage: ({ filePath }) => { installed.push(readFileSync(filePath, "utf8")) },
      validateBrowserPage: async () => undefined
    })
    expect(installed).toEqual(['<html><body>home</body></html>'])
    expect(store.commitGroupPackage).toHaveBeenCalledOnce()
    expect(existsSync(stage.root)).toBe(false)
  })

  it("rolls back without installing or committing when static validation fails", async () => {
    const root = mkdtempSync(join(tmpdir(), "group-commit-failure-test-")); roots.push(root)
    const stage = await createPrivateStage(root, "run")
    writeFileSync(join(stage.routesRoot, "home.html"), '<script src="https://cdn.invalid/app.js"></script>')
    const store = { commitGroupPackage: vi.fn() }
    const rollback = vi.fn()
    await expect(commitStagedGroupPackage(store, {
      groupId: "g", runId: "r", sessions: [{ id: "ds_home" }], routes: [{
        groupId: "g", routePath: "routes/home.html", sessionId: "ds_home", pageRole: "screen",
        sourceEntryPath: "index.html", revision: 1, createdAt: 1, updatedAt: 1
      }], deliverables: [], stage, installPage: vi.fn(), rollbackInstalled: rollback
    })).rejects.toThrow()
    expect(store.commitGroupPackage).not.toHaveBeenCalled()
    expect(rollback).not.toHaveBeenCalled()
    expect(existsSync(stage.root)).toBe(false)
  })
})

