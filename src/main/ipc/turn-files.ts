import type { IpcMain, IpcMainInvokeEvent } from "electron"
import { execFile } from "node:child_process"
import { constants, realpath as fsRealpath } from "node:fs"
import { access, copyFile, link, lstat, open, readlink, realpath, rename, stat, unlink } from "node:fs/promises"
import path from "node:path"
import { createHash, randomUUID } from "node:crypto"
import { promisify } from "node:util"
import { getDb, getThreadCore } from "../db"
import { findToolFileResult, findToolFileTurn } from "../services/turn-file-tool-history"
import { isStreamedToolResultCopySql } from "../thread-message-hydration/tool-replay-evidence"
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
  CREATION_TOOL_PATCH_KEY,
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
  getArchivedToolFile,
  getCompactWriteTargets,
  getHistoricalReplacementCounts,
  getTurnPatch,
  retryHistoryWrite,
  setCompactEditCaptureEnabled,
  waitForTurnCaptures
} from "../services/turn-file-client"
import { waitForTurnFileCaptureSidecars } from "../services/turn-file-sidecars"
import {
  resolveTrustedToolFilePreviewSource,
  TRUSTED_TOOL_FILE_PREVIEW_SOURCE_TTL_MS
} from "../services/trusted-tool-file-preview"
import {
  openStableFileHandle,
  openStableWritableFileHandle,
  readStableFileHandleBounded,
  type StableFileHandle
} from "../services/stable-file-handle"
import { AsyncSemaphore } from "../agent/async-lock"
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
  MAX_COMPACT_WRITE_TARGETS,
  TURN_FILE_EDITORS,
  type TurnFileAction,
  type TurnFileItem,
  type TurnFileSummary,
  type TurnFileToolReview,
  type TurnFileToolReviewResult,
  type TurnRewindPreview,
  type TurnRewindResult
} from "../../shared/turn-file-changes"
import { INITIAL_NOTIFICATION_TRANSCRIPT_BOUNDARY_ID_PREFIX } from "../../shared/graph-transcript-boundary"
import { isSameGitWorkspacePath } from "../../shared/workspace-path"

const INCOMPLETE_PATH = "未完成记录的文件"
const INCOMPLETE_REASON = "本轮的文件记录不完整"
const CAPTURE_RECOVERY_REASON = "暂时无法验证文件记录"
const MAX_SAVE_COPY_BYTES = 50 * 1024 * 1024
const STATUS_FILES_PER_BATCH = 16
const STATUS_BATCH_PARALLELISM = 4
const copyFileMetadata = promisify(execFile)
const nativeRealpath = promisify(fsRealpath.native)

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

function currentToolReviewPath(root: string, relative: string, workspace: string | undefined): string | null {
  if (!workspace || path.relative(root, workspace) !== "") return null
  if (process.platform === "win32") {
    const rootSpelling = (value: string) => path.resolve(value).replace(/^[a-z]:/i, drive => drive.toLowerCase())
    // Native relative() folds directory case even when the workspace directory is case-sensitive.
    if (rootSpelling(root) !== rootSpelling(workspace)) return null
  }
  return path.join(root, relative)
}

function foldPathSpelling(relative: string): string {
  return relative.normalize("NFC").toLowerCase()
}

async function readWorkspacePathSpelling(
  workspace: string,
  physicalRoot: string,
  relative: string,
  { read }: TurnFileVerification,
  trustedAbsolutePath?: string
): Promise<string | undefined> {
  const absolute = await read(() => nativeRealpath(trustedAbsolutePath ?? path.join(workspace, relative)))
  const spelling = path.relative(physicalRoot, absolute).split(path.sep).join("/")
  if ((!trustedAbsolutePath && spelling === relative) || !safeRelativePath(spelling) ||
      foldPathSpelling(spelling) !== foldPathSpelling(relative)) return undefined

  if (trustedAbsolutePath) {
    // A case-sensitive sibling root may look relative to the record on Windows.
    if (path.join(physicalRoot, spelling) !== absolute) return undefined
    let entry = trustedAbsolutePath
    for (let depth = relative.split("/").length; depth > 0; depth--) {
      if ((await read(() => lstat(entry))).isSymbolicLink()) return undefined
      entry = path.dirname(entry)
    }
    return spelling
  }

  // A symlink can redirect the lookup to a different file with the same folded name.
  const actual = spelling.split("/")
  let entry = workspace
  for (const [index, part] of relative.split("/").entries()) {
    entry = path.join(entry, part)
    if (part !== actual[index] && (await read(() => lstat(entry))).isSymbolicLink()) return undefined
  }
  return spelling
}

function findToolFileOccurrence(thread: string, messageId: string, toolCallId: string) {
  const rows = getDb().exec(
    `SELECT target.ordinal, target.created_at, json_extract(call.value,'$.name')
     FROM thread_messages AS target
     CROSS JOIN json_each(CASE WHEN json_valid(target.tool_calls_json) THEN target.tool_calls_json ELSE '[]' END) AS call
     WHERE target.thread_id=? AND target.message_id=? AND target.role='assistant'
       AND CASE WHEN call.type='object' THEN json_extract(call.value,'$.id') END=? LIMIT 2`,
    [thread, messageId, toolCallId]
  )[0]?.values
  if (rows?.length === 2) return "ambiguous" as const
  if (!rows?.length) return undefined
  const [ordinal, createdAt, name] = rows[0]
  if (typeof ordinal !== "number" || (name !== "read_file" && name !== "write_file" && name !== "edit_file")) return undefined
  return { ordinal, createdAt, name }
}

