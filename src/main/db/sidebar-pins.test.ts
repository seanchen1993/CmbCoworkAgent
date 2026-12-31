import { DatabaseSync } from "node:sqlite"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { NativeSqliteAdapter } from "./native-sqlite-adapter"
import {
  initializeSidebar,
  forgetThreadPins,
  readPins,
  savePinChange,
  readLastChat,
  readRecentChats,
  saveLastChat
} from "./sidebar-pins"
import { readThreadSummaryPage } from "../thread-metadata-hydration/reader"
import type { SidebarQuery } from "../../shared/chat-sidebar"
import { invalidateSidebarSession, resolveSidebarSession } from "../services/sidebar-session"

let native: DatabaseSync
let db: NativeSqliteAdapter
beforeEach(() => {
  native = new DatabaseSync(":memory:")
  native.exec(`CREATE TABLE threads (
    thread_id TEXT PRIMARY KEY, created_at INTEGER, updated_at INTEGER,
    metadata TEXT, title TEXT, status TEXT
  )`)
  db = new NativeSqliteAdapter(native)
  initializeSidebar(db)
})
afterEach(() => native.close())

function page(sidebar: SidebarQuery) {
  return readThreadSummaryPage(native, {
    type: "read-list-page",
    sidebar,
    requestId: 1,
    databasePath: ":memory:",
    cancellationBuffer: new SharedArrayBuffer(4),
    limit: 128,
    byteBudget: 512 * 1024
  })
}

function insert(id: string, created: number, updated: number, metadata: object = {}) {
  native
    .prepare("INSERT INTO threads VALUES(?,?,?,?,?,?)")
    .run(id, created, updated, JSON.stringify(metadata), id, "idle")
}
function target(id: string) {
  return { id, incarnation: { token: id, legacyCreatedAt: 1 } }
}
const allow = () => {}

