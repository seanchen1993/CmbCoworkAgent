import { openSqliteFile } from "../db/sqlite-file"
import { randomUUID } from "node:crypto"
import {
  closeSync,
  fsyncSync,
  lstatSync,
  mkdirSync,
  openSync,
  readdirSync,
  readSync,
  readFileSync,
  realpathSync,
  renameSync,
  statSync,
  unlinkSync,
  writeFileSync
} from "node:fs"
import { homedir } from "node:os"
import { dirname, isAbsolute, join, normalize, relative, resolve, sep } from "node:path"
import { SQLITE_RECOVERY_SUFFIXES } from "../db/sqlite-recovery-family"

import type { ManagedStorageMove } from "../../shared/managed-storage-path"
import { assertOutsideInstallation } from "./installation-paths"
import { assertOutsideRetainedCopies } from "./retained-roots"

export const DATASET_MARKER = ".cmb-storage-dataset-v1.json"

export interface StorageLocation {
  threadRegistryId?: string
  managedMoves?: ManagedStorageMove[]
  initialMainEnrolled?: true | "existing"
  root: string
  source: "environment" | "default" | "selection"
  datasetId?: string
  lastTransactionId?: string
  generation: number
  allowLegacyHomeReads: boolean
}

interface LocationRecord {
  initialMainEnrolled?: true | "existing"
  version: 1 | 2
  threadRegistryId?: string
  datasetId: string
  generation: number
  root: string
  rootIdentity: string
  retiredRoots: string[]
  promotedLegacyRequirementRoots?: string[]
  lastTransactionId?: string
}

const identifier = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i

export function getStorageControlDir(): string {
  const base = process.env.LOCALAPPDATA?.trim()
  const session = process.env.CMB_STORAGE_RECOVERY_SESSION
  if (session && !identifier.test(session)) throw new Error("独立会话标识无效。")
  return join(
    base && isAbsolute(base) ? base : join(homedir(), "AppData", "Local"),
    "CmbCoworkAgent",
    session ? "storage-recovery-" + session : "storage"
  )
}

export function getDefaultStorageRoot(): string {
  let home = homedir()
  if (process.platform === "win32") {
    // The profile can be exposed under its short name or a directory alias. Use
    // the same parent spelling before and after enrollment, without following a
    // replacement link at the data directory itself.
    try { home = realpathSync.native(home) }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error }
  }
  return join(home, ".cmbcoworkagent")
}

export function equalStoragePaths(left: string, right: string): boolean {
  return relative(resolve(left), resolve(right)) === ""
}

function isWithin(parent: string, child: string): boolean {
  const rel = relative(parent, child)
  return rel === "" || (rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel))
}

export function assertSeparateFromStorageControl(root: string): void {
  const control = getStorageControlDir()
  if (isWithin(root, control) || isWithin(control, root)) {
    throw new Error("数据目录与应用定位目录重叠，请选择其他位置。")
  }
}

function optionalFile(file: string): string | undefined {
  try {
    const entry = lstatSync(file)
    if (!entry.isFile() || entry.nlink !== 1 || entry.size > 128 * 1024) {
      throw new Error("存储定位文件类型或大小异常。")
    }
    return readFileSync(file, "utf8")
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined
    throw error
  }
}

function durableReplace(path: string, content: string): void {
  const tmp = `${path}.${randomUUID()}.tmp`
  const fd = openSync(tmp, "wx", 0o600)
  try {
    try {
      writeFileSync(fd, content, "utf8")
      fsyncSync(fd)
    } finally {
      closeSync(fd)
    }
    renameSync(tmp, path)
  } catch (error) {
    try {
      unlinkSync(tmp)
    } catch {
      /* Preserve the original write/rename failure. */
    }
    throw error
  }
}

function locatorPath(): string {
  return join(getStorageControlDir(), "location.json")
}

function validRoot(value: unknown): value is string {
  return typeof value === "string" && isAbsolute(value) && normalize(value) === value
}

