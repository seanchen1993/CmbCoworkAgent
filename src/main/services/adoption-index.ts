import { buildGitCommitUrl, type GitRemoteInfo } from "../utils/git-remote"
/**
 * Adoption Index
 *
 * SQLite-backed index for CodeGen events produced by the adoption tracker.
 * The index is the authoritative lookup structure when we need to find
 * pending unmeasured generations for a file at commit time.
 *
 * Design notes:
 *   - Uses sql.js (same as db/index.ts) to stay consistent with the rest of
 *     the main process. The database file lives at
 *     `~/.cmbcoworkagent/adoption-index.sqlite`.
 *   - JSONL shards retain local measurement history. SQLite is authoritative
 *     for pending generations, durable commit jobs, and delivery state.
 *   - All methods are synchronous after init — sql.js runs in-process and
 *     the data volume (14-day window) is small enough that there's no need
 *     for async buffering.
 *   - Writes are debounced to disk (same pattern as db/index.ts) to avoid
 *     hot-loop IO when many gen events fire in quick succession.
 */

import type initSqlJs from "sql.js"
import type { Database as SqlJsDatabase } from "sql.js"
import { randomUUID } from "crypto"
import { deserialize, serialize } from "node:v8"
import {
  closeSync,
  existsSync,
  fstatSync,
  fsyncSync,
  mkdirSync,
  openSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync
} from "fs"
import { dirname, join } from "path"
import { getOpenworkDir } from "../storage"
import { TRACE_OBSERVABILITY_SCHEMA_VERSION } from "../agent/trace/types"

// ─────────────────────────────────────────────────────────
// Paths
// ─────────────────────────────────────────────────────────

function getAdoptionIndexPath(): string {
  return join(getOpenworkDir(), "adoption-index.sqlite")
}

// ─────────────────────────────────────────────────────────
// Module state
// ─────────────────────────────────────────────────────────

interface DeferredAdoptionIndex {
  opening?: Promise<boolean>
  failures: number
  retryAt: number
  nextWarningAt: number
  evictedSkillRows: number
  skills: Map<string, ThreadActiveSkillsRow>
}

// Match the active-thread attribution cache in proposal-window during storage outages.
const MAX_DEFERRED_SKILL_THREADS = 200
const unavailableDuringBackoff = Promise.resolve(false)

let db: SqlJsDatabase | null = null
let deferred: DeferredAdoptionIndex | undefined
let saveTimer: ReturnType<typeof setTimeout> | null = null
let dirty = false
let needsVacuum = true
let primarySnapshotIdentity: SnapshotIdentity | null = null
let primaryNeedsFsync = false
let durabilityRepairPending = false
let saveRetryAttempt = 0
let lastSaveFailureLogAt = 0
const SQLITE_FILE_HEADER = Buffer.from("SQLite format 3\0", "utf8")
const SAVE_DEBOUNCE_MS = 500
const SAVE_RETRY_INITIAL_MS = 1_000
const SAVE_RETRY_MAX_MS = 30_000
const SAVE_FAILURE_LOG_INTERVAL_MS = 30_000

interface SnapshotIdentity {
  dev: number
  ino: number
  size: number
  mtimeMs: number
  ctimeMs: number
}

interface AdoptionSnapshotPaths {
  primary: string
  primaryTemp: string
}

type SnapshotReplace = (source: string, destination: string) => void
type SnapshotFsync = (fileDescriptor: number) => void
let snapshotReplaceForTest: SnapshotReplace | null = null
let snapshotFsyncForTest: SnapshotFsync | null = null

function getAdoptionSnapshotPaths(): AdoptionSnapshotPaths {
  const primary = getAdoptionIndexPath()
  return {
    primary,
    primaryTemp: `${primary}.tmp`
  }
}

function cleanupAdoptionSnapshotTemps(paths?: AdoptionSnapshotPaths): void {
  try {
    rmSync((paths ?? getAdoptionSnapshotPaths()).primaryTemp, { force: true })
  } catch {
    // A stale temp is harmless; the next atomic write will retry cleanup.
  }
}

function snapshotIdentity(path: string): SnapshotIdentity {
  const stats = statSync(path)
  return {
    dev: stats.dev,
    ino: stats.ino,
    size: stats.size,
    mtimeMs: stats.mtimeMs,
    ctimeMs: stats.ctimeMs
  }
}

function snapshotIdentityFromDescriptor(fileDescriptor: number): SnapshotIdentity {
  const stats = fstatSync(fileDescriptor)
  return {
    dev: stats.dev,
    ino: stats.ino,
    size: stats.size,
    mtimeMs: stats.mtimeMs,
    ctimeMs: stats.ctimeMs
  }
}

function sameSnapshotIdentity(left: SnapshotIdentity, right: SnapshotIdentity): boolean {
  return (
    left.dev === right.dev &&
    left.ino === right.ino &&
    left.size === right.size &&
    left.mtimeMs === right.mtimeMs &&
    left.ctimeMs === right.ctimeMs
  )
}

function fsyncFileBestEffort(fileDescriptor: number): void {
  try {
    const fsyncSnapshot = snapshotFsyncForTest ?? fsyncSync
    fsyncSnapshot(fileDescriptor)
  } catch (error) {
    const code = (error as NodeJS.ErrnoException)?.code
    if (code !== "EINVAL" && code !== "ENOSYS" && code !== "ENOTSUP") throw error
  }
}

function fsyncDirectoryBestEffort(directory: string): void {
  let directoryDescriptor: number | undefined
  try {
    directoryDescriptor = openSync(directory, "r")
    fsyncFileBestEffort(directoryDescriptor)
  } catch {
    // Windows does not allow opening directories this way. The file itself was
    // fsynced before rename, so directory syncing is an optional durability step.
  } finally {
    if (directoryDescriptor !== undefined) {
      try {
        closeSync(directoryDescriptor)
      } catch {
        // Best effort only.
      }
    }
  }
}

function replaceSnapshotAtomically(
  destination: string,
  tempPath: string,
  snapshot: Uint8Array,
  durable: boolean
): void {
  const directory = dirname(destination)
  if (!existsSync(directory)) mkdirSync(directory, { recursive: true })
  rmSync(tempPath, { force: true })

  let fileDescriptor: number | undefined
  try {
    fileDescriptor = openSync(tempPath, "w", 0o600)
    writeFileSync(fileDescriptor, snapshot)
    if (durable) fsyncFileBestEffort(fileDescriptor)
    closeSync(fileDescriptor)
    fileDescriptor = undefined
    const replaceSnapshot = snapshotReplaceForTest ?? renameSync
    replaceSnapshot(tempPath, destination)
    primarySnapshotIdentity = snapshotIdentity(destination)
    primaryNeedsFsync = !durable
    if (durable) fsyncDirectoryBestEffort(directory)
  } finally {
    if (fileDescriptor !== undefined) {
      try {
        closeSync(fileDescriptor)
      } catch {
        // Preserve the original write error.
      }
    }
    try {
      rmSync(tempPath, { force: true })
    } catch {
      // Best-effort cleanup after a failed replacement.
    }
  }
}

function persistAdoptionSnapshot(snapshot: Uint8Array, durable: boolean): void {
  const paths = getAdoptionSnapshotPaths()
  replaceSnapshotAtomically(paths.primary, paths.primaryTemp, snapshot, durable)
}

function persistDirtyAdoptionIndex(durable: boolean): void {
  if (!db || !dirty) return
  const snapshot = db.export()
  persistAdoptionSnapshot(snapshot, durable)
  dirty = false
}

function isCurrentPrimarySnapshot(path: string): boolean {
  if (!primarySnapshotIdentity) return false
  try {
    return sameSnapshotIdentity(snapshotIdentity(path), primarySnapshotIdentity)
  } catch {
    return false
  }
}

function fsyncCurrentPrimarySnapshot(path: string): boolean {
  if (!primarySnapshotIdentity) return false
  let fileDescriptor: number | undefined
  try {
    // FlushFileBuffers requires a writable descriptor on Windows.
    fileDescriptor = openSync(path, "r+")
    if (
      !sameSnapshotIdentity(snapshotIdentityFromDescriptor(fileDescriptor), primarySnapshotIdentity)
    ) {
      return false
    }
    fsyncFileBestEffort(fileDescriptor)
    if (!isCurrentPrimarySnapshot(path)) return false
    primaryNeedsFsync = false
    fsyncDirectoryBestEffort(dirname(path))
    return true
  } catch {
    return false
  } finally {
    if (fileDescriptor !== undefined) {
      try {
        closeSync(fileDescriptor)
      } catch {
        // The durability decision was already made from fsync and identity checks.
      }
    }
  }
}

function ensureDurablePrimarySnapshot(): void {
  if (!db) return
  const primary = getAdoptionSnapshotPaths().primary
  if (!isCurrentPrimarySnapshot(primary)) {
    persistAdoptionSnapshot(db.export(), true)
    dirty = false
    return
  }
  if (primaryNeedsFsync && !fsyncCurrentPrimarySnapshot(primary)) {
    persistAdoptionSnapshot(db.export(), true)
    dirty = false
  }
}

/** Test-only failure injection for the final atomic replace operation. */
export function setAdoptionIndexSnapshotReplaceForTest(replace: SnapshotReplace | null): void {
  if (process.env.NODE_ENV !== "test") return
  snapshotReplaceForTest = replace
}

/** Test-only durability probe for distinguishing debounced and explicit saves. */
export function setAdoptionIndexSnapshotFsyncForTest(fsync: SnapshotFsync | null): void {
  if (process.env.NODE_ENV !== "test") return
  snapshotFsyncForTest = fsync
}

function saveRetryDelay(attempt: number): number {
  return Math.min(SAVE_RETRY_INITIAL_MS * 2 ** Math.max(0, attempt - 1), SAVE_RETRY_MAX_MS)
}

function warnSaveFailure(message: string, error: unknown): void {
  const now = Date.now()
  if (lastSaveFailureLogAt !== 0 && now - lastSaveFailureLogAt < SAVE_FAILURE_LOG_INTERVAL_MS)
    return
  lastSaveFailureLogAt = now
  console.warn(message, error)
}

function armSaveTimer(delay: number): void {
  saveTimer = setTimeout(() => {
    saveTimer = null
    if (!db || (!dirty && !durabilityRepairPending)) return
    try {
      if (durabilityRepairPending) {
        if (dirty) persistDirtyAdoptionIndex(true)
        else persistAdoptionSnapshot(db.export(), true)
        ensureDurablePrimarySnapshot()
        durabilityRepairPending = false
      } else {
        persistDirtyAdoptionIndex(false)
      }
      saveRetryAttempt = 0
      lastSaveFailureLogAt = 0
    } catch (error) {
      saveRetryAttempt = Math.min(saveRetryAttempt + 1, 16)
      warnSaveFailure("[AdoptionIndex] save failed; retry scheduled:", error)
      armSaveTimer(saveRetryDelay(saveRetryAttempt))
    }
  }, delay)
  if (typeof saveTimer.unref === "function") saveTimer.unref()
}

