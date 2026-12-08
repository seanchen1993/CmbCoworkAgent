import { randomUUID } from "node:crypto"
import type { DatabaseSync, StatementSync } from "node:sqlite"
import { openSqliteFile } from "./sqlite-file"
import {
  closeSync,
  linkSync,
  copyFileSync,
  existsSync,
  fsyncSync,
  lstatSync,
  mkdirSync,
  openSync,
  renameSync,
  statSync,
  unlinkSync
} from "fs"
import { dirname, join } from "path"
import { registerSqliteQuarantineArtifact } from "../utils/sqlite-durable-file"
import { cleanMainSignature } from "./clean-main-database"

export type NativeSqliteValue = string | number | bigint | null | Uint8Array
export type NativeSqliteBindings = readonly unknown[] | Record<string, unknown>

export interface NativeSqliteExecResult {
  columns: string[]
  values: NativeSqliteValue[][]
}

interface RecoveryCandidate {
  path: string
  suffix: string
  mtimeMs: number
}

export interface OpenNativeSqliteResult {
  database: NativeSqliteAdapter
  sourcePath: string | null
  recovered: boolean
}

export interface NativeSqliteCloseOptions {
  checkpoint?: boolean
}

import { SQLITE_RECOVERY_SUFFIXES, sqliteRecoveryFamilyKey } from "./sqlite-recovery-family"
const NATIVE_SIDECAR_SUFFIXES = ["-wal", "-shm"]

function normalizeBinding(value: unknown): NativeSqliteValue {
  if (value === undefined || value === null) return null
  if (typeof value === "boolean") return value ? 1 : 0
  if (typeof value === "string" || typeof value === "number" || typeof value === "bigint") {
    return value
  }
  if (value instanceof Uint8Array) return value
  if (ArrayBuffer.isView(value)) {
    return new Uint8Array(value.buffer, value.byteOffset, value.byteLength)
  }
  throw new TypeError(`[NativeSqlite] Unsupported binding value: ${typeof value}`)
}

function normalizeBindings(
  bindings: NativeSqliteBindings
): NativeSqliteValue[] | Record<string, NativeSqliteValue> {
  if (Array.isArray(bindings)) return bindings.map(normalizeBinding)
  return Object.fromEntries(
    Object.entries(bindings).map(([key, value]) => [key, normalizeBinding(value)])
  )
}

function statementIterator(
  statement: StatementSync,
  bindings: NativeSqliteValue[] | Record<string, NativeSqliteValue>
): Iterator<Record<string, NativeSqliteValue>> {
  if (Array.isArray(bindings)) {
    return statement.iterate(...bindings) as Iterator<Record<string, NativeSqliteValue>>
  }
  return statement.iterate(bindings) as Iterator<Record<string, NativeSqliteValue>>
}

function statementRows(
  statement: StatementSync,
  bindings: NativeSqliteValue[] | Record<string, NativeSqliteValue>
): Record<string, NativeSqliteValue>[] {
  if (Array.isArray(bindings)) {
    return statement.all(...bindings) as Record<string, NativeSqliteValue>[]
  }
  return statement.all(bindings) as Record<string, NativeSqliteValue>[]
}

function runStatement(
  statement: StatementSync,
  bindings: NativeSqliteValue[] | Record<string, NativeSqliteValue>
): void {
  if (Array.isArray(bindings)) {
    statement.run(...bindings)
  } else {
    statement.run(bindings)
  }
}

/**
 * Compatibility wrapper for the small sql.js surface used by the main database.
 * Statements are owned by DatabaseSync, so free() only releases adapter references.
 */
export class NativeSqliteStatement {
  private bindings: NativeSqliteValue[] | Record<string, NativeSqliteValue> = []
  private iterator: Iterator<Record<string, NativeSqliteValue>> | null = null
  private currentRow: Record<string, NativeSqliteValue> | null = null
  private freed = false

  constructor(private readonly statement: StatementSync) {}

  bind(bindings: NativeSqliteBindings): boolean {
    this.assertUsable()
    this.releaseIterator()
    this.bindings = normalizeBindings(bindings)
    this.currentRow = null
    return true
  }

  step(): boolean {
    this.assertUsable()
    this.iterator ??= statementIterator(this.statement, this.bindings)
    const next = this.iterator.next()
    this.currentRow = next.done ? null : next.value
    return !next.done
  }

