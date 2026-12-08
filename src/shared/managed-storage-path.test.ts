import { describe, expect, it } from "vitest"
import { relocateManagedStoragePath } from "./managed-storage-path"

describe("managed storage paths in persisted desktop drafts", () => {
  const move = { source: "C:\\old", target: "R:\\new" }

  it("resolves only managed paths using the original spelling", () => {
    for (const name of [
      "project-workspaces", "bots/workspaces", "knowledge/团队/read/资料.txt",
      "plugins/example/SKILL.md"
    ]) {
      expect(relocateManagedStoragePath("c:/OLD/" + name, [move]))
        .toBe("R:\\new\\" + name.replaceAll("/", "\\"))
    }
    for (const name of [
      "C:/old/personal/repo", "C:/old-copy/bots/workspaces/example",
      "C:/old/project-workspaces/../external", "C:/old/skills/a/file:stream",
      "C:/old/skills/a/trailing.", "https://example.org/file"
    ]) {
      expect(relocateManagedStoragePath(name, [move])).toBe(name)
    }
  })

  it("chooses the nearest retired root and preserves a path already in the active root", () => {
    const inner = "C:\\old\\project-workspaces\\inner"
    const path = inner + "\\skills\\test\\SKILL.md"
    expect(relocateManagedStoragePath(path, [move, { source: inner, target: move.target }]))
      .toBe("R:\\new\\skills\\test\\SKILL.md")
    expect(relocateManagedStoragePath(path, [{ source: move.source, target: inner }])).toBe(path)
  })
})
