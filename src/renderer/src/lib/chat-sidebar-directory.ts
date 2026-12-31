import type { Thread } from "@/types"
import { recentChats, useChatVisits } from "./chat-visits"
import type { ThreadSummaryPage } from "../../../main/types"
import {
  compareCursors,
  compareThreadIdsDesc,
  sidebarIdentity,
  sidebarWorkBinding,
  type SidebarChange,
  type SidebarCursor,
  type SidebarGuard,
  type SidebarIdentity,
  type SidebarPreferences,
  type SidebarQuery,
  type SidebarSort,
  type SidebarWrite
} from "../../../shared/chat-sidebar"
import { matchesThreadIncarnationSnapshot } from "../../../shared/thread-incarnation"

export { sidebarIdentity } from "../../../shared/chat-sidebar"

export function sidebarGuard(thread: Thread, session: string): SidebarGuard {
  const path = thread.metadata?.workspacePath
  return {
    ...sidebarIdentity(thread),
    session,
    workspace: typeof path === "string" ? path : null,
    inbox: thread.metadata?.targetKind === "inbox",
    workBinding: sidebarWorkBinding(thread.metadata),
    readOnly: Boolean(thread.metadata?.remoteReadOnly)
  }
}

export function matchesPin(thread: Thread, pin: SidebarIdentity) {
  return (
    pin.id === thread.thread_id &&
    matchesThreadIncarnationSnapshot(sidebarIdentity(thread).incarnation, pin.incarnation)
  )
}

export function orderSidebarRows(rows: Iterable<Thread>, sort: SidebarSort) {
  const key = sort === "created" ? "created_at" : "updated_at"
  return Array.from(rows).sort(
    (a, b) =>
      +new Date(b[key]) - +new Date(a[key]) || compareThreadIdsDesc(a.thread_id, b.thread_id)
  )
}

type Api = {
  sidebarPage(query: SidebarQuery, session: string): Promise<ThreadSummaryPage>
  sidebarPreferences(includeLastChat?: boolean, includeRecent?: boolean): Promise<SidebarPreferences>
  sidebarChange?(request: SidebarWrite): Promise<SidebarPreferences>
}

interface View {
  rows: Thread[]
  recent: SidebarIdentity[]
  preferences?: SidebarPreferences
  error?: string
  loadMoreError?: string
  preferenceError: boolean
  warning: boolean
  ready: boolean
  hasMore: boolean
  loading: boolean
  saving: boolean
  filling: boolean
}

const empty = (): View => ({
  rows: [],
  recent: [],
  preferences: undefined,
  error: undefined,
  preferenceError: false,
  warning: false,
  ready: false,
  hasMore: false,
  loading: false,
  saving: false,
  filling: false
})

/** One active sort per renderer. Background head refreshes never reset the user's tail. */
export class SidebarDirectory {
  private view = empty()
  private listeners = new Set<() => void>()
  private rows = new Map<string, Thread>()
  private version = 0
  private changed = new Map<string, number>()
  private generation = 0
  private tail?: SidebarCursor
  private head?: SidebarCursor
  private refreshPending = false
  private refreshing = false
  private requested = new Set<string>()
  private visible = new Set<string>()
  private checked = new Set<string>()
  private editingView?: View
  private timer?: ReturnType<typeof setTimeout>

  constructor(private api: Api, private idsOnly = false) {}

  pauseEditing(value: boolean) {
    // Freeze only the visible snapshot. Reads already in flight may safely finish
    // without unmounting the input, and reset still clears it on account change.
    if (value) this.editingView = this.view
    else {
      this.editingView = undefined
      this.publish({})
      this.reload()
    }
  }

  snapshot = () => this.editingView ?? this.view
  subscribe = (listener: () => void) => {
    this.listeners.add(listener)
    return () => {
      this.listeners.delete(listener)
    }
  }

  private publish(patch: Partial<View>) {
    this.view = { ...this.view, ...patch }
    this.listeners.forEach((listener) => listener())
  }

  reset() {
    this.editingView = undefined
    this.generation++
    this.rows.clear()
    this.visible.clear()
    this.changed.clear()
    this.requested.clear()
    this.checked.clear()
    this.tail = this.head = undefined
    this.refreshPending = this.refreshing = false
    clearTimeout(this.timer)
    this.timer = undefined
    this.publish(empty())
  }

  private wantsRow(id: string): boolean {
    return !this.idsOnly || this.visible.has(id)
  }