  getAsObject(): Record<string, NativeSqliteValue> {
    this.assertUsable()
    return this.currentRow ?? {}
  }

  reset(): void {
    this.assertUsable()
    this.releaseIterator()
    this.currentRow = null
  }

  free(): boolean {
    this.releaseIterator()
    this.currentRow = null
    this.freed = true
    return true
  }

  private releaseIterator(): void {
    this.iterator?.return?.()
    this.iterator = null
  }

  private assertUsable(): void {
    if (this.freed) throw new Error("[NativeSqlite] Statement has been freed")
  }
}

/**
 * A file-backed node:sqlite database with a sql.js-compatible query facade.
 * SQLite commits mutations directly to the WAL; there is deliberately no export().
 */
export class NativeSqliteAdapter {
  private closed = false
  private lastRowsModified = 0
  private transactionOwned = false

  constructor(private readonly native: DatabaseSync) {}

  /** Main-process-only SQL callback, used by connection-local control-state observers. */
  registerFunction(name: string, callback: () => string): void {
    this.assertOpen()
    this.native.function(name, callback)
  }

  run(sql: string, bindings?: NativeSqliteBindings): this {
    this.assertOpen()
    if (bindings === undefined) {
      this.native.exec(sql)
    } else {
      runStatement(this.native.prepare(sql), normalizeBindings(bindings))
    }
    this.lastRowsModified = this.readChanges()
    return this
  }

  /** Admit the writer before a read can pin a WAL snapshot. Transaction
   * control uses no row-count query, including on a read-only early return. */
  withImmediateWriteTransaction<T>(operation: () => T): T {
    return this.withTransaction("BEGIN IMMEDIATE", operation)
  }

  /** Keep related reads on one WAL snapshot without taking the writer lock. */
  withReadSnapshot<T>(operation: () => T): T {
    this.assertOpen()
    return this.transactionOwned || this.native.isTransaction
      ? operation()
      : this.withTransaction("BEGIN", operation)
  }

  private withTransaction<T>(begin: string, operation: () => T): T {
    this.assertOpen()
    this.native.exec(begin)
    this.transactionOwned = true
    try {
      const result = operation()
      this.native.exec("COMMIT")
      return result
    } catch (error) {
      try {
        this.native.exec("ROLLBACK")
      } catch {
        // Preserve the original transaction error.
      }
      throw error
    } finally {
      this.transactionOwned = false
    }
  }

  /**
   * sql.js-compatible row count for the most recent run(): the number of rows
   * affected by the last completed INSERT/UPDATE/DELETE on this connection.
   */
  getRowsModified(): number {
    return this.lastRowsModified
  }

  private readChanges(): number {
    const row = this.native.prepare("SELECT changes() AS changed_rows").get()
    const value = row?.changed_rows
    if (typeof value === "bigint") return Number(value) || 0
    return Number(value ?? 0) || 0
  }

  exec(sql: string, bindings?: NativeSqliteBindings): NativeSqliteExecResult[] {
    this.assertOpen()
    let statement: StatementSync
    try {
      statement = this.native.prepare(sql)
    } catch (error) {
      if (bindings !== undefined) throw error
      this.native.exec(sql)
      return []
    }

    const columns = statement.columns().map((column) => column.name)
    if (columns.length === 0) {
      if (bindings === undefined) {
        this.native.exec(sql)
      } else {
        runStatement(statement, normalizeBindings(bindings))
      }
      return []
    }

    const normalizedBindings = normalizeBindings(bindings ?? [])
    const rows = statementRows(statement, normalizedBindings)
    return [
      {
        columns,
        values: rows.map((row) => columns.map((column) => row[column]))
      }
    ]
  }

  prepare(sql: string, bindings?: NativeSqliteBindings): NativeSqliteStatement {
    this.assertOpen()
    const statement = new NativeSqliteStatement(this.native.prepare(sql))
    if (bindings !== undefined) statement.bind(bindings)
    return statement
  }

