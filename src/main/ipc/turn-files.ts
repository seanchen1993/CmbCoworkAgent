import type { IpcMain, IpcMainInvokeEvent } from "electron"
import { execFile } from "node:child_process"
import { constants } from "node:fs"
import { access, link, lstat, open, realpath, rename, stat, unlink } from "node:fs/promises"
import path from "node:path"
import { randomUUID } from "node:crypto"
import { promisify } from "node:util"
import { getDb, getThreadCore } from "../db"
import {
  activePredecessorGuardSql,
  bindFileSnapshot,
  fileGuard,
  filePathGuard,
  MIN_BULK_DIFF_BYTES,
  matchesPredecessorGuard,
  matchesRecordedFile,
  TurnFileVerificationTimeoutError,
  verifyTurnFileReads,
  withHistoryEvidenceDisk,
  type CheckoutChecks,
  type TurnFileVerification
} from "../services/turn-file-store"
import {
  evidenceIdentity,
  MAX_IMAGE_BYTES,
  MAX_TURN_FILES,
  parseFileGuard,
  safeRelativePath,
  type FileGuard
} from "../services/turn-file-schema"
import { captureThreadIncarnation, matchesThreadIncarnation } from "../services/thread-incarnation"
import {
  fallbackIncompleteTurns,
  getHistoricalReplacementCounts,
  getTurnPatch,
  retryHistoryWrite,
  waitForTurnCaptures
} from "../services/turn-file-client"
import { waitForTurnFileCaptureSidecars } from "../services/turn-file-sidecars"
import {
  openStableFileHandle,
  openStableWritableFileHandle,
  readStableFileHandleBounded,
  type StableFileHandle
} from "../services/stable-file-handle"
import { withWorkspaceFileWrites } from "../agent/file-operation-lock"
import { getLocalThreadRunLease } from "../agent/thread-run-lease"
import { withoutGitRepositoryOverrides } from "../services/git-environment"
import { runGitProcessTree } from "../services/git-graph-process"
import { prepareGitPanelWrite } from "../services/git-worktree-write-gate"
import { openIde } from "../utils/open-in-ide"
import {
  isThreadMutationLeaseCurrent,
  requireThreadMutationLease,
  withThreadMutationLeaseLock
} from "./thread-run-mutation-lock"
import {
  canOpenTurnFileInDefaultApp,
  TURN_FILE_EDITORS,
  type TurnFileAction,
  type TurnFileItem,
  type TurnFileSummary,
  type TurnRewindPreview,
  type TurnRewindResult
} from "../../shared/turn-file-changes"
import { INITIAL_NOTIFICATION_TRANSCRIPT_BOUNDARY_ID_PREFIX } from "../../shared/graph-transcript-boundary"

const INCOMPLETE_PATH = "未完成记录的文件"
const INCOMPLETE_REASON = "本轮的文件记录不完整"
const CAPTURE_RECOVERY_REASON = "暂时无法验证文件记录"
const MAX_SAVE_COPY_BYTES = 50 * 1024 * 1024
const STATUS_FILES_PER_BATCH = 32
const copyFileMetadata = promisify(execFile)

type FileRow = {
  id: number
  path: string
  root: string
  guard: string | null
  note: string
  original: Uint8Array | null
  result: Uint8Array | null
  predecessor: string | null
  state: string
  recovery_path: string | null
}

function isId(value: unknown): value is string {
  return (
    typeof value === "string" && value.length > 0 && value.length <= 512 && !value.includes("\0")
  )
}

function isWorkspaceStatusPath(value: unknown): value is string {
  return typeof value === "string" && value.length <= 4096 && safeRelativePath(value)
}

function boundWorkspacePath(rawMetadata: string | null | undefined): string | undefined {
  try {
    const metadata = JSON.parse(rawMetadata ?? "{}") as {
      workspacePath?: unknown
    } | null
    const workspace = metadata?.workspacePath
    return typeof workspace === "string" && path.isAbsolute(workspace) && !workspace.includes("\0")
      ? workspace
      : undefined
  } catch {
    return undefined
  }
}

function isTurnFileAction(input: unknown): input is TurnFileAction {
  if (!input || typeof input !== "object") return false
  const { path: relative, currentPath, action, editor } = input as Record<string, unknown>
  if (typeof relative !== "string" || relative.length > 4096 || !safeRelativePath(relative) ||
      typeof currentPath !== "string" || currentPath.length > 32768 ||
      !path.isAbsolute(currentPath) || currentPath.includes("\0")) return false
  return action === "reveal" || action === "save-as" || action === "open-default" ||
    (action === "open-in-ide" && TURN_FILE_EDITORS.some((choice) => choice === editor))
}

async function saveTurnFileCopy(
  event: IpcMainInvokeEvent,
  file: StableFileHandle,
  initialPath: string,
  authorize: () => void
): Promise<boolean> {
  if (file.size > MAX_SAVE_COPY_BYTES) throw new Error("文件超过 50 MiB，无法另存为")
  const bytes = await readStableFileHandleBounded(file, MAX_SAVE_COPY_BYTES)
  const { BrowserWindow, dialog } = await import("electron")
  authorize()
  const window = BrowserWindow.fromWebContents(event.sender)
  if (!window) throw new Error("当前窗口已关闭")
  const selection = await dialog.showSaveDialog(window, {
    title: "另存为",
    defaultPath: path.basename(initialPath)
  })
  if (selection.canceled || !selection.filePath) return false
  authorize()

  const folder = await realpath(path.dirname(selection.filePath))
  const destination = path.join(folder, path.basename(selection.filePath))
  const originalDestination = await stat(destination, { bigint: true }).catch((error: NodeJS.ErrnoException) => {
    if (error.code !== "ENOENT") throw error
  })
  if (path.relative(file.filePath, destination) === "" ||
      (originalDestination?.dev === file.identity.device && originalDestination.ino === file.identity.inode)) {
    throw new Error("请为副本选择其他位置")
  }

  const temporary = path.join(folder, `.${randomUUID()}.part`)
  const handle = await open(temporary, "wx", 0o600)
  try {
    try { await handle.writeFile(bytes) } finally { await handle.close() }
    authorize()
    await rename(temporary, destination)
    return true
  } finally {
    await unlink(temporary).catch(() => undefined)
  }
}

