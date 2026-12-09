import { BrowserWindow, type IpcMain, type IpcMainInvokeEvent } from "electron"
import { randomUUID } from "crypto"
import { execFile, spawn } from "child_process"
import { constants } from "node:fs"
import {
  appendFile, chmod, copyFile, link, lstat, mkdir, open, readFile, readlink, realpath,
  rename, rm, stat, symlink, unlink, writeFile
} from "fs/promises"
import { createTemporaryDirectory } from "../utils/temporary-directory"
import * as path from "path"
import { promisify } from "util"
import { getThreadCore } from "../db"
import { mutateLatestThreadMetadata, parseThreadMetadata } from "../services/thread-metadata"
import { getOpenworkDir } from "../storage"
import { CMBDEVCLAW_INTERNAL_GIT_ENV } from "../services/git-hook-service"
import { withoutGitRepositoryOverrides } from "../services/git-environment"
import { getGitRootForPath, resolveGitOperationPath } from "../services/git-repository-discovery"
import { prepareGitPanelWrite, type GitPanelWritePreparation } from "../services/git-worktree-write-gate"
import type { GitCommitHistoryRecord } from "../../shared/git-commit-history"
import {
  getGitPanelFileOperationPaths,
  isGitPanelConflictXY,
  type GitPanelFileStatus
} from "../../shared/git-panel-change-metadata"
import type { GitPanelOperationOptions, GitPanelRejectOptions } from "../../shared/git-panel-repository"
import { openStableWritableFileHandle } from "../services/stable-file-handle"
import { captureThreadIncarnation, matchesThreadIncarnation } from "../services/thread-incarnation"
import { findSelectedCaseRenameSources } from "./git-panel-case-rename"
import { readGitPanelRevision, workspacePanelRevision } from "./git-panel-revision"

const execFileAsync = promisify(execFile)
const GIT_COMMIT_HISTORY_LIMIT_PER_PROJECT = 80
const MAX_COMMIT_HISTORY_TEXT_CHARS = 4000
const GIT_PANEL_HISTORY_FILE_NAME = "git-panel-commit-history.json"
const GIT_EXEC_MAX_BUFFER_BYTES = 20 * 1024 * 1024
const GIT_PANEL_REJECT_PATHSPEC_CHUNK_MAX_CHARS = 24_000
const GIT_PANEL_REJECT_PATHSPEC_CHUNK_MAX_COUNT = 100
const GIT_PANEL_REJECT_FS_CONCURRENCY = 8
const SKIPPED_DIR_SCAN_TIMEOUT_MS = 5_000

const GIT_BASE_ENV: NodeJS.ProcessEnv = {
  ...withoutGitRepositoryOverrides(process.env, "workspace"),
  GIT_OPTIONAL_LOCKS: "0",
  GIT_LFS_SKIP_SMUDGE: "1",
  GIT_TERMINAL_PROMPT: "0",
  [CMBDEVCLAW_INTERNAL_GIT_ENV]: "1"
}
const GIT_SPAWN_OPTIONS = { windowsHide: true } as const

type GitCommitHistoryByProject = Record<string, GitCommitHistoryRecord[]>
interface GitPanelChangedFile {
  path: string
  previousPath?: string
  status: GitPanelFileStatus
  xy: string
}

interface ExecFileError extends Error {
  code?: number | string
  stderr?: string | Buffer
  stdout?: string | Buffer
}

interface GitCommitHistoryInput {
  workspacePath: string
  branch?: string | null
  commitSha?: string
  fullMessage: string
}

let historyMutationQueue: Promise<void> = Promise.resolve()

function enqueueHistoryMutation<T>(task: () => Promise<T>): Promise<T> {
  const next = historyMutationQueue.then(task, task)
  historyMutationQueue = next.then(
    () => undefined,
    () => undefined
  )
  return next
}

function getHistoryFilePath(): string {
  return path.join(getOpenworkDir(), GIT_PANEL_HISTORY_FILE_NAME)
}

function normalizeTrackedPath(input: string): string {
  const value = String(input ?? "")
  if (!value.trim()) return ""
  const quoted = value.trim().match(/^"(.*)"$/)
  return (quoted ? quoted[1] : value).replace(/\\/g, "/")
}

function normalizeGitRelativePath(input: string): string {
  const value = String(input ?? "")
  if (!value.trim()) return ""
  const quoted = value.trim().match(/^"(.*)"$/)
  return (quoted ? quoted[1] : value)
    .replace(/\\/g, "/")
    .replace(/^\.\/+/, "")
    .replace(/^\/+/, "")
    .replace(/\/+$/, "")
}

function normalizeGitignoreEntry(input: string, kind: "file" | "directory"): string {
  const normalized = normalizeGitRelativePath(input)
  if (!normalized) throw new Error("请选择要忽略的文件或文件夹")
  if (normalized.includes("\0") || normalized.includes("\n") || normalized.includes("\r")) {
    throw new Error("忽略路径包含非法字符")
  }
  if (normalized === "." || normalized === ".." || normalized.startsWith("../")) {
    throw new Error("忽略路径不能指向仓库外")
  }
  const safePath = path.posix.normalize(normalized)
  if (!safePath || safePath === "." || safePath === ".." || safePath.startsWith("../")) {
    throw new Error("忽略路径不能指向仓库外")
  }
  return kind === "directory" ? `${safePath.replace(/\/+$/, "")}/` : safePath
}

export async function collectSkippedUntrackedGitPanelDirs(
  worktreePath: string,
  dirs: readonly string[],
  options?: { silent?: boolean }
): Promise<string[]> {
  const candidates = await Promise.all(
    dirs.map(async (dir) => {
      const normalizedDir = normalizeGitRelativePath(dir)
      if (!normalizedDir) return null
      try {
        const stats = await stat(path.join(worktreePath, normalizedDir))
        return stats.isDirectory() ? normalizedDir : null
      } catch (error) {
        if ((error as NodeJS.ErrnoException)?.code === "ENOENT") return null
        throw error
      }
    })
  )
  const candidateDirs = candidates.filter((dir): dir is string => Boolean(dir))
  if (candidateDirs.length === 0) return []

  return collectSkippedUntrackedGitPanelDirsFromGit(worktreePath, candidateDirs, {
    silent: Boolean(options?.silent)
  })
}

async function collectSkippedUntrackedGitPanelDirsFromGit(
  worktreePath: string,
  candidateDirs: readonly string[],
  options?: { silent?: boolean }
): Promise<string[]> {
  const args = [
    "-C",
    worktreePath,
    "-c",
    "core.quotepath=false",
    "ls-files",
    "--others",
    "--exclude-standard",
    "--full-name",
    "-z",
    "--",
    ...candidateDirs.map((dir) => `${dir}/`)
  ]
  const command = formatGitCommand(worktreePath, args.slice(2))
  if (!options?.silent) console.log(`[GitPanel][exec] ${command}`)

  return new Promise((resolve, reject) => {
    let settled = false
    let remainder = ""
    const stderrChunks: Buffer[] = []
    const skipped = new Set<string>()
    const orderedDirs = [...candidateDirs].sort((a, b) => b.length - a.length)
    const child = spawn("git", args, {
      env: GIT_BASE_ENV,
      stdio: ["ignore", "pipe", "pipe"],
      ...GIT_SPAWN_OPTIONS
    })

    const finish = (error: Error | null): void => {
      if (settled) return
      settled = true
      clearTimeout(timeout)
      if (error) {
        reject(error)
        return
      }
      if (!options?.silent) console.log(`[GitPanel][exec][ok] ${command}`)
      resolve(candidateDirs.filter((dir) => skipped.has(dir)))
    }

    const recordPath = (rawPath: string): void => {
      const normalizedPath = normalizeGitRelativePath(rawPath)
      if (!normalizedPath) return
      const matched = orderedDirs.find(
        (dir) => normalizedPath === dir || normalizedPath.startsWith(`${dir}/`)
      )
      if (matched) skipped.add(matched)
    }

    const timeout = setTimeout(() => {
      child.kill("SIGKILL")
      finish(new Error(`git skipped-dir scan timed out after ${SKIPPED_DIR_SCAN_TIMEOUT_MS}ms`))
    }, SKIPPED_DIR_SCAN_TIMEOUT_MS)

    child.stdout.on("data", (chunk: Buffer) => {
      remainder += chunk.toString("utf8")
      const parts = remainder.split("\0")
      remainder = parts.pop() ?? ""
      for (const part of parts) recordPath(part)
    })
    child.stderr.on("data", (chunk: Buffer) => stderrChunks.push(chunk))
    child.on("error", (error) => finish(error))
    child.on("close", (code) => {
      if (remainder) recordPath(remainder)
      if (code === 0) {
        finish(null)
        return
      }
      const stderr = Buffer.concat(stderrChunks).toString("utf8").trim()
      const error = new Error(
        stderr || `git skipped-dir scan exited with code ${code ?? "unknown"}`
      ) as ExecFileError
      error.code = code ?? undefined
      error.stderr = stderr
      finish(error)
    })
  })
}

function toPosixRelative(input: string): string {
  return normalizeGitRelativePath(input)
}

function isAbsoluteLikePath(input: string): boolean {
  return path.isAbsolute(input) || /^[a-zA-Z]:[\\/]/.test(input)
}