function readSavedToolEditPatch(
  thread: string, turn: string, id: number, key: string
): TurnFileToolReview["editPatch"] {
  const preview = getDb().exec(
    `SELECT CASE WHEN json_valid(edit_patches) THEN json_extract(edit_patches,?) END
     FROM turn_file_changes WHERE thread=? AND turn=? AND id=? AND note='' AND result IS NOT NULL`,
    ["$." + JSON.stringify(key), thread, turn, id]
  )[0]?.values[0]?.[0]
  if (typeof preview !== "string" || Buffer.byteLength(preview) > MAX_IMAGE_BYTES) return
  try {
    const hunks: unknown = JSON.parse(preview)
    if (Array.isArray(hunks) && hunks.length && hunks.every(hunk =>
      hunk && Number.isSafeInteger(hunk.oldStart) && Number.isSafeInteger(hunk.newStart) &&
      hunk.oldStart >= 0 && hunk.newStart >= 0 &&
      Array.isArray(hunk.lines) && hunk.lines.every((line: unknown) => typeof line === "string")
    )) return hunks
  } catch {
    // A malformed optional preview does not prevent reviewing the turn.
  }
  return undefined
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
  const readDestination = () => lstat(destination, { bigint: true }).catch((error: NodeJS.ErrnoException) => {
    if (error.code !== "ENOENT") throw error
    return null
  })
  const originalDestination = await readDestination()
  const destinationFile = originalDestination?.isSymbolicLink()
    ? await stat(destination, { bigint: true }).catch((error: NodeJS.ErrnoException) => {
      if (error.code !== "ENOENT") throw error
      return null
    })
    : originalDestination
  if (path.relative(file.filePath, destination) === "" ||
      (destinationFile?.dev === file.identity.device && destinationFile.ino === file.identity.inode)) {
    throw new Error("请为副本选择其他位置")
  }

  const temporary = path.join(folder, `.${randomUUID()}.part`)
  const handle = await open(temporary, "wx", 0o600)
  try {
    try { await handle.writeFile(bytes) } finally { await handle.close() }
    if (originalDestination) {
      const current = await readDestination()
      if (!current || current.dev !== originalDestination.dev || current.ino !== originalDestination.ino ||
          current.birthtimeNs !== originalDestination.birthtimeNs || current.ctimeNs !== originalDestination.ctimeNs ||
          current.mtimeNs !== originalDestination.mtimeNs || current.size !== originalDestination.size) {
        throw new Error("目标位置的文件已变化，请重新选择保存位置")
      }
      authorize()
      await rename(temporary, destination)
    } else {
      authorize()
      try {
        await link(temporary, destination)
      } catch (error) {
        const code = (error as NodeJS.ErrnoException).code
        if (!code || !["EACCES", "EPERM", "EXDEV", "ENOSYS", "ENOTSUP", "EOPNOTSUPP", "EMLINK"].includes(code)) {
          throw error
        }
        // Some volumes support files but lack hard links. Keep exclusive creation there too.
        authorize()
        await copyFile(temporary, destination, constants.COPYFILE_EXCL)
      }
    }
    return true
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "EEXIST") {
      throw new Error("目标位置的文件已变化，请重新选择保存位置", { cause: error })
    }
    throw error
  } finally {
    await unlink(temporary).catch(() => undefined)
  }
}

function previewStatusMark(code: string): string | undefined {
  if (code === "??") return "U"
  if (code.includes("U") || code === "AA" || code === "DD") return "M"
  if (code.includes("D")) return "D"
  if (code.includes("A")) return "A"
  return /[MT]/.test(code) ? "M" : undefined
}

// A disconnected volume may outlive cancellation. Keep its in-flight file read
// under the same permit until the handle actually closes.
const lfsFileReads = new AsyncSemaphore(1)

async function matchesLfsPointer(workspace: string, relative: string, rawPointer: string, signal: AbortSignal) {
  const file = await openStableFileHandle(workspace, path.join(workspace, relative), { serialPathResolution: true })
  try {
    signal.throwIfAborted()
    const pointer = rawPointer.replace(/\r\n/g, "\n").trimEnd()
    // An extension's first digest identifies the original, untransformed bytes.
    const inputOid = /^ext-\d+-\S+ sha256:([a-f0-9]{64})$/m.exec(pointer)?.[1]
    const oid = inputOid ?? /^oid sha256:([a-f0-9]{64})$/m.exec(pointer)?.[1]
    const hash = createHash("sha256")
    if (file.size <= 1024) {
      const bytes = await readStableFileHandleBounded(file, 1024)
      if (bytes.equals(Buffer.from(rawPointer))) return true
      hash.update(bytes)
    } else {
      const size = /^size (\d+)$/m.exec(pointer)?.[1]
      if (!oid || (!inputOid && Number(size) !== file.size)) return false
      const buffer = Buffer.allocUnsafe(Math.min(file.size, 256 * 1024))
      for (let offset = 0; offset < file.size;) {
        signal.throwIfAborted()
        const length = Math.min(buffer.length, file.size - offset)
        const { bytesRead } = await file.handle.read(buffer, 0, length, offset)
        signal.throwIfAborted()
        if (!bytesRead) throw new Error("读取 LFS 状态时文件已变化")
        hash.update(buffer.subarray(0, bytesRead))
        offset += bytesRead
      }
      const stat = await file.handle.stat({ bigint: true })
      if (stat.mtimeNs !== file.identity.modifiedNs || stat.ctimeNs !== file.identity.changedNs || stat.size !== file.identity.size) {
        throw new Error("读取 LFS 状态时文件已变化")
      }
      await file.assertPathIdentity()
    }
    return hash.digest("hex") === oid
  } finally {
    await file.handle.close()
  }
}

type StatusGit = (args: string[], input?: string, encoding?: BufferEncoding) => Promise<string>