function scheduleSave(): void {
  if (!db) return
  dirty = true
  needsVacuum = true
  if (saveRetryAttempt > 0) {
    if (!saveTimer) armSaveTimer(saveRetryDelay(saveRetryAttempt))
    return
  }
  if (saveTimer) clearTimeout(saveTimer)
  armSaveTimer(SAVE_DEBOUNCE_MS)
}

// ─────────────────────────────────────────────────────────
// Types
// ─────────────────────────────────────────────────────────

export interface GenIndexRow {
  event_id: string
  file_path: string
  /** Tool that produced this generation ("write_file" | "edit_file" | "execute"); null on legacy rows. */
  tool: string | null
  content_fingerprint: string | null
  shard_file: string
  shard_offset: number
  line_hashes: Uint8Array | null
  old_line_hashes: Uint8Array | null
  /** gzip(JSON string[]) of net generated lines, local-only for trace/debug UI. */
  generated_lines_blob: Uint8Array | null
  created_at: number
  measured: number
  /** JSON-encoded string[] of skill names active at gen time, or null. */
  used_skills: string | null
  /** JSON-encoded source map keyed by used_skills entries, or null. */
  skill_source: string | null
  thread_id: string | null
  trace_id: string | null
  model_id: string | null
  model_name: string | null
  /** Harness Board project this generation belongs to (project-mode only), or null. */
  harness_project_id: string | null
  harness_feature_slug: string | null
  /** Harness Board stage name (group-label) current at gen time (project-mode only), or null. */
  harness_node_name: string | null
  /** Stage status (the group-label node's status) current at gen time, or null. */
  harness_node_status: string | null
  /** Adapter plugin bound to the project at gen time, so adoption can be sliced by plugin version. */
  harness_adapter_name: string | null
  harness_adapter_version: string | null
  /** Generation-time unit attribution; preserved through later commit/push measurement. */
  harness_deploy_unit_id?: string | null
  /** JSON array of feature-bound units, not a per-unit allocation. */
  harness_deploy_unit_ids?: string | null
  observability_schema_version: number | null
  trace_kind: string | null
  execution_mode: string | null
  root_trace_id: string | null
  root_thread_id: string | null
  parent_trace_id: string | null
  parent_thread_id: string | null
  parent_span_id: string | null
  link_type: string | null
  subagent_kind: string | null
  subagent_run_id: string | null
  subagent_thread_id: string | null
  handoff_action: string | null
  handoff_source_agent: string | null
  handoff_target_agent: string | null
  coordinator_worker_id: string | null
  coordinator_worker_turn: number | null
  coordinator_worker_role: string | null
  coordinator_worker_workload: string | null
  workflow_run_id: string | null
  workflow_agent_index: number | null
  workflow_phase: string | null
  workflow_agent_label: string | null
  /**
   * Added-line share of this generation, `generated / (generated + deleted)`.
   * Persisted raw (not just the derived label) so the bucketing threshold can
   * be re-tuned later without re-collecting. Null on rows written before the
   * column existed, and on generations that touched no lines.
   */
  new_ratio: number | null
  /** "new" | "legacy", derived from `new_ratio`. Null on pre-migration rows. */
  change_kind: string | null
}

export interface AdoptLineDetailsRow {
  commit_sha: string
  gen_event_id: string
  file_path: string | null
  rel_path: string | null
  details_blob: Uint8Array
  measured_at: number
}

export type AdoptLineDetailsInput = Omit<AdoptLineDetailsRow, "gen_event_id"> & {
  origin?: { commonDir: string; root: string; adoptId: string; fileId: string; time: number }
}

export interface TransferCandidate {
  commit_sha: string
  gen_event_id: string
  adopt_id: string
  file_id: string
}

export interface OwnershipChanges {
  transferProbe: boolean
  detailsLimits: AdoptLineDetailsLimits
  revisions: { original: string; event: EventOutboxInput }[]
  events: EventOutboxInput[]
  details: { genId: string; previous?: Uint8Array; row: AdoptLineDetailsInput }[]
}

export function hasTransferSources(common: string): boolean {
  return !!db?.exec("SELECT 1 FROM adopt_line_details WHERE common_dir=? LIMIT 1", [common]).length
}

// Probe using only the indexed metadata before reading any code or running Git.
export function findTransferFiles(
  common: string,
  root: string,
  paths: string[],
  since: number,
  through: number
): Set<string> {
  const found = new Set<string>()
  if (!db) return found
  for (let start = 0; start < paths.length; start += 128) {
    const batch = paths.slice(start, start + 128)
    const rows = db.exec(
      `SELECT DISTINCT rel_path FROM adopt_line_details
      WHERE common_dir=? AND source_root<>? AND commit_ms BETWEEN ? AND ?
      AND rel_path IN (${batch.map(() => "?").join(",")})`,
      [common, root, since, through, ...batch]
    )[0]
    for (const [path] of rows?.values ?? []) {
      found.add(String(path))
      if (found.size >= 256) return found
    }
  }
  return found
}

export function hasMeasuredCommitFile(sha: string, path: string): boolean {
  return !!db?.exec("SELECT 1 FROM adopt_line_details WHERE commit_sha=? AND rel_path=? LIMIT 1", [
    sha,
    path
  ]).length
}

export function getTransferCandidates(
  common: string,
  root: string,
  path: string,
  since: number,
  through: number
): TransferCandidate[] {
  if (!db) return []
  const args = [common, path, root, since, through]
  const where = "common_dir=? AND rel_path=? AND source_root<>? AND commit_ms BETWEEN ? AND ?"
  // Over-budget/ambiguous paths must never be matched against a truncated set.
  const stmt = db.prepare(
    `SELECT commit_sha,gen_event_id,adopt_id,file_id,length(details_blob) AS size
       FROM adopt_line_details WHERE ${where} LIMIT 33`,
    args
  )
  const result: TransferCandidate[] = []
  let bytes = 0
  try {
    while (stmt.step()) {
      const row = stmt.getAsObject()
      bytes += Number(row.size)
      if (result.length >= 32 || bytes > 1024 * 1024) return []
      result.push(row as unknown as TransferCandidate)
    }
  } finally {
    stmt.free()
  }
  return result
}

export interface AdoptionPushReceipt extends GitRemoteInfo {
  pushedAt: string
  pushOperationId: string
}

export function rememberAdoptionPush(shas: string[], receipt: AdoptionPushReceipt): void {
  if (!db || !shas.length) return
  const {
    remoteUrl,
    repositoryName,
    repositoryFullName,
    repositoryHost,
    repositoryWebUrl,
    commitUrlTemplate,
    pushedAt,
    pushOperationId
  } = receipt
  db.run("INSERT OR REPLACE INTO adoption_push_operations VALUES (?,?,?)", [
    pushOperationId,
    JSON.stringify({
      remoteUrl,
      repositoryName,
      repositoryFullName,
      repositoryHost,
      repositoryWebUrl,
      commitUrlTemplate,
      pushedAt,
      pushOperationId
    }),
    Date.now()
  ])
  const stmt = db.prepare("INSERT OR REPLACE INTO adoption_push_receipts VALUES (?,?)")
  try {
    for (const sha of shas) stmt.run([sha, pushOperationId])
  } finally {
    stmt.free()
  }
  scheduleSave()
}

export function getAdoptionPush(sha: string): Record<string, unknown> | undefined {
  const value = db?.exec(
    `SELECT properties FROM adoption_push_receipts r
    JOIN adoption_push_operations o ON o.id=r.operation WHERE r.sha=?`,
    [sha]
  )[0]?.values[0]?.[0]
  if (typeof value !== "string") return undefined
  const receipt: AdoptionPushReceipt = JSON.parse(value)
  const commitUrl = buildGitCommitUrl(receipt, sha)
  return { ...receipt, pushed: true, ...(commitUrl ? { commitUrl } : {}) }
}

export interface AdoptLineDetailsLimits {
  maxRows: number
  maxBytes: number
}

function readBlobStats(sql: string): { count: number; bytes: number } | null {
  if (!db) return null
  let stmt: ReturnType<SqlJsDatabase["prepare"]> | null = null
  try {
    stmt = db.prepare(sql)
    if (!stmt.step()) return { count: 0, bytes: 0 }
    const row = stmt.getAsObject() as unknown as { count: number; bytes: number }
    return {
      count: Number(row.count) || 0,
      bytes: Number(row.bytes) || 0
    }
  } catch (e) {
    console.warn("[AdoptionIndex] readBlobStats failed:", e)
    return null
  } finally {
    stmt?.free()
  }
}

export type EventOutboxStatus = "pending" | "sending" | "retry" | "delivered" | "dead_letter"

export interface EventOutboxInput {
  /** Stable top-level CoworkEvent.eventId. Retries MUST reuse this id. */
  eventId: string
  eventName: string
  payloadJson: string
  createdAt: number
}

export interface EventOutboxRow {
  event_id: string
  event_name: string
  payload_json: string
  status: EventOutboxStatus
  attempts: number
  next_attempt_at: number
  last_error: string | null
  created_at: number
  updated_at: number
  delivered_at: number | null
}

export interface MarkOutboxFailureOptions {
  /** Increment attempts for a report that actually reached the reporter. */
  consumeAttempt?: boolean
  /** Ignore stale completions unless this process still owns the sending claim. */
  requireSending?: boolean
}

export type CommitJobStatus = "pending" | "processing" | "completed"

export interface CommitJobInput {
  jobId: string
  repoPath: string
  commitSha: string
  commitTimeMs?: number
  createdAt: number
}

export interface CommitJobRow {
  job_id: string
  repo_path: string
  commit_sha: string
  commit_time_ms: number | null
  status: CommitJobStatus
  attempts: number
  next_attempt_at: number
  last_error: string | null
  created_at: number
  updated_at: number
  completed_at: number | null
  empty_transfer_probe: number | null
}

export interface AdoptionMeasurementWrite {
  genEventId: string
  /** Absent when a generation has no net-new baseline and needs no cloud event. */
  outboxEvent?: EventOutboxInput
  /** Local-only per-line detail persisted atomically with the terminal measurement. */
  details?: AdoptLineDetailsInput | null
  /** Optional storage bounds applied before the transaction is flushed to disk. */
  detailsLimits?: AdoptLineDetailsLimits
}

/** A per-file rollup event (`code_commit_file`) derived from several measurement writes. */
export interface AdoptionFileEventWrite {
  /**
   * Every generation the rollup was computed from. The event is enqueued only
   * when all of them close in the same transaction; otherwise the transaction
   * fails so the job re-measures without the generations measured elsewhere.
   */
  genEventIds: string[]
  outboxEvent: EventOutboxInput
}

export interface AdoptionMeasurementCommitResult {
  success: boolean
  measuredCount: number
  enqueuedCount: number
}

// ─────────────────────────────────────────────────────────
// Lifecycle
// ─────────────────────────────────────────────────────────

class CorruptAdoptionSnapshotError extends Error {}

function isAdoptionSnapshotCorrupt(error: unknown): boolean {
  // sql.js reports SQLite errors by message, without a numeric result code.
  return (
    error instanceof CorruptAdoptionSnapshotError ||
    (error instanceof Error &&
      /^(?:file is not a database$|database disk image is malformed$|malformed database schema\b)/.test(
        error.message
      ))
  )
}

