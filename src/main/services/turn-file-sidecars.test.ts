import { createHash } from "node:crypto"
import { mkdir, mkdtemp, opendir, readdir, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import { DatabaseSync } from "node:sqlite"
import { expect, it, vi } from "vitest"
import { NativeSqliteAdapter } from "../db/native-sqlite-adapter"
import { TURN_FILES_SCHEMA } from "./turn-file-schema"

vi.mock("node:fs/promises", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs/promises")>()
  return { ...actual, opendir: vi.fn(actual.opendir) }
})

it("keeps a completed capture available when its temporary marker survives", async () => {
  vi.resetModules()
  const {
    fallbackIncompleteTurns, initializeTurnFileCaptureSidecars, reserveIncompleteCapture
  } = await import("./turn-file-sidecars")
  const root = await mkdtemp(path.join(tmpdir(), "turn-file-marker-"))
  const file = path.join(root, "history.sqlite")
  const db = new DatabaseSync(file)
  const writer = new DatabaseSync(file)
  try {
    db.exec(`PRAGMA journal_mode=WAL;
      CREATE TABLE threads(thread_id TEXT, created_at INTEGER, metadata TEXT);
      INSERT INTO threads VALUES ('thread',1,'{}');`)
    db.exec(TURN_FILES_SCHEMA)
    await initializeTurnFileCaptureSidecars(file)
    const event = "483d4155-65b4-4746-9dc2-7f65c366ca64"
    const marker = await reserveIncompleteCapture("thread", "turn", "1", event)
    marker.keep()
    db.prepare("INSERT INTO turn_file_capture_events(thread,turn,event,state) VALUES ('thread','turn',?,'recorded')").run(event)
    const adapter = new NativeSqliteAdapter(db)
    writer.exec("BEGIN IMMEDIATE")
    expect(fallbackIncompleteTurns(() => adapter, "thread", ["turn"])).toEqual([])
    expect(fallbackIncompleteTurns(() => adapter, "thread", ["turn"], true)).toEqual([])
    expect(db.prepare("SELECT event,state FROM turn_file_capture_events").all()).toEqual([{ event, state: "recorded" }])
    await vi.waitFor(async () => expect(await readdir(path.join(root, "turn-file-incomplete"))).toEqual([]))
  } finally {
    writer.close()
    db.close()
    await rm(root, { recursive: true, force: true })
  }
})

it("cleans both recovered marker formats only for the deleted incarnation", async () => {
  vi.resetModules()
  vi.mocked(opendir).mockClear()
  const {
    fallbackIncompleteTurns, initializeTurnFileCaptureSidecars, prepareTurnFileCaptureCleanup,
    reserveIncompleteCapture
  } = await import("./turn-file-sidecars")
  const root = await mkdtemp(path.join(tmpdir(), "turn-file-sidecars-"))
  const directory = path.join(root, "turn-file-incomplete")
  const database = new DatabaseSync(":memory:")
  const adapter = new NativeSqliteAdapter(database)
  const release = Promise.withResolvers<void>()
  try {
    database.exec(`
      CREATE TABLE threads(thread_id TEXT PRIMARY KEY, created_at INTEGER, metadata TEXT);
      INSERT INTO threads VALUES ('deleted',1,'{}'), ('retained',2,'{}');
      CREATE TABLE thread_messages(thread_id TEXT, message_id TEXT, role TEXT);
      INSERT INTO thread_messages VALUES ('retained','legacy','user'), ('deleted','legacy','user');
    `)
    const hash = (...parts: string[]) =>
      createHash("sha256").update(JSON.stringify(parts)).digest("hex")
    const scoped = `${hash("deleted", "1")}-${hash("deleted", "current", "1")}`
    const oldLegacy = hash("deleted", "legacy", "1")
    const legacy = hash("retained", "legacy", "2")
    await mkdir(directory)
    await Promise.all([scoped, oldLegacy, legacy].map((name) => writeFile(path.join(directory, name), "")))

    const actual = await vi.importActual<typeof import("node:fs/promises")>("node:fs/promises")
    vi.mocked(opendir).mockImplementationOnce(async (target) => {
      await release.promise
      return actual.opendir(target)
    })
    const recovery = initializeTurnFileCaptureSidecars(path.join(root, "history.sqlite"))
    await vi.waitFor(() => expect(vi.mocked(opendir)).toHaveBeenCalledOnce())
    release.resolve()
    await recovery

    const lookup = () => adapter
    expect(fallbackIncompleteTurns(lookup, "deleted", ["current", "legacy"])).toEqual(["current", "legacy"])
    const cleanup = prepareTurnFileCaptureCleanup(adapter, "deleted")
    database.exec("DELETE FROM threads WHERE thread_id='deleted'; DELETE FROM thread_messages WHERE thread_id='deleted'")
    cleanup?.()
    database.exec("INSERT INTO threads VALUES ('deleted',3,'{}')")
    const fresh = await reserveIncompleteCapture("deleted", "new", "3")

    expect(fallbackIncompleteTurns(lookup, "deleted", ["current", "new"])).toEqual(["new"])
    expect(fallbackIncompleteTurns(lookup, "retained", ["legacy"])).toEqual(["legacy"])
    await fresh.remove()
    await vi.waitFor(async () => expect(await readdir(directory)).toEqual([legacy]))
    expect(vi.mocked(opendir)).toHaveBeenCalledOnce()
  } finally {
    release.resolve()
    database.close()
    await rm(root, { recursive: true, force: true })
  }
})

