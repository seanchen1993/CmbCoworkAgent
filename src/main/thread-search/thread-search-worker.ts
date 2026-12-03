import type { ThreadSearchRoute } from "../../shared/thread-search-types"
import type { ThreadIncarnationSnapshot } from "../../shared/thread-incarnation"
import { legacySearchProjectionIssue } from "../checkpointer/runtime-projection-protocol"
import { EMPTY_SQLITE_RECOVERY_FAMILY_KEY, sqliteRecoveryFamilyKey } from "../db/sqlite-recovery-family"
import { dirname, join } from "node:path"
import { threadStorageAssignedRoot, validateThreadStorageRoot } from "../thread-storage/routes"
import { opendirSync, statSync } from "node:fs"
import { openSqliteFile } from "../db/sqlite-file"
import { parentPort, workerData } from "node:worker_threads"
import { createThreadSearchReader } from "./reader"
import { ThreadSearchSession } from "./session"
import type { SearchBackfillCandidate, SearchCommand, SearchReply } from "./protocol"

const port = parentPort
if (!port) throw new Error("Missing search worker port")
const { databasePath } = workerData as { databasePath: string }
const primaryDataRoot = dirname(databasePath)
const database = openSqliteFile(databasePath, { readOnly: true, timeout: 250 })
const reader = createThreadSearchReader(database)
const sessions = new Map<string, {
  session: ThreadSearchSession
  lastAccess: number
  directories: Map<string, string>
}>()
const ttl = 5 * 60_000

interface CheckpointFiles {
  directoryKey: string
  names: Set<string>
}

const cachedFiles = new Map<string, CheckpointFiles>()
const pageFiles = new Map<string, CheckpointFiles | null>()

// Audit thousands of threads in bounded pages. Validate each volume once on entry
// and again before publishing its page, including failed lookups for an offline disk.
const pageLibraryAvailability = new Map<string, boolean>()

function availableLibraryRoot(threadId: string): string | undefined {
  const root = threadStorageAssignedRoot(primaryDataRoot, threadId)
  if (root === primaryDataRoot) return root
  let online = pageLibraryAvailability.get(root)
  if (online === undefined) {
    try {
      validateThreadStorageRoot(primaryDataRoot, root)
      online = true
    } catch {
      online = false
    }
    pageLibraryAvailability.set(root, online)
  }
  return online ? root : undefined
}

function directoryKey(checkpointDirectory: string): string | undefined {
  const info = statSync(checkpointDirectory, { bigint: true, throwIfNoEntry: false })
  if (!info?.isDirectory()) return undefined
  return `${info.dev}:${info.ino}:${info.mtimeNs}:${info.ctimeNs}`
}

function readCheckpointNames(checkpointDirectory: string): Set<string> | undefined {
  const directory = opendirSync(checkpointDirectory, { bufferSize: 256 })
  const names = new Set<string>()
  const started = performance.now()
  try {
    for (let count = 0; count < 100_000; count += 1) {
      if (count % 512 === 0 && performance.now() - started > 2000) return undefined
      const entry = directory.readSync()
      if (!entry) return names
      const name = entry.name.toLowerCase()
      if (/\.sqlite(?:\.bak\.tmp|\.flush\.tmp|\.bak|\.tmp)?(?:-wal)?$/.test(name)) names.add(name)
    }
    return undefined
  } finally {
    directory.closeSync()
  }
}

function checkpointFilesForPage(directory: string): CheckpointFiles | null {
  const current = pageFiles.get(directory)
  if (current !== undefined) return current
  let files: CheckpointFiles | null = null
  try {
    const key = directoryKey(directory)
    const cached = cachedFiles.get(directory)
    if (key && cached?.directoryKey === key) {
      files = cached
    } else if (key) {
      const names = readCheckpointNames(directory)
      if (names && directoryKey(directory) === key) files = { directoryKey: key, names }
    }
  } catch {
    // Direct per-thread stats remain the fallback when listing is unavailable.
  }
  if (files) cachedFiles.set(directory, files)
  else cachedFiles.delete(directory)
  pageFiles.set(directory, files)
  return files
}

function checkpointFilesChanged(directory: string, page: CheckpointFiles, final: boolean): boolean {
  try {
    const root = dirname(directory)
    if (root !== primaryDataRoot) validateThreadStorageRoot(primaryDataRoot, root)
    if (directoryKey(directory) !== page.directoryKey) return true
    if (!final) return false
    const names = readCheckpointNames(directory)
    if (!names || names.size !== page.names.size) return true
    for (const name of names) if (!page.names.has(name)) return true
    return directoryKey(directory) !== page.directoryKey
  } catch {
    return true
  }
}

