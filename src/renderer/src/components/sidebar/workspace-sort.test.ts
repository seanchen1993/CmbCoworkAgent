import { afterEach, describe, expect, it, vi } from "vitest"
import { sortPinnedFirst } from "@/lib/sidebar-pinning"
import { WORKSPACE_ORDER_KEY, commitWorkspaceOrder } from "./workspace-order"
import {
  WORKSPACE_SORT_KEY,
  readWorkspaceSort,
  saveWorkspaceSort,
  sortWorkspaceGroups,
  type WorkspaceSort
} from "./workspace-sort"

afterEach(() => {
  vi.unstubAllGlobals()
})

const chat = (created: number, updated: number) => ({
  created_at: new Date(created),
  updated_at: new Date(updated)
})

describe("workspace sorting", () => {
  it.each([
    ["manual", ["p", "a", "b", "c", "none"]],
    ["updated", ["p", "c", "b", "a", "none"]],
    ["created", ["p", "b", "a", "c", "none"]],
    ["name", ["p", "a", "c", "b", "none"]]
  ] as const)("orders by %s independently of chat order", (mode: WorkspaceSort, expected) => {
    const groups = [
      { key: "b", path: "/b", name: "项目10", threads: [chat(9, 10), chat(1, 15)] },
      { key: "c", path: "/c", name: "项目2", threads: [chat(1, 20), chat(2, 3)] },
      { key: "a", path: "/a", name: "项目2", threads: [chat(3, 5), chat(4, 7)] },
      { key: "p", path: "/p", name: "项目99", threads: [chat(0, 0)] },
      { key: "none", path: null, name: "0", threads: [chat(50, 60)] }
    ]
    const first = groups[0].threads
    for (const group of groups) Object.freeze(group.threads)
    sortWorkspaceGroups(groups, mode)
    const result = sortPinnedFirst(groups, (group) => group.key === "p")
    expect(result.map((group) => group.key)).toEqual(expected)
    expect(result.find((group) => group.key === "b")?.threads).toBe(first)
  })

  it("breaks ties by path and puts invalid dates after valid dates", () => {
    const groups = ["z", "b", "a"].map((key) => ({
      key,
      path: key,
      name: key,
      threads: [chat(1, key === "z" ? NaN : 2)]
    }))
    sortWorkspaceGroups(groups, "updated")
    expect(groups.map((group) => group.key)).toEqual(["a", "b", "z"])
  })

  it("preserves manual ranks and rejects stale manual writes in automatic mode", () => {
    const values = new Map([
      [WORKSPACE_ORDER_KEY, "saved"],
      [WORKSPACE_SORT_KEY, "unknown"]
    ])
    const dispatchEvent = vi.fn()
    vi.stubGlobal("window", { dispatchEvent })
    vi.stubGlobal("localStorage", {
      getItem: (key: string) => values.get(key) ?? null,
      setItem: (key: string, value: string) => values.set(key, value),
      removeItem: (key: string) => values.delete(key)
    })
    expect(readWorkspaceSort()).toBe("manual")
    for (const mode of ["created", "updated", "name"] as const) {
      expect(saveWorkspaceSort(mode)).toBe(true)
      expect(readWorkspaceSort()).toBe(mode)
      expect(commitWorkspaceOrder("saved", null, null)).toContain("变化")
    }
    expect(saveWorkspaceSort("manual")).toBe(true)
    expect(readWorkspaceSort()).toBe("manual")
    expect(values).toEqual(new Map([[WORKSPACE_ORDER_KEY, "saved"]]))
    expect(dispatchEvent).toHaveBeenCalledTimes(4)
  })

  it("does not publish a mode after a storage failure", () => {
    const dispatchEvent = vi.fn()
    vi.stubGlobal("window", { dispatchEvent })
    vi.stubGlobal("localStorage", { getItem: () => "created" })
    expect(saveWorkspaceSort("name")).toBe(false)
    expect(saveWorkspaceSort("manual")).toBe(false)
    expect(readWorkspaceSort()).toBe("created")
    expect(dispatchEvent).not.toHaveBeenCalled()
  })

  it("blocks a pending manual write when the sort mode cannot be read", () => {
    const setItem = vi.fn()
    vi.stubGlobal("localStorage", {
      getItem(key: string) {
        if (key === WORKSPACE_SORT_KEY) throw new Error("read denied")
        return null
      },
      setItem
    })
    expect(readWorkspaceSort()).toBeUndefined()
    expect(commitWorkspaceOrder(null, null, { pinned: [], regular: [] })).toContain("变化")
    expect(setItem).not.toHaveBeenCalled()
  })
})