describe("chat sidebar directory", () => {
  it.each(["created", "updated", "public"] as const)(
    "seeks by the complete %s cursor inside a timestamp tie",
    (sort) => {
      native.exec("CREATE INDEX idx_threads_updated_at ON threads(updated_at)")
      for (let i = 0; i < 512; i++) insert(String(i).padStart(3, "0"), 1, 1)
      const spy = vi.spyOn(native, "prepare")
      const result =
        sort === "public"
          ? readThreadSummaryPage(native, {
              type: "read-list-page",
              requestId: 1,
              databasePath: ":memory:",
              cancellationBuffer: new SharedArrayBuffer(4),
              limit: 128,
              byteBudget: 512 * 1024,
              beforeUpdatedAt: 1,
              beforeThreadId: "130"
            })
          : page({ sort, before: { time: 1, id: "130" } })
      const sql = spy.mock.calls[0][0]
      spy.mockRestore()
      expect(result.threads.map((t) => t.thread_id)).toEqual(
        Array.from({ length: 128 }, (_, i) => String(129 - i).padStart(3, "0"))
      )
      const plan = native
        .prepare("EXPLAIN QUERY PLAN " + sql)
        .all(1, "130", ...(sort === "public" ? [129] : []))
      const column = sort === "created" ? "created_at" : "updated_at"
      expect(plan.map((row) => row.detail).join(" ")).toContain("(" + column + ",thread_id)<(?,?)")
    }
  )

  it("pages by creation before projecting, and can look up older pins directly", () => {
    for (let i = 0; i < 257; i++) insert("old" + i, 1, 3)
    insert("new", 2, 2)
    const created = page({ sort: "created" })
    expect(created.threads[0].thread_id).toBe("new")
    expect(page({ sort: "updated" }).threads.every((t) => t.thread_id !== "new")).toBe(true)
    expect(page({ sort: "updated", ids: ["new"] }).threads[0].thread_id).toBe("new")
    const second = page({ sort: "created", before: created.sidebar!.cursor! })
    const last = page({ sort: "created", before: second.sidebar!.cursor! })
    const actual = [...created.threads, ...second.threads, ...last.threads].map((t) => t.thread_id)
    expect(actual).toEqual(
      native
        .prepare("SELECT thread_id FROM threads ORDER BY created_at DESC,thread_id DESC")
        .all()
        .map((row) => row.thread_id)
    )
    expect(last.hasMore).toBe(false)
  })

  it("advances through filtered pages without exposing requirement, Bot or project sessions", () => {
    for (let i = 0; i < 128; i++) insert(String(i), 9, 9, { requirementId: "r" })
    insert("feature", 3, 3, { harnessFeature: { projectId: "p", slug: "s" } })
    insert("project", 3, 3, { harnessProjectSession: { projectId: "p", kind: "s" } })
    insert("bot", 2, 2, { botId: "a" })
    insert("malformed", 2, 2, { botId: 1 })
    insert("work", 1, 1, {
      botId: "b",
      botHostId: "local",
      botWorkId: "w",
      botAudienceKey: "desktop"
    })
    const first = page({ sort: "created" })
    expect(first.threads).toEqual([])
    expect(first.hasMore).toBe(true)
    const second = page({ sort: "created", before: first.sidebar!.cursor! })
    expect(second.threads.map((t) => t.thread_id)).toEqual(["work"])
  })

  it("invalid keys or malformed metadata cannot strand valid rows", () => {
    insert("x".repeat(4097), 5, 5)
    insert("bad", 4, 4)
    native.exec("UPDATE threads SET metadata = 'invalid' WHERE thread_id = 'bad'")
    insert("ok", 1, 1)
    const result = page({ sort: "created" })
    expect(result.threads.map((row) => row.thread_id)).toEqual(["ok"])
    expect(result.sidebar?.skipped).toBe(1)
  })

  it("does not confuse pinned rows with invalid timestamps with absent rows", () => {
    insert("bad", 1, 1)
    insert("ok", 1, 1)
    insert("huge", 2, 1)
    native.exec("UPDATE threads SET updated_at=9223372036854775807 WHERE thread_id='huge'")
    native.exec("UPDATE threads SET updated_at='bad' WHERE thread_id='bad'")
    expect(page({ sort: "created" }).threads.map((row) => row.thread_id)).toEqual(["ok"])
    for (const sort of ["updated", "created"] as const) {
      const result = page({ sort, ids: ["bad", "ok", "huge"] })
      expect(result.threads.map((row) => row.thread_id)).toEqual(["ok"])
      expect(result.sidebar?.skipped).toBe(2)
    }
  })

  it("keeps fractional and overflow timestamps out of public directory cursors", () => {
    insert("a", 1, 1.5)
    insert("z", 1, 1)
    insert("overflow", 1, 2)
    native.exec("UPDATE threads SET created_at=9223372036854775807 WHERE thread_id='overflow'")
    const request = {
      type: "read-list-page" as const,
      requestId: 2,
      databasePath: ":memory:",
      cancellationBuffer: new SharedArrayBuffer(4),
      limit: 1,
      byteBudget: 512 * 1024
    }
    const result = readThreadSummaryPage(native, request)
    expect(result.threads.map((row) => row.thread_id)).toEqual(["z"])
    expect(result.hasMore).toBe(false)
    expect(() =>
      readThreadSummaryPage(native, { ...request, beforeUpdatedAt: 1.5, beforeThreadId: "a" })
    ).toThrow()
  })

  it("preserves authoritative paths and tokens across byte-limited pages", () => {
    const metadata = { workspacePath: "长".repeat(10000), cmb_thread_incarnation: "x".repeat(900) }
    for (let index = 0; index < 40; index++) insert(String(index), index, index, metadata)
    let before
    const ids = new Set<string>()
    do {
      const result = page({ sort: "updated", before })
      expect(Buffer.byteLength(JSON.stringify(result))).toBeLessThan(512 * 1024)
      for (const thread of result.threads) {
        expect(thread.metadata).toEqual(metadata)
        expect(ids.has(thread.thread_id)).toBe(false)
        ids.add(thread.thread_id)
      }
      before = result.hasMore ? result.sidebar!.cursor! : undefined
    } while (before)
    expect(ids.size).toBe(40)
  })
})