async function readWorkspaceLfsChanges(
  git: StatusGit, flags: string[], workspace: string, prefix: string, signal: AbortSignal, stopped: Promise<never>
) {
  const values: Record<string, string> = Object.create(null)
  let incomplete = false
  async function collect() {
    // diff-files may mmap a whole freshly checked-out LFS asset to verify its
    // cached timestamp. Read the index metadata instead and stream only candidates.
    const listing = await git([...flags, "ls-files", "--full-name", "--stage", "--debug", "-v", "-z", "--", ":(attr:filter=lfs)."])
    if (!listing) return
    const [gitDir, mode] = await Promise.all([
      git(["rev-parse", "--absolute-git-dir"]),
      git(["config", "--type=bool", "--default=true", "--get", "core.filemode"])
    ])
    const index = await lfsFileReads.run(() => stat(path.join(gitDir.replace(/\r?\n$/, ""), "index"), { bigint: true }), signal)
    const nanosecondsPerSecond = 1_000_000_000n
    const indexSecond = index.mtimeNs / nanosecondsPerSecond
    const indexHasSubseconds = index.mtimeNs % nanosecondsPerSecond !== 0n
    const candidates = new Map<string, string[]>()
    const directories = new Map<string, boolean>([[".", true]])
    async function isDirectory(dir: string): Promise<boolean> {
      const cached = directories.get(dir)
      if (cached !== undefined) return cached
      signal.throwIfAborted()
      const present = await isDirectory(path.posix.dirname(dir)) && await lstat(path.join(workspace, dir)).then(
        entry => entry.isDirectory(), (error: NodeJS.ErrnoException) => {
          if (error.code === "ENOENT" || error.code === "ENOTDIR") return false
          throw error
        }
      )
      directories.set(dir, present)
      return present
    }
    let symlinks: boolean | undefined
    const entry = /([A-Za-z?]) (\d+) ([a-f0-9]+) (\d)\t([^\0]+)\0  ctime: (\d+):(\d+)\n  mtime: (\d+):(\d+)\n  dev: \d+\tino: \d+\n  uid: \d+\tgid: \d+\n  size: (\d+)\tflags: ([a-f0-9]+)\n/y
    while (entry.lastIndex < listing.length) {
      const row = entry.exec(listing)
      if (!row) throw new Error("无法读取 Git 索引中的文件信息")
      const [, tag, oldMode, indexOid, stage, name, cs, cn, ms, mn, size, cacheFlags] = row
      const relative = name.slice(prefix.length)
      if (tag !== "H" || stage !== "0" || (!oldMode.startsWith("100") && oldMode !== "120000") ||
          !name.startsWith(prefix) || !isWorkspaceStatusPath(relative)) continue
      signal.throwIfAborted()
      try {
        const file = await lfsFileReads.run(async () => await isDirectory(path.posix.dirname(relative))
          ? lstat(path.join(workspace, relative), { bigint: true }) : null, signal)
        signal.throwIfAborted()
        if (!file || file.isDirectory()) { values[relative] = "D"; continue }
        if (oldMode === "120000") {
          let target: Buffer
          if (file.isSymbolicLink()) {
            target = await lfsFileReads.run(() => readlink(path.join(workspace, relative), { encoding: "buffer" }), signal)
          } else {
            symlinks ??= (await git(["config", "--type=bool", "--default=true", "--get", "core.symlinks"])).trim() === "true"
            // Git for Windows can check links out as short, ordinary text files.
            if (symlinks || !file.isFile() || file.size > 128n * 1024n) { values[relative] = "M"; continue }
            target = await lfsFileReads.run(async () => {
              const link = await openStableFileHandle(workspace, path.join(workspace, relative), { serialPathResolution: true })
              try { return await readStableFileHandleBounded(link, 128 * 1024) } finally { await link.handle.close() }
            }, signal)
          }
          const blob = createHash(indexOid.length === 64 ? "sha256" : "sha1")
          if (blob.update(`blob ${target.length}\0`).update(target).digest("hex") !== indexOid) values[relative] = "M"
          continue
        }
        if (!file.isFile() || (mode.trim() === "true" && Boolean(file.mode & 0o100n) !== (oldMode === "100755"))) {
          values[relative] = "M"
          continue
        }
        if (parseInt(cacheFlags, 16) & 0x20000000) { values[relative] = "A"; continue }
        const mtimeSecond = BigInt(ms)
        const mtime = mtimeSecond * nanosecondsPerSecond + BigInt(mn)
        const ctime = BigInt(cs) * nanosecondsPerSecond + BigInt(cn)
        // Use same-second ordering only when both sides expose subsecond times
        // on the same filesystem. Equal timestamps still need a content check.
        const precedesIndex = mtimeSecond < indexSecond || (indexHasSubseconds && file.dev === index.dev &&
          mn !== "0" && cn !== "0" && mtime < index.mtimeNs)
        // Git stores only 32 bits of size, reserving zero for empty or racy entries.
        const indexSize = BigInt.asUintN(32, file.size) || (file.size ? 0x80000000n : 0n)
        if (precedesIndex && file.mtimeNs === mtime && file.ctimeNs === ctime && indexSize === BigInt(size)) continue
        const paths = candidates.get(indexOid) ?? []
        paths.push(relative)
        candidates.set(indexOid, paths)
      } catch (error) {
        signal.throwIfAborted()
        if (["ENOENT", "ENOTDIR"].includes((error as NodeJS.ErrnoException).code ?? "")) values[relative] = "D"
        else incomplete = true
      }
    }
    if (!candidates.size) return

    // Never request the contents of an ordinary, potentially huge Git blob.
    const sizes = await git(["cat-file", "--batch-check=%(objectname) %(objectsize)"], [...candidates.keys()].join("\n") + "\n")
    const small = sizes.trimEnd().split("\n").filter(line => Number(line.split(" ")[1]) <= 1024)
      .map(line => line.split(" ")[0])
    if (small.length !== candidates.size) incomplete = true
    if (!small.length) return

    const batch = Buffer.from(await git(["cat-file", "--batch"], small.join("\n") + "\n", "latin1"), "latin1")
    let offset = 0
    for (const oid of small) {
      const end = batch.indexOf(10, offset)
      const [id, type, length] = batch.toString("ascii", offset, end).split(" ")
      if (end < offset || id !== oid || type !== "blob") throw new Error("无效的 Git LFS 指针")
      offset = end + 1
      const pointer = batch.toString("utf8", offset, offset + Number(length))
      offset += Number(length) + 1
      if (pointer && !/^version https:\/\/(?:git-lfs|hawser)\.github\.com\/spec\/v1\r?\n(?:ext-\d+-[^\s]+ sha256:[a-f0-9]{64}\r?\n)*oid sha256:[a-f0-9]{64}\r?\nsize \d+\s*$/.test(pointer)) {
        incomplete = true
        continue
      }
      for (const relative of candidates.get(oid)!) {
        signal.throwIfAborted()
        try {
          const matches = await lfsFileReads.run(
            () => matchesLfsPointer(workspace, relative, pointer, signal), signal
          )
          signal.throwIfAborted()
          if (!matches) values[relative] = "M"
        } catch {
          signal.throwIfAborted()
          incomplete = true
        }
      }
    }
  }
  try {
    await Promise.race([collect(), stopped])
  } catch {
    incomplete = true
  }
  return { values, incomplete }
}

