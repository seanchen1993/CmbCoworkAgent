import { lstat, readFile, realpath } from "node:fs/promises"
import { randomUUID } from "node:crypto"
import {
  closeSync,
  existsSync,
  fsyncSync,
  lstatSync,
  openSync,
  readFileSync,
  readdirSync,
  realpathSync,
  writeFileSync
} from "node:fs"
import { dirname, isAbsolute, join, relative } from "node:path"
import type { DatabaseSync } from "node:sqlite"
import { getBtwParentId } from "../../shared/btw-chat"
import { openSqliteFile } from "../db/sqlite-file"
import { hasPendingThreadPublication } from "../ipc/thread-publication"
import {
  enableThreadStorageProtocol,
  equalStoragePaths,
  getStorageControlDir,
  getStorageLocation,
  updateProtectedStorageRoots
} from "../storage-management/location"
import {
  refreshWindowsStorageLocation,
  windowsStorageLocation
} from "../storage-management/runtime-location"
import { assertOutsideInstallation } from "../storage-management/installation-paths"

const marker = ".cmb-thread-library.json"
const registryFile = () => join(getStorageControlDir(), "thread-libraries.sqlite")

export function threadStorageOwnerId(id: string): string {
  const parent = id.split(/__worker__|__wf_/, 1)[0] || id
  return getBtwParentId(parent) ?? parent
}

type Library = { root: string; token: string; identity: string }
let reader: { path: string; id: string; db: DatabaseSync } | undefined

export function closeThreadStorageRegistry(): void {
  reader?.db.close()
  reader = undefined
}

function identity(path: string): string {
  const info = lstatSync(path, { bigint: true })
  if (!info.isDirectory() || !info.ino || !equalStoragePaths(realpathSync.native(path), path))
    throw new Error("会话存储目录身份已改变")
  return info.dev + ":" + info.ino
}

function checkLibrary(lib: Library): void {
  try {
    const file = join(lib.root, marker)
    const st = lstatSync(file)
    if (
      identity(lib.root) === lib.identity &&
      st.isFile() &&
      st.nlink === 1 &&
      st.size < 256 &&
      readFileSync(file, "utf8") === lib.token
    )
      return
  } catch {
    /* Volume disappeared or was replaced. */
  }
  throw new Error("会话存储盘不可用或身份已改变，请接回原盘后重试：" + lib.root)
}

function registry(primary: string): DatabaseSync | undefined {
  if (process.platform !== "win32") return
  const file = registryFile()
  let location = windowsStorageLocation()
  if (!equalStoragePaths(location.root, primary)) return
  if (!location.threadRegistryId && existsSync(file)) location = refreshWindowsStorageLocation()
  if (!location.threadRegistryId) return
  if (reader?.path === file && reader.id === location.threadRegistryId) return reader.db
  closeThreadStorageRegistry()
  const db = openSqliteFile(file, {}, "mode=rw")
  try {
    db.exec("PRAGMA trusted_schema=OFF; PRAGMA busy_timeout=5000; PRAGMA foreign_keys=ON")
    if (db.prepare("SELECT id FROM settings").get()?.id !== location.threadRegistryId)
      throw new Error("会话存储登记库身份不符")
    reader = { path: file, id: location.threadRegistryId, db }
    return db
  } catch (error) {
    db.close()
    throw error
  }
}

function enable(primary: string): DatabaseSync {
  const active = registry(primary)
  if (active) return active
  const location = getStorageLocation()
  if (
    location.source !== "selection" ||
    !location.datasetId ||
    !equalStoragePaths(location.root, primary)
  )
    throw new Error("请先登记当前数据位置")
  const db = openSqliteFile(registryFile())
  try {
    db.exec("PRAGMA synchronous=FULL; PRAGMA foreign_keys=ON; BEGIN IMMEDIATE")
    db.exec(`CREATE TABLE IF NOT EXISTS libraries(root TEXT PRIMARY KEY, token TEXT UNIQUE NOT NULL, identity TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS local_reservations(owner TEXT PRIMARY KEY) WITHOUT ROWID;
      CREATE TABLE IF NOT EXISTS settings(singleton INTEGER PRIMARY KEY CHECK(singleton=1), id TEXT NOT NULL,
      dataset TEXT NOT NULL, default_root TEXT REFERENCES libraries(root));
      CREATE TABLE IF NOT EXISTS assignments(owner TEXT PRIMARY KEY, root TEXT NOT NULL REFERENCES libraries(root)) WITHOUT ROWID`)
    db.prepare("INSERT OR IGNORE INTO settings VALUES(1,?,?,NULL)").run(
      randomUUID(),
      location.datasetId
    )
    const row = db.prepare("SELECT * FROM settings").get()!
    if (row.dataset !== location.datasetId) throw new Error("会话登记库属于其他数据集")
    db.exec("COMMIT")
    enableThreadStorageProtocol(primary, String(row.id))
  } finally {
    db.close()
  }
  refreshWindowsStorageLocation()
  return registry(primary)!
}

