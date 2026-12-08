import { getStorageControlDir } from "../storage-management/location"
export { verifyThreadStorageRegistry } from "./routes"
import { randomUUID } from "node:crypto"
import { lstatSync, watch } from "node:fs"
import {
  link,
  lstat,
  mkdir,
  open,
  readFile,
  readdir,
  rename,
  rmdir,
  unlink
} from "node:fs/promises"
import { basename, dirname, isAbsolute, join, normalize, relative, sep } from "node:path"
import {
  copyManifest,
  createPrivateDataDirectory,
  directoryIdentity,
  exists,
  hashStableFile,
  reserveSpace,
  restoreReadOnlyFiles,
  writeJsonAtomic,
  type FileEntry,
  type TreeManifest
} from "../storage-migration/filesystem"
import {
  releaseSourceSqliteFamily,
  sqliteFamilyName,
  sqliteFamilyReleasePaths
} from "../storage-migration/source-sqlite-release"
import { WindowsStorageInspection } from "../storage-migration/windows-stream-inspection"
import { withWindowsSharingRetry } from "../storage-migration/staged-file-rename"
import {
  matchesCheckpointFamily,
  proveWithdrawalSource,
  sameCheckpointRecoveryOrder
} from "./withdrawal-source-proof"
import { sqliteDurableVariantBase, sqliteQuarantineVariantBase } from "../utils/sqlite-durable-file"
import {
  setThreadStorageRoutes,
  threadStorageAssignedRoot,
  threadStorageOwnerId,
  threadStorageRoot,
  validateThreadStorageRoot
} from "./routes"

export interface ThreadTransferOwner {
  id: string
  projectDirs: string[]
  imageDir?: string
}

type Owner = ThreadTransferOwner & { source: string; rootId: string }
type Snapshot = { tree: TreeManifest; ids: Record<string, string>; reclaimable: number }
type Group = { source: string; units: string[]; snapshot: Snapshot }
type Journal = {
  version: 1
  transaction: string
  primaryId: string
  target: string
  targetId: string
  owners: Owner[]
  payloadId?: string
  stageId?: string
  phase: "prepared" | "publishing" | "committed" | "cancelling"
  groups?: Group[]
  publication?: Record<string, string>
}

const journalName = ".cmb-thread-transfer.json"
const abandonedPrefix = ".cmb-thread-abandoned-"
const safeId = /^[A-Za-z0-9_-]+$/
const validIdentity = /^\d+:\d+$/
const uuid = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/
const stagePath = (j: Journal) => join(j.target, ".cmb-thread-stage-" + j.transaction)
const payloadPath = (j: Journal) => join(stagePath(j), "payload")
const retainedDir = "withdrawn"
const key = (name: string) => (process.platform === "win32" ? name.toLowerCase() : name)
const same = (a: string, b: string) => relative(a, b) === ""
const enoent = (e: unknown) => (e as NodeJS.ErrnoException).code === "ENOENT"

function checkOwner(owner: ThreadTransferOwner) {
  if (
    !owner ||
    typeof owner.id !== "string" ||
    !safeId.test(owner.id) ||
    !Array.isArray(owner.projectDirs)
  ) {
    throw new Error("会话迁移记录无效")
  }
  if (threadStorageOwnerId(owner.id) !== owner.id) throw new Error("必须迁移完整会话家族")
  for (const name of owner.projectDirs) {
    if (typeof name !== "string" || !/^projects[\\/][a-zA-Z0-9-]+[\\/][a-zA-Z0-9-]+$/.test(name)) {
      throw new Error("会话项目数据目录无效")
    }
  }
  if (
    owner.imageDir !== undefined &&
    (typeof owner.imageDir !== "string" || !/^chat-images[\\/][a-f0-9]{64}$/.test(owner.imageDir))
  ) {
    throw new Error("会话图片目录无效")
  }
}

function checkpointMatches(name: string, owners: Owner[]) {
  const id = sqliteDurableVariantBase(name) ?? sqliteQuarantineVariantBase(name)
  if (!id) return false
  return owners.some((owner) => threadStorageOwnerId(id) === owner.id)
}

function ownedDirNames(owners: Owner[]) {
  return owners
    .flatMap((owner) => [...owner.projectDirs, ...(owner.imageDir ? [owner.imageDir] : [])])
    .map((name) => normalize(name))
}

function safeRelative(name: string) {
  return (
    typeof name === "string" &&
    name.length > 0 &&
    !isAbsolute(name) &&
    name === normalize(name) &&
    !name.split(sep).some((part) => !part || part === "." || part === ".." || /[:\0]/.test(part))
  )
}

function checkUnits(units: string[], owners: Owner[]) {
  const directories = new Set(ownedDirNames(owners))
  for (const unit of units) {
    if (
      !safeRelative(unit) ||
      !(
        directories.has(unit) ||
        (dirname(unit) === "threads" && checkpointMatches(basename(unit), owners))
      )
    ) {
      throw new Error("会话迁移清单超出所选范围")
    }
  }
}

async function assertRoot(primary: string, path: string, expected?: string) {
  await validateThreadStorageRoot(primary, path)
  const id = await directoryIdentity(path)
  if (expected && expected !== id) throw new Error("会话存储目录身份已改变，请重新连接原磁盘")
  return id
}

async function ownersFor(primary: string, selected: ThreadTransferOwner[], target: string) {
  if (!Array.isArray(selected) || !selected.length) throw new Error("请选择要迁移的会话")
  selected.forEach(checkOwner)
  if (new Set(selected.map((row) => key(row.id))).size !== selected.length) {
    throw new Error("请选择互不重复的会话")
  }
  const result: Owner[] = []
  const roots = new Map<string, string>()
  for (const owner of selected) {
    const source = threadStorageRoot(primary, owner.id)
    if (same(source, target)) throw new Error("所选会话已在目标数据位置")
    const rootId = roots.get(source) ?? (await assertRoot(primary, source))
    roots.set(source, rootId)
    result.push({
      id: owner.id,
      projectDirs: owner.projectDirs,
      imageDir: owner.imageDir,
      source,
      rootId
    })
  }
  return result
}

async function unitsFor(source: string, owners: Owner[]) {
  const units: string[] = []
  for (const dir of new Set(ownedDirNames(owners))) {
    if (await exists(join(source, dir))) units.push(dir)
  }
  const threads = join(source, "threads")
  if (await exists(threads)) {
    await directoryIdentity(threads)
    for (const file of await readdir(threads)) {
      if (checkpointMatches(file, owners)) units.push(join("threads", file))
    }
  }
  return units.sort()
}

function sameFileVersion(left: FileEntry, right: FileEntry) {
  return (
    left.id === right.id &&
    left.changed === right.changed &&
    left.size === right.size &&
    left.modified === right.modified
  )
}