it("keeps a failed startup scan unknown and only retries it on demand", async () => {
  vi.resetModules()
  vi.mocked(opendir).mockClear()
  const {
    initializeTurnFileCaptureSidecars, waitForTurnFileCaptureSidecars, fallbackIncompleteTurns,
    prepareTurnFileCaptureCleanup, onTurnFileCapturesRecovered
  } = await import("./turn-file-sidecars")
  const notifyRecovered = vi.fn()
  const unsubscribe = onTurnFileCapturesRecovered(notifyRecovered)
  const root = await mkdtemp(path.join(tmpdir(), "turn-file-sidecar-recovery-"))
  const directory = path.join(root, "turn-file-incomplete")
  const database = new DatabaseSync(":memory:")
  const adapter = new NativeSqliteAdapter(database)
  try {
    database.exec(`
      CREATE TABLE threads(thread_id TEXT, created_at INTEGER, metadata TEXT);
      INSERT INTO threads VALUES ('thread',1,'{}'), ('ordinary',2,'{}');
    `)
    const marker = createHash("sha256").update(JSON.stringify(["thread", "turn", "1"])).digest("hex")
    await mkdir(directory)
    await writeFile(path.join(directory, marker), "")
    const denied = Object.assign(new Error("Cannot enumerate the marker directory"), { code: "EACCES" })
    vi.mocked(opendir).mockRejectedValueOnce(denied).mockRejectedValueOnce(denied)
    await initializeTurnFileCaptureSidecars(path.join(root, "history.sqlite"))
    expect(notifyRecovered).not.toHaveBeenCalled()
    expect(await readdir(directory)).toEqual([marker])
    expect(fallbackIncompleteTurns(() => adapter, "thread", ["turn"])).toEqual([])
    const reads = vi.spyOn(adapter, "exec")
    expect(prepareTurnFileCaptureCleanup(adapter, "ordinary")).toBeUndefined()
    expect(reads).not.toHaveBeenCalled()
    reads.mockRestore()
    database.exec("DELETE FROM threads WHERE thread_id='ordinary'")
    expect(vi.mocked(opendir)).toHaveBeenCalledTimes(1)
    await expect(waitForTurnFileCaptureSidecars()).resolves.toBe(false)
    expect(notifyRecovered).not.toHaveBeenCalled()
    await expect(waitForTurnFileCaptureSidecars()).resolves.toBe(true)
    expect(waitForTurnFileCaptureSidecars()).toBeUndefined()
    expect(fallbackIncompleteTurns(() => adapter, "thread", ["turn"])).toEqual(["turn"])
    expect(vi.mocked(opendir)).toHaveBeenCalledTimes(3)
    expect(notifyRecovered).toHaveBeenCalledTimes(1)
  } finally {
    unsubscribe()
    database.close()
    await rm(root, { recursive: true, force: true })
  }
})

it("recovers other markers from a single scan when buffered entries were removed", async () => {
  vi.resetModules()
  vi.mocked(opendir).mockClear()
  const {
    initializeTurnFileCaptureSidecars, waitForTurnFileCaptureSidecars, fallbackIncompleteTurns,
    onTurnFileCapturesRecovered, prepareTurnFileCaptureCleanup, reserveIncompleteCapture
  } = await import("./turn-file-sidecars")
  const root = await mkdtemp(path.join(tmpdir(), "turn-file-sidecar-refresh-"))
  const directory = path.join(root, "turn-file-incomplete")
  const database = new DatabaseSync(":memory:")
  const adapter = new NativeSqliteAdapter(database)
  const snapshot = Promise.withResolvers<void>()
  const buffered = Promise.withResolvers<void>()
  const release = Promise.withResolvers<void>()
  const notify = vi.fn()
  const unsubscribe = onTurnFileCapturesRecovered(notify)
  try {
    database.exec(`
      CREATE TABLE threads(thread_id TEXT, created_at INTEGER, metadata TEXT);
      INSERT INTO threads VALUES ('thread',1,'{}');
      INSERT INTO threads VALUES ('other-thread',3,'{}');
    `)
    database.exec(TURN_FILES_SCHEMA)
    const hash = (...parts: string[]) =>
      createHash("sha256").update(JSON.stringify(parts)).digest("hex")
    const previous = `${hash("thread", "1")}-${hash("thread", "old", "1")}`
    const recoverable = `${hash("other-thread", "3")}-${hash("other-thread", "old", "3")}`
    await mkdir(directory)
    await writeFile(path.join(directory, previous), "")
    await writeFile(path.join(directory, recoverable), "")
    vi.mocked(opendir).mockImplementationOnce(async (target) => {
      await snapshot.promise
      const entries = await readdir(target, { withFileTypes: true })
      buffered.resolve()
      await release.promise
      return {
        async *[Symbol.asyncIterator]() { yield* entries }
      } as Awaited<ReturnType<typeof opendir>>
    })

    const reading = initializeTurnFileCaptureSidecars(path.join(root, "history.sqlite"))
    const cleanup = prepareTurnFileCaptureCleanup(adapter, "thread")
    expect(cleanup).toBeTypeOf("function")
    database.exec("DELETE FROM threads WHERE thread_id='thread'; INSERT INTO threads VALUES ('thread',2,'{}')")
    cleanup?.()
    const cancelled = await reserveIncompleteCapture("thread", "cancelled", "2")
    const live = await reserveIncompleteCapture("thread", "live", "2")
    snapshot.resolve()
    await buffered.promise
    await cancelled.remove()
    release.resolve()
    await reading

    const lookup = () => adapter
    expect(waitForTurnFileCaptureSidecars()).toBeUndefined()
    expect(fallbackIncompleteTurns(lookup, "thread", ["old", "cancelled", "live"])).toEqual(["live"])
    expect(fallbackIncompleteTurns(lookup, "other-thread", ["old"])).toEqual(["old"])
    expect(vi.mocked(opendir)).toHaveBeenCalledTimes(1)
    expect(notify).toHaveBeenCalledTimes(1)
    await live.remove()
    expect(await readdir(directory)).toEqual([recoverable])
  } finally {
    snapshot.resolve()
    release.resolve()
    unsubscribe()
    database.close()
    await rm(root, { recursive: true, force: true })
  }
})