async function readWorkspaceStatus(
  workspace: string,
  requestedPaths: string[]
): Promise<Record<string, string>> {
  const windows = process.platform === "win32"
  const paths = new Map([...new Set(requestedPaths)].map((input) => [
    input, windows ? input.replace(/\\/g, "/") : input
  ]))
  const files = new Set(paths.values())
  for (const relative of files) {
    for (let slash = relative.lastIndexOf("/"); slash > 0; slash = relative.lastIndexOf("/", slash - 1)) {
      files.delete(relative.slice(0, slash))
    }
  }
  const env = {
    ...withoutGitRepositoryOverrides(process.env, "workspace"),
    GIT_OPTIONAL_LOCKS: "0",
    GIT_NO_LAZY_FETCH: "1",
    GIT_TERMINAL_PROMPT: "0",
    GIT_LITERAL_PATHSPECS: "0",
    GIT_GLOB_PATHSPECS: "0",
    GIT_NOGLOB_PATHSPECS: "0",
    GIT_ICASE_PATHSPECS: "0"
  }
  const controller = new AbortController()
  const expired = Promise.withResolvers<never>()
  const deadline = setTimeout(() => {
    const error = new Error("读取文件 Git 状态超时")
    controller.abort(error)
    expired.reject(error)
  }, 2000)
  deadline.unref()
  // Let Git enter the workspace after it starts. The main process need not
  // resolve a potentially disconnected volume or wait for a killed child to exit.
  const git = (args: string[], input?: string) => Promise.race([
    runGitProcessTree(["-C", workspace, ...args], {
      env,
      signal: controller.signal,
      input,
      timeout: 1000,
      maxBuffer: 512 * 1024,
      operation: "读取文件 Git 状态"
    }),
    expired.promise
  ])
  try {
    // NUL-delimited status emits repository-relative paths even in a subdirectory.
    const prefix = (await git(["rev-parse", "--show-prefix"]))
      .replace(windows ? /\r?\n$/ : /\n$/, "")
    const attributes = (await git(
      ["check-attr", "-z", "--stdin", "filter"],
      [...files].join("\0") + "\0"
    )).split("\0")
    function windowsArgumentSize(arg: string): number {
      const quoting = /[\s"]/.test(arg) ? 2 + (arg.match(/[\\"]/g)?.length ?? 0) : 0
      return arg.length + quoting + 1
    }
    // CreateProcessW caps the complete command line at 32,767 UTF-16 units.
    // Leave room for Git's executable and flags, and keep each pathspec pair together.
    const argumentBudget = windows ? 31_000 - windowsArgumentSize(workspace) : Infinity
    const batches: string[][] = [[]]
    let batchSize = 0
    for (let index = 0; index + 2 < attributes.length; index += 3) {
      const [relative, name, value] = attributes.slice(index, index + 3)
      if (name !== "filter" || !files.has(relative)) continue
      const predicate = value === "unspecified" ? "!filter"
        : value === "unset" ? "-filter" : value === "set" ? "filter" : undefined
      if (!predicate) continue
      // Git's literal pathspecs can match directories. Exclude descendants
      // without traversing the workspace in the file history I/O budget.
      const glob = relative.replace(/[\\*?[\]]/g, "\\$&")
      const group = [
        // Recheck the allowed attribute in status itself. A concurrent attributes
        // edit must not make the status command run a named clean filter.
        `:(literal,attr:${predicate})${relative}`,
        `:(glob,exclude)${glob}/**`
      ]
      const size = windows ? group.reduce((total, arg) => total + windowsArgumentSize(arg), 0) : 0
      const current = batches[batches.length - 1]
      // Git checks the attribute for every pathspec against index entries.
      // Keep each status command within its existing deadline on large indexes.
      const batchFull = current.length >= STATUS_FILES_PER_BATCH * group.length
      if (batchFull || (current.length > 0 && batchSize + size > argumentBudget)) {
        batches.push(group)
        batchSize = size
      } else {
        current.push(...group)
        batchSize += size
      }
    }
    const statuses = new Map<string, string>()
    for (const pathspecs of batches) {
      if (pathspecs.length === 0) continue
      const output = await git([
        "-c", "core.fsmonitor=false", "-c", "core.preloadIndex=false", "status", "--porcelain=v1", "-z",
        "--no-renames", "--untracked-files=normal", "--ignore-submodules=all", "--",
        ...pathspecs
      ]).catch(() => undefined)
      if (output === undefined) break // Preserve results from completed batches.
      for (const entry of output.split("\0")) {
        if (entry[2] !== " ") continue
        const code = entry.slice(0, 2)
        const unmerged = code.includes("U") || code === "AA" || code === "DD"
        const status = code === "??" ? "U" : unmerged ? "M" : code.includes("D") ? "D"
          : code[0] === "A" ? "A" : /[MT]/.test(code) ? "M" : undefined
        if (status) statuses.set(entry.slice(3), status)
      }
    }
    return Object.fromEntries([...paths].flatMap(([input, relative]) => {
      const gitPath = prefix + relative
      // Git for macOS can emit NFC for a file whose workspace spelling is decomposed.
      const status = statuses.get(gitPath) ??
        (process.platform === "darwin" ? statuses.get(gitPath.normalize("NFC")) : undefined)
      return status ? [[input, status]] : []
    }))
  } catch {
    return {}
  } finally {
    clearTimeout(deadline)
  }
}

function loadFiles(thread: string, turn: string): FileRow[] {
  const stmt = getDb().prepare(
    "SELECT * FROM turn_file_changes WHERE thread=? AND turn=? ORDER BY path",
    [thread, turn]
  )
  const rows: FileRow[] = []
  try {
    while (stmt.step()) rows.push(stmt.getAsObject() as unknown as FileRow)
  } finally {
    stmt.free()
  }
  return rows
}

function hasIncompleteFiles(thread: string, turn: string): boolean {
  return !!getDb().exec(
    "SELECT 1 FROM turn_file_capture_events WHERE thread=? AND turn=? AND state='pending' LIMIT 1",
    [thread, turn]
  )[0]?.values.length || fallbackIncompleteTurns(thread, [turn]).length > 0
}

function equalBytes(a: Uint8Array | null, b: Uint8Array | null): boolean {
  return a === null || b === null ? a === b : Buffer.from(a).equals(b)
}

function isTarget(row: FileRow): boolean {
  return row.state === "active" && !row.note && !equalBytes(row.original, row.result)
}

async function recordedGuard(
  row: FileRow,
  root: string,
  verification: TurnFileVerification,
  checkoutChecks: CheckoutChecks
): Promise<FileGuard> {
  if (root !== row.root || !row.guard || !safeRelativePath(row.path))
    throw new Error("工作区或文件身份无法确认")
  const guard = await fileGuard(root, row.path, { verification, checkoutChecks })
  const recorded = parseFileGuard(row.guard)
  if (!matchesRecordedFile(recorded, guard, row.original !== null)) {
    const sameWorkspace = recorded.identity && recorded.parent && sameContext(guard, recorded)
    throw new Error(sameWorkspace ? "文件在本轮之后已被修改或替换" : "文件身份、分支或提交已变化")
  }
  return guard
}

async function verifyFileContents(
  root: string,
  relative: string,
  guard: FileGuard,
  expected: Uint8Array,
  verification: TurnFileVerification,
  options?: { readOwnership?: boolean; writable?: boolean }
) {
  const { signal } = verification
  return verification.read(async () => {
    const target = path.join(root, relative)
    const opened = options?.writable
      ? await openStableWritableFileHandle(root, target, "write", { serialPathResolution: true })
      : await openStableFileHandle(root, target, { serialPathResolution: true })
    try {
      const current = await verifyOpenedContents(opened, relative, guard, expected, signal)
      return options?.readOwnership ? { uid: current.uid, gid: current.gid } : undefined
    } finally {
      await opened.handle.close()
    }
  })
}

async function verifyOpenedContents(
  opened: StableFileHandle,
  relative: string,
  guard: FileGuard,
  expected: Uint8Array,
  signal: AbortSignal
) {
  signal.throwIfAborted()
  const current = await opened.handle.stat({ bigint: true })
  signal.throwIfAborted()
  if (
    opened.filePath !== path.join(guard.identity[0], relative) ||
    current.nlink !== 1n ||
    JSON.stringify(evidenceIdentity(current)) !== JSON.stringify(guard.file) ||
    !equalBytes(await readStableFileHandleBounded(opened, MAX_IMAGE_BYTES), expected)
  ) {
    throw new Error("文件在本轮之后已被修改或替换")
  }
  return current
}