// Capture only owned subtrees, and never traverse a directory through an alias. Preview
// needs sizes, not file bytes. The offline pass also checks ADS, fingerprints every file
// and records source identities for selective release.
async function snapshot(
  root: string,
  units: string[],
  hash: boolean,
  inspection?: WindowsStorageInspection,
  signal?: AbortSignal,
  previous?: TreeManifest
) {
  const tree: TreeManifest = { files: [], directories: [], directoryTimes: Object.create(null) }
  const ids: Record<string, string> = Object.create(null)
  const proofs = new Map(previous?.files.map((f) => [f.name, f]))
  let reclaimable = 0
  async function visit(name: string) {
    signal?.throwIfAborted()
    if (!safeRelative(name)) throw new Error("会话资料包含无法确认的路径")
    const path = join(root, name)
    const st = await lstat(path, { bigint: true })
    if (st.isSymbolicLink() || (!st.isFile() && !st.isDirectory())) {
      throw new Error("会话资料包含链接或特殊文件：" + name)
    }
    if (inspection && (await inspection.mustPreserve(path, signal))) {
      throw new Error("会话资料包含无法安全复制的文件属性或数据流：" + name)
    }
    if (st.isDirectory()) {
      ids[name] = await directoryIdentity(path)
      tree.directories.push(name)
      tree.directoryTimes[name] = Number(st.mtimeNs) / 1e9
      for (const child of (await readdir(path)).sort()) await visit(join(name, child))
    } else {
      if ((!hash || inspection) && st.nlink !== 1n)
        throw new Error("会话资料包含多个文件共用的硬链接：" + name)
      const metadata = {
        name,
        size: Number(st.size),
        modified: Number(st.mtimeNs) / 1e9,
        changed: String(st.ctimeNs),
        id: [st.dev, st.ino].join(":"),
        hash: ""
      }
      const prior = proofs.get(name)
      const reusable = prior && st.ino !== 0n && sameFileVersion(prior, metadata)
      const file = !hash ? metadata : reusable ? prior : await hashStableFile(root, name, signal)
      tree.files.push(file)
      if (st.nlink === 1n) reclaimable += file.size
    }
  }
  for (const unit of units) {
    await directoryIdentity(join(root, dirname(unit)))
    await visit(unit)
  }
  return { tree, ids, reclaimable }
}

async function collect(
  primary: string,
  owners: Owner[],
  hash: boolean,
  signal?: AbortSignal,
  prior?: Group[],
  sharedInspector?: WindowsStorageInspection
) {
  const groups: Group[] = []
  const used = new Set<string>()
  const inspector = sharedInspector ?? (hash ? new WindowsStorageInspection() : undefined)
  try {
    for (const source of new Set(owners.map((owner) => owner.source))) {
      const local = owners.filter((owner) => owner.source === source)
      await assertRoot(primary, source, local[0].rootId)
      for (const dir of local.flatMap((owner) => owner.projectDirs)) {
        const attachments = join(source, dir, "attachments")
        if (await exists(attachments)) {
          await directoryIdentity(attachments)
          if ((await readdir(attachments)).length)
            throw new Error("会话已新增固定路径的任务附件，请撤回并使用全部应用数据迁移")
        }
      }
      const units = await unitsFor(source, local)
      for (const name of units) {
        if (used.has(key(name))) throw new Error("多个来源使用了同一会话资料目录")
        used.add(key(name))
      }
      groups.push({
        source,
        units,
        snapshot: await snapshot(
          source,
          units,
          hash,
          inspector,
          signal,
          prior?.find((g) => same(g.source, source))?.snapshot.tree
        )
      })
    }
  } finally {
    if (!sharedInspector) inspector?.close()
  }
  return groups
}

function totals(groups: Group[], threads: number) {
  let bytes = 0,
    files = 0,
    reclaimableBytes = 0
  for (const group of groups) {
    files += group.snapshot.tree.files.length
    reclaimableBytes += group.snapshot.reclaimable
    for (const file of group.snapshot.tree.files) bytes += file.size
  }
  return { threads, files, bytes, reclaimableBytes }
}

async function abandonedReceipts(primary: string) {
  const matches: { file: string; journal: Journal }[] = []
  for (const file of await readdir(primary)) {
    if (!file.startsWith(abandonedPrefix) || !file.endsWith(".json")) continue
    const transaction = file.slice(abandonedPrefix.length, -5)
    if (!uuid.test(transaction)) continue
    const journal = await readJournal(primary, file)
    if (journal.transaction !== transaction || !["cancelling", "committed"].includes(journal.phase))
      throw new Error("延迟清理收据无效")
    matches.push({ file, journal })
  }
  return matches
}

async function deferredFor(primary: string, target: string, owners: Owner[]) {
  const targetId = await directoryIdentity(target)
  const selected = new Set(owners.map((owner) => owner.id))
  return (await abandonedReceipts(primary)).filter(
    ({ journal }) =>
      journal.phase === "cancelling" &&
      same(journal.target, target) &&
      journal.targetId === targetId &&
      journal.owners.some((owner) => selected.has(owner.id))
  )
}

export async function cancelledDestinationUnits(primary: string, online: string[]) {
  const proofs = new Map<string, Set<string>>()
  for (const { journal } of await abandonedReceipts(primary)) {
    if (journal.phase !== "cancelling" || !journal.publication) continue
    const root = online.find((path) => same(path, journal.target))
    if (!root || (await directoryIdentity(root)) !== journal.targetId) continue
    for (const group of journal.groups ?? []) {
      for (const unit of group.units) {
        const path = join(root, unit)
        const expected = proofs.get(path) ?? new Set<string>()
        expected.add(journal.publication[unit])
        proofs.set(path, expected)
      }
    }
  }
  return async (root: string, name: string) => {
    const path = join(root, name)
    const expected = proofs.get(path)
    if (!expected) return false
    const current = await identity(path).catch(() => undefined)
    return current !== undefined && expected.has(current)
  }
}

// A cancelled batch can span several owners on the same source. Keep the original
// transaction and inode proofs when retrying just part of that batch.
function forReceiptOwners(j: Journal, owners: Owner[]): Journal {
  if (owners.length === j.owners.length) return j
  const publication: Record<string, string> = Object.create(null)
  const groups: Group[] = []
  for (const group of j.groups ?? []) {
    const local = owners.filter((owner) => owner.source === group.source)
    if (!local.length) continue
    const dirs = new Set(ownedDirNames(local))
    const units = group.units.filter((unit) =>
      dirs.has(unit) || (dirname(unit) === "threads" && checkpointMatches(basename(unit), local))
    )
    const selected = new Set(units)
    const included = (name: string) => {
      for (let part = name; part !== "."; part = dirname(part)) {
        if (selected.has(part)) return true
      }
      return false
    }
    const tree = group.snapshot.tree
    const directories = tree.directories.filter(included)
    const files = tree.files.filter((file) => included(file.name))
    const ids: Record<string, string> = Object.create(null)
    const directoryTimes: Record<string, number> = Object.create(null)
    for (const name of directories) {
      ids[name] = group.snapshot.ids[name]
      directoryTimes[name] = tree.directoryTimes[name]
    }
    if (j.publication) {
      for (const name of [...directories, ...files.map((file) => file.name)]) {
        publication[name] = j.publication[name]
      }
    }
    groups.push({
      source: group.source, units,
      snapshot: { tree: { directories, files, directoryTimes }, ids, reclaimable: 0 }
    })
  }
  return { ...j, owners, groups, publication: j.publication && publication }
}

