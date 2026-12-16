import type { StructuredPatch } from "diff"
import type { CompactWriteCall } from "../../shared/turn-file-changes"
import { setImmediate as yieldWorker } from "node:timers/promises"
import type { DatabaseSync } from "node:sqlite"
import { isMainThread } from "node:worker_threads"
import { isAscii, isUtf8 } from "node:buffer"
import { execFile } from "node:child_process"
import type { BigIntStats } from "node:fs"
import path from "node:path"
import { lstat, realpath } from "node:fs/promises"
import { promisify } from "node:util"
import { AsyncSemaphore } from "../agent/async-lock"
import { getCmbCoworkAgentDataRoot } from "../app-data-root"
import { NativeSqliteAdapter } from "../db/native-sqlite-adapter"
import {
  findArchivedToolFiles, findToolFileResult, findToolFileTurn, type ArchivedToolOccurrence
} from "./turn-file-tool-history"
import { isStreamedToolResultCopySql } from "../thread-message-hydration/tool-replay-evidence"
import { findProtectedMarketRootAsync, hasMarketContentMarker, marketContentAncestors } from "./market-content"
import { withoutGitRepositoryOverrides } from "./git-environment"
import { normalizeGitDirPath } from "./git-worktree-write-gate"
import { openStableFileHandle, readStableFileHandleBounded } from "./stable-file-handle"
import {
  CREATION_TOOL_PATCH_KEY,
  evidenceIdentity,
  isPrivateTurnFile,
  MAX_IMAGE_BYTES,
  MAX_TURN_FILES,
  TURN_FILE_PATCH_TIMEOUT_MS,
  TRUSTED_TOOL_FILE_PREVIEW_MAX_PATH_LENGTH,
  TRUSTED_TOOL_FILE_PREVIEW_MAX_SOURCES,
  parseFileGuard,
  safeRelativePath,
  threadIncarnationSql,
  type FileGuard
} from "./turn-file-schema"

const MAX_TURN_BYTES = 4 * 1024 * 1024
const RETAINED_IMAGE_PAIRS = 1024
const REPEATED_EDIT_COUNT_TIMEOUT_MS = 8
const MIXED_SHELL_NOTE = "混有 Shell 和文件工具的修改"
const EMPTY_SQLITE_BLOB = new Uint8Array(1).subarray(0, 0)

/** Node 22 can bind a zero-length view with no backing storage as SQL NULL. */
function bindFileSnapshot(bytes: Uint8Array | null): Uint8Array | null {
  return bytes?.byteLength === 0 ? EMPTY_SQLITE_BLOB : bytes
}

const captureFailureNotes = {
  location: "无法确认写入文件所在的工作区或目录",
  protected: "文件受市场资源保护",
  unverified: "无法验证文件的市场资源保护状态"
}

export interface FileObservation {
  thread: string
  turn: string
  incarnation: string
  root: string
  path: string
  before?: Uint8Array | null
  after?: Uint8Array | null
  event: string
  target: FileGuard | null
  encoding?: string
  edit?: { call: string; capturedAt: number }
  captureFailure?: keyof typeof captureFailureNotes
}

export type CaptureMarker = Pick<FileObservation, "thread" | "turn"> & {
  cancelledEvent: string
}

function absent(error: unknown): boolean {
  return (error as NodeJS.ErrnoException).code === "ENOENT"
}

export async function filePathGuard(
  root: string,
  relative: string,
  allowMissing = false,
  options?: { allowLinked?: boolean; verification?: TurnFileVerification }
): Promise<FileGuard> {
  if (!safeRelativePath(relative)) throw new Error("路径不在工作区")
  const verification = options?.verification
  const readPath = <T>(read: () => Promise<T>) => verification ? verification.read(read) : read()
  const file = path.join(root, relative)
  const physical = await readPath(() => realpath(root))
  const parent = path.dirname(file)
  const canonicalParent = await readPath(() => realpath(parent))
  const physicalFile = path.join(physical, relative)
  const dataRoot = getCmbCoworkAgentDataRoot()
  const privateRoot = await readPath(() => realpath(dataRoot).catch(() => dataRoot))
  const checkProtection = verification?.read ?? withHistoryEvidenceDisk
  if (canonicalParent !== path.dirname(physicalFile)) {
    throw new Error("路径包含符号链接")
  }
  if (
    isPrivateTurnFile(physicalFile, privateRoot) ||
    await checkProtection(() => findProtectedMarketRootAsync(file, physicalFile, verification?.signal))
  ) {
    throw new Error("应用管理的文件")
  }
  const [location, stat] = await Promise.all([
    directoryGuard(physical, canonicalParent, verification),
    readPath(() => lstat(file, { bigint: true }).catch((error: unknown) => {
      if (allowMissing && absent(error)) return null
      throw error
    }))
  ])
  if (stat && (!stat.isFile() || (!options?.allowLinked && stat.nlink !== 1n))) {
    throw new Error("文件不是独立的普通文件")
  }
  if (stat) {
    location.identity[3] = Number(stat.mode)
    location.file = evidenceIdentity(stat)
    if (stat.birthtimeNs > 0n) location.fileBirthNs = String(stat.birthtimeNs)
  }
  return location
}

/** Directory identities authorize a future rewind. The diff only needs the tool's own bytes. */
export async function directoryGuard(
  physical: string, parent: string, verification?: TurnFileVerification
): Promise<FileGuard> {
  const inspect = (dir: string) => verification
    ? verification.read(() => lstat(dir, { bigint: true }))
    : lstat(dir, { bigint: true })
  const root = inspect(physical)
  const [rootStat, parentStat] = await Promise.all([root, parent === physical ? root : inspect(parent)])
  if (!rootStat.isDirectory() || !parentStat.isDirectory()) throw new Error("工作区或文件所在目录已变化")
  return {
    identity: [physical, String(rootStat.dev), String(rootStat.ino), null],
    parent: [String(parentStat.dev), String(parentStat.ino)],
    file: null
  }
}

type CheckoutGuard = Pick<Required<FileGuard>, "gitDir" | "head">
type CheckoutCheck = (verification?: TurnFileVerification) => Promise<void>
type CheckoutObservation = { checkout?: CheckoutGuard; check: CheckoutCheck }
/** Same-parent evidence is shared within one read phase or one file publication. */
export type CheckoutChecks = Map<string, CheckoutObservation>