function parseRecord(raw: string): LocationRecord {
  const row = JSON.parse(raw)
  if (
    !row ||
    ![1, 2].includes(row.version) ||
    (row.version === 2 ? !identifier.test(row.threadRegistryId ?? "") : row.threadRegistryId !== undefined) ||
    !validRoot(row.root) ||
    !identifier.test(row.datasetId) ||
    !Number.isSafeInteger(row.generation) ||
    row.generation < 1 ||
    typeof row.rootIdentity !== "string" ||
    !row.rootIdentity ||
    !Array.isArray(row.retiredRoots) ||
    !row.retiredRoots.every(validRoot) ||
    (row.promotedLegacyRequirementRoots !== undefined &&
      (!Array.isArray(row.promotedLegacyRequirementRoots) ||
        !row.promotedLegacyRequirementRoots.every((p: unknown) => row.retiredRoots.includes(p)))) ||
    (row.lastTransactionId !== undefined && typeof row.lastTransactionId !== "string") ||
    (row.initialMainEnrolled !== undefined &&
      row.initialMainEnrolled !== true &&
      row.initialMainEnrolled !== "existing") ||
    (row.generation > 1 && !row.lastTransactionId?.trim())
  ) {
    throw new Error("存储定位记录损坏或所用版本过新。")
  }
  return row as LocationRecord
}

function readRecord(control = getStorageControlDir()): LocationRecord | undefined {
  const path = join(control, "location.json")
  const raw = optionalFile(path)
  if (raw !== undefined) {
    const record = parseRecord(raw)
    const witness = optionalFile(path + ".authority")
    if (witness !== undefined) {
      const acknowledged = parseRecord(witness)
      if (
        record.threadRegistryId !== acknowledged.threadRegistryId ||
        record.generation !== acknowledged.generation ||
        record.datasetId !== acknowledged.datasetId ||
        record.lastTransactionId !== acknowledged.lastTransactionId ||
        record.initialMainEnrolled !== acknowledged.initialMainEnrolled ||
        !equalStoragePaths(record.root, acknowledged.root) ||
        record.rootIdentity !== acknowledged.rootIdentity ||
        JSON.stringify(record.retiredRoots) !== JSON.stringify(acknowledged.retiredRoots) ||
        JSON.stringify(record.promotedLegacyRequirementRoots ?? []) !==
          JSON.stringify(acknowledged.promotedLegacyRequirementRoots ?? [])
      ) {
        throw new Error("存储定位记录与最新提交凭据不一致。")
      }
    }
    return record
  }
  if (
    optionalFile(`${path}.previous`) !== undefined ||
    optionalFile(`${path}.authority`) !== undefined ||
    optionalFile(join(control, "migration.json")) !== undefined
  )
    throw new Error("缺少当前存储定位记录，请恢复该记录。")
  return undefined
}

const registrationPath = () => join(getStorageControlDir(), "initial-location.json")

export function hasPendingStorageRegistration(): boolean {
  return optionalFile(registrationPath()) !== undefined
}

/** Only the owner of the fixed desktop lease finishes a first selection. The intent precedes
 * both marker and pointer so a crash during first enrollment cannot create an orphan. */
type InitializeFirstDatabase = (root: string, id: string) => void

export function finishStorageRegistration(initialize?: InitializeFirstDatabase): void {
  const intent = optionalFile(registrationPath())
  if (intent === undefined) return
  if (process.env.CMB_COWORK_AGENT_HOME?.trim())
    throw new Error("请从最初选择数据位置的部署环境继续。")
  const record = parseRecord(intent)
  let current: LocationRecord | undefined
  try {
    current = readRecord()
  } catch (error) {
    // Transition can stop after publishing the new authority witness but before its pointer.
    if (
      optionalFile(locatorPath()) !== undefined ||
      optionalFile(locatorPath() + ".previous") !== undefined ||
      optionalFile(locatorPath() + ".authority") !== JSON.stringify(record)
    )
      throw error
  }
  if (
    record.generation !== 1 ||
    record.retiredRoots.length ||
    record.lastTransactionId ||
    directoryIdentity(record.root) !== record.rootIdentity ||
    (current &&
      (current.datasetId !== record.datasetId ||
        current.generation !== 1 ||
        current.initialMainEnrolled !== record.initialMainEnrolled ||
        current.rootIdentity !== record.rootIdentity ||
        !equalStoragePaths(current.root, record.root)))
  ) {
    throw new Error("首次设置的目标目录身份已改变，请检查存储位置。")
  }
  const marker = readMarker(record.root)
  if (marker && marker !== record.datasetId) throw new Error("首次设置的目标数据集已改变。")
  if (!marker)
    durableReplace(
      join(record.root, DATASET_MARKER),
      JSON.stringify({
        version: 1,
        datasetId: record.datasetId
      })
    )
  if (!current && record.initialMainEnrolled === true) {
    if (!initialize) throw new Error("请从桌面入口继续首次数据库初始化。")
    initialize(record.root, record.datasetId)
  }
  if (!current) storeRecord(record)
  unlinkSync(registrationPath())
}