export async function listAbandonedThreadTransfers(primary: string) {
  return (await abandonedReceipts(primary)).map(({ journal }) => ({
    id: journal.transaction,
    kind: journal.phase === "committed" ? ("source" as const) : ("destination" as const),
    sources: [...new Set(journal.owners.map((owner) => owner.source))],
    target: journal.target
  }))
}

export async function listRetainedThreadCopies(roots: string[]) {
  const retained: string[] = []
  const prefix = ".cmb-thread-stage-"
  for (const root of roots) {
    const entries = await readdir(root, { withFileTypes: true }).catch((error: unknown) => {
      if (enoent(error)) return []
      throw error
    })
    for (const item of entries) {
      if (
        !item.isDirectory() ||
        !item.name.startsWith(prefix) ||
        !uuid.test(item.name.slice(prefix.length))
      )
        continue
      const path = join(root, item.name, retainedDir)
      if (await directoryIdentity(path).catch(() => undefined)) retained.push(path)
    }
  }
  return retained.sort()
}

async function assertNoStagedSourceFamilies(primary: string, j: Journal, group: Group) {
  const families = new Set<string>()
  for (const unit of group.units) {
    const family = dirname(unit) === "threads" && sqliteFamilyName(unit)
    if (family) families.add(family)
  }
  if (!families.size) return
  const sourceId = j.owners.find((owner) => owner.source === group.source)!.rootId
  await assertRoot(primary, group.source, sourceId)
  for (const family of families) {
    const { pending, ready } = sqliteFamilyReleasePaths(group.source, j.transaction, family)
    for (const directory of [pending, ready]) {
      if (await exists(directory)) throw new Error("旧文件保留在暂存目录，请先恢复或归档：" + directory)
    }
  }
  await assertRoot(primary, group.source, sourceId)
}

export function keepTransferredSourceCopies(primary: string, id: string) {
  return exclusive(primary, async () => {
    if (!uuid.test(id) || hasPendingThreadTransfer(primary)) throw new Error("清理凭据当前不可处理")
    const file = abandonedPrefix + id + ".json"
    if (!hasJournal(primary, file)) return
    const receipt = await readJournal(primary, file)
    if (receipt.transaction !== id || receipt.phase !== "committed")
      throw new Error("仅可保留已提交的旧副本")
    for (const group of receipt.groups!) await assertNoStagedSourceFamilies(primary, receipt, group)
    // Explicitly relinquish reclamation authority. All source/target files stay as they are.
    await unlink(join(primary, file))
  })
}

export function cleanAbandonedThreadTransfer(primary: string, id: string) {
  return exclusive(primary, async () => {
    if (!uuid.test(id)) throw new Error("清理收据编号无效")
    if (hasPendingThreadTransfer(primary)) throw new Error("请先完成正在进行的会话迁移")
    const file = abandonedPrefix + id + ".json"
    if (!hasJournal(primary, file)) return
    const journal = await readJournal(primary, file)
    if (journal.transaction !== id || !["cancelling", "committed"].includes(journal.phase))
      throw new Error("延迟清理收据无效")
    if (journal.phase === "committed") await releaseCommitted(primary, journal)
    else await discardDestination(primary, journal)
    await unlink(join(primary, file))
  })
}

async function checkTransferSpace(
  primary: string,
  target: string,
  owners: Owner[],
  groups: Group[],
  copyBytes: number
) {
  // The largest version of the journal contains the snapshot, directory times,
  // source identities and per-path publication receipts. Atomic replacement keeps two copies.
  let receipt = 65536 + Buffer.byteLength(JSON.stringify(owners))
  for (const group of groups) {
    const entryBytes = (name: string) => 640 + 4 * Buffer.byteLength(JSON.stringify(name))
    for (const file of group.snapshot.tree.files) receipt += entryBytes(file.name)
    for (const name of group.snapshot.tree.directories) receipt += entryBytes(name)
  }
  const control = getStorageControlDir()
  const requirements = [
    { path: primary, bytes: 2 * receipt, label: "保存会话迁移凭据的数据盘" },
    { path: control, bytes: 1024 * 1024 + 512 * owners.length, label: "保存会话路由的系统盘" },
    { path: target, bytes: copyBytes + 16 * 1024 ** 2, label: "目标磁盘" }
  ]
  const volumes = new Map<bigint, number>()
  for (const item of requirements) {
    const { dev } = await lstat(item.path, { bigint: true })
    const required = (volumes.get(dev) ?? 0) + item.bytes
    await reserveSpace(item.path, required, item.label)
    volumes.set(dev, required)
  }
}

async function targetVacant(target: string, owners: Owner[], deferred: Journal[] = []) {
  // Refuse stale target-only files even if the equivalent path is absent at source.
  for (const name of await unitsFor(target, owners)) {
    const id = await identity(join(target, name))
    if (!deferred.some((j) => j.publication?.[name] === id))
      throw new Error("目标库已存在所选会话的文件，请核对后重试")
  }
}

export async function previewThreadTransfer(
  primary: string,
  selected: ThreadTransferOwner[],
  target: string
) {
  await assertRoot(primary, target)
  const owners = await ownersFor(primary, selected, target)
  await targetVacant(
    target,
    owners,
    (await deferredFor(primary, target, owners)).map((row) => row.journal)
  )
  const groups = await collect(primary, owners, false)
  const preview = totals(groups, owners.length)
  await checkTransferSpace(primary, target, owners, groups, preview.bytes)
  return preview
}

function hasJournal(primary: string, file: string) {
  try {
    const stat = lstatSync(join(primary, file))
    if (!stat.isFile() || stat.nlink !== 1) throw new Error("会话迁移记录类型无效")
    return true
  } catch (error) {
    if (enoent(error)) return false
    throw error
  }
}

export const hasPendingThreadTransfer = (primary: string) => hasJournal(primary, journalName)

const active = new Set<string>()
async function exclusive<T>(primary: string, run: () => Promise<T>) {
  const path = key(primary)
  if (active.has(path)) throw new Error("会话资料迁移正在进行")
  active.add(path)
  try {
    return await run()
  } finally {
    active.delete(path)
  }
}
const save = (primary: string, j: Journal) => writeJsonAtomic(join(primary, journalName), j)