function libraries(db?: DatabaseSync): Library[] {
  return db
    ? (db.prepare("SELECT root,token,identity FROM libraries ORDER BY root").all() as Library[])
    : []
}

export function threadStorageRegisteredRoots(primary: string): string[] {
  return [primary, ...libraries(registry(primary)).map((lib) => lib.root)]
}

export function threadStorageLibraryState(primary: string) {
  const db = registry(primary)
  return {
    defaultRoot: String(
      db?.prepare("SELECT default_root FROM settings").get()?.default_root ?? primary
    ),
    libraries: libraries(db).map((lib) => {
      try {
        checkLibrary(lib)
        return { root: lib.root, online: true }
      } catch {
        return { root: lib.root, online: false }
      }
    })
  }
}

export function verifyThreadStorageRegistry(primary: string): void {
  if (!registry(primary)) throw new Error("会话存储登记库不可用")
}

export function threadStorageRoots(primary: string): string[] {
  return [
    primary,
    ...threadStorageLibraryState(primary)
      .libraries.filter((l) => l.online)
      .map((l) => l.root)
  ]
}

function assignment(primary: string, id: string): Library | undefined {
  return registry(primary)
    ?.prepare("SELECT l.* FROM assignments a JOIN libraries l ON l.root=a.root WHERE a.owner=?")
    .get(threadStorageOwnerId(id)) as Library | undefined
}
export function threadStorageAssignments(primary: string): ReadonlyMap<string, string> {
  const db = registry(primary)
  return new Map(
    db
      ?.prepare("SELECT owner,root FROM assignments")
      .all()
      .map((row) => [String(row.owner), String(row.root)] as const)
  )
}

export function threadStorageAssignedRoot(primary: string, id: string): string {
  return assignment(primary, id)?.root ?? primary
}
export function threadStorageRoot(primary: string, id: string): string {
  const lib = assignment(primary, id)
  if (lib) checkLibrary(lib)
  return lib?.root ?? primary
}

// Async callers (workflow pruning and reads) must also verify the volume on cache hits.
export async function threadStorageRootAsync(primary: string, id: string): Promise<string> {
  if (process.platform !== "win32") return primary
  let location = windowsStorageLocation()
  if (!equalStoragePaths(primary, location.root)) return primary
  if (!location.threadRegistryId) {
    try {
      await lstat(registryFile())
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return primary
      throw error
    }
    location = refreshWindowsStorageLocation()
    if (!location.threadRegistryId) return primary
  }
  const lib = assignment(primary, id)
  if (!lib) return primary
  try {
    const file = join(lib.root, marker)
    const [directory, actual, st] = await Promise.all([
      lstat(lib.root, { bigint: true }),
      realpath(lib.root),
      lstat(file)
    ])
    if (
      directory.isDirectory() &&
      directory.dev + ":" + directory.ino === lib.identity &&
      equalStoragePaths(actual, lib.root) &&
      st.isFile() &&
      st.nlink === 1 &&
      st.size < 256 &&
      (await readFile(file, "utf8")) === lib.token
    )
      return lib.root
  } catch {
    /* Replaced or disconnected. */
  }
  throw new Error("会话存储盘不可用或身份已改变，请接回原盘后重试：" + lib.root)
}

export function validateThreadStorageRoot(primary: string, root: string): void {
  if (!isAbsolute(primary) || !isAbsolute(root)) throw new Error("会话库路径无效")
  if (equalStoragePaths(primary, root)) {
    identity(primary)
    return
  }
  const lib = libraries(registry(primary)).find((l) => l.root === root)
  if (!lib) throw new Error("目标会话库尚未登记")
  checkLibrary(lib)
}

