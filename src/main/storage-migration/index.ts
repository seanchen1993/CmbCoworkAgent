import { assertWholeMoveWithThreadLibraries } from "../thread-storage/routes"
import { activeMainProof } from "../storage-management/main-database-proof"
import { renameWithSharingRetry } from "./staged-file-rename"
import { restoreCopyLayout } from "./restore-copy-layout"
import { withdrawPublishedStorage } from "./withdraw-published-data"
import { createHash, randomUUID } from "node:crypto"
import { readFileSync, watch } from "node:fs"
import { link, lstat, readFile, readdir, rename, rm, rmdir, statfs, unlink } from "node:fs/promises"
import { basename, dirname, isAbsolute, join, relative } from "node:path"
import {
  commitStorageRoot,
  ensureStorageDataset,
  getActiveRootForMigration,
  getStorageControlDir,
  getStorageLocation
} from "../storage-management/location"
import { assertOutsideInstallation } from "../storage-management/installation-paths"
import { assertOutsideRetainedCopies } from "../storage-management/retained-roots"
import { keepAtSource } from "../storage-management/migration-scope"
import { beginStorageGitBarrier, finishStorageGitBarrier } from "../storage-git-barrier"
import {
  assertSeparateStorageRoots,
  copyManifest,
  createPrivateDataDirectory,
  directoryIdentity,
  exists,
  hashStableFile,
  isWithin,
  reserveSpace,
  restoreReadOnlyFiles,
  scanStorageTree,
  type FileEntry,
  type TreeManifest,
  validateLocalStorageParent,
  writeJsonAtomic
} from "./filesystem"
import { WindowsStorageInspection } from "./windows-stream-inspection"
import { checkWorktrees, publishedNameResolver } from "./validate"
import {
  publishedGitBucketName,
  rekeyManagedGitBuckets,
  type GitBucketMoves
} from "./managed-git-buckets"
import { preflightStorageRecords, validateCopiedDataset, verifyCleanupHistory } from "./validation-runner"
import { sqliteDurableVariantBase } from "../utils/sqlite-durable-file"
import { releaseSourceSqliteFamily, sqliteFamilyName } from "./source-sqlite-release"
import {
  collectPendingGitProofs,
  isGitHistory,
  readGitReplayReceipt,
  saveGitReplayReceipt,
  verifyFrozenGitHistory,
  type PendingGitProofs
} from "./git-history"

type Phase =
  | "idle"
  | "prepared"
  | "copying"
  | "validating"
  | "committing"
  | "cancelling"
  | "completed"
  | "released"
  | "cancelled"
interface Journal {
  legacyRequirementsPromoted?: boolean
  releaseRetryCountVersion?: 1
  version: 1
  id: string
  datasetId: string
  generation: number
  source: string
  target: string
  parentId: string
  sourceId: string
  stageId: string
  payloadId?: string
  publishedHash?: string
  retainedCancelledTarget?: string
  retainedTargetVerified?: boolean
  replayHash?: string
  gitCaptureWarning?: string
  preservedHooksWarning?: string
  phase: Exclude<Phase, "idle">
  error?: string
  remainingFiles?: number
}
export interface StorageMigrationStatus {
  phase: Phase
  source?: string
  target?: string
  error?: string
  warning?: string
  remainingFiles?: number
}
const journalPath = () => join(getStorageControlDir(), "migration.json")
const receiptPath = (j: Journal) =>
  join(getStorageControlDir(), "migration-" + j.id + ".manifest.json")
const stagePath = (j: Journal) => join(dirname(j.target), ".cmb-migration-" + j.id)
const payloadPath = (j: Journal) => join(stagePath(j), "payload")
const openPhases = new Set<Phase>(["prepared", "copying", "validating", "committing", "cancelling"])
const phases = new Set<Phase>([...openPhases, "completed", "released", "cancelled"])
let busy = false

// The bootstrap lease excludes other processes. This guard serializes renderer IPC calls that
// can otherwise interleave at the first await in the same process.
async function exclusive<T>(action: () => Promise<T>): Promise<T> {
  if (busy) throw new Error("已有存储操作正在进行")
  busy = true
  try {
    return await action()
  } finally {
    busy = false
  }
}

function readJournal(path = journalPath()): Journal | undefined {
  let raw: string
  try {
    raw = readFileSync(path, "utf8")
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return
    throw error
  }
  const j = JSON.parse(raw) as Journal
  if (
    j.version !== 1 ||
    (j.legacyRequirementsPromoted !== undefined && typeof j.legacyRequirementsPromoted !== "boolean") ||
    !phases.has(j.phase) ||
    !/^[0-9a-f-]{36}$/i.test(j.id) ||
    typeof j.datasetId !== "string" ||
    !Number.isInteger(j.generation) ||
    !isAbsolute(j.source) ||
    !isAbsolute(j.target) ||
    basename(j.target) !== "CmbCoworkAgentData" ||
    !j.stageId ||
    !j.sourceId ||
    !j.parentId
  )
    throw new Error("迁移记录无效，请恢复原数据位置")
  assertSeparateStorageRoots(j.source, j.target, getStorageControlDir())
  return j
}

function save(j: Journal) {
  return writeJsonAtomic(journalPath(), j, renameWithSharingRetry)
}

export function hasPendingStorageMigration(): boolean {
  const j = readJournal()
  return !!j && openPhases.has(j.phase)
}

