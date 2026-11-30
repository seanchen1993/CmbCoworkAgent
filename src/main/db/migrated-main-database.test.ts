import { DatabaseSync } from "node:sqlite"
import {
  closeSync,
  copyFileSync,
  existsSync,
  mkdtempSync,
  openSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  utimesSync,
  writeFileSync,
  writeSync
} from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, beforeEach, describe, expect, it } from "vitest"
import {
  adoptFirstSelectedDatabase,
  certifyClosedMainDatabase,
  initializeFirstSelectedDatabase,
  findReadableMainDatabase,
  openNativeSqliteDatabase,
  preflightExistingMainDatabase
} from "./native-sqlite-adapter"
import { takeCleanMainReceipt } from "./clean-main-database"

let directory: string
let path: string
beforeEach(() => {
  directory = mkdtempSync(join(tmpdir(), "cmb-main-integrity-"))
  path = join(directory, "cmbcoworkagent.sqlite")
})
afterEach(() => rmSync(directory, { recursive: true, force: true }))

function seed(file: string, id: string): number {
  const db = new DatabaseSync(file)
  try {
    db.exec(
      "PRAGMA page_size=1024; CREATE TABLE threads(thread_id TEXT PRIMARY KEY);" +
        "CREATE TABLE payload(data BLOB); INSERT INTO payload VALUES(zeroblob(12000))"
    )
    db.prepare("INSERT INTO threads VALUES(?)").run(id)
    const row = db.prepare("SELECT rootpage FROM sqlite_schema WHERE name='payload'").get()!
    return (Number(row.rootpage) - 1) * 1024
  } finally {
    db.close()
  }
}

function damage(file: string, offset: number): void {
  const fd = openSync(file, "r+")
  try {
    writeSync(fd, Buffer.from([0xff]), 0, 1, offset)
  } finally {
    closeSync(fd)
  }
}

function markPublished(db: DatabaseSync, transaction: string): void {
  db.exec("CREATE TABLE IF NOT EXISTS storage_migration_proofs_v1(transaction_id TEXT PRIMARY KEY)")
  db.prepare("INSERT INTO storage_migration_proofs_v1 VALUES(?)").run(transaction)
}