export function prepareThreadTransfer(
  primary: string,
  selected: ThreadTransferOwner[],
  target: string
) {
  return exclusive(primary, async () => {
    if (hasPendingThreadTransfer(primary)) throw new Error("请先处理未完成的会话资料迁移")
    const targetId = await assertRoot(primary, target)
    const owners = await ownersFor(primary, selected, target)
    await targetVacant(
      target,
      owners,
      (await deferredFor(primary, target, owners)).map((row) => row.journal)
    )
    const groups = await collect(primary, owners, false)
    await checkTransferSpace(primary, target, owners, groups, totals(groups, owners.length).bytes)
    await save(primary, {
      version: 1,
      transaction: randomUUID(),
      primaryId: await directoryIdentity(primary),
      target,
      targetId,
      owners,
      phase: "prepared"
    })
  })
}

async function readJournal(primary: string, file = journalName): Promise<Journal> {
  if (!hasJournal(primary, file)) throw new Error("找不到会话迁移记录")
  const j = JSON.parse(await readFile(join(primary, file), "utf8")) as Journal
  if (
    j.version !== 1 ||
    !uuid.test(j.transaction) ||
    !j.owners?.length ||
    !["prepared", "publishing", "committed", "cancelling"].includes(j.phase) ||
    !isAbsolute(j.target) ||
    !validIdentity.test(j.targetId) ||
    j.primaryId !== (await directoryIdentity(primary))
  )
    throw new Error("会话迁移记录身份无效")
  if (
    (j.phase === "publishing" || j.phase === "committed") &&
    (!j.groups?.length ||
      !j.publication ||
      !validIdentity.test(j.stageId ?? "") ||
      !validIdentity.test(j.payloadId ?? ""))
  )
    throw new Error("会话迁移收据不完整")
  for (const owner of j.owners) {
    checkOwner(owner)
    if (
      !isAbsolute(owner.source) ||
      !validIdentity.test(owner.rootId) ||
      same(owner.source, j.target)
    ) {
      throw new Error("会话迁移来源无效")
    }
  }
  for (const group of j.groups ?? []) {
    const owners = j.owners.filter((o) => o.source === group.source)
    if (!owners.length) throw new Error("会话迁移来源不匹配")
    checkUnits(group.units, owners)
    for (const unit of group.units) {
      if (j.publication && !validIdentity.test(j.publication[unit] ?? ""))
        throw new Error("会话发布收据无效")
    }
    const units = new Set(group.units)
    const withinUnits = (name: string): boolean => {
      if (!safeRelative(name)) return false
      for (let part = name; part !== "."; part = dirname(part)) if (units.has(part)) return true
      return false
    }
    for (const file of group.snapshot.tree.files) {
      if (
        !withinUnits(file.name) ||
        !validIdentity.test(file.id) ||
        !/^[a-f0-9]{64}$/.test(file.hash)
      ) {
        throw new Error("会话迁移文件收据无效")
      }
    }
    for (const dir of group.snapshot.tree.directories) {
      if (!withinUnits(dir) || !validIdentity.test(group.snapshot.ids[dir]))
        throw new Error("会话迁移目录收据无效")
    }
  }
  return j
}

// Check each component before creating the next one. No recursive mkdir through a
// removable volume that disappeared or a substituted directory junction.
async function ensureDirectory(root: string, directory: string) {
  let path = root
  await directoryIdentity(path)
  for (const part of directory.split(sep)) {
    if (part === ".") continue
    path = join(path, part)
    await mkdir(path, { mode: 0o700 }).catch((error: NodeJS.ErrnoException) => {
      if (error.code !== "EEXIST") throw error
    })
    await directoryIdentity(path)
  }
}

async function identity(path: string) {
  const st = await lstat(path, { bigint: true })
  if (st.isDirectory()) return directoryIdentity(path)
  if (!st.isFile()) throw new Error("会话迁移文件身份无效")
  await directoryIdentity(dirname(path))
  return [st.dev, st.ino].join(":")
}

function sameContents(a: TreeManifest, b: TreeManifest) {
  return (
    a.files.length === b.files.length &&
    a.directories.length === b.directories.length &&
    a.directories.every((name, i) => b.directories[i] === name) &&
    a.files.every(
      (file, i) =>
        b.files[i].name === file.name &&
        b.files[i].hash === file.hash &&
        b.files[i].size === file.size
    )
  )
}

async function checkSource(
  primary: string,
  j: Journal,
  inspector: WindowsStorageInspection,
  signal?: AbortSignal
) {
  const actual = await collect(primary, j.owners, true, signal, j.groups, inspector)
  for (const [i, group] of (j.groups ?? []).entries()) {
    const next = actual[i]
    if (
      !next ||
      JSON.stringify(next.units) !== JSON.stringify(group.units) ||
      !sameContents(group.snapshot.tree, next.snapshot.tree) ||
      next.snapshot.tree.files.some(
        (f, n) =>
          f.id !== group.snapshot.tree.files[n].id ||
          f.changed !== group.snapshot.tree.files[n].changed
      ) ||
      JSON.stringify(group.snapshot.ids) !== JSON.stringify(next.snapshot.ids)
    ) {
      throw new Error("维护期间源会话资料已变化，已保留源文件")
    }
  }
}

async function checkStage(primary: string, j: Journal) {
  await assertRoot(primary, j.target, j.targetId)
  if (!j.stageId || (await directoryIdentity(stagePath(j))) !== j.stageId)
    throw new Error("会话暂存目录身份已变化")
}

// These files have had public names. A writer can keep appending through an
// existing handle after withdrawal, so move the inode into the original transaction.
async function retainFile(primary: string, j: Journal, path: string, name: string, id: string) {
  await checkStage(primary, j)
  const archive = join(stagePath(j), retainedDir)
  await ensureDirectory(stagePath(j), join(retainedDir, dirname(name)))
  const saved = join(archive, name)
  if ((await exists(saved)) || (await identity(path)) !== id)
    throw new Error("保留副本路径冲突，请核对后重试：" + saved)
  await rename(path, saved)
}