function cancelledCopyWarning(j: Journal): string | undefined {
  const retained = j.retainedCancelledTarget
  if (!retained) return
  if (j.retainedTargetVerified) return "迁移已撤回，已保留当时发布的目标副本：" + retained
  if (retained === stagePath(j)) {
    const warning = "迁移已撤回。请接回原目标盘，核对并清理未发布的迁移暂存目录：" + retained
    return j.payloadId ? warning + "\n暂存数据目录：" + payloadPath(j) : warning
  }
  const warning =
    "迁移已撤回。无法核实副本当前位置，请核对原目标盘记录的路径或自行归档的位置：" + retained
  return j.publishedHash && j.payloadId && retained === j.target
    ? warning + "\n如果尚未发布，请同时核对原目标盘的迁移暂存目录：" + payloadPath(j)
    : warning
}

export function getStorageMigrationStatus(): StorageMigrationStatus {
  const j = readJournal()
  if (!j) return { phase: "idle" }
  return {
    phase: j.phase,
    source: j.source,
    target: j.target,
    error: j.error,
    warning:
      [j.gitCaptureWarning, j.preservedHooksWarning, cancelledCopyWarning(j)]
        .filter(Boolean)
        .join("\n") || undefined,
    remainingFiles: j.remainingFiles
  }
}

async function assertStage(j: Journal): Promise<void> {
  if (
    (await directoryIdentity(dirname(j.target))) !== j.parentId ||
    (await directoryIdentity(stagePath(j))) !== j.stageId
  ) {
    throw new Error("目标卷或迁移暂存目录发生变化")
  }
}

async function assertPayload(j: Journal): Promise<void> {
  await assertStage(j)
  if ((await directoryIdentity(payloadPath(j))) !== j.payloadId)
    throw new Error("暂存副本已被替换")
}

async function assertSource(j: Journal): Promise<void> {
  const loc = getStorageLocation()
  if (
    relative(loc.root, j.source) ||
    loc.datasetId !== j.datasetId ||
    loc.generation !== j.generation ||
    (await directoryIdentity(j.source)) !== j.sourceId
  )
    throw new Error("源数据集或代次发生变化")
}

export function assertMigrationTargetPlacement(source: string, target: string): void {
  const location = getStorageLocation()
  if (relative(location.root, target)) assertOutsideInstallation(target)
  assertSeparateStorageRoots(source, target, getStorageControlDir())
  if (location.threadRegistryId) assertWholeMoveWithThreadLibraries(source, target)
  const retired = location.managedMoves?.map((move) => move.source) ?? []
  assertOutsideRetainedCopies(target, retired)
}

export async function prepareStorageMigration(
  targetParent: string,
  claimRunning?: (root: string) => string
): Promise<StorageMigrationStatus> {
  return exclusive(async () => {
    if (process.env.CMB_COWORK_AGENT_HOME?.trim()) throw new Error("当前数据位置由部署环境管理")
    if (hasPendingStorageMigration()) throw new Error("请先完成或取消当前迁移")
    const source = await validateLocalStorageParent(getActiveRootForMigration())
    const parent = await validateLocalStorageParent(targetParent)
    const target = join(parent, "CmbCoworkAgentData")
    assertMigrationTargetPlacement(source, target)
    if (getStorageLocation().threadRegistryId) {
      const { listAbandonedThreadTransfers, hasPendingThreadTransfer } = await import("../thread-storage/transfer")
      if (hasPendingThreadTransfer(source) || (await listAbandonedThreadTransfers(source)).length)
        throw new Error("请先完成或撤回会话迁移，并清理已撤回的临时副本")
    }
    if (await exists(target)) throw new Error("目标专用目录已存在，请选择其他父目录")
    const old = readJournal()
    if (old?.phase === "cancelled") await removeCancelledManifest(old)
    if (old?.phase === "completed" || old?.phase === "released") {
      // Preserve the old receipt for interrupted cleanup and support investigations after D→E.
      await writeJsonAtomic(join(getStorageControlDir(), "migration-" + old.id + ".json"), old)
    }
    const registered = ensureStorageDataset(claimRunning)
    if (relative(registered.root, source)) throw new Error("源数据位置已改变")
    const id = randomUUID()
    const stage = join(parent, ".cmb-migration-" + id)
    await createPrivateDataDirectory(stage)
    const j: Journal = {
      version: 1,
      id,
      source,
      target,
      phase: "prepared",
      datasetId: registered.datasetId,
      generation: registered.generation,
      parentId: await directoryIdentity(parent),
      sourceId: await directoryIdentity(source),
      stageId: await directoryIdentity(stage)
    }
    await save(j)
    return getStorageMigrationStatus()
  })
}

type MigrationProgress = (message: string, fraction?: number) => void

function scanWithProgress(
  root: string,
  label: string,
  progress?: MigrationProgress,
  signal?: AbortSignal,
  include?: (name: string) => boolean
) {
  return scanStorageTree(
    root,
    signal,
    include,
    progress &&
      ((count, total) => {
        if (total === undefined) progress(`正在列出${label}，已发现 ${count} 个文件`)
        else progress(`正在核对${label}（${count}/${total}）`, total ? count / total : undefined)
      })
  )
}

async function assertCopied(
  tree: TreeManifest,
  dest: string,
  signal?: AbortSignal,
  progress?: MigrationProgress
): Promise<void> {
  const copy = await scanWithProgress(dest, "复制后的文件", progress, signal)
  if (
    JSON.stringify(tree.directories) !== JSON.stringify(copy.directories) ||
    tree.files.length !== copy.files.length ||
    tree.files.some(
      (file, i) => file.name !== copy.files[i].name || file.hash !== copy.files[i].hash
    )
  ) {
    throw new Error("源与目标的文件清单或内容校验不一致")
  }
}