async function preview(
  rows: FileRow[],
  root: string,
  incomplete: boolean,
  verifiedGuards?: Map<number, FileGuard>
): Promise<TurnRewindPreview> {
  return verifyTurnFileReads(async (verification) => {
    const files: TurnRewindPreview["files"] = []
    const checkoutChecks: CheckoutChecks = new Map()
    const writableParents = new Map<string, Promise<void>>()
    const deletableParents = new Map<string, Promise<void>>()
    let canonicalWorkspaceRoot: string | undefined
    for (const row of rows) {
      verification.signal.throwIfAborted()
      let reason = row.note
      if (row.state === "applying")
        reason = row.recovery_path
          ? `上次撤销中断。请核对当前文件和恢复候选位置 ${row.recovery_path}。`
          : "上次撤销中断。请核对当前文件和本轮历史差异。"
      else if (row.state === "reverted") reason = "已撤销"
      else if (row.state !== "active") reason = "无法确认文件的撤销状态"
      if (!reason && equalBytes(row.original, row.result)) {
        files.push({ path: row.path, state: "ignored", reason: "没有净变化" })
        continue
      }
      if (!reason) {
        try {
          const { result } = row
          if (result === null) throw new Error("缺少当前文件快照")
          const guard = await recordedGuard(row, root, verification, checkoutChecks)
          const deleting = row.original === null
          const inPlace = process.platform === "win32" && !deleting
          if (!inPlace) {
            const parents = deleting ? deletableParents : writableParents
            const parent = path.dirname(path.join(guard.identity[0], row.path))
            let permitted = parents.get(parent)
            if (!permitted) {
              permitted = verification.read(async () => {
                try {
                  await access(parent, constants.W_OK)
                } catch (error) {
                  const code = (error as NodeJS.ErrnoException).code
                  if (code !== "EACCES" && code !== "EPERM") throw error
                  // A macOS ACL may deny adding files while permitting deletion.
                  if (deleting && process.platform === "darwin" && ((await stat(parent)).mode & 0o222)) return
                  throw new Error(deleting ? "目标目录禁止删除本轮新建文件" : "目标目录禁止创建撤销所需的文件")
                }
              })
              parents.set(parent, permitted)
            }
            await permitted
          }
          await verifyFileContents(root, row.path, guard, result, verification, { writable: inPlace })
          verifiedGuards?.set(row.id, guard)
          canonicalWorkspaceRoot ??= guard.identity[0]
        } catch (error) {
          if (error instanceof TurnFileVerificationTimeoutError) throw error
          reason = error instanceof Error ? error.message : "无法读取当前文件"
        }
      }
      files.push({
        path: row.path || "其余文件",
        state: reason ? "blocked" : row.original === null ? "delete" : "restore",
        reason
      })
    }
    await checkCheckouts(checkoutChecks, verification)
    if (incomplete) files.push({ path: INCOMPLETE_PATH, state: "blocked", reason: INCOMPLETE_REASON })
    return {
      workspacePath: root,
      ...(canonicalWorkspaceRoot && canonicalWorkspaceRoot !== root ? { canonicalWorkspaceRoot } : {}),
      files,
      canApply:
        files.some((f) => f.state === "delete" || f.state === "restore") &&
        !files.some((f) => f.state === "blocked")
    }
  })
}

function sameParent(a: FileGuard, b: FileGuard): boolean {
  return (
    a.identity.slice(0, 3).every((value, i) => value === b.identity[i]) &&
    a.parent.every((value, i) => value === b.parent[i])
  )
}

function sameContext(a: FileGuard, b: FileGuard): boolean {
  return (
    sameParent(a, b) &&
    a.gitDir === b.gitDir &&
    JSON.stringify(a.head) === JSON.stringify(b.head)
  )
}

async function checkCheckouts(
  checks: CheckoutChecks,
  verification: TurnFileVerification
): Promise<void> {
  for (const { check } of checks.values()) await check(verification)
}

function verifyFilePath(root: string, relative: string, allowMissing = false, allowLinked = false) {
  return verifyTurnFileReads((verification) =>
    filePathGuard(root, relative, allowMissing, { allowLinked, verification })
  )
}

// A rename or link changes ctime. The staged inode and its mtime still identify the installed bytes.
function isInstalledFile(current: FileGuard["file"], installed: FileGuard["file"]): boolean {
  if (current === null || installed === null) return current === installed
  return current[0] === installed[0] && current[1] === installed[1] && current[3] === installed[3]
}

class RewindRecoveryRequired extends Error {
  constructor(readonly backup: string | null, cause: unknown) {
    super(backup ? `请核对保留的文件 ${backup}` : "请核对当前文件和本轮历史差异", { cause })
  }
}

function isRewindVerificationTimeout(error: unknown): boolean {
  return error instanceof TurnFileVerificationTimeoutError ||
    (error instanceof RewindRecoveryRequired && isRewindVerificationTimeout(error.cause))
}

function rewindBackupPath(target: string): string {
  let name = ""
  let bytes = 0
  // Leave room for the marker and UUID, including on filesystems using decomposed Unicode.
  for (const character of path.basename(target)) {
    const code = character.charCodeAt(0)
    const printable = code < 32 || code === 127 ? "_" : character
    bytes += Buffer.byteLength(printable.normalize("NFD"))
    if (bytes > 120) break
    name += printable
  }
  return path.join(path.dirname(target), `.cmb-rewind-original-${name}-${randomUUID()}`)
}

type MovedFile = { path: string; relative: string; guard: FileGuard }
type PublishedFile = { moved?: MovedFile; installed: FileGuard["file"] }
type Publication = { bytes: Uint8Array } | { source: MovedFile }

async function deleteCreatedFile(
  root: string,
  row: FileRow,
  guard: FileGuard,
  expected: Uint8Array,
  authorize: () => void
): Promise<void> {
  const target = path.join(guard.identity[0], row.path)
  await verifyTurnFileReads(async (verification) => {
    const checkoutChecks: CheckoutChecks = new Map()
    const current = await recordedGuard(row, root, verification, checkoutChecks)
    await verifyFileContents(root, row.path, current, expected, verification)
    await checkCheckouts(checkoutChecks, verification)
    const entry = await verification.read(() => lstat(target, { bigint: true }))
    if (
      !entry.isFile() || entry.nlink !== 1n || Number(entry.mode) !== current.identity[3] ||
      JSON.stringify(evidenceIdentity(entry)) !== JSON.stringify(current.file)
    ) {
      throw new Error("文件在本轮之后被修改")
    }
  })
  authorize()
  await unlink(target)
}

async function discardMovedFile(root: string, moved: MovedFile, restoredAt?: string) {
  const { guard } = moved
  const matchesEntry = (current: FileGuard) =>
    sameParent(guard, current) && !!current.file &&
    current.file[0] === guard.file?.[0] && current.file[1] === guard.file?.[1]
  const allowLinked = restoredAt !== undefined
  if (restoredAt !== undefined) {
    const destination = await verifyFilePath(root, restoredAt, true, allowLinked)
    if (!matchesEntry(destination)) throw new Error("恢复后的文件或工作区已变化")
  }
  const current = await verifyFilePath(root, moved.relative, true, allowLinked)
  if (!current.file && sameParent(guard, current)) return
  // Relinking during compensation changes ctime. Final cleanup must also check
  // for editor saves that landed while the other files were being verified.
  const canDiscard = allowLinked ? matchesEntry(current) : JSON.stringify(current) === JSON.stringify(guard)
  if (!canDiscard) throw new Error("保留的原文件已变化")
  if (allowLinked) {
    await unlink(moved.path)
    return
  }
  // An editor can still save through its old descriptor after this check.
  const { shell } = await import("electron")
  await shell.trashItem(moved.path)
}