async function copy(
  primary: string,
  j: Journal,
  progress: (message: string) => void,
  signal?: AbortSignal
) {
  const { assertThreadTransferOwnership } = await import("./owners")
  await assertThreadTransferOwnership(primary, j.owners, j.target)
  progress("正在核对所选会话的源文件")
  const groups = await collect(primary, j.owners, true, signal, j.groups)
  await checkTransferSpace(
    primary,
    j.target,
    j.owners,
    groups,
    j.groups ? 0 : totals(groups, j.owners.length).bytes
  )
  await targetVacant(j.target, j.owners)
  await assertRoot(primary, j.target, j.targetId)
  if (!j.stageId) {
    await createPrivateDataDirectory(stagePath(j)).catch(async (e: NodeJS.ErrnoException) => {
      if (e.code !== "EEXIST" || (await readdir(stagePath(j))).length) throw e
    })
    j.stageId = await directoryIdentity(stagePath(j))
    await save(primary, j)
  }
  await checkStage(primary, j)
  const payload = payloadPath(j)
  if (!(await exists(payload))) await mkdir(payload, { mode: 0o700 })
  const payloadId = await directoryIdentity(payload)
  if (j.payloadId && j.payloadId !== payloadId) throw new Error("会话暂存文件夹已变化")
  if (!j.payloadId) {
    j.payloadId = payloadId
    await save(primary, j)
  }
  j.groups = groups
  await save(primary, j)
  const publication: Record<string, string> = Object.create(null)
  for (const group of groups) {
    for (const unit of group.units) await ensureDirectory(payload, dirname(unit))
    await copyManifest(
      group.source,
      payload,
      group.snapshot.tree,
      signal,
      (copied, reused, total) => progress(`正在复制所选会话文件 ${copied + reused}/${total}`)
    )
    const target = await snapshot(payload, group.units, true, undefined, signal)
    for (const [name, dirId] of Object.entries(target.ids)) publication[name] = dirId
    for (const file of target.tree.files) publication[file.name] = file.id
    if (!sameContents(target.tree, group.snapshot.tree)) throw new Error("目标会话文件验证失败")
  }
  j.publication = publication
  j.phase = "publishing"
  await save(primary, j)
}

async function publish(primary: string, j: Journal, signal?: AbortSignal) {
  await checkStage(primary, j)
  const verified: Snapshot[] = []
  for (const group of j.groups!) {
    for (const unit of group.units) {
      signal?.throwIfAborted()
      const dest = join(j.target, unit),
        staged = join(payloadPath(j), unit)
      const expected = j.publication![unit]
      await checkStage(primary, j)
      await ensureDirectory(j.target, dirname(unit))
      if ((await directoryIdentity(payloadPath(j))) !== j.payloadId)
        throw new Error("会话暂存文件夹已变化")
      if (await exists(dest)) {
        if ((await identity(dest)) !== expected)
          throw new Error("目标会话路径已有不同文件，已保留双方")
      } else {
        if ((await identity(staged)) !== expected) throw new Error("会话暂存文件不完整")
        // File links are an atomic no-overwrite publication primitive on NTFS. Both
        // names are inside the same volume and the temporary name is removed below.
        await withWindowsSharingRetry(async () => {
          await checkStage(primary, j)
          if (
            (await directoryIdentity(payloadPath(j))) !== j.payloadId ||
            (await identity(staged)) !== expected ||
            (await exists(dest))
          )
            throw new Error("发布会话路径已变化")
          await directoryIdentity(dirname(dest))
          if ((await lstat(staged)).isDirectory()) await rename(staged, dest)
          else await link(staged, dest)
        })
      }
      if (await exists(staged)) {
        if ((await identity(staged)) !== expected) throw new Error("会话暂存文件已变化")
        await unlink(staged)
      }
    }
    const readOnly = group.snapshot.tree.files.filter((file) => file.readOnly)
    for (const file of readOnly) {
      if ((await identity(join(j.target, file.name))) !== j.publication![file.name])
        throw new Error("发布的会话资料身份已变化")
    }
    // chmod changes ctime. Hash after our final metadata write to keep the proof usable.
    await restoreReadOnlyFiles(j.target, readOnly.map((file) => file.name), signal)
    const target = await snapshot(j.target, group.units, true, undefined, signal)
    if (
      Object.entries(target.ids).some(([name, id]) => j.publication![name] !== id) ||
      target.tree.files.some((f) => j.publication![f.name] !== f.id)
    )
      throw new Error("发布的会话资料身份已变化")
    if (!sameContents(group.snapshot.tree, target.tree)) {
      throw new Error("发布的会话文件校验失败")
    }
    verified.push(target)
  }
  return verified
}

async function checkVerifiedTree(
  root: string,
  units: string[],
  verified: Snapshot,
  signal?: AbortSignal
) {
  const current = await snapshot(root, units, false, undefined, signal)
  const files = verified.tree.files
  if (
    JSON.stringify(current.ids) !== JSON.stringify(verified.ids) ||
    current.tree.files.length !== files.length ||
    current.tree.files.some(
      (file, i) => file.name !== files[i].name || !sameFileVersion(file, files[i])
    )
  )
    throw new Error("切换前会话文件已改变，请核对后重试")
}

// An early entry can change while later entries in a large manifest are still being verified.
function watchSelectedData(root: string, owners: Owner[], signal: AbortSignal) {
  const directories = ownedDirNames(owners).map(key)
  let changed = false
  const observer = watch(root, { recursive: true, signal }, (_event, name) => {
    if (!name) {
      changed = true
      return
    }
    const file = key(normalize(name))
    if (
      file === "threads" ||
      (dirname(file) === "threads" && checkpointMatches(basename(name), owners)) ||
      directories.some(
        (dir) => file === dir || file.startsWith(dir + sep) || dir.startsWith(file + sep)
      )
    ) {
      changed = true
    }
  })
  observer.on("error", () => {
    changed = true
  })
  return () => {
    if (changed) throw new Error("切换前会话文件已改变，请关闭外部写入后重试")
  }
}

function checkPublishedCheckpoints(j: Journal, targets: Snapshot[]) {
  const groups = j.groups!
  const families = new Map<string, FileEntry[]>()
  const copies = new Map(
    targets.flatMap((target) => target.tree.files.map((file) => [file.name, file] as const))
  )
  for (const group of groups) {
    for (const file of group.snapshot.tree.files) {
      const family = dirname(file.name) === "threads" && sqliteFamilyName(file.name)
      if (!family) continue
      const members = families.get(family)
      if (members) members.push(file)
      else families.set(family, [file])
    }
  }
  for (const [family, files] of families) {
    if (
      !sameCheckpointRecoveryOrder(
        family,
        files,
        files.map((file) => copies.get(file.name)!)
      )
    )
      throw new Error("目标会话数据库的恢复候选已改变")
  }
}