function nonEventContentSignature(tree: TreeManifest): string {
  // Git history is checked separately against its frozen manifest and the admitted replay.
  const protectedPath = (name: string) => !isGitHistory(name)
  const hash = createHash("sha256").update(JSON.stringify(tree.directories.filter(protectedPath)))
  for (const file of tree.files)
    if (protectedPath(file.name)) hash.update(JSON.stringify([file.name, file.hash]))
  return hash.digest("hex")
}

async function readReceiptData(j: Journal): Promise<{
  tree: TreeManifest
  targetReadOnly?: string[]
  pendingGit?: PendingGitProofs
  gitBucketMoves?: GitBucketMoves
}> {
  const data = JSON.parse(await readFile(receiptPath(j), "utf8"))
  if (
    data.id !== j.id ||
    data.datasetId !== j.datasetId ||
    !Array.isArray(data.tree?.files) ||
    !Array.isArray(data.tree?.directories) ||
    (data.targetReadOnly !== undefined &&
      (!Array.isArray(data.targetReadOnly) ||
        !data.targetReadOnly.every((n: unknown) => typeof n === "string")))
  )
    throw new Error("迁移校验清单缺失或损坏")
  return data
}

function assertReadOnlyFiles(expected: string[], observed: string[]): void {
  const actual = new Set(observed)
  if (actual.size !== expected.length || expected.some((name) => !actual.has(name)))
    throw new Error("迁移文件的只读属性已改变，请核对源与目标后重试")
}

function readOnlyNames(tree: TreeManifest): string[] {
  return tree.files.filter((file) => file.readOnly).map((file) => file.name)
}

async function readReceipt(j: Journal): Promise<TreeManifest> {
  return (await readReceiptData(j)).tree
}

async function discardUnpublishedPayload(j: Journal): Promise<void> {
  await assertStage(j)
  const path = payloadPath(j)
  if (await exists(path)) {
    const identity = await directoryIdentity(path)
    // Before identity publication the only removable object is an empty, real directory.
    if (!j.payloadId) await rmdir(path)
    else if (identity !== j.payloadId) throw new Error("暂存副本身份不符")
    // Private transaction-owned generated bytes. Source is authoritative until commit.
    else await rm(path, { recursive: true })
  }
  if (j.payloadId) {
    delete j.payloadId
    await save(j)
  }
}

async function createPayload(j: Journal): Promise<void> {
  await assertStage(j)
  const path = payloadPath(j)
  // The payload itself must retain a protected descriptor after its same-volume rename
  // out of staging into a potentially shared destination parent.
  await createPrivateDataDirectory(path)
  j.payloadId = await directoryIdentity(path)
  j.phase = "copying"
  await save(j)
}