const GIT_METADATA_LIMIT = 16 * 1024
const REPORTS_FILE_BLOCKS = process.platform === "darwin" || process.platform === "linux"
const objectId = /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/i
const runGit = promisify(execFile)
const checkoutGitReads = new AsyncSemaphore(2)
const checkoutGitQueries = new Map<string, Promise<string>>()
const evidenceDisk = new AsyncSemaphore(isMainThread ? 2 : 1)
const recoveryDisk = new AsyncSemaphore(1)
// Reserve capacity for the file itself even if multiple directory probes hang.
// Keep at most three capture reads in flight across all workspaces.
const directoryDisk = new AsyncSemaphore(2)
const captureDisk = new AsyncSemaphore(3)
const captureWorkspaces = new Map<string, {
  reads: AsyncSemaphore; users: number; stalled: AbortController
}>()
const HISTORY_DISK_TIMEOUT_MS = 2000
const CAPTURE_METADATA_TIMEOUT_MS = 150
const CAPTURE_QUEUE_LIMIT_MS = 1500
const PROTECTION_RECHECK_TIMEOUT_MS = 500

export interface TurnFileVerification {
  signal: AbortSignal
  read<T>(read: () => Promise<T>): Promise<T>
}

export class TurnFileVerificationTimeoutError extends Error {
  constructor() {
    super("验证文件状态超时")
  }
}

export function withHistoryDeadline<T>(
  run: (signal: AbortSignal) => Promise<T>,
  timeoutMs = HISTORY_DISK_TIMEOUT_MS,
  signal?: AbortSignal
) {
  // A native read already in progress retains its permit until it returns.
  // Cancel queued work and unblock a user waiting for a disconnected volume.
  const controller = new AbortController()
  const deadline = signal ? AbortSignal.any([signal, controller.signal]) : controller.signal
  const timeout = Promise.withResolvers<never>()
  const timer = setTimeout(() => {
    const error = new TurnFileVerificationTimeoutError()
    controller.abort(error)
    timeout.reject(error)
  }, timeoutMs)
  timer.unref()
  return Promise.race([run(deadline), timeout.promise])
    .finally(() => clearTimeout(timer))
}

export function withHistoryEvidenceDisk<T>(read: () => Promise<T>, signal?: AbortSignal) {
  if (!isMainThread) return evidenceDisk.run(read, signal)
  return withHistoryDeadline((deadline) => evidenceDisk.run(read, deadline), HISTORY_DISK_TIMEOUT_MS, signal)
}

/** A background directory scan owns one slot until its last native read and close finish. */
export function runTurnFileRecoveryScan(scan: () => Promise<void>): Promise<void> {
  // Startup recovery and marker cleanup must leave one slot for the Windows writer.
  if (process.platform === "win32") return recoveryDisk.run(() => evidenceDisk.run(scan))
  return evidenceDisk.run(scan)
}

export function verifyTurnFileReads<T>(verify: (verification: TurnFileVerification) => Promise<T>) {
  const reads = new AsyncSemaphore(1)
  // Each verification can hold only one physical slot, including while an expired
  // native syscall drains. Later verifications may use the second slot.
  return withHistoryDeadline((signal) => verify({
    signal,
    read: (read) => reads.run(() => evidenceDisk.run(async () => {
      const result = await read()
      signal.throwIfAborted()
      return result
    }, signal), signal)
  }))
}

/** Start the short evidence timeout when this verification enters its physical I/O slot. */
export function verifyTurnFileCapture<T>(
  root: string,
  verify: (verification: TurnFileVerification) => Promise<T>,
  signal?: AbortSignal,
  phase: "capture" | "protection" | "directory" = "capture"
): Promise<T> {
  const protectionRecheck = phase === "protection"
  const timeoutMs = protectionRecheck ? PROTECTION_RECHECK_TIMEOUT_MS : CAPTURE_METADATA_TIMEOUT_MS
  // Directory timeouts must never cancel the file snapshot.
  const key = phase === "directory" ? `directory:${root}` : root
  const disk = phase === "directory" ? directoryDisk : evidenceDisk
  const workspace = captureWorkspaces.get(key) ??
    { reads: new AsyncSemaphore(1), users: 0, stalled: new AbortController() }
  if (!protectionRecheck && workspace.stalled.signal.aborted) {
    return Promise.reject(workspace.stalled.signal.reason)
  }
  captureWorkspaces.set(key, workspace)
  workspace.users++
  const queued = AbortSignal.any([
    AbortSignal.timeout(CAPTURE_QUEUE_LIMIT_MS),
    ...(protectionRecheck ? [] : [workspace.stalled.signal]),
    ...(signal ? [signal] : [])
  ])
  const result = Promise.withResolvers<T>()

  const run = async () => {
    const active = new AbortController()
    const deadline = signal ? AbortSignal.any([signal, active.signal]) : active.signal
    const reads = new AsyncSemaphore(1)
    let pending: Promise<unknown> | undefined
    function expire(nativeStall = false) {
      const error = new TurnFileVerificationTimeoutError()
      active.abort(error)
      if (nativeStall) workspace.stalled.abort(error)
      result.reject(error)
    }
    const readTimeoutMs = protectionRecheck ? timeoutMs / 2 : CAPTURE_METADATA_TIMEOUT_MS
    function scheduleExpiry(ms: number, nativeStall = false) {
      let checkPhase: NodeJS.Immediate | undefined
      const timer = setTimeout(() => {
        if (protectionRecheck) {
          // Let any ready disk callbacks run first after a busy main event loop.
          checkPhase = setImmediate(() => expire(nativeStall))
          checkPhase.unref()
        } else expire(nativeStall)
      }, ms)
      timer.unref()
      return () => {
        clearTimeout(timer)
        clearImmediate(checkPhase)
      }
    }
    const cancelExpiry = scheduleExpiry(timeoutMs)
    try {
      result.resolve(await verify({
        signal: deadline,
        read: (read) => reads.run(async () => {
          const reading = read()
          pending = reading
          // Compound expiry rejects this check. Only a stalled native read
          // can keep the lane occupied long enough to reject foreground checks.
          const cancelReadExpiry = scheduleExpiry(readTimeoutMs, true)
          try {
            const value = await reading
            deadline.throwIfAborted()
            return value
          } finally {
            cancelReadExpiry()
            pending = undefined
          }
        }, deadline)
      }))
    } catch (error) {
      result.reject(error)
    } finally {
      cancelExpiry()
      active.abort()
      // Keep the workspace and shared permits until any entered native read drains.
      await pending?.catch(() => undefined)
      if (workspace.stalled.signal.aborted) workspace.stalled = new AbortController()
    }
  }
  const io = workspace.reads.run(() => {
    const admission = AbortSignal.any([queued, AbortSignal.timeout(timeoutMs)])
    return disk.run(() => captureDisk.run(run, admission), admission)
  }, queued)
  void io.catch(result.reject).finally(() => {
    if (--workspace.users === 0) captureWorkspaces.delete(key)
  })
  return result.promise
}