  private commit(rows: Thread[], requested: string[], version: number, sort: SidebarSort) {
    let dirty = false
    const found = new Set(rows.map((row) => row.thread_id))
    for (const id of requested) {
      if (!this.wantsRow(id) || (this.changed.get(id) ?? 0) > version) continue
      this.checked.add(id)
      if (!found.has(id)) {
        this.changed.set(id, version)
        if (this.rows.delete(id)) dirty = true
      }
    }
    for (const row of rows) {
      const id = row.thread_id
      if (!this.wantsRow(id) || (this.changed.get(id) ?? 0) > version) continue
      this.changed.set(id, version)
      this.checked.add(id)
      const old = this.rows.get(id)
      if (old && JSON.stringify(old) === JSON.stringify(row)) continue
      this.rows.set(id, row)
      dirty = true
    }
    if (dirty) this.publish({ rows: orderSidebarRows(this.rows.values(), sort) })
  }

  private async byId(
    ids: string[],
    prefs: SidebarPreferences,
    unresolved = new Set<string>()
  ): Promise<Thread[]> {
    if (!ids.length) return []
    const result = await this.api.sidebarPage({ ids, sort: prefs.sort }, prefs.session)
    if (result.hasMore && ids.length > 1) {
      const middle = Math.floor(ids.length / 2)
      return [
        ...(await this.byId(ids.slice(0, middle), prefs, unresolved)),
        ...(await this.byId(ids.slice(middle), prefs, unresolved))
      ]
    }
    if (result.hasMore || result.sidebar?.skipped) {
      // Unknown is not a tombstone. Preserve unconfirmed pins, but still show valid siblings.
      const present = new Set(result.threads.map((row) => row.thread_id))
      for (const id of ids) if (!present.has(id)) unresolved.add(id)
    }
    return result.threads
  }

  async confirm(thread: Thread, session: string) {
    const prefs = this.view.preferences
    if (!prefs || prefs.session !== session) return
    const generation = this.generation
    const version = ++this.version
    const id = thread.thread_id
    const [fresh] = await this.byId([id], prefs)
    if (generation !== this.generation) return
    const original = sidebarGuard(thread, session)
    const confirmed = fresh && sidebarGuard(fresh, session)
    const sameSource =
      fresh &&
      confirmed &&
      matchesPin(fresh, original) &&
      original.workspace === confirmed.workspace &&
      original.readOnly === confirmed.readOnly &&
      original.workBinding === confirmed.workBinding &&
      original.inbox === confirmed.inbox
    if ((this.changed.get(id) ?? 0) > version) {
      const current = this.rows.get(id)
      return sameSource && current && JSON.stringify(current) === JSON.stringify(fresh)
        ? current
        : undefined
    }
    this.commit(fresh ? [fresh] : [], [id], version, prefs.sort)
    if (sameSource) return fresh
    return
  }

  setVisible(ids: string[]) {
    this.visible = new Set(ids)
    if (this.idsOnly) {
      // ID-only rows are only summaries of the currently expanded groups.
      for (const cache of [this.rows, this.checked, this.changed, this.requested]) {
        for (const id of cache.keys()) if (!this.wantsRow(id)) cache.delete(id)
      }
      if (this.view.rows.length !== this.rows.size) this.publish({ rows: this.view.rows.filter(row => this.rows.has(row.thread_id)) })
    }
    for (const id of ids) if (!this.checked.has(id)) this.requested.add(id)
    if (this.requested.size) this.schedule()
  }

  invalidate = (id: string, deleted = false) => {
    if (this.idsOnly && !this.visible.has(id) && !this.rows.has(id) && !this.requested.has(id)) return
    this.changed.set(id, ++this.version)
    if (deleted) {
      if (this.view.recent.some(row => row.id === id)) {
        this.publish({ recent: this.view.recent.filter(row => row.id !== id) })
      }
      if (this.rows.delete(id))
        this.publish({ rows: this.view.rows.filter((r) => r.thread_id !== id) })
      this.requested.delete(id)
      this.refreshPending = true
    } else {
      this.requested.add(id)
    }
    this.schedule()
  }

  private schedule() {
    if (this.timer || this.refreshing || this.view.saving || this.editingView) return
    this.timer = setTimeout(() => {
      this.timer = undefined
      void this.refresh(false)
    }, 40)
  }

  reload = () => {
    this.refreshPending = true
    this.schedule()
  }