  /** Keep a large DELETE's WAL checkpoint out of the main-thread COMMIT.
   * The caller must schedule a background checkpoint after committing. WAL
   * durability is unchanged; restore the connection policy even on rollback.
   */
  withoutAutomaticCheckpoint<T>(operation: () => T): T {
    this.assertOpen()
    const pages = Number(this.native.prepare("PRAGMA wal_autocheckpoint").get()?.wal_autocheckpoint)
    this.native.exec("PRAGMA wal_autocheckpoint = 0")
    try {
      return operation()
    } finally {
      this.native.exec(`PRAGMA wal_autocheckpoint = ${pages}`)
    }
  }

  /** Move committed WAL pages into the main file without copying the full database. */
  flush(mode: "FULL" | "TRUNCATE" = "FULL"): void {
    this.assertOpen()
    const result = this.native.prepare(`PRAGMA wal_checkpoint(${mode})`).get() as
      | Record<string, NativeSqliteValue>
      | undefined
    if (Number(result?.busy ?? 0) !== 0) {
      throw new Error(`[NativeSqlite] WAL checkpoint ${mode} could not acquire the writer lock`)
    }
  }

  close(options: NativeSqliteCloseOptions = {}): void {
    if (this.closed) return
    try {
      if (options.checkpoint !== false) this.flush("TRUNCATE")
    } finally {
      this.native.close()
      this.closed = true
    }
  }

  private assertOpen(): void {
    if (this.closed) throw new Error("[NativeSqlite] Database is closed")
  }
}

function candidateMtime(path: string): number {
  let mtimeMs = statSync(path).mtimeMs
  for (const sidecarSuffix of NATIVE_SIDECAR_SUFFIXES) {
    try {
      mtimeMs = Math.max(mtimeMs, statSync(`${path}${sidecarSuffix}`).mtimeMs)
    } catch {
      // Sidecar absent.
    }
  }
  return mtimeMs
}

function getRecoveryCandidates(dbPath: string): RecoveryCandidate[] {
  const candidates: RecoveryCandidate[] = []
  for (const suffix of SQLITE_RECOVERY_SUFFIXES) {
    const path = `${dbPath}${suffix}`
    try {
      const stats = statSync(path)
      if (!stats.isFile() || stats.size <= 0) continue
      candidates.push({ path, suffix, mtimeMs: candidateMtime(path) })
    } catch {
      // Candidate absent.
    }
  }
  return candidates.sort((left, right) => right.mtimeMs - left.mtimeMs)
}

function probeSqliteFile(path: string, verifyAllPages: boolean, failFastOnContention = false): boolean {
  let candidate: DatabaseSync | null = null
  try {
    candidate = openSqliteFile(path, {
      readOnly: true,
      enableForeignKeyConstraints: false,
      timeout: failFastOnContention ? 0 : 1_000
    })
    if (!verifyAllPages) {
      candidate.prepare("PRAGMA schema_version").get()
      candidate.prepare("SELECT name FROM sqlite_schema LIMIT 1").get()
      return true
    }
    const row = candidate.prepare("PRAGMA quick_check(1)").get()
    return Boolean(row && Object.values(row)[0] === "ok")
  } catch (error) {
    if (failFastOnContention && error && typeof error === "object" && "errcode" in error &&
        typeof error.errcode === "number") {
      // Extended SQLite result codes retain the primary code in the low byte.
      const code = error.errcode & 0xff
      if (code === 5 || code === 6) throw error // SQLITE_BUSY or SQLITE_LOCKED
    }
    return false
  } finally {
    candidate?.close()
  }
}

function chooseRecoveryCandidate(
  candidates: readonly RecoveryCandidate[],
  probe = probeSqliteFile
): RecoveryCandidate | null {
  const live = candidates.find((candidate) => candidate.suffix === "")
  // Keep the normal open path O(1): a full integrity_check scans the entire
  // database and recreates the same main-thread-size stall this adapter removes.
  // Recovery candidates are cold paths and receive a bounded quick_check.
  if (live && probe(live.path, false)) {
    for (const candidate of candidates) {
      const isNewerTemp =
        (candidate.suffix === ".tmp" || candidate.suffix === ".flush.tmp") &&
        candidate.mtimeMs > live.mtimeMs
      if (isNewerTemp && probe(candidate.path, true)) return candidate
    }
    return live
  }

  for (const candidate of candidates) {
    if (candidate !== live && probe(candidate.path, true)) return candidate
  }
  return null
}

