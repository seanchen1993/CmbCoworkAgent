import type initSqlJs from "sql.js"
import { type Database as SqlJsDatabase } from "sql.js"
import { existsSync, readFileSync, renameSync, statSync, unlinkSync } from "fs"
import { mkdir, open, rename, stat } from "fs/promises"
import { dirname, resolve } from "path"

type SqlJsModule = Awaited<ReturnType<typeof initSqlJs>>

export interface OpenRecoveredSqliteResult {
  database: SqlJsDatabase | null
  sourcePath: string | null
  recovered: boolean
}

interface Candidate {
  path: string
  suffix: string
  mtimeMs: number
}

// Timestamped quarantine files cannot be reconstructed from a fixed suffix.
// Keep a process-local registry for archives created after a consumer has built
// a directory index. Existing files are still discovered by that index's one
// startup scan; this registry closes the later create-after-scan race.
const sqliteQuarantineArtifactsByDatabase = new Map<string, Set<string>>()
const sqliteQuarantineArtifactListeners = new Set<
  (databasePath: string, artifactPath: string) => void
>()

function sqliteArtifactRegistryKey(path: string): string {
  return resolve(path)
}

export function registerSqliteQuarantineArtifact(
  databasePath: string,
  artifactPath: string
): void {
  const key = sqliteArtifactRegistryKey(databasePath)
  const normalizedArtifactPath = sqliteArtifactRegistryKey(artifactPath)
  const artifacts = sqliteQuarantineArtifactsByDatabase.get(key) ?? new Set<string>()
  if (artifacts.has(normalizedArtifactPath)) return
  artifacts.add(normalizedArtifactPath)
  sqliteQuarantineArtifactsByDatabase.set(key, artifacts)
  for (const listener of sqliteQuarantineArtifactListeners) {
    try {
      listener(key, normalizedArtifactPath)
    } catch (error) {
      // Archiving succeeded before registration. A secondary consumer must not
      // turn that successful recovery action into a false archive failure or
      // prevent native sqlite from moving the remaining WAL/SHM sidecars.
      console.warn("[SQLite] Quarantine artifact listener failed:", error)
    }
  }
}

/** Subscribe to successful quarantine creation. The callback runs in the same
 * synchronous turn as registration, allowing directory indexes to close the
 * create-after-scan race without rescanning the filesystem. */
export function subscribeSqliteQuarantineArtifacts(
  listener: (databasePath: string, artifactPath: string) => void
): () => void {
  sqliteQuarantineArtifactListeners.add(listener)
  return () => sqliteQuarantineArtifactListeners.delete(listener)
}

export function listRegisteredSqliteQuarantineArtifacts(databasePath: string): string[] {
  return Array.from(
    sqliteQuarantineArtifactsByDatabase.get(sqliteArtifactRegistryKey(databasePath)) ?? []
  )
}

export function forgetRegisteredSqliteQuarantineArtifact(
  databasePath: string,
  artifactPath: string
): void {
  const key = sqliteArtifactRegistryKey(databasePath)
  const artifacts = sqliteQuarantineArtifactsByDatabase.get(key)
  if (!artifacts) return
  artifacts.delete(sqliteArtifactRegistryKey(artifactPath))
  if (artifacts.size === 0) sqliteQuarantineArtifactsByDatabase.delete(key)
}

const RECOVERY_SUFFIXES = ["", ".flush.tmp", ".tmp", ".bak", ".bak.tmp"]
const NATIVE_SQLITE_SIDECAR_SUFFIXES = ["-wal", "-shm"]
const RECOVERY_SIDECAR_SUFFIXES = RECOVERY_SUFFIXES.flatMap((recoverySuffix) =>
  NATIVE_SQLITE_SIDECAR_SUFFIXES.map((sidecarSuffix) => `${recoverySuffix}${sidecarSuffix}`)
)

/** Every fixed-suffix variant a durable sqlite file can leave on disk: the
 * recovery candidates plus the transient `.recovery.tmp` used while restoring.
 * Deleting a durable db MUST remove all of these — removing only the live file
 * lets openRecoveredSqliteDatabase resurrect the old contents from `.bak`
 * (that resurrection is exactly the workflow-resume thread-collision bug).
 * Timestamped `.corrupt.<ts>` / `.bak.<ts>` quarantine files are intentionally
 * NOT listed: they are never recovery candidates, and are kept for forensics. */