async function switchVerifiedRoutes(
  primary: string,
  j: Journal,
  targets: Snapshot[],
  signal?: AbortSignal
) {
  const scope = new AbortController()
  const inspector = new WindowsStorageInspection()
  try {
    const groups = j.groups!
    const guards = [watchSelectedData(j.target, j.owners, scope.signal)]
    for (const group of groups) {
      const owners = j.owners.filter((owner) => owner.source === group.source)
      guards.push(watchSelectedData(group.source, owners, scope.signal))
    }
    await checkSource(primary, j, inspector, signal)
    const { assertThreadTransferOwnership } = await import("./owners")
    await assertThreadTransferOwnership(primary, j.owners, j.target)
    for (const [i, group] of groups.entries()) {
      const owners = j.owners.filter((owner) => owner.source === group.source)
      await assertRoot(primary, group.source, owners[0].rootId)
      await inspector.holdFiles(group.source, group.snapshot.tree.files, signal)
      await inspector.holdFiles(j.target, targets[i].tree.files, signal)
      if (JSON.stringify(await unitsFor(group.source, owners)) !== JSON.stringify(group.units))
        throw new Error("切换前源会话文件已改变")
      await checkVerifiedTree(group.source, group.units, group.snapshot, signal)
      await checkVerifiedTree(j.target, group.units, targets[i], signal)
    }
    const units = groups.flatMap((group) => group.units).sort()
    if (JSON.stringify(await unitsFor(j.target, j.owners)) !== JSON.stringify(units))
      throw new Error("目标库出现未登记的会话数据")
    checkPublishedCheckpoints(j, targets)
    await assertRoot(primary, j.target, j.targetId)
    signal?.throwIfAborted()
    for (const guard of guards) guard()
    inspector.assertActive()
    setThreadStorageRoutes(
      primary,
      j.owners.map((owner) => owner.id),
      j.target
    )
  } finally {
    scope.abort()
    await inspector.closeAndWait()
  }
}

// Leave externally changed files or newly added descendants intact. Directory removal
// uses rmdir and can never follow or recursively delete an unverified subtree.
async function releaseGroup(
  primary: string,
  root: string,
  group: Group,
  source: boolean,
  j: Journal,
  inspector: WindowsStorageInspection,
  stagedOnlyCheckpoints?: ReadonlySet<string>
) {
  const rootId = source ? j.owners.find((o) => o.source === root)!.rootId : j.targetId
  const sourceId = j.owners.find((o) => o.source === group.source)!.rootId
  const assertOriginalRoot = () => assertRoot(primary, group.source, sourceId)
  async function assertLocation(name: string) {
    await assertRoot(primary, root, rootId)
    for (let dir = dirname(name); dir !== "."; dir = dirname(dir)) {
      const id = await directoryIdentity(join(root, dir))
      const expected = source ? group.snapshot.ids[dir] : j.publication?.[dir]
      if (expected && expected !== id) throw new Error("待释放会话目录的身份已改变")
    }
  }
  const verifyRoot = () => assertRoot(primary, root, rootId)
  async function present(path: string) {
    if (await exists(path)) return true
    // An unmounted/replaced volume also makes every descendant look absent.
    await verifyRoot()
    return false
  }
  async function assertPublishedVersion(copy: FileEntry) {
    const path = join(j.target, copy.name)
    await directoryIdentity(dirname(path))
    const st = await lstat(path, { bigint: true })
    if (
      !st.isFile() || st.nlink !== 1n || [st.dev, st.ino].join(":") !== copy.id ||
      String(st.ctimeNs) !== copy.changed || Number(st.size) !== copy.size ||
      Number(st.mtimeNs) / 1e9 !== copy.modified
    ) throw new Error("目标会话文件在清理期间已改变：" + path)
  }
  async function releaseVerified(
    path: string, actual: FileEntry, check: () => Promise<void>, retainedName?: string
  ) {
    await withWindowsSharingRetry(async () => {
      await check()
      const handle = await open(path, "r")
      try {
        const stat = await handle.stat({ bigint: true })
        if (
          [stat.dev, stat.ino].join(":") !== actual.id ||
          String(stat.ctimeNs) !== actual.changed ||
          (await identity(path)) !== actual.id
        )
          throw new Error("待清理文件的身份或内容已改变")
        if (retainedName) {
          await retainFile(primary, j, path, retainedName, actual.id)
          return
        }
        const readOnly = process.platform === "win32" && !(stat.mode & 0o200n)
        if (readOnly && stat.nlink !== 1n) throw new Error("待清理的只读文件含多个硬链接")
        if (readOnly) await handle.chmod(0o600)
        try {
          await check()
          inspector.assertActive()
          await unlink(path)
        } catch (error) {
          if (readOnly) await handle.chmod(0o444)
          throw error
        }
      } finally {
        await handle.close()
      }
    })
  }

  await verifyRoot()
  const families = new Map<string, FileEntry[]>()
  for (const file of group.snapshot.tree.files) {
    const family = dirname(file.name) === "threads" && sqliteFamilyName(file.name)
    if (family) {
      const members = families.get(family)
      if (members) members.push(file)
      else families.set(family, [file])
      continue
    }
    const path = join(root, file.name)
    if (!(await present(path))) continue
    await assertLocation(file.name)
    const actual = await hashStableFile(root, file.name)
    if (
      actual.hash !== file.hash ||
      (source
        ? actual.changed !== file.changed || actual.id !== file.id
        : actual.id !== j.publication?.[file.name])
    )
      continue
    let checkCopy: () => Promise<void>
    if (source) {
      await assertRoot(primary, j.target, j.targetId)
      if (!(await exists(join(j.target, file.name)))) {
        // The active session may have legitimately removed its copy after commit.
        // Preserve the source version in that case.
        await assertRoot(primary, j.target, j.targetId)
        continue
      }
      const target = await hashStableFile(j.target, file.name, undefined, true)
      if (target.hash !== file.hash || target.id !== j.publication?.[file.name]) continue
      checkCopy = async () => {
        await assertRoot(primary, j.target, j.targetId)
        await assertPublishedVersion(target)
      }
    } else {
      checkCopy = await proveWithdrawalSource(group.source, path, [file], assertOriginalRoot)
    }
    if ((!source && actual.readOnly && !file.readOnly) || (await inspector.mustPreserve(path))) {
      if (source) continue
      throw new Error("已保留含新增文件属性或数据流的目标文件：" + path)
    }
    const release = () => releaseVerified(path, actual, async () => {
      await assertLocation(file.name)
      await checkCopy()
    }, source ? undefined : file.name)
    if (source) await inspector.withReleaseFiles([{ path, id: actual.id }], release)
    else await release()
  }
  for (const [family, files] of families) {
    // A crash can publish only the first members. Verify the full source family
    // before releasing its public subset, including when cleanup resumes later.
    const toRelease = stagedOnlyCheckpoints
      ? files.filter((file) => !stagedOnlyCheckpoints.has(file.name))
      : files
    if (!toRelease.length) continue
    // Even if the original names disappeared, an interrupted release may still own
    // a pending or ready family in this directory.
    const parent = join(root, dirname(family))
    if (!(await present(parent))) continue
    const parentId = await directoryIdentity(parent)
    const assertSource = async () => {
      await assertLocation(family)
      if ((await directoryIdentity(parent)) !== parentId) {
        throw new Error("待清理的会话数据库目录已改变")
      }
    }
    const published = new Map<string, FileEntry>()
    for (const file of source ? files : []) {
      await assertRoot(primary, j.target, j.targetId)
      if (!(await exists(join(j.target, file.name)))) break
      const copy = await hashStableFile(j.target, file.name, undefined, true)
      if (copy.id !== j.publication?.[file.name] || copy.hash !== file.hash) break
      published.set(file.name, copy)
    }
    let checkOriginalFamily: (() => Promise<void>) | undefined
    const targetFamilyMatches = async () =>
      published.size === files.length &&
      matchesCheckpointFamily(j.target, family, files, [...published.values()])
    const assertPublished = async () => {
      await assertRoot(primary, j.target, j.targetId)
      if (!source && j.owners.some((owner) => same(threadStorageAssignedRoot(primary, owner.id), j.target))) {
        throw new Error("目标会话库已重新启用，请保留现有数据")
      }
      if (source) {
        if (!(await targetFamilyMatches())) throw new Error("目标会话数据库的恢复候选已改变")
      } else {
        checkOriginalFamily ??= await proveWithdrawalSource(
          group.source, join(root, family), files, assertOriginalRoot, family
        )
        await checkOriginalFamily()
      }
      for (const copy of published.values()) await assertPublishedVersion(copy)
    }
    const result = await releaseSourceSqliteFamily(
      root,
      j.transaction,
      family,
      source ? files : toRelease.map((file) => ({ ...file, id: j.publication![file.name] })),
      !source || (await targetFamilyMatches()),
      inspector,
      {
        publishedRemoval: !source,
        assertSource,
        assertPublished,
        unlinkVerified: (path, file) => releaseVerified(path, file, async () => {
          await assertSource()
          await assertPublished()
        }, source ? undefined : join(dirname(family), basename(path)))
      }
    )
    await assertSource()
    if (result.kept || result.retryable) {
      throw new Error("已保留无法完整核验的会话数据库：" + join(root, family))
    }
  }
  for (const dir of [...group.snapshot.tree.directories].reverse()) {
    const path = join(root, dir)
    if (!(await present(path))) continue
    await assertLocation(dir)
    const id = await directoryIdentity(path)
    if (id !== (source ? group.snapshot.ids[dir] : j.publication?.[dir])) continue
    if (!source) await assertOriginalRoot()
    if (await inspector.mustPreserve(path)) {
      if (source) continue
      throw new Error("已保留含新增文件属性或数据流的目标目录：" + path)
    }
    if (source) {
      // A committed target can lose an empty directory independently of its files.
      // Leave the original in place until its published directory is accounted for.
      await assertRoot(primary, j.target, j.targetId)
      const copy = join(j.target, dir)
      if (!(await exists(copy)) || (await directoryIdentity(copy)) !== j.publication?.[dir])
        continue
    } else {
      // An empty user directory may have disappeared at the source since publication.
      // Recreate its recorded name in the archive before releasing the public name.
      if ((await readdir(path)).length) continue
      await checkStage(primary, j)
      await ensureDirectory(stagePath(j), join(retainedDir, dir))
      await assertLocation(dir)
      if ((await directoryIdentity(path)) !== id) continue
    }
    await rmdir(path).catch((e: NodeJS.ErrnoException) => {
      if (e.code !== "ENOTEMPTY" && e.code !== "EEXIST") throw e
    })
  }
  if (source) {
    for (const unit of group.units) {
      if (await present(join(root, unit)))
        throw new Error("源位置还有未能验证的文件，请先检查并保全：" + join(root, unit))
    }
  }
  await verifyRoot()
}