interface MainRecoveryProof {
  cleanSignature?: string
  databasePath: string
  family: string
  candidate: RecoveryCandidate
  liveValid: boolean
  transactionId?: string
}

function requireMainIdentity(database: DatabaseSync, transactionId?: string): void {
  if (
    !database.prepare("SELECT name FROM sqlite_schema WHERE type='table' AND name='threads'").get()
  ) {
    throw new Error("主数据库缺少会话表")
  }
  database.prepare("SELECT thread_id FROM threads LIMIT 1").get()
  // A user may legitimately delete every historical thread after switching volumes. The
  // publication receipt survives those deletions and binds the snapshot to this generation.
  if (transactionId !== undefined) {
    const table = database
      .prepare(
        "SELECT 1 FROM main.sqlite_schema WHERE type='table' AND name='storage_migration_proofs_v1'"
      )
      .get()
    if (
      !table ||
      !database
        .prepare("SELECT 1 FROM main.storage_migration_proofs_v1 WHERE transaction_id=? LIMIT 1")
        .get(transactionId)
    ) {
      throw new Error("主数据库未能证明已提交的迁移身份")
    }
  }
}

function requireHealthyPages(database: DatabaseSync): void {
  if (database.prepare("PRAGMA quick_check(1)").get()?.quick_check !== "ok") {
    throw new Error("主数据库页完整性校验失败")
  }
}

function readMainRecoveryProof(
  databasePath: string,
  transactionId?: string,
  legacyHistory = false
): MainRecoveryProof {
  // Migration rejects links. A link introduced later must not redirect this verification,
  // checkpoint promotion or a writable open into an unrelated database.
  for (const suffix of [...SQLITE_RECOVERY_SUFFIXES, ".recovery.tmp"]) {
    for (const sidecar of ["", "-wal", "-shm", "-journal"]) {
      const entry = lstatSync(databasePath + suffix + sidecar, { throwIfNoEntry: false })
      if (entry && (!entry.isFile() || entry.nlink !== 1)) {
        throw new Error("迁移后的主数据库或恢复候选包含非独占普通文件。")
      }
    }
  }
  const family = sqliteRecoveryFamilyKey(databasePath)
  let liveValid = false
  const candidate = chooseRecoveryCandidate(getRecoveryCandidates(databasePath), (path) => {
    let view: DatabaseSync | undefined
    try {
      view = openSqliteFile(path, {
        readOnly: true,
        timeout: 1000,
        enableForeignKeyConstraints: false
      })
      view.exec("BEGIN")
      requireMainIdentity(view, transactionId)
      if (
        legacyHistory &&
        (!view.prepare("SELECT 1 FROM threads LIMIT 1").get() ||
          view
            .prepare("SELECT 1 FROM sqlite_schema WHERE name='storage_migration_proofs_v1'")
            .get())
      )
        return false
      requireHealthyPages(view)
      if (path === databasePath) liveValid = true
      return true
    } catch (error) {
      // A busy or temporarily inaccessible live database can still contain the latest data.
      const code = (error as { errcode?: number }).errcode
      if (code !== undefined && ![1, 11, 26].includes(code & 0xff)) throw error
      return false
    } finally {
      view?.close()
    }
  })
  if (!candidate || sqliteRecoveryFamilyKey(databasePath) !== family) {
    throw new Error("无法验证迁移后的主数据库和会话表，已暂停启动以保留原数据。")
  }
  return { databasePath, family, candidate, liveValid, transactionId }
}

let startupMainProof: MainRecoveryProof | undefined

/** Only called after the registered writable connection has closed. The immutable open must
 * never ignore committed WAL pages: the signature excludes nonempty WALs on both sides. */
export function certifyClosedMainDatabase(path: string, transaction: string): string | undefined {
  const before = cleanMainSignature(path, transaction)
  if (!before) return
  const db = openSqliteFile(path, { readOnly: true }, "immutable=1")
  try {
    requireMainIdentity(db, transaction)
    requireHealthyPages(db)
  } finally {
    db.close()
  }
  return cleanMainSignature(path, transaction) === before ? before : undefined
}