  async refresh(head = true) {
    this.refreshPending ||= head || !this.view.ready || this.view.preferenceError
    if (this.refreshing || this.view.saving || this.editingView) return
    const full = this.refreshPending
    this.refreshing = true
    this.refreshPending = false
    const generation = this.generation
    let hasPreferences = false
    let failed = false
    try {
      const previous = this.view.preferences
      const prefs = full || !previous ? await this.api.sidebarPreferences(false, !this.idsOnly) : previous
      hasPreferences = true
      if (generation !== this.generation) return
      if (previous && (prefs.session !== previous.session || prefs.sort !== previous.sort)) {
        this.reset()
        this.reload()
        return
      }
      if (full) {
        this.checked.clear()
        for (const id of this.visible) this.requested.add(id)
        for (const pin of prefs.pins) this.requested.add(pin.id)
        const recent = prefs.recent ?? []
        const local = useChatVisits.getState()
        const visits = local.session === prefs.session ? local.visits : []
        if (!this.idsOnly) for (const row of recentChats(visits, recent, prefs.pins)) this.requested.add(row.id)
        if (JSON.stringify(this.view.recent) !== JSON.stringify(recent)) this.publish({ recent })
        if (
          !previous ||
          previous.unavailable !== prefs.unavailable ||
          (this.view.preferences?.revision ?? -1) < prefs.revision
        )
          this.publish({ preferences: prefs })
        const error = prefs.unavailable ? "无法读取置顶列表" : undefined
        const preferenceError = Boolean(prefs.unavailable)
        if (
          this.view.error !== error ||
          this.view.preferenceError !== preferenceError ||
          this.view.warning
        )
          this.publish({ error, preferenceError, warning: false })
      }
      // This batch may include invalidations received during the preferences IPC.
      const version = ++this.version
      const batch = Array.from(
        new Set([...(full ? prefs.pins.map((pin) => pin.id) : []), ...this.requested])
      ).slice(0, 128)
      for (const id of batch) this.requested.delete(id)
      const unresolved = new Set<string>()
      const [front, lookup] = await Promise.allSettled([
        full && !this.idsOnly ? this.api.sidebarPage({ sort: prefs.sort }, prefs.session) : undefined,
        this.byId(batch, prefs, unresolved).then((rows) => {
          if (generation === this.generation) {
            this.commit(rows, batch, version, prefs.sort)
            if (unresolved.size) this.publish({ warning: true })
            // A slow or failed ordinary page must not hide verified cold pins.
            if (
              !this.view.ready &&
              prefs.pins.some((pin) => rows.some((row) => matchesPin(row, pin)))
            ) {
              this.publish({ ready: true })
            }
          }
          return rows
        })
      ])
      if (generation !== this.generation) return
      if (lookup.status === "fulfilled") {
        if (this.idsOnly && !this.view.ready) this.publish({ ready: true })
        for (const pin of this.idsOnly || !this.api.sidebarChange ? [] : prefs.pins) {
          if (
            !unresolved.has(pin.id) &&
            batch.includes(pin.id) &&
            (this.changed.get(pin.id) ?? 0) <= version &&
            !lookup.value.some((row) => matchesPin(row, pin))
          ) {
            // Removal is revision-fenced and only follows a complete authoritative read.
            const latest = this.view.preferences!
            if (
              !latest.pins.includes(pin) &&
              !latest.pins.some(
                (value) =>
                  value.id === pin.id &&
                  matchesThreadIncarnationSnapshot(pin.incarnation, value.incarnation)
              )
            )
              continue
            const updated = await this.api.sidebarChange?.({
              session: prefs.session,
              revision: latest.revision,
              action: "unpin",
              target: pin
            })
            if (generation !== this.generation) return
            if (updated) this.publish({ preferences: updated })
          }
        }
      }
      if (front.status === "rejected") throw front.reason
      if (front.value) {
        const page = front.value
        const last = page.sidebar?.cursor
        // Only the sorted prefix through the physical page boundary is authoritative.
        const covered: string[] = []
        const field = prefs.sort === "created" ? "created_at" : "updated_at"
        for (const row of this.view.rows) {
          if (
            page.hasMore &&
            last &&
            compareCursors(
              {
                id: row.thread_id,
                time: +new Date(row[field])
              },
              last
            ) > 0
          )
            break
          covered.push(row.thread_id)
        }
        this.commit(page.threads, covered, version, prefs.sort)
        if (!this.view.ready || !this.tail || !page.hasMore) {
          this.tail = page.hasMore && last ? last : undefined
          if (!this.view.ready || page.hasMore !== this.view.hasMore)
            this.publish({ ready: true, hasMore: page.hasMore, loadMoreError: undefined })
        }
        if (page.sidebar?.skipped) this.publish({ warning: true })
        let cursor = last
        let more = page.hasMore
        // Close the gap between successive head windows, independently of loadMore.
        while (this.head && cursor && more && compareCursors(cursor, this.head) < 0) {
          if (!this.view.filling) this.publish({ filling: true })
          const gap = await this.api.sidebarPage(
            { sort: prefs.sort, before: cursor },
            prefs.session
          )
          if (generation !== this.generation) return
          this.commit(gap.threads, [], version, prefs.sort)
          if (gap.sidebar?.skipped) this.publish({ warning: true })
          cursor = gap.sidebar?.cursor
          more = gap.hasMore
        }
        // A completed multi-page list can gain an older tail through import.
        if (page.hasMore && this.tail && !this.view.hasMore && !this.view.loading) {
          const probe = await this.api.sidebarPage(
            { sort: prefs.sort, before: this.tail },
            prefs.session
          )
          if (generation !== this.generation) return
          if (probe.sidebar?.cursor || probe.hasMore) this.publish({ hasMore: true })
        }
        this.head = last ?? undefined
      }
      if (lookup.status === "rejected") throw lookup.reason
    } catch (error) {
      failed = true
      if (generation === this.generation)
        this.publish({
          error: String(error),
          preferenceError: !hasPreferences || Boolean(this.view.preferences?.unavailable)
        })
    } finally {
      if (generation === this.generation) {
        this.refreshing = false
        if (this.view.filling) this.publish({ filling: false })
        if (this.refreshPending || (!failed && this.requested.size)) this.schedule()
      }
    }
  }