function openAdoptionDatabase(
  SQL: Awaited<ReturnType<typeof initSqlJs>>,
  snapshot?: Buffer
): { database: SqlJsDatabase; changed: boolean } {
  if (snapshot && !snapshot.subarray(0, SQLITE_FILE_HEADER.length).equals(SQLITE_FILE_HEADER)) {
    throw new CorruptAdoptionSnapshotError("invalid SQLite header")
  }
  const db = new SQL.Database(snapshot)
  try {
    if (snapshot) {
      // SQLite can zero-fill a short final page and still report quick_check = ok.
      const [pageSize, pageCount] = db.exec("PRAGMA page_size; PRAGMA page_count")
      const expectedBytes = Number(pageSize.values[0][0]) * Number(pageCount.values[0][0])
      if (snapshot.length < expectedBytes) {
        throw new CorruptAdoptionSnapshotError("truncated SQLite snapshot")
      }
    }

    // Legacy snapshots can have a valid header but damaged data pages. Check
    // them once on upgrade, without scanning a healthy index on every launch.
    const unversioned = db.exec("PRAGMA user_version")[0]?.values[0]?.[0] === 0
    const initialSchemaVersion = db.exec("PRAGMA schema_version")[0].values[0][0]
    if (unversioned) {
      const result = db.exec("PRAGMA quick_check(1)")[0]?.values[0]?.[0]
      if (result !== "ok") throw new CorruptAdoptionSnapshotError(`SQLite quick_check: ${result}`)
      db.run("PRAGMA user_version = 1")
    }

    db.run(`
      CREATE TABLE IF NOT EXISTS gen_events (
        event_id TEXT PRIMARY KEY,
        file_path TEXT NOT NULL,
        tool TEXT,
        content_fingerprint TEXT,
        shard_file TEXT NOT NULL,
        shard_offset INTEGER NOT NULL,
        line_hashes BLOB,
        old_line_hashes BLOB,
        generated_lines_blob BLOB,
        created_at INTEGER NOT NULL,
        measured INTEGER NOT NULL DEFAULT 0,
        used_skills TEXT,
        skill_source TEXT,
        thread_id TEXT,
        trace_id TEXT,
        model_id TEXT,
        model_name TEXT,
        harness_project_id TEXT,
        harness_feature_slug TEXT,
        harness_node_name TEXT,
        harness_node_status TEXT,
        harness_adapter_name TEXT,
        harness_adapter_version TEXT,
        harness_deploy_unit_id TEXT,
        harness_deploy_unit_ids TEXT,
        observability_schema_version INTEGER,
        trace_kind TEXT,
        execution_mode TEXT,
        root_trace_id TEXT,
        root_thread_id TEXT,
        parent_trace_id TEXT,
        parent_thread_id TEXT,
        parent_span_id TEXT,
        link_type TEXT,
        subagent_kind TEXT,
        subagent_run_id TEXT,
        subagent_thread_id TEXT,
        handoff_action TEXT,
        handoff_source_agent TEXT,
        handoff_target_agent TEXT,
        coordinator_worker_id TEXT,
        coordinator_worker_turn INTEGER,
        coordinator_worker_role TEXT,
        coordinator_worker_workload TEXT,
        workflow_run_id TEXT,
        workflow_agent_index INTEGER,
        workflow_phase TEXT,
        workflow_agent_label TEXT,
        new_ratio REAL,
        change_kind TEXT
      )
    `)

    db.run(`
      CREATE TABLE IF NOT EXISTS adopt_line_details (
        commit_sha TEXT NOT NULL,
        gen_event_id TEXT NOT NULL,
        file_path TEXT,
        rel_path TEXT,
        details_blob BLOB NOT NULL,
        measured_at INTEGER NOT NULL,
        PRIMARY KEY (commit_sha, gen_event_id)
      )
    `)

    db.run(
      "CREATE INDEX IF NOT EXISTS idx_adopt_commit_file ON adopt_line_details(commit_sha,rel_path)"
    )

    // Only linked-worktree measurements with provable added lines opt in.
    const detailColumns = new Set(
      db.exec("PRAGMA table_info(adopt_line_details)")[0].values.map((row) => row[1])
    )
    for (const column of [
      "common_dir TEXT",
      "source_root TEXT",
      "adopt_id TEXT",
      "file_id TEXT",
      "commit_ms INTEGER"
    ]) {
      if (!detailColumns.has(column.split(" ")[0]))
        db.run(`ALTER TABLE adopt_line_details ADD COLUMN ${column}`)
    }
    db.run(
      "CREATE INDEX IF NOT EXISTS idx_transfer_candidates ON adopt_line_details(common_dir, rel_path, commit_ms) WHERE common_dir IS NOT NULL"
    )
    db.run(
      "CREATE TABLE IF NOT EXISTS adoption_push_operations (id TEXT PRIMARY KEY, properties TEXT NOT NULL, created_at INTEGER NOT NULL)"
    )
    db.run(
      "CREATE TABLE IF NOT EXISTS adoption_push_receipts (sha TEXT PRIMARY KEY, operation TEXT NOT NULL)"
    )
    db.run(
      "CREATE INDEX IF NOT EXISTS idx_push_receipt_operation ON adoption_push_receipts(operation)"
    )

    const genColumns = new Set(
      db.exec("PRAGMA table_info(gen_events)")[0].values.map((row) => String(row[1]).toLowerCase())
    )
    for (const col of [
      "tool TEXT",
      "used_skills TEXT",
      "skill_source TEXT",
      "thread_id TEXT",
      "trace_id TEXT",
      "model_id TEXT",
      "model_name TEXT",
      "old_line_hashes BLOB",
      "generated_lines_blob BLOB",
      "harness_project_id TEXT",
      "harness_feature_slug TEXT",
      "harness_node_name TEXT",
      "harness_node_status TEXT",
      "harness_adapter_name TEXT",
      "harness_adapter_version TEXT",
      "harness_deploy_unit_id TEXT",
      "harness_deploy_unit_ids TEXT",
      "observability_schema_version INTEGER",
      "trace_kind TEXT",
      "execution_mode TEXT",
      "root_trace_id TEXT",
      "root_thread_id TEXT",
      "parent_trace_id TEXT",
      "parent_thread_id TEXT",
      "parent_span_id TEXT",
      "link_type TEXT",
      "subagent_kind TEXT",
      "subagent_run_id TEXT",
      "subagent_thread_id TEXT",
      "handoff_action TEXT",
      "handoff_source_agent TEXT",
      "handoff_target_agent TEXT",
      "coordinator_worker_id TEXT",
      "coordinator_worker_turn INTEGER",
      "coordinator_worker_role TEXT",
      "coordinator_worker_workload TEXT",
      "workflow_run_id TEXT",
      "workflow_agent_index INTEGER",
      "workflow_phase TEXT",
      "workflow_agent_label TEXT",
      "new_ratio REAL",
      "change_kind TEXT"
    ]) {
      if (!genColumns.has(col.split(" ")[0])) db.run(`ALTER TABLE gen_events ADD COLUMN ${col}`)
    }

    // Historical code-gen rows pre-date coordinator/workflow telemetry. Because
    // those modes were not emitted in that history, rows with an existing trace_id
    // can be safely normalized as root/normal for commit-time code_adopt events.
    db.run(
      `UPDATE gen_events
          SET observability_schema_version = COALESCE(observability_schema_version, ?),
              trace_kind = COALESCE(trace_kind, 'root'),
              execution_mode = COALESCE(execution_mode, 'normal'),
              root_trace_id = COALESCE(root_trace_id, trace_id),
              root_thread_id = COALESCE(root_thread_id, thread_id)
        WHERE trace_id IS NOT NULL
          AND (observability_schema_version IS NULL
            OR trace_kind IS NULL
            OR execution_mode IS NULL
            OR root_trace_id IS NULL
            OR (root_thread_id IS NULL AND thread_id IS NOT NULL))`,
      [TRACE_OBSERVABILITY_SCHEMA_VERSION]
    )

    db.run(
      `CREATE INDEX IF NOT EXISTS idx_gen_file_pending
       ON gen_events(file_path, measured, created_at DESC)`
    )
    db.run(`CREATE INDEX IF NOT EXISTS idx_gen_created_at ON gen_events(created_at)`)
    db.run(
      `CREATE INDEX IF NOT EXISTS idx_adopt_line_details_measured_at ON adopt_line_details(measured_at)`
    )

    // Transactional outbox for durable adoption telemetry (terminal adoption
    // events plus separately reported test-code generations). The complete
    // CoworkEvent payload is stored once so every retry reuses the
    // server-idempotent top-level eventId instead of rebuilding a new envelope.
    db.run(`
      CREATE TABLE IF NOT EXISTS event_outbox (
        event_id TEXT PRIMARY KEY,
        event_name TEXT NOT NULL,
        payload_json TEXT NOT NULL,
        status TEXT NOT NULL DEFAULT 'pending',
        attempts INTEGER NOT NULL DEFAULT 0,
        next_attempt_at INTEGER NOT NULL DEFAULT 0,
        last_error TEXT,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL,
        delivered_at INTEGER
      )
    `)
    db.run(
      `CREATE INDEX IF NOT EXISTS idx_event_outbox_due
         ON event_outbox(status, next_attempt_at, created_at)`
    )

    // Only unresolved Git checks use this table. Store the original bounded
    // baseline and immutable envelope(s), without exporting a second DB image.
    db.run(`CREATE TABLE IF NOT EXISTS pending_gen_repos (
      id TEXT PRIMARY KEY, file_path TEXT NOT NULL, created_at INTEGER NOT NULL,
      next_check_at INTEGER NOT NULL, generation BLOB NOT NULL, generated_lines_blob BLOB
    )`)
    db.run(
      "CREATE INDEX IF NOT EXISTS idx_pending_gen_repo_due ON pending_gen_repos(next_check_at)"
    )
    db.run(
      "CREATE INDEX IF NOT EXISTS idx_pending_gen_repo_file ON pending_gen_repos(file_path, created_at)"
    )

    // Keep enforcement on every write independent of the size of a Git outage
    // backlog. SQLite also rolls back the byte counter if promotion fails.
    db.run(`CREATE TABLE IF NOT EXISTS pending_gen_source_budget (
              id INTEGER PRIMARY KEY CHECK (id = 1), bytes INTEGER NOT NULL);
            INSERT INTO pending_gen_source_budget
              SELECT 1, (SELECT COALESCE(SUM(length(generated_lines_blob)),0) FROM pending_gen_repos)
              WHERE NOT EXISTS (SELECT 1 FROM pending_gen_source_budget);
            CREATE TRIGGER IF NOT EXISTS pending_source_insert AFTER INSERT ON pending_gen_repos
              WHEN NEW.generated_lines_blob IS NOT NULL BEGIN
                UPDATE pending_gen_source_budget SET bytes = bytes + length(NEW.generated_lines_blob);
              END;
            CREATE TRIGGER IF NOT EXISTS pending_source_delete AFTER DELETE ON pending_gen_repos
              WHEN OLD.generated_lines_blob IS NOT NULL BEGIN
                UPDATE pending_gen_source_budget SET bytes = bytes - length(OLD.generated_lines_blob);
              END;
            CREATE TRIGGER IF NOT EXISTS pending_source_update AFTER UPDATE OF generated_lines_blob ON pending_gen_repos
              BEGIN
                UPDATE pending_gen_source_budget SET bytes = bytes - COALESCE(length(OLD.generated_lines_blob),0)
                                                           + COALESCE(length(NEW.generated_lines_blob),0);
              END;`)
    db.run(
      "CREATE INDEX IF NOT EXISTS idx_pending_gen_source_age ON pending_gen_repos(created_at,id) WHERE generated_lines_blob IS NOT NULL"
    )

    // Durable commit measurement queue. repo_path + commit_sha is enough to
    // reconstruct the committed blobs after restart, so large snapshots never
    // need to be copied into this sqlite file.
    db.run(`
      CREATE TABLE IF NOT EXISTS commit_jobs (
        job_id TEXT PRIMARY KEY,
        repo_path TEXT NOT NULL,
        commit_sha TEXT NOT NULL,
        commit_time_ms INTEGER,
        status TEXT NOT NULL DEFAULT 'pending',
        attempts INTEGER NOT NULL DEFAULT 0,
        next_attempt_at INTEGER NOT NULL DEFAULT 0,
        last_error TEXT,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL,
        completed_at INTEGER,
        UNIQUE(repo_path, commit_sha)
      )
    `)
    if (
      !db
        .exec("PRAGMA table_info(commit_jobs)")[0]
        .values.some((row) => row[1] === "empty_transfer_probe")
    ) {
      db.run("ALTER TABLE commit_jobs ADD COLUMN empty_transfer_probe INTEGER")
    }
    db.run(
      `CREATE INDEX IF NOT EXISTS idx_commit_jobs_due
         ON commit_jobs(status, next_attempt_at, created_at)`
    )

    // Sticky per-thread active skills for code-generation attribution. Lives
    // here rather than in memory alone because a thread routinely spans an app
    // restart (work stops for the night, resumes the next morning): with an
    // in-memory-only set, every generation between the restart and the next
    // SKILL.md read lost its skill attribution and was misfiled as vibecoding.
    // See proposal-window.ts for the supersede/merge policy this table stores.
    db.run(`
      CREATE TABLE IF NOT EXISTS thread_active_skills (
        thread_id TEXT PRIMARY KEY,
        skills_json TEXT NOT NULL,
        skill_source_json TEXT NOT NULL,
        updated_at INTEGER NOT NULL
      )
    `)
    db.run(
      `CREATE INDEX IF NOT EXISTS idx_thread_active_skills_updated_at
         ON thread_active_skills(updated_at)`
    )

    // SQLite counts schema and row changes separately. A healthy index with no backfill
    // needs neither a new snapshot nor a replacement of the existing primary at startup.
    const changed = !snapshot || unversioned ||
      initialSchemaVersion !== db.exec("PRAGMA schema_version")[0].values[0][0] ||
      db.exec("SELECT total_changes()")[0].values[0][0] !== 0
    return { database: db, changed }
  } catch (error) {
    db.close()
    throw error
  }
}