/** Cold startup only. A later open must still match this exact main/WAL/candidate family. */
export function preflightExistingMainDatabase(
  databasePath: string,
  transactionId?: string,
  cleanReceipt?: string
): "clean" | "full" {
  startupMainProof = undefined
  if (
    transactionId &&
    cleanReceipt &&
    cleanMainSignature(databasePath, transactionId) === cleanReceipt
  ) {
    const db = openSqliteFile(databasePath, { readOnly: true }, "immutable=1")
    try {
      requireMainIdentity(db, transactionId)
      const candidate = getRecoveryCandidates(databasePath).find((entry) => !entry.suffix)
      const family = sqliteRecoveryFamilyKey(databasePath)
      if (candidate && cleanMainSignature(databasePath, transactionId) === cleanReceipt) {
        startupMainProof = {
          databasePath,
          transactionId,
          candidate,
          family,
          liveValid: true,
          cleanSignature: cleanReceipt
        }
        return "clean"
      }
    } catch {
      // Re-elect from all candidates using their full page and publication checks.
    } finally {
      db.close()
    }
  }
  startupMainProof = readMainRecoveryProof(databasePath, transactionId)
  return "full"
}

/** An explicit, read-only full verification independent of the startup cache. */
export function findReadableMainDatabase(databasePath: string, transactionId?: string): string {
  return readMainRecoveryProof(databasePath, transactionId).candidate.path
}

/** Resolve a durable recovery source without publishing, renaming or modifying its files. */
export function findNativeSqliteRecoverySource(
  dbPath: string, maximumBytes: number, options?: { indexedLiveRead?: boolean; failFastOnContention?: boolean }
): string | null {
  const candidates = getRecoveryCandidates(dbPath)
  const checkSize = (candidatePath: string) => {
    const file = statSync(candidatePath)
    const wal = statSync(candidatePath + "-wal", { throwIfNoEntry: false })
    if (file.size + (wal?.size ?? 0) > maximumBytes) {
      throw new RangeError("Checkpoint recovery source exceeds background search budget")
    }
  }
  const selected = chooseRecoveryCandidate(candidates, (path, verifyAllPages) => {
    if (verifyAllPages) checkSize(path)
    return probeSqliteFile(path, verifyAllPages, options?.failFastOnContention)
  })
  if (!selected) return null
  if (selected.suffix !== "" || !options?.indexedLiveRead) checkSize(selected.path)
  return selected.path
}

function removeNativeSidecars(dbPath: string): void {
  for (const suffix of NATIVE_SIDECAR_SUFFIXES) {
    try {
      unlinkSync(`${dbPath}${suffix}`)
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error
    }
  }
}

function archiveInvalidLiveFile(dbPath: string, label: string): void {
  if (!existsSync(dbPath)) return
  const archivePath = `${dbPath}.corrupt.${Date.now()}`
  try {
    renameSync(dbPath, archivePath)
    registerSqliteQuarantineArtifact(dbPath, archivePath)
    for (const suffix of NATIVE_SIDECAR_SUFFIXES) {
      if (existsSync(`${dbPath}${suffix}`)) {
        const archivedSidecarPath = `${archivePath}${suffix}`
        renameSync(`${dbPath}${suffix}`, archivedSidecarPath)
        registerSqliteQuarantineArtifact(dbPath, archivedSidecarPath)
      }
    }
    console.warn(`[${label}] Archived invalid database: ${archivePath}`)
  } catch (error) {
    console.warn(`[${label}] Failed to archive invalid database:`, error)
  }
}