/** Recheck the lexical and physical path after the write, before saving any bytes. */
export function snapshotCaptureFailure(
  root: string, relative: string, physicalRoot: string
): Promise<FileObservation["captureFailure"]> {
  const file = path.resolve(root, relative)
  const physical = path.join(physicalRoot, relative)
  const ancestors = marketContentAncestors([file, physical])
  return withHistoryDeadline(async (signal) => {
    const parent = await verifyTurnFileCapture(root, ({ read }) =>
      read(() => realpath(path.dirname(file))), signal, "protection")
    if (parent !== path.dirname(physical)) return "location"
    for (;;) {
      const allowed = await verifyTurnFileCapture(root, async ({ read }) => {
        // Fast lookups share one disk turn. Leave room for one more native
        // read within its deadline, then yield to queued writes on slow disks.
        const yieldAt = performance.now() + PROTECTION_RECHECK_TIMEOUT_MS / 2
        do {
          const next = ancestors.next()
          if (next.done) return true
          if (await read(() => hasMarketContentMarker(next.value))) return false
        } while (performance.now() < yieldAt)
        return undefined
      }, signal, "protection")
      if (allowed !== undefined) return allowed ? undefined : "protected"
    }
  })
}

export async function fileGuard(
  root: string,
  relative: string,
  options?: { allowMissing?: boolean; checkoutChecks?: CheckoutChecks; verification?: TurnFileVerification }
): Promise<FileGuard> {
  const verification = options?.verification
  const target = await filePathGuard(root, relative, options?.allowMissing, { verification })
  const parent = path.dirname(path.join(target.identity[0], relative))
  const checks = options?.checkoutChecks
  let observed = checks?.get(parent)
  if (!observed) {
    observed = await readCheckout(parent, verification)
    checks?.set(parent, observed)
  }
  return { ...target, ...observed.checkout }
}

function checkoutUnverified(): never {
  throw new Error("无法验证当前 Git 检出")
}

function gitStat(file: string): Promise<BigIntStats | null> {
  return lstat(file, { bigint: true }).catch((error: unknown) => {
    if (absent(error)) return null
    throw error
  })
}

function checkoutStat(file: string, signal?: AbortSignal): Promise<BigIntStats | null> {
  return withHistoryEvidenceDisk(() => gitStat(file), signal)
}

async function findGitDirectory(
  parent: string,
  stat: (file: string) => Promise<BigIntStats | null> = checkoutStat
) {
  let dir = parent
  for (;;) {
    const marker = path.join(dir, ".git")
    const observed = await stat(marker)
    if (observed) return { dir, marker, stat: observed }
    const next = path.dirname(dir)
    if (next === dir) return
    dir = next
  }
}

function checkoutStamp(stat: BigIntStats | null, contents: boolean): string {
  if (!stat) return ""
  const identity = [stat.dev, stat.ino, stat.birthtimeNs, stat.mode]
  if (contents) identity.push(stat.size, stat.ctimeNs, stat.mtimeNs, stat.blocks)
  return identity.join(":")
}