describe("migrated main database admission", () => {
  it.runIf(process.env.CMB_STORAGE_BENCHMARK === "1")(
    "measures repeated 64 MiB clean starts",
    () => {
      seed(path, "history")
      const db = new DatabaseSync(path)
      markPublished(db, "current")
      db.exec("PRAGMA journal_mode=WAL; BEGIN")
      const insert = db.prepare("INSERT INTO payload VALUES(zeroblob(16384))")
      for (let i = 0; i < 4096; i++) insert.run()
      db.exec("COMMIT")
      db.close()
      const full: number[] = [],
        fast: number[] = [],
        cleanExit: number[] = []
      for (let i = 0; i < 5; i++) {
        const t = performance.now()
        expect(preflightExistingMainDatabase(path, "current")).toBe("full")
        full.push(performance.now() - t)
        // Simulate actual business open, a commit and a clean shutdown before the next start.
        const opened = openNativeSqliteDatabase(path, "main", "current")
        opened.database.run("INSERT INTO threads VALUES(?)", ["thread-" + i])
        opened.database.close()
        const closing = performance.now()
        const receipt = certifyClosedMainDatabase(path, "current")
        cleanExit.push(performance.now() - closing)
        const starting = performance.now()
        expect(preflightExistingMainDatabase(path, "current", receipt)).toBe("clean")
        fast.push(performance.now() - starting)
      }
      const median = (values: number[]) => Number(values.sort((a, b) => a - b)[2].toFixed(2))
      console.log("Storage start benchmark (5 runs):", {
        databaseMiB: +(statSync(path).size / 1024 ** 2).toFixed(2),
        fullMs: median(full),
        cleanMs: median(fast),
        exitVerificationMs: median(cleanExit)
      })
    },
    120_000
  )

  it("consumes a verified clean exit only once and checks late database or journal changes", () => {
    const offset = seed(path, "history")
    const db = new DatabaseSync(path)
    markPublished(db, "current")
    db.close()
    const signature = certifyClosedMainDatabase(path, "current")
    expect(signature).toMatch(/^[a-f0-9]{64}$/)
    const receipt = join(directory, "clean-main-v1.json")
    writeFileSync(receipt, JSON.stringify(signature))
    expect(preflightExistingMainDatabase(path, "current", takeCleanMainReceipt(receipt))).toBe(
      "clean"
    )
    expect(takeCleanMainReceipt(receipt)).toBeUndefined()
    expect(() => preflightExistingMainDatabase(path, "another-generation", signature)).toThrow()
    const stamp = statSync(path).mtime
    writeFileSync(path + "-wal", "")
    writeFileSync(path + "-shm", Buffer.alloc(32768))
    expect(certifyClosedMainDatabase(path, "current")).toBe(signature)
    writeFileSync(path + "-wal", Buffer.alloc(32))
    expect(certifyClosedMainDatabase(path, "current")).toBeUndefined()
    rmSync(path + "-wal")
    rmSync(path + "-shm")
    writeFileSync(path + "-journal", "unresolved")
    expect(certifyClosedMainDatabase(path, "current")).toBeUndefined()
    expect(() => preflightExistingMainDatabase(path, "current", signature)).toThrow()
    rmSync(path + "-journal", { force: true })
    const clean = certifyClosedMainDatabase(path, "current")
    expect(preflightExistingMainDatabase(path, "current", clean)).toBe("clean")
    damage(path, offset)
    utimesSync(path, stamp, stamp)
    expect(() => openNativeSqliteDatabase(path, "main", "current")).toThrow("无法验证")
    expect(() => preflightExistingMainDatabase(path, "current", clean)).toThrow("无法验证")
    expect(() => certifyClosedMainDatabase(path, "current")).toThrow()
  })

  it("re-elects newer temp snapshots and observes committed WAL after a clean exit", () => {
    seed(path, "original")
    const writer = new DatabaseSync(path)
    markPublished(writer, "current")
    writer.close()
    const receipt = certifyClosedMainDatabase(path, "current")
    copyFileSync(path, path + ".tmp")
    const next = new DatabaseSync(path + ".tmp")
    next.exec("PRAGMA journal_mode=WAL; INSERT INTO threads VALUES('new')")
    try {
      const future = new Date(Date.now() + 30_000)
      utimesSync(path + ".tmp", future, future)
      expect(preflightExistingMainDatabase(path, "current", receipt)).toBe("full")
      const opened = openNativeSqliteDatabase(path, "main", "current")
      try {
        expect(opened.sourcePath).toBe(path + ".tmp")
        expect(opened.database.exec("SELECT count(*) FROM threads")[0].values).toEqual([[2]])
      } finally {
        opened.database.close()
      }
    } finally {
      next.close()
    }
  })

  it("refuses a healthy replacement and an old backup belonging to a previous publication", () => {
    seed(path, "unrelated")
    const backup = new DatabaseSync(path + ".bak")
    backup.exec("CREATE TABLE threads(thread_id TEXT PRIMARY KEY)")
    markPublished(backup, "previous")
    backup.close()
    const live = new DatabaseSync(path)
    live.exec("DELETE FROM threads")
    live.close()
    const original = readFileSync(path)
    const originalBackup = readFileSync(path + ".bak")
    // Offline validation before first publication still has no locator receipt.
    expect(findReadableMainDatabase(path)).toBe(path)
    preflightExistingMainDatabase(path)
    expect(() => openNativeSqliteDatabase(path, "main", "current")).toThrow("无法验证")
    expect(() => preflightExistingMainDatabase(path, "current")).toThrow("无法验证")
    expect(readFileSync(path)).toEqual(original)
    expect(readFileSync(path + ".bak")).toEqual(originalBackup)
    expect(readdirSync(directory).sort()).toEqual([
      "cmbcoworkagent.sqlite",
      "cmbcoworkagent.sqlite.bak"
    ])
  })

  it("allows deleting every thread after publication and ignores unproven newer temp files", () => {
    seed(path, "deleted-by-user")
    const published = new DatabaseSync(path)
    markPublished(published, "current")
    published.exec("DELETE FROM threads")
    published.close()
    seed(path + ".tmp", "unrelated")
    const future = new Date(Date.now() + 30_000)
    utimesSync(path + ".tmp", future, future)
    expect(findReadableMainDatabase(path, "current")).toBe(path)
    preflightExistingMainDatabase(path, "current")
    const opened = openNativeSqliteDatabase(path, "main", "current")
    try {
      expect(opened.recovered).toBe(false)
      expect(opened.database.exec("SELECT count(*) FROM threads")[0]?.values).toEqual([[0]])
    } finally {
      opened.database.close()
    }
  })

  it("recovers a backup whose current receipt and committed history are present only in its WAL", () => {
    seed(path, "foreign-live")
    seed(path + ".bak", "before-wal")
    const backup = new DatabaseSync(path + ".bak")
    try {
      backup.exec("PRAGMA journal_mode=WAL; PRAGMA wal_autocheckpoint=0; BEGIN IMMEDIATE")
      markPublished(backup, "current")
      backup.exec("INSERT INTO threads VALUES('after-wal'); COMMIT")
      expect(existsSync(path + ".bak-wal")).toBe(true)
      expect(findReadableMainDatabase(path, "current")).toBe(path + ".bak")
      preflightExistingMainDatabase(path, "current")
      const opened = openNativeSqliteDatabase(path, "main", "current")
      try {
        expect(opened.sourcePath).toBe(path + ".bak")
        expect(
          opened.database.exec("SELECT thread_id FROM threads ORDER BY thread_id")[0]?.values
        ).toEqual([["after-wal"], ["before-wal"]])
      } finally {
        opened.database.close()
      }
    } finally {
      backup.close()
    }
  })

  it("rejects an intact main database swapped in after a successful startup preflight", () => {
    seed(path, "legitimate")
    const published = new DatabaseSync(path)
    markPublished(published, "current")
    published.close()
    preflightExistingMainDatabase(path, "current")
    rmSync(path)
    seed(path, "replacement")
    expect(() => openNativeSqliteDatabase(path, "main", "current")).toThrow("无法验证")
    expect(readdirSync(directory)).toEqual(["cmbcoworkagent.sqlite"])
  })

  it("rejects corrupted b-tree pages beyond the header and preserves all original files", () => {
    const offset = seed(path, "current")
    damage(path, offset)
    copyFileSync(path, path + ".bak")
    const bytes = readFileSync(path)
    expect(bytes.subarray(0, 16).toString()).toBe("SQLite format 3\0")
    const headerOnly = new DatabaseSync(path, { readOnly: true })
    expect(headerOnly.prepare("SELECT thread_id FROM threads").get()?.thread_id).toBe("current")
    headerOnly.close()
    expect(() => preflightExistingMainDatabase(path)).toThrow("无法验证")
    expect(() => openNativeSqliteDatabase(path, "main", true)).toThrow("无法验证")
    expect(readdirSync(directory).sort()).toEqual([
      "cmbcoworkagent.sqlite",
      "cmbcoworkagent.sqlite.bak"
    ])
    expect(readFileSync(path)).toEqual(bytes)
  })

  it("rechecks a family changed after admission and never creates a replacement empty database", () => {
    seed(path, "gone")
    preflightExistingMainDatabase(path)
    rmSync(path)
    expect(() => openNativeSqliteDatabase(path, "main", true)).toThrow("无法验证")
    expect(existsSync(path)).toBe(false)
    const wrong = new DatabaseSync(path)
    wrong.exec("CREATE TABLE threads(other TEXT)")
    wrong.close()
    expect(() => openNativeSqliteDatabase(path, "main", true)).toThrow("无法验证")
    expect(readdirSync(directory)).toEqual(["cmbcoworkagent.sqlite"])
  })

  it("chooses a verified backup when the live header and schema still look valid", () => {
    const offset = seed(path, "bad-live")
    seed(path + ".bak", "backup")
    damage(path, offset)
    expect(findReadableMainDatabase(path)).toBe(path + ".bak")
    preflightExistingMainDatabase(path)
    const opened = openNativeSqliteDatabase(path, "main", true)
    try {
      expect(opened.sourcePath).toBe(path + ".bak")
      expect(opened.database.exec("SELECT thread_id FROM threads")[0]?.values).toEqual([["backup"]])
    } finally {
      opened.database.close()
    }
    expect(
      readdirSync(directory).some((name) => name.startsWith("cmbcoworkagent.sqlite.corrupt."))
    ).toBe(true)
  })

  it("recovers committed WAL-only history from a newer temporary candidate", () => {
    seed(path, "older")
    const newer = new DatabaseSync(path + ".tmp")
    try {
      newer.exec(
        "PRAGMA journal_mode=WAL; PRAGMA wal_autocheckpoint=0; " +
          "CREATE TABLE threads(thread_id TEXT PRIMARY KEY); INSERT INTO threads VALUES('wal-only')"
      )
      expect(existsSync(path + ".tmp-wal")).toBe(true)
      preflightExistingMainDatabase(path)
      const opened = openNativeSqliteDatabase(path, "main", true)
      try {
        expect(opened.sourcePath).toBe(path + ".tmp")
        expect(opened.database.exec("SELECT thread_id FROM threads")[0]?.values).toEqual([
          ["wal-only"]
        ])
      } finally {
        opened.database.close()
      }
    } finally {
      newer.close()
    }
  })
})