function restoreCandidate(
  dbPath: string,
  candidatePath: string,
  label: string,
  archiveLive: boolean,
  proof?: MainRecoveryProof
): void {
  if (existsSync(`${candidatePath}-wal`)) {
    const candidate = openSqliteFile(
      candidatePath,
      {
        enableForeignKeyConstraints: false,
        timeout: 5_000
      },
      proof ? "mode=rw" : undefined
    )
    try {
      if (proof) {
        candidate.exec("BEGIN")
        requireMainIdentity(candidate, proof.transactionId)
        candidate.exec("COMMIT")
      }
      const result = candidate.prepare("PRAGMA wal_checkpoint(TRUNCATE)").get() as
        | Record<string, NativeSqliteValue>
        | undefined
      if (Number(result?.busy ?? 0) !== 0) {
        throw new Error(`[NativeSqlite] Recovery WAL is busy: ${candidatePath}`)
      }
    } finally {
      candidate.close()
    }
  }

  const recoveryPath = `${dbPath}.recovery.tmp`
  copyFileSync(candidatePath, recoveryPath)
  const descriptor = openSync(recoveryPath, "r+")
  try {
    fsyncSync(descriptor)
  } finally {
    closeSync(descriptor)
  }
  if (proof) {
    // The exact staged bytes must be a self-contained, authenticated main DB before
    // touching the live database. Opening immutable ignores any stale staging sidecars.
    const staged = openSqliteFile(recoveryPath, { readOnly: true }, "immutable=1")
    try {
      staged.exec("BEGIN")
      requireMainIdentity(staged, proof.transactionId)
      requireHealthyPages(staged)
    } finally {
      staged.close()
    }
  }
  if (archiveLive) archiveInvalidLiveFile(dbPath, label)
  removeNativeSidecars(dbPath)
  renameSync(recoveryPath, dbPath)
}

/**
 * Open an existing standard SQLite/sql.js file or recover a legacy durable
 * snapshot candidate before switching the live database to WAL mode.
 */
export function openNativeSqliteDatabase(
  dbPath: string,
  label = "NativeSqlite",
  existingMain: boolean | string = false
): OpenNativeSqliteResult {
  const transactionId = typeof existingMain === "string" ? existingMain : undefined
  const requireExistingMain = existingMain !== false
  if (!requireExistingMain) mkdirSync(dirname(dbPath), { recursive: true })
  let proof: MainRecoveryProof | undefined
  if (requireExistingMain) {
    proof =
      startupMainProof?.databasePath === dbPath &&
      startupMainProof.transactionId === transactionId &&
      (!startupMainProof.cleanSignature ||
        (!!transactionId &&
          cleanMainSignature(dbPath, transactionId) === startupMainProof.cleanSignature)) &&
      startupMainProof.family === sqliteRecoveryFamilyKey(dbPath)
        ? startupMainProof
        : readMainRecoveryProof(dbPath, transactionId)
    startupMainProof = undefined
  }
  const candidates = getRecoveryCandidates(dbPath)
  const liveCandidate = candidates.find((candidate) => candidate.suffix === "")
  const selected = proof?.candidate ?? chooseRecoveryCandidate(candidates)

  if (!selected && liveCandidate) archiveInvalidLiveFile(dbPath, label)
  if (selected && selected.suffix !== "") {
    const archiveLive =
      !!liveCandidate && !(proof ? proof.liveValid : probeSqliteFile(liveCandidate.path, false))
    restoreCandidate(dbPath, selected.path, label, archiveLive, proof)
    console.warn(`[${label}] Recovered database from: ${selected.path}`)
  }

  // A proven database must still exist when SQLite opens it.
  const native = openSqliteFile(dbPath, {
    enableForeignKeyConstraints: false,
    timeout: 5_000
  }, proof ? "mode=rw" : undefined)
  try {
    if (proof) {
      native.exec("BEGIN")
      requireMainIdentity(native, transactionId)
      if (proof.candidate.suffix) requireHealthyPages(native)
      else if (sqliteRecoveryFamilyKey(dbPath) !== proof.family) {
        throw new Error("验证后主数据库或 WAL 已变化，请重新启动。")
      }
      native.exec("COMMIT")
    }
    native.exec("PRAGMA journal_mode = WAL")
    native.exec("PRAGMA synchronous = NORMAL")
    native.exec("PRAGMA busy_timeout = 5000")
  } catch (error) {
    native.close()
    throw error
  }

  return {
    database: new NativeSqliteAdapter(native),
    sourcePath: selected?.path ?? null,
    recovered: Boolean(selected && selected.suffix !== "")
  }
}

export const INITIAL_THREADS_SCHEMA = `
    CREATE TABLE IF NOT EXISTS threads (
      thread_id TEXT PRIMARY KEY,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL,
      metadata TEXT,
      status TEXT DEFAULT 'idle',
      thread_values TEXT,
      title TEXT
    )
  `

function stampInitialMain(db: DatabaseSync, proof: string): void {
  db.exec(
    "CREATE TABLE storage_migration_proofs_v1 (transaction_id TEXT PRIMARY KEY, first_thread TEXT)"
  )
  db.prepare(
    "INSERT INTO storage_migration_proofs_v1(transaction_id,first_thread) VALUES(?,NULL)"
  ).run(proof)
}

