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
  writeSync
} from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, beforeEach, describe, expect, it } from "vitest"
import {
  findReadableMainDatabase,
  openNativeSqliteDatabase,
  preflightExistingMainDatabase
} from "./native-sqlite-adapter"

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

describe("migrated main database admission", () => {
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