/** Update only the default data stream so Windows keeps the existing ACL and named streams. */
async function writeWindowsFile(
  root: string,
  relative: string,
  guard: FileGuard,
  expected: Uint8Array,
  bytes: Uint8Array,
  authorize: () => void,
  recordRestoredGuard?: (guard: FileGuard) => void
): Promise<FileGuard> {
  let opened: StableFileHandle | undefined
  let attempted = false
  let written = 0
  let truncated = false
  let failure: { error: unknown } | undefined
  try {
    await verifyTurnFileReads(async (verification) => {
      const checkoutChecks: CheckoutChecks = new Map()
      const current = await fileGuard(root, relative, { checkoutChecks, verification })
      if (JSON.stringify(current) !== JSON.stringify(guard)) throw new Error("文件、父目录或 Git 状态已变化")
      const file = await verification.read(async () => {
        const writable = await openStableWritableFileHandle(root, path.join(root, relative), "write", {
          serialPathResolution: true
        })
        opened = writable
        if (verification.signal.aborted) void writable.handle.close().catch(() => undefined)
        await verifyOpenedContents(writable, relative, current, expected, verification.signal)
        return writable
      })
      await checkCheckouts(checkoutChecks, verification)
      await verification.read(async () => {
        await file.assertPathIdentity()
        const stat = await file.handle.stat({ bigint: true })
        if (
          Number(stat.mode) !== guard.identity[3] ||
          JSON.stringify(evidenceIdentity(stat)) !== JSON.stringify(guard.file)
        ) throw new Error("文件在撤销时被修改")
      })
    })
    authorize()

    const { handle } = opened!
    attempted = true
    while (written < bytes.length) {
      const { bytesWritten } = await handle.write(bytes, written, bytes.length - written, written)
      if (bytesWritten === 0) throw new Error("无法完成文件写回")
      written += bytesWritten
    }
    if (bytes.length < expected.length) {
      await handle.truncate(bytes.length)
      truncated = true
    }
    await handle.sync()
  } catch (error) {
    if (!attempted) throw error
    failure = { error }
  } finally {
    if (opened) {
      const closing = opened.handle.close()
      // A timed-out optional check may still be draining on the handle.
      if (!attempted) void closing.catch(() => undefined)
      else await closing.catch((error: unknown) => { failure ??= { error } })
    }
  }

  // A failed write can leave a known prefix. Only compensate that exact state
  // on the verified inode. If the contents are uncertain, keep the durable history.
  const intermediate = failure && !truncated
    ? Buffer.concat([bytes.subarray(0, written), expected.subarray(written)])
    : bytes
  try {
    const current = await verifyTurnFileReads(async (verification) => {
      const checkoutChecks: CheckoutChecks = new Map()
      const current = await fileGuard(root, relative, { checkoutChecks, verification })
      if (
        !sameContext(guard, current) ||
        current.identity[3] !== guard.identity[3] ||
        !current.file ||
        current.file[0] !== guard.file?.[0] ||
        current.file[1] !== guard.file[1]
      ) throw new Error("文件在撤销时被修改")
      await verifyFileContents(root, relative, current, intermediate, verification)
      await checkCheckouts(checkoutChecks, verification)
      return current
    })
    if (!failure) return current
    if (recordRestoredGuard && (written || truncated)) {
      const restored = await writeWindowsFile(root, relative, current, intermediate, expected, () => {})
      recordRestoredGuard(restored)
    } else if (JSON.stringify(current) !== JSON.stringify(guard)) {
      throw failure.error
    }
  } catch (error) {
    throw new RewindRecoveryRequired(null, error)
  }
  throw failure.error
}

async function publishFile(
  root: string,
  relative: string,
  guard: FileGuard,
  expected: Uint8Array | null,
  publication: Publication,
  authorize: () => void,
  plannedBackup?: string,
  recordRestoredGuard?: (guard: FileGuard) => void
): Promise<PublishedFile> {
  const contents = "bytes" in publication ? publication.bytes : null
  const restore = "source" in publication ? publication.source : undefined
  const target = path.join(guard.identity[0], relative)
  const parent = path.dirname(target)
  const tmp = path.join(parent, `.cmb-rewind-${randomUUID()}`)
  const tmpRelative = path.join(path.dirname(relative), path.basename(tmp))
  const backup = plannedBackup ?? rewindBackupPath(target)
  const backupRelative = path.join(path.dirname(relative), path.basename(backup))
  let staged = false
  let removeBackup = false
  let createdProbe: string | undefined
  let movedTarget = false
  let verifiedBackup = false
  let moved: MovedFile | undefined
  let installed: FileGuard["file"] = null

  async function stageContents(
    bytes: Uint8Array,
    metadataSource?: { path: string; uid: bigint; gid: bigint }
  ) {
    const fd = await open(tmp, "wx", 0o600)
    staged = true
    try {
      const stat = await fd.stat({ bigint: true })
      const location = await verifyFilePath(root, tmpRelative)
      if (
        !sameParent(guard, location) ||
        JSON.stringify(location.file) !== JSON.stringify(evidenceIdentity(stat))
      ) {
        throw new Error("父目录已变化")
      }
      if (metadataSource && process.platform === "darwin") {
        // Node copyFile on macOS does not carry xattrs. Seed from the verified file before writing.
        await copyFileMetadata("/bin/cp", ["-P", "-p", metadataSource.path, tmp], {
          timeout: 1000,
          maxBuffer: 8192
        })
        const copied = await verifyFilePath(root, tmpRelative)
        if (
          !sameParent(guard, copied) ||
          copied.file?.[0] !== String(stat.dev) ||
          copied.file?.[1] !== String(stat.ino)
        ) {
          throw new Error("待写入文件已变化")
        }
        await fd.truncate(0)
      }
      await fd.writeFile(bytes)
      if (metadataSource && process.platform === "linux") {
        try {
          // Copy metadata last so truncating or writing cannot clear capabilities or mode bits.
          await copyFileMetadata(
            "/bin/cp",
            [
              "-P",
              "--attributes-only",
              "--preserve=mode,ownership,xattr",
              "--",
              metadataSource.path,
              tmp
            ],
            { timeout: 1000, maxBuffer: 8192 }
          )
        } catch (error) {
          throw new Error("无法保留文件权限和扩展属性", { cause: error })
        }
      } else {
        await fd.chmod(guard.identity[3]! & (metadataSource ? 0o7777 : 0o777))
      }
      await fd.sync()
      const written = await fd.stat({ bigint: true })
      if (
        metadataSource &&
        (written.uid !== metadataSource.uid ||
          written.gid !== metadataSource.gid ||
          Number(written.mode) !== guard.identity[3])
      ) {
        throw new Error("无法保留文件所有者、所属组或权限")
      }
      installed = evidenceIdentity(written)
    } finally {
      await fd.close()
    }
  }

  try {
    const preserveMetadata =
      (process.platform === "darwin" || process.platform === "linux") && expected !== null
    const checkoutChecks: CheckoutChecks = new Map()
    // Reads may time out while the volume drains. File mutations always settle before returning.
    const current = await verifyTurnFileReads((verification) =>
      fileGuard(root, relative, { allowMissing: expected === null, checkoutChecks, verification })
    )
    if (JSON.stringify(current) !== JSON.stringify(guard))
      throw new Error("文件、父目录或 Git 状态已变化")
    if (contents !== null && !preserveMetadata) await stageContents(contents)
    if (expected !== null) {
      const reservation = await open(backup, "wx", 0o600)
      removeBackup = true
      const reservationIdentity = await reservation
        .stat({ bigint: true })
        .then(evidenceIdentity)
        .finally(() => reservation.close())
      const reserved = await verifyFilePath(root, backupRelative)
      if (
        !sameParent(guard, reserved) ||
        JSON.stringify(reserved.file) !== JSON.stringify(reservationIdentity)
      ) {
        throw new Error("父目录已变化")
      }
      const probe = path.join(parent, `.cmb-rewind-link-${randomUUID()}`)
      try {
        await link(backup, probe)
      } catch (error) {
        throw new Error("无法在目标目录创建安全撤销所需的硬链接", { cause: error })
      }
      createdProbe = probe
      await unlink(probe)
      createdProbe = undefined
      const ownership = await verifyTurnFileReads(async (verification) => {
        const metadata = await verifyFileContents(
          root, relative, current, expected, verification, {
            readOwnership: preserveMetadata && contents !== null
          }
        )
        await checkCheckouts(checkoutChecks, verification)
        return metadata
      })
      authorize()
      // Move aside the actual directory entry, then verify which file moved.
      // An external save can replace the target even while its old inode is open.
      await rename(target, backup)
      movedTarget = true
      removeBackup = false
      const movedGuard = await verifyFilePath(root, backupRelative)
      moved = { path: backup, relative: backupRelative, guard: movedGuard }
      if (
        !sameParent(guard, movedGuard) ||
        !isInstalledFile(movedGuard.file, guard.file) ||
        movedGuard.identity[3] !== guard.identity[3]
      ) {
        throw new Error("文件在撤销时被修改")
      }
      await verifyTurnFileReads((verification) =>
        verifyFileContents(root, backupRelative, movedGuard, expected, verification)
      )
      verifiedBackup = true
      if (ownership && contents !== null) {
        await stageContents(contents, { path: backup, ...ownership })
        const afterCopy = await verifyFilePath(root, backupRelative)
        if (JSON.stringify(afterCopy) !== JSON.stringify(movedGuard)) {
          throw new Error("文件在撤销时被修改")
        }
      }
    }
    if (staged) {
      const location = await verifyFilePath(root, tmpRelative)
      if (!sameParent(guard, location) || JSON.stringify(location.file) !== JSON.stringify(installed))
        throw new Error("待写入文件已变化")
    }
    if (restore) {
      const source = await verifyFilePath(root, restore.relative)
      if (
        !sameParent(guard, source) ||
        source.file?.[0] !== restore.guard.file?.[0] ||
        source.file?.[1] !== restore.guard.file?.[1]
      ) {
        throw new Error("保留的原文件已变化")
      }
      installed = source.file
    }
    if (restore || staged) {
      await verifyTurnFileReads((verification) => checkCheckouts(checkoutChecks, verification))
    }
    authorize()
    // Only publish into a still-empty destination, including after moving an old file aside.
    if (restore || staged) await link(restore?.path ?? tmp, target)
    // Keep the actual inode until every file validates and the turn commit succeeds.
    return { moved, installed }
  } catch (error) {
    if (movedTarget) {
      try {
        if (!moved || moved.guard.identity[0] !== guard.identity[0]) throw error
        // Restore the file that actually moved, even if its directory replaced the recorded one.
        const movedGuard = moved.guard
        const location = await verifyFilePath(root, relative, true)
        if (location.file !== null || !sameParent(movedGuard, location)) throw error
        const original = await verifyFilePath(root, moved.relative)
        if (
          !sameParent(movedGuard, original) ||
          original.file?.[0] !== movedGuard.file?.[0] ||
          original.file?.[1] !== movedGuard.file?.[1]
        ) throw error
        await link(backup, target)
        await discardMovedFile(root, moved, relative)
      } catch (restoreError) {
        throw new RewindRecoveryRequired(backup,
          isRewindVerificationTimeout(restoreError) ? restoreError : error)
      }
      if (verifiedBackup && recordRestoredGuard) {
        const restored = await verifyTurnFileReads((verification) =>
          fileGuard(root, relative, { verification })
        ).catch(() => null)
        if (
          restored &&
          sameContext(guard, restored) &&
          isInstalledFile(restored.file, guard.file) &&
          restored.identity[3] === guard.identity[3]
        ) {
          recordRestoredGuard(restored)
        }
      }
    }
    throw error
  } finally {
    // A cleanup failure must not mask a committed filesystem mutation.
    if (staged) await unlink(tmp).catch(() => undefined)
    if (createdProbe) await unlink(createdProbe).catch(() => undefined)
    if (removeBackup) await unlink(backup).catch(() => undefined)
  }
}