export async function registerThreadLibrary(primary: string, parent: string): Promise<string> {
  const { validateLocalStorageParent, createPrivateDataDirectory, isWithin } =
    await import("../storage-migration/filesystem")
  const resolved = await validateLocalStorageParent(parent)
  const location = getStorageLocation()
  if (!location.datasetId) throw new Error("请先登记业务数据位置")
  // Each attempt owns a new child. A process loss between mkdir and registry commit
  // leaves only an empty directory/marker and cannot monopolize the selected parent.
  const root = join(resolved, "CmbCoworkAgentSessions-" + randomUUID())
  const registered = libraries(registry(primary))
  const existing = registered.find((l) => equalStoragePaths(dirname(l.root), resolved))
  if (existing) {
    checkLibrary(existing)
    return existing.root
  }
  for (const boundary of [
    ...updateProtectedStorageRoots(),
    ...(location.managedMoves ?? []).map((m) => m.source),
    ...registered.map((l) => l.root)
  ]) {
    if (isWithin(boundary, root) || isWithin(root, boundary))
      throw new Error("会话库不能与数据、配置或其他库重叠")
  }
  assertOutsideInstallation(root)
  const db = enable(primary)
  await createPrivateDataDirectory(root)
  const token = randomUUID()
  const fd = openSync(join(root, marker), "wx", 0o600)
  try {
    writeFileSync(fd, token)
    fsyncSync(fd)
  } finally {
    closeSync(fd)
  }
  db.prepare("INSERT INTO libraries VALUES(?,?,?)").run(root, token, identity(root))
  return root
}

export function setDefaultThreadStorage(primary: string, root: string): void {
  validateThreadStorageRoot(primary, root)
  registry(primary)
    ?.prepare("UPDATE settings SET default_root=?")
    .run(equalStoragePaths(primary, root) ? null : root)
}

export function reserveNewThreadStorage(
  primary: string,
  id: string,
  alreadyExists?: () => boolean
): string {
  const db = registry(primary)
  if (!db) return primary
  const current = threadStorageRoot(primary, id)
  if (current !== primary || threadStorageOwnerId(id) !== id) return current
  if (alreadyExists?.() || db.prepare("SELECT 1 FROM local_reservations WHERE owner=?").get(id))
    return primary
  const root = db.prepare("SELECT default_root FROM settings").get()?.default_root
  if (typeof root === "string" && !hasLegacyWorkDirectory(primary, id)) {
    validateThreadStorageRoot(primary, root)
    db.prepare("INSERT OR IGNORE INTO assignments VALUES(?,?)").run(id, root)
    return threadStorageRoot(primary, id)
  }
  db.prepare("INSERT OR IGNORE INTO local_reservations VALUES(?)").run(id)
  return primary
}

// Native Bot work can receive pinned inputs before it has a threads row.
// An existing pre-enrollment work must keep those absolute receipt paths.
function hasLegacyWorkDirectory(primary: string, id: string): boolean {
  if (!/^bot-work-[a-zA-Z0-9-]+$/.test(id)) return false
  const projects = join(primary, "projects")
  if (!existsSync(projects)) return false
  return readdirSync(projects, { withFileTypes: true }).some(
    (entry) =>
      (entry.isDirectory() || entry.isSymbolicLink()) && existsSync(join(projects, entry.name, id))
  )
}

export function hasLocalThreadReservation(primary: string, id: string): boolean {
  return Boolean(
    registry(primary)?.prepare("SELECT 1 FROM local_reservations WHERE owner=?").get(id)
  )
}

export function forgetThreadStorage(primary: string, id: string): void {
  if (threadStorageOwnerId(id) !== id) return
  const db = registry(primary)
  db?.prepare("DELETE FROM assignments WHERE owner=?").run(id)
  db?.prepare("DELETE FROM local_reservations WHERE owner=?").run(id)
}

export function setThreadStorageRoutes(primary: string, ids: string[], target: string): void {
  validateThreadStorageRoot(primary, target)
  const db = registry(primary)
  if (!db) throw new Error("会话存储登记库不可用")
  db.exec("BEGIN IMMEDIATE")
  try {
    const remove = db.prepare("DELETE FROM assignments WHERE owner=?")
    const assign = db.prepare(
      "INSERT INTO assignments VALUES(?,?) ON CONFLICT(owner) DO UPDATE SET root=excluded.root"
    )
    const clearLocal = db.prepare("DELETE FROM local_reservations WHERE owner=?")
    for (const id of ids) {
      if (!id || threadStorageOwnerId(id) !== id) throw new Error("必须移动完整会话家族")
      clearLocal.run(id)
      if (equalStoragePaths(primary, target)) remove.run(id)
      else assign.run(id, target)
    }
    db.exec("COMMIT")
  } catch (error) {
    db.exec("ROLLBACK")
    throw error
  }
}

export function assertWholeMoveWithThreadLibraries(primary: string, target: string): void {
  const db = registry(primary)
  if (!db) return
  if (hasPendingThreadPublication()) throw new Error("有会话正在创建，请完成后再迁移主数据目录。")
  for (const lib of libraries(db)) {
    const overlaps = (a: string, b: string) => {
      const r = relative(a, b)
      return !r || (!r.startsWith("..") && !isAbsolute(r))
    }
    if (overlaps(lib.root, target) || overlaps(target, lib.root))
      throw new Error("迁移目标与会话库重叠")
  }
}