/** The durable registration intent is the only creation permit; it precedes locator publication. */
export function initializeFirstSelectedDatabase(root: string, id: string): void {
  const path = join(root, "cmbcoworkagent.sqlite")
  const proof = "initial-" + id
  const seed = join(root, ".cmb-initial-main-" + id)
  const live = lstatSync(path, { bigint: true, throwIfNoEntry: false })
  const staged = lstatSync(seed, { bigint: true, throwIfNoEntry: false })
  if (live) {
    // A crash can leave both names immediately after atomic, no-replace publication.
    if (
      staged &&
      live.isFile() &&
      staged.isFile() &&
      staged.dev === live.dev &&
      staged.ino === live.ino
    )
      unlinkSync(seed)
    preflightExistingMainDatabase(path, proof)
    return
  }
  if (
    SQLITE_RECOVERY_SUFFIXES.some((suffix) =>
      [suffix, suffix + "-wal", suffix + "-journal", suffix + "-shm"].some(
        (s) => s && lstatSync(path + s, { throwIfNoEntry: false })
      )
    )
  ) {
    preflightExistingMainDatabase(path, proof)
    return
  }
  if (staged) {
    if (!staged.isFile() || staged.nlink !== 1n) throw new Error("首次数据库暂存文件身份异常")
    unlinkSync(seed)
  }
  const fd = openSync(seed, "wx", 0o600)
  closeSync(fd)
  const db = openSqliteFile(seed, undefined, "mode=rw")
  try {
    db.exec("PRAGMA journal_mode=MEMORY; PRAGMA synchronous=FULL; BEGIN IMMEDIATE")
    db.exec(INITIAL_THREADS_SCHEMA)
    stampInitialMain(db, proof)
    db.exec("COMMIT")
  } finally {
    db.close()
  }
  linkSync(seed, path)
  unlinkSync(seed)
  preflightExistingMainDatabase(path, proof)
}

/** A pre-enrollment locator grants no right to initialize. Prefer a proven candidate, then
 * an unclaimed candidate with real thread history, even if a newer empty DB has a valid header. */
export function adoptFirstSelectedDatabase(root: string, id: string): string {
  const path = join(root, "cmbcoworkagent.sqlite")
  const proof = "initial-" + id
  try {
    preflightExistingMainDatabase(path, proof)
    return proof
  } catch {
    const old = readMainRecoveryProof(path, undefined, true)
    const db = openSqliteFile(old.candidate.path, undefined, "mode=rw")
    try {
      db.exec("PRAGMA trusted_schema=OFF; PRAGMA synchronous=FULL; BEGIN IMMEDIATE")
      if (
        sqliteRecoveryFamilyKey(path) !== old.family ||
        !db.prepare("SELECT 1 FROM threads LIMIT 1").get()
      )
        throw new Error("旧主数据库已变化，请重新启动。")
      stampInitialMain(db, proof)
      db.exec("COMMIT")
    } finally {
      db.close()
    }
    return proof
  }
}

/** The default desktop may have a legitimately empty history. Bind its already-open handle
 * before registering the location, so cancelling the move preserves that exact database. */
export function claimRunningMainDatabase(database: NativeSqliteAdapter, root: string): string {
  const id = database.withImmediateWriteTransaction(() => {
    database.run(
      "CREATE TABLE IF NOT EXISTS storage_migration_proofs_v1 (transaction_id TEXT PRIMARY KEY, first_thread TEXT)"
    )
    const prior = database.exec(
      "SELECT transaction_id FROM storage_migration_proofs_v1 WHERE transaction_id LIKE 'initial-%' LIMIT 1"
    )[0]?.values[0]?.[0]
    if (typeof prior === "string" && /^initial-[0-9a-f-]{36}$/i.test(prior)) return prior.slice(8)
    const id = randomUUID()
    database.run(
      "INSERT INTO storage_migration_proofs_v1(transaction_id,first_thread) VALUES(?, NULL)",
      ["initial-" + id]
    )
    return id
  })
  preflightExistingMainDatabase(join(root, "cmbcoworkagent.sqlite"), "initial-" + id)
  return id
}