it("publishes the initial schema and dataset receipt before the first business open", () => {
  const proof = "initial-dataset"
  initializeFirstSelectedDatabase(directory, "dataset")
  initializeFirstSelectedDatabase(directory, "dataset")
  const first = openNativeSqliteDatabase(path, "test", proof).database
  first.run("INSERT INTO threads(thread_id,created_at,updated_at) VALUES('saved',1,1)")
  first.close()
  copyFileSync(path, path + ".bak")
  rmSync(path)
  const empty = new DatabaseSync(path)
  empty.exec("CREATE TABLE threads(thread_id TEXT PRIMARY KEY)")
  empty.close()
  expect(findReadableMainDatabase(path, proof)).toBe(path + ".bak")
  const opened = openNativeSqliteDatabase(path, "test", proof).database
  expect(opened.exec("SELECT thread_id FROM threads")[0].values[0]).toEqual(["saved"])
  opened.close()
  rmSync(path + ".bak", { force: true })
  rmSync(path)
  expect(() => openNativeSqliteDatabase(path, "test", proof)).toThrow()
  expect(existsSync(path)).toBe(false)
})

it("claims an older registered historical candidate before a newer valid empty replacement", () => {
  const older = new DatabaseSync(path + ".bak")
  older.exec("CREATE TABLE threads(thread_id TEXT); INSERT INTO threads VALUES('history')")
  older.close()
  const newer = new DatabaseSync(path)
  newer.exec("CREATE TABLE threads(thread_id TEXT)")
  newer.close()
  expect(adoptFirstSelectedDatabase(directory, "legacy")).toBe("initial-legacy")
  expect(adoptFirstSelectedDatabase(directory, "legacy")).toBe("initial-legacy")
  expect(findReadableMainDatabase(path, "initial-legacy")).toBe(path + ".bak")
})