async function copyAndValidate(
  j: Journal,
  inspection: WindowsStorageInspection,
  signal?: AbortSignal,
  progress?: MigrationProgress
): Promise<void> {
  await assertSource(j)
  await assertStage(j)
  if (await exists(j.target)) throw new Error("目标目录已存在，未覆盖已有数据")
  await beginStorageGitBarrier(j.source, j.target)
  progress?.("正在预检会话、Bot 定时任务、项目登记和应用配置")
  const deferred = await preflightStorageRecords(j.source, inspection, signal)
  progress?.(deferred.length
    ? "部分记录留待副本校验（" + deferred.join("、") + "），正在检查源文件属性和数据流"
    : "正在检查源文件属性和数据流")
  await inspection.assertTree(j.source, signal)
  const current = await scanWithProgress(j.source, "源文件", progress, signal)
  progress?.("正在核对可用空间和暂存副本")
  checkWorktrees(current)
  // The atomic replacement temporarily coexists with the initial receipt. Account for
  // actual UTF-8 names and conservatively allow longer renamed project-key components.
  const controlRoot = getStorageControlDir()
  const receiptBytes = controlReceiptBytes(current)
  const payloadId = j.payloadId
  const resume =
    (j.phase === "copying" || j.phase === "validating") &&
    !!payloadId &&
    (await exists(payloadPath(j))) &&
    (await exists(receiptPath(j)))
  if (resume) {
    await assertPayload(j)
    // Old and new journals both bind the receipt to this transaction and dataset.
    // Do not trust the old file list for recovery. The source was scanned again above.
    await readReceipt(j)
    progress?.("正在核对上次的暂存副本，内容一致的文件将直接复用")
    await inspection.assertTree(payloadPath(j), signal)
    await assertPayload(j)
    await restoreCopyLayout(
      payloadPath(j), current, { parentId: j.parentId, stageId: j.stageId, payloadId },
      signal, waiting => progress?.(waiting ? "正在等待暂存文件解除占用后重试" : "正在核对上次的暂存副本")
    )
  } else await discardUnpublishedPayload(j)
  await reserveSpace(controlRoot, receiptBytes, "保存迁移凭据的系统盘")
  if (!resume) {
    const total = current.files.reduce((sum, file) => sum + file.size, 0)
    const largest = current.files.reduce((max, file) => Math.max(max, file.size), 0)
    const sharesControlVolume =
      (await lstat(controlRoot, { bigint: true })).dev ===
      (await lstat(stagePath(j), { bigint: true })).dev
    await reserveSpace(
      stagePath(j),
      total + largest + 32 * 1024 * 1024 + (sharesControlVolume ? receiptBytes : 0)
    )
    await createPayload(j)
    await writeJsonAtomic(receiptPath(j), { id: j.id, datasetId: j.datasetId, tree: current })
  } else if (j.phase !== "copying") {
    // Commit always receives a fresh proof below. Retain the old transaction receipt
    // until then rather than writing another full manifest just to resume a copy.
    j.phase = "copying"
    await save(j)
  }
  await copyManifest(
    j.source,
    payloadPath(j),
    current,
    signal,
    progress &&
      ((copied, reused, total, waiting) => {
        const completed = copied + reused
        const status = `正在复制文件（${completed}/${total}），已复制 ${copied} 个，已复用 ${reused} 个`
        progress(
          waiting ? status + `。正在等待 ${waiting} 个文件解除占用后重试。` : status,
          total ? completed / total : undefined
        )
      })
  )
  await assertCopied(current, payloadPath(j), signal, progress)
  await assertPayload(j)
  j.phase = "validating"
  await save(j)
  progress?.("正在验证数据库、历史附件和工作区")
  const previousTransaction = activeMainProof(getStorageLocation())
  if (j.generation > 1 && !previousTransaction) throw new Error("原数据集缺少上一次迁移的定位凭据")
  await validateCopiedDataset(
    j.source,
    payloadPath(j),
    j.target,
    current,
    j.id,
    previousTransaction,
    signal
  )
  const mappedName = publishedNameResolver(j.source, j.target, current)
  const gitBucketMoves = await rekeyManagedGitBuckets(
    j.source,
    payloadPath(j),
    j.target,
    current,
    signal,
    mappedName
  )
  await assertSource(j)
  await assertStage(j)
  const targetReadOnly = readOnlyNames(current).map((name) =>
    publishedGitBucketName(mappedName(name), gitBucketMoves)
  )
  await restoreReadOnlyFiles(payloadPath(j), targetReadOnly, signal)
  const targetTree = await scanWithProgress(payloadPath(j), "转换后的目标文件", progress, signal)
  assertReadOnlyFiles(targetReadOnly, readOnlyNames(targetTree))
  const legacyRequirements = current.directories.find(name =>
    name.replace(/\\/g, "/").toLowerCase() === "designworkbench/requirements"
  )
  j.legacyRequirementsPromoted = !!legacyRequirements && mappedName(legacyRequirements) === "requirements"
  j.publishedHash = nonEventContentSignature(targetTree)
  const destHashes = new Map(targetTree.files.map((file) => [file.name, file.hash]))
  const evidence = current.files
    .filter((file) => safeToRelease(file.name, file.hash))
    .map((file) => {
      const dest = publishedGitBucketName(mappedName(file.name), gitBucketMoves)
      return [file.name, file.hash, dest, destHashes.get(dest) ?? null]
    })
  await writeJsonAtomic(receiptPath(j), {
    id: j.id,
    datasetId: j.datasetId,
    tree: current,
    targetReadOnly,
    gitBucketMoves,
    pendingGit: await collectPendingGitProofs(payloadPath(j), targetTree),
    evidence
  })
  signal?.throwIfAborted()
  j.phase = "committing"
  j.remainingFiles = current.files.filter((file) => safeToRelease(file.name, file.hash)).length
  await save(j)
}

// Hash outside Git admission and monitor ordinary edits until the synchronous locator switch.
// Target Git events have their own receipt: replay may legitimately add or promote entries.
function watchPublicationTree(root: string, side: "source" | "target", signal: AbortSignal) {
  let changed = false
  let gitRevision = 0
  const watcher = watch(root, { recursive: true, signal }, (_event, name) => {
    if (name) {
      if (side === "target" && isGitHistory(name)) {
        gitRevision++
        return
      }
      for (let path = join(root, name); path !== root; path = dirname(path)) {
        if (keepAtSource(root, path)) return
        if (dirname(path) === path) break
      }
    }
    changed = true
  })
  watcher.on("error", () => {
    changed = true
  })
  return {
    get gitRevision() {
      return gitRevision
    },
    assertUnchanged(verifiedGitRevision = gitRevision) {
      if (changed || verifiedGitRevision !== gitRevision) {
        const label = side === "source" ? "源数据" : "目标数据"
        throw new Error("发布前" + label + "发生变化，请关闭外部写入后重试")
      }
    }
  }
}