function storeRecord(record: LocationRecord, previous?: LocationRecord): void {
  mkdirSync(getStorageControlDir(), { recursive: true, mode: 0o700 })
  const path = locatorPath()
  if (previous) durableReplace(`${path}.previous`, JSON.stringify(previous))
  // A crash after this point is recovered by the registration intent or committing journal.
  // Unlike .previous this is written only after the target was fully validated.
  durableReplace(`${path}.authority`, JSON.stringify(record))
  durableReplace(path, JSON.stringify(record))
}

function directoryIdentity(root: string): string {
  if (!equalStoragePaths(realpathSync.native(root), root)) {
    throw new Error("数据目录的真实位置已改变，请检查驱动器或目录链接。")
  }
  const stat = statSync(root, { bigint: true })
  if (!stat.isDirectory()) throw new Error("数据目录不可用。")
  return `${stat.dev}:${stat.ino}`
}

function readMarker(root: string): string | undefined {
  const raw = optionalFile(join(root, DATASET_MARKER))
  if (raw === undefined) return undefined
  const value = JSON.parse(raw)
  if (value?.version !== 1 || !identifier.test(value.datasetId)) {
    throw new Error("数据集身份文件损坏。")
  }
  return value.datasetId
}

function validateActive(row: LocationRecord): void {
  if (directoryIdentity(row.root) !== row.rootIdentity || readMarker(row.root) !== row.datasetId) {
    throw new Error("数据目录的卷、目录或数据集身份已改变，已暂停启动。")
  }
  if (row.generation > 1) assertMigratedMainDatabase(row.root)
}

// Every committed migration validates a nonempty main SQLite database. Its absence must never
// turn an active dataset into a new install. Full SQLite probing remains in normal recovery.
export function assertMigratedMainDatabase(root: string): void {
  const signature = Buffer.from("SQLite format 3\0", "ascii")
  for (const suffix of SQLITE_RECOVERY_SUFFIXES) {
    const path = join(root, "cmbcoworkagent.sqlite" + suffix)
    try {
      const entry = lstatSync(path)
      if (!entry.isFile() || entry.size < 100) continue
      const file = openSync(path, "r")
      try {
        const head = Buffer.alloc(signature.length)
        if (readSync(file, head, 0, head.length, 0) === head.length && head.equals(signature))
          return
      } finally {
        closeSync(file)
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error
    }
  }
  throw new Error("已迁移数据集缺少可用的主数据库及恢复候选。请从备份恢复后重试。")
}

export function protectedThreadLibraryRoots(id: string, control = getStorageControlDir()): string[] {
  const db = openSqliteFile(join(control, "thread-libraries.sqlite"), { readOnly: true })
  try {
    if (db.prepare("SELECT id FROM settings").get()?.id !== id) throw new Error("会话登记库身份不符")
    return db.prepare("SELECT root FROM libraries").all().map(row => String(row.root))
  } finally { db.close() }
}

function assertOutsideThreadLibraries(path: string, record?: LocationRecord, control?: string): void {
  // Check both the literal path (including detached registered drives) and aliases.
  let current = resolve(path)
  const rest: string[] = []
  while (true) {
    try { current = resolve(realpathSync.native(current), ...rest); break }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error
      const parent = dirname(current)
      if (parent === current) { current = resolve(path); break }
      rest.unshift(relative(parent,current)); current = parent
    }
  }
  if (record?.threadRegistryId && protectedThreadLibraryRoots(record.threadRegistryId, control)
      .some(lib => [path,current].some(p => isWithin(lib,p) || isWithin(p,lib))))
    throw new Error("业务数据目录不能与已登记的会话库重叠")
  for (let directory = current; ; directory = dirname(directory)) {
    if (optionalFile(join(directory, ".cmb-thread-library.json")) !== undefined)
      throw new Error("会话库不能用作业务数据目录")
    if (dirname(directory) === directory) break
  }
}