async function readWorkspaceStatus(
  workspace: string,
  requestedPaths: string[] | "changes" | "lfs",
  controller = new AbortController()
) {
  const windows = process.platform === "win32"
  const paths = new Map([...new Set(Array.isArray(requestedPaths) ? requestedPaths : [])].map((input) => [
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
    LC_ALL: "C",
    GIT_OPTIONAL_LOCKS: "0",
    GIT_NO_LAZY_FETCH: "1",
    GIT_TERMINAL_PROMPT: "0",
    GIT_LITERAL_PATHSPECS: "0",
    GIT_GLOB_PATHSPECS: "0",
    GIT_NOGLOB_PATHSPECS: "0",
    GIT_ICASE_PATHSPECS: "0"
  }
  const expired = Promise.withResolvers<never>()
  const bulk = typeof requestedPaths === "string"
  const filterByteLimit = 2 * 1024 * 1024
  const abort = () => expired.reject(controller.signal.reason)
  controller.signal.addEventListener("abort", abort, { once: true })
  const deadline = setTimeout(() => controller.abort(new Error("读取文件 Git 状态超时")), bulk ? 8000 : 2000)
  deadline.unref()
  // Let Git enter the workspace after it starts. The main process need not
  // resolve a potentially disconnected volume or wait for a killed child to exit.
  const git = async (args: string[], input?: string, encoding?: BufferEncoding) => Promise.race([
    runGitProcessTree(["-C", workspace, ...args], {
      env,
      signal: controller.signal,
      input,
      encoding,
      timeout: bulk ? 7000 : 1000,
      maxBuffer: requestedPaths === "lfs" && args.includes("--debug") ? 8 * 1024 * 1024 : bulk ? filterByteLimit : 512 * 1024,
      operation: "读取文件 Git 状态"
    }),
    expired.promise
  ])
  let inWorktree = false
  try {
    // NUL-delimited status emits repository-relative paths even in a subdirectory.
    const scope = await git(["rev-parse", "--is-inside-work-tree", "--show-prefix"]).catch(error => {
      if (error.code === 128 && /not a git repository/i.test(error.message)) return ""
      throw error
    })
    if (!scope.startsWith("true\n") && !scope.startsWith("true\r\n")) return null
    inWorktree = true
    const prefix = scope.slice(scope.indexOf("\n") + 1).replace(windows ? /\r?\n$/ : /\n$/, "")
    const flags = ["-c", "core.fsmonitor=false", "-c", "core.preloadIndex=false"]
    const readStatus = (pathspecs: string[], untracked: "no" | "normal") =>
      git([...flags, "status", "--porcelain=v1", "-z", "--no-renames", `--untracked-files=${untracked}`,
        "--ignore-submodules=all", "--", ...pathspecs])
    const readStaged = (pathspecs: string[]) => git([...flags, "diff", "--cached", "--name-status", "-z",
      "--no-ext-diff", "--no-textconv", "--no-renames", "--no-relative", "--ignore-submodules=all", "--", ...pathspecs])
    const readUntracked = (pathspecs: string[]) =>
      git([...flags, "ls-files", "--others", "--exclude-standard", "--full-name", "-z", "--", ...pathspecs])
    if (requestedPaths === "lfs") {
      return await readWorkspaceLfsChanges(git, flags, workspace, prefix, controller.signal, expired.promise)
    }
    if (requestedPaths === "changes") {
      // Only working-tree comparisons can run a repository's clean driver.
      // The index and untracked filenames are safe to read for all paths.
      const [worktree, staged, untracked] = await Promise.all([
        readStatus([":(attr:!filter).", ":(attr:-filter).", ":(attr:filter)."], "no"),
        readStaged(["."]),
        readUntracked(["."])
      ])
      const changed = new Map<string, string>()
      let resultBytes = 0
      function record(name: string, mark: string | undefined) {
        if (!mark || !name.startsWith(prefix)) return
        const relative = name.slice(prefix.length)
        if (!changed.has(relative)) resultBytes += Buffer.byteLength(relative) + 4
        if (resultBytes > filterByteLimit) throw new Error("读取文件 Git 状态输出超过大小限制")
        changed.set(relative, mark)
      }
      let count = 0
      for (const [format, output] of [["staged", staged], ["worktree", worktree], ["untracked", untracked]]) {
        const fields = output.split("\0")
        for (let i = 0; i < fields.length - 1; i++) {
          const entry = fields[i]
          if (format === "staged") record(fields[++i], previewStatusMark(entry))
          else if (format === "worktree") record(entry.slice(3), previewStatusMark(entry.slice(0, 2)))
          else record(entry, "U")
          if (++count % 1024 === 0) {
            await new Promise<void>(resolve => setImmediate(resolve))
            controller.signal.throwIfAborted()
          }
        }
      }
      // Large objects are expensive to copy through Electron IPC and the context bridge.
      // Git paths cannot contain NUL, so each chunk can be decoded independently.
      const chunks: string[] = []
      let rows: string[] = []
      for (const [name, mark] of changed) {
        rows.push(mark + name + "\0")
        if (rows.length === 2048) {
          chunks.push(rows.join(""))
          rows = []
          await new Promise<void>(resolve => setImmediate(resolve))
          controller.signal.throwIfAborted()
        }
      }
      if (rows.length) chunks.push(rows.join(""))
      return chunks
    }
    if (!paths.size) return {}
    const attributes = (await git(
      ["check-attr", "-z", "--stdin", "filter"],
      [...files].join("\0") + "\0"
    )).split("\0")
    function windowsArgumentSize(arg: string): number {
      const quoting = /[\s"]/.test(arg) ? 2 + (arg.match(/[\\"]/g)?.length ?? 0) : 0
      return arg.length + quoting + 1
    }
    // Leave room for the executable, workspace and flags under the Windows command line cap.
    const argumentBudget = windows ? 31_000 - windowsArgumentSize(workspace) : 64 * 1024
    const argumentSize = (args: string[]) => args.reduce((total, arg) =>
      total + (windows ? windowsArgumentSize(arg) : Buffer.byteLength(arg) + 1), 0)
    const globLiteral = (relative: string) => relative.replace(/[\\*?[\]]/g, "\\$&")
    function literalFile(relative: string, predicate?: string): string[] {
      // Keep a file-shaped pathspec from matching a directory's descendants.
      return [
        predicate ? `:(literal,attr:${predicate})${relative}` : `:(literal)${relative}`,
        `:(glob,exclude)${globLiteral(relative)}/**`
      ]
    }
    function batches(groups: string[][], groupLimit: number): string[][] {
      const batches: string[][] = []
      let args: string[] = []
      let count = 0
      let size = 0
      for (const group of groups) {
        const bytes = argumentSize(group)
        if (count === groupLimit || (count > 0 && size + bytes > argumentBudget)) {
          batches.push(args)
          args = []
          count = 0
          size = 0
        }
        args.push(...group)
        count++
        size += bytes
      }
      if (args.length) batches.push(args)
      return batches
    }
    const ordinary: string[][] = []
    const named: string[][] = []
    for (let index = 0; index + 2 < attributes.length; index += 3) {
      const [relative, name, value] = attributes.slice(index, index + 3)
      if (name !== "filter" || !files.has(relative)) continue
      const predicate = value === "unspecified" ? "!filter"
        : value === "unset" ? "-filter" : value === "set" ? "filter" : undefined
      if (predicate) ordinary.push(literalFile(relative, predicate))
      else named.push(literalFile(relative))
    }
    const statuses = new Map<string, string>()
    async function addStatus(pathspecs: string[]) {
      // Keep the attribute check in Git's working-tree query, including after an attributes edit.
      const output = await readStatus(pathspecs, "normal").catch(() => "")
      for (const entry of output.split("\0")) {
        if (entry[2] !== " ") continue
        const status = previewStatusMark(entry.slice(0, 2))
        if (status) statuses.set(entry.slice(3), status)
      }
    }
    async function addOrdinaryStatuses() {
      const exact = batches(ordinary, STATUS_FILES_PER_BATCH)
      // Attribute pathspecs scan the index. Keep each Git command inside its own deadline
      // while allowing a few exact batches to make progress within the overall deadline.
      for (let i = 0; i < exact.length && !controller.signal.aborted; i += STATUS_BATCH_PARALLELISM) {
        await Promise.all(exact.slice(i, i + STATUS_BATCH_PARALLELISM).map(addStatus))
      }
    }
    async function addNamedStatuses() {
      // Index state and untracked names are available without invoking a named clean driver.
      for (const pathspecs of batches(named, MAX_TURN_FILES)) {
        if (controller.signal.aborted) break
        const [staged, untracked] = await Promise.all([
          readStaged(pathspecs).catch(() => ""),
          readUntracked(pathspecs).catch(() => "")
        ])
        const entries = staged.split("\0")
        for (let i = 0; i + 1 < entries.length; i += 2) {
          const mark = previewStatusMark(entries[i])
          if (mark) statuses.set(entries[i + 1], mark)
        }
        for (const name of untracked.split("\0")) if (name) statuses.set(name, "U")
      }
    }
    await Promise.all([addOrdinaryStatuses(), addNamedStatuses()])
    return Object.fromEntries([...paths].flatMap(([input, relative]) => {
      const gitPath = prefix + relative
      // Git for macOS can emit NFC for a file whose workspace spelling is decomposed.
      const status = statuses.get(gitPath) ??
        (process.platform === "darwin" ? statuses.get(gitPath.normalize("NFC")) : undefined)
      return status ? [[input, status]] : []
    }))
  } catch (error) {
    if (bulk) {
      controller.abort(error)
      throw error
    }
    return inWorktree ? {} : null
  } finally {
    clearTimeout(deadline)
    controller.signal.removeEventListener("abort", abort)
  }
}