async function finishCommit(
  j: Journal,
  recovering: boolean,
  inspection: WindowsStorageInspection,
  watchSignal: AbortSignal,
  progress?: MigrationProgress
): Promise<void> {
  if (!j.payloadId) throw new Error("目标数据集身份缺失")
  if (relative(getActiveRootForMigration(), j.target)) assertOutsideInstallation(j.target)
  await assertStage(j)
  if (!(await exists(j.target))) {
    await assertSource(j)
    if ((await directoryIdentity(payloadPath(j))) !== j.payloadId)
      throw new Error("暂存副本已被替换")
    await rename(payloadPath(j), j.target)
  }
  if ((await directoryIdentity(j.target)) !== j.payloadId) throw new Error("目标目录已被替换")
  // Arm only after rename. Rechecking the published bytes covers the interval since staging.
  const targetWatch = watchPublicationTree(j.target, "target", watchSignal)
  const frozen = await readReceiptData(j)
  const sourceWatch = !relative(getActiveRootForMigration(), j.source)
    ? watchPublicationTree(j.source, "source", watchSignal)
    : undefined
  if (sourceWatch) {
    await assertSource(j)
    // Old receipts and ordinary stream hashes cannot prove the source has no NTFS ADS.
    // This also covers a stream added during validation or before a commit-stage restart.
    progress?.("正在复查源文件属性和数据流")
    const sourceReadOnly = await inspection.assertTree(j.source)
    if (frozen.targetReadOnly === undefined && sourceReadOnly.length)
      throw new Error("旧版迁移未记录只读属性，请撤回此次迁移后重试")
    assertReadOnlyFiles(readOnlyNames(frozen.tree), sourceReadOnly)
    if (
      JSON.stringify(frozen.tree) !==
      JSON.stringify(await scanWithProgress(j.source, "提交前的源文件", progress))
    ) {
      throw new Error("发布前源数据或目标内容发生变化；未切换活动数据集")
    }
  }
  let verifiedGitRevision = targetWatch.gitRevision
  // A recovered live route can still write Git history. Its scan waits for admission to close.
  const publishedTree = await scanWithProgress(
    j.target,
    "提交前的目标文件",
    progress,
    undefined,
    recovering ? (name) => name !== join("git-hooks", "events") : undefined
  )
  if (j.publishedHash !== nonEventContentSignature(publishedTree))
    throw new Error("发布校验发现目标数据缺失或改变，未放行业务写入")
  const locator = getStorageLocation()
  const published = !relative(locator.root, j.target)
  if (
    published &&
    (locator.lastTransactionId !== j.id ||
      locator.datasetId !== j.datasetId ||
      locator.generation !== j.generation + 1)
  )
    throw new Error("目标定位记录与 Git 迁移事务不符")
  const publish = () => {
    sourceWatch?.assertUnchanged()
    targetWatch.assertUnchanged(verifiedGitRevision)
    commitStorageRoot(j.source, j.target, j.id, j.legacyRequirementsPromoted)
  }
  await finishStorageGitBarrier(j.target, publish, {
    stage: stagePath(j),
    onPreservedHooks: async (paths) => {
      const warning = paths.length
        ? `已原样保留 ${paths.length} 个 Git hook。若这些脚本调用旧数据目录的采集工具，请在旧盘离线前核对其路径。\n${paths.slice(0, 3).join("\n")}`
        : undefined
      if (warning !== j.preservedHooksWarning) {
        j.preservedHooksWarning = warning
        await save(j)
      }
    },
    priorPublication: published
      ? {
          source: j.source,
          datasetId: j.datasetId,
          recordCaptureGap: async (queue) => {
            j.gitCaptureWarning =
              "迁移切换期间部分 Git 采集未完成。已保留原始暂存记录，请核对该时段的提交和推送。记录：" +
              queue
            await save(j)
          }
        }
      : undefined,
    verify: async (replay) => {
      if (frozen.targetReadOnly !== undefined) {
        progress?.("正在复查目标文件属性和数据流")
        const observed = await inspection.assertTree(j.target)
        // A legitimate Git promotion can change a pending file's name. The frozen
        // Git verifier below follows that specific move and checks its ReadOnly bit.
        const included = (name: string) => !isGitHistory(name)
        assertReadOnlyFiles(frozen.targetReadOnly.filter(included), observed.filter(included))
      }
      const rescanGit =
        recovering ||
        replay.directories.size > 0 ||
        replay.items.size > 0 ||
        targetWatch.gitRevision !== verifiedGitRevision
      verifiedGitRevision = targetWatch.gitRevision
      const published = rescanGit
        ? await scanWithProgress(j.target, "Git 历史文件", progress, undefined, isGitHistory)
        : publishedTree
      const receipt = j.replayHash ? await readGitReplayReceipt(stagePath(j), j.replayHash) : frozen
      await verifyFrozenGitHistory(
        j.source,
        j.target,
        receipt.tree,
        published,
        replay,
        receipt.pendingGit,
        "gitBucketMoves" in receipt ? receipt.gitBucketMoves : undefined,
        frozen.targetReadOnly !== undefined
      )
      if (!replay.live && replay.items.size) {
        j.replayHash = await saveGitReplayReceipt(stagePath(j), j.target, published)
        await save(j)
      }
      if ((await directoryIdentity(j.target)) !== j.payloadId) throw new Error("目标目录已被替换")
    }
  })
  j.phase = "completed"
  delete j.error
  await save(j)
  // A hard kill during a file copy can leave private intermediate files. Never recurse into
  // unknown stage contents during post-commit cleanup.
  await cleanStagingFiles(j)
}

async function cleanStagingFiles(j: Journal, requireCleanup = false): Promise<void> {
  try {
    await assertStage(j)
    for (const name of await readdir(stagePath(j))) {
      if (/^(?:[0-9a-f-]{36}\.partial|git-replay-[a-f0-9]{64}\.json)$/i.test(name))
        await unlink(join(stagePath(j), name))
      if (name === "git-replay.partial" || name === "git-pending.partial")
        await rm(join(stagePath(j), name), { recursive: true, force: true })
    }
    await rmdir(stagePath(j))
  } catch (error) {
    if (requireCleanup) throw error
    /* The completed journal remains authoritative if cleanup was interrupted. */
  }
}