async function removeStage(primary: string, j: Journal) {
  if (!j.stageId || !(await exists(stagePath(j)))) return
  await checkStage(primary, j)
  const payload = payloadPath(j)
  const allowedDirectories = new Set([stagePath(j), payload])
  const files = new Map(
    (j.groups ?? []).flatMap((g) => g.snapshot.tree.files).map((f) => [join(payload, f.name), f])
  )
  for (const group of j.groups ?? []) {
    for (const name of [
      ...group.snapshot.tree.directories,
      ...group.snapshot.tree.files.map((f) => dirname(f.name))
    ]) {
      for (let path = join(payload, name); path !== payload; path = dirname(path))
        allowedDirectories.add(path)
    }
  }
  const ancestry: { path: string; id: string }[] = []
  async function assertAncestry() {
    await checkStage(primary, j)
    for (const parent of ancestry)
      if ((await directoryIdentity(parent.path)) !== parent.id)
        throw new Error("会话暂存子目录已变化")
  }
  async function remove(path: string) {
    await assertAncestry()
    const id = await directoryIdentity(path)
    if (path === payloadPath(j) && j.payloadId && id !== j.payloadId)
      throw new Error("会话暂存文件夹已变化")
    ancestry.push({ path, id })
    for (const dirent of await readdir(path, { withFileTypes: true })) {
      const child = join(path, dirent.name)
      if (dirent.isDirectory() && allowedDirectories.has(child)) await remove(child)
      else if (dirent.isFile()) {
        const entry = files.get(child)
        const partial =
          path === stagePath(j) &&
          dirent.name.endsWith(".partial") &&
          uuid.test(dirent.name.slice(0, -".partial".length))
        if (!partial && !entry) continue
        await assertAncestry()
        const st = await lstat(child, { bigint: true })
        // Once publication started, a missing public name cannot establish whether
        // a link was never made, was archived, or was unlinked with a writer open.
        // Keep these inodes together, including still-private recovery siblings.
        if (
          j.phase === "cancelling" &&
          j.publication &&
          entry &&
          dirname(entry.name) === "threads"
        ) {
          const expected = j.publication[entry.name]
          if (!expected || !st.isFile() || [st.dev, st.ino].join(":") !== expected)
            throw new Error("暂存数据库成员身份已改变，请核对后归档：" + child)
          await retainFile(primary, j, child, entry.name, expected)
          continue
        }
        if (!st.isFile() || st.nlink !== 1n) continue
        if (entry) {
          const verified = await hashStableFile(payload, entry.name, undefined, true)
          if (
            verified.hash !== entry.hash ||
            (j.publication && verified.id !== j.publication[entry.name])
          )
            continue
        }
        await assertAncestry()
        if ((await identity(child)) === [st.dev, st.ino].join(":")) await unlink(child)
      }
    }
    await assertAncestry()
    // Keep unrecognized additions untouched, even in this transaction's private directory.
    await rmdir(path).catch((error: NodeJS.ErrnoException) => {
      if (error.code !== "ENOTEMPTY" && error.code !== "EEXIST") throw error
    })
    ancestry.pop()
  }
  await remove(stagePath(j))
}

