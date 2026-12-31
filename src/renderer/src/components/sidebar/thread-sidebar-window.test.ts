import { describe, expect, it } from "vitest"
import { contiguousCount, pinnedWorkspaceLabel, selectBoundedSidebarWindow } from "./thread-sidebar-window"

describe("thread sidebar bounded window", () => {
  it.each([
    [61, 60, [], 61],
    [62, 61, [60], 62],
    [63, 62, [], 60],
    [64, 63, [60], 61]
  ] as const)("allows only the unbroken prefix of %i workspaces to move",
    (count, selected, extras, expected) => {
      const groups = Array.from({ length: count }, (_, i) => ({ key: i }))
      const visible = selectBoundedSidebarWindow(groups, 60, selected, extras)
      expect(contiguousCount(groups, visible.items)).toBe(expected)
      const moved = groups.splice(expected - 1, 1)[0]
      groups.unshift(moved)
      const after = selectBoundedSidebarWindow(groups, Math.max(60, expected),
        groups.findIndex(group => group.key === selected))
      expect(after.items).toContain(visible.items[expected - 2])
      expect(after.items[0]).toBe(moved)
    })
  it("keeps a contiguous menu source mounted when focus leaves chat 62 for the menu", () => {
    const groups = Array.from({ length: 64 }, (_, i) => i + 1)
    const focused = selectBoundedSidebarWindow(groups, 60, 60, [61, 63])
    const retained = contiguousCount(groups, focused.items)
    const inMenu = selectBoundedSidebarWindow(groups, Math.max(60, retained), 60)
    expect(inMenu.items.slice(-2)).toEqual([61, 62])
    expect(inMenu.hiddenCount).toBe(2)
  })

  it("shows the shortest distinct suffix without exposing managed inbox paths", () => {
    const a = {name: "docs", path: "C:/team/a/docs", isManagedInbox: false}
    const b = {...a, path: "C:/team/b/docs"}
    const inbox = {...a, isManagedInbox:true}
    expect(pinnedWorkspaceLabel(a, [a,b])).toBe("a/docs")
    expect(pinnedWorkspaceLabel(inbox, [inbox,b])).toBe("docs")
  })

  it("keeps a far selected task visible without mounting its entire prefix", () => {
    const items = Array.from({ length: 10_000 }, (_, index) => index)
    const window = selectBoundedSidebarWindow(items, 5, 9_999)

    expect(window.items).toEqual([0, 1, 2, 3, 4, 9_999])
    expect(window.items).toHaveLength(6)
    expect(window.hiddenCount).toBe(9_994)
    expect(window.selectedOutsideWindow).toBe(true)
  })

  it("caps workspace headers while keeping an off-window selected workspace", () => {
    const projects = Array.from({ length: 10_000 }, (_, index) => `project-${index}`)
    const window = selectBoundedSidebarWindow(projects, 60, 8_000)

    expect(window.items).toHaveLength(61)
    expect(window.items.at(-1)).toBe("project-8000")
  })
})

it("keeps the scroll anchor and keyboard focus without rendering the skipped prefix", () => {
  const items = Array.from({ length: 1000 }, (_, index) => index)
  const window = selectBoundedSidebarWindow(items, 2, 999, [998, 998, 999, -1, 0, 400])
  expect(window.items).toEqual([0, 1, 400, 998, 999])
  expect(window.hiddenCount).toBe(995)
})