/** Uncached for startup, recovery and control-plane reads. */
export function getStorageLocation(): StorageLocation {
  const session = process.env.CMB_STORAGE_RECOVERY_SESSION
  if (session) {
    const root = process.env.CMB_COWORK_AGENT_HOME?.trim()
    if (!identifier.test(session) || !root || !validRoot(root)) {
      throw new Error("独立会话位置无效。")
    }
    const sharedControl = join(dirname(getStorageControlDir()), "storage")
    const authority = optionalFile(join(sharedControl,"location.json.authority"))
    assertOutsideThreadLibraries(root, authority ? parseRecord(authority) : undefined, sharedControl)
    const proof = JSON.parse(optionalFile(join(root, ".cmb-independent-session")) ?? "null")
    if (
      proof?.id !== session ||
      proof.rootIdentity !== directoryIdentity(root) ||
      !equalStoragePaths(proof.root, root) ||
      readMarker(root)
    ) {
      throw new Error("独立会话的数据目录与创建记录不匹配。")
    }
    return { root, source: "environment", generation: 0, allowLegacyHomeReads: false }
  }
  const record = readRecord()
  const configured = process.env.CMB_COWORK_AGENT_HOME?.trim()
  const root = configured ? resolve(configured) : (record?.root ?? getDefaultStorageRoot())
  if (configured) assertOutsideThreadLibraries(root, record)
  if (record && equalStoragePaths(record.root, root)) {
    validateActive(record)
    return {
      root,
      source: configured ? "environment" : "selection",
      datasetId: record.datasetId,
      threadRegistryId: record.threadRegistryId,
      initialMainEnrolled: record.initialMainEnrolled,
      lastTransactionId: record.lastTransactionId,
      generation: record.generation,
      managedMoves: record.retiredRoots.map(source => ({
        source,
        target: root,
        ...(record.promotedLegacyRequirementRoots?.includes(source)
          ? { legacyRequirementsPromoted: true }
          : {})
      })),
      allowLegacyHomeReads: false
    }
  }
  if (record) {
    let effective = root
    try {
      effective = realpathSync.native(root)
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error
    }
    if (
      record.retiredRoots.some(
        (p) => equalStoragePaths(p, root) || equalStoragePaths(p, effective)
      ) ||
      readMarker(root) === record.datasetId
    ) {
      throw new Error("部署指定的目录属于已迁移的数据集，请检查数据位置。")
    }
  } else if (readMarker(root)) {
    throw new Error("发现已登记的数据集，但缺少其定位记录。请恢复定位记录后重试。")
  }
  return {
    root,
    source: configured ? "environment" : "default",
    generation: 0,
    allowLegacyHomeReads: !record
  }
}

export function getActiveRootForMigration(): string {
  return getStorageLocation().root
}

/** An update changes the shared installation even if this process uses a deployment override. */
export function requiresStorageLocationProtocol(): boolean {
  if (process.env.CMB_STORAGE_RECOVERY_SESSION) return true
  const record = readRecord()
  return (
    !!record && (Boolean(record.threadRegistryId) || record.generation > 1 || !equalStoragePaths(record.root, getDefaultStorageRoot()))
  )
}

export function registeredThreadLibraryDataset() {
  const control = process.env.CMB_STORAGE_RECOVERY_SESSION ? join(dirname(getStorageControlDir()), "storage") : getStorageControlDir()
  const record = readRecord(control)
  return record?.threadRegistryId ? { root: record.root, id: record.threadRegistryId, control } : undefined
}

type RecoveryJournal = {
  legacyRequirementsPromoted?: boolean
  id: string
  datasetId: string
  generation: number
  phase: string
  source: string
  target: string
  sourceId: string
  payloadId?: string
}