function resolveWorktreeRelativeCandidate(worktreePath: string, rawPath: string): string | null {
  const trimmed = normalizeTrackedPath(rawPath)
  if (!trimmed) return null

  const worktreeAbs = path.resolve(worktreePath)
  const candidateAbs = isAbsoluteLikePath(trimmed)
    ? path.resolve(trimmed)
    : path.resolve(worktreeAbs, trimmed)
  const rel = path.relative(worktreeAbs, candidateAbs)
  if (
    !rel ||
    rel === ".." ||
    rel.startsWith("../") ||
    rel.startsWith("..\\") ||
    path.isAbsolute(rel)
  ) {
    return null
  }

  const normalized = toPosixRelative(rel)
  if (!normalized || normalized === ".." || normalized.startsWith("../")) {
    return null
  }
  return normalized
}

function toWorktreeRelativePath(worktreePath: string, rawPath: string): string[] {
  const result = new Set<string>()
  const trimmed = normalizeTrackedPath(rawPath)
  if (!trimmed) return []
  const worktreeAbs = path.resolve(worktreePath)

  if (!isAbsoluteLikePath(trimmed)) {
    const direct = resolveWorktreeRelativeCandidate(worktreeAbs, trimmed)
    if (direct) result.add(direct)
  }

  const candidateAbs = isAbsoluteLikePath(trimmed)
    ? path.resolve(trimmed)
    : path.resolve(worktreeAbs, trimmed)
  const absoluteCandidate = resolveWorktreeRelativeCandidate(worktreeAbs, candidateAbs)
  if (absoluteCandidate) result.add(absoluteCandidate)

  return Array.from(result).filter(Boolean)
}

function worktreeBasenamePrefixedPathToRelativePath(
  worktreePath: string,
  rawPath: string
): string | null {
  const normalized = normalizeGitRelativePath(rawPath)
  if (!normalized || isAbsoluteLikePath(rawPath)) return null

  const worktreeName = normalizeGitRelativePath(path.basename(path.resolve(worktreePath)))
  if (!worktreeName || worktreeName === ".") return null

  const normalizedKey = process.platform === "win32" ? normalized.toLowerCase() : normalized
  const worktreeNameKey = process.platform === "win32" ? worktreeName.toLowerCase() : worktreeName
  if (normalizedKey === worktreeNameKey) return "."
  if (!normalizedKey.startsWith(`${worktreeNameKey}/`)) return null

  const stripped = normalized.slice(worktreeName.length + 1)
  return resolveWorktreeRelativeCandidate(worktreePath, stripped)
}

function metadataPathToWorktreeRelativePaths(
  workspacePath: string,
  worktreePath: string,
  rawPath: string
): string[] {
  const normalized = normalizeTrackedPath(rawPath)
  if (!normalized) return []
  const workspaceAbs = path.resolve(workspacePath)
  const worktreeAbs = path.resolve(worktreePath)
  const candidates = new Set<string>()

  const workspaceCandidate = isAbsoluteLikePath(normalized)
    ? path.resolve(normalized)
    : path.resolve(workspaceAbs, normalized)
  for (const rel of toWorktreeRelativePath(worktreeAbs, workspaceCandidate)) {
    candidates.add(rel)
  }

  const basenamePrefixedCandidate = worktreeBasenamePrefixedPathToRelativePath(
    worktreeAbs,
    normalized
  )
  if (basenamePrefixedCandidate) {
    candidates.add(basenamePrefixedCandidate)
  }

  if (workspaceAbs === worktreeAbs && !isAbsoluteLikePath(normalized)) {
    for (const rel of toWorktreeRelativePath(worktreeAbs, normalized)) {
      candidates.add(rel)
    }
  }

  return Array.from(candidates)
}

function pickBestWorktreeRelativePath(worktreePath: string, candidates: string[]): string | null {
  for (const candidate of candidates) {
    const safe = resolveWorktreeRelativeCandidate(worktreePath, candidate)
    if (safe) return safe
  }
  return null
}

function explicitPathToWorktreeRelativePath(
  workspacePath: string,
  worktreePath: string,
  rawPath: string
): string | null {
  const basenamePrefixedCandidate = pickBestWorktreeRelativePath(
    worktreePath,
    [worktreeBasenamePrefixedPathToRelativePath(worktreePath, rawPath)].filter(
      (candidate): candidate is string => Boolean(candidate)
    )
  )
  const directCandidate = pickBestWorktreeRelativePath(
    worktreePath,
    toWorktreeRelativePath(worktreePath, rawPath)
  )
  const workspaceRelativeCandidate = pickBestWorktreeRelativePath(
    worktreePath,
    metadataPathToWorktreeRelativePaths(workspacePath, worktreePath, rawPath)
  )

  if (path.resolve(workspacePath) !== path.resolve(worktreePath)) {
    return workspaceRelativeCandidate ?? basenamePrefixedCandidate ?? directCandidate
  }
  return directCandidate ?? workspaceRelativeCandidate ?? basenamePrefixedCandidate
}

function getBasenameFallbackPath(
  worktreePath: string,
  rawPath: string,
  primaryPath: string
): string | null {
  const fallbackPath = worktreeBasenamePrefixedPathToRelativePath(worktreePath, rawPath)
  if (
    !fallbackPath ||
    normalizeGitRelativePath(fallbackPath) === normalizeGitRelativePath(primaryPath)
  ) {
    return null
  }
  return fallbackPath
}

function getWorkspaceRelativePathForWorktreeFile(
  workspacePath: string,
  worktreePath: string,
  relPath: string
): string {
  const normalizedRel = normalizeGitRelativePath(relPath)
  const worktreePrefix = normalizeGitRelativePath(
    path.relative(path.resolve(workspacePath), path.resolve(worktreePath))
  )
  if (!worktreePrefix || worktreePrefix === ".") return normalizedRel
  return normalizeGitRelativePath(path.join(worktreePrefix, normalizedRel))
}

function gitRootRelativePathToWorktreeRelativePath(
  gitRoot: string,
  worktreePath: string,
  relPath: string
): string | null {
  const normalized = normalizeGitRelativePath(relPath)
  if (!normalized || normalized === ".") return normalized || null
  const absPath = path.resolve(gitRoot, normalized)
  const relativeToWorktree = path.relative(path.resolve(worktreePath), absPath)
  if (
    !relativeToWorktree ||
    relativeToWorktree === ".." ||
    relativeToWorktree.startsWith("../") ||
    relativeToWorktree.startsWith("..\\") ||
    path.isAbsolute(relativeToWorktree)
  ) {
    return null
  }
  return normalizeGitRelativePath(relativeToWorktree)
}

function isMetadataPathInTargetSet(
  workspacePath: string,
  worktreePath: string,
  rawPath: string,
  targetPathSet: Set<string>
): boolean {
  return metadataPathToWorktreeRelativePaths(workspacePath, worktreePath, rawPath).some((relPath) =>
    targetPathSet.has(normalizeGitRelativePath(relPath))
  )
}

function cleanupRejectedFileMetadata(
  metadata: Record<string, unknown>,
  workspacePath: string,
  worktreePath: string,
  targetPaths: string[]
): void {
  const targetPathSet = new Set(targetPaths.map(normalizeGitRelativePath).filter(Boolean))
  if (targetPathSet.size === 0) return

  const rawModifiedFiles = Array.isArray(metadata.llmModifiedFiles) ? metadata.llmModifiedFiles : []
  metadata.llmModifiedFiles = rawModifiedFiles.filter(
    (item) =>
      typeof item === "string" &&
      !isMetadataPathInTargetSet(workspacePath, worktreePath, item, targetPathSet)
  )

  const rawHistory = metadata.llmFileHistory
  if (rawHistory && typeof rawHistory === "object" && !Array.isArray(rawHistory)) {
    const nextHistory: Record<string, unknown> = {}
    for (const [key, value] of Object.entries(rawHistory as Record<string, unknown>)) {
      if (!isMetadataPathInTargetSet(workspacePath, worktreePath, key, targetPathSet)) {
        nextHistory[key] = value
      }
    }
    metadata.llmFileHistory = nextHistory
  }

  const rawRevertedFiles = Array.isArray(metadata.llmRecentlyRevertedFiles)
    ? metadata.llmRecentlyRevertedFiles
    : []
  const nextReverted = new Set(
    rawRevertedFiles.filter(
      (item): item is string =>
        typeof item === "string" &&
        !isMetadataPathInTargetSet(workspacePath, worktreePath, item, targetPathSet)
    )
  )
  for (const relPath of targetPathSet) {
    nextReverted.add(getWorkspaceRelativePathForWorktreeFile(workspacePath, worktreePath, relPath))
  }
  metadata.llmRecentlyRevertedFiles = Array.from(nextReverted)
}

function getExecErrorText(error: unknown): string {
  if (!(error instanceof Error)) return String(error || "")
  const execError = error as ExecFileError
  const stderr =
    typeof execError.stderr === "string"
      ? execError.stderr
      : execError.stderr
        ? execError.stderr.toString("utf-8")
        : ""
  const stdout =
    typeof execError.stdout === "string"
      ? execError.stdout
      : execError.stdout
        ? execError.stdout.toString("utf-8")
        : ""
  return [stderr, stdout, execError.message].filter(Boolean).join("\n").trim()
}

function isDubiousOwnershipError(error: unknown): boolean {
  return getExecErrorText(error).toLowerCase().includes("detected dubious ownership")
}