function branchRef(ref: string): boolean {
  return (
    ref.startsWith("refs/heads/") &&
    safeRelativePath(ref) &&
    // eslint-disable-next-line no-control-regex -- Git ref names exclude ASCII control characters and DEL.
    !/[\x00-\x20\x7f~^:?*[\]\\]|\.\.|@\{|\.$/.test(ref) &&
    ref.split("/").every((part) => !part.startsWith(".") && !part.endsWith(".lock"))
  )
}

function localGitFile(stat: BigIntStats): boolean {
  return stat.isFile() && !(REPORTS_FILE_BLOCKS && stat.size > 0n && stat.blocks === 0n)
}

function readCheckoutGit(args: string[], key: string, check: CheckoutCheck, deadline?: AbortSignal): Promise<string> {
  const cached = checkoutGitQueries.get(key)
  if (cached) return cached
  // On Windows, cold Git startup shares the caller's bounded verification time.
  const signal = deadline ?? AbortSignal.timeout(450)
  const result = checkoutGitReads.run(async () => {
    try {
      const { stdout } = await runGit("git", args, {
        env: {
          ...withoutGitRepositoryOverrides(process.env, "workspace"),
          GIT_OPTIONAL_LOCKS: "0",
          GIT_NO_LAZY_FETCH: "1",
          GIT_TERMINAL_PROMPT: "0"
        },
        signal,
        killSignal: "SIGKILL",
        maxBuffer: 4096,
        windowsHide: true
      })
      return stdout
    } catch (error) {
      const gitError = error as { code?: unknown; stderr?: string }
      if (gitError.code === 1 && !gitError.stderr) return ""
      throw error
    }
  }, signal).then(async (value) => {
    // Publish only after the config or packed-ref inputs revalidate.
    await check()
    return value
  })
  // Share a bounded set of queries between paths and linked worktrees.
  if (checkoutGitQueries.size >= 8) checkoutGitQueries.delete(checkoutGitQueries.keys().next().value!)
  checkoutGitQueries.set(key, result)
  void result.catch(() => {
    if (checkoutGitQueries.get(key) === result) checkoutGitQueries.delete(key)
  })
  return result
}

/** Read the files backend for ordinary Git repositories, submodules and linked worktrees. */
async function readCheckout(
  parent: string,
  verification?: TurnFileVerification
): Promise<CheckoutObservation> {
  const gitDeadline = process.platform === "win32" ? verification?.signal : undefined
  const evidence = verification?.read ?? withHistoryEvidenceDisk
  const statFile = verification ? (file: string) => evidence(() => gitStat(file)) : checkoutStat
  const stamps = new Map<string, { stamp: string; contents: boolean }>()
  async function observe(file: string, contents = false) {
    const stat = await statFile(file)
    const stamp = checkoutStamp(stat, contents)
    const previous = stamps.get(file)
    if (previous && previous.stamp !== checkoutStamp(stat, previous.contents)) checkoutUnverified()
    if (stat && !stat.ino) checkoutUnverified()
    stamps.set(file, { stamp, contents })
    return stat
  }
  const check = async (verificationForCheck = verification) => {
    const verifyStat = verificationForCheck
      ? (file: string) => verificationForCheck.read(() => gitStat(file))
      : checkoutStat
    const current = await Promise.all(
      [...stamps].map(async ([file, { stamp, contents }]) =>
        checkoutStamp(await verifyStat(file), contents) === stamp
      )
    )
    if (current.includes(false)) checkoutUnverified()
  }
  async function read(root: string, name: string) {
    const file = path.join(root, name)
    const stat = await observe(file, true)
    if (!stat) return null
    if (!localGitFile(stat) || stat.size > BigInt(GIT_METADATA_LIMIT)) checkoutUnverified()
    return evidence(async () => {
      const opened = await openStableFileHandle(root, file, { serialPathResolution: true })
      try {
        verification?.signal.throwIfAborted()
        const { identity } = opened
        if (
          opened.filePath !== file ||
          identity.device !== stat.dev ||
          identity.inode !== stat.ino ||
          identity.size !== stat.size ||
          identity.modifiedNs !== stat.mtimeNs ||
          identity.changedNs !== stat.ctimeNs
        ) checkoutUnverified()
        const value = await readStableFileHandleBounded(opened, GIT_METADATA_LIMIT)
        if (!isUtf8(value) || value.includes(0)) checkoutUnverified()
        return value.toString("utf8").replace(/\r?\n$/, "")
      } finally {
        await opened.handle.close()
      }
    })
  }

  const repo = await findGitDirectory(parent, marker => observe(marker))
  if (!repo) {
    await check()
    return { check }
  }
  const { dir, marker, stat: markerStat } = repo

  let gitDir = marker
  let common = marker
  if (markerStat.isFile()) {
    const pointer = /^gitdir: ([^\r\n]+)$/.exec(await read(dir, ".git") ?? "")?.[1]
    if (!pointer) checkoutUnverified()
    const indicatedGitDir = normalizeGitDirPath(pointer, dir)
    if (!(await observe(indicatedGitDir))?.isDirectory()) checkoutUnverified()
    gitDir = await evidence(() => realpath(indicatedGitDir))
    if (path.relative(indicatedGitDir, gitDir) !== "") checkoutUnverified()
    common = gitDir
    const commonPointer = await read(gitDir, "commondir")
    if (commonPointer !== null) {
      const backlink = await read(gitDir, "gitdir")
      if (
        !commonPointer ||
        !backlink ||
        /[\r\n]/.test(commonPointer + backlink) ||
        path.relative(marker, normalizeGitDirPath(backlink, gitDir)) !== ""
      ) checkoutUnverified()
      const indicatedCommon = normalizeGitDirPath(commonPointer, gitDir)
      if (path.relative(path.join(indicatedCommon, "worktrees"), path.dirname(gitDir)) !== "")
        checkoutUnverified()
      common = path.dirname(path.dirname(gitDir))
    }
  } else if (!markerStat.isDirectory() || await observe(path.join(gitDir, "commondir"))) {
    checkoutUnverified()
  }

  const configPath = path.join(common, "config")
  const [objects, config, reftable, head] = await Promise.all([
    observe(path.join(common, "objects")),
    observe(configPath, true),
    observe(path.join(common, "reftable")),
    read(gitDir, "HEAD")
  ])
  if (!objects?.isDirectory() || !config || !localGitFile(config) || reftable || !head) checkoutUnverified()
  const configStamp = checkoutStamp(config, true)
  const refStorage = await readCheckoutGit(
    ["config", "--file", configPath, "--no-includes", "--null", "--get-all", "extensions.refstorage"],
    JSON.stringify([configPath, configStamp]),
    async () => {
      if (checkoutStamp(await statFile(configPath), true) !== configStamp) checkoutUnverified()
    },
    gitDeadline
  )
  if (refStorage && refStorage.replace(/\0$/, "").split("\0").some((storage) =>
    storage.toLowerCase() !== "files"
  )) checkoutUnverified()

  let branch = ""
  let commit = head
  let checkedBeforePublish = false
  if (head.startsWith("ref: ")) {
    branch = head.slice(5)
    if (!branchRef(branch)) checkoutUnverified()
    const loose = await read(common, branch)
    if (loose === null) {
      // A missing loose ref may only be the packed or unborn form. Observe its
      // nearest existing directory so a ref created and removed mid-read is unsafe.
      let refParent = path.dirname(path.join(common, branch))
      for (;;) {
        const directory = await observe(refParent, true)
        if (directory?.isDirectory()) break
        if (directory || refParent === common) checkoutUnverified()
        refParent = path.dirname(refParent)
      }
      const file = path.join(common, "packed-refs")
      const packed = await observe(file, true)
      if (packed === null) {
        // Staging changes the Git directory's timestamps even on an unborn branch.
        commit = ""
      } else {
        if (!localGitFile(packed)) checkoutUnverified()
        // Native Git can look up the ref without loading or scanning the table in JavaScript.
        const key = JSON.stringify([
          gitDir, stamps.get(path.join(gitDir, "HEAD"))?.stamp, configStamp, checkoutStamp(packed, true)
        ])
        commit = (await readCheckoutGit(
          ["--git-dir", gitDir, "rev-parse", "--verify", "--quiet", "HEAD"],
          key,
          async () => {
            await check()
            checkedBeforePublish = true
          },
          gitDeadline
        )).trim()
      }
    } else {
      if (!objectId.test(loose)) checkoutUnverified()
      commit = loose
    }
  }
  if ((commit || !branch) && !objectId.test(commit)) checkoutUnverified()
  // A cold packed-ref lookup has just validated this observation. Cache
  // hits (including other callers sharing the query) still need their own check.
  if (!checkedBeforePublish) await check()
  return { checkout: { gitDir, head: [branch, commit.toLowerCase()] }, check }
}

function snapshotUtf16Encoding(...snapshots: (Uint8Array | null)[]) {
  for (const bytes of snapshots) {
    if (bytes?.[0] === 0xff && bytes[1] === 0xfe) return "utf-16le"
    if (bytes?.[0] === 0xfe && bytes[1] === 0xff) return "utf-16be"
  }
  return undefined
}

type SnapshotEncodings = [string | null, string | null]

function storedSnapshotEncodings(value: unknown): SnapshotEncodings {
  return typeof value === "string" ? (JSON.parse(value) as SnapshotEncodings) : [null, null]
}

async function decodeTextSnapshot(bytes: Uint8Array | null, encoding?: string) {
  if (bytes === null) return ""
  const name = encoding?.toLowerCase().replace(/[-_]/g, "")
  if (encoding === undefined || name === "utf8") {
    return new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes)
  }
  if (name === "utf16le" || name === "utf16be") {
    const utf16 = name === "utf16le" ? "utf-16le" : "utf-16be"
    return new TextDecoder(utf16, { fatal: true }).decode(bytes)
  }
  const iconv = await import("iconv-lite")
  return iconv.decode(Buffer.from(bytes), encoding)
}