function recoveryEvidence(): LocationRecord {
  const path = locatorPath()
  const raw = optionalFile(path)
  if (raw) {
    let version: unknown
    try {
      const pointer = JSON.parse(raw)
      version = pointer?.version === 2 && !identifier.test(pointer.threadRegistryId ?? "") ? Infinity : pointer?.version
    } catch {
      /* Truncated pointer. */
    }
    if (typeof version === "number" && version !== 1 && version !== 2)
      throw new Error("请使用支持该存储版本的应用。")
  }
  const exact = optionalFile(path + ".authority")
  const backup = optionalFile(path + ".previous")
  if (!exact && !backup) throw new Error("没有足以验证活动数据集的定位凭据。")
  let candidate = parseRecord((exact ?? backup)!)
  const previous = backup ? parseRecord(backup) : undefined
  if (
    previous &&
    (previous.datasetId !== candidate.datasetId || previous.generation > candidate.generation)
  ) {
    throw new Error("存储定位凭据的代次互相冲突。")
  }
  const control = getStorageControlDir()
  const names = readdirSync(control).filter(
    (name) => name === "migration.json" || /^migration-[0-9a-f-]{36}\.json$/i.test(name)
  )
  if (names.length && !names.includes("migration.json")) throw new Error("缺少最新迁移事务。")
  const journals: RecoveryJournal[] = []
  for (const name of names) {
    const j = JSON.parse(optionalFile(join(control, name)) ?? "null")
    if (
      j?.version !== 1 ||
      (j.legacyRequirementsPromoted !== undefined && typeof j.legacyRequirementsPromoted !== "boolean") ||
      !identifier.test(j.id) ||
      j.datasetId !== candidate.datasetId ||
      !Number.isSafeInteger(j.generation) ||
      j.generation < 1 ||
      !validRoot(j.source) ||
      !validRoot(j.target) ||
      equalStoragePaths(j.source, j.target) ||
      typeof j.sourceId !== "string" ||
      !j.sourceId ||
      ![
        "prepared",
        "copying",
        "validating",
        "committing",
        "cancelling",
        "completed",
        "released",
        "cancelled"
      ].includes(j.phase) ||
      (name !== "migration.json" &&
        (name !== `migration-${j.id}.json` || !["completed", "released"].includes(j.phase)))
    )
      throw new Error("迁移恢复凭据不完整。")
    journals.push(j)
  }
  journals.sort((a, b) => a.generation - b.generation)
  let proven = Boolean(exact)
  for (const j of journals) {
    const completed = j.phase === "completed" || j.phase === "released"
    if (j.generation + 1 < candidate.generation && completed) continue
    if (j.generation + 1 === candidate.generation && (completed || j.phase === "committing")) {
      if (
        candidate.lastTransactionId !== j.id ||
        !equalStoragePaths(candidate.root, j.target) ||
        candidate.rootIdentity !== j.payloadId
      )
        throw new Error("迁移目标凭据存在冲突。")
      proven = true
      continue
    }
    if (
      j.generation !== candidate.generation ||
      !equalStoragePaths(j.source, candidate.root) ||
      j.sourceId !== candidate.rootIdentity
    )
      throw new Error("迁移历史存在缺失或分支。")
    if (completed) {
      if (typeof j.payloadId !== "string" || !j.payloadId) throw new Error("缺少已提交目标身份。")
      assertOutsideRetainedCopies(j.target, candidate.retiredRoots)
      candidate = {
        ...candidate,
        root: j.target,
        rootIdentity: j.payloadId,
        generation: candidate.generation + 1,
        lastTransactionId: j.id,
        ...retireDataRoot(candidate, j.source, j.target, j.legacyRequirementsPromoted)
      }
      proven = true
    } else if (j.phase === "committing") {
      throw new Error("当前凭据无法确认提交结果。请保全数据并恢复最新定位记录。")
    } else {
      proven = true
    }
  }
  if (!proven) throw new Error("旧定位备份无法单独证明当前可写数据集。")
  return candidate
}

function readRecoveryRecord(): LocationRecord {
  try {
    const current = readRecord()
    if (current) return current
  } catch {
    /* Reconstruct from the independent control evidence below. */
  }
  return recoveryEvidence()
}