function quoteArg(value: string): string {
  if (/^[A-Za-z0-9_./:-]+$/.test(value)) return value
  return `"${value.replace(/"/g, '\\"')}"`
}

function formatGitCommand(worktreePath: string, args: string[]): string {
  return `git -C ${quoteArg(worktreePath)} ${args.map((arg) => quoteArg(arg)).join(" ")}`
}

async function addSafeDirectory(worktreePath: string): Promise<void> {
  const command = `git config --global --add safe.directory ${quoteArg(worktreePath)}`
  console.log(`[GitPanel][exec] ${command}`)
  try {
    await execFileAsync("git", ["config", "--global", "--add", "safe.directory", worktreePath], {
      ...GIT_SPAWN_OPTIONS
    })
    console.log(`[GitPanel][exec][ok] ${command}`)
  } catch (error) {
    console.error(`[GitPanel][exec][fail] ${command}\n${getExecErrorText(error)}`)
    throw error
  }
}

async function runGit(
  worktreePath: string,
  args: string[],
  options?: { silent?: boolean; timeoutMs?: number; maxBufferBytes?: number; indexFile?: string }
): Promise<string> {
  const maxBufferBytes = options?.maxBufferBytes ?? GIT_EXEC_MAX_BUFFER_BYTES
  const baseArgs = ["-C", worktreePath, ...args]
  const env = options?.indexFile ? { ...GIT_BASE_ENV, GIT_INDEX_FILE: options.indexFile } : GIT_BASE_ENV
  const command = formatGitCommand(worktreePath, args)
  console.log(`[GitPanel][exec] ${command}`)
  try {
    const { stdout } = await execFileAsync("git", baseArgs, {
      env,
      timeout: options?.timeoutMs,
      maxBuffer: maxBufferBytes,
      ...GIT_SPAWN_OPTIONS
    })
    console.log(`[GitPanel][exec][ok] ${command}`)
    return stdout
  } catch (error) {
    if (!isDubiousOwnershipError(error)) {
      console.error(`[GitPanel][exec][fail] ${command}\n${getExecErrorText(error)}`)
      throw error
    }
    console.warn(`[GitPanel][exec][retry-safe-directory] ${command}`)
    await addSafeDirectory(worktreePath)
    const { stdout } = await execFileAsync("git", baseArgs, {
      env,
      timeout: options?.timeoutMs,
      maxBuffer: maxBufferBytes,
      ...GIT_SPAWN_OPTIONS
    })
    console.log(`[GitPanel][exec][ok-after-retry] ${command}`)
    return stdout
  }
}

function reserveGitPanelWrite(
  worktreePath: string,
  preparation: GitPanelWritePreparation
): Promise<() => void> {
  return preparation.reserve(
    worktreePath,
    runGit(worktreePath, ["rev-parse", "--git-dir"], { silent: true, timeoutMs: 10_000 })
  )
}

function isRenameOrCopyStatus(status: string): boolean {
  const x = status[0]
  const y = status[1]
  return x === "R" || x === "C" || y === "R" || y === "C"
}

function getGitPanelFileStatus(status: string): GitPanelFileStatus {
  const x = status[0] || " "
  const y = status[1] || " "
  if (x === "?" && y === "?") return "untracked"
  if (x === "R" || y === "R") return "renamed"
  if (x === "C" || y === "C") return "copied"
  if (x === "D" || y === "D") return "deleted"
  if (x === "A" || y === "A") return "added"
  return "modified"
}

function decodeGitQuotedPath(rawPath: string): string {
  const quoted = rawPath.startsWith('"') && rawPath.endsWith('"')
  if (!quoted) return rawPath
  const source = rawPath.slice(1, -1)
  const bytes: number[] = []

  for (let i = 0; i < source.length; i++) {
    const ch = source[i]
    if (ch !== "\\") {
      const chunk = Buffer.from(ch, "utf8")
      for (const byte of chunk) bytes.push(byte)
      continue
    }

    if (i + 1 >= source.length) {
      bytes.push("\\".charCodeAt(0))
      break
    }
    const next = source[++i]
    if (next === "\\" || next === '"') {
      bytes.push(next.charCodeAt(0))
      continue
    }
    if (next >= "0" && next <= "7") {
      let octal = next
      while (
        i + 1 < source.length &&
        octal.length < 3 &&
        source[i + 1] >= "0" &&
        source[i + 1] <= "7"
      ) {
        octal += source[++i]
      }
      bytes.push(Number.parseInt(octal, 8))
      continue
    }

    const escaped = next === "n" ? "\n" : next === "r" ? "\r" : next === "t" ? "\t" : next
    const chunk = Buffer.from(escaped, "utf8")
    for (const byte of chunk) bytes.push(byte)
  }

  return Buffer.from(bytes).toString("utf8")
}

function parsePorcelainPathEntries(output: string): GitPanelChangedFile[] {
  if (output.includes("\0")) {
    const entries = output.split("\0").filter(Boolean)
    const files: GitPanelChangedFile[] = []
    for (let i = 0; i < entries.length; i++) {
      const entry = entries[i]
      if (entry.length < 4) continue
      const status = entry.slice(0, 2)
      const rawPath = entry.slice(3)
      if (!rawPath) continue
      const fileStatus = getGitPanelFileStatus(status)
      if (isRenameOrCopyStatus(status) && i + 1 < entries.length) {
        files.push({
          path: normalizeGitRelativePath(rawPath),
          previousPath: normalizeGitRelativePath(entries[i + 1] || ""),
          xy: status,
          status: fileStatus
        })
        i += 1
      } else {
        files.push({ path: normalizeGitRelativePath(rawPath), xy: status, status: fileStatus })
      }
    }
    return files
  }

  return output
    .split("\n")
    .map((line) => line.trimEnd())
    .filter(Boolean)
    .flatMap((line): GitPanelChangedFile[] => {
      if (line.length < 4) return []
      const status = line.slice(0, 2)
      let rawPath = line.slice(3).replace(/\r$/, "")
      if (!rawPath) return []
      let previousPath: string | undefined
      if (isRenameOrCopyStatus(status) && rawPath.includes(" -> ")) {
        const parts = rawPath.split(" -> ")
        previousPath = decodeGitQuotedPath(parts.slice(0, -1).join(" -> "))
        rawPath = parts[parts.length - 1] || rawPath
      }
      rawPath = decodeGitQuotedPath(rawPath)
      return [
        {
          path: normalizeGitRelativePath(rawPath),
          previousPath: previousPath ? normalizeGitRelativePath(previousPath) : undefined,
          xy: status,
          status: getGitPanelFileStatus(status)
        }
      ]
    })
}

function normalizeGitPathspecList(pathspecs: string[]): string[] {
  return Array.from(new Set(pathspecs.map(normalizeGitRelativePath).filter(Boolean)))
}

function chunkGitPathspecs(baseArgs: string[], pathspecs: string[]): string[][] {
  const chunks: string[][] = []
  let current: string[] = []
  let currentChars = baseArgs.join(" ").length

  for (const pathspec of pathspecs) {
    const nextChars = pathspec.length + 3
    if (
      current.length > 0 &&
      (current.length >= GIT_PANEL_REJECT_PATHSPEC_CHUNK_MAX_COUNT ||
        currentChars + nextChars > GIT_PANEL_REJECT_PATHSPEC_CHUNK_MAX_CHARS)
    ) {
      chunks.push(current)
      current = []
      currentChars = baseArgs.join(" ").length
    }
    current.push(pathspec)
    currentChars += nextChars
  }

  if (current.length > 0) chunks.push(current)
  return chunks
}

type CheckRejectTarget = () => Promise<unknown>

async function runGitWithChunkedLiteralPathspecs(
  worktreePath: string,
  args: string[],
  pathspecs: string[],
  options?: { silent?: boolean; timeoutMs?: number; maxBufferBytes?: number; beforeWrite?: CheckRejectTarget }
): Promise<string[]> {
  const normalizedPathspecs = normalizeGitPathspecList(pathspecs)
  const results: string[] = []
  for (const chunk of chunkGitPathspecs(args, normalizedPathspecs)) {
    await options?.beforeWrite?.()
    results.push(
      await runGit(worktreePath, ["--literal-pathspecs", ...args, "--", ...chunk], options)
    )
  }
  return results
}

