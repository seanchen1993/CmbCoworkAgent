import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, beforeEach, describe, expect, it } from "vitest"
import { createDesignState } from "../../../shared/managed-design-session"
import { DesignSessionWorkspaces, probeLegacyDesignWorkspace } from "./session-workspace"

describe("design workspace allocation", () => {
  let root: string
  let workspaces: DesignSessionWorkspaces

  beforeEach(() => {
    root = realpathSync(mkdtempSync(join(tmpdir(), "design-workspaces-")))
    workspaces = new DesignSessionWorkspaces(join(root, "workspaces"))
  })
  afterEach(() => rmSync(root, { recursive: true, force: true }))

  it("allocates a separate directory per design under a canonical parent", () => {
    const parent = join(root, "selected")
    mkdirSync(parent)
    symlinkSync(parent, join(root, "alias"), "junction")
    expect(workspaces.allocate("ds_a", join(root, "alias"))).toBe(join(parent, "ds_a"))
    expect(workspaces.allocate("ds_b", parent)).toBe(join(parent, "ds_b"))
    expect(workspaces.allocate("ds_c")).toBe(join(root, "workspaces", "ds_c"))
    expect(() => workspaces.allocate("../escape", parent)).toThrow()
  })

  it("reuses an existing empty workspace directory", () => {
    const target = join(root, "ds_retry")
    mkdirSync(target)

    expect(workspaces.allocate("ds_retry", root)).toBe(target)
  })

  it("rejects a non-empty workspace directory and preserves its files", () => {
    const target = join(root, "ds_occupied")
    mkdirSync(target)
    const file = join(target, "existing.txt")
    writeFileSync(file, "keep")

    expect(() => workspaces.allocate("ds_occupied", root)).toThrow("设计工作目录已存在且非空")
    expect(readFileSync(file, "utf8")).toBe("keep")
  })

  it("rejects a workspace symlink even when its destination is empty", () => {
    const destination = join(root, "empty")
    mkdirSync(destination)
    symlinkSync(destination, join(root, "ds_link"), "junction")

    expect(() => workspaces.allocate("ds_link", root)).toThrow("设计工作目录已被替换")
  })

  it("never discards a borrowed root or an existing empty directory reused for allocation", () => {
    const shared = join(root, "requirement")
    const existing = join(root, "ds_existing")
    mkdirSync(shared)
    mkdirSync(existing)
    const release = workspaces.beginBinding(shared)
    workspaces.discardEmpty(shared)
    release()
    expect(realpathSync(shared)).toBe(shared)
    expect(workspaces.allocate("ds_existing", root)).toBe(existing)
    workspaces.discardEmpty(existing)
    expect(realpathSync(existing)).toBe(existing)
  })

  it("protects shared roots during assignment and rejects artifact namespace conflicts", () => {
    const shared = join(root, "requirement")
    mkdirSync(join(shared, ".cmb-design", "ds_other"), { recursive: true })
    const release = workspaces.beginBinding(shared)
    expect(() => workspaces.beginRequirementDeletion(shared, [])).toThrow("仍被设计使用")
    release()
    expect(() => workspaces.beginRequirementDeletion(shared, [join(shared, "nested", "missing")])).toThrow("仍被设计使用")
    const finish = workspaces.beginRequirementDeletion(shared, [shared + "-sibling"])
    expect(() => workspaces.allocate("ds_new", shared)).toThrow("正在删除")
    expect(() => workspaces.beginBinding(shared)).toThrow("正在删除")
    finish()
    expect(() => workspaces.assertArtifactDirectories(shared, "ds_other", true)).toThrow("已存在")
    const outside = join(root, "outside")
    mkdirSync(outside)
    symlinkSync(outside, join(shared, ".cmb-design", "ds_link"), "junction")
    expect(() => workspaces.assertArtifactDirectories(shared, "ds_link", true)).toThrow("链接")
    expect(workspaces.assertArtifactDirectories(shared, "ds_new", true)).toBe(false)
  })

  it("scopes reservations to their owner and rejects a substituted directory", () => {
    const first = workspaces.reserve(1, "request")
    const second = workspaces.reserve(2, "request")
    expect(first.workspacePath).not.toBe(second.workspacePath)
    expect(workspaces.reserve(1, "request")).toEqual(first)
    rmSync(first.workspacePath, { recursive: true })
    symlinkSync(second.workspacePath, first.workspacePath, "junction")
    expect(() => workspaces.get(1, "request")).toThrow()
    workspaces.release(1, "request")
    expect(workspaces.get(2, "request")).toEqual(second)
  })

  it("resolves the session snapshot and rejects stale workspace revisions", () => {
    const id = "ds_revision"
    const workspacePath = workspaces.allocate(id)
    const snapshot = {
      id, workspacePath, workspaceRevision: 2, workspacePolicyVersion: 1, state: createDesignState(),
      meta: { id, title: "Design", createdAt: 0, updatedAt: 0 }, seq: 1, activeRunId: null, lastSeenSeq: 0
    }
    expect(workspaces.resolveSession(snapshot, 2)).toBe(workspacePath)
    expect(() => workspaces.resolveSession(snapshot, 1)).toThrow("已切换")
    expect(() => workspaces.resolveSession({ ...snapshot, workspacePolicyVersion: undefined })).toThrow("迁移")
  })

  it("probes only the legacy roots with evidence for the same session", () => {
    const artifact = join(root, ".cmb-design", "ds_old_design-main", "index.html")
    mkdirSync(join(root, ".cmb-design", "ds_old_design-main"), { recursive: true })
    writeFileSync(artifact, "<h1>Legacy</h1>")
    expect(probeLegacyDesignWorkspace("ds_new", null, null, root)).toBeNull()
    expect(probeLegacyDesignWorkspace("ds_old", null, artifact, join(root, "missing"))).toBe(root)
    expect(probeLegacyDesignWorkspace("ds_old", null, null, root)).toBe(root)
  })
})
