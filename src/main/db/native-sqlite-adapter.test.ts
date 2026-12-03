import initSqlJs from "sql.js"
import { DatabaseSync } from "node:sqlite"
import { existsSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "fs"
import { tmpdir } from "os"
import { dirname, join } from "path"
import { afterEach, describe, expect, it } from "vitest"
import { findNativeSqliteRecoverySource, openNativeSqliteDatabase } from "./native-sqlite-adapter"
import {
  forgetRegisteredSqliteQuarantineArtifact,
  listRegisteredSqliteQuarantineArtifacts
} from "../utils/sqlite-durable-file"

const temporaryDirectories: string[] = []

function temporaryDatabasePath(name: string): string {
  const directory = mkdtempSync(join(tmpdir(), "cmb-native-sqlite-"))
  temporaryDirectories.push(directory)
  return join(directory, name)
}

afterEach(() => {
  while (temporaryDirectories.length > 0) {
    rmSync(temporaryDirectories.pop()!, { recursive: true, force: true })
  }
})

describe("NativeSqliteAdapter", () => {
  it("reuses idle Bot queries without sharing active iterators, parameters or schema snapshots", () => {
    const { database } = openNativeSqliteDatabase(temporaryDatabasePath("reuse.sqlite"), "Bot")
    database.enableStatementReuse()
    try {
      database.run("CREATE TABLE samples (n INTEGER PRIMARY KEY)")
      database.run("INSERT INTO samples VALUES (?)", [1])
      database.run("INSERT INTO samples VALUES (?)", [2])
      const sql = "SELECT *, ? AS label FROM samples ORDER BY n"
      const first = database.prepare(sql, ["first"])
      expect(first.step()).toBe(true)
      const second = database.prepare(sql, ["second"])
      expect(second.step()).toBe(true)
      expect(second.getAsObject()).toMatchObject({ n: 1, label: "second" })
      second.free()
      expect(first.step()).toBe(true)
      expect(first.getAsObject()).toMatchObject({ n: 2, label: "first" })
      first.free()
      expect(() => first.step()).toThrow("freed")
      database.run("ALTER TABLE samples ADD COLUMN extra INTEGER DEFAULT 7")
      const upgraded = database.prepare(sql)
      expect(upgraded.step()).toBe(true)
      expect(upgraded.getAsObject()).toEqual({ n: 1, label: null, extra: 7 })
      upgraded.free()
      expect(() => database.withImmediateWriteTransaction(() => {
        database.run("INSERT INTO samples VALUES (?, ?)", [3, 9])
        throw new Error("rollback")
      })).toThrow("rollback")
      expect(database.exec("SELECT n FROM samples")[0].values).toEqual([[1], [2]])
    } finally {
      database.close()
    }
    expect(() => database.prepare("SELECT 1")).toThrow("closed")
  })

  it("ignores a stale over-budget backup when the small live source is valid", () => {
    const path = temporaryDatabasePath("live.sqlite")
    const live = new DatabaseSync(path)
    live.exec("CREATE TABLE checks (id INTEGER)")
    live.close()
    writeFileSync(path + ".bak", Buffer.alloc(9 * 1024 * 1024))
    expect(findNativeSqliteRecoverySource(path, 8 * 1024 * 1024)).toBe(path)
  })

  it("defers checkpoint maintenance without losing the atomic deletion or connection policy", () => {
    const path = temporaryDatabasePath("deletion.sqlite")
    const { database } = openNativeSqliteDatabase(path, "DeletionTest")
    try {
      database.run("CREATE TABLE rows (id INTEGER PRIMARY KEY, value TEXT)")
      database.run("INSERT INTO rows VALUES (1, 'keep')")
      database.run("PRAGMA wal_autocheckpoint = 17")
      expect(() =>
        database.withoutAutomaticCheckpoint(() => {
          expect(database.exec("PRAGMA wal_autocheckpoint")[0].values[0][0]).toBe(0)
          database.run("BEGIN")
          database.run("DELETE FROM rows")
          database.run("ROLLBACK")
          throw new Error("aborted deletion")
        })
      ).toThrow("aborted deletion")
      expect(database.exec("PRAGMA wal_autocheckpoint")[0].values[0][0]).toBe(17)
      expect(database.exec("SELECT count(*) FROM rows")[0].values[0][0]).toBe(1)
      database.withoutAutomaticCheckpoint(() => {
        database.run("BEGIN")
        database.run("DELETE FROM rows")
        database.run("COMMIT")
      })
      expect(database.exec("PRAGMA wal_autocheckpoint")[0].values[0][0]).toBe(17)
      // A different connection sees the committed deletion before any checkpoint.
      const reader = new DatabaseSync(path, { readOnly: true })
      try {
        expect(reader.prepare("SELECT count(*) AS count FROM rows").get()?.count).toBe(0)
      } finally {
        reader.close()
      }
    } finally {
      database.close()
    }
  })
  it("opens an existing standard SQLite file produced by sql.js", async () => {
    const databasePath = temporaryDatabasePath("legacy.sqlite")
    const SQL = await initSqlJs()
    const legacy = new SQL.Database()
    legacy.run("CREATE TABLE legacy_records (id INTEGER PRIMARY KEY, value TEXT)")
    legacy.run("INSERT INTO legacy_records (id, value) VALUES (?, ?)", [7, "preserved"])
    writeFileSync(databasePath, Buffer.from(legacy.export()))
    legacy.close()

    const opened = openNativeSqliteDatabase(databasePath, "NativeSqliteTest")
    expect(opened.recovered).toBe(false)
    expect(opened.database.exec("SELECT id, value FROM legacy_records")[0]?.values).toEqual([
      [7, "preserved"]
    ])
    expect(opened.database.exec("PRAGMA journal_mode")[0]?.values[0]?.[0]).toBe("wal")
    expect(opened.database.exec("PRAGMA synchronous")[0]?.values[0]?.[0]).toBe(1)
    opened.database.close()
  })

  it("recovers a corrupt live file from a legacy backup candidate", () => {
    const databasePath = temporaryDatabasePath("recover.sqlite")
    const backupPath = `${databasePath}.bak`
    const backup = new DatabaseSync(backupPath)
    backup.exec("PRAGMA journal_mode = DELETE")
    backup.exec("CREATE TABLE recovered_records (value TEXT)")
    backup.prepare("INSERT INTO recovered_records (value) VALUES (?)").run("from backup")
    backup.close()
    writeFileSync(databasePath, "not a sqlite database")

    const opened = openNativeSqliteDatabase(databasePath, "NativeSqliteTest")
    expect(opened.recovered).toBe(true)
    expect(opened.sourcePath).toBe(backupPath)
    expect(opened.database.exec("SELECT value FROM recovered_records")[0]?.values).toEqual([
      ["from backup"]
    ])
    opened.database.close()

    const quarantineArtifacts = listRegisteredSqliteQuarantineArtifacts(databasePath)
    expect(quarantineArtifacts).toHaveLength(1)
    expect(quarantineArtifacts[0]).toMatch(/recover\.sqlite\.corrupt\.\d+$/)
    expect(existsSync(quarantineArtifacts[0]!)).toBe(true)
    forgetRegisteredSqliteQuarantineArtifact(databasePath, quarantineArtifacts[0]!)
  })

  it("materializes a recovery candidate's WAL before promoting its main file", () => {
    const databasePath = temporaryDatabasePath("recover-wal.sqlite")
    const temporaryPath = `${databasePath}.tmp`
    const temporary = new DatabaseSync(temporaryPath)
    try {
      temporary.exec("PRAGMA journal_mode = WAL")
      temporary.exec("PRAGMA wal_autocheckpoint = 0")
      temporary.exec("CREATE TABLE recovered_wal_records (value TEXT)")
      temporary
        .prepare("INSERT INTO recovered_wal_records (value) VALUES (?)")
        .run("committed in wal")

      const opened = openNativeSqliteDatabase(databasePath, "NativeSqliteTest")
      expect(opened.recovered).toBe(true)
      expect(opened.sourcePath).toBe(temporaryPath)
      expect(
        opened.database.exec("SELECT value FROM recovered_wal_records")[0]?.values
      ).toEqual([["committed in wal"]])
      opened.database.close()
    } finally {
      temporary.close()
    }
  })

  it("updates a large database through WAL without export or full snapshot sidecars", () => {
    const databasePath = temporaryDatabasePath("large.sqlite")
    const opened = openNativeSqliteDatabase(databasePath, "NativeSqliteTest")
    const database = opened.database
    const payload = new Uint8Array(16 * 1024 * 1024)
    payload.fill(120)

    database.run("CREATE TABLE payloads (id INTEGER PRIMARY KEY, payload BLOB, revision INTEGER)")
    database.run("INSERT INTO payloads (id, payload, revision) VALUES (?, ?, ?)", [1, payload, 1])
    database.flush("TRUNCATE")
    database.run("UPDATE payloads SET revision = ? WHERE id = ?", [2, 1])

    expect("export" in database).toBe(false)
    expect(database.exec("SELECT revision FROM payloads WHERE id = 1")[0]?.values).toEqual([[2]])
    expect(readdirSync(dirname(databasePath))).not.toEqual(
      expect.arrayContaining([
        "large.sqlite.tmp",
        "large.sqlite.flush.tmp",
        "large.sqlite.bak",
        "large.sqlite.bak.tmp",
        "large.sqlite.recovery.tmp"
      ])
    )

    database.close()
    const reopened = openNativeSqliteDatabase(databasePath, "NativeSqliteTest")
    expect(reopened.database.exec("SELECT revision FROM payloads WHERE id = 1")[0]?.values).toEqual([
      [2]
    ])
    reopened.database.close()
  })

  it("reports rows modified for sql.js-compatible getRowsModified()", () => {
    const databasePath = temporaryDatabasePath("rows-modified.sqlite")
    const database = openNativeSqliteDatabase(databasePath, "NativeSqliteTest").database
    database.run("CREATE TABLE im_selection_contexts (token TEXT PRIMARY KEY)")
    expect(database.getRowsModified()).toBe(0)
    database.run("DELETE FROM im_selection_contexts")
    expect(database.getRowsModified()).toBe(0)
    database.run("INSERT INTO im_selection_contexts (token) VALUES (?), (?), (?)", ["a", "b", "c"])
    expect(database.getRowsModified()).toBe(3)
    database.run("UPDATE im_selection_contexts SET token = token")
    expect(database.getRowsModified()).toBe(3)
    database.run("DELETE FROM im_selection_contexts WHERE token = ?", ["a"])
    expect(database.getRowsModified()).toBe(1)
    database.close()
  })

  it("preserves sql.js prepared-statement bind and iteration semantics", () => {
    const databasePath = temporaryDatabasePath("statements.sqlite")
    const database = openNativeSqliteDatabase(databasePath, "NativeSqliteTest").database
    database.run("CREATE TABLE values_table (value INTEGER)")
    database.run("INSERT INTO values_table (value) VALUES (?), (?), (?)", [1, 2, 3])

    const statement = database.prepare(
      "SELECT value FROM values_table WHERE value > ? ORDER BY value ASC"
    )
    statement.bind([1])
    expect(statement.step()).toBe(true)
    expect(statement.getAsObject()).toEqual({ value: 2 })
    expect(statement.step()).toBe(true)
    expect(statement.getAsObject()).toEqual({ value: 3 })
    expect(statement.step()).toBe(false)
    statement.reset()
    statement.bind([2])
    expect(statement.step()).toBe(true)
    expect(statement.getAsObject()).toEqual({ value: 3 })
    statement.free()
    database.close()
  })
})