function queueBackfill(candidate: SearchBackfillCandidate, epoch: number, interrupted: boolean, proofChanged: boolean) {
  const coverage = reader.checkpointCoverage(
    candidate.threadId,
    candidate.incarnation,
    candidate.sourceKey,
    epoch
  )
  if (!proofChanged && (coverage?.status === "verified" || coverage?.status === "notApplicable" ||
      coverage?.status === "projection-truncated" || coverage?.status === "legacy-unverified")) {
    if (!interrupted) return coverage.status === "notApplicable" ? "verified" : coverage.status
    if (Date.now() - Number(coverage.checked_at) < 10_000) return "failed"
  }
  if (coverage?.status === "foreground-required") return "foreground-required"
  if (coverage?.status === "failed" && Date.now() - Number(coverage.checked_at) < 10_000)
    return "failed"
  port?.postMessage({ backfill: candidate })
  return coverage?.status === "failed" ? "failed" : "pending"
}

function audit(
  threadId: string,
  incarnation: ThreadIncarnationSnapshot,
  epoch: number,
  route?: ThreadSearchRoute,
  catalogGeneration?: string,
  catalogInvalidation?: SharedArrayBuffer
): "verified" | "pending" | "failed" | "foreground-required" | "projection-truncated" | "legacy-unverified" {
  if (!/^[a-zA-Z0-9_-]+$/.test(threadId)) return "verified"
  if (route?.kind !== undefined && route.kind !== "ordinary" &&
      (!catalogGeneration || (catalogInvalidation && Atomics.load(new Int32Array(catalogInvalidation), 0))))
    return "failed"
  const migration = reader.checkpointMigration(threadId)
  const complete = migration?.status === "complete"
  const projectionIssue = legacySearchProjectionIssue(migration)
  const proofChanged = migration?.occurrence_evidence_changed === 1 ||
    (migration?.search_projection_state === "overlap-unverified" && reader.checkpointOverlapChanged(threadId))
  try {
    const root = availableLibraryRoot(threadId)
    if (!root) return "failed"
    const directory = join(root, "threads")
    const sourceKey = sqliteRecoveryFamilyKey(
      join(directory, `${threadId}.sqlite`), checkpointFilesForPage(directory)?.names
    )
    if (sourceKey === EMPTY_SQLITE_RECOVERY_FAMILY_KEY)
      return migration && !complete ? "failed" : projectionIssue ?? "verified"
    if (complete && migration.source_key === sourceKey && migration.search_projection_state != null && !proofChanged)
      return projectionIssue ?? "verified"
    if (reader.hasOversizedBackfillMetadata(threadId)) return "foreground-required"
    const status = queueBackfill({
      threadId,
      incarnation,
      sourceKey,
      route,
      ...(route?.kind !== undefined && route.kind !== "ordinary"
        ? { catalogGeneration, catalogInvalidation } : {})
    }, epoch,
      Boolean(migration && !complete), proofChanged)
    return status === "verified" && projectionIssue ? projectionIssue : status
  } catch {
    return "failed"
  }
}

function expireSessions() {
  const now = Date.now()
  for (const [id, entry] of sessions) if (now - entry.lastAccess >= ttl) sessions.delete(id)
}
setInterval(expireSessions, 30_000).unref()
port.on("message", (command: SearchCommand) => {
  if (command.type === "shutdown") {
    sessions.clear()
    database.close()
    port.close()
    return
  }
  expireSessions()
  if (command.type === "cancel") {
    sessions.delete(command.id)
    return
  }
  let reply: SearchReply
  try {
    pageFiles.clear()
    pageLibraryAvailability.clear()
    if (command.type === "start") {
      const session = new ThreadSearchSession(
        command.id,
        command.request,
        reader,
        command.cancellation,
        (threadId, incarnation, epoch, route) =>
          audit(threadId, incarnation, epoch, route, command.catalog?.generation, command.catalogInvalidation),
        command.catalog
      )
      sessions.set(command.id, { session, lastAccess: Date.now(), directories: new Map() })
      reply = session.page(null)!
    } else {
      const entry = sessions.get(command.id)
      if (entry) entry.lastAccess = Date.now()
      reply = entry
        ? (entry.session.page(command.cursor) ?? { error: "SEARCH_CURSOR_INVALID" })
        : { error: "SEARCH_CURSOR_EXPIRED" }
    }
    const entry = sessions.get(command.id)
    if (entry && !("error" in reply)) {
      const final = reply.scanStatus === "complete"
      for (const [directory, files] of pageFiles) {
        if (files && !entry.directories.has(directory)) entry.directories.set(directory, files.directoryKey)
      }
      // The last page may only visit one library. Recheck earlier pages' libraries
      // as well before telling the caller that the search covered all checkpoints.
      for (const [directory, originalKey] of entry.directories) {
        if (!final && !pageFiles.has(directory)) continue
        const files = cachedFiles.get(directory)
        if (!files || originalKey !== files.directoryKey || checkpointFilesChanged(directory, files, final)) {
          cachedFiles.delete(directory)
          entry.session.noteCheckpointDirectoryChange()
        }
      }
    }
  } catch {
    sessions.delete(command.id)
    reply = { error: "SEARCH_UNAVAILABLE" }
  }
  port.postMessage({ id: command.id, reply })
})
