import { describe, expect, it, vi } from "vitest"
import { invalidateSidebarRow, observeSidebarChanges } from "./chat-sidebar-events"
import { SidebarDirectory, sidebarIdentity } from "./chat-sidebar-directory"
import type { SidebarPreferences, SidebarQuery } from "../../../shared/chat-sidebar"
import type { Thread } from "@/types"

function row(time: number, title = String(time)): Thread {
  return {
    thread_id: String(time),
    title,
    status: "idle",
    created_at: new Date(time),
    updated_at: new Date(time),
    metadata: {}
  }
}

function fixture() {
  const rows = Array.from({ length: 2000 }, (_, i) => row(2000 - i))
  const prefs: SidebarPreferences = {
    session: "a",
    sort: "created",
    temporary: false,
    revision: 0,
    pins: [sidebarIdentity(row(1))]
  }
  const api = {
    sidebarPreferences: vi.fn(async () => prefs),
    sidebarChange: vi.fn(async () => ({ ...prefs, revision: 1 })),
    sidebarPage: vi.fn(async ({ ids, before }: SidebarQuery) => {
      const filtered = rows.filter((r) =>
        ids ? ids.includes(r.thread_id) : !before || +r.created_at < before.time
      )
      const threads = filtered.slice(0, 128)
      const last = threads.at(-1)
      return {
        hasMore: filtered.length > threads.length,
        threads,
        beforeUpdatedAt: null,
        beforeThreadId: null,
        sidebar: {
          skipped: 0,
          cursor: last ? { time: +last.created_at, id: last.thread_id } : null
        }
      }
    })
  }
  return { rows, api, dir: new SidebarDirectory(api) }
}