async function snapshotTexts(
  original: Uint8Array | null,
  result: Uint8Array | null,
  encodings: SnapshotEncodings
) {
  // For old rows, a surviving BOM can identify a UTF-16 pair even after an edit stripped its BOM.
  const legacyUtf16 = encodings[0] === null && encodings[1] === null
    ? snapshotUtf16Encoding(original, result)
    : undefined
  let before: string
  let after: string
  try {
    before = await decodeTextSnapshot(
      original, encodings[0] ?? snapshotUtf16Encoding(original) ?? legacyUtf16
    )
    after = await decodeTextSnapshot(
      result, encodings[1] ?? snapshotUtf16Encoding(result) ?? legacyUtf16
    )
  } catch {
    return
  }
  if (before.includes("\0") || after.includes("\0")) return
  return [before, after] as const
}

const MAX_PATCH_EDITS = 10000

// The old missing-count rows include unsupported encodings as well as timeouts.
// Small edits already take the inexpensive jsdiff path.
export const MIN_BULK_DIFF_BYTES = 1024
const MIN_BULK_EDITS = 256

// Excluding lines absent from the other version cannot change the longest
// common subsequence. Diff just the remaining anchors, then restore original offsets.
async function wholeRewrite(before: string, after: string) {
  if (!before || !after || before.length + after.length < MIN_BULK_DIFF_BYTES) return
  const oldLines = before.split(/(?<=\n)/, MAX_PATCH_EDITS + 1)
  const newLines = after.split(/(?<=\n)/, MAX_PATCH_EDITS + 1)
  if (oldLines.length + newLines.length < MIN_BULK_EDITS ||
      oldLines.length > MAX_PATCH_EDITS || newLines.length > MAX_PATCH_EDITS) return
  const oldSet = new Set(oldLines)
  const shared = new Set(newLines.filter(line => oldSet.has(line)))
  function anchors(lines: string[]) {
    const indices: number[] = []
    for (let i = 0; i < lines.length; i++) if (shared.has(lines[i])) indices.push(i)
    return indices
  }
  const oldAnchors = anchors(oldLines), newAnchors = anchors(newLines)
  const exclusive = oldLines.length + newLines.length - oldAnchors.length - newAnchors.length
  if (exclusive < MIN_BULK_EDITS || exclusive > MAX_PATCH_EDITS) return
  const { diffArrays } = await import("diff")
  const changes = diffArrays(oldAnchors.map(i => oldLines[i]), newAnchors.map(i => newLines[i]), {
    // Spend only a small part of the ordinary worker budget aligning shared lines.
    timeout: 12,
    maxEditLength: MAX_PATCH_EDITS - exclusive
  })
  if (!changes) return
  const spans: { oldStart: number; oldEnd: number; newStart: number; newEnd: number }[] = []
  let oldStart = 0, newStart = 0, added = 0, removed = 0
  function match(oldEnd: number, newEnd: number) {
    if (oldStart < oldEnd || newStart < newEnd) {
      spans.push({ oldStart, oldEnd, newStart, newEnd })
      removed += oldEnd - oldStart
      added += newEnd - newStart
    }
    oldStart = oldEnd + 1
    newStart = newEnd + 1
  }
  let i = 0, j = 0
  for (const change of changes) {
    if (change.added) j += change.count
    else if (change.removed) i += change.count
    else for (let n = 0; n < change.count; n++) match(oldAnchors[i++], newAnchors[j++])
  }
  match(oldLines.length, newLines.length)
  return { oldLines, newLines, spans, added, removed }
}

function rewriteHunks({ oldLines, newLines, spans }: NonNullable<Awaited<ReturnType<typeof wholeRewrite>>>) {
  const hunks: StructuredPatch["hunks"] = []
  function append(lines: string[], sign: string, source: string[], start: number, end: number) {
    for (let i = start; i < end; i++) {
      const line = source[i]
      if (line.endsWith("\n")) lines.push(sign + line.slice(0, -1))
      else lines.push(sign + line, "\\ No newline at end of file")
    }
  }
  // Merge overlapping three-line contexts, just as structuredPatch does.
  for (let i = 0; i < spans.length;) {
    const first = spans[i]
    const leading = Math.min(3, first.oldStart)
    const fromOld = first.oldStart - leading, fromNew = first.newStart - leading
    const lines: string[] = []
    let oldEnd = fromOld, newEnd = fromNew
    do {
      const span = spans[i++]
      append(lines, " ", oldLines, oldEnd, span.oldStart)
      append(lines, "-", oldLines, span.oldStart, span.oldEnd)
      append(lines, "+", newLines, span.newStart, span.newEnd)
      oldEnd = span.oldEnd
      newEnd = span.newEnd
    } while (i < spans.length && spans[i].oldStart - oldEnd <= 6)
    const trailing = Math.min(3, oldLines.length - oldEnd)
    append(lines, " ", oldLines, oldEnd, oldEnd + trailing)
    hunks.push({ oldStart: fromOld + 1, newStart: fromNew + 1,
      oldLines: oldEnd + trailing - fromOld, newLines: newEnd + trailing - fromNew, lines })
  }
  return hunks
}

async function textPatch(
  name: string, original: Uint8Array | null, result: Uint8Array | null, encodings: SnapshotEncodings,
  wholeRewriteOnly = false, timeoutMs = TURN_FILE_PATCH_TIMEOUT_MS
) {
  const texts = await snapshotTexts(original, result, encodings)
  if (!texts) return
  const [before, after] = texts
  const headerName = /[\r\n]/.test(name) ? JSON.stringify(name) : name
  const rewrite = await wholeRewrite(before, after)
  if (rewrite) {
    return { oldFileName: headerName, newFileName: headerName, oldHeader: "", newHeader: "",
      hunks: rewriteHunks(rewrite) }
  }
  if (wholeRewriteOnly) return
  const { structuredPatch } = await import("diff")
  return structuredPatch(headerName, headerName, before, after, "", "", {
    // Pure additions and deletions have a single linear path within the same size and line caps.
    timeout: before && after ? timeoutMs : undefined,
    maxEditLength: MAX_PATCH_EDITS,
    context: 3
  })
}

function patchLineCounts(patch: StructuredPatch) {
  let added = 0
  let removed = 0
  for (const hunk of patch.hunks) {
    for (const line of hunk.lines) {
      if (line.startsWith("+")) added++
      if (line.startsWith("-")) removed++
    }
  }
  return { added, removed }
}