function loadFiles(thread: string, turn: string): FileRow[] {
  const stmt = getDb().prepare(
    `SELECT id,path,root,guard,note,original,result,predecessor,state,recovery_path
     FROM turn_file_changes WHERE thread=? AND turn=? ORDER BY path`,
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
  stoppingRun?: (thread: string) => Promise<void> | undefined,
  waitForLiveToolResult?: (
    thread: string, messageId: string, toolCallId: string, savedOrdinal?: number, waitForStop?: boolean
  ) => Promise<void> | undefined,
  trustedRenderer?: (event: IpcMainInvokeEvent) => boolean
) {
  ipc.handle("turnFiles:setCompactEditCapture", (event, enabled: unknown) => {
    if (!trustedRenderer?.(event) || typeof enabled !== "boolean") {
      throw new Error("无法更改紧凑编辑留档设置")
    }
    setCompactEditCaptureEnabled(enabled)
  })

  function access(event: IpcMainInvokeEvent, thread: unknown): asserts thread is string {
    if (!isId(thread) || !authorized(event, thread)) throw new Error("无法访问此会话的文件历史")
  }

  ipc.handle("turnFiles:compactWriteTargets", async (event, thread: unknown, calls: unknown) => {
    access(event, thread)
    if (!Array.isArray(calls) || calls.length > MAX_COMPACT_WRITE_TARGETS ||
        ![...calls].every(call => Array.isArray(call) && call.length === 2 && isId(call[0]) &&
          typeof call[1] === "string" && call[1].length > 0 && call[1].length <= 1024 && !call[1].includes("\0"))) {
      throw new Error("无效的文件工具列表")
    }
    if (!calls.length) return []
    const lease = requireThreadMutationLease(thread)
    const paths = await getCompactWriteTargets(
      thread, calls, Date.now() - TRUSTED_TOOL_FILE_PREVIEW_SOURCE_TTL_MS
    )
    access(event, thread)
    return isThreadMutationLeaseCurrent(lease) ? paths : []
  })

  ipc.handle("turnFiles:reviewForTool", async (
    event, thread: unknown, messageId: unknown, toolCallId: unknown, includeEditPatch?: unknown
  ): Promise<TurnFileToolReviewResult> => {
    access(event, thread)
    if (!isId(messageId) || typeof toolCallId !== "string" || !toolCallId ||
        toolCallId.length > 1024 || toolCallId.includes("\0")) throw new Error("无效的工具调用")
    if (includeEditPatch !== undefined && includeEditPatch !== true) throw new Error("无效的差异选项")
    const lease = requireThreadMutationLease(thread)
    const db = getDb()
    let owner = findToolFileOccurrence(thread, messageId, toolCallId)
    if (owner === "ambiguous") return owner
    let localResult = owner && findToolFileResult(db, thread, messageId, toolCallId, owner.ordinal)
    // The normal transcript writer may still hold the exact live result for this request.
    const transcriptReady = localResult ? undefined : waitForLiveToolResult?.(
      thread, messageId, toolCallId, owner?.ordinal, owner?.name !== "read_file"
    )
    if (transcriptReady) {
      await transcriptReady
      access(event, thread)
      if (!isThreadMutationLeaseCurrent(lease)) return null
      owner = findToolFileOccurrence(thread, messageId, toolCallId)
      if (owner === "ambiguous") return owner
      localResult = owner && findToolFileResult(db, thread, messageId, toolCallId, owner.ordinal)
    }
    if (!owner) return null
    const isRead = owner.name === "read_file"
    const turn = isRead ? null : findToolFileTurn(db, thread, messageId, owner.ordinal)
    if (turn === undefined) return null
    const captures = turn && waitForTurnCaptures(thread, [turn])
    if (captures) await captures
    access(event, thread)
    if (!isThreadMutationLeaseCurrent(lease)) return null
    if (captures) localResult = findToolFileResult(db, thread, messageId, toolCallId, owner.ordinal)

    // Receipts are keyed by provider call ID. An ID reused in this thread must
    // not override the exact request path of a different durable occurrence.
    const results = db.exec(
      `SELECT message_id FROM thread_messages AS copy WHERE thread_id=? AND tool_call_id=? AND role='tool'
       AND NOT (${isStreamedToolResultCopySql})
       ORDER BY ordinal DESC,message_id DESC LIMIT 2`,
      [thread, toolCallId]
    )[0]?.values ?? []
    let trustedPath: string | undefined
    let editCaptureRange: readonly [number, number] | undefined
    if (results.length) {
      // A later call can be the only one with a persisted result. Its receipt
      // cannot identify an earlier exchange in the same or a previous turn.
      if (!localResult || localResult[0] === 1) return "ambiguous"
      const resultCreatedAt = localResult[1]
      const latestReusedCall = results.length > 1 && localResult[2] === results[0][0]
      if ((results.length === 1 || latestReusedCall) && typeof owner.createdAt === "number" && typeof resultCreatedAt === "number") {
        const receipt = resolveTrustedToolFilePreviewSource(thread, toolCallId, { cache: false })
        // The actual file is recorded between this request and result. A later
        // occurrence can own the only retained receipt when older results remain.
        if (receipt?.toolName === owner.name &&
            owner.createdAt <= receipt.updatedAt && receipt.updatedAt <= resultCreatedAt) {
          // Check other occurrences only for a candidate receipt, using two
          // covering indexes to avoid fetching their potentially large results.
          const overlappingResult = latestReusedCall && db.exec(
            `SELECT 1 FROM thread_messages AS calls INDEXED BY idx_thread_messages_tool_call_order
             CROSS JOIN thread_messages AS copy INDEXED BY idx_thread_messages_role_order
             WHERE calls.thread_id=? AND calls.tool_call_id=? AND calls.role='tool'
               AND copy.thread_id=calls.thread_id AND copy.role='tool'
               AND copy.ordinal=calls.ordinal AND copy.rowid=calls.rowid
               AND copy.message_id<>? AND (typeof(copy.created_at)<>'integer' OR copy.created_at>=?)
               AND NOT (${isStreamedToolResultCopySql})
             LIMIT 1`,
            [thread, toolCallId, results[0][0], owner.createdAt]
          )[0]?.values.length
          if (!overlappingResult) {
            trustedPath = receipt.filePath
            if (!isRead) editCaptureRange = [owner.createdAt, receipt.updatedAt]
          }
        }
      }
      // A capture can still identify the file after the live preview receipt expires.
      if (!trustedPath && turn &&
          typeof owner.createdAt === "number" && typeof resultCreatedAt === "number" &&
          typeof localResult[2] === "string" && typeof localResult[3] === "number") {
        const archived = await getArchivedToolFile(thread, turn, {
          messageId, toolCallId, name: owner.name, createdAt: owner.createdAt,
          resultCreatedAt, resultId: localResult[2], resultOrdinal: localResult[3]
        }).catch(() => undefined)
        access(event, thread)
        if (!isThreadMutationLeaseCurrent(lease)) return null
        if (archived) {
          const { id, relative, root, patchKey, netAdded, netRemoved, added, removed } = archived
          const archivedPath = path.join(root, relative)
          const editPatch = includeEditPatch ? readSavedToolEditPatch(thread, turn, id, patchKey) : undefined
          const hasEditPatch = includeEditPatch ? !!editPatch : !!db.exec(
            `SELECT 1 FROM turn_file_changes WHERE id=? AND thread=? AND turn=? AND note='' AND result IS NOT NULL
              AND CASE WHEN json_valid(edit_patches) THEN json_type(edit_patches,?)='array' END`,
            [id, thread, turn, "$." + JSON.stringify(patchKey)]
          )[0]?.values.length
          if (!hasEditPatch) return { archivedPath }
          const currentPath = currentToolReviewPath(root, relative, boundWorkspacePath(getThreadCore(thread)?.metadata))
          return {
            turn, file: { id, path: relative, currentPath, added: netAdded, removed: netRemoved },
            editCounts: { added, removed }, hasEditPatch: true,
            ...(!currentPath ? { archivedPath } : {}),
            ...(editPatch ? { editPatch } : {})
          }
        }
      }
    }
    const noReview = trustedPath ? { trustedPreviewPath: trustedPath } : results.length > 1 ? "ambiguous" : null
    // Hooks may redirect a successful write. A turn's snapshot at the requested path
    // can belong to another call, even if it is the only snapshot retained.
    if (!turn || !trustedPath) return noReview

    // Evidence is bounded by MAX_TURN_FILES and indexed by thread and turn. A
    // literal absolute match also works when this thread later binds a new root.
    const candidates = db.exec(
      `SELECT id,path,root,added,removed,note
       FROM turn_file_changes WHERE thread=? AND turn=? AND shell=0`,
      [thread, turn]
    )[0]?.values ?? []
    const windows = process.platform === "win32"
    const expectedPath = path.normalize(trustedPath)
    const reviewable = candidates.filter(candidate => candidate[5] === "")
    let row = reviewable.find(([, relative, root]) => {
      if (typeof relative !== "string" || !safeRelativePath(relative) ||
          typeof root !== "string" || !path.isAbsolute(root)) return false
      const recordedPath = path.join(root, relative)
      return windows ? recordedPath === expectedPath : isSameGitWorkspacePath(recordedPath, expectedPath)
    })
    if (!row && (windows || process.platform === "darwin")) {
      // Check possible aliases on disk: macOS and Windows both support case-sensitive directories.
      const aliases = reviewable.flatMap(candidate => {
        const [, relative, root] = candidate
        if (typeof relative !== "string" || !safeRelativePath(relative) ||
            typeof root !== "string" || !path.isAbsolute(root)) return []
        const lexical = path.relative(root, expectedPath).split(path.sep).join("/")
        const recorded = relative.split(path.sep).join("/")
        return safeRelativePath(lexical) && (windows
          ? foldPathSpelling(path.join(root, lexical)) === foldPathSpelling(expectedPath)
          : path.join(root, lexical) === expectedPath) &&
          foldPathSpelling(lexical) === foldPathSpelling(recorded)
          ? [{ candidate, root, lexical, recorded }] : []
      })
      if (aliases.length) {
        row = await verifyTurnFileReads(async verification => {
          const spellings = new Map<string, string | undefined>()
          for (const { candidate, root, lexical, recorded } of aliases) {
            if (!spellings.has(root)) {
              try {
                const physicalRoot = await verification.read(() => nativeRealpath(root))
                spellings.set(root, await readWorkspacePathSpelling(root, physicalRoot, lexical, verification, expectedPath))
              } catch {
                verification.signal.throwIfAborted()
                spellings.set(root, undefined)
              }
            }
            if (spellings.get(root) === recorded) return candidate
          }
          return undefined
        }).catch(() => undefined)
        access(event, thread)
        if (!isThreadMutationLeaseCurrent(lease)) return null
      }
    }
    if (!row) return noReview
    const [id, relative, root, storedAdded, storedRemoved] = row
    const capturedCounts = editCaptureRange
      ? db.exec(
          `SELECT event,json_extract(edit_counts,'$.added'),json_extract(edit_counts,'$.removed')
           FROM turn_file_capture_events
           WHERE thread=? AND turn=? AND state='recorded'
             AND CASE WHEN json_valid(edit_counts) THEN
               json_extract(edit_counts,'$.call')=? AND json_extract(edit_counts,'$.path')=?
               AND json_extract(edit_counts,'$.capturedAt') BETWEEN ? AND ?
             END
           LIMIT 2`,
          [thread, turn, toolCallId, relative, ...editCaptureRange]
        )[0]?.values
      : undefined
    const [editEvent, editAdded, editRemoved] = capturedCounts?.length === 1 ? capturedCounts[0] : []
    const editCounts = typeof editAdded === "number" && Number.isSafeInteger(editAdded) && editAdded >= 0 &&
      typeof editRemoved === "number" && Number.isSafeInteger(editRemoved) && editRemoved >= 0 &&
      editAdded + editRemoved > 0 ? { added: editAdded, removed: editRemoved } : undefined
    const patchKey = editCounts && typeof editEvent === "string"
      ? owner.name === "write_file" ? CREATION_TOOL_PATCH_KEY : editEvent
      : undefined
    const editPatch = includeEditPatch && patchKey
      ? readSavedToolEditPatch(thread, turn, Number(id), patchKey)
      : undefined
    if (owner.name === "edit_file" && !editPatch) {
      const saved = !includeEditPatch && patchKey && db.exec(
        `SELECT 1 FROM turn_file_changes WHERE id=? AND
           CASE WHEN json_valid(edit_patches) THEN json_type(edit_patches,?)='array' END`,
        [id, "$." + JSON.stringify(patchKey)]
      )[0]?.values.length
      if (!saved) {
        const byPath = new Map(db.exec(
          `SELECT CASE WHEN state='pending' THEN '' WHEN json_valid(edit_counts) THEN json_extract(edit_counts,'$.path') END AS file,
                  count(*) FROM turn_file_capture_events
           WHERE thread=? AND turn=? GROUP BY file`,
          [thread, turn]
        )[0]?.values.map(([file, count]) => [file, Number(count)] as const))
        // Each other file without a labelled capture accounts for at least one
        // unlabelled write. Any remaining writes could have touched this file.
        const otherFiles = candidates.filter(([, file]) => file !== "" && file !== relative && !byPath.has(file)).length
        const unknownWrites = byPath.get(null) ?? 0
        const possibleWrites = (byPath.get(relative) ?? 0) + unknownWrites - otherFiles
        if (unknownWrites < otherFiles || possibleWrites !== 1 || (!editCounts && byPath.has(relative)) ||
            byPath.has("") || candidates.some(([, file]) => file === "") ||
            fallbackIncompleteTurns(thread, [turn]).length > 0) {
          return editCounts ? { trustedPreviewPath: trustedPath, editCounts } : noReview
        }
      }
    }
    // SQLite materializes the BLOB to evaluate substr(). Inspect only the matched legacy file.
    const [legacyUtf16, needsCounts] = storedAdded === null
      ? db.exec(
          `SELECT substr(original,1,2) IN (x'FFFE',x'FEFF') OR substr(result,1,2) IN (x'FFFE',x'FEFF'),
            bytes>=? AND typeof(original)<>'null' AND typeof(result)<>'null'
           FROM turn_file_changes WHERE id=? AND thread=? AND turn=? AND path=? AND root=?
             AND added IS NULL AND note=''`,
          [MIN_BULK_DIFF_BYTES, id, thread, turn, relative, root]
        )[0]?.values[0] ?? []
      : []
    const recovered = needsCounts === 1
      ? await getHistoricalReplacementCounts(thread, turn, Number(id)).catch(() => undefined)
      : undefined
    access(event, thread)
    if (!isThreadMutationLeaseCurrent(lease)) return null
    const added = (storedAdded === null ? recovered?.[Number(id)]?.added : Number(storedAdded)) ?? null
    const removed = (storedRemoved === null ? recovered?.[Number(id)]?.removed : Number(storedRemoved)) ?? null
    if (!editPatch && !(owner.name === "write_file" && editCounts) && legacyUtf16 !== 1 &&
        (added === null || added + (removed ?? 0) === 0)) {
      return editCounts ? { trustedPreviewPath: trustedPath, editCounts } : noReview
    }
    const workspace = boundWorkspacePath(getThreadCore(thread)?.metadata)
    const currentPath = currentToolReviewPath(String(root), String(relative), workspace)
    return {
      turn,
      file: { id: Number(id), path: String(relative), currentPath, added, removed },
      ...(editCounts ? { editCounts } : {}),
      ...(editPatch ? { editPatch } : {}),
      ...(currentPath !== trustedPath ? { trustedPreviewPath: trustedPath } : {})
    }
  })

  ipc.handle("turnFiles:summaries", async (event, thread: unknown, messageIds: unknown, leadingMessageId?: unknown) => {
    access(event, thread)
    if (!Array.isArray(messageIds) || messageIds.length > 256 || !messageIds.every(isId))
      throw new Error("无效的轮次列表")
    if (leadingMessageId !== undefined && !isId(leadingMessageId)) throw new Error("无效的分页起始消息")
    if (!messageIds.length && leadingMessageId === undefined) return []
    // Stop clears renderer loading before the last tool has finished recording its write.
    const settlement = stoppingRun?.(thread)
    if (settlement) {
      await settlement
      access(event, thread)
    }
    const db = getDb()
    const requested = new Set<string>(messageIds)
    let leadingUserId: string | undefined
    if (leadingMessageId !== undefined) {
      const found = db.exec(
        `WITH preceding AS (
           SELECT prior.message_id, prior.ordinal, first.ordinal AS page_ordinal
           FROM thread_messages AS first
           JOIN thread_messages AS prior ON prior.thread_id=first.thread_id
           WHERE first.thread_id=? AND first.message_id=? AND first.role<>'user'
             AND prior.role='user' AND (prior.ordinal, prior.message_id)<(first.ordinal, first.message_id)
           ORDER BY prior.ordinal DESC, prior.message_id DESC LIMIT 1
         )
         SELECT message_id FROM preceding
         WHERE NOT EXISTS (
           SELECT 1 FROM thread_graph_transcript_boundaries AS boundary
           WHERE boundary.thread_id=? AND boundary.ordinal>preceding.ordinal
             AND boundary.ordinal<=preceding.page_ordinal AND boundary.graph_user_id GLOB ?
         )`,
        [thread, leadingMessageId, thread, `${INITIAL_NOTIFICATION_TRANSCRIPT_BOUNDARY_ID_PREFIX}*`]
      )[0]?.values[0]?.[0]
      if (typeof found === "string" && !requested.has(found)) {
        leadingUserId = found
        requested.add(found)
      }
    }
    if (!requested.size) return []
    const userIds = [...requested]
    const anchors = new Map<string, string>(userIds.map((id) => [id, id]))
    const guidePlaceholders = userIds.map(() => "?").join(",")
    const guidance = db.exec(
      `SELECT turn,last_guide FROM turn_file_guidance
       WHERE thread=? AND turn IN (${guidePlaceholders})
       UNION SELECT turn,last_guide FROM turn_file_guidance
       WHERE thread=? AND last_guide IN (${guidePlaceholders})`,
      [thread, ...userIds, thread, ...userIds]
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
        ...(anchorUserId === leadingUserId && { leadingMessageId }),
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

  const filterReads = new Map<string, AbortController>()
  ipc.handle("turnFiles:workspaceStatusPathSpellings", async (event, thread: unknown, paths: unknown) => {
    access(event, thread)
    if (!Array.isArray(paths) || paths.length > MAX_TURN_FILES || ![...paths].every(isWorkspaceStatusPath)) {
      throw new Error("无效的文件路径列表")
    }
    const row = getThreadCore(thread)
    const workspace = boundWorkspacePath(row?.metadata)
    if (!row || !workspace) return null
    const incarnation = captureThreadIncarnation(row)
    const spellings: Record<string, string> = Object.create(null)
    if (process.platform === "darwin" || process.platform === "win32") {
      await verifyTurnFileReads(async verification => {
        const root = await verification.read(() => nativeRealpath(workspace))
        for (const relative of new Set<string>(paths)) {
          try {
            const spelling = await readWorkspacePathSpelling(workspace, root, relative, verification)
            if (spelling) spellings[relative] = spelling
          } catch {
            verification.signal.throwIfAborted()
          }
        }
      })
    }
    access(event, thread)
    const current = getThreadCore(thread)
    return matchesThreadIncarnation(current, incarnation) && boundWorkspacePath(current?.metadata) === workspace
      ? spellings : null
  })
  ipc.handle("turnFiles:cancelStatusFilter", (event, thread: unknown, request: unknown) => {
    if (isId(thread) && isId(request)) filterReads.get(JSON.stringify([event.sender.id, thread, request]))?.abort()
  })
  ipc.handle("turnFiles:workspaceStatus", async (event, thread: unknown, paths: unknown, request?: unknown) => {
    access(event, thread)
    if (paths !== "changes" && paths !== "lfs" && (!Array.isArray(paths) || paths.length > MAX_TURN_FILES ||
      ![...paths].every(isWorkspaceStatusPath))) throw new Error("无效的文件路径列表")
    const row = getThreadCore(thread)
    const workspace = boundWorkspacePath(row?.metadata)
    if (!row || !workspace) return null
    const incarnation = captureThreadIncarnation(row)
    const key = isId(request) ? JSON.stringify([event.sender.id, thread, request]) : null
    const controller = new AbortController()
    const abort = () => controller.abort()
    if (key) {
      filterReads.get(key)?.abort()
      filterReads.set(key, controller)
      event.sender.once("destroyed", abort)
    }
    try {
      const statuses = await readWorkspaceStatus(workspace, paths, controller)
      access(event, thread)
      const current = getThreadCore(thread)
      return matchesThreadIncarnation(current, incarnation) && boundWorkspacePath(current?.metadata) === workspace
        ? statuses
        : null
    } finally {
      if (key) {
        event.sender.removeListener("destroyed", abort)
        if (filterReads.get(key) === controller) filterReads.delete(key)
      }
    }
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