// A newly installed profile has nothing to recover. Keep reads empty until the first
// actual write, then have every writer join the same initialization.
export async function initializeAdoptionIndex(deferMissing = false): Promise<boolean> {
  if (db) return true
  if (deferred) return deferMissing || (await prepareDeferredAdoptionIndex()) === true
  if (deferMissing && !statSync(getAdoptionIndexPath(), { throwIfNoEntry: false })) {
    deferred = { skills: new Map(), failures: 0, retryAt: 0, nextWarningAt: 0, evictedSkillRows: 0 }
    return true
  }
  return openAdoptionIndex()
}

function trimUnavailableSkillRows(state: DeferredAdoptionIndex): void {
  if (state.skills.size <= MAX_DEFERRED_SKILL_THREADS) return
  if (!state.evictedSkillRows) {
    console.warn("[AdoptionIndex] storage unavailable; oldest pending thread skills will be lost", {
      retainedThreads: MAX_DEFERRED_SKILL_THREADS
    })
  }
  for (const threadId of state.skills.keys()) {
    state.skills.delete(threadId)
    state.evictedSkillRows++
    if (state.skills.size <= MAX_DEFERRED_SKILL_THREADS) break
  }
}

export function prepareDeferredAdoptionIndex(forceRetry = false): Promise<boolean> | undefined {
  const state = deferred
  if (!state) return
  if (state.opening) return state.opening
  if (!forceRetry && state.failures > 1 && Date.now() < state.retryAt) {
    return unavailableDuringBackoff
  }
  state.opening = openAdoptionIndex(state).then((opened) => {
    if (opened) {
      if (state.evictedSkillRows) {
        console.warn("[AdoptionIndex] recovered after dropping pending thread skill rows", {
          dropped: state.evictedSkillRows,
          replayed: state.skills.size
        })
      }
      state.skills.clear()
    } else if (deferred === state) {
      state.failures = Math.min(16, state.failures + 1)
      // Allow a transient failure to recover on the very next write.
      if (state.failures > 1) state.retryAt = Date.now() + saveRetryDelay(state.failures - 1)
      trimUnavailableSkillRows(state)
    }
    return opened
  }).finally(() => {
    state.opening = undefined
  })
  return state.opening
}

export function pendingAdoptionIndexOpen(): Promise<boolean> | undefined {
  return deferred?.opening
}

export async function settleDeferredAdoptionWrites(): Promise<void> {
  await pendingAdoptionIndexOpen()
  if (deferred?.failures && deferred.skills.size) await prepareDeferredAdoptionIndex(true)
}

async function openAdoptionIndex(state?: DeferredAdoptionIndex): Promise<boolean> {
  let paths: AdoptionSnapshotPaths | undefined
  try {
    paths = getAdoptionSnapshotPaths()
    const dbPath = paths.primary
    const { default: initSqlJs } = await import("sql.js")
    const SQL = await initSqlJs()
    if (state && deferred !== state) return false
    if (db) return true
    mkdirSync(dirname(dbPath), { recursive: true })
    cleanupAdoptionSnapshotTemps(paths)

    let backupPath: string | undefined
    const initialIdentity = statSync(dbPath, { throwIfNoEntry: false })
    if (initialIdentity) {
      const snapshot = readFileSync(dbPath)
      try {
        const opened = openAdoptionDatabase(SQL, snapshot)
        db = opened.database
        // Bind the image to its identity before the read. An external replacement
        // during startup must be detected at the next durability boundary.
        primarySnapshotIdentity = initialIdentity
        // A previous process may have completed a debounced replacement without an fsync.
        primaryNeedsFsync = true
        if (opened.changed) scheduleSave()
      } catch (error) {
        if (!isAdoptionSnapshotCorrupt(error)) throw error
        if (!sameSnapshotIdentity(initialIdentity, snapshotIdentity(dbPath))) throw error
        backupPath = `${dbPath}.corrupt.${Date.now()}-${randomUUID()}`
        renameSync(dbPath, backupPath)
        console.warn(`[AdoptionIndex] archived corrupt index at ${backupPath}`, error)
      }
    }

    if (!db) {
      db = openAdoptionDatabase(SQL).database
      if (backupPath) {
        persistAdoptionSnapshot(db.export(), true)
        console.log("[AdoptionIndex] rebuilt index at", dbPath)
      } else {
        scheduleSave()
      }
    }
    if (state) {
      for (const [threadId, row] of state.skills) {
        upsertThreadActiveSkills(threadId, row.skills, row.skillSource)
      }
      deferred = undefined
    }
    console.log("[AdoptionIndex] initialized at", dbPath)
    return true
  } catch (e) {
    if (state && deferred !== state) return false
    const now = Date.now()
    if (!state || now >= state.nextWarningAt) {
      console.warn("[AdoptionIndex] init failed (tracker will degrade gracefully):", e)
      if (state) state.nextWarningAt = now + SAVE_FAILURE_LOG_INTERVAL_MS
    }
    if (saveTimer) {
      clearTimeout(saveTimer)
      saveTimer = null
    }
    try {
      db?.close()
    } catch {
      // Best effort after a partially initialized sql.js database.
    }
    db = null
    dirty = false
    primarySnapshotIdentity = null
    primaryNeedsFsync = false
    durabilityRepairPending = false
    saveRetryAttempt = 0
    lastSaveFailureLogAt = 0
    cleanupAdoptionSnapshotTemps(paths)
    return false
  }
}

function flushAdoptionIndexInternal(retryOnFailure: boolean): boolean {
  if (saveTimer) {
    clearTimeout(saveTimer)
    saveTimer = null
  }
  if (db) {
    try {
      if (dirty) persistDirtyAdoptionIndex(true)
      ensureDurablePrimarySnapshot()
      durabilityRepairPending = false
      saveRetryAttempt = 0
      lastSaveFailureLogAt = 0
      return true
    } catch (e) {
      warnSaveFailure("[AdoptionIndex] flush failed:", e)
      durabilityRepairPending = true
      if (retryOnFailure && !saveTimer) {
        saveRetryAttempt = Math.min(saveRetryAttempt + 1, 16)
        armSaveTimer(saveRetryDelay(saveRetryAttempt))
      }
      return false
    }
  }
  return deferred !== undefined && !deferred.opening && !deferred.failures
}

export function flushAdoptionIndex(): boolean {
  return flushAdoptionIndexInternal(true)
}

export function closeAdoptionIndex(): boolean {
  const hadDatabase = db !== null || deferred?.opening !== undefined || Boolean(deferred?.failures)
  const flushed = flushAdoptionIndexInternal(false)
  deferred = undefined
  if (hadDatabase && !flushed) {
    console.warn("[AdoptionIndex] closing without a verified durable primary snapshot")
  }
  if (db) {
    db.close()
    db = null
  }
  dirty = false
  primarySnapshotIdentity = null
  primaryNeedsFsync = false
  durabilityRepairPending = false
  saveRetryAttempt = 0
  lastSaveFailureLogAt = 0
  needsVacuum = true
  cleanupAdoptionSnapshotTemps()
  return !hadDatabase || flushed
}

// ─────────────────────────────────────────────────────────
// Queries (all guarded against uninitialised db)
// ─────────────────────────────────────────────────────────

/**
 * Insert a generation baseline into the authoritative measurement index.
 *
 * The boolean result is intentionally fail-closed for cloud `code_gen`
 * reporting: callers must not publish a generation that cannot later be
 * resolved at commit time.
 */