function serializeEditPatch(event: string, patch: StructuredPatch) {
  if (!patch.hunks.length) return null
  const encoded = JSON.stringify({ [event]: patch.hunks })
  // All edit previews for this file share one snapshot-sized budget.
  return Buffer.byteLength(encoded) <= MAX_IMAGE_BYTES ? encoded : null
}

function canReadHistoricalText(encodings: unknown, original: Uint8Array | null, result: Uint8Array | null) {
  // Without encoding evidence, ASCII is unambiguous across the supported legacy code pages.
  return encodings !== null || !!snapshotUtf16Encoding(original, result) ||
    (!!original && !!result && isAscii(original) && isAscii(result))
}

/** Read display paths by exact assistant occurrence. No preview capability is issued. */
export function readCompactWriteTargets(
  db: DatabaseSync,
  thread: string,
  calls: readonly CompactWriteCall[],
  oldestUpdatedAt: number
): (string | null)[] {
  const paths: (string | null)[] = calls.map(() => null)
  // Extract only the top-level call fields. Extracting them from each JSON
  // object would repeatedly copy the potentially large file text in args.
  // The receipt cutoff walks the existing updated_at index once, in the same read snapshot.
  const rows = db.prepare(
    `WITH requests AS MATERIALIZED (
       SELECT key AS request_index, json_extract(value,'$[0]') AS owner_id,
              json_extract(value,'$[1]') AS call_id FROM json_each(?)
     ), owner_occurrences AS (
       SELECT owner.thread_id, owner.message_id, owner.ordinal, owner.created_at,
              max(field.atom) FILTER (WHERE field.key='id') AS call_id,
              CASE WHEN count(*) FILTER (WHERE field.key='name')=1
                THEN max(field.atom) FILTER (WHERE field.key='name') END AS tool_name
       FROM (SELECT DISTINCT owner_id FROM requests) AS wanted
       CROSS JOIN thread_messages AS owner
       CROSS JOIN json_tree(
         CASE WHEN json_valid(owner.tool_calls_json) THEN owner.tool_calls_json ELSE '[]' END
       ) AS field
       WHERE owner.thread_id=? AND owner.message_id=wanted.owner_id AND owner.role='assistant'
         AND field.key IN ('id','name') AND field.type='text'
         AND field.path=printf('$[%d]', CAST(substr(field.path, 3) AS INTEGER))
       GROUP BY owner.message_id,field.parent
       HAVING count(*) FILTER (WHERE field.key='id')=1
     ), owner_calls AS MATERIALIZED (
       SELECT thread_id,message_id,ordinal,created_at,call_id,min(tool_name) AS tool_name
       FROM owner_occurrences WHERE call_id IS NOT NULL
       GROUP BY message_id,call_id HAVING count(*)=1
     ), receipt_cutoff AS MATERIALIZED (
       SELECT updated_at, rowid FROM trusted_tool_file_preview_sources
       WHERE updated_at>=? ORDER BY updated_at DESC, rowid DESC LIMIT 1 OFFSET ?
     )
     SELECT request.request_index, source.file_path, NULL AS ordinal, NULL AS created_at, NULL AS tool_name
     FROM requests AS request
     CROSS JOIN owner_calls AS owner ON owner.message_id=request.owner_id AND owner.call_id=request.call_id
     CROSS JOIN trusted_tool_file_preview_sources AS source
     CROSS JOIN thread_messages AS result ON result.rowid=(
       SELECT copy.rowid FROM thread_messages AS copy
       WHERE copy.thread_id=owner.thread_id AND copy.role='tool' AND copy.tool_call_id=owner.call_id
         AND (copy.ordinal,copy.message_id)>(owner.ordinal,owner.message_id)
         AND NOT (${isStreamedToolResultCopySql})
       ORDER BY copy.ordinal,copy.message_id LIMIT 1
     )
     WHERE COALESCE(result.is_error,0)=0 AND COALESCE(result.status,'')<>'error'
       AND source.thread_id=owner.thread_id AND source.tool_call_id=owner.call_id
       AND source.tool_name=owner.tool_name AND source.tool_name IN ('write_file','edit_file')
       AND source.updated_at>=?
       AND NOT EXISTS (
         SELECT 1 FROM receipt_cutoff AS cutoff WHERE (source.updated_at, source.rowid)<(cutoff.updated_at, cutoff.rowid)
       )
       AND typeof(result.created_at) IN ('integer','real')
       AND owner.created_at<=source.updated_at AND source.updated_at<=result.created_at
       AND NOT EXISTS (
         SELECT 1 FROM trusted_tool_file_preview_sources AS other
         WHERE other.thread_id=source.thread_id AND other.tool_call_id=source.tool_call_id
           AND other.file_path_key<>source.file_path_key AND other.updated_at>=?
       )
       AND NOT EXISTS (
         SELECT 1 FROM thread_messages AS copy
         WHERE copy.thread_id=result.thread_id AND copy.role='tool'
           -- A call ID usually matches a single result, even in a long thread.
           AND unlikely(copy.tool_call_id=result.tool_call_id) AND copy.message_id<>result.message_id
           -- Older uses of this ID are harmless only if they ended before this request.
           AND ((copy.ordinal,copy.message_id)>=(owner.ordinal,owner.message_id)
             OR typeof(copy.created_at)<>'integer' OR copy.created_at>=owner.created_at)
           AND NOT (${isStreamedToolResultCopySql})
       )
       AND NOT EXISTS (
         SELECT 1 FROM thread_messages AS boundary
         WHERE boundary.thread_id=owner.thread_id AND boundary.role IN ('user','assistant')
           AND (boundary.ordinal,boundary.message_id)>(owner.ordinal,owner.message_id)
           AND (boundary.ordinal,boundary.message_id)<(result.ordinal,result.message_id)
           AND (boundary.role='user' OR (boundary.tool_calls_json IS NOT NULL
             AND CASE WHEN json_valid(boundary.tool_calls_json) THEN EXISTS (
               SELECT 1 FROM json_each(boundary.tool_calls_json) AS call
               WHERE CASE WHEN call.type='object' THEN json_extract(call.value,'$.id') END=result.tool_call_id
             ) ELSE 1 END))
       )
     UNION ALL
     SELECT request.request_index, NULL, owner.ordinal, owner.created_at, owner.tool_name
     FROM requests AS request JOIN owner_calls AS owner ON owner.message_id=request.owner_id AND owner.call_id=request.call_id
     WHERE owner.tool_name IN ('edit_file','write_file')`
  ).all(JSON.stringify(calls), thread, oldestUpdatedAt, TRUSTED_TOOL_FILE_PREVIEW_MAX_SOURCES - 1,
    oldestUpdatedAt, oldestUpdatedAt)
  for (const { request_index: index, file_path: filePath } of rows) {
    if (typeof index === "number" && typeof filePath === "string" &&
        path.isAbsolute(filePath) && !filePath.includes("\0") &&
        filePath.length <= TRUSTED_TOOL_FILE_PREVIEW_MAX_PATH_LENGTH) paths[index] = filePath
  }
  if (paths.every(Boolean) || !db.prepare(
    "SELECT 1 FROM turn_file_capture_events WHERE thread=? LIMIT 1"
  ).get(thread)) return paths
  const history = new NativeSqliteAdapter(db)
  const byTurn = new Map<string, { index: number; occurrence: ArchivedToolOccurrence }[]>()
  for (const { request_index: index, ordinal, created_at: createdAt, tool_name: name } of rows) {
    if (typeof index !== "number" || paths[index] || typeof ordinal !== "number" ||
        typeof createdAt !== "number" || typeof name !== "string") continue
    const [messageId, callId] = calls[index]
    const local = findToolFileResult(history, thread, messageId, callId, ordinal)
    if (!local || local[0] === 1 || typeof local[1] !== "number" ||
        typeof local[2] !== "string" || typeof local[3] !== "number") continue
    const turn = findToolFileTurn(history, thread, messageId, ordinal)
    if (!turn) continue
    const group = byTurn.get(turn) ?? []
    group.push({ index, occurrence: { messageId, toolCallId: callId, name, createdAt,
      resultCreatedAt: local[1], resultId: local[2], resultOrdinal: local[3] } })
    byTurn.set(turn, group)
  }
  for (const [turn, group] of byTurn) {
    const archives = findArchivedToolFiles(history, thread, turn, group.map(({ occurrence }) => occurrence))
    archives.forEach((archive, index) => {
      if (archive) paths[group[index].index] = path.join(archive.root, archive.relative)
    })
  }
  return paths
}