const DURABLE_FILE_SUFFIXES = [
  ...RECOVERY_SUFFIXES,
  ".recovery.tmp",
  ...RECOVERY_SIDECAR_SUFFIXES,
  ".recovery.tmp-wal",
  ".recovery.tmp-shm"
]

/** SQLite can also create a rollback journal beside any recovery candidate. */
export const SQLITE_FAMILY_SUFFIXES: readonly string[] = Object.freeze([
  ...DURABLE_FILE_SUFFIXES,
  ...[...RECOVERY_SUFFIXES, ".recovery.tmp"].map((suffix) => suffix + "-journal")
])

// Deletion order: sidecars FIRST, live file LAST. If the process crashes between
// unlinks, the leftover state is "live present, some sidecars gone" — safe, the
// data is still current — rather than "live gone, .bak present", which the
// recovery path would resurrect.
const DELETE_ORDER = [...SQLITE_FAMILY_SUFFIXES.filter((suffix) => suffix !== ""), ""]

// Longest-suffix-first so `.bak.tmp` matches before `.tmp`.
const VARIANT_MATCH_ORDER = [...SQLITE_FAMILY_SUFFIXES].sort((a, b) => b.length - a.length)

/** Quarantine archives (`<db>.corrupt.<ts>` from archiveInvalidLiveFile,
 * `<db>.bak.<ts>` from the oversized-DB backup in sqljs-saver). They are never
 * recovery candidates, but they can hold a full checkpoint transcript — thread
 * deletion must remove them too: "delete" means the data is gone, not merely
 * unrecoverable. */
const QUARANTINE_RE = /\.sqlite\.(?:corrupt|bak)\.\d+(?:-(?:wal|shm))?$/

/** If `filename` is a quarantine archive of a durable sqlite file, return the
 * base name (without `.sqlite.corrupt.<ts>` / `.sqlite.bak.<ts>`); else null. */
export function sqliteQuarantineVariantBase(filename: string): string | null {
  const match = QUARANTINE_RE.exec(filename)
  if (!match || match.index === 0) return null
  return filename.slice(0, match.index)
}

/** If `filename` is `<base>.sqlite` or one of its durable sidecar variants,
 * return `<base>`; otherwise null. Lets directory sweeps recognise leftovers
 * (e.g. a `.bak` whose live file is already gone) without duplicating the
 * suffix list at every call site. */
export function sqliteDurableVariantBase(filename: string): string | null {
  for (const suffix of VARIANT_MATCH_ORDER) {
    const full = `.sqlite${suffix}`
    if (filename.endsWith(full)) {
      const base = filename.slice(0, -full.length)
      return base.length > 0 ? base : null
    }
  }
  return null
}

/** Delete a durable sqlite file AND all its sidecar variants. Returns true if
 * the live file existed. ENOENT is tolerated per-variant so concurrent
 * cleanups (subagent self-clean vs. thread deletion) can race safely. */
export function deleteSqliteDurableFileSync(dbPath: string): boolean {
  let removedLive = false
  for (const suffix of DELETE_ORDER) {
    try {
      unlinkSync(`${dbPath}${suffix}`)
      if (suffix === "") removedLive = true
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error
    }
  }
  return removedLive
}

async function writeFileDurable(filePath: string, data: Buffer): Promise<void> {
  const handle = await open(filePath, "w")
  try {
    await handle.writeFile(data)
    await handle.sync()
  } finally {
    await handle.close()
  }
}

function isIntegrityOk(database: SqlJsDatabase): boolean {
  const result = database.exec("PRAGMA integrity_check")
  return result[0]?.values[0]?.[0] === "ok"
}

function tryOpenCandidate(SQL: SqlJsModule, candidate: Candidate): SqlJsDatabase | null {
  try {
    const database = new SQL.Database(readFileSync(candidate.path))
    if (!isIntegrityOk(database)) {
      database.close()
      return null
    }
    return database
  } catch {
    return null
  }
}

async function getCandidates(dbPath: string, maxBytes?: number): Promise<Candidate[]> {
  const candidates = await Promise.all(
    RECOVERY_SUFFIXES.map(async (suffix): Promise<Candidate | null> => {
      const path = `${dbPath}${suffix}`
      try {
        const stats = await stat(path)
        if (!stats.isFile() || stats.size <= 0) return null
        if (maxBytes && stats.size > maxBytes) return null
        return { path, suffix, mtimeMs: stats.mtimeMs }
      } catch {
        return null
      }
    })
  )

  return candidates
    .filter((candidate): candidate is Candidate => candidate !== null)
    .sort((a, b) => b.mtimeMs - a.mtimeMs)
}