export async function runPendingStorageMigration(
  signal?: AbortSignal,
  progress?: MigrationProgress
): Promise<void> {
  await exclusive(async () => {
    const j = readJournal()
    if (!j || !openPhases.has(j.phase)) return
    const inspection = new WindowsStorageInspection()
    const publicationWatch = new AbortController()
    try {
      delete j.error
      if (j.phase === "cancelling") {
        progress?.("正在撤回迁移并清理暂存副本")
        await finishCancellation(j)
        return
      }
      const recovering = j.phase === "committing"
      assertMigrationTargetPlacement(j.source, j.target)
      if (!recovering) await copyAndValidate(j, inspection, signal, progress)
      progress?.("正在提交已校验的数据位置并恢复 Git 写入")
      await finishCommit(j, recovering, inspection, publicationWatch.signal, progress)
    } catch (error) {
      const fsError = error as (NodeJS.ErrnoException & { dest?: string }) | null
      if (fsError?.syscall === "rename" && fsError.dest === journalPath()) throw error
      // V8 JSON SyntaxErrors can quote raw credential/configuration bytes in their message.
      const failure =
        error instanceof SyntaxError
          ? new Error("历史数据中有无法解析的 JSON，已保留原始文件")
          : error instanceof Error
            ? error
            : new Error("迁移未完成")
      j.error = failure.message
      // The old journal is durable if saving this diagnostic fails too.
      await save(j).catch(() => undefined)
      throw failure
    } finally {
      publicationWatch.abort()
      inspection.close()
    }
  })
}

async function originalTargetParentAvailable(j: Journal): Promise<boolean> {
  return (await directoryIdentity(dirname(j.target)).catch(() => undefined)) === j.parentId
}

export async function cancelStorageMigration(): Promise<StorageMigrationStatus> {
  return exclusive(async () => {
    const j = readJournal()
    if (!j || !openPhases.has(j.phase)) return getStorageMigrationStatus()
    if (j.phase === "committing" && relative(getActiveRootForMigration(), j.source)) {
      throw new Error("已进入发布阶段，请恢复完成此次迁移")
    }
    await assertSource(j)
    if (j.phase !== "cancelling") {
      // A validated tree still in private staging has not been published by this
      // cancellation. Otherwise keep the commit evidence across a restart even
      // if the user has already moved the public directory to an unknown name.
      if (
        j.phase !== "committing" ||
        (j.publishedHash &&
          j.payloadId &&
          (await originalTargetParentAvailable(j)) &&
          (await directoryIdentity(payloadPath(j)).catch(() => undefined)) === j.payloadId)
      )
        delete j.publishedHash
      j.phase = "cancelling"
      await save(j)
    }
    await finishCancellation(j)
    return getStorageMigrationStatus()
  })
}

async function removeCancelledManifest(j: Journal): Promise<void> {
  const manifest = receiptPath(j)
  const prefix = basename(manifest) + "."
  await rm(manifest, { force: true })
  // A process killed during the atomic write cannot run its finally block.
  for (const name of await readdir(dirname(manifest))) {
    if (
      name.startsWith(prefix) &&
      /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}\.tmp$/i.test(name.slice(prefix.length))
    )
      await unlink(join(dirname(manifest), name))
  }
}

async function finishCancellation(j: Journal): Promise<void> {
  await assertSource(j)
  await finishStorageGitBarrier(j.source)
  // A replacement volume can contain a clone of the entire transaction staging tree.
  const originalParent = await originalTargetParentAvailable(j)
  const hasStage = originalParent && (await exists(stagePath(j)))
  if (hasStage) await assertStage(j)
  // A published tree can outlive its empty staging directory.
  const retained = originalParent
    ? await withdrawPublishedStorage(j, hasStage ? payloadPath(j) : undefined)
    : {
        path: j.retainedCancelledTarget ?? (j.publishedHash ? j.target : stagePath(j)),
        verified: false
      }
  if (retained) {
    j.retainedCancelledTarget = retained.path
    j.retainedTargetVerified = retained.verified
    await save(j)
  }
  if (hasStage) {
    await discardUnpublishedPayload(j)
    await cleanStagingFiles(j, true)
  }
  await removeCancelledManifest(j)
  j.phase = "cancelled"
  delete j.error
  await save(j)
}

// This is narrower than the copy set. Arbitrary workspace files, user plugins,
// external hook shims and opaque artifacts never qualify for a source-side unlink.
function safeToRelease(name: string, hash: string): boolean {
  const path = name.replace(/\\/g, "/")
  const family = sqliteDurableVariantBase(basename(name))
  if (
    family &&
    ((dirname(name) === "." && ["cmbcoworkagent", "langgraph"].includes(family)) ||
      (dirname(name) === "threads" && /^[A-Za-z0-9_-]+$/.test(family)))
  )
    return true
  if (
    /^git-hooks\/events\/[0-9a-f]{40}\/(?:pending|ready|processed|skipped)\/\d+-\d+-[0-9a-f]{8}(?:-\d+)?\/(?:meta\.json|files\/\d{4,}\.blob)$/.test(
      path
    )
  )
    return true
  if (/^git-hooks\/events\/[0-9a-f]{40}\/(?:processed-)?push-intents\/[0-9a-f-]+\.json$/.test(path))
    return true
  if (/^traces\/[A-Za-z0-9_-]+\/[A-Za-z0-9_-]+\.jsonl$/.test(path)) return true
  if (path === "traces/.trace-key-v1.json") return false // Preserve the key for retained/late traces.
  if (path === "subagent-transcript-content/" + hash.slice(0, 2) + "/" + hash + ".json") return true
  if (
    /^bot-image-inputs\/[a-f0-9-]{36}\/\.bot-deliveries\/[a-f0-9]{64}\/source\.(png|jpe?g|webp)$/i.test(
      path
    ) &&
    path.split("/")[3] === hash
  )
    return true
  if (
    path.includes("/.bot-deliveries/" + hash + "/") &&
    /^(?:projects\/[^/]+\/[^/]+\/attachments\/(?:thread-[a-f0-9]{64}|work-[\w-]+)|bots\/workspaces\/[\w-]+)\/\.bot-deliveries\/[a-f0-9]{64}\/[^/]+$/.test(
      path
    )
  )
    return true
  return /^logs\/(?:main|renderer)\.log(?:\.\d+)?$/.test(path)
}

