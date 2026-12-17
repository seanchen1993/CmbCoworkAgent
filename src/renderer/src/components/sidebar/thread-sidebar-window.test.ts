import { describe, expect, it } from "vitest"
import { pinnedWorkspaceLabel, selectBoundedSidebarWindow } from "./thread-sidebar-window"

describe("thread sidebar bounded window", () => {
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