function chooseRecoveryCandidate(
  validCandidates: Array<{ candidate: Candidate; database: SqlJsDatabase }>,
  liveCandidate?: Candidate
): { candidate: Candidate; database: SqlJsDatabase } {
  const live = validCandidates.find((entry) => entry.candidate.suffix === "")
  if (live) {
    const newerTemp = validCandidates
      .filter(
        (entry) =>
          (entry.candidate.suffix === ".tmp" || entry.candidate.suffix === ".flush.tmp") &&
          entry.candidate.mtimeMs > (liveCandidate?.mtimeMs ?? live.candidate.mtimeMs)
      )
      .sort((a, b) => b.candidate.mtimeMs - a.candidate.mtimeMs)[0]
    return newerTemp ?? live
  }

  return [...validCandidates].sort((a, b) => b.candidate.mtimeMs - a.candidate.mtimeMs)[0]
}

function archiveInvalidLiveFile(dbPath: string, label: string): void {
  if (!existsSync(dbPath)) return
  const archivePath = `${dbPath}.corrupt.${Date.now()}`
  try {
    renameSync(dbPath, archivePath)
    registerSqliteQuarantineArtifact(dbPath, archivePath)
    console.warn(`[${label}] Archived invalid database: ${archivePath}`)
  } catch (error) {
    console.warn(`[${label}] Failed to archive invalid database:`, error)
  }
}

export async function persistSqliteSnapshot(
  dbPath: string,
  data: Buffer,
  label: string,
  options: { tmpSuffix?: string } = {}
): Promise<void> {
  await mkdir(dirname(dbPath), { recursive: true })

  const tmp = `${dbPath}${options.tmpSuffix ?? ".tmp"}`
  await writeFileDurable(tmp, data)
  await rename(tmp, dbPath)

  try {
    const bakTmp = `${dbPath}.bak.tmp`
    await writeFileDurable(bakTmp, data)
    await rename(bakTmp, `${dbPath}.bak`)
  } catch (error) {
    console.warn(`[${label}] Failed to update database backup:`, error)
  }
}

export async function openRecoveredSqliteDatabase(
  SQL: SqlJsModule,
  dbPath: string,
  label: string,
  options: { maxBytes?: number } = {}
): Promise<OpenRecoveredSqliteResult> {
  await mkdir(dirname(dbPath), { recursive: true })

  const rawCandidates = await getCandidates(dbPath, options.maxBytes)
  if (rawCandidates.length === 0) {
    return { database: null, sourcePath: null, recovered: false }
  }

  const liveCandidate = rawCandidates.find((candidate) => candidate.path === dbPath)
  let liveIsHealthy = false
  const validCandidates: Array<{ candidate: Candidate; database: SqlJsDatabase }> = []

  for (const candidate of rawCandidates) {
    const database = tryOpenCandidate(SQL, candidate)
    if (!database) continue
    if (candidate.path === dbPath) liveIsHealthy = true
    validCandidates.push({ candidate, database })
  }

  if (validCandidates.length === 0) {
    archiveInvalidLiveFile(dbPath, label)
    return { database: null, sourcePath: null, recovered: false }
  }

  const selected = chooseRecoveryCandidate(validCandidates, liveCandidate)
  const selectedCandidate = selected.candidate
  const selectedDatabase = selected.database
  for (const extra of validCandidates) {
    if (extra === selected) continue
    extra.database.close()
  }

  if (selectedCandidate.path !== dbPath) {
    if (liveCandidate && !liveIsHealthy) {
      archiveInvalidLiveFile(dbPath, label)
    }
    await persistSqliteSnapshot(dbPath, Buffer.from(readFileSync(selectedCandidate.path)), label, {
      tmpSuffix: ".recovery.tmp"
    })
    console.warn(`[${label}] Recovered database from: ${selectedCandidate.path}`)
  }

  return {
    database: selectedDatabase,
    sourcePath: selectedCandidate.path,
    recovered: selectedCandidate.path !== dbPath
  }
}

export function sqliteFileSize(path: string): number | null {
  try {
    let size = statSync(path).size
    try {
      size += statSync(`${path}-wal`).size
    } catch {
      // WAL absent or already checkpointed.
    }
    return size
  } catch {
    return null
  }
}