type AppliedFile = {
  row: FileRow
  guard: FileGuard
  installed: FileGuard["file"]
  backup?: MovedFile
}

function assertCurrentRows(
  thread: string,
  turn: string,
  rows: FileRow[],
  applying?: ReadonlyMap<number, string | null>
) {
  if (hasIncompleteFiles(thread, turn)) throw new Error(INCOMPLETE_REASON)
  const current =
    getDb().exec(
      "SELECT id,guard,note,state,predecessor,recovery_path FROM turn_file_changes WHERE thread=? AND turn=? ORDER BY path",
      [thread, turn]
    )[0]?.values ?? []
  if (
    current.length !== rows.length ||
    current.some(([id, guard, note, state, predecessor, recoveryPath], index) => {
      const row = rows[index]
      const plannedBackup = applying?.get(row.id)
      return (
        id !== row.id ||
        guard !== row.guard ||
        note !== row.note ||
        predecessor !== row.predecessor ||
        state !== (plannedBackup === undefined ? row.state : "applying") ||
        recoveryPath !== (plannedBackup === undefined ? row.recovery_path : plannedBackup)
      )
    })
  ) {
    throw new Error("本轮文件记录已变化")
  }
}

async function checkPublishedFile(
  applied: AppliedFile,
  root: string,
  checkoutChecks?: CheckoutChecks,
  expected = applied.row.original
): Promise<FileGuard> {
  const { row, guard, installed } = applied
  return verifyTurnFileReads(async (verification) => {
    const current = await fileGuard(root, row.path, { allowMissing: true, checkoutChecks, verification })
    if (
      !sameContext(guard, current) ||
      !isInstalledFile(current.file, installed) ||
      (current.file !== null && current.identity[3] !== guard.identity[3])
    ) {
      throw new Error("撤销过的文件或工作区已变化")
    }
    if (expected !== null) {
      await verifyFileContents(root, row.path, current, expected, verification)
    }
    return current
  })
}

async function checkMovedFile(root: string, backup: MovedFile): Promise<void> {
  const current = await verifyFilePath(root, backup.relative)
  if (JSON.stringify(current) !== JSON.stringify(backup.guard)) {
    throw new Error("文件在撤销时被修改")
  }
}

async function compensate(applied: AppliedFile, root: string): Promise<string> {
  const { row, guard, backup } = applied
  const current = await checkPublishedFile(applied, root)
  if (process.platform === "win32" && row.original !== null) {
    return JSON.stringify(await writeWindowsFile(root, row.path, current, row.original, row.result!, () => {}))
  }
  if (!backup) {
    // Exclusive creation cannot overwrite an editor's save. Use the recorded
    // owner-read bit while writing so any partial result remains inspectable.
    const mode = guard.identity[3]! & 0o777
    const fd = await open(path.join(current.identity[0], row.path), "wx", mode & 0o400)
    let installed: FileGuard["file"]
    try {
      await fd.writeFile(row.result!)
      await fd.chmod(mode)
      await fd.sync()
      installed = evidenceIdentity(await fd.stat({ bigint: true }))
    } finally {
      await fd.close()
    }
    const refreshed = await checkPublishedFile({ ...applied, installed }, root, undefined, row.result)
    return JSON.stringify(refreshed)
  }
  const unchanged = await checkMovedFile(root, backup).then(() => true, (error) => {
    if (isRewindVerificationTimeout(error)) throw error
    return false
  })
  const restored = await publishFile(
    root,
    row.path,
    current,
    row.original,
    { source: backup },
    () => {}
  )
  const sourceCleanupError = await discardMovedFile(root, backup, row.path).then(
    () => { applied.backup = undefined },
    (error) => new RewindRecoveryRequired(backup.path, error)
  )
  if (restored.moved) {
    try {
      await checkMovedFile(root, restored.moved)
      await unlink(restored.moved.path)
    } catch (error) {
      throw new RewindRecoveryRequired(restored.moved.path, error)
    }
  }
  if (sourceCleanupError) throw sourceCleanupError
  const refreshed = await verifyTurnFileReads((verification) =>
    fileGuard(root, row.path, { verification })
  )
  if (
    !sameContext(guard, refreshed) ||
    !isInstalledFile(refreshed.file, restored.installed)
  ) {
    throw new Error("恢复后的文件或工作区已变化")
  }
  // A save through an open descriptor may have changed the original inode. Keep the save,
  // and keep rewind blocked by the old guard instead of authorizing this new file version.
  if (unchanged && isInstalledFile(refreshed.file, guard.file) &&
      refreshed.identity[3] === guard.identity[3]) {
    return JSON.stringify(refreshed)
  }
  return row.guard!
}

function refreshPredecessor(
  db: ReturnType<typeof getDb>,
  thread: string,
  row: FileRow,
  restoredGuard: FileGuard
) {
  if (!row.predecessor || row.original === null) return
  const [id, fingerprint] = JSON.parse(row.predecessor) as [number, string]
  const guard = db.exec(
    activePredecessorGuardSql,
    [id, thread, row.root, row.path, bindFileSnapshot(row.original)]
  )[0]?.values[0]?.[0]
  if (typeof guard !== "string" || !matchesPredecessorGuard(guard, fingerprint, restoredGuard)) return
  db.run("UPDATE turn_file_changes SET guard=? WHERE id=?", [JSON.stringify(restoredGuard), id])
}