export function insertGenEvent(row: GenIndexRow): boolean {
  if (!db) return false
  try {
    db.run(
      `INSERT OR REPLACE INTO gen_events
       (event_id, file_path, tool, content_fingerprint, shard_file, shard_offset, line_hashes, old_line_hashes,
        generated_lines_blob, created_at, measured,
        used_skills, skill_source, thread_id, trace_id, model_id, model_name,
        harness_project_id, harness_feature_slug, harness_node_name, harness_node_status, harness_adapter_name, harness_adapter_version,
        harness_deploy_unit_id, harness_deploy_unit_ids,
        observability_schema_version, trace_kind, execution_mode, root_trace_id, root_thread_id,
        parent_trace_id, parent_thread_id, parent_span_id, link_type, subagent_kind, subagent_run_id,
        subagent_thread_id, handoff_action, handoff_source_agent, handoff_target_agent,
        coordinator_worker_id, coordinator_worker_turn, coordinator_worker_role, coordinator_worker_workload,
        workflow_run_id, workflow_agent_index, workflow_phase, workflow_agent_label,
        new_ratio, change_kind)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        row.event_id,
        row.file_path,
        row.tool,
        row.content_fingerprint,
        row.shard_file,
        row.shard_offset,
        row.line_hashes ?? null,
        row.old_line_hashes ?? null,
        row.generated_lines_blob ?? null,
        row.created_at,
        row.measured,
        row.used_skills,
        row.skill_source,
        row.thread_id,
        row.trace_id,
        row.model_id,
        row.model_name,
        row.harness_project_id,
        row.harness_feature_slug,
        row.harness_node_name,
        row.harness_node_status,
        row.harness_adapter_name,
        row.harness_adapter_version,
        row.harness_deploy_unit_id ?? null,
        row.harness_deploy_unit_ids ?? null,
        row.observability_schema_version,
        row.trace_kind,
        row.execution_mode,
        row.root_trace_id,
        row.root_thread_id,
        row.parent_trace_id,
        row.parent_thread_id,
        row.parent_span_id,
        row.link_type,
        row.subagent_kind,
        row.subagent_run_id,
        row.subagent_thread_id,
        row.handoff_action,
        row.handoff_source_agent,
        row.handoff_target_agent,
        row.coordinator_worker_id,
        row.coordinator_worker_turn,
        row.coordinator_worker_role,
        row.coordinator_worker_workload,
        row.workflow_run_id,
        row.workflow_agent_index,
        row.workflow_phase,
        row.workflow_agent_label,
        row.new_ratio ?? null,
        row.change_kind ?? null
      ]
    )
    scheduleSave()
    return true
  } catch (e) {
    console.warn("[AdoptionIndex] insertGenEvent failed:", e)
    return false
  }
}

/**
 * Find all unmeasured gen events for a file within the retention window,
 * newest first. Returns an empty array when none exists.
 *
 * `maxCreatedAt` (optional) is an inclusive upper bound on the generation time.
 * Commit-driven measurement passes the commit's creation time here so a
 * generation that happened *after* the commit (e.g. the next turn editing the
 * same file before it is committed again) is never attributed to that commit.
 * Without it, an out-of-order re-measure of an old commit — notably the commit
 * reconciler / hook sync running long after the commit — would vacuum unrelated
 * later generations into the old commit, inflating its generated-line
 * denominator and consuming gens the real commit should have claimed.
 */
export function findPendingGensForFile(
  filePath: string,
  minCreatedAt: number,
  maxCreatedAt?: number
): GenIndexRow[] {
  if (!db) return []
  const hasMax = typeof maxCreatedAt === "number" && Number.isFinite(maxCreatedAt)
  const stmt = db.prepare(
    `SELECT event_id, file_path, content_fingerprint, shard_file, shard_offset,
            line_hashes, old_line_hashes, generated_lines_blob, created_at, measured,
            used_skills, skill_source, thread_id, trace_id, model_id, model_name,
            harness_project_id, harness_feature_slug, harness_node_name, harness_node_status, harness_adapter_name, harness_adapter_version,
            harness_deploy_unit_id, harness_deploy_unit_ids,
            observability_schema_version, trace_kind, execution_mode, root_trace_id, root_thread_id,
            parent_trace_id, parent_thread_id, parent_span_id, link_type, subagent_kind, subagent_run_id,
            subagent_thread_id, handoff_action, handoff_source_agent, handoff_target_agent,
            coordinator_worker_id, coordinator_worker_turn, coordinator_worker_role, coordinator_worker_workload,
            workflow_run_id, workflow_agent_index, workflow_phase, workflow_agent_label,
            new_ratio, change_kind,
            tool
       FROM gen_events
      WHERE file_path = ? AND measured = 0 AND created_at >= ?${hasMax ? " AND created_at <= ?" : ""}
      ORDER BY created_at DESC`
  )
  stmt.bind(hasMax ? [filePath, minCreatedAt, maxCreatedAt as number] : [filePath, minCreatedAt])
  try {
    const rows: GenIndexRow[] = []
    while (stmt.step()) {
      rows.push(stmt.getAsObject() as unknown as GenIndexRow)
    }
    return rows
  } finally {
    stmt.free()
  }
}

/**
 * Fetch a single gen row by its `event_id` (primary key). Used by the local
 * line-level 溯源 reader to recover the stored per-line hashes + absolute file
 * path for a specific generation. Returns null when the row is absent (e.g.
 * already pruned by retention, oversize baselines that skip the index, or a gen
 * produced on another machine / by another user).
 */
export function getGenRowByEventId(eventId: string): GenIndexRow | null {
  if (!db || !eventId) return null
  const stmt = db.prepare(
    `SELECT event_id, file_path, content_fingerprint, shard_file, shard_offset,
            line_hashes, old_line_hashes, generated_lines_blob, created_at, measured,
            used_skills, skill_source, thread_id, trace_id, model_id, model_name,
            harness_project_id, harness_feature_slug, harness_node_name, harness_node_status, harness_adapter_name, harness_adapter_version,
            harness_deploy_unit_id, harness_deploy_unit_ids,
            observability_schema_version, trace_kind, execution_mode, root_trace_id, root_thread_id,
            parent_trace_id, parent_thread_id, parent_span_id, link_type, subagent_kind, subagent_run_id,
            subagent_thread_id, handoff_action, handoff_source_agent, handoff_target_agent,
            coordinator_worker_id, coordinator_worker_turn, coordinator_worker_role, coordinator_worker_workload,
            workflow_run_id, workflow_agent_index, workflow_phase, workflow_agent_label,
            new_ratio, change_kind,
            tool
       FROM gen_events
      WHERE event_id = ?`
  )
  stmt.bind([eventId])
  try {
    if (!stmt.step()) return null
    return stmt.getAsObject() as unknown as GenIndexRow
  } finally {
    stmt.free()
  }
}

/** A thread's persisted sticky active-skill set. */
export interface ThreadActiveSkillsRow {
  skills: string[]
  skillSource: string[]
}

function parseStringArray(value: unknown): string[] {
  if (typeof value !== "string" || !value) return []
  try {
    const parsed = JSON.parse(value) as unknown
    if (!Array.isArray(parsed)) return []
    return parsed.filter((entry): entry is string => typeof entry === "string" && entry.length > 0)
  } catch {
    return []
  }
}

/**
 * Persist a thread's active-skill set, replacing any prior row. Callers own the
 * supersede-vs-merge decision (see proposal-window.ts); this only stores it.
 */
export function upsertThreadActiveSkills(
  threadId: string,
  skills: string[],
  skillSource: string[]
): void {
  if (!threadId) return
  if (!db) {
    if (deferred) {
      // The streaming attribution API is synchronous. Coalesce updates while opening
      // and expose them to immediate reads, including cache evictions in the caller.
      deferred.skills.set(threadId, { skills: [...skills], skillSource: [...skillSource] })
      if (deferred.failures) trimUnavailableSkillRows(deferred)
      void prepareDeferredAdoptionIndex()
    }
    return
  }
  try {
    db.run(
      `INSERT OR REPLACE INTO thread_active_skills
         (thread_id, skills_json, skill_source_json, updated_at)
       VALUES (?, ?, ?, ?)`,
      [threadId, JSON.stringify(skills), JSON.stringify(skillSource), Date.now()]
    )
    scheduleSave()
  } catch (e) {
    console.warn("[AdoptionIndex] upsertThreadActiveSkills failed:", e)
  }
}

/** Read back a thread's persisted active-skill set, or null when it has none. */
export function getThreadActiveSkillsRow(threadId: string): ThreadActiveSkillsRow | null {
  if (!threadId) return null
  if (!db) {
    const row = deferred?.skills.get(threadId)
    return row?.skills.length ? { skills: [...row.skills], skillSource: [...row.skillSource] } : null
  }
  const stmt = db.prepare(
    `SELECT skills_json, skill_source_json FROM thread_active_skills WHERE thread_id = ?`
  )
  stmt.bind([threadId])
  try {
    if (!stmt.step()) return null
    const row = stmt.getAsObject() as { skills_json?: unknown; skill_source_json?: unknown }
    const skills = parseStringArray(row.skills_json)
    if (skills.length === 0) return null
    return { skills, skillSource: parseStringArray(row.skill_source_json) }
  } catch (e) {
    console.warn("[AdoptionIndex] getThreadActiveSkillsRow failed:", e)
    return null
  } finally {
    stmt.free()
  }
}

/** Retention for the sticky-skill table: drop rows untouched since `cutoff`. */
export function deleteThreadActiveSkillsOlderThan(cutoff: number): void {
  if (!db) return
  try {
    db.run(`DELETE FROM thread_active_skills WHERE updated_at < ?`, [cutoff])
    if (db.getRowsModified() > 0) scheduleSave()
  } catch (e) {
    console.warn("[AdoptionIndex] deleteThreadActiveSkillsOlderThan failed:", e)
  }
}

/**
 * Lightweight listing of all *pending* (unmeasured) generations within the
 * window: just `event_id` + `file_path`, no BLOBs. Used by the agent shell-op
 * handler (rm/mv) to find pending gens at/under a deleted-or-moved path without
 * loading every line-hash blob.
 */
export function listPendingGenPaths(
  minCreatedAt: number
): { event_id: string; file_path: string }[] {
  if (!db) return []
  const stmt = db.prepare(
    `SELECT event_id, file_path FROM gen_events WHERE measured = 0 AND created_at >= ?1
      UNION ALL SELECT id AS event_id, file_path FROM pending_gen_repos WHERE created_at >= ?1`
  )
  stmt.bind([minCreatedAt])
  try {
    const rows: { event_id: string; file_path: string }[] = []
    while (stmt.step()) {
      rows.push(stmt.getAsObject() as unknown as { event_id: string; file_path: string })
    }
    return rows
  } finally {
    stmt.free()
  }
}

/**
 * Rewrite a gen row's `file_path`. Used when an agent `mv` relocates a pending
 * generation before it is committed, so commit-time attribution (keyed by path)
 * finds it at its new home and still credits adoption.
 */
export function updateGenFilePath(eventId: string, newFilePath: string): void {
  if (!db) return
  try {
    db.run(`UPDATE gen_events SET file_path = ? WHERE event_id = ?`, [newFilePath, eventId])
    db.run("UPDATE pending_gen_repos SET file_path=? WHERE id=?", [newFilePath, eventId])
    scheduleSave()
  } catch (e) {
    console.warn("[AdoptionIndex] updateGenFilePath failed:", e)
  }
}

function insertAdoptLineDetailsRow(eventId: string, row: AdoptLineDetailsInput): void {
  if (!db) throw new Error("adoption index is not initialized")
  db.run(
    `INSERT OR REPLACE INTO adopt_line_details
     (commit_sha, gen_event_id, file_path, rel_path, details_blob, measured_at, common_dir, source_root, adopt_id, file_id, commit_ms)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    [
      row.commit_sha,
      eventId,
      row.file_path,
      row.rel_path,
      row.details_blob,
      row.measured_at,
      row.origin?.commonDir ?? null,
      row.origin?.root ?? null,
      row.origin?.adoptId ?? null,
      row.origin?.fileId ?? null,
      row.origin?.time ?? null
    ]
  )
}

/**
 * Atomically finish one generation measurement. When line details are
 * available they are stored in the same transaction that marks the generation
 * measured and clears its temporary source-text payload.
 */
export function finalizeGenMeasurement(
  eventId: string,
  details: AdoptLineDetailsInput | null = null,
  limits?: AdoptLineDetailsLimits
): boolean {
  if (!db || !eventId) return false
  try {
    db.run("BEGIN")
    if (details) insertAdoptLineDetailsRow(eventId, details)
    db.run(
      `UPDATE gen_events
          SET measured = 1,
              generated_lines_blob = NULL
        WHERE event_id = ?`,
      [eventId]
    )
    if (db.getRowsModified() === 0) {
      throw new Error(`generation not found: ${eventId}`)
    }
    db.run("COMMIT")
    if (details && limits) trimAdoptLineDetails(limits.maxRows, limits.maxBytes)
    scheduleSave()
    return true
  } catch (e) {
    try {
      db.run("ROLLBACK")
    } catch {
      // best effort
    }
    console.warn("[AdoptionIndex] finalizeGenMeasurement failed:", e)
    return false
  }
}

function insertOutboxEventUnsafe(event: EventOutboxInput): boolean {
  if (!db) throw new Error("adoption index is not initialized")
  db.run(
    `INSERT OR IGNORE INTO event_outbox
       (event_id, event_name, payload_json, status, attempts, next_attempt_at,
        last_error, created_at, updated_at, delivered_at)
     VALUES (?, ?, ?, 'pending', 0, 0, NULL, ?, ?, NULL)`,
    [event.eventId, event.eventName, event.payloadJson, event.createdAt, event.createdAt]
  )
  if (db.getRowsModified() > 0) return true

  const stmt = db.prepare(`SELECT event_name, payload_json FROM event_outbox WHERE event_id = ?`)
  stmt.bind([event.eventId])
  try {
    if (!stmt.step()) throw new Error(`outbox conflict disappeared: ${event.eventId}`)
    const existing = stmt.getAsObject() as { event_name?: unknown; payload_json?: unknown }
    if (existing.event_name !== event.eventName || existing.payload_json !== event.payloadJson) {
      throw new Error(`outbox eventId reused with a different payload: ${event.eventId}`)
    }
    return false
  } finally {
    stmt.free()
  }
}

interface DeferredGeneration {
  baseline?: GenIndexRow
  events: EventOutboxInput[]
}

export function deferRepoGeneration(
  file: string,
  events: EventOutboxInput[],
  baseline?: GenIndexRow
): boolean {
  if (!db) return false
  db.run("INSERT INTO pending_gen_repos VALUES (?, ?, ?, ?, ?, ?)", [
    baseline?.event_id ?? events[0].eventId,
    file,
    events[0].createdAt,
    Date.now() + 1000,
    serialize({ baseline: baseline && { ...baseline, generated_lines_blob: null }, events }),
    baseline?.generated_lines_blob ?? null
  ])
  scheduleSave()
  return true
}

export function listDueGenerationRepoChecks(
  now: number,
  limit: number
): { id: string; file: string }[] {
  if (!db) return []
  return (
    db.exec(
      "SELECT id,file_path FROM pending_gen_repos WHERE next_check_at <= ? ORDER BY next_check_at LIMIT ?",
      [now, limit]
    )[0]?.values ?? []
  ).map(([id, file]) => ({ id: String(id), file: String(file) }))
}

export const GENERATION_REPO_BATCH_SIZE = 8

export function settleGenerationRepoCheck(
  file: string,
  state: "inside" | "outside" | "unknown",
  through: number,
  id?: string
): number {
  if (!db) return 0
  // The periodic worker touches a bounded number of individual envelopes.
  // A known commit can confirm all eligible generations of its exact file.
  const where = id ? "file_path=? AND created_at<=? AND id=?" : "file_path=? AND created_at<=?"
  const args = id ? [file, through, id] : [file, through]
  // Disappearance after the write cannot disprove membership at generation time.
  // Keep the original evidence available to a later commit during normal retention.
  if (state !== "inside") {
    db.run(`UPDATE pending_gen_repos SET next_check_at=? WHERE ${where}`, [
      Date.now() + 60_000,
      ...args
    ])
    // Only the retry clock changed. A restart may retry earlier. Avoid a full
    // sql.js export on every backoff during a prolonged Git outage.
    return 0
  }
  db.run("BEGIN")
  try {
    const restored: string[] = []
    const stmt = db.prepare(
      `SELECT id, generation, generated_lines_blob FROM pending_gen_repos WHERE ${where} ORDER BY created_at, rowid LIMIT ${GENERATION_REPO_BATCH_SIZE}`
    )
    try {
      stmt.bind(args)
      while (stmt.step()) {
        const [rowId, payload, source] = stmt.get()
        const { baseline, events } = deserialize(payload as Uint8Array) as DeferredGeneration
        if (
          baseline &&
          !insertGenEvent({
            ...baseline,
            file_path: file,
            generated_lines_blob: source as Uint8Array | null
          })
        )
          throw new Error("Could not restore generation baseline")
        restored.push(String(rowId))
        // The envelope retains the write time. Its delivery retry window starts at confirmation.
        for (const event of events) insertOutboxEventUnsafe({ ...event, createdAt: Date.now() })
      }
    } finally {
      stmt.free()
    }
    if (restored.length) {
      const marks = restored.map(() => "?").join(",")
      db.run(`DELETE FROM pending_gen_repos WHERE id IN (${marks})`, restored)
    }
    db.run("COMMIT")
    if (restored.length) scheduleSave()
    return restored.length
  } catch (error) {
    db.run("ROLLBACK")
    throw error
  }
}

// Normal commits have no uncertain generations; defer path normalization and
// allocation until the indexed queue actually contains something to match.
export function pendingGenerationRepoPaths(
  paths: () => Iterable<string>,
  since: number,
  through: number
): string[] {
  if (!db || !db.exec("SELECT 1 FROM pending_gen_repos LIMIT 1").length) return []
  const files = Array.from(paths())
  const found: string[] = []
  for (let start = 0; start < files.length; start += 200) {
    const chunk = files.slice(start, start + 200)
    const marks = chunk.map(() => "?").join(",")
    const rows = db.exec(
      `SELECT DISTINCT file_path FROM pending_gen_repos WHERE file_path IN (${marks}) AND created_at BETWEEN ? AND ?`,
      [...chunk, since, through]
    )
    for (const [file] of rows[0]?.values ?? []) found.push(String(file))
  }
  return found
}

/**
 * Atomically persist a measurable generation baseline and its immutable
 * `code_gen` envelope. Disk export remains debounced: the outbox worker flushes
 * the shared sql.js image before it sends any queued event, so rapid edits are
 * coalesced without ever publishing an unpersisted baseline.
 */
export function insertGenEventWithOutbox(
  row: GenIndexRow,
  event: EventOutboxInput,
  pendingRepoPath?: string
): boolean {
  if (pendingRepoPath) return deferRepoGeneration(pendingRepoPath, [event], row)
  if (!db) return false
  try {
    db.run("BEGIN TRANSACTION")
    if (!insertGenEvent(row)) throw new Error(`failed to insert generation: ${row.event_id}`)
    insertOutboxEventUnsafe(event)
    db.run("COMMIT")
    scheduleSave()
    return true
  } catch (e) {
    try {
      db.run("ROLLBACK")
    } catch {
      // transaction may already have committed
    }
    console.warn("[AdoptionIndex] insertGenEventWithOutbox failed:", e)
    return false
  }
}

/** Persist one or more standalone adoption events in a single transaction. */
export function enqueueEventOutboxBatch(events: EventOutboxInput[], flushNow = true): boolean {
  if (!db || events.length === 0) return false
  try {
    db.run("BEGIN TRANSACTION")
    let inserted = false
    for (const event of events) {
      if (insertOutboxEventUnsafe(event)) inserted = true
    }
    db.run("COMMIT")
    if (inserted) scheduleSave()
    return !flushNow || flushAdoptionIndex()
  } catch (e) {
    try {
      db.run("ROLLBACK")
    } catch {
      // transaction may already have committed
    }
    console.warn("[AdoptionIndex] enqueueEventOutboxBatch failed:", e)
    return false
  }
}

/** Persist a standalone adoption event (for example code_test_gen/skipped_large). */
export function enqueueEventOutbox(event: EventOutboxInput, flushNow = true): boolean {
  return enqueueEventOutboxBatch([event], flushNow)
}

/**
 * Atomically closes pending generation rows, enqueues their immutable cloud
 * events, and completes the owning commit job. Network delivery is deliberately
 * outside this transaction; the outbox survives offline periods and restarts.
 */
export function commitAdoptionMeasurements(
  writes: AdoptionMeasurementWrite[],
  commitJobId?: string,
  fileEvents: AdoptionFileEventWrite[] = [],
  changes?: OwnershipChanges
): AdoptionMeasurementCommitResult {
  if (!db) return { success: false, measuredCount: 0, enqueuedCount: 0 }
  let measuredCount = 0
  let enqueuedCount = 0
  let detailsLimits: AdoptLineDetailsLimits | undefined
  try {
    db.run("BEGIN TRANSACTION")
    // The same SHA can be observed concurrently from two different checkouts.
    // Only the first receiver can create its file rollup and credit these lines.
    const checkedFiles = new Set<string>()
    for (const { row, previous } of changes?.details ?? []) {
      if (previous || !row.rel_path || checkedFiles.has(row.rel_path)) continue
      if (hasMeasuredCommitFile(row.commit_sha, row.rel_path))
        throw new Error("Receiver already measured in another checkout")
      checkedFiles.add(row.rel_path)
    }
    const closedGenEventIds = new Set<string>()
    for (const write of writes) {
      db.run(
        `UPDATE gen_events
            SET measured = 1,
                generated_lines_blob = NULL
          WHERE event_id = ? AND measured = 0`,
        [write.genEventId]
      )
      if (db.getRowsModified() <= 0) continue
      closedGenEventIds.add(write.genEventId)
      measuredCount += 1
      if (write.details) insertAdoptLineDetailsRow(write.genEventId, write.details)
      if (write.detailsLimits) detailsLimits = write.detailsLimits
      if (write.outboxEvent) {
        if (insertOutboxEventUnsafe(write.outboxEvent)) enqueuedCount += 1
      }
    }
    for (const fileEvent of fileEvents) {
      const stale = fileEvent.genEventIds.find((id) => !closedGenEventIds.has(id))
      if (stale !== undefined) {
        throw new Error(`file rollup is stale: generation ${stale} was measured concurrently`)
      }
      if (insertOutboxEventUnsafe(fileEvent.outboxEvent)) enqueuedCount += 1
    }
    if (changes) {
      for (const { original, event } of changes.revisions) {
        // A published adoption is replaced under its original server document ID.
        // Never race an in-flight upload or a competing transfer of the same lines.
        db.run(
          `UPDATE event_outbox SET payload_json=?,status='pending',attempts=0,next_attempt_at=0,
          created_at=?,updated_at=?,delivered_at=NULL,last_error=NULL
          WHERE event_id=? AND payload_json=? AND status<>'sending'`,
          [event.payloadJson, event.createdAt, event.createdAt, event.eventId, original]
        )
        if (!db.getRowsModified())
          throw new Error("Ownership changed during transfer; retry commit")
        enqueuedCount++
      }
      for (const event of changes.events) if (insertOutboxEventUnsafe(event)) enqueuedCount++
      if (changes.details.length) detailsLimits = changes.detailsLimits
      for (const { genId, row, previous } of changes.details) {
        if (previous) {
          db.run(
            "UPDATE adopt_line_details SET details_blob=? WHERE commit_sha=? AND gen_event_id=? AND details_blob=?",
            [row.details_blob, row.commit_sha, genId, previous]
          )
          if (!db.getRowsModified())
            throw new Error("Source line ownership changed during transfer")
        } else insertAdoptLineDetailsRow(genId, row)
      }
    }
    if (commitJobId) {
      const now = Date.now()
      db.run(
        `UPDATE commit_jobs
            SET status = 'completed', completed_at = ?, updated_at = ?, last_error = NULL,
              empty_transfer_probe = COALESCE(empty_transfer_probe, ?)
          WHERE job_id = ?`,
        [
          now,
          now,
          Number((changes?.transferProbe && !writes.length && !changes.events.length) || false),
          commitJobId
        ]
      )
      if (db.getRowsModified() <= 0) {
        throw new Error(`commit job not found: ${commitJobId}`)
      }
    }
    db.run("COMMIT")
    if (detailsLimits) trimAdoptLineDetails(detailsLimits.maxRows, detailsLimits.maxBytes)
    scheduleSave()
    // A completed job must be durable before its caller writes processed-commits.json.
    if (!flushAdoptionIndex()) {
      // Keep the in-memory job retryable. Its measured rows and outbox payloads
      // remain together in the same database image and will be flushed on the
      // next attempt; callers must not advance processed-commits yet.
      if (commitJobId) {
        const now = Date.now()
        db.run(
          `UPDATE commit_jobs
              SET status = 'pending', completed_at = NULL, next_attempt_at = 0,
                  last_error = 'sqlite flush failed', updated_at = ?
            WHERE job_id = ?`,
          [now, commitJobId]
        )
        scheduleSave()
      }
      return { success: false, measuredCount: 0, enqueuedCount: 0 }
    }
    return { success: true, measuredCount, enqueuedCount }
  } catch (e) {
    try {
      db.run("ROLLBACK")
    } catch {
      // transaction may already have committed
    }
    console.warn("[AdoptionIndex] commitAdoptionMeasurements failed:", e)
    return { success: false, measuredCount: 0, enqueuedCount: 0 }
  }
}

export function enqueueCommitJob(input: CommitJobInput): CommitJobRow | null {
  if (!db) return null
  try {
    db.run(
      `INSERT INTO commit_jobs
         (job_id, repo_path, commit_sha, commit_time_ms, status, attempts,
          next_attempt_at, last_error, created_at, updated_at, completed_at)
       VALUES (?, ?, ?, ?, 'pending', 0, 0, NULL, ?, ?, NULL)
       ON CONFLICT(job_id) DO UPDATE SET
         repo_path = excluded.repo_path,
         commit_sha = excluded.commit_sha,
         commit_time_ms = COALESCE(commit_jobs.commit_time_ms, excluded.commit_time_ms),
         updated_at = CASE
           WHEN commit_jobs.status = 'completed' THEN commit_jobs.updated_at
           ELSE excluded.updated_at
         END
       WHERE commit_jobs.repo_path IS NOT excluded.repo_path
          OR commit_jobs.commit_sha IS NOT excluded.commit_sha
          OR (commit_jobs.commit_time_ms IS NULL AND excluded.commit_time_ms IS NOT NULL)
          OR (commit_jobs.status <> 'completed' AND commit_jobs.updated_at IS NOT excluded.updated_at)`,
      [
        input.jobId,
        input.repoPath,
        input.commitSha,
        input.commitTimeMs ?? null,
        input.createdAt,
        input.createdAt
      ]
    )
    // Persist the recovery record before starting any asynchronous measurement.
    if (db.getRowsModified() > 0) scheduleSave()
    if (!flushAdoptionIndex()) return null
    return getCommitJob(input.jobId)
  } catch (e) {
    console.warn("[AdoptionIndex] enqueueCommitJob failed:", e)
    return null
  }
}

export function getCommitJob(jobId: string): CommitJobRow | null {
  if (!db || !jobId) return null
  const stmt = db.prepare(`SELECT * FROM commit_jobs WHERE job_id = ?`)
  stmt.bind([jobId])
  try {
    return stmt.step() ? (stmt.getAsObject() as unknown as CommitJobRow) : null
  } finally {
    stmt.free()
  }
}

export function listDueCommitJobs(now: number, limit: number): CommitJobRow[] {
  if (!db) return []
  const stmt = db.prepare(
    `SELECT * FROM commit_jobs
      WHERE status = 'pending' AND next_attempt_at <= ?
      ORDER BY created_at ASC
      LIMIT ?`
  )
  stmt.bind([now, Math.max(1, limit)])
  try {
    const rows: CommitJobRow[] = []
    while (stmt.step()) rows.push(stmt.getAsObject() as unknown as CommitJobRow)
    return rows
  } finally {
    stmt.free()
  }
}

export function markCommitJobProcessing(jobId: string): boolean {
  if (!db) return false
  try {
    const now = Date.now()
    db.run(
      `UPDATE commit_jobs
          SET status = 'processing', attempts = attempts + 1, updated_at = ?
        WHERE job_id = ? AND status = 'pending'`,
      [now, jobId]
    )
    const changed = db.getRowsModified() > 0
    if (changed) scheduleSave()
    return changed
  } catch (e) {
    console.warn("[AdoptionIndex] markCommitJobProcessing failed:", e)
    return false
  }
}

export function markCommitJobRetry(jobId: string, nextAttemptAt: number, error: string): void {
  if (!db) return
  try {
    const now = Date.now()
    db.run(
      `UPDATE commit_jobs
          SET status = 'pending', next_attempt_at = ?, last_error = ?, updated_at = ?
        WHERE job_id = ? AND status != 'completed'`,
      [nextAttemptAt, error.slice(0, 2000), now, jobId]
    )
    scheduleSave()
  } catch (e) {
    console.warn("[AdoptionIndex] markCommitJobRetry failed:", e)
  }
}

export function resetInterruptedCommitJobs(): void {
  if (!db) return
  try {
    const now = Date.now()
    db.run(
      `UPDATE commit_jobs
          SET status = 'pending', next_attempt_at = 0,
              last_error = COALESCE(last_error, 'interrupted before completion'), updated_at = ?
        WHERE status = 'processing'`,
      [now]
    )
    if (db.getRowsModified() > 0) scheduleSave()
  } catch (e) {
    console.warn("[AdoptionIndex] resetInterruptedCommitJobs failed:", e)
  }
}

export function listDueOutboxIds(now: number, limit: number): string[] {
  if (!db) return []
  const stmt = db.prepare(
    `SELECT event_id FROM event_outbox
      WHERE status IN ('pending', 'retry') AND next_attempt_at <= ?
      ORDER BY created_at ASC
      LIMIT ?`
  )
  stmt.bind([now, Math.max(1, limit)])
  try {
    const rows: string[] = []
    while (stmt.step()) rows.push(String(stmt.get()[0]))
    return rows
  } finally {
    stmt.free()
  }
}

export function getOutboxEvent(eventId: string): EventOutboxRow | null {
  if (!db || !eventId) return null
  const stmt = db.prepare(`SELECT * FROM event_outbox WHERE event_id = ?`)
  stmt.bind([eventId])
  try {
    return stmt.step() ? (stmt.getAsObject() as unknown as EventOutboxRow) : null
  } finally {
    stmt.free()
  }
}

export function markOutboxSending(eventId: string): boolean {
  if (!db) return false
  try {
    const now = Date.now()
    db.run(
      `UPDATE event_outbox
          SET status = 'sending', updated_at = ?
        WHERE event_id = ? AND status IN ('pending', 'retry')`,
      [now, eventId]
    )
    const changed = db.getRowsModified() > 0
    if (changed) scheduleSave()
    return changed
  } catch (e) {
    console.warn("[AdoptionIndex] markOutboxSending failed:", e)
    return false
  }
}

export function getAdoptLineDetails(
  commitSha: string,
  genEventId: string
): AdoptLineDetailsRow | null {
  if (!db || !commitSha || !genEventId) return null
  const stmt = db.prepare(
    `SELECT commit_sha, gen_event_id, file_path, rel_path, details_blob, measured_at
       FROM adopt_line_details
      WHERE commit_sha = ? AND gen_event_id = ?`
  )
  stmt.bind([commitSha, genEventId])
  try {
    if (!stmt.step()) return null
    return stmt.getAsObject() as unknown as AdoptLineDetailsRow
  } finally {
    stmt.free()
  }
}

export function markOutboxDelivered(eventId: string): boolean {
  if (!db) return false
  try {
    const now = Date.now()
    db.run(
      `UPDATE event_outbox
          SET status = 'delivered', attempts = attempts + 1,
              delivered_at = ?, updated_at = ?, last_error = NULL
        WHERE event_id = ? AND status = 'sending'`,
      [now, now, eventId]
    )
    const changed = db.getRowsModified() > 0
    if (changed) scheduleSave()
    return changed
  } catch (e) {
    console.warn("[AdoptionIndex] markOutboxDelivered failed:", e)
    return false
  }
}

export function markOutboxFailed(
  eventId: string,
  error: string,
  nextAttemptAt: number,
  permanent: boolean,
  options: MarkOutboxFailureOptions = {}
): boolean {
  if (!db) return false
  try {
    const now = Date.now()
    const consumeAttempt = options.consumeAttempt === true ? 1 : 0
    const sendingGuard = options.requireSending === true ? " AND status = 'sending'" : ""
    db.run(
      `UPDATE event_outbox
          SET status = ?, attempts = attempts + ?, next_attempt_at = ?,
              last_error = ?, updated_at = ?
        WHERE event_id = ?${sendingGuard}`,
      [
        permanent ? "dead_letter" : "retry",
        consumeAttempt,
        nextAttemptAt,
        error.slice(0, 2000),
        now,
        eventId
      ]
    )
    const changed = db.getRowsModified() > 0
    if (changed) scheduleSave()
    return changed
  } catch (e) {
    console.warn("[AdoptionIndex] markOutboxFailed failed:", e)
    return false
  }
}

/**
 * Return a claimed row to retry without consuming an upload attempt. This is
 * reserved for reporter-side admission/backoff decisions where fetch was never
 * called. Restricting the update to `sending` prevents a stale completion from
 * rolling back a newer delivery state.
 */
export function markOutboxDeferred(eventId: string, error: string, nextAttemptAt: number): boolean {
  if (!db) return false
  try {
    const now = Date.now()
    db.run(
      `UPDATE event_outbox
          SET status = 'retry', next_attempt_at = ?, last_error = ?, updated_at = ?
        WHERE event_id = ? AND status = 'sending'`,
      [nextAttemptAt, error.slice(0, 2000), now, eventId]
    )
    const changed = db.getRowsModified() > 0
    if (changed) scheduleSave()
    return changed
  } catch (e) {
    console.warn("[AdoptionIndex] markOutboxDeferred failed:", e)
    return false
  }
}

export function resetInterruptedOutboxEvents(staleBefore: number): void {
  if (!db) return
  try {
    const now = Date.now()
    db.run(
      `UPDATE event_outbox
          SET status = 'retry', next_attempt_at = 0,
              last_error = COALESCE(last_error, 'interrupted while sending'), updated_at = ?
        WHERE status = 'sending' AND updated_at <= ?`,
      [now, staleBefore]
    )
    if (db.getRowsModified() > 0) scheduleSave()
  } catch (e) {
    console.warn("[AdoptionIndex] resetInterruptedOutboxEvents failed:", e)
  }
}

export function cleanupAdoptionDeliveryRecords(cutoff: number): void {
  if (!db) return
  try {
    // The outbox has one total retention window measured from event creation.
    // This applies to unresolved rows too, so a permanently offline endpoint
    // cannot grow the database forever.
    db.run(
      "DELETE FROM adoption_push_receipts WHERE operation IN (SELECT id FROM adoption_push_operations WHERE created_at < ?)",
      [cutoff]
    )
    if (db.getRowsModified() > 0) scheduleSave()
    db.run("DELETE FROM adoption_push_operations WHERE created_at < ?", [cutoff])
    if (db.getRowsModified() > 0) scheduleSave()
    db.run(`DELETE FROM event_outbox WHERE created_at < ?`, [cutoff])
    if (db.getRowsModified() > 0) scheduleSave()
    db.run(
      `DELETE FROM commit_jobs
        WHERE status = 'completed' AND completed_at IS NOT NULL AND completed_at < ?`,
      [cutoff]
    )
    if (db.getRowsModified() > 0) scheduleSave()
  } catch (e) {
    console.warn("[AdoptionIndex] cleanupAdoptionDeliveryRecords failed:", e)
  }
}

/**
 * Remove rows older than `cutoff` (epoch ms). Used by retention cleanup.
 */
export function deleteOlderThan(cutoff: number): number {
  if (!db) return 0
  try {
    db.run("DELETE FROM pending_gen_repos WHERE created_at < ?", [cutoff])
    if (db.getRowsModified() > 0) scheduleSave()
    db.run(`DELETE FROM gen_events WHERE created_at < ?`, [cutoff])
    if (db.getRowsModified() > 0) scheduleSave()
    // Preserve the existing return value used by diagnostics.
    return 0
  } catch (e) {
    console.warn("[AdoptionIndex] deleteOlderThan failed:", e)
    return 0
  }
}

/**
 * Remove already-measured rows older than `cutoff`. These rows have no further
 * use (findPendingGensForFile filters measured=0), so
 * we can evict them far more aggressively than the full 14-day window.
 */
export function deleteMeasuredOlderThan(cutoff: number): void {
  if (!db) return
  try {
    db.run(`DELETE FROM gen_events WHERE measured = 1 AND created_at < ?`, [cutoff])
    if (db.getRowsModified() > 0) scheduleSave()
  } catch (e) {
    console.warn("[AdoptionIndex] deleteMeasuredOlderThan failed:", e)
  }
}

export function deleteAdoptLineDetailsOlderThan(cutoff: number): void {
  if (!db) return
  try {
    db.run(`DELETE FROM adopt_line_details WHERE measured_at < ?`, [cutoff])
    if (db.getRowsModified() > 0) scheduleSave()
  } catch (e) {
    console.warn("[AdoptionIndex] deleteAdoptLineDetailsOlderThan failed:", e)
  }
}

/**
 * Bound pending generated source text without deleting its attribution hashes.
 * Oldest source payloads degrade to the hash-only trace path first.
 */
export function trimGeneratedSourceTextToByteCap(maxBytes: number): void {
  if (!db || !Number.isFinite(maxBytes) || maxBytes < 0) return
  // Keep a single source-text budget while Git is unavailable. Lengths and
  // timestamps suffice; never read the source BLOBs to enforce this limit.
  const stats = readBlobStats(
    `SELECT (SELECT COALESCE(SUM(length(generated_lines_blob)), 0) FROM gen_events)
          + (SELECT bytes FROM pending_gen_source_budget WHERE id = 1) AS bytes`
  )
  if (!stats || stats.bytes <= maxBytes) return
  const sources = `SELECT event_id AS id, created_at, length(generated_lines_blob) AS bytes, 0 AS deferred
                     FROM gen_events WHERE generated_lines_blob IS NOT NULL
                   UNION ALL
                   SELECT id, created_at, length(generated_lines_blob) AS bytes, 1 AS deferred
                     FROM pending_gen_repos WHERE generated_lines_blob IS NOT NULL`
  let stmt: ReturnType<SqlJsDatabase["prepare"]> | null = null
  try {
    stmt = db.prepare(`SELECT bytes, deferred FROM (${sources}) ORDER BY created_at, id`)
    let total = stats.bytes
    let confirmedCount = 0
    let deferredCount = 0
    while (total > maxBytes && stmt.step()) {
      const [bytes, deferred] = stmt.get()
      total -= Number(bytes)
      if (deferred) deferredCount++
      else confirmedCount++
    }
    stmt.free()
    stmt = null
    if (confirmedCount)
      db.run(
        `UPDATE gen_events SET generated_lines_blob = NULL WHERE event_id IN
          (SELECT event_id FROM gen_events WHERE generated_lines_blob IS NOT NULL
            ORDER BY created_at, event_id LIMIT ?)`,
        [confirmedCount]
      )
    if (deferredCount)
      db.run(
        `UPDATE pending_gen_repos SET generated_lines_blob = NULL WHERE id IN
          (SELECT id FROM pending_gen_repos WHERE generated_lines_blob IS NOT NULL
            ORDER BY created_at, id LIMIT ?)`,
        [deferredCount]
      )
    scheduleSave()
  } catch (e) {
    console.warn("[AdoptionIndex] trimGeneratedSourceTextToByteCap failed:", e)
  } finally {
    stmt?.free()
  }
}

/** Bound completed line details by both row count and compressed BLOB bytes. */
export function trimAdoptLineDetails(maxRows: number, maxBytes: number): void {
  if (
    !db ||
    !Number.isFinite(maxRows) ||
    maxRows < 0 ||
    !Number.isFinite(maxBytes) ||
    maxBytes < 0
  ) {
    return
  }
  const normalizedMaxRows = Math.floor(maxRows)
  const stats = readBlobStats(
    `SELECT COUNT(*) AS count,
            COALESCE(SUM(length(details_blob)), 0) AS bytes
       FROM adopt_line_details`
  )
  if (!stats) return
  if (stats.count <= normalizedMaxRows && stats.bytes <= maxBytes) return
  let stmt: ReturnType<SqlJsDatabase["prepare"]> | null = null
  try {
    stmt = db.prepare(
      `SELECT length(details_blob) AS bytes
         FROM adopt_line_details
        ORDER BY measured_at ASC, rowid ASC`
    )
    const sizes: number[] = []
    let totalBytes = 0
    while (stmt.step()) {
      const row = stmt.getAsObject() as unknown as { bytes: number }
      const bytes = Number(row.bytes) || 0
      sizes.push(bytes)
      totalBytes += bytes
    }

    let trimCount = Math.max(0, sizes.length - normalizedMaxRows)
    let remainingBytes = totalBytes
    for (let i = 0; i < trimCount; i++) remainingBytes -= sizes[i]
    while (trimCount < sizes.length && remainingBytes > maxBytes) {
      remainingBytes -= sizes[trimCount]
      trimCount++
    }
    if (trimCount === 0) return

    db.run(
      `DELETE FROM adopt_line_details
        WHERE rowid IN (
          SELECT rowid
            FROM adopt_line_details
           ORDER BY measured_at ASC, rowid ASC
           LIMIT ?
        )`,
      [trimCount]
    )
    scheduleSave()
  } catch (e) {
    console.warn("[AdoptionIndex] trimAdoptLineDetails failed:", e)
  } finally {
    stmt?.free()
  }
}

/**
 * Count rows currently in the index. Used by the hard row-count cap.
 */
export function countRows(): number {
  if (!db) return 0
  const stmt = db.prepare(`SELECT COUNT(*) AS c FROM gen_events`)
  try {
    if (!stmt.step()) return 0
    const row = stmt.getAsObject() as unknown as { c: number }
    return row.c ?? 0
  } finally {
    stmt.free()
  }
}

/**
 * Belt-and-suspenders cap on total rows. If the table exceeds `maxRows`, drop
 * the oldest *measured* rows first (they're expendable); only if still over
 * cap do we touch unmeasured rows.
 */
export function trimToRowCap(maxRows: number): void {
  if (!db) return
  const current = countRows()
  if (current <= maxRows) return
  const over = current - maxRows
  try {
    // Phase 1: drop oldest measured rows first
    db.run(
      `DELETE FROM gen_events
        WHERE event_id IN (
          SELECT event_id FROM gen_events
           WHERE measured = 1
           ORDER BY created_at ASC
           LIMIT ?
        )`,
      [over]
    )
    // Phase 2: if still over cap, drop oldest unmeasured rows (lose some L2 data)
    const after = countRows()
    if (after > maxRows) {
      db.run(
        `DELETE FROM gen_events
          WHERE event_id IN (
            SELECT event_id FROM gen_events
             ORDER BY created_at ASC
             LIMIT ?
          )`,
        [after - maxRows]
      )
    }
    scheduleSave()
  } catch (e) {
    console.warn("[AdoptionIndex] trimToRowCap failed:", e)
  }
}

/**
 * Reclaim disk space previously freed by DELETE. sql.js / sqlite do not
 * auto-shrink on DELETE — pages become "free" but the file size stays at
 * peak. We VACUUM periodically (not every sweep) to amortise the cost.
 */
export function vacuumAdoptionIndex(): void {
  if (!db || !needsVacuum) return
  try {
    db.run("VACUUM")
    scheduleSave()
    needsVacuum = false
  } catch (e) {
    console.warn("[AdoptionIndex] VACUUM failed:", e)
  }
}