export async function getReleasableStorageCopies(): Promise<
  Array<{ id: string; source: string; target: string; remainingFiles?: number }>
> {
  const current = readJournal()
  if (!current) return []
  const candidates: Journal[] = [current]
  for (const name of await readdir(getStorageControlDir())) {
    if (!/^migration-[a-f0-9-]{36}\.json$/.test(name)) continue
    const j = readJournal(join(getStorageControlDir(), name))
    if (j && j.id !== current.id && j.datasetId === current.datasetId) candidates.push(j)
  }
  return candidates
    .filter(
      (j) => j.phase === "completed" ||
        (j.phase === "released" && (j.releaseRetryCountVersion !== 1 || j.remainingFiles))
    )
    // Earlier releases counted only file-operation errors. Their zero is unknown until
    // the next confirmed cleanup rechecks the source and target receipts.
    .map(({ id, source, target, remainingFiles, phase, releaseRetryCountVersion }) => ({
      id,
      source,
      target,
      remainingFiles: phase === "released" && releaseRetryCountVersion !== 1 ? undefined : remainingFiles
    }))
}

function releaseToken(j: Journal, file: FileEntry): string {
  const token = createHash("sha256").update(file.name).digest("hex").slice(0, 24)
  return join(dirname(file.name), ".cmb-release-" + j.id + "-" + token)
}

async function retainSourceFile(j: Journal, file: FileEntry): Promise<boolean> {
  const original = join(j.source, file.name)
  if (await exists(original)) return true
  const name = releaseToken(j, file)
  const staged = join(j.source, name)
  if (!(await exists(staged))) return false
  // A prior release may have stopped after renaming the source but before unlinking it.
  // Re-publish only a verified original and never overwrite a late user replacement.
  const copy = await hashStableFile(j.source, name)
  if (copy.id === file.id && copy.hash === file.hash) {
    await link(staged, original)
    await unlink(staged)
  }
  return true
}

async function releaseVerifiedFile(
  j: Journal,
  file: FileEntry,
  inspection: WindowsStorageInspection
): Promise<"removed" | "absent" | "kept"> {
  const original = join(j.source, file.name)
  const tokenName = releaseToken(j, file)
  const staged = join(j.source, tokenName)
  const stagedAlready = await exists(staged)
  const lockPath = stagedAlready ? staged : original
  let lockId = file.id
  if (!stagedAlready) {
    if (!(await exists(original))) return "absent"
    const before = await hashStableFile(j.source, file.name)
    if (
      before.readOnly ||
      before.id !== file.id ||
      before.hash !== file.hash ||
      before.changed !== file.changed
    )
      return "kept"
    if (await inspection.mustPreserve(original)) return "kept"
  } else {
    // A prior run can have captured a replacement in its rename. Verify the
    // inode at this private name and return it to the user if the proof differs.
    const entry = await lstat(staged, { bigint: true })
    if (!entry.isFile()) return "kept"
    lockId = [entry.dev, entry.ino].join(":")
  }
  return inspection.withReleaseFiles([{ path: lockPath, id: lockId }], async () => {
    if (!stagedAlready) await rename(original, staged)
    // A concurrent replacement between hashing and rename must never turn into an unlink
    // of that replacement. A deterministic token also recovers a kill just after rename.
    const moved = await hashStableFile(j.source, tokenName)
    if (
      moved.readOnly ||
      moved.id !== file.id ||
      moved.hash !== file.hash ||
      (await inspection.mustPreserve(staged))
    ) {
      try {
        await link(staged, original) // Exclusive publication: never overwrite a newly created file.
        await unlink(staged)
      } catch {
        /* Preserve both entries if the original name is already taken. */
      }
      return "kept"
    }
    const final = await lstat(staged, { bigint: true })
    if ([final.dev, final.ino].join(":") !== moved.id || String(final.ctimeNs) !== moved.changed)
      return "kept"
    inspection.assertActive()
    await unlink(staged)
    return "removed"
  })
}

type FileProof = [
  source: string,
  sourceHash: string,
  destination: string,
  destinationHash: string | null
]

export function controlReceiptBytes(tree: TreeManifest): number {
  const base = Buffer.byteLength(JSON.stringify(tree))
  const evidence = tree.files.reduce((total, file) => {
    const nameBytes = Buffer.byteLength(JSON.stringify(file.name))
    const protection = file.readOnly ? nameBytes + 512 : 0
    if (!safeToRelease(file.name, file.hash)) return total + protection
    return total + protection + 2 * nameBytes + 512
  }, 0)
  // A relocated Git bucket adds two SHA-1 names to the final receipt.
  const buckets = tree.directories.filter((dir) =>
    /^git-hooks[\\/]events[\\/][a-f0-9]{40}$/i.test(dir)
  ).length
  return 2 * base + evidence + buckets * 90 + 256 * 1024
}

