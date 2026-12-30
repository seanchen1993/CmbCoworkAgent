import { afterEach, beforeEach, expect, it, vi } from "vitest"
import { useBotWorks } from "@/components/bots/use-bot-works"
import { BotError, type BotClient } from "../../../../shared/bots/contracts"
import type { BotWorkItem } from "../../../../shared/bots/work"

const hooks = vi.hoisted(() => ({
  cursor: 0,
  slots: [] as unknown[],
  effects: [] as Array<() => void>
}))

vi.mock("react", () => {
  const unchanged = (previous: readonly unknown[], next: readonly unknown[]) =>
    previous.length === next.length && previous.every((value, index) => Object.is(value, next[index]))
  return {
    useState(initial: unknown) {
      const index = hooks.cursor++
      if (!(index in hooks.slots)) hooks.slots[index] = initial
      return [hooks.slots[index], (next: unknown) => {
        hooks.slots[index] = typeof next === "function" ? next(hooks.slots[index]) : next
      }]
    },
    useRef(initial: unknown) {
      return (hooks.slots[hooks.cursor++] ??= { current: initial })
    },
    useCallback(callback: unknown, deps: readonly unknown[]) {
      const index = hooks.cursor++
      const previous = hooks.slots[index] as { deps: readonly unknown[]; callback: unknown } | undefined
      if (previous && unchanged(previous.deps, deps)) return previous.callback
      hooks.slots[index] = { deps, callback }
      return callback
    },
    useEffect(effect: () => void | (() => void), deps: readonly unknown[]) {
      const index = hooks.cursor++
      const previous = hooks.slots[index] as { deps: readonly unknown[]; cleanup?: () => void } | undefined
      if (previous && unchanged(previous.deps, deps)) return
      hooks.effects.push(() => {
        previous?.cleanup?.()
        hooks.slots[index] = { deps, cleanup: effect() }
      })
    }
  }
})

beforeEach(() => {
  hooks.cursor = 0
  hooks.slots = []
  hooks.effects = []
})

function work(id: string): BotWorkItem {
  return {
    spaceId: null, projectId: null,
    id, botId: "bot", threadId: `thread-${id}`, parentThreadId: "main", title: id,
    goal: "Original goal", audienceKey: "desktop", state: "active", threadInitialized: true,
    version: 1, createdAt: 0, updatedAt: 0, executionState: "completed", pendingPeers: 0, backgroundBusy: false
  }
}

const missingDetail = () => new Error(
  "Error invoking remote method 'bots:work:get': BotError: 工作不属于当前 Bot"
)

afterEach(() => vi.unstubAllGlobals())

function fixture(withIm = true) {
  vi.stubGlobal("window", new EventTarget())
  const firstPage = Array.from({ length: 40 }, (_, index) => work(`first-${index}`))
  const later = ["unlinked", "deleted", "committed", "retry-cleanup", "surviving"].map(work)
  const rows = new Map([...firstPage, ...later].map(row => [row.id, row]))
  const list = vi.fn<NonNullable<BotClient["works"]>["list"]>(async (_botId, cursor) => ({
    priority: [],
    items: cursor ? later : firstPage.flatMap(row => rows.get(row.id) ?? []),
    nextCursor: cursor ? "older-page" : "second-page"
  }))
  const summaries = vi.fn<NonNullable<BotClient["works"]>["summaries"]>(async (_botId, ids, allowMissing) => {
    const found = ids.flatMap(id => rows.get(id) ?? [])
    if (found.length !== ids.length && !allowMissing)
      throw new BotError("NOT_FOUND", "工作摘要不属于当前 Bot")
    return found.reverse()
  })
  const get = vi.fn<NonNullable<BotClient["works"]>["get"]>(async (_botId, id) => {
    const row = rows.get(id)
    if (!row) throw missingDetail()
    return row
  })
  const conversationWorks = vi.fn<NonNullable<NonNullable<BotClient["im"]>["conversationWorks"]>>()
  const activityPage = vi.fn(async () => ({ priority: [], items: later, nextCursor: null }))
  const client = { hostId: "local", subscribe: () => () => {}, works: { list, activityPage, summaries, get },
    im: withIm ? { conversationWorks } : undefined } as unknown as BotClient
  const render = (selectedId: string | null = null, revision = 0, audience = "desktop", previewId?: string,
    project?: string, source: "activity" | "directory" = "directory") => {
    hooks.cursor = 0
    const result = useBotWorks(client, "bot", selectedId, revision, audience, previewId,
      project ? `space:${project}` : undefined, source, project && `main-${project}`)
    for (const effect of hooks.effects.splice(0)) effect()
    return result
  }
  const refresh = async (selectedId: string | null = null, revision = 0, audience = "desktop") => {
    await render(selectedId, revision, audience).refresh()
    return render(selectedId, revision, audience)
  }
  return { firstPage, later, rows, list, activityPage, conversationWorks, summaries, get, render, refresh }
}

