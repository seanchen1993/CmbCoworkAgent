import { describe, expect, it } from "vitest"
import { relocateManagedStoragePath, relocateRequirementPath } from "./requirement-storage-path"

describe("requirement storage references", () => {
  const root = "C:\\old",
    target = "E:\\current"
  const moves = [{ source: root, target, legacyRequirementsPromoted: false }]
  const resolve = (path: string) => relocateRequirementPath(path, "req-1", moves)
  it("preserves the legacy directory when both layouts existed and recognizes managed artifacts", () => {
    expect(resolve("c:/OLD/designworkbench/requirements/Req-1-业务/prd/a.md")).toBe(
      target + "\\designworkbench\\requirements\\Req-1-业务\\prd\\a.md"
    )
    expect(resolve("C:/old/design-workspace/.cmb-design/v1.html")).toBe(
      target + "\\design-workspace\\.cmb-design\\v1.html"
    )
    expect(resolve("C:/old/requirements/req-1778900000000-a93b61a2-title/other.html")).toBe(
      target + "\\requirements\\req-1778900000000-a93b61a2-title\\other.html"
    )
  })
  it("relocates the same managed parent workspaces as the main process", () => {
    const promoted = [{ source: root, target, legacyRequirementsPromoted: true }]
    for (const name of ["project-workspaces", "bots/workspaces", "requirements"]) {
      expect(relocateManagedStoragePath(root + "/" + name, promoted)).toBe(target + "\\" + name.replace("/", "\\"))
    }
    expect(relocateManagedStoragePath(root + "/designworkbench/requirements", promoted)).toBe(target + "\\requirements")
    expect(relocateManagedStoragePath(root + "/my-workspaces/doc.md", promoted)).toBe(root + "/my-workspaces/doc.md")
  })
  it("keeps externally owned checkouts, other requirements, traversal and URLs intact", () => {
    for (const path of [
      "D:\\projects\\requirements\\req-1\\prd.md",
      root + "\\personal\\repo\\prd.md",
      root + "-copy\\requirements\\req-1\\a.md",
      root + "\\requirements\\req-11\\a.md",
      root + "\\requirements\\req-1\\..\\req-2\\a.md",
      "space://req-1"
    ])
      expect(resolve(path)).toBe(path)
  })
  it("uses the nearest retired root and does not move an already-current nested path", () => {
    const inner = root + "\\requirements\\req-1\\another-root"
    const file = inner + "\\requirements\\req-1\\prd.md"
    expect(
      relocateRequirementPath(file, "req-1", [
        ...moves,
        { source: inner, target, legacyRequirementsPromoted: false }
      ])
    ).toBe(target + "\\requirements\\req-1\\prd.md")
    expect(
      relocateRequirementPath(file, "req-1", [
        {
          source: root,
          target: inner,
          legacyRequirementsPromoted: false
        }
      ])
    ).toBe(file)
  })
})
