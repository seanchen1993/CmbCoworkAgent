import { describe, expect, it } from "vitest"
import { sidebarFeatureTime, sortSidebarGroups } from "./harness-sidebar-order"

describe("project sidebar order", () => {
  it("orders pinned and regular groups by creation time independently of input order", () => {
    const groups = [
      { key: "old", time: 1, pinned: false },
      { key: "pinned-old", time: 2, pinned: true },
      { key: "new", time: 4, pinned: false },
      { key: "pinned-new", time: 3, pinned: true }
    ]
    for (const items of [groups, [...groups].reverse()]) {
      const sorted = sortSidebarGroups(
        items,
        (item) => item.time,
        (item) => item.pinned
      )
      expect(sorted.map((item) => item.key)).toEqual(["pinned-new", "pinned-old", "new", "old"])
    }
  })

  it("breaks ties consistently when sessions change order", () => {
    const items = [{ key: "feature:p:b" }, { key: "feature:p:a" }]
    const sorted = sortSidebarGroups(
      items,
      () => 1,
      () => false
    )
    expect(sorted).toEqual([items[1], items[0]])
  })

  it("prefers the binding and falls back to the earliest valid session regardless of activity", () => {
    const sessions = [
      { createdAt: "2026-12-12 14:00:00" },
      { createdAt: "2026-12-10 10:00:00" },
      { createdAt: "2026-12-11 09:00:00" },
      { createdAt: "invalid" }
    ]
    const recorded = Date.UTC(2026, 11, 9)
    expect(sidebarFeatureTime(recorded, sessions)).toBe(recorded)
    expect(sidebarFeatureTime(undefined, sessions)).toBe(Date.UTC(2026, 11, 10, 2))
    expect(sidebarFeatureTime(undefined, sessions.reverse())).toBe(Date.UTC(2026, 11, 10, 2))
    expect(sidebarFeatureTime(undefined, [])).toBe(0)
  })
})