it("filters mixed project replies and clears stale previews before rendering a different project", async () => {
  const { firstPage, later, list, activityPage, get, summaries, render } = fixture()
  const a = Object.assign(firstPage[0], { spaceId: "a", parentThreadId: "main-a" })
  const b = Object.assign(firstPage[1], { spaceId: "b", parentThreadId: "main-b" })
  const old = Object.assign(later[0], { spaceId: "a", parentThreadId: "main-a" })
  const view = (project: string) => render(a.id, 0, "desktop", old.id, project)
  await view("a").refresh()
  expect(list).toHaveBeenCalledWith("bot", undefined, "", "main-a")
  expect(get).toHaveBeenCalledWith("bot", old.id, "main-a")
  expect(view("a").items).toEqual([a])
  expect(view("a").preview).toEqual(old)
  await view("a").more()
  await view("a").refresh()
  expect(summaries).toHaveBeenCalledWith("bot", [old.id], true, "main-a")
  expect(view("a").items).toEqual([a, old])
  expect(view("b")).toMatchObject({ items: [], preview: null, selected: null })
  await view("b").refresh()
  expect(view("b")).toMatchObject({ items: [b], preview: null, selected: null })
  const activity = () => render(null, 0, "desktop", undefined, "a", "activity")
  await activity().refresh()
  expect(activityPage).toHaveBeenCalledWith("bot", undefined, undefined, "main-a")
  expect(activity().items).toEqual([old])
})

it("keeps the open task selected when another task cannot be previewed", async () => {
  const { firstPage: [active], render } = fixture()
  const view = () => render(active.id, 0, "desktop", "missing")
  await view().refresh()
  const { selected, preview, error, previewError } = view()
  expect(selected).toEqual(active)
  expect(preview).toBeNull()
  expect(previewError).toBeTruthy()
  expect(error).toBeNull()
})

it("refreshes loaded pages after unlink and original-thread deletion, retaining valid work and its order", async () => {
  const { firstPage, later, rows, summaries, render, refresh } = fixture()
  await (await refresh()).more()
  expect(render().items.slice(40)).toEqual(later)
  const [unlinked, deleted, committed, retryCleanup, surviving] = later
  const detached = (row: BotWorkItem): BotWorkItem => ({
    ...row,
    conversation: {
      ref: { kind: "local_thread", threadId: row.threadId, incarnation: { token: "original", legacyCreatedAt: 0 } },
      origin: "existing",
      state: "detached"
    }
  })
  rows.set(unlinked.id, detached(unlinked))
  rows.delete(deleted.id)
  rows.set(committed.id, { ...committed, deletionCommitted: true })
  const retry = { ...detached(retryCleanup), deletionPending: true as const }
  rows.set(retry.id, retry)
  const renamed = { ...surviving, title: "New title" }
  rows.set(surviving.id, renamed)

  const view = await refresh(surviving.id, 1)
  expect(summaries).toHaveBeenLastCalledWith("bot", later.map(row => row.id), true)
  expect(view.items).toEqual([...firstPage, retry, renamed])
  expect(view.selected).toEqual(renamed)
  expect(view.error).toBeNull()
  expect(view.cursor).toBe("older-page")
})

async function expandedSearch() {
  const f = fixture()
  const [oldMatch, olderDraft] = f.later
  const recent = f.firstPage.map(row => ({ ...row, title: `release ${row.title}` }))
  const older = { ...oldMatch, title: "release archive" }
  for (const row of [...recent, older]) f.rows.set(row.id, row)
  await f.refresh()
  f.list.mockImplementation(async (_botId, cursor, query = "") => {
    const matches = [...f.rows.values()].filter(row => row.title.includes(query))
    const offset = cursor === "search-page-2" ? 40 : 0
    return {
      priority: [],
      items: matches.slice(offset, offset + 40),
      nextCursor: matches.length > offset + 40 ? "search-page-2" : null
    }
  })
  f.render().setQuery("release")
  await (await f.refresh()).more()
  expect(f.render().items).toEqual([...recent, older])
  expect(f.render().cursor).toBeNull()
  f.list.mockClear()
  return { ...f, recent, older, olderDraft }
}