// Old cards stored NULL counts when jsdiff timed out. Inspect only the requested turn's
// retained snapshots, off the UI thread, without rewriting the user's history.
export async function historicalReplacementCounts(
  db: DatabaseSync,
  thread: string,
  turn: string,
  { id, current = () => true }: { id?: number; current?: () => boolean } = {}
) {
  const counts: Record<number, { added: number; removed: number }> = {}
  if (!current()) return counts
  const ids = id === undefined
    ? db.prepare(`SELECT id FROM turn_file_changes WHERE thread=? AND turn=? AND added IS NULL
        AND note='' AND bytes>=? AND original IS NOT NULL AND result IS NOT NULL`)
        .all(thread, turn, MIN_BULK_DIFF_BYTES).map(row => Number(row.id))
    : [id]
  const read = db.prepare(`SELECT original,result,text_encodings FROM turn_file_changes
    WHERE id=? AND thread=? AND turn=? AND added IS NULL AND note='' AND bytes>=?
      AND original IS NOT NULL AND result IS NOT NULL`)
  for (const fileId of ids) {
    await yieldWorker()
    if (!current()) break
    const row = read.get(fileId, thread, turn, MIN_BULK_DIFF_BYTES)
    if (!row) continue
    const original = row.original as Uint8Array, result = row.result as Uint8Array
    if (!canReadHistoricalText(row.text_encodings, original, result)) continue
    const texts = await snapshotTexts(original, result,
      storedSnapshotEncodings(row.text_encodings))
    if (!current()) break
    const rewrite = texts && await wholeRewrite(...texts)
    if (!current()) break
    if (rewrite) counts[fileId] = { added: rewrite.added, removed: rewrite.removed }
  }
  return counts
}

export async function savedPatch(
  db: DatabaseSync,
  thread: string,
  turn: string,
  id: number
): Promise<string> {
  const row = db
    .prepare(
      "SELECT path,original,result,added,note,text_encodings FROM turn_file_changes WHERE thread=? AND turn=? AND id=?"
    )
    .get(thread, turn, id)
  if (row?.note) throw new Error(String(row.note))
  if (!row) throw new Error("没有可显示的文本差异")
  const original = row.original as Uint8Array | null
  const result = row.result as Uint8Array | null
  const missing = row.added === null && !snapshotUtf16Encoding(original, result)
  if (missing && !canReadHistoricalText(row.text_encodings, original, result)) throw new Error("没有可显示的文本差异")
  const patch = await textPatch(String(row.path), original, result, storedSnapshotEncodings(row.text_encodings), missing)
  if (!patch) throw new Error(missing ? "没有可显示的文本差异" : "差异过大，无法预览")
  const { formatPatch } = await import("diff")
  return formatPatch(patch)
}

export function sameParent(a: FileGuard, b: FileGuard): boolean {
  return (
    a.identity.slice(0, 3).every((value, index) => value === b.identity[index]) &&
    a.parent.every((value, index) => value === b.parent[index])
  )
}