async function targetEvidence(j: Journal, active: string, generation: number) {
  const journals = [j]
  const current = readJournal()
  if (current) journals.push(current)
  for (const name of await readdir(getStorageControlDir())) {
    if (/^migration-[a-f0-9-]{36}\.json$/.test(name)) {
      const archived = readJournal(join(getStorageControlDir(), name))
      if (archived) journals.push(archived)
    }
  }
  const steps: Map<string, FileProof>[] = []
  let authority = j.source
  for (let g = j.generation; g < generation; g++) {
    const step = journals.find(
      (row) =>
        row.datasetId === j.datasetId &&
        row.generation === g &&
        !relative(row.source, authority) &&
        ["completed", "released"].includes(row.phase)
    )
    if (!step) throw new Error("缺少跨代迁移凭据，已保留旧副本")
    const data = JSON.parse(await readFile(receiptPath(step), "utf8"))
    if (data.id !== step.id || !Array.isArray(data.evidence))
      throw new Error("目标校验凭据不可用，已保留旧副本")
    const evidence = data.evidence as FileProof[]
    steps.push(new Map(evidence.map((row) => [row[0], row])))
    authority = step.target
  }
  if (relative(active, authority)) throw new Error("活动数据位置与迁移链不符，已保留旧副本")
  return async (file: FileEntry): Promise<boolean> => {
    let name = file.name,
      hash = file.hash
    for (const step of steps) {
      const proof = step.get(name)
      if (!proof || proof[1] !== hash || !proof[3]) return false
      name = proof[2]
      hash = proof[3]
    }
    if (!isWithin(active, join(active, name)) || !(await exists(join(active, name)))) return false
    const target = await hashStableFile(active, name)
    return target.hash === hash && Boolean(target.readOnly) === Boolean(file.readOnly)
  }
}

export async function releasePreviousStorage(id?: string): Promise<{
  removedFiles: number
  releasedBytes: number
  preservedFiles: number
  unverifiedTargetFiles: number
}> {
  const inspection = new WindowsStorageInspection()
  return exclusive(async () => {
    if (id && !/^[a-f0-9-]{36}$/.test(id)) throw new Error("请选择已登记的迁移记录")
    const current = readJournal()
    if (current && openPhases.has(current.phase)) throw new Error("请先完成当前迁移")
    const path =
      id && id !== current?.id
        ? join(getStorageControlDir(), "migration-" + id + ".json")
        : journalPath()
    const j = readJournal(path)
    if (!j || !["completed", "released"].includes(j.phase)) throw new Error("尚无已完成的迁移")
    const loc = getStorageLocation()
    if (
      !relative(loc.root, j.source) ||
      loc.datasetId !== j.datasetId ||
      loc.generation <= j.generation ||
      (!relative(loc.root, j.target) && (await directoryIdentity(j.target)) !== j.payloadId) ||
      (await directoryIdentity(j.source)) !== j.sourceId
    ) {
      throw new Error("活动目录或旧副本身份已改变")
    }
    if (!loc.lastTransactionId) throw new Error("活动数据集缺少最近迁移的定位凭据")
    const mainHistoryConfirmed = await verifyCleanupHistory(loc.root, j.id, loc.lastTransactionId)
    const tree = await readReceipt(j)
    const canRelease = await targetEvidence(j, loc.root, loc.generation)
    const before = await statfs(j.source, { bigint: true })
    let removedFiles = 0,
      preservedFiles = 0,
      unverifiedTargetFiles = 0,
      retryableFiles = 0
    const families = new Map<string, FileEntry[]>()
    for (const file of tree.files) {
      const family = sqliteFamilyName(file.name)
      if (
        family &&
        safeToRelease(family, file.hash) &&
        isWithin(j.source, join(j.source, file.name))
      ) {
        const members = families.get(family) ?? []
        members.push(file)
        families.set(family, members)
        continue
      }
      if (!safeToRelease(file.name, file.hash) || !isWithin(j.source, join(j.source, file.name))) {
        preservedFiles++
        continue
      }
      try {
        if ((await directoryIdentity(j.source)) !== j.sourceId) throw new Error("旧副本已改变")
        if (!(await canRelease(file))) {
          if (await retainSourceFile(j, file)) {
            preservedFiles++
            unverifiedTargetFiles++
            retryableFiles++
          }
          continue
        }
        const result = await releaseVerifiedFile(j, file, inspection)
        if (result === "removed") removedFiles++
        if (result === "kept") preservedFiles++
      } catch {
        preservedFiles++
        retryableFiles++
      }
    }
    for (const [family, members] of families) {
      try {
        if ((await directoryIdentity(j.source)) !== j.sourceId) throw new Error("旧副本已改变")
        let targetProven = family !== "cmbcoworkagent.sqlite" || mainHistoryConfirmed
        for (const member of members) {
          // Recover an interruption of the previous, single-file release protocol.
          if (await exists(join(j.source, releaseToken(j, member))))
            await retainSourceFile(j, member)
          if (targetProven && !(await canRelease(member))) targetProven = false
        }
        const result = await releaseSourceSqliteFamily(
          j.source,
          j.id,
          family,
          members,
          targetProven,
          inspection
        )
        removedFiles += result.removed
        preservedFiles += result.kept
        retryableFiles += targetProven ? result.retryable : Math.max(result.retryable, result.kept)
        if (!targetProven) unverifiedTargetFiles += result.kept
      } catch {
        preservedFiles += members.length
        retryableFiles += members.length
      }
    }
    j.phase = "released"
    j.remainingFiles = retryableFiles
    j.releaseRetryCountVersion = 1
    await writeJsonAtomic(path, j)
    const after = await statfs(j.source, { bigint: true })
    const releasedBytes = Math.max(
      0,
      Number(after.bavail * after.bsize - before.bavail * before.bsize)
    )
    return { removedFiles, releasedBytes, preservedFiles, unverifiedTargetFiles }
  }).finally(() => inspection.close())
}