async function applyFiles(
  thread: string,
  turn: string,
  rows: FileRow[],
  root: string,
  authorize: () => void
) {
  const verifiedGuards = new Map<number, FileGuard>()
  const plan = await preview(rows, root, hasIncompleteFiles(thread, turn), verifiedGuards)
  if (!plan.canApply) {
    const blocked = plan.files.find((file) => file.state === "blocked")
    throw new Error(blocked?.reason ? `${blocked.path}（${blocked.reason}）` : "没有可撤销的修改")
  }
  const targets = rows.filter(isTarget).map((row) => {
    const guard = verifiedGuards.get(row.id)!
    const backupPath = row.original === null || process.platform === "win32"
      ? null
      : rewindBackupPath(path.join(guard.identity[0], row.path))
    return { row, guard, backupPath }
  })
  // Restore existing files before unlinking new ones. A failed restore can
  // then leave a new file in place, including open handles and its metadata.
  targets.sort((a, b) => Number(a.row.original === null) - Number(b.row.original === null))
  const applying = new Map<number, string | null>(targets.map(({ row, backupPath }) => [row.id, backupPath]))
  const db = getDb()
  const writeState = (write: () => void, verify?: () => Promise<void>) =>
    retryHistoryWrite(db, () => db.withImmediateWriteTransaction(write), verify)
  // Save rewind intent and any recovery names before changing files. An
  // interrupted turn stays blocked and retains both snapshots for review.
  await writeState(() => {
    authorize()
    assertCurrentRows(thread, turn, rows)
    for (const { row, backupPath } of targets) {
      db.run("UPDATE turn_file_changes SET state='applying',recovery_path=? WHERE id=?", [
        backupPath, row.id
      ])
    }
  })

  const applied: AppliedFile[] = []
  const restoredGuards = new Map<number, string>()
  let publishing: FileRow | undefined
  try {
    for (const { row, guard, backupPath } of targets) {
      if (row.result === null) throw new Error("缺少当前文件快照")
      publishing = row
      if (row.original === null) {
        await deleteCreatedFile(root, row, guard, row.result, authorize)
        applied.push({ row, guard, installed: null })
      } else if (process.platform === "win32") {
        const restored = await writeWindowsFile(
          root, row.path, guard, row.result, row.original, authorize,
          (restored) => restoredGuards.set(row.id, JSON.stringify(restored))
        )
        applied.push({ row, guard, installed: restored.file })
      } else {
        const published = await publishFile(
          root, row.path, guard, row.result, { bytes: row.original }, authorize, backupPath!,
          (restored) => restoredGuards.set(row.id, JSON.stringify(restored))
        )
        applied.push({ row, guard, installed: published.installed, backup: published.moved! })
      }
      publishing = undefined
    }
    const verifiedPredecessorGuards = new Map<FileRow, FileGuard>()
    await writeState(
      () => {
        authorize()
        assertCurrentRows(thread, turn, rows, applying)
        for (const [row, guard] of verifiedPredecessorGuards) {
          refreshPredecessor(db, thread, row, guard)
        }
        db.run("UPDATE turn_file_changes SET state='reverted' WHERE thread=? AND turn=?", [
          thread,
          turn
        ])
      },
      async () => {
        // Recheck published files and backups, then validate their checkout stamps
        // immediately before committing the history update.
        const checkoutChecks: CheckoutChecks = new Map()
        for (const change of applied) {
          const guard = await checkPublishedFile(change, root, checkoutChecks)
          if (change.row.predecessor) verifiedPredecessorGuards.set(change.row, guard)
        }
        for (const { backup } of applied) if (backup) await checkMovedFile(root, backup)
        await verifyTurnFileReads((verification) => checkCheckouts(checkoutChecks, verification))
      }
    )
  } catch (error) {
    const failed = new Map<number, { path: string | null; reason: string }>()
    if (publishing && error instanceof RewindRecoveryRequired) {
      failed.set(publishing.id, { path: error.backup, reason: error.message })
    }
    let consecutiveTimeouts = 0
    for (const change of applied.reverse()) {
      // One suspended lookup may leave another healthy disk lane. A second
      // consecutive timeout makes further compensation unsafe to verify.
      if (consecutiveTimeouts >= 2) {
        const { backup } = change
        failed.set(change.row.id, {
          path: backup?.path ?? null,
          reason: backup ? `请核对保留的文件 ${backup.path}` : "请核对当前文件和本轮历史差异"
        })
        continue
      }
      try {
        restoredGuards.set(change.row.id, await compensate(change, root))
        consecutiveTimeouts = 0
      } catch (error) {
        const { backup } = change
        const recovery = error instanceof RewindRecoveryRequired ? error : undefined
        let timedOut = isRewindVerificationTimeout(error)
        let originalBackup = backup?.path
        if (backup && !timedOut) {
          try {
            await withHistoryEvidenceDisk(() => lstat(backup.path))
          } catch (lookupError) {
            if ((lookupError as NodeJS.ErrnoException).code === "ENOENT") originalBackup = undefined
            timedOut = isRewindVerificationTimeout(lookupError)
          }
        }
        consecutiveTimeouts = timedOut ? consecutiveTimeouts + 1 : 0
        const backupPath = (timedOut ? recovery?.backup : undefined) ?? originalBackup ?? recovery?.backup ?? null
        const reason = [
          originalBackup && originalBackup !== recovery?.backup
            ? new RewindRecoveryRequired(originalBackup, error).message
            : undefined,
          recovery?.message,
          !backup && !recovery && "请核对当前文件和本轮历史差异"
        ].filter(Boolean).join("；")
        failed.set(change.row.id, { path: backupPath, reason })
      }
    }
    const failure = failed.size
      ? new Error(
          "请核对未恢复的文件：" +
            targets
              .map(({ row }) => row)
              .filter((r) => failed.has(r.id))
              .map((r) => {
                const reason = failed.get(r.id)?.reason
                return reason ? `${r.path}（${reason}）` : r.path
              })
              .join("、"),
          { cause: error }
        )
      : error
    try {
      await writeState(() => {
        for (const { row } of targets) {
          const recovery = failed.get(row.id)
          db.run(
            `UPDATE turn_file_changes SET state=?,guard=?,recovery_path=?
             WHERE thread=? AND turn=? AND id=? AND state='applying' AND guard=? AND recovery_path IS ?`,
            [
              recovery ? "applying" : "active", restoredGuards.get(row.id) ?? row.guard,
              recovery?.path ?? null, thread, turn, row.id, row.guard, applying.get(row.id) ?? null
            ]
          )
        }
      })
    } catch (storageError) {
      const detail = failure instanceof Error ? failure.message : "撤销失败"
      throw new Error(`${detail}。文件历史状态未能保存，请核对工作区文件。`, {
        cause: new AggregateError([failure, storageError])
      })
    }
    if (failure === error && (error as NodeJS.ErrnoException)?.code === "EROFS") {
      throw new Error("工作区所在卷为只读，无法撤销文件修改。", { cause: error })
    }
    if (failure === error && ["EACCES", "EPERM"].includes((error as NodeJS.ErrnoException)?.code ?? "")) {
      throw new Error("系统拒绝修改文件，请检查工作区目录权限。", { cause: error })
    }
    throw failure
  }
  // Keep the committed recovery paths available across a crash until cleanup succeeds.
  const discarded: { row: FileRow; backup: MovedFile }[] = []
  for (const { row, backup } of applied) {
    if (!backup) continue
    try {
      await discardMovedFile(root, backup)
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
        console.warn("[TurnFiles] Temporary original needs inspection", backup.path, error)
        if (error instanceof TurnFileVerificationTimeoutError) break
        continue
      }
    }
    discarded.push({ row, backup })
  }
  if (discarded.length) {
    await writeState(() => {
      for (const { row, backup } of discarded) {
        db.run("UPDATE turn_file_changes SET recovery_path=NULL WHERE id=? AND recovery_path=? AND state='reverted'", [
          row.id, backup.path
        ])
      }
    }).catch((error) => console.warn("[TurnFiles] Could not clear discarded recovery paths", error))
  }
}