describe("sidebar pin transactions", () => {
  it("bounds visits per account, deduplicates, and keeps automatic restoration separate", () => {
    for (let i = 0; i < 300; i++) saveLastChat(db, "one", target(String(i)))
    saveLastChat(db, "one", target("278"))
    saveLastChat(db, "one", target("auto"), false)
    saveLastChat(db, "two", target("a"))
    initializeSidebar(db)
    expect(readLastChat(db, "one")).toEqual(target("auto"))
    expect(readRecentChats(db, "one").slice(0, 3)).toEqual(["278", "299", "298"].map(target))
    expect(readRecentChats(db, "two")).toEqual([target("a")])
    expect(native.prepare("SELECT COUNT(*) n FROM sidebar_recent_chats").get()?.n).toBe(26)
    db.withImmediateWriteTransaction(() => forgetThreadPins(db, "278"))
    expect(readRecentChats(db, "one")).toHaveLength(24)
    expect(readRecentChats(db, "one")[0]).toEqual(target("299"))
    expect(readPins(db, "one").revision).toBe(0)
  })

  it("remembers one selection per scope without changing sort, pin revision or activity", () => {
    insert("a", 1, 2)
    savePinChange(db, "one", 0, { action: "sort", sort: "updated" }, allow)
    saveLastChat(db, "one", target("b"))
    saveLastChat(db, "one", target("a"))
    saveLastChat(db, "two", target("b"))
    initializeSidebar(db)
    expect(readLastChat(db, "one")).toEqual(target("a"))
    expect(readLastChat(db, "two")).toEqual(target("b"))
    expect(readLastChat(db, "other")).toBeUndefined()
    expect(readPins(db, "one")).toEqual({ revision: 1, sort: "updated", pins: [] })
    expect(native.prepare("SELECT updated_at FROM threads").get()?.updated_at).toBe(2)
    db.run("BEGIN")
    forgetThreadPins(db, "a")
    db.run("ROLLBACK")
    expect(readLastChat(db, "one")).toEqual(target("a"))
    db.withImmediateWriteTransaction(() => forgetThreadPins(db, "a"))
    expect(readLastChat(db, "one")).toBeUndefined()
    expect(readLastChat(db, "two")).toEqual(target("b"))
  })

  it("persists order across schema initialization and scopes without touching threads", () => {
    insert("a", 1, 2)
    savePinChange(db, "one", 0, { action: "pin", target: target("a") }, allow)
    savePinChange(db, "one", 1, { action: "pin", target: target("b") }, allow)
    savePinChange(db, "one", 2, { action: "up", target: target("a") }, allow)
    savePinChange(db, "one", 3, { action: "sort", sort: "updated" }, allow)
    initializeSidebar(db)
    expect(readPins(db, "one")).toEqual({
      pins: [target("a"), target("b")],
      revision: 4,
      sort: "updated"
    })
    expect(readPins(db, "two").pins).toEqual([])
    expect(native.prepare("SELECT updated_at FROM threads").get()?.updated_at).toBe(2)
    expect(() =>
      savePinChange(db, "one", 3, { action: "unpin", target: target("a") }, allow)
    ).toThrow()
  })

  it("removes pins in all scopes only on successful deletion, fencing stale writes even at zero pins", () => {
    for (const scope of ["a", "b"])
      savePinChange(db, scope, 0, { action: "pin", target: target("a") }, allow)
    db.run("BEGIN")
    forgetThreadPins(db, "a")
    db.run("ROLLBACK")
    expect(readPins(db, "a").pins).toHaveLength(1)
    db.withImmediateWriteTransaction(() => forgetThreadPins(db, "a"))
    for (const scope of ["a", "b"])
      expect(readPins(db, scope)).toMatchObject({ revision: 2, pins: [] })
  })

  it("rejects a 21st pin without eviction or revision change", () => {
    const insertPin = (i: number) =>
      savePinChange(db, "one", i, { action: "pin", target: target(String(i)) }, allow)
    for (let i = 0; i < 20; i++) insertPin(i)
    expect(() => insertPin(20)).toThrow("20")
    expect(readPins(db, "one").revision).toBe(20)
  })

  it("rotates sessions on A-B-A without using an anonymous persistent scope", () => {
    const a = resolveSidebarSession({ sapId: "12345678" })
    expect(resolveSidebarSession(null).scope).toBeNull()
    const again = resolveSidebarSession({ sapId: "12345678" })
    expect(a.scope).toBe(again.scope)
    expect(a.session).not.toBe(again.session)
    invalidateSidebarSession()
    expect(resolveSidebarSession({ sapId: "12345678" }).session).not.toBe(again.session)
  })
})