it("drops a renamed work from expanded search results when its title stops matching", async () => {
  const { rows, older, recent, list, summaries, refresh } = await expandedSearch()
  rows.set(older.id, { ...older, title: "Archived investigation" })

  const view = await refresh(null, 1)
  expect(view.items).toEqual(recent)
  expect(view.cursor).toBeNull()
  expect(list.mock.calls).toEqual([["bot", undefined, "release"]])
  expect(summaries).not.toHaveBeenCalled()
})

it("includes an older work renamed into the search after the last page was loaded", async () => {
  const { rows, older, olderDraft, recent, list, summaries, refresh } = await expandedSearch()
  const renamed = { ...olderDraft, title: "release retrospective" }
  rows.set(renamed.id, renamed)

  const view = await refresh(null, 1)
  expect(view.items).toEqual([...recent, older, renamed])
  expect(view.cursor).toBeNull()
  expect(list.mock.calls).toEqual([["bot", undefined, "release"], ["bot", "search-page-2", "release"]])
  expect(summaries).not.toHaveBeenCalled()
})

it("switches to the group's directory and cursor when a private refresh is in flight", async () => {
  const { list, conversationWorks, recent, render, refresh } = await expandedSearch()
  const groupWork = { ...work("group-work"), audienceKey: "im:other-audience" }
  const newPage = { items: [groupWork], priority: [], nextCursor: "new-audience-page-2" }
  let finishOldPage!: (page: typeof newPage) => void
  list.mockImplementationOnce(() => new Promise(resolve => { finishOldPage = resolve }))
  conversationWorks.mockResolvedValueOnce(newPage).mockResolvedValueOnce({ items: [], priority: [], nextCursor: null })
  const old = render(null, 1).refresh()
  await Promise.resolve()
  const current = refresh(null, 2, "other-audience")
  finishOldPage({ ...newPage, items: recent, nextCursor: "old-audience-page-2" })
  await old

  const view = await current
  expect(view.items).toEqual([groupWork])
  expect(view.cursor).toBe("new-audience-page-2")
  await view.more()
  expect(list.mock.calls).toEqual([["bot", undefined, "release"]])
  expect(conversationWorks.mock.calls).toEqual([
    ["bot", "other-audience", undefined, "release"], ["bot", "other-audience", "new-audience-page-2", "release"]
  ])
})

it("reports an unavailable group directory without listing private tasks", async () => {
  const { refresh, list } = fixture(false)
  const view = await refresh(null, 0, "group")
  expect(view.items).toEqual([])
  expect(view.error).toBe("当前主机不支持查看招乎群任务")
  expect(list).not.toHaveBeenCalled()
})

it.each([
  ["typed", () => new BotError("NOT_FOUND", "工作不属于当前 Bot")],
  ["Electron", missingDetail]
] as const)("refreshes the directory when the selected detail is missing (%s)", async (_, missing) => {
  const { firstPage, rows, get, refresh } = fixture()
  const [original, valid] = firstPage
  expect((await refresh(original.id)).selected).toEqual(original)
  const renamed = { ...valid, title: "Updated after selection disappeared" }
  rows.delete(original.id)
  rows.set(valid.id, renamed)
  get.mockRejectedValueOnce(missing())
  const view = await refresh(original.id, 1)
  expect(view.items[0]).toEqual(renamed)
  expect(view.selected).toBeNull()
  expect(view.error).toBe("工作不属于当前 Bot")
  expect((await refresh(valid.id, 1)).selected).toEqual(renamed)
})

it.each(["detail", "summaries"] as const)("surfaces a storage error while reading %s", async source => {
  const { later, get, summaries, refresh } = fixture()
  await (await refresh()).more()
  const failure = new Error(`Error invoking remote method 'bots:work:${source === "detail" ? "get" : "summaries"}': Error: database is locked`)
  if (source === "detail") get.mockRejectedValueOnce(failure)
  else summaries.mockRejectedValueOnce(failure)
  const view = await refresh(later[0].id, 1)
  expect(view.error).toBe("database is locked")
  expect(view.selected).toBeNull()
})