async function runStatusPorcelainForPathspecs(
  worktreePath: string,
  pathspecs: string[]
): Promise<GitPanelChangedFile[]> {
  const paths = normalizeGitPathspecList(pathspecs)
  if (paths.length === 0) return []
  const outputs: string[] = []
  const baseArgs = [
    "-c",
    "core.quotepath=false",
    "--literal-pathspecs",
    "status",
    "--porcelain",
    "--untracked-files=all",
    "-z"
  ]
  const batches = chunkGitPathspecs([...baseArgs, "--no-renames"], paths)
  // Git can pair identical blobs differently for each pathspec subset. Use
  // per-path index states in batches and let one repository scan identify pairs.
  const renameFlags = batches.length > 1 ? ["--no-renames"] : []

  try {
    for (const chunk of batches) {
      outputs.push(
        await runGit(worktreePath, [...baseArgs, ...renameFlags, "--", ...chunk], {
          silent: true,
          timeoutMs: 15_000
        })
      )
    }
  } catch {
    const fallbackArgs = [
      "-c",
      "core.quotepath=false",
      "--literal-pathspecs",
      "status",
      "--porcelain",
      "--untracked-files=all"
    ]
    outputs.length = 0
    for (const chunk of batches) {
      outputs.push(
        await runGit(worktreePath, [...fallbackArgs, ...renameFlags, "--", ...chunk], {
          silent: true,
          timeoutMs: 15_000
        })
      )
    }
  }

  const entries = uniqueChangedEntries(outputs.flatMap(parsePorcelainPathEntries))
  if (outputs.length < 2) return entries

  // A pathspec boundary can split one staged rename into a deletion and an
  // addition. Recover selected pairs before planning writes to either name.
  const deletions = new Map<string, GitPanelChangedFile>()
  const additions = new Map<string, GitPanelChangedFile>()
  for (const entry of entries) {
    if (entry.xy[0] === "D") deletions.set(entry.path, entry)
    if (entry.xy[0] === "A") additions.set(entry.path, entry)
  }
  if (!deletions.size || !additions.size) return entries
  const trackedStatus = await runGit(
    worktreePath, ["status", "--porcelain", "--untracked-files=no", "-z", "--", "."],
    { silent: true, timeoutMs: 15_000 }
  )
  const selected = new Set(entries)
  for (const rename of parsePorcelainPathEntries(trackedStatus)) {
    if (rename.xy[0] !== "R" || !rename.previousPath) continue
    const source = deletions.get(rename.previousPath)
    const destination = additions.get(rename.path)
    if (!source || !destination) continue
    selected.delete(source)
    selected.delete(destination)
    selected.add(rename)
  }
  return [...selected]
}

function changedEntryMatchesPathspec(entry: GitPanelChangedFile, pathspec: string): boolean {
  const normalizedPathspec = normalizeGitRelativePath(pathspec)
  if (!normalizedPathspec) return false
  if (normalizedPathspec === ".") return true
  const entryPaths = getGitPanelFileOperationPaths(entry).map(normalizeGitRelativePath)
  return entryPaths.some(
    (entryPath) =>
      entryPath === normalizedPathspec || entryPath.startsWith(`${normalizedPathspec}/`)
  )
}

function uniqueChangedEntries(entries: GitPanelChangedFile[]): GitPanelChangedFile[] {
  const byKey = new Map<string, GitPanelChangedFile>()
  for (const entry of entries) {
    byKey.set(
      [
        normalizeGitRelativePath(entry.path),
        normalizeGitRelativePath(entry.previousPath || ""),
        entry.status
      ].join("\0"),
      entry
    )
  }
  return Array.from(byKey.values())
}

async function isKnownWorktreePath(worktreePath: string, relPath: string): Promise<boolean> {
  const normalized = normalizeGitRelativePath(relPath)
  if (!normalized || normalized === ".") return true
  try {
    await stat(path.join(worktreePath, normalized))
    return true
  } catch {
    // Deleted tracked files are still known to Git even when absent on disk.
  }

  try {
    await execFileAsync(
      "git",
      ["-C", worktreePath, "--literal-pathspecs", "ls-files", "--error-unmatch", "--", normalized],
      {
        env: GIT_BASE_ENV,
        timeout: 10_000,
        maxBuffer: 1024 * 1024,
        ...GIT_SPAWN_OPTIONS
      }
    )
    return true
  } catch {
    return false
  }
}

// Git's forced checkout may recursively delete a directory that appeared at a selected file.
// Materialize the reviewed blobs privately with Git's checkout filters and modes. Publish
// each leaf with rename, which cannot replace a directory with a file, even after a race.
async function restorePathsToHead(
  root: string, files: string[], source: string, beforeWrite: CheckRejectTarget,
  beforeFileWrite: CheckRejectTarget
): Promise<void> {
  if (!files.length) return
  const index = (await runGit(root, ["rev-parse", "--git-path", "index"])).trimEnd()
  const scratch = await createTemporaryDirectory(path.dirname(path.resolve(root, index)), "panel-restore-")
  try {
    const checkout = path.join(scratch, "files")
    await mkdir(checkout)
    const config = ["-c", "core.hooksPath=" + scratch, "-c", "core.sparseCheckout=false"]
    // The private checkout adds a directory prefix even when the worktree fits MAX_PATH.
    if (process.platform === "win32") config.push("-c", "core.longpaths=true")
    const options = { indexFile: path.join(scratch, "index"), silent: true }
    const revision = source === "HEAD"
      ? (await runGit(root, ["rev-parse", "--verify", "HEAD"])).trim()
      : source
    await runGit(root, [...config, "read-tree", revision], options)
    const prefix = checkout.split(path.sep).join("/") + "/"
    const args = ["--literal-pathspecs", ...config, "checkout-index", "--prefix=" + prefix]
    for (const chunk of chunkGitPathspecs(args, files)) {
      await beforeWrite()
      await runGit(root, [...args, "--", ...chunk], options)
      const listing = await runGit(root, [
        "--literal-pathspecs", ...config, "ls-files", "--stage", "-z", "--", ...chunk
      ], options)
      const blobs = new Map<string, string>()
      for (const record of listing.split("\0")) {
        const entry = /^(100644|100755|120000) ([0-9a-f]+) 0\t([\s\S]+)$/.exec(record)
        if (entry) blobs.set(entry[3], entry[1] + "," + entry[2] + "," + entry[3])
      }
      const entries: string[] = []
      for (const file of chunk) {
        const blob = blobs.get(file)
        if (!blob) throw new Error("无法确认待回退文件的 Git 对象：" + file)
        entries.push(blob)
        const entry = await lstat(path.join(checkout, file))
        if (!entry.isFile() && !entry.isSymbolicLink()) throw new Error("请选择可逐个回退的文件")
        await assertRejectPathSafe(root, file, { fileOnly: true })
      }
      // --cacheinfo addresses exact entries. Without --replace Git rejects conflicting
      // ancestors or descendants while holding its index lock, including late additions.
      const update = ["update-index", "--add"]
      for (const batch of chunkGitPathspecs(update, entries)) {
        await beforeWrite()
        try {
          await runGit(root, [...update, ...batch.flatMap(blob => ["--cacheinfo", blob])])
        } catch (error) {
          throw new Error("无法更新所选文件的暂存区：" + getExecErrorText(error))
        }
      }
      // A real post-index-change hook can switch branches or replace any selected path.
      await beforeWrite()
      for (const file of chunk) {
        const target = path.join(root, file)
        await ensureRejectParent(root, file, beforeFileWrite)
        await assertRejectPathSafe(root, file, { fileOnly: true })
        await publishRestoredFile(path.join(checkout, file), target, beforeFileWrite)
      }
    }
  } finally {
    await rm(scratch, { recursive: true, force: true })
  }
}

async function ensureRejectParent(root: string, file: string, beforeWrite: CheckRejectTarget) {
  let parent = root
  for (const part of file.split("/").slice(0, -1)) {
    parent = path.join(parent, part)
    const entry = await lstat(parent).catch(async (error: NodeJS.ErrnoException) => {
      if (error.code !== "ENOENT") throw error
      await beforeWrite()
      await mkdir(parent).catch((conflict: NodeJS.ErrnoException) => {
        if (conflict.code !== "EEXIST") throw conflict
      })
      return lstat(parent)
    })
    if (!entry.isDirectory() || entry.isSymbolicLink())
      throw new Error("待回退文件的父目录已改变：" + file)
  }
}

async function publishRestoredFile(
  staged: string, target: string, beforeWrite: CheckRejectTarget
): Promise<void> {
  try {
    await replaceRestoredFile(staged, target, beforeWrite)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EXDEV") throw error
    // A linked worktree or nested mount can be on a different volume than its Git directory.
    const scratch = await createTemporaryDirectory(path.dirname(target), ".panel-restore-")
    try {
      const local = path.join(scratch, "file")
      if ((await lstat(staged)).isSymbolicLink()) await symlink(await readlink(staged), local)
      else await copyFile(staged, local, constants.COPYFILE_EXCL)
      await replaceRestoredFile(local, target, beforeWrite)
    } finally {
      await rm(scratch, { recursive: true, force: true })
    }
  }
}

async function replaceRestoredFile(
  staged: string, target: string, beforeWrite: CheckRejectTarget
): Promise<void> {
  await beforeWrite()
  try {
    await rename(staged, target)
  } catch (error) {
    if (process.platform !== "win32" || (error as NodeJS.ErrnoException).code !== "EPERM") throw error
    const entry = await lstat(target, { bigint: true })
    if (!entry.isFile() || (entry.mode & 0o200n)) throw error
    // Windows cannot replace a read-only file or one held open by our own handle.
    // Retain its inode under a temporary link so other links keep their original mode.
    const saved = entry.nlink > 1n ? path.join(path.dirname(staged), randomUUID()) : target
    if (saved !== target) await link(target, saved)
    try {
      const handle = await open(saved, "r")
      try {
        const held = await handle.stat({ bigint: true })
        if (!held.isFile() || entry.dev !== held.dev || entry.ino !== held.ino) throw error
        await beforeWrite()
        await handle.chmod(0o600)
      } finally {
        await handle.close()
      }
      try {
        await beforeWrite()
        await rename(staged, target)
      } finally {
        const original = await lstat(saved, { bigint: true }).catch((e: NodeJS.ErrnoException) => {
          if (e.code !== "ENOENT") throw e
          return undefined
        })
        if (original?.dev === entry.dev && original.ino === entry.ino) await chmod(saved, 0o444)
      }
    } finally {
      if (saved !== target) await unlink(saved)
    }
  }
}

