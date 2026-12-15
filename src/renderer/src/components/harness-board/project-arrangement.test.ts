import { afterEach, describe, expect, it, vi } from "vitest"
import {
  applyProjectOrder,
  moveProject,
  projectActivity,
  projectDropIndex,
  projectOrderKey,
  projectScrollSpeed,
  readPreferences
} from "./project-arrangement"

describe("project arrangement", () => {
  afterEach(() => vi.unstubAllGlobals())

  it("moves within a system without changing hidden projects or other systems", () => {
    const order = ["a", "b", "c", "d", "e"]
    const group = ["a", "b", "c"]
    expect(moveProject(order, group, "c", "a", false)).toEqual(["c", "a", "b", "d", "e"])
    expect(moveProject(order, group, "a", "c", true)).toEqual(["b", "c", "a", "d", "e"])
    expect(moveProject(order, group, "a", "d", true)).toBe(order)
    expect(moveProject(order, group, "d", "b", false)).toBe(order)
    expect(moveProject(order, group, "b", "b", false)).toBe(order)
    expect(moveProject(order, group, "a", "b", false)).toBe(order)
  })

  it("uses the latest of project and feature sessions and skips invalid dates", () => {
    const early = { lastActiveAt: "2026-01-01 10:00:00" }
    const late = { lastActiveAt: "2026-01-01 12:00:00" }
    const activity = projectActivity(
      new Map([
        ["a", [early]],
        ["b", [late]]
      ]),
      new Map([
        ["a", [late]],
        ["b", [early]],
        ["c", [{ lastActiveAt: "" }]]
      ])
    )
    expect(activity).toEqual([
      ["a", Date.parse(late.lastActiveAt)],
      ["b", Date.parse(late.lastActiveAt)]
    ])
  })

  it("restores per-user preferences and defaults to active cards", () => {
    const prefs = { view: "list", mode: "created", ids: ["b", "a"] }
    vi.stubGlobal("localStorage", {
      getItem: (key: string) => (key === "alice" ? JSON.stringify(prefs) : null)
    })
    expect(readPreferences("alice")).toEqual(prefs)
    expect(readPreferences("bob")).toEqual({ view: "cards", mode: "active", ids: [] })
  })
})

describe("project drag preview", () => {
  const grid = Array.from({ length: 5 }, (_, i) => {
    const top = Math.floor(i / 3) * 80
    const left = (i % 3) * 100
    return { top, bottom: top + 80, left, right: left + 100 }
  })

  it("moves past tile centers and accepts the empty end of the last row", () => {
    expect(projectDropIndex(grid, 0, 10, 30, false)).toBe(0)
    expect(projectDropIndex(grid, 0, 125, 30, false)).toBe(0)
    expect(projectDropIndex(grid, 0, 160, 30, false)).toBe(1)
    expect(projectDropIndex(grid, 1, 160, 30, false)).toBe(1)
    expect(projectDropIndex(grid, 0, 260, 105, false)).toBe(4)
    expect(projectDropIndex(grid, 0, 308, 50, false)).toBe(2)
    expect(projectDropIndex(grid, 4, 10, -5, false)).toBe(0)
    expect(projectDropIndex(grid, 4, -3, 20, false)).toBe(0)
    expect(projectDropIndex(grid, 2, 35, 100, false)).toBe(2)
    expect(projectDropIndex(grid, 2, 75, 100, false)).toBe(3)
  })

  it("tolerates subpixel row alignment differences in multi-column grids", () => {
    const subpixelGrid = grid.map((slot, index) => ({
      ...slot,
      top: slot.top + (index % 3) * 0.5,
      bottom: slot.bottom + (index % 3) * 0.5
    }))
    expect(projectDropIndex(subpixelGrid, 0, 160, 30, false)).toBe(1)
    expect(projectDropIndex(subpixelGrid, 0, 260, 30, false)).toBe(2)
    expect(projectDropIndex(subpixelGrid, 2, 20, 80.2, false)).toBe(0)
  })

  it.each([true, false])("uses vertical centers for a single column (list=%s)", (list) => {
    const rows = [grid[0], grid[3]]
    expect(projectDropIndex(rows, 0, 90, 102, list)).toBe(0)
    expect(projectDropIndex(rows, 0, 10, 132, list)).toBe(1)
    expect(projectDropIndex(rows, 1, 90, 5, list)).toBe(0)
    expect(projectDropIndex(rows, 1, 20, 65, list)).toBe(1)
  })

  it("only scrolls near viewport edges and caps speed outside them", () => {
    expect(projectScrollSpeed(156, 100, 500)).toBe(0)
    expect(projectScrollSpeed(444, 100, 500)).toBe(0)
    expect(projectScrollSpeed(128, 100, 500)).toBe(-450)
    expect(projectScrollSpeed(472, 100, 500)).toBe(450)
    expect(projectScrollSpeed(700, 100, 500)).toBe(900)
  })

  it("optimistically reorders the current page without adding off-page IDs or moving archives", () => {
    const page = ["a", "b", "archive", "c"].map((projectId) => ({ projectId }))
    const result = applyProjectOrder(page, ["hidden", "b", "a", "c"])
    expect(result).toEqual([page[1], page[0], page[2], page[3]])
    expect(result[0]).toBe(page[1])
    expect(page[0].projectId).toBe("a")
  })
})

describe("catalog reload signature", () => {
  const page = ["a", "b", "c"].map((projectId) => ({
    projectId,
    systemId: projectId === "c" ? "B" : "A",
    lifecycle: { status: "active" as const, createAt: "2026-01-01 00:00:00" }
  }))
  function key(mode: "active" | "manual", a: number, b: number, c: number) {
    const activity: [string, number][] = [
      ["a", a],
      ["b", b],
      ["c", c]
    ]
    return projectOrderKey({ mode, activity, ids: ["a", "b", "c"] }, page)
  }

  it("ignores streaming timestamps while preserving meaningful group and item changes", () => {
    expect(key("active", 5, 2, 3)).toBe(key("active", 6, 4, 3))
    expect(key("active", 5, 2, 3)).not.toBe(key("active", 2, 5, 3))
    expect(key("manual", 5, 2, 3)).toBe(key("manual", 2, 5, 3))
    expect(key("manual", 5, 2, 3)).not.toBe(key("manual", 5, 2, 6))
    expect(key("manual", 5, 2, 3)).not.toBe(key("active", 5, 2, 3))
  })

  it("accounts for projects without sessions when a conversation becomes more recent", () => {
    const time = Date.parse("2026-01-01T00:00:00+08:00")
    const signature = (timestamp: number) =>
      projectOrderKey({ mode: "active", activity: [["c", timestamp]] }, page)
    expect(signature(time - 1)).not.toBe(signature(time + 1))
    expect(signature(time + 1)).toBe(signature(time + 2))
  })
})
