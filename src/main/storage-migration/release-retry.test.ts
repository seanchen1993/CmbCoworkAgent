import {
  copyFile,
  mkdtemp,
  mkdir,
  readFile,
  realpath,
  rm,
  utimes,
  writeFile
} from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { DatabaseSync } from "node:sqlite"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { closeDatabase, createThread, deleteThread, getThreadCore, initializeDatabase } from "../db"
import { findReadableMainDatabase } from "../db/native-sqlite-adapter"
import {
  getDefaultStorageRoot,
  getStorageControlDir,
  getStorageLocation
} from "../storage-management/location"
import {
  getReleasableStorageCopies,
  prepareStorageMigration,
  releasePreviousStorage,
  runPendingStorageMigration
} from "./index"

vi.mock("electron", () => ({ app: {} }))
vi.mock("../storage", () => ({
  getDbPath: () => join(getStorageLocation().root, "cmbcoworkagent.sqlite"),
  getMemorySessionOptInMigrationState: () => ({
    migrated: true,
    legacyMemoryEnabled: false,
    legacyDreamEnabled: false
  }),
  markMemorySessionOptInMigrated: vi.fn()
}))
vi.mock("../storage-git-barrier", () => ({
  beginStorageGitBarrier: vi.fn(async () => {}),
  finishStorageGitBarrier: vi.fn(
    async (
      root: string,
      commit?: () => void,
      verification?: {
        verify: (proof: import("../storage-git-barrier").GitReplayEvidence) => Promise<void>
      }
    ) => {
      await verification?.verify({
        live: getStorageLocation().root === root,
        directories: new Set(),
        items: new Set()
      })
      commit?.()
    }
  )
}))

describe.runIf(process.platform === "win32")("releasing real Windows data copies", () => {
  let temp: string, source: string, parent: string
  const main = "cmbcoworkagent.sqlite"
  const log = join("logs", "main.log")
  beforeEach(async () => {
    temp = await realpath(await mkdtemp(join(tmpdir(), "release-retry-")))
    vi.stubEnv("HOME", temp)
    vi.stubEnv("USERPROFILE", temp)
    vi.stubEnv("LOCALAPPDATA", join(temp, "local"))
    vi.stubEnv("CMB_COWORK_AGENT_HOME", "")
    vi.stubEnv("CMB_STORAGE_RECOVERY_SESSION", "")
    source = getDefaultStorageRoot()
    parent = join(temp, "target")
    await mkdir(join(source, "logs"), { recursive: true })
    await mkdir(parent)
    await writeFile(join(source, log), "identical migrated log")
    await initializeDatabase()
    createThread("original")
    await closeDatabase()
  })
  afterEach(async () => {
    await closeDatabase()
    vi.unstubAllEnvs()
    await rm(temp, { recursive: true, force: true })
  })
  async function move() {
    await prepareStorageMigration(parent)
    await runPendingStorageMigration()
    return getStorageLocation().root
  }

  it("releases a proved log after normal deletion of every sampled thread and keeps the source main", async () => {
    const active = await move()
    await initializeDatabase()
    expect(getThreadCore("original")?.thread_id).toBe("original")
    deleteThread("original")
    expect(getThreadCore("original")).toBeFalsy()
    await closeDatabase()
    const [old] = await getReleasableStorageCopies()
    const result = await releasePreviousStorage(old.id)
    expect(result.removedFiles).toBeGreaterThan(0)
    await expect(readFile(join(source, log))).rejects.toMatchObject({ code: "ENOENT" })
    expect(await readFile(join(active, log), "utf8")).toBe("identical migrated log")
    const db = new DatabaseSync(join(source, main), { readOnly: true })
    try {
      expect(db.prepare("SELECT thread_id FROM threads").get()?.thread_id).toBe("original")
    } finally {
      db.close()
    }
    expect((await getReleasableStorageCopies())[0].id).toBe(old.id)
  }, 60000)

  it("protects the old main when a newer elected database loses the sample but the target live file still matches the receipt", async () => {
    const active = await move()
    const live = join(active, main),
      candidate = live + ".tmp"
    await copyFile(live, candidate)
    const db = new DatabaseSync(candidate)
    try {
      db.exec("DELETE FROM threads")
    } finally {
      db.close()
    }
    const newer = new Date(Date.now() + 60_000)
    await utimes(candidate, newer, newer)
    const [old] = await getReleasableStorageCopies()
    expect(findReadableMainDatabase(live, old.id)).toBe(candidate)
    expect((await releasePreviousStorage(old.id)).unverifiedTargetFiles).toBeGreaterThan(0)
    await expect(readFile(join(source, log))).rejects.toMatchObject({ code: "ENOENT" })
    const kept = new DatabaseSync(join(source, main), { readOnly: true })
    try {
      expect(kept.prepare("SELECT thread_id FROM threads").get()?.thread_id).toBe("original")
    } finally {
      kept.close()
    }
  }, 60000)

  it("lists unverified files and complete SQLite families for retry, including a legacy zero count", async () => {
    const shard = join("threads", "original.sqlite"),
      changed = join("logs", "renderer.log")
    await mkdir(join(source, "threads"), { recursive: true })
    const db = new DatabaseSync(join(source, shard))
    db.exec(
      "CREATE TABLE checkpoints(value TEXT); INSERT INTO checkpoints VALUES('retained history')"
    )
    db.close()
    await writeFile(join(source, changed), "at migration")
    const active = await move()
    const savedShard = await readFile(join(active, shard))
    const [old] = await getReleasableStorageCopies()
    await rm(join(active, shard))
    await writeFile(join(active, log), "unrelated target bytes")
    await writeFile(join(source, changed), "new source content")
    const first = await releasePreviousStorage(old.id)
    expect(first.unverifiedTargetFiles).toBe(2)
    expect(await readFile(join(source, log), "utf8")).toBe("identical migrated log")
    expect(await readFile(join(source, shard))).toEqual(savedShard)
    expect((await getReleasableStorageCopies())[0]).toMatchObject({ id: old.id, remainingFiles: 2 })

    const recorded = join(getStorageControlDir(), "migration.json")
    const legacy = JSON.parse(await readFile(recorded, "utf8"))
    delete legacy.releaseRetryCountVersion
    legacy.remainingFiles = 0
    await writeFile(recorded, JSON.stringify(legacy))
    const [retry] = await getReleasableStorageCopies()
    expect(retry).toMatchObject({ id: old.id, remainingFiles: undefined })
    await writeFile(join(active, shard), savedShard)
    await writeFile(join(active, log), "identical migrated log")
    const next = join(temp, "another-volume-root")
    await mkdir(next)
    await prepareStorageMigration(next)
    await runPendingStorageMigration()
    const archived = (await getReleasableStorageCopies()).find((row) => row.id === retry.id)
    expect(archived?.id).toBe(old.id)
    expect((await releasePreviousStorage(archived!.id)).removedFiles).toBe(2)
    for (const name of [shard, log])
      await expect(readFile(join(source, name))).rejects.toMatchObject({ code: "ENOENT" })
    expect(await readFile(join(source, changed), "utf8")).toBe("new source content")
    expect((await getReleasableStorageCopies()).map((row) => row.id)).not.toContain(old.id)
  }, 60000)
})