async function removeRejectFiles(
  root: string, files: string[], beforeWrite: CheckRejectTarget
): Promise<void> {
  for (let i = 0; i < files.length; i += GIT_PANEL_REJECT_FS_CONCURRENCY) {
    const batch = files.slice(i, i + GIT_PANEL_REJECT_FS_CONCURRENCY)
    await Promise.all(batch.map(file => assertExactRejectTarget(root, file)))
    await beforeWrite()
    // A selected file may have become a directory since status or an index hook.
    // unlink cannot recurse into its replacement.
    const removed = await Promise.allSettled(batch.map(file => unlink(path.join(root, file))))
    for (const result of removed) {
      if (result.status === "rejected" && (result.reason as NodeJS.ErrnoException).code !== "ENOENT") {
        throw result.reason
      }
    }
  }
}

async function assertRejectPathSafe(
  worktreePath: string, relPath: string, options?: { fileOnly: boolean }
): Promise<void> {
  if (normalizeGitRelativePath(relPath) === ".") {
    const current = await lstat(worktreePath).catch(() => null)
    if (current?.isSymbolicLink()) {
      throw new Error("不能回退符号链接文件：.")
    }
    return
  }

  const targetPath = resolveWorktreeRelativeCandidate(worktreePath, relPath)
  if (!targetPath) throw new Error(`非法文件路径：${relPath}`)
  const absPath = path.join(worktreePath, targetPath)
  const current = await lstat(absPath).catch((error: NodeJS.ErrnoException) => {
    if (error.code === "ENOENT") return null
    throw error
  })
  if (options?.fileOnly && current?.isDirectory()) {
    throw new Error(`文件位置已有目录，请先移开目录再回退：${targetPath}`)
  }
  if (current?.isSymbolicLink()) {
    throw new Error(`不能回退符号链接文件：${targetPath}`)
  }
  if (options?.fileOnly && current && !current.isFile()) {
    throw new Error(`请选择普通文件：${targetPath}`)
  }
}

interface GitPanelRejectPlan {
  restoreTargets: string[]
  cleanTargets: string[]
  touchedTargets: string[]
}

async function buildRejectPlan(
  gitRoot: string,
  entries: GitPanelChangedFile[],
  source: string
): Promise<GitPanelRejectPlan> {
  const restoreTargets = new Set<string>()
  const cleanTargets = new Set<string>()
  const touchedTargets = new Set<string>()
  const conflictPaths = entries
    .filter((entry) => isGitPanelConflictXY(entry.xy))
    .map((entry) => entry.path)
  const trackedConflicts = await getHeadBlobPaths(gitRoot, source, conflictPaths)

  for (const entry of entries) {
    const currentPath = normalizeGitRelativePath(entry.path)
    const previousPath = entry.previousPath ? normalizeGitRelativePath(entry.previousPath) : ""
    if (!currentPath) continue
    for (const path of getGitPanelFileOperationPaths(entry)) touchedTargets.add(path)

    if (isGitPanelConflictXY(entry.xy)) {
      const targets = trackedConflicts.has(currentPath) ? restoreTargets : cleanTargets
      targets.add(currentPath)
      continue
    }

    if (entry.status === "renamed") {
      if (previousPath) restoreTargets.add(previousPath)
      cleanTargets.add(currentPath)
      continue
    }

    // A staged addition has no HEAD version, including AD when its working file is gone.
    if (
      entry.xy[0] === "A" || entry.status === "added" ||
      entry.status === "untracked" || entry.status === "copied"
    ) {
      cleanTargets.add(currentPath)
      continue
    }

    restoreTargets.add(currentPath)
  }

  return {
    restoreTargets: Array.from(restoreTargets),
    // A staged deletion and its untracked replacement have the same path.
    // Restoring its HEAD version must also remove it from the cleanup list.
    cleanTargets: Array.from(cleanTargets).filter((path) => !restoreTargets.has(path)),
    touchedTargets: Array.from(touchedTargets)
  }
}

async function getThreadWorkspaceContext(threadId: string): Promise<{
  metadata: Record<string, unknown>
  workspacePath: string | null
}> {
  const thread = getThreadCore(threadId)
  let metadata: Record<string, unknown> = {}
  try {
    metadata = thread?.metadata ? JSON.parse(thread.metadata) : {}
  } catch {
    metadata = {}
  }
  return {
    metadata,
    workspacePath: typeof metadata.workspacePath === "string" ? metadata.workspacePath : null
  }
}

interface GitMetadataIdentity {
  workspacePath: string | null
  gitRoot: string | null
  isWorktree: boolean
  worktreeBranch: string | null
}

function getGitMetadataIdentity(metadata: Record<string, unknown>): GitMetadataIdentity {
  return {
    workspacePath: typeof metadata.workspacePath === "string" ? metadata.workspacePath : null,
    gitRoot: typeof metadata.gitRoot === "string" ? metadata.gitRoot : null,
    isWorktree: metadata.isWorktree === true,
    worktreeBranch: typeof metadata.worktreeBranch === "string" ? metadata.worktreeBranch : null
  }
}

function gitMetadataIdentityEquals(left: GitMetadataIdentity, right: GitMetadataIdentity): boolean {
  return (
    left.workspacePath === right.workspacePath &&
    left.gitRoot === right.gitRoot &&
    left.isWorktree === right.isWorktree &&
    left.worktreeBranch === right.worktreeBranch
  )
}

function notifyWorkspaceFilesChanged(threadId: string, workspacePath: string): void {
  for (const win of BrowserWindow.getAllWindows()) {
    if (!win.isDestroyed()) {
      win.webContents.send("workspace:files-changed", {
        threadIds: [threadId],
        workspacePath,
        changeType: "file"
      })
    }
  }
}

function logGitStep(threadId: string, action: string, detail: string): void {
  console.log(`[GitPanel][${threadId}][${action}] ${detail}`)
}

function logGitTimestamp(threadId: string, detail: string): void {
  logGitStep(threadId, "reject_all", `${detail}：${Date.now()}`)
}

function formatDurationMs(startMs: number): string {
  return `${Date.now() - startMs}ms`
}

interface PanelWriteTarget {
  worktreePath: string
  gitRoot: string
  head?: string
  assertCurrent?: () => Promise<void>
  assertBindingCurrent?: () => void
}

interface ExternalPanelAccess {
  authorizeWrite: (
    event: IpcMainInvokeEvent, threadId: string, options: GitPanelOperationOptions
  ) => Promise<PanelWriteTarget>
  readHistory: (
    event: IpcMainInvokeEvent, threadId: string, scope?: string
  ) => ReturnType<typeof getGitCommitHistoryForWorkspace>
}

export function assertExactPanelFiles(root: string, files: unknown): asserts files is string[] {
  if (!Array.isArray(files) || !files.length || files.some((file) =>
    typeof file !== "string" || file.includes("\0") ||
    resolveWorktreeRelativeCandidate(root, file) !== file ||
    file.split("/").some((part) => part.toLowerCase() === ".git")
  )) throw new Error("请重新选择仓库内的具体文件")
}