/** Read authority without opening the unavailable root. Recovery uses this only as a hint. */
export function storageRecoveryRoot(): string | undefined {
  try {
    return readRecoveryRecord().root
  } catch {
    return undefined
  }
}

export function identifyRecoveryDirectory(directory: string): string {
  const record = readRecoveryRecord()
  if (
    !record ||
    directoryIdentity(directory) !== record.rootIdentity ||
    readMarker(directory) !== record.datasetId
  )
    throw new Error("所选目录的卷或数据集身份不匹配。")
  return record.root
}

/** Caller holds the control lease. Selection, evidence and physical identity must still match. */
export function repairStorageLocation(directory: string): void {
  if (process.env.CMB_COWORK_AGENT_HOME?.trim()) throw new Error("部署环境不可修改数据位置。")
  const record = readRecoveryRecord()
  if (!equalStoragePaths(directory, record.root)) throw new Error("请将原卷恢复到登记的原路径。")
  assertOutsideRetainedCopies(record.root, record.retiredRoots)
  validateActive(record)
  storeRecord(record)
}

export function needsStorageLocationRepair(): boolean {
  try {
    return !readRecord()
  } catch {
    return true
  }
}

export function validateIndependentRoot(directory: string): void {
  assertOutsideInstallation(directory)
  assertSeparateFromStorageControl(directory)
  let record: LocationRecord | undefined
  try {
    record = readRecoveryRecord()
  } catch {
    /* A fully independent empty dataset remains possible. */
  }
  assertOutsideThreadLibraries(directory, record)
  const protectedRoots = [
    getDefaultStorageRoot(),
    ...(record ? [record.root, ...record.retiredRoots] : [])
  ]
  if (protectedRoots.some((root) => isWithin(root, directory) || isWithin(directory, root))) {
    throw new Error("请在已登记数据集之外选择独立位置。")
  }
  for (let parent = dirname(directory); ; parent = dirname(parent)) {
    if (optionalFile(join(parent, DATASET_MARKER)) !== undefined ||
        optionalFile(join(parent, ".cmb-thread-library.json")) !== undefined) {
      throw new Error("请在已登记数据集之外选择独立位置。")
    }
    if (dirname(parent) === parent) break
  }
}

/** This process-local override survives relaunch. Normal shortcuts retain their original authority. */
export function bindIndependentSession(directory: string): void {
  validateIndependentRoot(directory)
  if (readdirSync(directory).length) throw new Error("独立会话必须使用新建空目录。")
  const id = randomUUID()
  const proof = JSON.stringify({ id, root: directory, rootIdentity: directoryIdentity(directory) })
  durableReplace(join(directory, ".cmb-independent-session"), proof)
  process.env.CMB_COWORK_AGENT_HOME = directory
  process.env.CMB_STORAGE_RECOVERY_SESSION = id
}

function registerDataRoot(
  root: string,
  initialize?: InitializeFirstDatabase,
  claimedId?: string
): LocationRecord {
  assertSeparateFromStorageControl(root)
  assertOutsideThreadLibraries(root)
  const rootIdentity = directoryIdentity(root)
  const previousMarker = readMarker(root)
  if (claimedId && previousMarker && previousMarker !== claimedId)
    throw new Error("活动数据库与目录登记身份不一致。")
  const datasetId = claimedId ?? previousMarker ?? randomUUID()
  const record: LocationRecord = {
    version: 1,
    datasetId,
    root,
    generation: 1,
    ...(initialize && { initialMainEnrolled: true as const }),
    ...(claimedId && { initialMainEnrolled: "existing" as const }),
    rootIdentity,
    retiredRoots: []
  }
  mkdirSync(getStorageControlDir(), { recursive: true, mode: 0o700 })
  if (hasPendingStorageRegistration()) throw new Error("首次存储选择尚未完成，请重新启动。")
  durableReplace(registrationPath(), JSON.stringify(record))
  finishStorageRegistration(initialize)
  return record
}

/** Existing deployments and retained old copies can predate placement checks. */
export function updateProtectedStorageRoots(): string[] {
  const record = readRecord()
  const trace = process.env.CMB_COWORK_TRACES_DIR?.trim()
  const roots = [getStorageLocation().root, getStorageControlDir(), getDefaultStorageRoot()]
  if (trace) roots.push(resolve(trace))
  if (record) {
    roots.push(record.root)
    for (const path of record.retiredRoots) {
      try {
        lstatSync(path)
        roots.push(path)
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error
      }
    }
  }
  return [...new Set(roots)]
}