export function runPendingThreadTransfer(
  primary: string,
  progress: (message: string) => void = () => {},
  signal?: AbortSignal
) {
  return exclusive(primary, async () => {
    if (!hasPendingThreadTransfer(primary)) return
    const j = await readJournal(primary)
    if (j.phase === "cancelling") return cancel(primary, j)
    if (j.phase === "prepared") {
      await assertRoot(primary, j.target, j.targetId)
      signal?.throwIfAborted()
      const selected = new Set(j.owners.map((owner) => owner.id))
      for (const { file, journal } of await deferredFor(primary, j.target, j.owners)) {
        const retry = journal.owners.filter((owner) => selected.has(owner.id))
        const remaining = journal.owners.filter((owner) => !selected.has(owner.id))
        await discardDestination(primary, forReceiptOwners(journal, retry))
        if (remaining.length) {
          await writeJsonAtomic(join(primary, file), forReceiptOwners(journal, remaining))
        } else {
          await unlink(join(primary, file))
        }
      }
      await copy(primary, j, progress, signal)
    }
    if (j.phase === "publishing") {
      const locations = j.owners.map((owner) => threadStorageAssignedRoot(primary, owner.id))
      if (!locations.every((root) => same(root, j.target))) {
        if (!locations.every((root, i) => same(root, j.owners[i].source)))
          throw new Error("所选会话存储位置已变化")
        progress("正在核对并切换所选会话的数据位置")
        const targets = await publish(primary, j, signal)
        await switchVerifiedRoutes(primary, j, targets, signal)
      }
      j.phase = "committed"
      await save(primary, j)
    }
    progress("正在核对并释放已迁移的源文件")
    try {
      await releaseCommitted(primary, j)
    } catch {
      // Authority has already switched atomically. A busy or disconnected disk
      // only affects reclamation, so preserve its exact evidence for a later retry.
      await rename(
        join(primary, journalName),
        join(primary, abandonedPrefix + j.transaction + ".json")
      )
      return
    }
    await unlink(join(primary, journalName))
  })
}

async function releaseCommitted(primary: string, j: Journal) {
  if (j.owners.some((owner) => !same(threadStorageAssignedRoot(primary, owner.id), j.target))) {
    // A later delete or move invalidates our right to delete. All originals may already
    // have been archived manually. In that case there is no source reclamation left.
    for (const group of j.groups!) {
      const expected = j.owners.find((owner) => owner.source === group.source)!.rootId
      await assertRoot(primary, group.source, expected)
      for (const unit of group.units) {
        if (await exists(join(group.source, unit)))
          throw new Error("会话已移动或删除，旧文件保留在 " + join(group.source, unit))
      }
      await assertNoStagedSourceFamilies(primary, j, group)
      await assertRoot(primary, group.source, expected)
    }
    await assertRoot(primary, j.target, j.targetId)
    await removeStage(primary, j)
    return
  }
  await assertRoot(primary, j.target, j.targetId)
  const inspector = new WindowsStorageInspection()
  let failed: unknown
  try {
    for (const group of j.groups!) {
      try {
        await releaseGroup(primary, group.source, group, true, j, inspector)
      } catch (error) {
        failed ??= error
      }
    }
  } finally {
    inspector.close()
  }
  await removeStage(primary, j)
  await assertRoot(primary, j.target, j.targetId)
  if (failed) throw failed
}

async function discardDestination(primary: string, j: Journal) {
  if (!j.stageId) return
  await assertRoot(primary, j.target, j.targetId)
  if (await exists(stagePath(j))) await checkStage(primary, j)
  // A receipt from an offline cancellation may be replayed much later. Recorded
  // publication identities and current assignments protect replacement sessions.
  if (j.owners.every((owner) => !same(threadStorageAssignedRoot(primary, owner.id), j.target))) {
    for (const group of j.groups ?? []) {
      const checkpoints: FileEntry[] = []
      const stagedOnly = new Set<string>()
      for (const file of group.snapshot.tree.files) {
        // Every top-level thread file is published by hard link, including quarantine
        // archives which are reclaimed individually instead of as a database family.
        if (dirname(file.name) !== "threads" || !j.publication?.[file.name]) continue
        const family = sqliteFamilyName(file.name)
        if (family) checkpoints.push(file)
        const staged = join(payloadPath(j), file.name)
        if (await exists(staged)) {
          await checkStage(primary, j)
          if (
            !j.payloadId ||
            (await directoryIdentity(payloadPath(j))) !== j.payloadId ||
            (await identity(staged)) !== j.publication[file.name]
          ) {
            throw new Error("会话暂存文件身份已改变")
          }
          // A crash can leave both links from publication. Remove the known private link
          // only when its exact published sibling exists; an unpublished file stays in staging.
          const dest = join(j.target, file.name)
          if (!(await exists(dest))) {
            if (family) stagedOnly.add(file.name)
            continue
          }
          if ((await identity(dest)) !== j.publication[file.name]) throw new Error("目标文件已改变")
          await unlink(staged)
        }
      }
      if (checkpoints.length) {
        const inspector = new WindowsStorageInspection()
        try {
          await releaseGroup(primary, j.target, {
            ...group,
            snapshot: { ...group.snapshot, tree: { files: checkpoints, directories: [], directoryTimes: {} } }
          }, false, j, inspector, stagedOnly)
        } finally {
          inspector.close()
        }
      }
      for (const unit of group.units) {
        if (dirname(unit) === "threads" && sqliteFamilyName(unit)) continue
        const dest = join(j.target, unit)
        if (!(await exists(dest)) || (await identity(dest)) !== j.publication?.[unit]) continue
        const tree = group.snapshot.tree
        const subset: Group = {
          ...group,
          snapshot: {
            ...group.snapshot,
            tree: {
              directories: tree.directories.filter((n) => n === unit || n.startsWith(unit + sep)),
              files: tree.files.filter((f) => f.name === unit || f.name.startsWith(unit + sep)),
              directoryTimes: {}
            }
          }
        }
        const inspector = new WindowsStorageInspection()
        try {
          await releaseGroup(primary, j.target, subset, false, j, inspector)
        } finally {
          inspector.close()
        }
        if ((await exists(dest)) && (await identity(dest)) === j.publication?.[unit]) {
          throw new Error("目标副本有未能核验的文件，请归档后重试：" + dest)
        }
      }
    }
  }
  await removeStage(primary, j)
}

async function cancel(primary: string, j: Journal) {
  if (
    j.phase === "committed" ||
    j.owners.some((o) => same(threadStorageAssignedRoot(primary, o.id), j.target))
  )
    throw new Error("会话已切换到目标库，请重试以完成清理")
  j.phase = "cancelling"
  await save(primary, j)
  if (j.stageId) {
    try {
      await discardDestination(primary, j)
    } catch {
      // Restore access to the source while keeping an exact receipt. The next
      // transfer of these owners to this volume replays the private cleanup first.
      await rename(
        join(primary, journalName),
        join(primary, abandonedPrefix + j.transaction + ".json")
      )
      return
    }
  }
  await unlink(join(primary, journalName))
}

export function cancelPendingThreadTransfer(primary: string) {
  return exclusive(primary, async () => {
    if (hasPendingThreadTransfer(primary)) await cancel(primary, await readJournal(primary))
  })
}