  loadMore = async () => {
    const prefs = this.view.preferences
    if (!prefs || !this.tail || this.view.loading || !this.view.hasMore || this.view.saving) return
    const tail = this.tail
    this.publish({ loading: true })
    const generation = this.generation
    const version = ++this.version
    try {
      const page = await this.api.sidebarPage({ sort: prefs.sort, before: tail }, prefs.session)
      if (generation !== this.generation || tail !== this.tail) return
      this.commit(page.threads, [], version, prefs.sort)
      this.tail = page.sidebar?.cursor ?? this.tail
      this.publish({ hasMore: page.hasMore, loadMoreError: undefined })
      if (page.sidebar?.skipped) this.publish({ warning: true })
    } catch (error) {
      if (generation === this.generation && tail === this.tail)
        this.publish({ loadMoreError: String(error) })
    } finally {
      if (generation === this.generation) this.publish({ loading: false })
    }
  }

  async change(change: SidebarChange, expected: SidebarPreferences, currentId: string | null) {
    if (!this.api.sidebarChange) throw new Error("当前列表不支持修改排序或置顶")
    if (
      this.view.saving ||
      this.view.preferenceError ||
      expected.unavailable ||
      expected !== this.view.preferences
    )
      throw new Error("列表正在更新，请重试")
    const generation = this.generation
    const switching = change.action === "sort"
    if (switching && change.sort === expected.sort) return expected
    const requestVersion = ++this.version
    this.publish({ saving: true })
    try {
      const front = switching && !this.idsOnly
        ? await this.api.sidebarPage({ sort: change.sort }, expected.session)
        : undefined
      if (generation !== this.generation) return
      const write = { session: expected.session, revision: expected.revision, ...change }
      const updated = await this.api.sidebarChange(write)
      if (generation !== this.generation) return
      if (front) {
        const recent = this.view.recent
        const local = useChatVisits.getState()
        const visits = local.session === updated.session ? local.visits : []
        const shortcuts = recentChats(visits, recent, updated.pins)
        const keep = new Set([currentId, ...[...updated.pins, ...shortcuts].map(row => row.id)])
        const pending = [...this.requested]
        const valid = front.threads.filter(
          (row) => (this.changed.get(row.thread_id) ?? 0) <= requestVersion
        )
        const retained = this.view.rows.filter((row) => keep.has(row.thread_id))
        this.reset()
        this.tail = this.head = front.sidebar?.cursor ?? undefined
        this.commit(retained, [], ++this.version, updated.sort)
        this.commit(valid, [], ++this.version, updated.sort)
        for (const id of pending) this.requested.add(id)
        this.publish({ ready: true, hasMore: front.hasMore, preferences: updated, recent })
        this.reload()
      } else {
        this.publish({ preferences: updated })
      }
      return updated
    } catch (error) {
      if (generation === this.generation) this.refreshPending = true
      throw error
    } finally {
      if (generation === this.generation) {
        this.publish({ saving: false })
        if (this.requested.size || this.refreshPending) this.schedule()
      }
    }
  }
}