export async function storeObservation(
  db: DatabaseSync,
  input: FileObservation,
  current: () => boolean = () => true
): Promise<boolean> {
  const { thread, turn, root, path: relative, event } = input
  if (!safeRelativePath(relative) || !event) return false
  if (
    db
      .prepare("SELECT state FROM turn_file_capture_events WHERE thread=? AND turn=? AND event=?")
      .get(thread, turn, event)?.state !== "pending"
  ) {
    return false
  }
  const { target } = input
  if (!current()) return false
  const previous = db
    .prepare(`SELECT id,state,root,original,result,guard,note,shell,bytes,text_encodings
              FROM turn_file_changes WHERE thread=? AND turn=? AND path=?`)
    .get(thread, turn, relative)
  const usage = db
    .prepare(
      "SELECT count(*) n, coalesce(sum(bytes),0) used FROM turn_file_changes WHERE thread=? AND turn=?"
    )
    .get(thread, turn)!
  const overflow =
    (previous && previous.state !== "active") || (!previous && Number(usage.n) >= MAX_TURN_FILES)
  const name = overflow ? "" : relative
  let note = previous ? String(previous.note) : ""
  let guard: FileGuard | null = null
  const priorGuard = previous?.guard ? parseFileGuard(String(previous.guard)) : null
  const tooBig =
    input.before === undefined ||
    input.after === undefined ||
    (input.before?.length ?? 0) > MAX_IMAGE_BYTES ||
    (input.after?.length ?? 0) > MAX_IMAGE_BYTES
  let original = previous ? (previous.original as Uint8Array | null) : (input.before ?? null)
  let result = input.after ?? null
  if (overflow) note = "其余文件超过本轮记录上限"
  else if (input.captureFailure) note ||= captureFailureNotes[input.captureFailure]
  else if (
    tooBig ||
    Number(usage.used) -
      Number(previous?.bytes ?? 0) +
      (original?.length ?? 0) +
      (result?.length ?? 0) >
      MAX_TURN_BYTES
  ) {
    note = "超过快照上限或缺少原文"
  } else if (
    previous &&
    (previous.root !== root ||
      previous.state !== "active" ||
      (previous.result === null) !== (input.before === null) ||
      !Buffer.from((previous.result as Uint8Array) ?? []).equals(Buffer.from(input.before ?? [])))
  ) {
    note = "两次写入之间文件发生变化"
  }
  if (!note) {
    // Keep only the workspace and parent. The current bytes are checked at
    // rewind time, even if the editor saved through an atomic replacement.
    if (target && priorGuard && !sameParent(target, priorGuard)) {
      note = captureFailureNotes.location
    } else if (!previous || priorGuard) {
      guard = target
    }
  }
  // Historical Shell rows do not establish a preimage for a file-tool write.
  if (!overflow && (previous?.shell || previous?.note === MIXED_SHELL_NOTE)) note = MIXED_SHELL_NOTE
  if (note) {
    original = null
    result = null
    guard = null
  }
  const encodings: SnapshotEncodings = [
    original && (previous ? storedSnapshotEncodings(previous.text_encodings)[0] : input.encoding ?? null),
    result && (input.encoding ?? null)
  ]
  const patch = !note && (await textPatch(relative, original, result, encodings))
  const totals = patch ? patchLineCounts(patch) : undefined
  const added = totals?.added ?? null
  const removed = totals?.removed ?? null
  const edit = !note && input.edit
  // A later call starts from its own preimage. Compute its preview before
  // taking the lock and record it with the turn, without a second writer race.
  let callPatch = previous ? undefined : patch
  if (previous && edit && current() && input.before !== undefined && input.after !== undefined) {
    const encoding = input.encoding ?? null
    callPatch = await textPatch(relative, input.before, input.after, [encoding, encoding], false,
      REPEATED_EDIT_COUNT_TIMEOUT_MS).catch(() => undefined)
  }
  const counts = previous ? callPatch && patchLineCounts(callPatch) : totals
  const editCounts = edit && counts ? JSON.stringify({ ...edit, path: relative, ...counts }) : null
  const preview = edit && callPatch
    ? serializeEditPatch(input.before === null ? CREATION_TOOL_PATCH_KEY : event, callPatch) : null
  if (!current()) return false
  db.exec("BEGIN IMMEDIATE")
  try {
    if (!current()) {
      db.exec("ROLLBACK")
      return false
    }
    const stored = db.prepare(
      `INSERT INTO turn_file_changes(thread,turn,root,path,original,result,guard,note,shell,added,removed,bytes,text_encodings,edit_patches)
      SELECT ?,?,?,?,?,?,?,?,0,?,?,?,?,? WHERE EXISTS (
        SELECT 1 FROM threads WHERE thread_id=? AND ${threadIncarnationSql}=?
      ) ON CONFLICT(thread,turn,path) DO UPDATE SET original=excluded.original,result=excluded.result,
        guard=excluded.guard,note=excluded.note,shell=excluded.shell,added=excluded.added,
        removed=excluded.removed,bytes=excluded.bytes,predecessor=NULL,
        text_encodings=excluded.text_encodings,
        edit_patches=CASE WHEN excluded.note<>'' THEN NULL ELSE turn_file_changes.edit_patches END
      WHERE turn_file_changes.state='active'`
    ).run(
      thread,
      turn,
      root,
      name,
      bindFileSnapshot(original),
      bindFileSnapshot(result),
      guard ? JSON.stringify(guard) : null,
      note,
      added,
      removed,
      (original?.length ?? 0) + (result?.length ?? 0),
      encodings.some(encoding => encoding !== null) ? JSON.stringify(encodings) : null,
      previous ? null : preview,
      thread,
      input.incarnation
    )
    db.prepare(
      "UPDATE turn_file_capture_events SET state='recorded',edit_counts=? WHERE thread=? AND turn=? AND event=?"
    ).run(editCounts, thread, turn, event)
    if (previous && preview && Number(stored.changes)) {
      const remaining = MAX_IMAGE_BYTES - Buffer.byteLength(preview)
      const saved = db.prepare(
        `UPDATE turn_file_changes SET edit_patches=json_patch(COALESCE(edit_patches,'{}'),?)
         WHERE id=? AND thread=? AND turn=? AND note='' AND result IS NOT NULL
           AND (edit_patches IS NULL OR json_valid(edit_patches))
           AND COALESCE(length(CAST(edit_patches AS BLOB)),0)<=?`
      ).run(preview, Number(previous.id), thread, turn, remaining)
      // Creation previews must not displace edits that fit within the existing budget.
      if (!saved.changes) {
        const creation = `$.${CREATION_TOOL_PATCH_KEY}`
        db.prepare(
          `UPDATE turn_file_changes SET edit_patches=json_patch(json_remove(edit_patches,?),?)
           WHERE id=? AND thread=? AND turn=? AND note='' AND result IS NOT NULL
             AND json_valid(edit_patches) AND json_type(edit_patches,?)='array'
             AND length(CAST(json_remove(edit_patches,?) AS BLOB))<=max(2,?)`
        ).run(creation, preview, Number(previous.id), thread, turn, creation, creation, remaining)
      }
    }
    // After undo, the live-file link only needs to know whether the original existed.
    db.prepare(
      `UPDATE turn_file_changes SET original=CASE WHEN state='reverted' AND original IS NOT NULL THEN x'' END,
      result=NULL,guard=NULL,text_encodings=NULL,edit_patches=NULL,
      note='历史快照已清理',bytes=0
      WHERE result IS NOT NULL AND state IN ('active','reverted') AND id <= (
        SELECT id FROM turn_file_changes WHERE result IS NOT NULL AND state IN ('active','reverted')
        ORDER BY id DESC LIMIT 1 OFFSET ?
      )`
    ).run(RETAINED_IMAGE_PAIRS)
    if (!current()) {
      db.exec("ROLLBACK")
      return false
    }
    db.exec("COMMIT")
    return Number(stored.changes) > 0
  } catch (error) {
    db.exec("ROLLBACK")
    throw error
  }
}
