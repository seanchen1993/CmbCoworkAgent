import { describe, expect, it } from "vitest"
import { getGitPanelChangePresentation as describeChange } from "./git-panel-change-presentation"

describe("file change labels in Git panel snapshots", () => {
  it.each([
    ["M ", "修改", "暂存区修改"],
    [" A", "新增", "工作区新增"],
    [" T", "类型变化", "工作区类型变化"],
    [" D", "删除", "工作区删除"],
    ["MM", "修改", "暂存区修改 · 工作区修改"],
    ["AM", "新增/修改", "暂存区新增 · 工作区修改"],
    ["AD", "新增/删除", "暂存区新增 · 工作区删除"],
    ["MT", "修改/类型变化", "暂存区修改 · 工作区类型变化"]
  ])("keeps both porcelain columns for %j", (xy, label, detail) => {
    expect(describeChange({ xy, path: "file" })).toMatchObject({ label, detail })
  })

  it.each([
    ["D ", "??"],
    ["??", "D "]
  ])("keeps both records of a deleted and recreated path (%j, %j)", (xy, companionXY) => {
    expect(describeChange({ xy, companionXY, path: "file" })).toEqual({
      kind: "deleted",
      label: "删除/未跟踪",
      shortLabel: "D/??",
      detail: "暂存区删除 · 工作区未跟踪"
    })
  })

  it.each(["DD", "AU", "UD", "UA", "DU", "AA", "UU"])(
    "presents %s as a conflict even when the operation status looks added/deleted",
    (xy) => {
      expect(describeChange({ xy, status: "deleted", path: "file" }).kind).toBe("conflicted")
    }
  )

  it("distinguishes copies, indexed moves and inferred moves", () => {
    const moved = { path: "new/file.ts", previousPath: "old/file.ts" }
    expect(describeChange({ ...moved, xy: "C " })).toMatchObject({
      label: "复制",
      pathChange: "copied"
    })
    expect(describeChange({ ...moved, xy: "RM" })).toMatchObject({
      label: "移动/修改",
      shortLabel: "RM",
      pathChange: "renamed"
    })
    expect(describeChange({ ...moved, xy: "??", inferredMove: true })).toMatchObject({
      label: "移动",
      detail: "根据内容推断",
      pathChange: "renamed"
    })
    expect(describeChange({ path: "src/new.ts", previousPath: "src/old.ts", xy: "R " }).label).toBe(
      "改名"
    )
    expect(describeChange({ path: "src/new.ts", xy: "R " }).label).toBe("重命名")
    expect(describeChange({ path: "file", xy: "??" }).label).toBe("未跟踪")
  })

  it("uses known legacy states, without guessing when raw evidence is unrecognized", () => {
    expect(describeChange({ path: "file", status: "untracked" }).label).toBe("未跟踪")
    expect(describeChange({ path: "file", status: "added" }).label).toBe("新增")
    // Simulate an older or newer IPC producer whose status is outside our union.
    const unknownFile = JSON.parse('{"path":"file","status":"future-status"}')
    expect(describeChange(unknownFile).label).toBe("未知")
    expect(describeChange({ path: "file" }).label).toBe("未知")
    expect(describeChange({ path: "file", xy: "Z?", status: "modified" }).label).toBe("未知")
  })
})