describe("sidebar loading", () => {
  it("shares the cold lookup with pins, keeps five recent rows through sort, and bounds page work", async () => {
    const { dir, api } = fixture()
    const prefs = await api.sidebarPreferences()
    const recent = Array.from({ length: 25 }, (_, i) => sidebarIdentity(row(i + 1)))
    api.sidebarPreferences.mockResolvedValue({ ...prefs, recent })
    await dir.refresh()
    expect(api.sidebarPage).toHaveBeenCalledTimes(2)
    expect(api.sidebarPage.mock.calls[1][0].ids).toEqual(["1", "2", "3", "4", "5", "6"])
    expect(dir.snapshot().rows).toHaveLength(134)
    await dir.loadMore()
    expect(api.sidebarPage).toHaveBeenCalledTimes(3)
    expect(dir.snapshot().rows).toHaveLength(262)
    api.sidebarChange.mockResolvedValue({ ...prefs, revision: 1, sort: "updated" })
    await dir.change({ action: "sort", sort: "updated" }, dir.snapshot().preferences!, null)
    expect(dir.snapshot().rows).toHaveLength(134)
    expect(dir.snapshot().recent).toEqual(recent)
    dir.reset()
    expect(dir.snapshot().recent).toEqual([])
  })

  it("does not republish a stable snapshot on repeated head reads", async () => {
    const { dir, api } = fixture()
    await dir.refresh()
    const previous = dir.snapshot()
    const changed = vi.fn()
    const off = dir.subscribe(changed)
    try {
      for (let i = 0; i < 10; i++) await dir.refresh()
      expect(dir.snapshot()).toBe(previous)
      expect(changed).not.toHaveBeenCalled()
      expect(api.sidebarPreferences).toHaveBeenCalledTimes(11)
    } finally {
      off()
      dir.reset()
    }
  })

  it("retains the failed tail through a head refresh and retries only that cursor", async () => {
    const { dir, api } = fixture()
    await dir.refresh()
    await dir.loadMore()
    const initial = dir.snapshot().rows
    api.sidebarPage.mockRejectedValueOnce(new Error("tail unavailable"))
    await dir.loadMore()
    const failedQuery = api.sidebarPage.mock.calls.at(-1)![0]
    expect(failedQuery.before).toBeDefined()
    expect(dir.snapshot().loadMoreError).toContain("tail unavailable")
    expect(dir.snapshot().error).toBeUndefined()
    await dir.refresh()
    expect(dir.snapshot().loadMoreError).toContain("tail unavailable")
    expect(dir.snapshot().rows).toBe(initial)
    api.sidebarPage.mockClear()
    await dir.loadMore()
    expect(api.sidebarPage).toHaveBeenCalledTimes(1)
    expect(api.sidebarPage.mock.calls[0][0]).toEqual(failedQuery)
    expect(dir.snapshot().loadMoreError).toBeUndefined()
    expect(dir.snapshot().rows.length).toBe(initial.length + 128)
    dir.reset()
  })

  it.each(["success", "failure"])(
    "ignores late tail %s after the list shrinks to one page",
    async (outcome) => {
      const { dir, api, rows } = fixture()
      await dir.refresh()
      const oldPage = await api.sidebarPage({ sort: "created", before: { time: 1873, id: "1873" } })
      let finish!: () => void
      api.sidebarPage.mockImplementationOnce(
        () =>
          new Promise((resolve, reject) => {
            finish = () =>
              outcome === "success" ? resolve(oldPage) : reject(new Error("stale tail"))
          })
      )
      const pending = dir.loadMore()
      rows.splice(10)
      await dir.refresh()
      finish()
      await pending
      expect(dir.snapshot().rows).toEqual(rows)
      expect(dir.snapshot().hasMore).toBe(false)
      expect(dir.snapshot().loading).toBe(false)
      expect(dir.snapshot().loadMoreError).toBeUndefined()
      dir.reset()
    }
  )

  it("keeps the deep cursor while filling a multi-page gap and retaining a cold pin", async () => {
    const { dir, rows } = fixture()
    await dir.refresh()
    expect(dir.snapshot().rows.at(-1)?.thread_id).toBe("1")
    for (let i = 1; i < 10; i++) await dir.loadMore()
    rows.unshift(...Array.from({ length: 300 }, (_, i) => row(2300 - i)))
    await Promise.all([dir.refresh(), dir.loadMore()])
    for (let i = 0; i < 10; i++) await dir.refresh()
    expect(dir.snapshot().rows).toEqual([...rows.slice(0, 1708), row(1)])
    dir.reset()
  })

  it("revalidates deep visible rows on notifications without IDs", async () => {
    const { rows, dir } = fixture()
    await dir.refresh()
    await dir.loadMore()
    dir.setVisible(["1800", "1801"])
    rows.splice(199, 2, row(1800, "changed"))
    await dir.refresh()
    expect(dir.snapshot().rows.find((r) => r.thread_id === "1800")?.title).toBe("changed")
    expect(dir.snapshot().rows.some((r) => r.thread_id === "1801")).toBe(false)
    dir.reset()
  })

  it("does not lose the old sort on failed writes or silently unpin on failed reads", async () => {
    const { api, dir } = fixture()
    const read = api.sidebarPage.getMockImplementation()!
    api.sidebarPage.mockImplementation((query) =>
      query.ids ? Promise.reject(new Error("offline")) : read(query)
    )
    await dir.refresh()
    expect(dir.snapshot().error).toContain("offline")
    expect(dir.snapshot().rows).toHaveLength(128)
    expect(api.sidebarChange).not.toHaveBeenCalled()
    api.sidebarChange.mockRejectedValueOnce(new Error("stale"))
    await expect(
      dir.change({ action: "sort", sort: "updated" }, dir.snapshot().preferences!, null)
    ).rejects.toThrow("stale")
    expect(dir.snapshot().preferences?.sort).toBe("created")
    dir.reset()
  })

  it("does not resurrect a deletion between a sort preview and the write acknowledgement", async () => {
    const { api, dir } = fixture()
    await dir.refresh()
    api.sidebarChange.mockImplementationOnce(async () => {
      dir.invalidate("2000", true)
      return { ...dir.snapshot().preferences!, revision: 1, sort: "updated" }
    })
    await dir.change({ action: "sort", sort: "updated" }, dir.snapshot().preferences!, null)
    expect(dir.snapshot().rows.some((row) => row.thread_id === "2000")).toBe(false)
    dir.reset()
  })

  it("can resume paging after initially reading an empty database", async () => {
    const { dir, rows } = fixture()
    const saved = rows.splice(0)
    await dir.refresh()
    rows.push(...saved)
    await dir.refresh()
    expect(dir.snapshot().hasMore).toBe(true)
    await dir.loadMore()
    expect(dir.snapshot().rows.some((row) => row.thread_id === "1800")).toBe(true)
    dir.reset()
  })

  it("prunes the authoritative front even when the removed row was collapsed", async () => {
    const { dir, rows } = fixture()
    await dir.refresh()
    dir.setVisible(rows.slice(0, 5).map((row) => row.thread_id))
    const [deleted] = rows.splice(5, 1)
    await dir.refresh()
    expect(dir.snapshot().rows).not.toContain(deleted)
    dir.reset()
  })

  it("resumes when importing an older tail into a formerly complete directory", async () => {
    const { dir, rows, api } = fixture()
    api.sidebarPreferences.mockResolvedValue({
      session: "a",
      revision: 0,
      sort: "created",
      temporary: false,
      pins: []
    })
    const older = rows.splice(1)
    await dir.refresh()
    rows.push(...older.slice(0, 200))
    await dir.refresh()
    expect(dir.snapshot().hasMore).toBe(true)
    await dir.loadMore()
    expect(dir.snapshot().rows).toEqual(rows)
    dir.reset()
  })

  it("reopens a completed deep cursor after older rows arrive", async () => {
    const { dir, rows } = fixture()
    rows.splice(256)
    await dir.refresh()
    await dir.loadMore()
    expect(dir.snapshot().hasMore).toBe(false)
    rows.push(row(10))
    await dir.refresh()
    expect(dir.snapshot().hasMore).toBe(true)
    await dir.loadMore()
    expect(dir.snapshot().rows.at(-1)).toEqual(row(10))
    expect(dir.snapshot().hasMore).toBe(false)
    dir.reset()
  })

  it("waits for an explicit retry on preferences failure", async () => {
    vi.useFakeTimers()
    const { dir, api } = fixture()
    try {
      api.sidebarPreferences.mockRejectedValue(new Error("unavailable"))
      dir.invalidate("old")
      await vi.advanceTimersByTimeAsync(250)
      expect(api.sidebarPreferences).toHaveBeenCalledTimes(1)
      expect(dir.snapshot()).toMatchObject({ preferenceError: true, ready: false })
    } finally {
      dir.reset()
      vi.useRealTimers()
    }
  })

  it("retains valid pins and never unpins an unreadable sibling", async () => {
    const { dir, api } = fixture()
    const prefs = await api.sidebarPreferences()
    prefs.pins.push(sidebarIdentity(row(-1)))
    const read = api.sidebarPage.getMockImplementation()!
    api.sidebarPage.mockImplementation(async (query) => {
      const result = await read(query)
      if (query.ids) result.sidebar.skipped++
      return result
    })
    await dir.refresh()
    expect(dir.snapshot()).toMatchObject({ warning: true, preferenceError: false })
    expect(dir.snapshot().rows.at(-1)?.thread_id).toBe("1")
    expect(api.sidebarChange).not.toHaveBeenCalled()
    dir.reset()
  })

  it("rejects a late confirmation when the same incarnation changed workspaces", async () => {
    const { rows, dir, api } = fixture()
    const old = (rows[0] = { ...row(2000), metadata: { workspacePath: "/old" } })
    await dir.refresh()
    const read = api.sidebarPage.getMockImplementation()!
    let resume!: () => void
    const delay = new Promise<void>((resolve) => {
      resume = resolve
    })
    api.sidebarPage.mockImplementationOnce(async (query) => {
      const snapshot = await read(query)
      await delay
      return snapshot
    })
    const confirmation = dir.confirm(old, "a")
    rows[0] = { ...old, metadata: { workspacePath: "/fresh" } }
    await dir.refresh()
    resume()
    expect(await confirmation).toBeUndefined()
    expect(dir.snapshot().rows[0]).toEqual(rows[0])
    dir.reset()
  })

  it("keeps authenticated ordinary rows when the pin table fails and recovers on retry", async () => {
    const { dir, api } = fixture()
    const prefs = { ...(await api.sidebarPreferences()), pins: [], revision: -1, unavailable: true }
    api.sidebarPreferences.mockResolvedValueOnce(prefs)
    await dir.refresh()
    expect(dir.snapshot()).toMatchObject({ ready: true, preferenceError: true })
    expect(dir.snapshot().rows).toHaveLength(128)
    await expect(dir.change({ action: "sort", sort: "updated" }, prefs, null)).rejects.toThrow()
    expect(api.sidebarChange).not.toHaveBeenCalled()
    await dir.refresh()
    expect(dir.snapshot().preferenceError).toBe(false)
    expect(dir.snapshot().preferences?.pins).toHaveLength(1)
    dir.reset()
  })

  it("keeps invalidations received while preferences are in flight", async () => {
    const { dir, rows } = fixture()
    await dir.refresh()
    const pending = dir.refresh()
    rows[0] = row(2000, "changed")
    rows.unshift(row(2001))
    dir.invalidate("2000")
    dir.invalidate("2001")
    await pending
    expect(dir.snapshot().rows.slice(0, 2)).toEqual(rows.slice(0, 2))
    dir.reset()
  })

  it("keeps an editor mounted through in-flight deletion and releases on resume or reset", async () => {
    const { dir, rows } = fixture()
    await dir.refresh()
    const initial = dir.snapshot()
    const pending = dir.refresh()
    dir.pauseEditing(true)
    rows.splice(0)
    await pending
    expect(dir.snapshot()).toBe(initial)
    dir.pauseEditing(false)
    expect(dir.snapshot().rows).toEqual([])
    rows.push(row(3000))
    await dir.refresh()
    expect(dir.snapshot().rows).toEqual(rows)
    dir.pauseEditing(true)
    dir.reset()
    expect(dir.snapshot().preferences).toBeUndefined()
  })

  it.each([{ workspacePath: "/moved" }, { remoteReadOnly: true }, { targetKind: "inbox" }])(
    "refreshes the row but rejects the stale click when its authority changes %o",
    async (metadata) => {
      const { dir, rows } = fixture()
      await dir.refresh()
      const original = rows[0]
      rows[0] = { ...original, metadata }
      expect(await dir.confirm(original, "a")).toBeUndefined()
      expect(dir.snapshot().rows[0]).toEqual(rows[0])
      expect(await dir.confirm(rows[0], "a")).toEqual(rows[0])
      dir.reset()
    }
  )

  it("exposes resolved pins while the ordinary page is pending or unavailable", async () => {
    const { dir, api } = fixture()
    const read = api.sidebarPage.getMockImplementation()!
    let fail!: () => void
    api.sidebarPage.mockImplementationOnce(
      () =>
        new Promise((_, reject) => {
          fail = () => reject(new Error("offline"))
        })
    )
    const pending = dir.refresh()
    await vi.waitFor(() => expect(dir.snapshot().ready).toBe(true))
    expect(dir.snapshot().rows.map((row) => row.thread_id)).toEqual(["1"])
    fail()
    await pending
    expect(dir.snapshot().error).toContain("offline")
    expect(dir.snapshot().rows.map((row) => row.thread_id)).toEqual(["1"])
    api.sidebarPage.mockImplementation(read)
    await dir.refresh()
    expect(dir.snapshot().rows).toHaveLength(129)
    expect(dir.snapshot().error).toBeUndefined()
    dir.reset()
  })

  it("refreshes a cold pin after a workspace move without focus or a new head read", async () => {
    const { dir, rows, api } = fixture()
    await dir.refresh()
    const unsubscribe = observeSidebarChanges(dir.invalidate)
    vi.useFakeTimers()
    try {
      api.sidebarPage.mockClear()
      rows[rows.length - 1] = { ...row(1), metadata: { workspacePath: "/moved" } }
      invalidateSidebarRow("1")
      await vi.advanceTimersByTimeAsync(100)
      expect(dir.snapshot().rows.at(-1)?.metadata?.workspacePath).toBe("/moved")
      expect(api.sidebarPage).toHaveBeenCalledTimes(1)
      expect(api.sidebarPage.mock.calls[0][0].ids).toEqual(["1"])
    } finally {
      unsubscribe()
      dir.reset()
      vi.useRealTimers()
    }
  })

  it("drops late responses on deletion and account replacement", async () => {
    const { dir } = fixture()
    await dir.refresh()
    const load = dir.loadMore()
    dir.invalidate("1800", true)
    await load
    expect(dir.snapshot().rows.some((r) => r.thread_id === "1800")).toBe(false)
    const old = dir.refresh()
    dir.reset()
    await old
    expect(dir.snapshot().rows).toEqual([])
    expect(dir.snapshot().preferences).toBeUndefined()
  })
})
