import {
  mkdtempSync, mkdirSync, rmSync, symlinkSync, unlinkSync
} from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { DatabaseSync } from "node:sqlite"
import { afterEach, beforeEach, expect, it, vi } from "vitest"
import { ThreadReaderDatabase } from "./thread-reader-database"

const { identify } = vi.hoisted(() => ({ identify: vi.fn() }))
vi.mock("node:fs", async importOriginal => {
  const fs = await importOriginal<typeof import("node:fs")>()
  return {
    ...fs,
    statSync: (path: string, options: { bigint: true }) =>
      identify(path) ?? fs.statSync(path, options)
  }
})

let root: string
beforeEach(() => { root = mkdtempSync(join(tmpdir(), "cmb-idle-db-")) })
const owner = new ThreadReaderDatabase()
const writers: DatabaseSync[] = []

function create(dir: string, value: number): { db: DatabaseSync; path: string } {
  const folder = join(root, dir)
  mkdirSync(folder, { recursive: true })
  const path = join(folder, "live.sqlite")
  const db = new DatabaseSync(path)
  writers.push(db)
  db.exec("PRAGMA journal_mode = WAL; PRAGMA wal_autocheckpoint = 0; CREATE TABLE t (value)")
  db.prepare("INSERT INTO t VALUES (?)").run(value)
  return { db, path }
}

function latest(db: DatabaseSync): number {
  return Number(db.prepare("SELECT MAX(value) AS value FROM t").get()?.value)
}

afterEach(() => {
  owner.close()
  for (const db of writers.splice(0)) db.close()
  rmSync(root, { recursive: true, force: true })
  identify.mockReset()
})

it("shrinks the idle cache, permits WAL truncation and live backup, and stats only once on wake", () => {
  const { db, path } = create("first", 1)
  const reader = owner.get(path)
  expect(latest(reader)).toBe(1)
  expect(identify).toHaveBeenCalledTimes(2)
  expect(owner.get(path)).toBe(reader)
  expect(identify).toHaveBeenCalledTimes(2)
  const shrink = vi.spyOn(reader, "exec")
  owner.shrink()
  owner.shrink()
  expect(shrink.mock.calls).toEqual([["PRAGMA shrink_memory"]])
  db.exec("INSERT INTO t VALUES (2)")
  expect(db.prepare("PRAGMA wal_checkpoint(TRUNCATE)").get()?.busy).toBe(0)
  const backupPath = join(root, "backup.sqlite")
  db.prepare("VACUUM INTO ?").run(backupPath)
  expect(owner.get(path)).toBe(reader)
  expect(owner.get(path)).toBe(reader)
  expect(latest(reader)).toBe(2)
  expect(identify).toHaveBeenCalledTimes(3)
  expect(latest(owner.get(backupPath))).toBe(2)
  expect(reader.isOpen).toBe(false)
})

it("detects a same-path directory redirection and a missing file on the first read after idle", () => {
  create("old", 1)
  create("new", 2)
  const link = join(root, "current")
  const path = join(link, "live.sqlite")
  symlinkSync(join(root, "old"), link, "junction")
  const old = owner.get(path)
  expect(latest(old)).toBe(1)
  owner.shrink()
  unlinkSync(link)
  symlinkSync(join(root, "new"), link, "junction")
  const next = owner.get(path)
  expect(old.isOpen).toBe(false)
  expect(latest(next)).toBe(2)
  owner.shrink()
  unlinkSync(link)
  expect(() => owner.get(path)).toThrow()
  expect(next.isOpen).toBe(false)
  symlinkSync(join(root, "old"), link, "junction")
  expect(latest(owner.get(path))).toBe(1)
})

it("closes on an unidentifiable file, failed wake check, open transaction or failed shrink", () => {
  const { path } = create("main", 1)
  identify.mockReturnValue({ dev: 1n, ino: 0n, isFile: () => true })
  const unknown = owner.get(path)
  owner.shrink()
  expect(unknown.isOpen).toBe(false)
  identify.mockReset()
  const retained = owner.get(path)
  owner.shrink()
  identify.mockImplementationOnce(() => { throw new Error("stat failed") })
  const restored = owner.get(path)
  expect(retained.isOpen).toBe(false)
  expect(latest(restored)).toBe(1)
  restored.exec("BEGIN")
  owner.shrink()
  expect(restored.isOpen).toBe(false)
  const damaged = owner.get(path)
  vi.spyOn(damaged, "exec").mockImplementationOnce(() => { throw new Error("shrink failed") })
  owner.shrink()
  expect(damaged.isOpen).toBe(false)
})

it("bounds retries if the identity changes while opening and recovers on the next request", () => {
  const { path } = create("main", 1)
  const alternate = { dev: -1n, ino: 1n, isFile: () => true }
  identify.mockReturnValueOnce(alternate).mockReturnValueOnce(undefined)
    .mockReturnValueOnce(alternate).mockReturnValueOnce(undefined)
  expect(() => owner.get(path)).toThrow("changed while opening")
  expect(identify).toHaveBeenCalledTimes(4)
  expect(latest(owner.get(path))).toBe(1)
})