it("coalesces recovered gaps and leaves a live cancellation and committed records independent", async () => {
  vi.resetModules()
  const {
    fallbackIncompleteTurns, initializeTurnFileCaptureSidecars, reserveIncompleteCapture
  } = await import("./turn-file-sidecars")
  const root = await mkdtemp(path.join(tmpdir(), "turn-file-sidecar-limit-"))
  const directory = path.join(root, "turn-file-incomplete")
  const file = path.join(root, "history.sqlite")
  const database = new DatabaseSync(file)
  const writer = new DatabaseSync(file)
  const adapter = new NativeSqliteAdapter(database)
  const lookup = () => adapter
  try {
    database.exec(`PRAGMA journal_mode=WAL;
      CREATE TABLE threads(thread_id TEXT PRIMARY KEY, created_at INTEGER, metadata TEXT);
      INSERT INTO threads VALUES ('thread',1,'{}');`)
    database.exec(TURN_FILES_SCHEMA)

    const hash = (...parts: string[]) =>
      createHash("sha256").update(JSON.stringify(parts)).digest("hex")
    const oldTurn = hash("thread", "turn", "1")
    const prefix = `${hash("thread", "1")}-${oldTurn}`
    const event = (number: number) =>
      `00000000-0000-4000-8000-${number.toString(16).padStart(12, "0")}` as const
    const recorded = event(1)
    const admitted = event(2)
    await mkdir(directory)
    await writeFile(path.join(directory, oldTurn), "")
    await writeFile(path.join(directory, `${oldTurn}-${event(3)}`), "")
    for (let number = 4; number < 522; number++) {
      await writeFile(path.join(directory, `${prefix}-${event(number)}`), "")
    }
    for (const id of [recorded, admitted]) await writeFile(path.join(directory, `${prefix}-${id}`), "")
    database.prepare("INSERT INTO turn_file_capture_events(thread,turn,event,state) VALUES ('thread','turn',?,'recorded')").run(recorded)
    database.prepare("INSERT INTO turn_file_capture_events(thread,turn,event,state) VALUES ('thread','turn',?,'pending')").run(admitted)
    await initializeTurnFileCaptureSidecars(file)
    const cancelled = await reserveIncompleteCapture("thread", "turn", "1", event(522))

    writer.exec("BEGIN IMMEDIATE")
    expect(fallbackIncompleteTurns(lookup, "thread", ["turn"], true)).toEqual(["turn"])
    expect(database.prepare("SELECT count(*) n FROM turn_file_capture_events").get()?.n).toBe(2)
    writer.exec("ROLLBACK")

    const read = vi.spyOn(adapter, "exec")
    expect(fallbackIncompleteTurns(lookup, "thread", ["turn"], true)).toEqual(["turn"])
    expect(read.mock.calls.length).toBeLessThanOrEqual(4)
    database.prepare("UPDATE turn_file_capture_events SET state='recorded' WHERE event=?").run(admitted)
    await vi.waitFor(async () =>
      expect(await readdir(directory)).toEqual([`${prefix}-${event(522)}`])
    )
    await cancelled.remove()
    expect(database.prepare("SELECT event,state FROM turn_file_capture_events ORDER BY event").all()).toEqual([
      { event: recorded, state: "recorded" },
      { event: admitted, state: "recorded" },
      { event: "capture-incomplete", state: "pending" }
    ])
    await vi.waitFor(async () => expect(await readdir(directory)).toEqual([]))
    expect(fallbackIncompleteTurns(lookup, "thread", ["turn"], true)).toEqual([])
  } finally {
    writer.close()
    database.close()
    await rm(root, { recursive: true, force: true })
  }
})
