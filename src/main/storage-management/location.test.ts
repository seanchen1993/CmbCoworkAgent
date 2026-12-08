import {
  mkdtemp,
  mkdir,
  readFile,
  readdir,
  realpath,
  rename,
  rm,
  symlink,
  writeFile
} from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { DatabaseSync } from "node:sqlite"
import { randomUUID } from "node:crypto"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import {
  claimRunningMainDatabase,
  initializeFirstSelectedDatabase,
  openNativeSqliteDatabase
} from "../db/native-sqlite-adapter"
import { acquireStorageLease } from "./desktop-lease"
import {
  bindIndependentSession,
  commitStorageRoot,
  DATASET_MARKER,
  ensureStorageDataset,
  finishStorageRegistration,
  getDefaultStorageRoot,
  getStorageControlDir,
  getStorageLocation,
  registerFirstStorageRoot,
  repairStorageLocation,
  storageRecoveryRoot,
  validateIndependentRoot
} from "./location"

let temp: string
let source: string
let target: string

beforeEach(async () => {
  temp = await realpath(await mkdtemp(join(tmpdir(), "cmb-storage-location-")))
  vi.stubEnv("LOCALAPPDATA", join(temp, "control"))
  vi.stubEnv("HOME", temp)
  vi.stubEnv("USERPROFILE", temp)
  vi.stubEnv("CMB_COWORK_AGENT_HOME", "")
  vi.stubEnv("CMB_STORAGE_RECOVERY_SESSION", "")
  source = getDefaultStorageRoot()
  target = join(temp, "新位置")
  await mkdir(source)
  await mkdir(target)
})

afterEach(async () => {
  vi.unstubAllEnvs()
  await rm(temp, { recursive: true, force: true })
})

async function prepareTarget() {
  const located = ensureStorageDataset()
  const database = new DatabaseSync(join(source, "cmbcoworkagent.sqlite"))
  database.exec("CREATE TABLE IF NOT EXISTS existing (id INTEGER PRIMARY KEY)")
  database.close()
  await writeFile(
    join(target, "cmbcoworkagent.sqlite"),
    await readFile(join(source, "cmbcoworkagent.sqlite"))
  )
  const marker = await readFile(join(source, DATASET_MARKER))
  await writeFile(join(target, DATASET_MARKER), marker)
  return located
}