/** The caller owns the desktop storage lease while changing the selection. */
export function ensureStorageDataset(claimRunning?: (root: string) => string): {
  root: string
  datasetId: string
  generation: number
} {
  if (process.env.CMB_COWORK_AGENT_HOME?.trim()) throw new Error("数据位置由部署环境管理。")
  const record = readRecord()
  if (record) {
    validateActive(record)
    return { root: record.root, datasetId: record.datasetId, generation: record.generation }
  }
  const root = realpathSync.native(getDefaultStorageRoot())
  return registerDataRoot(root, undefined, claimRunning?.(root))
}

export function registerFirstStorageRoot(root: string, initialize?: InitializeFirstDatabase): void {
  assertOutsideInstallation(root)
  if (process.env.CMB_COWORK_AGENT_HOME?.trim() || readRecord()) {
    throw new Error("数据位置已配置，请重新启动。")
  }
  registerDataRoot(realpathSync.native(root), initialize)
}

export function acknowledgeInitialMain(location: StorageLocation): void {
  const record = readRecord()
  if (
    !record ||
    record.generation !== 1 ||
    record.datasetId !== location.datasetId ||
    !equalStoragePaths(record.root, location.root)
  )
    throw new Error("首次主数据库登记身份已改变。")
  if (!record.initialMainEnrolled) storeRecord({ ...record, initialMainEnrolled: true }, record)
}

/** All data checks happen before this atomic authority change. No destination writes afterward
 * are needed to establish authority. The journal can repeat the commit after a crash. */
export function commitStorageRoot(
  source: string,
  target: string,
  transactionId: string,
  legacyRequirementsPromoted = false
): void {
  if (process.env.CMB_COWORK_AGENT_HOME?.trim()) throw new Error("数据位置由部署环境管理。")
  if (!transactionId || !validRoot(target)) throw new Error("无效的存储迁移目标。")
  assertSeparateFromStorageControl(target)
  const record = readRecord()
  if (!record) throw new Error("缺少源数据集定位记录。")
  assertOutsideRetainedCopies(target, record.retiredRoots)
  validateActive(record)
  if (record.lastTransactionId === transactionId && equalStoragePaths(record.root, target)) return
  if (
    !equalStoragePaths(record.root, source) ||
    equalStoragePaths(source, target) ||
    readMarker(target) !== record.datasetId
  )
    throw new Error("源或目标数据集身份与迁移不符。")
  const rootIdentity = directoryIdentity(target)

  storeRecord(
    {
      ...record,
      root: target,
      generation: record.generation + 1,
      rootIdentity,
      lastTransactionId: transactionId,
      ...retireDataRoot(record, source, target, legacyRequirementsPromoted)
    },
    record
  )
}

function retireDataRoot(
  record: LocationRecord,
  source: string,
  target: string,
  promoted = false
): Pick<LocationRecord, "retiredRoots" | "promotedLegacyRequirementRoots"> {
  const retiredRoots = record.retiredRoots.filter((path) => !equalStoragePaths(path, target))
  if (!retiredRoots.some((path) => equalStoragePaths(path, source))) retiredRoots.push(source)
  const promotedRoots = retiredRoots.filter(path =>
    promoted || record.promotedLegacyRequirementRoots?.includes(path)
  )
  return { retiredRoots, promotedLegacyRequirementRoots: promotedRoots }
}


// Publish only after the registry is durable. Older clients reject the v2 pointer before
// opening the primary database. Recovery uses the same authority witness as whole-root moves.
export function enableThreadStorageProtocol(root: string, registryId: string): void {
  const record = readRecord()
  if (!record || !equalStoragePaths(root, record.root) || !identifier.test(registryId))
    throw new Error("会话库与当前数据集不一致")
  validateActive(record)
  if (record.threadRegistryId === registryId) return
  if (record.threadRegistryId) throw new Error("会话库登记身份已改变")
  storeRecord({ ...record, version: 2, threadRegistryId: registryId }, record)
}