export function registerTurnFileHandlers(
  ipc: IpcMain,
  authorized: (event: IpcMainInvokeEvent, thread: string) => boolean,
  busy: (thread: string) => boolean,
  stoppingRun?: (thread: string) => Promise<void> | undefined
) {
  function access(event: IpcMainInvokeEvent, thread: unknown): asserts thread is string {
    if (!isId(thread) || !authorized(event, thread)) throw new Error("无法访问此会话的文件历史")
  }

  ipc.handle("turnFiles:summaries", async (event, thread: unknown, messageIds: unknown) => {
    access(event, thread)
    if (!Array.isArray(messageIds) || messageIds.length > 256 || !messageIds.every(isId))
      throw new Error("无效的轮次列表")
    if (!messageIds.length) return []
    // Stop clears renderer loading before the last tool has finished recording its write.
    const settlement = stoppingRun?.(thread)
    if (settlement) {
      await settlement
      access(event, thread)
    }
    const db = getDb()
    const requested = new Set<string>(messageIds)
    const anchors = new Map<string, string>([...requested].map((id) => [id, id]))
    const guidePlaceholders = messageIds.map(() => "?").join(",")
    const guidance = db.exec(
      `SELECT turn,last_guide FROM turn_file_guidance
       WHERE thread=? AND turn IN (${guidePlaceholders})
       UNION SELECT turn,last_guide FROM turn_file_guidance
       WHERE thread=? AND last_guide IN (${guidePlaceholders})`,
      [thread, ...messageIds, thread, ...messageIds]
    )[0]?.values ?? []
    for (const [turn, guide] of guidance) {
      const turnId = String(turn)
      const guideId = String(guide)
      anchors.delete(turnId)
      if (requested.has(guideId)) {
        anchors.delete(guideId)
        anchors.set(turnId, guideId)
      }
    }
    const turns = [...anchors.keys()]
    if (!turns.length) return []
    const captures = waitForTurnCaptures(thread, turns)
    if (captures) {
      await captures
      access(event, thread)
    }
    const placeholders = turns.map(() => "?").join(",")
    const result = db.exec(
      `SELECT turn,count(NULLIF(path,'')),sum(added),sum(removed),
              sum(path<>'' AND added IS NULL),min(state='reverted'),max(path='')
      FROM turn_file_changes WHERE thread=? AND turn IN (${placeholders}) GROUP BY turn`,
      [thread, ...turns]
    )
    const summaries = new Map<string, TurnFileSummary>()
    for (const [turn, files, added, removed, unknown, reverted, incomplete] of result[0]?.values ??
      []) {
      const turnId = String(turn)
      summaries.set(turnId, {
        turnId,
        files: Number(files),
        added: Number(added),
        removed: Number(removed),
        unknown: Number(unknown),
        reverted: Boolean(reverted),
        incomplete: Boolean(incomplete)
      })
    }
    const pending = db.exec(
      `SELECT DISTINCT turn FROM turn_file_capture_events
      WHERE thread=? AND turn IN (${placeholders}) AND state='pending'`,
      [thread, ...turns]
    )
    const incompleteTurns = new Set([
      ...(pending[0]?.values ?? []).map(([turn]) => String(turn)),
      ...fallbackIncompleteTurns(thread, turns, true)
    ])
    for (const turnId of incompleteTurns) {
      const summary = summaries.get(turnId) ?? {
        turnId,
        files: 0,
        added: 0,
        removed: 0,
        unknown: 0,
        reverted: false
      }
      summaries.set(turnId, {
        ...summary,
        incomplete: true,
        reverted: false
      })
    }
    if (summaries.size === 0) return []
    const summaryAnchors = [...summaries.keys()].map((turn) => anchors.get(turn) ?? turn)
    const notificationBoundaries = new Map<string, NonNullable<TurnFileSummary["notificationBoundary"]>>()
    const boundaries = db.exec(
      `WITH edges AS MATERIALIZED (
        SELECT owner.thread_id, owner.message_id, owner.ordinal,
          (SELECT edge.ordinal FROM thread_graph_transcript_boundaries AS edge
           WHERE edge.thread_id=owner.thread_id AND edge.ordinal>owner.ordinal
             AND edge.graph_user_id GLOB ? AND edge.ordinal < COALESCE((
               SELECT next.ordinal FROM thread_messages AS next
               WHERE next.thread_id=owner.thread_id AND next.role='user' AND next.ordinal>owner.ordinal
               ORDER BY next.ordinal LIMIT 1
             ), 9223372036854775807)
           ORDER BY edge.ordinal LIMIT 1) AS cutoff
        FROM thread_messages AS owner
        WHERE owner.thread_id=? AND owner.role='user'
          AND owner.message_id IN (${summaryAnchors.map(() => "?").join(",")})
      )
      SELECT edges.message_id, edges.cutoff, COALESCE((
        SELECT reply.message_id FROM thread_messages AS reply
        WHERE reply.thread_id=edges.thread_id AND reply.role='assistant'
          AND reply.ordinal>edges.ordinal AND reply.ordinal<edges.cutoff
        ORDER BY reply.ordinal DESC LIMIT 1
      ), edges.message_id)
      FROM edges WHERE edges.cutoff IS NOT NULL`,
      [`${INITIAL_NOTIFICATION_TRANSCRIPT_BOUNDARY_ID_PREFIX}*`, thread, ...summaryAnchors]
    )[0]?.values ?? []
    for (const [anchor, ordinal, lastOwnedMessageId] of boundaries) {
      if (typeof anchor === "string" && typeof ordinal === "number" && typeof lastOwnedMessageId === "string") {
        notificationBoundaries.set(anchor, { ordinal, lastOwnedMessageId })
      }
    }
    return [...summaries.values()].map((summary) => {
      const anchorUserId = anchors.get(summary.turnId) ?? summary.turnId
      const notificationBoundary = notificationBoundaries.get(anchorUserId)
      return {
        ...summary,
        ...(anchorUserId !== summary.turnId && { anchorUserId }),
        ...(notificationBoundary && { notificationBoundary })
      }
    })
  })

  ipc.handle("turnFiles:files", async (event, thread: unknown, turn: unknown) => {
    access(event, thread)
    if (!isId(turn)) throw new Error("无效的轮次")
    const rows = getDb().exec(
      `SELECT id,path,added,removed,note,recovery_path,state,
        CASE WHEN added IS NULL AND note='' AND
          (substr(original,1,2) IN (x'FFFE',x'FEFF') OR
           substr(result,1,2) IN (x'FFFE',x'FEFF')) THEN 1 ELSE 0 END,
        added IS NULL AND note='' AND bytes>=?
          AND original IS NOT NULL AND result IS NOT NULL,
        root, (SELECT CASE WHEN json_valid(metadata) THEN json_extract(metadata,'$.workspacePath') END
               FROM threads WHERE thread_id=?)
      FROM turn_file_changes WHERE thread=? AND turn=? ORDER BY path`,
      [MIN_BULK_DIFF_BYTES, thread, thread, turn]
    )[0]?.values ?? []
    let recovered: Awaited<ReturnType<typeof getHistoricalReplacementCounts>> | undefined
    if (rows.some(([, , , , , , , , needsCounts]) => needsCounts === 1)) {
      const lease = requireThreadMutationLease(thread)
      recovered = await getHistoricalReplacementCounts(thread, turn).catch(() => undefined)
      access(event, thread)
      if (!isThreadMutationLeaseCurrent(lease)) throw new Error("会话已变化")
    }
    const files: TurnFileItem[] = []
    let inspectRecoveryPaths = true
    for (const [
      id, file, storedAdded, storedRemoved, note, recoveryPath, state, legacyUtf16, , root, workspace
    ] of rows) {
      const added = storedAdded ?? recovered?.[Number(id)]?.added ?? null
      const removed = storedRemoved ?? recovered?.[Number(id)]?.removed ?? null
      const sameWorkspace = typeof root === "string" && path.isAbsolute(root) &&
        typeof workspace === "string" && path.isAbsolute(workspace) && path.relative(root, workspace) === ""
      // “Open” follows the current workspace path. “Review” reads the saved turn.
      const currentPath = sameWorkspace &&
        typeof file === "string" && safeRelativePath(file)
        ? path.join(root, file)
        : null
      let location = typeof recoveryPath === "string" && path.isAbsolute(recoveryPath) ? recoveryPath : undefined
      // Cleanup may have moved the file to the trash before an interrupted metadata update.
      if (state === "reverted" && location && inspectRecoveryPaths) {
        try {
          const recoveryPath = location
          await withHistoryEvidenceDisk(() => lstat(recoveryPath))
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code === "ENOENT") location = undefined
          else if (error instanceof TurnFileVerificationTimeoutError) inspectRecoveryPaths = false
        }
        access(event, thread)
      }
      files.push({
        id: Number(id),
        path: String(file) || "其余文件",
        currentPath,
        added: added === null ? null : Number(added),
        removed: removed === null ? null : Number(removed),
        reviewable: !note && (legacyUtf16 === 1 || (added !== null && Number(added) + Number(removed) > 0)),
        note: String(note),
        ...(location ? { recoveryPath: location } : {})
      })
    }
    if (hasIncompleteFiles(thread, turn)) {
      files.push({
        id: 0,
        path: INCOMPLETE_PATH,
        currentPath: null,
        added: null,
        removed: null,
        reviewable: false,
        note: INCOMPLETE_REASON
      })
    }
    return files
  })

  ipc.handle("turnFiles:fileAction", async (event, thread: unknown, request: unknown) => {
    access(event, thread)
    if (!isTurnFileAction(request)) throw new Error("无效的文件操作")
    const row = getThreadCore(thread)
    const workspace = boundWorkspacePath(row?.metadata)
    if (!row || !workspace) throw new Error("会话未绑定工作区")
    const incarnation = captureThreadIncarnation(row)
    const candidate = path.join(workspace, request.path)
    if (path.relative(candidate, request.currentPath) !== "") throw new Error("工作区已切换")

    const authorize = () => {
      access(event, thread)
      const current = getThreadCore(thread)
      if (!matchesThreadIncarnation(current, incarnation) || boundWorkspacePath(current?.metadata) !== workspace) {
        throw new Error("文件所属会话或工作区已变化")
      }
    }

    const guard = await filePathGuard(workspace, request.path, false, { allowLinked: true })
    authorize()
    const file = await openStableFileHandle(workspace, candidate)
    try {
      if (path.relative(file.filePath, path.join(guard.identity[0], request.path)) !== "" ||
          guard.file?.[0] !== String(file.identity.device) || guard.file?.[1] !== String(file.identity.inode)) {
        throw new Error("文件已变化，请重新打开")
      }
      if (request.action === "save-as") return await saveTurnFileCopy(event, file, candidate, authorize)

      if (request.action === "open-default") {
        const mode = (await file.handle.stat()).mode
        if (!canOpenTurnFileInDefaultApp(file.filePath) ||
            (process.platform !== "win32" && (mode & 0o111) !== 0)) {
          throw new Error("此文件只能在应用内预览或使用指定的编辑器打开")
        }
      }
      const { shell } = await import("electron")
      await file.assertPathIdentity()
      authorize()
      if (request.action === "open-in-ide") {
        const opened = await openIde(
          { ide: request.editor, workspacePath: file.rootPath, filePath: file.filePath },
          { noShell: true }
        )
        if ("status" in opened) return opened
        if (opened.mode === "workspace") throw new Error("已在 IDE 中打开工作区，未能打开此文件")
      } else if (request.action === "reveal") {
        shell.showItemInFolder(file.filePath)
      } else {
        const error = await shell.openPath(file.filePath)
        if (error) throw new Error(error)
      }
      return true
    } finally {
      await file.handle.close().catch(() => undefined)
    }
  })

  ipc.handle("turnFiles:workspaceStatus", async (event, thread: unknown, paths: unknown) => {
    access(event, thread)
    if (!Array.isArray(paths) || !paths.length || paths.length > MAX_TURN_FILES) {
      throw new Error("无效的文件路径列表")
    }
    const requested = [...paths]
    if (!requested.every(isWorkspaceStatusPath)) throw new Error("无效的文件路径列表")
    const row = getThreadCore(thread)
    const workspace = boundWorkspacePath(row?.metadata)
    if (!row || !workspace) return {}
    const incarnation = captureThreadIncarnation(row)
    const statuses = await readWorkspaceStatus(workspace, requested)
    access(event, thread)
    const current = getThreadCore(thread)
    return matchesThreadIncarnation(current, incarnation) && boundWorkspacePath(current?.metadata) === workspace
      ? statuses
      : {}
  })

  ipc.handle("turnFiles:patch", async (event, thread: unknown, turn: unknown, key: unknown) => {
    access(event, thread)
    if (!isId(turn)) throw new Error("无效的轮次")
    if (typeof key !== "number" || !Number.isSafeInteger(key) || key <= 0)
      throw new Error("无效的文件记录")
    const lease = requireThreadMutationLease(thread)
    const patch = await getTurnPatch(thread, turn, key)
    access(event, thread)
    if (!isThreadMutationLeaseCurrent(lease)) throw new Error("会话已变化")
    return patch
  })

  for (const apply of [false, true]) {
    ipc.handle(
      apply ? "turnFiles:rewind" : "turnFiles:preview",
      async (event, thread: unknown, turn: unknown) => {
        access(event, thread)
        if (!isId(turn)) throw new Error("无效的轮次")
        const lease = requireThreadMutationLease(thread)
        function writableRoot() {
          access(event, lease.threadId)
          const current = getThreadCore(lease.threadId)
          if (!matchesThreadIncarnation(current, lease.incarnation)) throw new Error("会话已变化")
          const meta = JSON.parse(current?.metadata || "{}") as Record<string, unknown> | null
          const workspace = meta?.workspacePath
          if (
            !meta ||
            busy(lease.threadId) ||
            getLocalThreadRunLease(lease.threadId) ||
            meta.remoteReadOnly ||
            meta.remoteState === "historical" ||
            meta.targetKind === "inbox" ||
            typeof workspace !== "string" ||
            !path.isAbsolute(workspace) ||
            workspace.includes("\0")
          ) {
            throw new Error("当前会话忙碌、只读或未绑定工作区")
          }
          return workspace
        }

        const root = writableRoot()
        const authorize = () => {
          if (writableRoot() !== root) throw new Error("工作区已切换")
        }
        const recovery = waitForTurnFileCaptureSidecars()
        if (recovery) {
          const ready = await recovery
          authorize()
          if (!ready) {
            if (apply) throw new Error(CAPTURE_RECOVERY_REASON)
            return {
              workspacePath: root,
              canApply: false,
              files: [{ path: INCOMPLETE_PATH, state: "blocked", reason: CAPTURE_RECOVERY_REASON }]
            } satisfies TurnRewindPreview
          }
        }
        if (!apply) {
          const result = await preview(
            loadFiles(thread, turn),
            root,
            hasIncompleteFiles(thread, turn)
          )
          authorize()
          return result
        }
        return withThreadMutationLeaseLock(lease, async (): Promise<TurnRewindResult> => {
          authorize()
          const rows = loadFiles(thread, turn)
          if (
            rows.length &&
            rows.every((r) => r.state === "reverted") &&
            !hasIncompleteFiles(thread, turn)
          )
            return { workspacePath: root, paths: [] }
          const release: (() => void)[] = []
          const gate = prepareGitPanelWrite("exclusive-panel", directory =>
            withHistoryEvidenceDisk(() => realpath(directory))
          )
          try {
            const targets = rows.filter(isTarget)
            const gitDirs = new Set(
              targets.flatMap((row) => {
                const gitDir = (JSON.parse(row.guard ?? "null") as FileGuard | null)?.gitDir
                return gitDir ? [gitDir] : []
              })
            )
            for (const gitDir of gitDirs)
              release.push(await gate.reserve(root, Promise.resolve(gitDir)))
            const paths = targets
              .filter((r) => safeRelativePath(r.path))
              .map((r) => path.join(root, r.path))
            await withWorkspaceFileWrites(
              root, paths, () => applyFiles(thread, turn, rows, root, authorize), withHistoryEvidenceDisk
            )
            const firstGuard = targets[0]?.guard
            const canonicalWorkspaceRoot = firstGuard ? parseFileGuard(firstGuard).identity[0] : undefined
            return {
              workspacePath: root,
              ...(canonicalWorkspaceRoot && canonicalWorkspaceRoot !== root ? { canonicalWorkspaceRoot } : {}),
              paths: targets.map((row) => row.path)
            }
          } finally {
            for (const unlock of release.reverse()) unlock()
            gate.dispose()
          }
        })
      }
    )
  }
}