describe("Windows storage authority", () => {
  it.runIf(process.platform === "win32")("retains the same default root when the profile is reached by an alias", async () => {
    const canonical = join(temp, "canonical user")
    const alias = join(temp, "profile alias")
    await mkdir(canonical)
    await symlink(canonical, alias, "junction")
    vi.stubEnv("USERPROFILE", alias)
    vi.stubEnv("HOME", alias)
    const primary = getDefaultStorageRoot()
    expect(primary).toBe(join(canonical, ".cmbcoworkagent"))
    await mkdir(primary)
    expect(ensureStorageDataset().root).toBe(primary)
    expect(getStorageLocation().root).toBe(primary)
  })
  it("protects a retained copy during placement, prepare and recovery of an older journal", async () => {
    const { assertMigrationTargetPlacement, prepareStorageMigration, runPendingStorageMigration } =
      await import("../storage-migration")
    await prepareTarget()
    commitStorageRoot(source, target, randomUUID())
    const nested = join(source, "CmbCoworkAgentData")
    const contents = await readdir(source)
    const journal = join(getStorageControlDir(), "migration.json")
    expect(() => assertMigrationTargetPlacement(target, nested)).toThrow("旧副本目录重叠")
    await expect(prepareStorageMigration(source)).rejects.toThrow("旧副本目录重叠")
    await expect(readFile(journal)).rejects.toMatchObject({ code: "ENOENT" })
    for (const phase of ["prepared", "committing"]) {
      const location = getStorageLocation()
      await writeFile(journal, JSON.stringify({
        version: 1, id: randomUUID(), datasetId: location.datasetId, generation: location.generation,
        source: target, target: nested, phase, stageId: "old-stage", parentId: "old-parent",
        sourceId: "old-source", payloadId: "old-payload"
      }))
      await expect(runPendingStorageMigration()).rejects.toThrow("旧副本目录重叠")
    }
    expect(await readdir(source)).toEqual(contents)
    expect(() => commitStorageRoot(target, nested, randomUUID())).toThrow("旧副本目录重叠")
    expect(getStorageLocation().root).toBe(target)
    expect(() => assertMigrationTargetPlacement(target, source + "-sibling")).not.toThrow()
    // Historical mappings survive removal of the former directory. Its exact pathname can be reused.
    await rename(source, source + "-removed")
    expect(() => assertMigrationTargetPlacement(target, source)).not.toThrow()
    await mkdir(source)
    for (const name of [DATASET_MARKER, "cmbcoworkagent.sqlite"])
      await writeFile(join(source, name), await readFile(join(target, name)))
    commitStorageRoot(target, source, randomUUID())
    expect(getStorageLocation().managedMoves).toEqual([{ source: target, target: source }])
  }, 30_000)
  it("maps all retired data roots directly to the current generation", async () => {
    await prepareTarget()
    commitStorageRoot(source, target, randomUUID())
    const third = join(temp, "第三位置")
    await mkdir(third)
    for (const name of [DATASET_MARKER, "cmbcoworkagent.sqlite"])
      await writeFile(join(third, name), await readFile(join(target, name)))
    commitStorageRoot(target, third, randomUUID())
    expect(getStorageLocation().managedMoves).toEqual([
      { source, target: third },
      { source: target, target: third }
    ])
    vi.stubEnv("CMB_COWORK_AGENT_HOME", join(temp, "independent"))
    expect(getStorageLocation().managedMoves).toBeUndefined()
  })
  it("retains legacy requirement promotion across later moves", async () => {
    await prepareTarget()
    commitStorageRoot(source, target, randomUUID(), true)
    const third = join(temp, "next")
    await mkdir(third)
    for (const name of [DATASET_MARKER, "cmbcoworkagent.sqlite"])
      await writeFile(join(third, name), await readFile(join(target, name)))
    commitStorageRoot(target, third, randomUUID())
    expect(getStorageLocation().managedMoves).toEqual([
      { source, target: third, legacyRequirementsPromoted: true },
      { source: target, target: third }
    ])
  })
  it("refuses to reconstruct a nested destination from an older completed receipt", async () => {
    await prepareTarget()
    commitStorageRoot(source, target, randomUUID())
    const nested = join(source, "CmbCoworkAgentData")
    await mkdir(nested)
    for (const name of [DATASET_MARKER, "cmbcoworkagent.sqlite"])
      await writeFile(join(nested, name), await readFile(join(target, name)))
    const control = getStorageControlDir()
    const pointer = join(control, "location.json")
    const active = JSON.parse(await readFile(pointer, "utf8"))
    const { directoryIdentity } = await import("../storage-migration/filesystem")
    await writeFile(join(control, "migration.json"), JSON.stringify({
      version: 1, id: randomUUID(), datasetId: active.datasetId, generation: active.generation,
      source: target, target: nested, phase: "completed", sourceId: active.rootIdentity,
      payloadId: await directoryIdentity(nested)
    }))
    await writeFile(pointer, "{")
    expect(() => repairStorageLocation(nested)).toThrow("旧副本目录重叠")
    expect(await readFile(pointer, "utf8")).toBe("{")
  })
  it("opens existing default profiles without mutating or claiming them", async () => {
    expect(getStorageLocation()).toMatchObject({ root: source, source: "default", generation: 0 })
    await expect(readFile(join(source, DATASET_MARKER))).rejects.toMatchObject({ code: "ENOENT" })
    await expect(readFile(join(getStorageControlDir(), "location.json"))).rejects.toMatchObject({
      code: "ENOENT"
    })
  })

  it("registers a fresh selected directory and fails closed when it is replaced", async () => {
    registerFirstStorageRoot(target)
    const selected = getStorageLocation()
    expect(selected).toMatchObject({ root: target, source: "selection", generation: 1 })
    const marker = await readFile(join(target, DATASET_MARKER))
    await rename(target, target + "-original")
    expect(() => getStorageLocation()).toThrow()
    await mkdir(target)
    await writeFile(join(target, DATASET_MARKER), marker)
    expect(() => getStorageLocation()).toThrow("身份已改变")
  })

  it("requires a committed transaction id for every migrated location", async () => {
    await prepareTarget()
    commitStorageRoot(source, target, "tx")
    const locator = join(getStorageControlDir(), "location.json")
    const record = JSON.parse(await readFile(locator, "utf8"))
    delete record.lastTransactionId
    await writeFile(locator, JSON.stringify(record))
    await writeFile(locator + ".authority", JSON.stringify(record))
    expect(() => getStorageLocation()).toThrow("存储定位记录损坏")
  })

  it("requires an identical dataset and replays only the committed transaction", async () => {
    const located = await prepareTarget()
    expect(() => commitStorageRoot(join(temp, "other"), target, "tx")).toThrow()
    await writeFile(
      join(target, DATASET_MARKER),
      JSON.stringify({ version: 1, datasetId: "a0000000-1111-4111-8111-111111111111" })
    )
    expect(() => commitStorageRoot(source, target, "tx")).toThrow("身份")
    await writeFile(join(target, DATASET_MARKER), await readFile(join(source, DATASET_MARKER)))
    commitStorageRoot(source, target, "tx")
    commitStorageRoot(source, target, "tx")
    expect(getStorageLocation()).toMatchObject({
      root: target,
      generation: 2,
      lastTransactionId: "tx",
      datasetId: located.datasetId
    })
    expect(() => commitStorageRoot(source, target, "different")).toThrow()
    expect(getStorageLocation().allowLegacyHomeReads).toBe(false)
    vi.stubEnv("CMB_COWORK_AGENT_HOME", source)
    expect(() => getStorageLocation()).toThrow("已迁移")
    const alias = join(temp, "alias")
    await symlink(source, alias, process.platform === "win32" ? "junction" : "dir")
    vi.stubEnv("CMB_COWORK_AGENT_HOME", alias)
    expect(() => getStorageLocation()).toThrow("已迁移")
    vi.stubEnv("CMB_COWORK_AGENT_HOME", join(temp, "deployment"))
    expect(getStorageLocation()).toMatchObject({
      source: "environment",
      allowLegacyHomeReads: false
    })
    expect(() => ensureStorageDataset()).toThrow("部署")
  })

  it("holds an OS lock across desktop profiles and can reacquire after release", () => {
    const location = getStorageLocation()
    const release = acquireStorageLease(location)
    try {
      expect(() => acquireStorageLease(location)).toThrow("另一个")
    } finally {
      release()
    }
    acquireStorageLease(location)()
  })

  it("keeps an existing empty default database after the migration is cancelled", async () => {
    const path = join(source, "cmbcoworkagent.sqlite")
    const open = openNativeSqliteDatabase(path).database
    open.run("CREATE TABLE threads(thread_id TEXT PRIMARY KEY)")
    let claimed = ""
    try {
      // Retry after a crash between the database-side commit and location registration.
      claimed = claimRunningMainDatabase(open, source)
      const enrolled = ensureStorageDataset((root) => claimRunningMainDatabase(open, root))
      expect(enrolled.datasetId).toBe(claimed)
      expect(getStorageLocation().initialMainEnrolled).toBe("existing")
    } finally {
      open.close()
    }
    const reopened = openNativeSqliteDatabase(path, "test", "initial-" + claimed).database
    expect(reopened.exec("SELECT count(*) FROM threads")[0].values[0]).toEqual([0])
    reopened.close()
    await rm(path)
    expect(() => openNativeSqliteDatabase(path, "test", "initial-" + claimed)).toThrow()
  })

  it("resumes interrupted database enrollment without replacing a seeded database", async () => {
    const pointer = join(getStorageControlDir(), "location.json")
    expect(() =>
      registerFirstStorageRoot(target, (root, id) => {
        initializeFirstSelectedDatabase(root, id)
        const db = openNativeSqliteDatabase(
          join(root, "cmbcoworkagent.sqlite"),
          "test",
          "initial-" + id
        ).database
        db.run("INSERT INTO threads(thread_id,created_at,updated_at) VALUES('seeded',1,1)")
        db.close()
        throw new Error("power loss")
      })
    ).toThrow("power loss")
    await expect(readFile(pointer)).rejects.toMatchObject({ code: "ENOENT" })
    finishStorageRegistration(initializeFirstSelectedDatabase)
    const active = getStorageLocation()
    expect(active.initialMainEnrolled).toBe(true)
    const live = new DatabaseSync(join(target, "cmbcoworkagent.sqlite"), { readOnly: true })
    try {
      expect(live.prepare("SELECT thread_id FROM threads").get()?.thread_id).toBe("seeded")
    } finally {
      live.close()
    }
    // Power loss after authority publication but before locator publication.
    await rename(pointer, join(getStorageControlDir(), "initial-location.json"))
    finishStorageRegistration(initializeFirstSelectedDatabase)
    expect(getStorageLocation().datasetId).toBe(active.datasetId)
  })

  it("resumes a first selection interrupted between persisting intent and writing the marker", async () => {
    registerFirstStorageRoot(target)
    const control = getStorageControlDir()
    const before = getStorageLocation()
    await rename(join(control, "location.json"), join(control, "initial-location.json"))
    await rm(join(target, DATASET_MARKER))
    finishStorageRegistration()
    expect(getStorageLocation()).toEqual(before)
    finishStorageRegistration()
    expect(getStorageLocation()).toEqual(before)
  })

  it("locks the actual dataset even when a second process has a different control directory", () => {
    const location = getStorageLocation()
    const release = acquireStorageLease(location)
    vi.stubEnv("LOCALAPPDATA", join(temp, "second-control"))
    try {
      expect(() => acquireStorageLease(location)).toThrow("另一个")
    } finally {
      release()
    }
    acquireStorageLease(location)()
  })

  it("keeps old deployment modules readable without crossing into a retired profile", async () => {
    const { getHistoricallyHomeStore } = await import("./historical-stores")
    const envRoot = join(temp, "deployment")
    const previous = join(source, "lsp-vsix")
    await mkdir(previous)
    vi.stubEnv("CMB_COWORK_AGENT_HOME", envRoot)
    expect(getHistoricallyHomeStore("lsp-vsix")).toBe(previous)
    expect(getHistoricallyHomeStore("agents")).toBe(join(envRoot, "agents"))
    if (process.platform !== "win32") return
    vi.stubEnv("CMB_COWORK_AGENT_HOME", "")
    await prepareTarget()
    commitStorageRoot(source, target, "tx")
    // A new app process creates a new runtime-location snapshot.
    vi.resetModules()
    const after = await import("./historical-stores")
    vi.stubEnv("CMB_COWORK_AGENT_HOME", envRoot)
    expect(after.getHistoricallyHomeStore("lsp-vsix")).toBe(join(envRoot, "lsp-vsix"))
  })

  it("blocks corrupt or missing pointers instead of falling back to the default root", async () => {
    await prepareTarget()
    commitStorageRoot(source, target, "tx")
    const pointer = join(getStorageControlDir(), "location.json")
    await writeFile(pointer, "{")
    expect(() => getStorageLocation()).toThrow()
    await rm(pointer)
    expect(() => getStorageLocation()).toThrow("缺少")
  })

  it("requires a nonempty main database or real recovery candidate after migration", async () => {
    await prepareTarget()
    commitStorageRoot(source, target, "move")
    const live = join(target, "cmbcoworkagent.sqlite")
    await rename(live, live + ".bak")
    expect(getStorageLocation().root).toBe(target)
    await rename(live + ".bak", live + "-wal")
    await writeFile(live, "")
    expect(() => getStorageLocation()).toThrow("主数据库")
    await writeFile(live + ".tmp", Buffer.alloc(4096))
    expect(() => getStorageLocation()).toThrow("主数据库")
    await rename(live + "-wal", live + ".bak")
    expect(getStorageLocation().root).toBe(target)
  })

  it("repairs only the newest proven target using current and archived migration evidence", async () => {
    const initial = await prepareTarget()
    const first = randomUUID(),
      second = randomUUID()
    const control = getStorageControlDir(),
      pointer = join(control, "location.json")
    const origin = JSON.parse(await readFile(pointer, "utf8"))
    commitStorageRoot(source, target, first)
    const middle = JSON.parse(await readFile(pointer, "utf8"))
    const next = join(temp, "another")
    await mkdir(next)
    for (const name of [DATASET_MARKER, "cmbcoworkagent.sqlite"]) {
      await writeFile(join(next, name), await readFile(join(target, name)))
    }
    commitStorageRoot(target, next, second)
    const last = JSON.parse(await readFile(pointer, "utf8"))
    const receipt = (id: string, from: typeof origin, to: typeof origin) => ({
      version: 1,
      id,
      datasetId: initial.datasetId,
      generation: from.generation,
      phase: "completed",
      source: from.root,
      target: to.root,
      sourceId: from.rootIdentity,
      payloadId: to.rootIdentity
    })
    await writeFile(
      join(control, "migration-" + first + ".json"),
      JSON.stringify(receipt(first, origin, middle))
    )
    await writeFile(join(control, "migration.json"), JSON.stringify(receipt(second, middle, last)))
    await rm(pointer + ".authority")
    await writeFile(pointer + ".previous", JSON.stringify(origin))
    await writeFile(pointer, "{")
    expect(storageRecoveryRoot()).toBe(next)
    expect(() => repairStorageLocation(source)).toThrow()
    await rm(pointer)
    repairStorageLocation(next)
    expect(getStorageLocation()).toMatchObject({
      root: next,
      generation: 3,
      datasetId: initial.datasetId
    })
    vi.stubEnv("CMB_COWORK_AGENT_HOME", target)
    expect(() => getStorageLocation()).toThrow("已迁移")
  })

  it("cannot restore a stale source from a backup alone and permits an explicitly independent dataset", async () => {
    await prepareTarget()
    commitStorageRoot(source, target, "move")
    const control = getStorageControlDir(),
      pointer = join(control, "location.json")
    await rm(pointer + ".authority")
    await writeFile(pointer, "{")
    expect(storageRecoveryRoot()).toBeUndefined()
    expect(() => repairStorageLocation(source)).toThrow("单独")
    expect(() => validateIndependentRoot(join(target, "nested"))).toThrow()
    const independent = join(temp, "fresh")
    validateIndependentRoot(independent)
    await mkdir(independent)
    bindIndependentSession(independent)
    expect(getStorageControlDir()).not.toBe(control)
    expect(getStorageLocation()).toMatchObject({
      root: independent,
      source: "environment",
      allowLegacyHomeReads: false
    })
    expect(await readFile(pointer, "utf8")).toBe("{")
  })
})