async function assertExactRejectTarget(root: string, file: string): Promise<void> {
  const absolute = path.join(root, file)
  try {
    if (!(await lstat(absolute)).isFile() || path.relative(absolute, await realpath(absolute))) {
      throw new Error(`请选择普通文件：${file}`)
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error
  }
}

async function resolvePanelWriteTarget(
  workspacePath: string, threadId: string, event: IpcMainInvokeEvent,
  options?: GitPanelOperationOptions, access?: ExternalPanelAccess
): Promise<PanelWriteTarget | { error: string }> {
  if (!options?.panelRepository) return resolveGitOperationPath(workspacePath, options?.worktreePath)
  if (!access) throw new Error("请在桌面任务窗口操作授权仓库")
  return access.authorizeWrite(event, threadId, options)
}

async function buildAuthorizedRejectPlan(
  target: PanelWriteTarget, entries: GitPanelChangedFile[]
): Promise<GitPanelRejectPlan> {
  const touchedTargets = [...new Set(entries.flatMap(getGitPanelFileOperationPaths))]
  // A staged deletion and an untracked replacement can name the very same file.
  // HEAD determines whether discard must restore that file or remove it.
  const tracked = await getHeadBlobPaths(target.gitRoot, target.head, touchedTargets)
  return {
    restoreTargets: touchedTargets.filter((file) => tracked.has(file)),
    cleanTargets: touchedTargets.filter((file) => !tracked.has(file)),
    touchedTargets
  }
}

async function getHeadBlobPaths(
  gitRoot: string, head: string | undefined, paths: string[]
): Promise<Set<string>> {
  const tracked = new Set<string>()
  if (!head || !paths.length) return tracked
  const chunks = await runGitWithChunkedLiteralPathspecs(
    gitRoot, ["ls-tree", "-z", head], paths, { silent: true }
  )
  for (const chunk of chunks) {
    for (const entry of chunk.split("\0")) {
      if (!entry) continue
      const tab = entry.indexOf("\t")
      if (tab < 0 || !entry.slice(0, tab).includes(" blob ")) {
        throw new Error("请选择可逐个回退的文件")
      }
      tracked.add(entry.slice(tab + 1))
    }
  }
  return tracked
}

// These paths are new to HEAD (including rename destinations). Unstage them before
// deleting any file. This also works on an unborn branch and propagates index lock failures.
async function unstageNewPaths(root: string, files: string[], beforeWrite: CheckRejectTarget): Promise<void> {
  await runGitWithChunkedLiteralPathspecs(root, ["rm", "--cached", "-f", "--ignore-unmatch"], files, { beforeWrite })
}

async function findCaseRenameDestinations(root: string, plan: GitPanelRejectPlan): Promise<string[]> {
  const restored = new Map(plan.restoreTargets.map(file => [file.toLowerCase(), file]))
  const candidates: string[] = []
  for (const file of plan.cleanTargets) {
    const original = restored.get(file.toLowerCase())
    if (!original || original === file) continue
    const fromDir = path.dirname(original)
    const toDir = path.dirname(file)
    if (fromDir !== toDir) {
      const dirs = await Promise.all([fromDir, toDir].map(async dir =>
        lstat(path.join(root, dir), { bigint: true }).catch((error: NodeJS.ErrnoException) => {
          if (error.code === "ENOENT") return null
          throw error
        })
      ))
      if (dirs[0] && dirs[1] && dirs[0].dev === dirs[1].dev && dirs[0].ino === dirs[1].ino) {
        throw new Error("父目录也发生了大小写改名，请先恢复目录名再回退文件")
      }
    }
    candidates.push(file)
  }
  return candidates
}

// The checkout observation covers the worktree marker, HEAD, loose/packed refs and linked
// worktree metadata. Recheck those filesystem identities immediately before each publication.
// Git remains authoritative for other ref backends and when an observed input changes.
async function prepareRejectFileCheck(
  target: PanelWriteTarget,
  options: GitPanelRejectOptions | undefined,
  workspacePath: string,
  sameThreadWorkspace: () => boolean,
  fullCheck: CheckRejectTarget
): Promise<CheckRejectTarget> {
  const external = options?.panelRepository === true
  if (!options?.panelRevision || (external && !target.assertBindingCurrent)) return fullCheck
  const requested = options.worktreePath ?? workspacePath
  // Resolving an implicit nested repository may require rediscovering sibling repositories.
  if (!options.worktreePath && path.relative(workspacePath, target.worktreePath)) return fullCheck
  try {
    const physical = await realpath(target.worktreePath)
    const workspace = external ? "" : await realpath(workspacePath)
    const [scope, expected] = external
      ? [physical, options.panelRevision]
      : JSON.parse(options.panelRevision) as [string, string]
    if (path.relative(scope, physical)) return fullCheck
    const { observeGitCheckout } = await import("../services/turn-file-store")
    const { checkout, check } = await observeGitCheckout(physical)
    if (!checkout || JSON.stringify([checkout.gitDir, ...checkout.head]) !== expected) return fullCheck
    return async () => {
      try {
        if (path.relative(physical, await realpath(requested)) ||
            (!external && path.relative(workspace, await realpath(workspacePath)))) return fullCheck()
        await check()
      } catch {
        return fullCheck()
      }
      if (external) target.assertBindingCurrent!()
      else if (!sameThreadWorkspace()) return fullCheck()
      return undefined
    }
  } catch {
    return fullCheck
  }
}

async function rejectWorktreePaths(params: {
  threadId: string
  filePaths?: string[]
  options?: GitPanelRejectOptions
  event: IpcMainInvokeEvent
  access?: ExternalPanelAccess
}): Promise<{ success: boolean; revertedFileCount?: number; error?: string }> {
  const { threadId, filePaths, options } = params
  const startedAt = Date.now()
  const hasExplicitSelection = Array.isArray(filePaths)
  const preparation = prepareGitPanelWrite(
    options?.panelRepository || options?.panelRevision !== undefined ? "exclusive-panel" : "panel"
  )
  let releaseWrite: (() => void) | undefined
  try {
    const entryThread = getThreadCore(threadId)
    if (!entryThread) return { success: false, error: "任务不存在" }
    const expectedThreadIncarnation = captureThreadIncarnation(entryThread)
    const context = await getThreadWorkspaceContext(threadId)
    if (!matchesThreadIncarnation(getThreadCore(threadId), expectedThreadIncarnation)) {
      return { success: false, error: "任务已被替换，忽略过期的回退请求" }
    }
    if (!context.workspacePath) {
      return { success: false, error: "当前任务不在 Git 仓库中" }
    }
    const workspacePath = context.workspacePath
    const capturedGitMetadataIdentity = getGitMetadataIdentity(context.metadata)

    const target = await resolvePanelWriteTarget(workspacePath, threadId, params.event, options, params.access)
    if ("error" in target) return { success: false, error: target.error }

    const worktreePath = target.worktreePath
    const gitRoot = target.gitRoot
    const external = options?.panelRepository === true
    const exactPaths = external || options?.repositoryRelativePaths === true
    if (exactPaths) assertExactPanelFiles(worktreePath, filePaths)
    releaseWrite = await reserveGitPanelWrite(worktreePath, preparation)
    const assertReviewed = async () => {
      if (external) {
        await target.assertCurrent?.()
        return target.head
      }
      if (options?.panelRevision === undefined) return
      const live = await getThreadWorkspaceContext(threadId)
      const current = live.workspacePath &&
        await resolveGitOperationPath(live.workspacePath, options.worktreePath)
      const revision = await readGitPanelRevision(worktreePath, runGit)
      if (!matchesThreadIncarnation(getThreadCore(threadId), expectedThreadIncarnation) ||
          !current || "error" in current || path.relative(current.worktreePath, worktreePath) ||
          options.panelRevision !== workspacePanelRevision(
            await realpath(worktreePath), revision
          )) {
        throw new Error("当前工作区目录、分支或提交已变更，请刷新后重新确认回退")
      }
      return JSON.parse(revision)[2] as string
    }
    const reviewedHead = await assertReviewed()
    const explicitSelections = hasExplicitSelection
      ? (filePaths || [])
          .map((rawPath) => {
            if (exactPaths) return { rawPath, primaryPath: rawPath, basenameFallbackPath: null }
            const primaryPath = explicitPathToWorktreeRelativePath(
              workspacePath,
              worktreePath,
              rawPath
            )
            if (!primaryPath) return null
            return {
              rawPath,
              primaryPath,
              basenameFallbackPath: getBasenameFallbackPath(worktreePath, rawPath, primaryPath)
            }
          })
          .filter(
            (
              entry
            ): entry is {
              rawPath: string
              primaryPath: string
              basenameFallbackPath: string | null
            } => Boolean(entry)
          )
      : []
    let targetPaths = hasExplicitSelection
      ? Array.from(new Set(explicitSelections.map((entry) => entry.primaryPath)))
      : ["."]
    if (hasExplicitSelection && targetPaths.length === 0) {
      return { success: false, error: "未选择可回退文件" }
    }
    logGitStep(
      threadId,
      "reject_all",
      `路径解析完成：${targetPaths.length} 个 pathspec，仓库=${worktreePath}，Git根=${gitRoot}`
    )

    for (const targetPath of targetPaths) {
      await assertRejectPathSafe(worktreePath, targetPath, { fileOnly: exactPaths })
      if (external) await assertExactRejectTarget(worktreePath, targetPath)
    }

    const statusStartedAt = Date.now()
    let changedEntries = await runStatusPorcelainForPathspecs(worktreePath, targetPaths)
    if (hasExplicitSelection && explicitSelections.length > 0) {
      const basenameFallbackPaths: string[] = []
      for (const selection of explicitSelections) {
        if (!selection.basenameFallbackPath) continue
        if (
          changedEntries.some((entry) => changedEntryMatchesPathspec(entry, selection.primaryPath))
        ) {
          continue
        }
        if (await isKnownWorktreePath(worktreePath, selection.primaryPath)) {
          continue
        }
        basenameFallbackPaths.push(selection.basenameFallbackPath)
      }

      const fallbackTargets = normalizeGitPathspecList(basenameFallbackPaths)
      if (fallbackTargets.length > 0) {
        for (const fallbackTarget of fallbackTargets) {
          await assertRejectPathSafe(worktreePath, fallbackTarget)
        }
        const fallbackEntries = await runStatusPorcelainForPathspecs(worktreePath, fallbackTargets)
        if (fallbackEntries.length > 0) {
          changedEntries = uniqueChangedEntries([...changedEntries, ...fallbackEntries])
          targetPaths = normalizeGitPathspecList([...targetPaths, ...fallbackTargets])
          logGitStep(
            threadId,
            "reject_all",
            `路径前缀兜底命中：${fallbackTargets.length} 个 pathspec`
          )
        }
      }
    }
    logGitStep(
      threadId,
      "reject_all",
      `状态扫描完成：${changedEntries.length} 个改动，耗时 ${formatDurationMs(statusStartedAt)}`
    )
    if (changedEntries.length === 0) {
      logGitStep(threadId, "reject_all", `无可回退改动，总耗时 ${formatDurationMs(startedAt)}`)
      return { success: true, revertedFileCount: 0 }
    }

    const plan = external
      ? await buildAuthorizedRejectPlan(target, changedEntries)
      : await buildRejectPlan(gitRoot, changedEntries, reviewedHead ?? "HEAD")
    const selected = new Set(exactPaths ? targetPaths.map((file) =>
      path.relative(gitRoot, path.join(worktreePath, file)).split(path.sep).join("/")
    ) : plan.touchedTargets)
    if (exactPaths && plan.touchedTargets.some(file => !selected.has(file))) {
      throw new Error("回退范围已变化，请刷新后重新确认")
    }
    logGitStep(
      threadId,
      "reject_all",
      `回退计划：restore=${plan.restoreTargets.length}，clean=${plan.cleanTargets.length}`
    )
    logGitTimestamp(threadId, "安全检查开始")
    for (const targetPath of [...plan.restoreTargets, ...plan.cleanTargets]) {
      await assertRejectPathSafe(gitRoot, targetPath, { fileOnly: true })
    }
    if (changedEntries.some((entry) => ["A", "D", "R", "?"].includes(entry.xy[0]) || entry.xy[1] === "D")) {
      // Git can show the two spellings as independent rows when their contents differ.
      // Restoring or unlinking either name alone would also change the unchecked alias.
      await findSelectedCaseRenameSources(gitRoot, gitRoot, selected, GIT_BASE_ENV)
    }
    const caseRenames = await findCaseRenameDestinations(gitRoot, plan)
    const renameSources = changedEntries.flatMap(entry =>
      entry.status === "renamed" && entry.previousPath ? [entry.previousPath] : []
    )
    if (renameSources.length) {
      // A path expanded from a rename may have been reused since the user opened the panel.
      // Include ignored files, while letting Git distinguish a case-only rename on Windows.
      const untracked = await runGitWithChunkedLiteralPathspecs(
        gitRoot, ["ls-files", "--others", "-z"], renameSources, { silent: true }
      )
      if (untracked.some(output => output.length > 0)) {
        throw new Error("改名前的路径已有新文件，请先移开该文件或刷新后分别回退")
      }
    }
    logGitTimestamp(threadId, "安全检查完成")
    const restoreStartedAt = Date.now()
    await assertReviewed()
    const beforeFileWrite = await prepareRejectFileCheck(
      target, options, workspacePath, () => {
        const thread = getThreadCore(threadId)
        return matchesThreadIncarnation(thread, expectedThreadIncarnation) &&
          parseThreadMetadata(thread?.metadata).workspacePath === workspacePath
      }, assertReviewed
    )
    await restorePathsToHead(
      gitRoot, plan.restoreTargets, reviewedHead ?? "HEAD", assertReviewed, beforeFileWrite
    )
    logGitStep(
      threadId,
      "reject_all",
      `restore 完成：${plan.restoreTargets.length} 个文件，耗时 ${formatDurationMs(restoreStartedAt)}`
    )
    const cleanStartedAt = Date.now()
    if (plan.cleanTargets.length) await assertReviewed()
    await unstageNewPaths(gitRoot, plan.cleanTargets, assertReviewed)
    let filesToDelete = plan.cleanTargets
    if (caseRenames.length) {
      // On a case-insensitive volume the restored name and the cleanup name can
      // refer to one file. Only delete the latter if Git sees that exact directory
      // entry as untracked after restoring HEAD and removing the destination index entry.
      const result = await runGitWithChunkedLiteralPathspecs(
        gitRoot, ["-c", "core.ignorecase=false", "ls-files", "--others", "-z"], caseRenames,
        { silent: true }
      )
      const untracked = new Set(result.flatMap(chunk => chunk.split("\0")))
      const candidates = new Set(caseRenames)
      filesToDelete = filesToDelete.filter(file => !candidates.has(file) || untracked.has(file))
    }
    if (filesToDelete.length) await assertReviewed()
    await removeRejectFiles(gitRoot, filesToDelete, beforeFileWrite)
    logGitStep(
      threadId,
      "reject_all",
      `clean 完成：${plan.cleanTargets.length} 个文件，耗时 ${formatDurationMs(cleanStartedAt)}`
    )

    await assertReviewed()
    const touchedTargets = plan.touchedTargets.length > 0 ? plan.touchedTargets : targetPaths
    const convertedTouchedTargets =
      path.resolve(gitRoot) === path.resolve(worktreePath)
        ? touchedTargets
        : touchedTargets
            .map((targetPath) =>
              gitRootRelativePathToWorktreeRelativePath(gitRoot, worktreePath, targetPath)
            )
            .filter((targetPath): targetPath is string => Boolean(targetPath))
    const metadataTouchedTargets =
      convertedTouchedTargets.length > 0 ? convertedTouchedTargets : touchedTargets
    const latestThread = getThreadCore(threadId)
    const latestMetadata = parseThreadMetadata(latestThread?.metadata)
    const latestGitMetadataIdentity = getGitMetadataIdentity(latestMetadata)
    if (
      !external && matchesThreadIncarnation(latestThread, expectedThreadIncarnation) &&
      gitMetadataIdentityEquals(latestGitMetadataIdentity, capturedGitMetadataIdentity)
    ) {
      mutateLatestThreadMetadata(threadId, (current) => {
        cleanupRejectedFileMetadata(current, workspacePath, worktreePath, metadataTouchedTargets)
      })
    } else {
      logGitStep(threadId, "reject_all", "任务 Git 上下文已变化，跳过旧操作的元数据清理")
    }

    notifyWorkspaceFilesChanged(threadId, worktreePath)
    if (!external && path.resolve(workspacePath) !== path.resolve(worktreePath)) {
      notifyWorkspaceFilesChanged(threadId, workspacePath)
    }

    logGitStep(threadId, "reject_all", `回退总耗时 ${formatDurationMs(startedAt)}`)
    const revertedFileCount = new Set(changedEntries.map((entry) => entry.path)).size
    return { success: true, revertedFileCount }
  } finally {
    releaseWrite?.()
    preparation.dispose()
  }
}

function trimCommitHistoryText(value: unknown, maxChars = MAX_COMMIT_HISTORY_TEXT_CHARS): string {
  if (typeof value !== "string") return ""
  const trimmed = value.trim()
  return trimmed.length > maxChars ? trimmed.slice(0, maxChars) : trimmed
}

function normalizeCommitHistoryProjectKey(projectPath: string): string {
  const resolved = path.resolve(projectPath)
  return process.platform === "win32" ? resolved.toLowerCase() : resolved
}

async function getCommitHistoryProjectPath(workspacePath: string): Promise<string> {
  const gitRoot = await getGitRootForPath(workspacePath)
  return path.resolve(gitRoot || workspacePath)
}

function sanitizeCommitHistoryRecord(record: unknown): GitCommitHistoryRecord | null {
  if (!record || typeof record !== "object" || Array.isArray(record)) return null
  const raw = record as Record<string, unknown>
  const commitMessage = trimCommitHistoryText(raw.commitMessage)
  const fullMessage = trimCommitHistoryText(raw.fullMessage)
  if (!commitMessage && !fullMessage) return null

  const projectPath = trimCommitHistoryText(raw.projectPath, 1000)
  const committedAt = trimCommitHistoryText(raw.committedAt, 100)
  const parsedTime = Date.parse(committedAt)

  return {
    id: trimCommitHistoryText(raw.id, 120) || randomUUID(),
    projectPath,
    branch: trimCommitHistoryText(raw.branch, 200) || null,
    commitSha: trimCommitHistoryText(raw.commitSha, 80) || undefined,
    committedAt: Number.isFinite(parsedTime) ? committedAt : new Date().toISOString(),
    cardNumber: trimCommitHistoryText(raw.cardNumber, 200),
    commitType: trimCommitHistoryText(raw.commitType, 80),
    commitMessage,
    fullMessage
  }
}

async function readGitCommitHistoryByProject(): Promise<GitCommitHistoryByProject> {
  try {
    const raw = await readFile(getHistoryFilePath(), "utf-8")
    const parsed = JSON.parse(raw) as unknown
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return {}

    const result: GitCommitHistoryByProject = {}
    for (const [projectKey, records] of Object.entries(parsed as Record<string, unknown>)) {
      if (!Array.isArray(records)) continue
      const sanitized = records
        .map(sanitizeCommitHistoryRecord)
        .filter((record): record is GitCommitHistoryRecord => Boolean(record))
        .sort((a, b) => Date.parse(b.committedAt) - Date.parse(a.committedAt))
        .slice(0, GIT_COMMIT_HISTORY_LIMIT_PER_PROJECT)
      if (sanitized.length > 0) {
        result[projectKey] = sanitized
      }
    }
    return result
  } catch (error) {
    if ((error as NodeJS.ErrnoException)?.code === "ENOENT") return {}
    console.warn("[GitPanel] failed to read commit history:", error)
    return {}
  }
}

async function writeGitCommitHistoryByProject(history: GitCommitHistoryByProject): Promise<void> {
  const filePath = getHistoryFilePath()
  await mkdir(path.dirname(filePath), { recursive: true })
  const tempPath = `${filePath}.${process.pid}.${Date.now()}.tmp`
  try {
    await writeFile(tempPath, JSON.stringify(history, null, 2), "utf-8")
    await rename(tempPath, filePath)
  } catch (error) {
    await rm(tempPath, { force: true }).catch(() => {})
    throw error
  }
}

function parseGitPanelCommitMessage(fullMessage: string): {
  cardNumber: string
  commitType: string
  commitMessage: string
} | null {
  const match = fullMessage.match(/^(.+?)\s+#comment\s+([\s\S]*?)\s+#CMBDevClaw\s*$/)
  if (!match) return null
  const subject = match[2].trim()
  const typedSubject = subject.match(/^([a-zA-Z][\w-]*):([\s\S]*)$/)
  return {
    cardNumber: match[1].trim(),
    commitType: typedSubject ? typedSubject[1].trim() : "",
    commitMessage: (typedSubject ? typedSubject[2] : subject).trim()
  }
}

export async function getGitCommitHistoryForWorkspace(workspacePath: string): Promise<{
  projectPath: string
  records: GitCommitHistoryRecord[]
}> {
  await historyMutationQueue.catch(() => {})
  const projectPath = await getCommitHistoryProjectPath(workspacePath)
  const projectKey = normalizeCommitHistoryProjectKey(projectPath)
  const history = await readGitCommitHistoryByProject()
  return {
    projectPath,
    records: (history[projectKey] || [])
      .slice()
      .sort((a, b) => Date.parse(b.committedAt) - Date.parse(a.committedAt))
  }
}

function getThreadWorkspacePath(threadId: string): string | null {
  const thread = getThreadCore(threadId)
  let metadata: Record<string, unknown> = {}
  try {
    metadata = thread?.metadata ? JSON.parse(thread.metadata) : {}
  } catch {
    metadata = {}
  }
  return typeof metadata.workspacePath === "string" ? metadata.workspacePath : null
}

export function recordGitCommitHistoryAsync(
  params: GitCommitHistoryInput
): Promise<GitCommitHistoryRecord | null> {
  return enqueueHistoryMutation(async () => {
    const parsed = parseGitPanelCommitMessage(params.fullMessage)
    const cardNumber = trimCommitHistoryText(parsed?.cardNumber, 200)
    const commitType = trimCommitHistoryText(parsed?.commitType, 80)
    const commitMessage = trimCommitHistoryText(
      parsed?.commitMessage,
      MAX_COMMIT_HISTORY_TEXT_CHARS
    )
    const fullMessage = trimCommitHistoryText(params.fullMessage)

    if (!cardNumber || !commitMessage || !fullMessage) {
      return null
    }

    const projectPath = await getCommitHistoryProjectPath(params.workspacePath)
    const projectKey = normalizeCommitHistoryProjectKey(projectPath)
    const history = await readGitCommitHistoryByProject()
    const record: GitCommitHistoryRecord = {
      id: randomUUID(),
      projectPath,
      branch: params.branch || null,
      commitSha: params.commitSha,
      committedAt: new Date().toISOString(),
      cardNumber,
      commitType,
      commitMessage,
      fullMessage
    }

    const existing = history[projectKey] || []
    history[projectKey] = [
      record,
      ...existing.filter((item) => {
        if (params.commitSha && item.commitSha === params.commitSha) return false
        return item.fullMessage !== record.fullMessage || item.cardNumber !== record.cardNumber
      })
    ].slice(0, GIT_COMMIT_HISTORY_LIMIT_PER_PROJECT)
    await writeGitCommitHistoryByProject(history)
    return record
  })
}

async function addPanelIgnoreRule(
  target: PanelWriteTarget, rule: string
): Promise<boolean> {
  const file = path.join(target.worktreePath, ".gitignore")
  let opened: Awaited<ReturnType<typeof openStableWritableFileHandle>> | undefined
  try {
    let existing = ""
    try {
      if (target.assertCurrent) {
        opened = await openStableWritableFileHandle(target.worktreePath, file, "append")
        existing = await opened.handle.readFile("utf8")
      } else {
        existing = await readFile(file, "utf8")
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error
    }
    if (existing.split(/\r?\n/).some((line) => (target.assertCurrent ? line : line.trim()) === rule)) {
      return true
    }
    const line = `${existing && !existing.endsWith("\n") ? "\n" : ""}${rule}\n`
    await target.assertCurrent?.()
    if (opened) {
      await opened.assertPathIdentity()
      await opened.handle.writeFile(line, "utf8")
    } else if (target.assertCurrent) {
      await writeFile(file, line, { encoding: "utf8", flag: "wx" })
    } else {
      await appendFile(file, line, "utf8")
    }
    return false
  } finally {
    await opened?.handle.close()
  }
}

export function registerGitPanelHandlers(ipcMain: IpcMain, access?: ExternalPanelAccess): void {
  ipcMain.handle(
    "workspace:addGitignoreEntry",
    async (
      event,
      {
        threadId,
        targetPath,
        kind,
        options
      }: {
        threadId: string
        targetPath: string
        kind: "file" | "directory"
        options?: GitPanelOperationOptions
      }
    ) => {
      const preparation = prepareGitPanelWrite(options?.panelRepository ? "exclusive-panel" : "panel")
      let releaseWrite: (() => void) | undefined
      try {
        const { workspacePath } = await getThreadWorkspaceContext(threadId)
        if (!workspacePath) {
          return { success: false, error: "未配置工作区" }
        }
        const target = await resolvePanelWriteTarget(workspacePath, threadId, event, options, access)
        if ("error" in target) {
          return { success: false, error: target.error }
        }

        if (options?.panelRepository) assertExactPanelFiles(target.worktreePath, [targetPath])
        const entry = normalizeGitignoreEntry(targetPath, kind)
        releaseWrite = await reserveGitPanelWrite(target.worktreePath, preparation)
        await target.assertCurrent?.()
        // Git ignore rules are patterns; git rm below still receives the literal path.
        const rule = options?.panelRepository ? "/" + entry.replace(/[\\*?[\] ]/g, "\\$&") : entry
        const alreadyExists = await addPanelIgnoreRule(target, rule)
        await runGit(
          target.worktreePath,
          ["--literal-pathspecs", "rm", "-r", "-f", "--cached", "--ignore-unmatch", "--", entry],
          { silent: true, timeoutMs: 20_000 }
        )

        notifyWorkspaceFilesChanged(threadId, target.worktreePath)
        if (!options?.panelRepository && workspacePath !== target.worktreePath) {
          notifyWorkspaceFilesChanged(threadId, workspacePath)
        }

        if (alreadyExists) {
          logGitStep(threadId, "ignore", `规则已存在：${entry}`)
          return {
            success: true,
            entry,
            alreadyExists: true
          }
        }

        logGitStep(threadId, "ignore", `已加入 .gitignore：${entry}`)
        return {
          success: true,
          entry,
          alreadyExists: false
        }
      } catch (e) {
        const detail = e instanceof Error ? e.message : "写入 .gitignore 失败"
        logGitStep(threadId, "ignore", `失败：${detail}`)
        return { success: false, error: detail }
      } finally {
        releaseWrite?.()
        preparation.dispose()
      }
    }
  )

  ipcMain.handle(
    "workspace:rejectWorktreeChanges",
    async (
      event,
      {
        threadId,
        filePaths,
        options
      }: { threadId: string; filePaths?: string[]; options?: GitPanelRejectOptions }
    ) => {
      try {
        logGitStep(threadId, "reject_all", `开始回退，选择文件数：${filePaths?.length ?? "全部"}`)
        const result = await rejectWorktreePaths({ threadId, filePaths, options, event, access })
        if (result.success) {
          logGitStep(threadId, "reject_all", `完成，处理文件数：${result.revertedFileCount ?? 0}`)
        } else {
          logGitStep(threadId, "reject_all", `失败：${result.error || "回滚失败"}`)
        }
        return result
      } catch (e) {
        const detail = getExecErrorText(e) || (e instanceof Error ? e.message : "回滚失败")
        logGitStep(threadId, "reject_all", `异常：${detail}`)
        return { success: false, error: detail }
      }
    }
  )

  ipcMain.handle(
    "workspace:rejectWorktreeFile",
    async (
      event,
      {
        threadId,
        filePath,
        options
      }: { threadId: string; filePath: string; options?: GitPanelOperationOptions }
    ) => {
      try {
        logGitStep(threadId, "reject_file", `开始回退文件：${filePath}`)
        const result = await rejectWorktreePaths({ threadId, filePaths: [filePath], options, event, access })
        if (result.success) {
          logGitStep(threadId, "reject_file", `回退成功：${filePath}`)
        } else {
          logGitStep(threadId, "reject_file", `失败：${result.error || "文件回滚失败"}`)
        }
        return result.success ? { success: true } : { success: false, error: result.error }
      } catch (e) {
        const detail = getExecErrorText(e) || (e instanceof Error ? e.message : "文件回滚失败")
        logGitStep(threadId, "reject_file", `异常：${detail}`)
        return { success: false, error: detail }
      }
    }
  )

  ipcMain.handle(
    "git-panel:getCommitHistory",
    async (event, { threadId, options }: { threadId: string; options?: GitPanelOperationOptions }) => {
      try {
        if (options?.panelRepository) {
          if (!access) throw new Error("请在桌面任务窗口查看授权仓库")
          const history = await access.readHistory(event, threadId, options.worktreePath)
          return { success: true, ...history }
        }
        const workspacePath = getThreadWorkspacePath(threadId)
        if (!workspacePath) {
          return {
            success: false,
            projectPath: null,
            records: [],
            error: "未关联工作区"
          }
        }
        const { projectPath, records } = await getGitCommitHistoryForWorkspace(workspacePath)
        return {
          success: true,
          projectPath,
          records
        }
      } catch (e) {
        return {
          success: false,
          projectPath: null,
          records: [],
          error: e instanceof Error ? e.message : "读取 commit 历史失败"
        }
      }
    }
  )
}
