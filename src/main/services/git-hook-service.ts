import {
  ADOPTION_GIT_TIMEOUT_MS,
  backgroundGitExecutable,
  findBackgroundGitExecutable
} from "./background-git"
import { execFile } from "child_process"
import { createHash, randomUUID } from "crypto"
import { chmod, mkdir, readFile, readdir, rename, rm, stat, writeFile } from "fs/promises"
import { homedir } from "os"
import { dirname, isAbsolute, join, relative, resolve as resolvePath } from "path"
import { promisify } from "util"
import {
  getRegisteredReposPath,
  readRegisteredRepos,
  type RegisteredGitHookRepo
} from "./git-hook-registry"
import { getOpenworkDir } from "../storage"
import { getGitRootForPath } from "./git-repository-discovery"
import { nowIsoLocal } from "../util/local-time"
import { parseGitRemoteInfo } from "../utils/git-remote"
import {
  getCommitMeasurementStatus,
  hasPendingGenerationsForCommit,
  wasEmptyTransferProbe,
  getWorktreeTransferPathsForCommit,
  isCodeFile,
  measureForCommit,
  queuePublishedCommit,
  type CommitMeasurementSnapshot,
  type StagedSnapshot
} from "./adoption-tracker"
import { scheduleMarkCodeAdoptionCommitsPushed } from "./code-adoption-push-updater"
import { trackEvent } from "./event-reporter"
import { getAdoptionPush } from "./adoption-index"
import { getRemoteRefsSignature } from "./git-refs"

const execFileAsync = promisify(execFile)

export const CMBDEVCLAW_GIT_HOOK_VERSION = 1
export const CMBDEVCLAW_INTERNAL_GIT_ENV = "CMBDEVCLAW_INTERNAL_GIT"

type HookName = "pre-commit" | "post-commit" | "pre-push"

const HOOK_NAMES: HookName[] = ["pre-commit", "post-commit", "pre-push"]
const HOOK_BEGIN_MARKER = "# CMBDevClaw hook begin"
const HOOK_END_MARKER = "# CMBDevClaw hook end"
const USER_HOOK_SUFFIX = ".cmbdevclaw-user"
const GIT_EXEC_TIMEOUT_MS = 10_000
const GIT_PUSH_CHECK_TIMEOUT_MS = 20_000
const MAX_HOOK_EVENT_AGE_MS = 24 * 60 * 60 * 1000
const PUSH_RECHECK_INTERVAL_MS = 30_000
// Commit reconciler — hook-independent backstop for external IDE/CLI commits whose
// pre-commit/post-commit hooks never fired (e.g. IntelliJ IDEA 2026's local commit).
// Bounded to the adoption attribution window so we never backfill ancient history.
const COMMIT_RECONCILE_MAX_AGE_MS = 14 * 24 * 60 * 60 * 1000
const COMMIT_RECONCILE_MAX_COMMITS = 50
const COMMIT_RETRY_MAX_DELAY_MS = 10 * 60_000
const COMMIT_RETRY_BATCH_SIZE = 5
const COMMIT_SWEEP_BUDGET_MS = 30_000

export type GitHookState =
  | "not_git"
  | "not_installed"
  | "installed"
  | "partial"
  | "outdated"
  | "modified"
  | "external_hooks_path"
  | "error"

export interface GitHookFileStatus {
  hook: HookName
  path: string
  installed: boolean
  version?: number
  hasUserHook: boolean
  userHookPath?: string
  state: "missing" | "managed" | "outdated" | "user" | "modified" | "external" | "error"
  error?: string
}

export interface GitHookStatus {
  state: GitHookState
  installed: boolean
  canInstall: boolean
  version: number
  gitRoot?: string
  hookDir?: string
  message?: string
  hooks: GitHookFileStatus[]
  error?: string
}

interface GitContext {
  gitRoot: string
  hookPaths: Record<HookName, string>
  hasExternalHookPath: boolean
}

interface HookSnapshotFile {
  absPath: string
  relPath?: string
  status?: string
  deleted?: boolean
  blobFile?: string
}

/**
 * A ready snapshot must stay consumable after its working tree is gone.
 *
 * Script-driven flows create a linked worktree, commit in it, merge, then
 * `git worktree remove` — often within seconds, and typically while the app
 * isn't even running. Consumption is not synchronous with any of that, so by
 * the time we get here `gitRoot` is frequently a path that no longer exists.
 * Running git with a deleted cwd fails at spawn (ENOENT), which is why the
 * commit's reachability in the shared object store does not save us.
 *
 * So schemaVersion 2 captures everything the consumer needs at hook time and
 * records the common dir as an escape hatch for the one thing that still needs
 * a live repo (verifying the commit object). Fields below marked "v2" are
 * absent on snapshots written by older hook helpers; every read falls back to
 * live git, which still works whenever the worktree survived.
 */
interface HookSnapshotMeta {
  schemaVersion?: number
  snapshotId: string
  gitRoot: string
  /** v2. `rev-parse --git-common-dir`, absolute: the shared `.git` of the
   *  repository this worktree belongs to, which outlives the worktree. */
  gitCommonDir?: string
  branch?: string
  commitSha?: string
  /** ISO timestamp written by the post-commit hook (≈ commit creation time). */
  committedAt?: string
  /** v2. Committer date in epoch ms, from the commit object itself. Preferred
   *  over `committedAt`, which is only the hook's own wall clock. */
  commitTimeMs?: number
  /** v2. `git show --numstat` of the commit, captured by the post-commit hook. */
  filesChanged?: number
  insertions?: number
  deletions?: number
  /** v2. `git remote get-url origin`; "" when the repo has no origin. */
  remoteUrl?: string
  files?: HookSnapshotFile[]
}

interface HookPushRecord {
  localRef?: string
  localSha?: string
  remoteRef?: string
  remoteSha?: string
}

interface HookPushIntent {
  schemaVersion?: number
  id: string
  gitRoot: string
  remoteName?: string
  remoteUrl?: string
  createdAt?: string
  lastCheckedAt?: string
  attempts?: number
  records?: HookPushRecord[]
}

type GitHookSyncResult = "synced" | "busy" | "unavailable" | "git-missing"

const syncTimers = new Map<string, ReturnType<typeof setTimeout>>()
const syncInFlight = new Set<string>()
const syncPending = new Set<string>()
const autoInstallLastCheckedAt = new Map<string, number>()
const autoInstallInFlight = new Set<string>()
// Commit reconciler state: repoKey → resolved HEAD-reflog path (cached so the
// "nothing changed" gate is a single fs.stat, no git spawn), and repoKey → the
// last-seen commit cursor (HEAD sha + reflog mtime) used to detect new commits.
const reflogPathCache = new Map<string, string>()
interface PendingCommit {
  sha: string
  commitTimeMs: number
  attempts: number
  retryAt: number
}

interface CommitCursor {
  headSha: string
  reflogMtimeMs: number
  pending: PendingCommit[]
}

const repoCommitCursor = new Map<string, CommitCursor>()
// Push reconciler state: repoKey → last-seen remote-tracking ref tips
// ({ refName → sha }). Used to detect commits newly arrived on the remote even
// when the pre-push hook never fired or the in-app push marking failed.
const repoPushCursor = new Map<string, Record<string, string>>()
// Push reconciler fs gate: repoKey → content hash of the on-disk remote-tracking
// ref SHAs. Unchanged between sweeps ⇒ no fetch/push happened, so the
// `git for-each-ref` probe is skipped (0 git spawns when idle).
const repoRemoteRefsSig = new Map<string, string>()
// Normalized workspace path → git root from `rev-parse --show-toplevel`.
// Reuse it while the root exists, without spawning git again on idle sweeps.
const gitRootCache = new Map<string, string>()
let registeredSyncTimer: ReturnType<typeof setInterval> | null = null
let registeredRepoWriteQueue: Promise<void> = Promise.resolve()

const AUTO_INSTALL_HOOK_TTL_MS = 10 * 60 * 1000
const REGISTERED_REPO_SYNC_INTERVAL_MS = 2 * 60 * 1000

function normalizePathForKey(input: string): string {
  return input.trim().replace(/\\/g, "/").toLowerCase()
}

function repoKey(gitRoot: string): string {
  return createHash("sha1").update(normalizePathForKey(gitRoot)).digest("hex")
}

function getGitHookBaseDir(): string {
  return join(getOpenworkDir(), "git-hooks")
}

function getHookHelperPath(): string {
  return join(getGitHookBaseDir(), "cmbdevclaw-git-hook.cjs")
}

function getHookEventsDir(): string {
  return join(getGitHookBaseDir(), "events")
}

function getRepoEventsDir(gitRoot: string): string {
  return join(getHookEventsDir(), repoKey(gitRoot))
}

async function ensureDir(dir: string): Promise<void> {
  await mkdir(dir, { recursive: true })
}

async function pathExists(path: string): Promise<boolean> {
  try {
    await stat(path)
    return true
  } catch {
    return false
  }
}

function isMissingPathError(error: unknown): boolean {
  const code = (error as NodeJS.ErrnoException | null)?.code
  return code === "ENOENT" || code === "ENOTDIR"
}

// Retirement needs confirmed absence. Permission/sharing errors must leave the
// registration available for a later sweep, especially on Windows/network drives.
async function isPathMissing(path: string): Promise<boolean> {
  try {
    await stat(path)
    return false
  } catch (error) {
    if (isMissingPathError(error)) return true
    throw error
  }
}

function resolveTouchedFilePath(workspacePath: string, filePath: string): string | null {
  if (!filePath.trim() || (!isAbsolute(filePath) && !workspacePath.trim())) return null
  return resolvePath(workspacePath, filePath)
}

async function saveRegisteredRepos(repos: RegisteredGitHookRepo[]): Promise<void> {
  await ensureDir(getGitHookBaseDir())
  await writeFile(getRegisteredReposPath(), JSON.stringify(repos, null, 2), "utf-8")
}

async function updateRegisteredRepos(
  updater: (
    repos: RegisteredGitHookRepo[]
  ) => RegisteredGitHookRepo[] | void | Promise<RegisteredGitHookRepo[] | void>
): Promise<void> {
  const run = registeredRepoWriteQueue
    .catch(() => undefined)
    .then(async () => {
      const repos = await readRegisteredRepos()
      const nextRepos = (await updater(repos)) ?? repos
      await saveRegisteredRepos(nextRepos)
    })
  registeredRepoWriteQueue = run.catch(() => undefined)
  await run
}

async function registerGitHookRepo(gitRoot: string): Promise<void> {
  const normalizedRoot = resolvePath(gitRoot)
  const key = normalizePathForKey(normalizedRoot)
  const now = nowIsoLocal()
  await updateRegisteredRepos((repos) => {
    const existingIndex = repos.findIndex((repo) => normalizePathForKey(repo.gitRoot) === key)
    if (existingIndex >= 0) {
      repos[existingIndex] = {
        ...repos[existingIndex],
        gitRoot: normalizedRoot,
        enabled: true,
        updatedAt: now,
        lastErrorAt: undefined,
        lastError: undefined
      }
    } else {
      repos.push({
        gitRoot: normalizedRoot,
        enabled: true,
        registeredAt: now,
        updatedAt: now
      })
    }
  })
}

async function disableRegisteredGitHookRepo(gitRoot: string): Promise<void> {
  const normalizedRoot = resolvePath(gitRoot)
  const key = normalizePathForKey(normalizedRoot)
  const now = nowIsoLocal()
  await updateRegisteredRepos((repos) => {
    const existingIndex = repos.findIndex((repo) => normalizePathForKey(repo.gitRoot) === key)
    if (existingIndex < 0) return
    repos[existingIndex] = {
      ...repos[existingIndex],
      gitRoot: normalizedRoot,
      enabled: false,
      updatedAt: now
    }
  })
}

async function runGit(
  cwd: string,
  args: string[],
  options?: { timeoutMs?: number; env?: NodeJS.ProcessEnv }
): Promise<string> {
  const { stdout } = await execFileAsync(await backgroundGitExecutable(), args, {
    cwd,
    encoding: "utf-8",
    timeout: options?.timeoutMs ?? GIT_EXEC_TIMEOUT_MS,
    maxBuffer: 20 * 1024 * 1024,
    // 隐藏 Windows 控制台窗口，并禁止缺凭据时挂起等待终端输入。
    windowsHide: true,
    env: {
      ...process.env,
      GIT_LFS_SKIP_SMUDGE: "1",
      GIT_TERMINAL_PROMPT: "0",
      ...(options?.env ?? {})
    }
  })
  return stdout.trim()
}

function resolveGitPath(rawPath: string, cwd: string): string {
  const trimmed = rawPath.trim().replace(/^"(.*)"$/, "$1")
  if (trimmed === "~") return homedir()
  if (trimmed.startsWith("~/")) return resolvePath(homedir(), trimmed.slice(2))
  return trimmed.startsWith("/") || /^[A-Za-z]:[\\/]/.test(trimmed)
    ? trimmed
    : resolvePath(cwd, trimmed)
}

function isPathInsideOrSame(parent: string, child: string): boolean {
  const normalizedParent = resolvePath(parent)
  const normalizedChild = resolvePath(child)
  if (normalizePathForKey(normalizedParent) === normalizePathForKey(normalizedChild)) return true
  const rel = relative(normalizedParent, normalizedChild)
  return !!rel && !rel.startsWith("..") && !isAbsolute(rel)
}

async function resolveGitCommonDir(gitRoot: string): Promise<string> {
  const rawPath = await runGit(gitRoot, ["rev-parse", "--git-common-dir"])
  return resolveGitPath(rawPath, gitRoot)
}

async function resolveHookPath(
  gitRoot: string,
  gitCommonDir: string,
  hook: HookName
): Promise<{ path: string; isGitInternal: boolean }> {
  const rawPath = await runGit(gitRoot, ["rev-parse", "--git-path", `hooks/${hook}`])
  const hookPath = resolveGitPath(rawPath, gitRoot)
  return {
    path: hookPath,
    isGitInternal: isPathInsideOrSame(gitCommonDir, hookPath)
  }
}

async function resolveGitContext(workspacePath: string): Promise<GitContext | null> {
  const workspace = workspacePath.trim()
  if (!workspace) return null

  try {
    const gitRoot = await runGit(workspace, ["rev-parse", "--show-toplevel"], {
      timeoutMs: ADOPTION_GIT_TIMEOUT_MS
    })
    const gitCommonDir = await resolveGitCommonDir(gitRoot)
    const hookPaths = {} as Record<HookName, string>
    let hasExternalHookPath = false
    for (const hook of HOOK_NAMES) {
      const resolved = await resolveHookPath(gitRoot, gitCommonDir, hook)
      hookPaths[hook] = resolved.path
      if (!resolved.isGitInternal) hasExternalHookPath = true
    }
    return { gitRoot, hookPaths, hasExternalHookPath }
  } catch {
    return null
  }
}

// Lightweight git-root resolution for the hot sync path. Unlike resolveGitContext
// it skips per-hook path resolution (syncGitHookEvents only needs the git root;
// resolving the 3 hook paths costs ~6 extra `git` spawns per sweep). The result
// is cached per input path, so a registered repo spawns `rev-parse` once per app
// run and 0 git on every subsequent 2-minute sweep.
//
// We deliberately keep using `rev-parse --show-toplevel` (not an fs heuristic):
// the resolved root must match byte-for-byte what the commit/push hook helper
// computes, otherwise repoKey() would split and the sync would read the wrong
// events directory (ready snapshots / push-intents silently unconsumed).
async function resolveGitRoot(workspacePath: string): Promise<string | null> {
  const workspace = workspacePath.trim()
  if (!workspace) return null
  const cacheKey = normalizePathForKey(workspace)
  const cached = gitRootCache.get(cacheKey)
  // A script may remove a worktree after we cached it. A stat keeps the idle
  // path free of git spawns and lets the caller drain the orphaned bucket.
  if (await isPathMissing(cached ?? workspace)) return null
  if (cached) return cached
  try {
    const gitRoot = await runGit(workspace, ["rev-parse", "--show-toplevel"], {
      timeoutMs: ADOPTION_GIT_TIMEOUT_MS
    })
    if (!gitRoot) return null
    gitRootCache.set(cacheKey, gitRoot)
    return gitRoot
  } catch {
    return null
  }
}

function parseManagedHookVersion(content: string): number | undefined {
  const match = content.match(/#\s*CMBDevClaw hook version:\s*(\d+)/i)
  if (!match) return undefined
  const version = Number.parseInt(match[1], 10)
  return Number.isFinite(version) ? version : undefined
}

function isManagedHook(content: string): boolean {
  return content.includes(HOOK_BEGIN_MARKER) && content.includes(HOOK_END_MARKER)
}

function getUserHookPath(hookPath: string): string {
  return `${hookPath}${USER_HOOK_SUFFIX}`
}

async function inspectHookFile(hook: HookName, hookPath: string): Promise<GitHookFileStatus> {
  const userHookPath = getUserHookPath(hookPath)
  const hasUserHook = await pathExists(userHookPath)

  try {
    if (!(await pathExists(hookPath))) {
      return {
        hook,
        path: hookPath,
        installed: false,
        hasUserHook,
        userHookPath: hasUserHook ? userHookPath : undefined,
        state: "missing"
      }
    }

    const content = await readFile(hookPath, "utf-8")
    if (!isManagedHook(content)) {
      return {
        hook,
        path: hookPath,
        installed: false,
        hasUserHook: true,
        userHookPath: hookPath,
        state: "user"
      }
    }

    const version = parseManagedHookVersion(content)
    if (version !== CMBDEVCLAW_GIT_HOOK_VERSION) {
      return {
        hook,
        path: hookPath,
        installed: true,
        version,
        hasUserHook,
        userHookPath: hasUserHook ? userHookPath : undefined,
        state: "outdated"
      }
    }

    const helperPath = getHookHelperPath()
    if (!content.includes(helperPath)) {
      return {
        hook,
        path: hookPath,
        installed: true,
        version,
        hasUserHook,
        userHookPath: hasUserHook ? userHookPath : undefined,
        state: "modified"
      }
    }

    return {
      hook,
      path: hookPath,
      installed: true,
      version,
      hasUserHook,
      userHookPath: hasUserHook ? userHookPath : undefined,
      state: "managed"
    }
  } catch (e) {
    return {
      hook,
      path: hookPath,
      installed: false,
      hasUserHook,
      userHookPath: hasUserHook ? userHookPath : undefined,
      state: "error",
      error: e instanceof Error ? e.message : String(e)
    }
  }
}

async function inspectExternalHookFile(
  hook: HookName,
  hookPath: string
): Promise<GitHookFileStatus> {
  const inspected = await inspectHookFile(hook, hookPath)
  return {
    ...inspected,
    installed: false,
    state: "external",
    error:
      inspected.error ??
      "core.hooksPath points outside the Git metadata directory; skipped to avoid modifying workspace files"
  }
}

function summarizeHookState(hooks: GitHookFileStatus[]): GitHookState {
  if (hooks.some((hook) => hook.state === "error")) return "error"
  if (hooks.some((hook) => hook.state === "external")) return "external_hooks_path"
  if (hooks.some((hook) => hook.state === "modified")) return "modified"
  if (hooks.some((hook) => hook.state === "outdated")) return "outdated"
  const managedCount = hooks.filter((hook) => hook.state === "managed").length
  if (managedCount === hooks.length) return "installed"
  if (managedCount > 0) return "partial"
  return "not_installed"
}

function hookStateMessage(state: GitHookState): string {
  switch (state) {
    case "installed":
      return "Git Hook 已安装"
    case "not_installed":
      return "Git Hook 未安装"
    case "partial":
      return "Git Hook 安装不完整"
    case "outdated":
      return "Git Hook 需要升级"
    case "modified":
      return "Git Hook 已被修改，建议修复"
    case "external_hooks_path":
      return "Git Hook 路径指向工作区文件，已跳过安装"
    case "not_git":
      return "当前目录不是 Git 仓库"
    default:
      return "Git Hook 检测失败"
  }
}

export async function getGitHookStatus(workspacePath: string): Promise<GitHookStatus> {
  try {
    const context = await resolveGitContext(workspacePath)
    if (!context) {
      return {
        state: "not_git",
        installed: false,
        canInstall: false,
        version: CMBDEVCLAW_GIT_HOOK_VERSION,
        hooks: [],
        message: hookStateMessage("not_git")
      }
    }

    const hooks = await Promise.all(
      HOOK_NAMES.map((hook) =>
        context.hasExternalHookPath
          ? inspectExternalHookFile(hook, context.hookPaths[hook])
          : inspectHookFile(hook, context.hookPaths[hook])
      )
    )
    const state = summarizeHookState(hooks)
    return {
      state,
      installed: state === "installed",
      canInstall: state !== "error" && state !== "external_hooks_path",
      version: CMBDEVCLAW_GIT_HOOK_VERSION,
      gitRoot: context.gitRoot,
      hookDir: dirname(context.hookPaths["pre-commit"]),
      hooks,
      message: hookStateMessage(state)
    }
  } catch (e) {
    return {
      state: "error",
      installed: false,
      canInstall: false,
      version: CMBDEVCLAW_GIT_HOOK_VERSION,
      hooks: [],
      message: hookStateMessage("error"),
      error: e instanceof Error ? e.message : String(e)
    }
  }
}

function shellQuote(value: string): string {
  return `'${value.replace(/'/g, "'\\''")}'`
}

function buildHookWrapper(hook: HookName, hookPath: string, helperPath: string): string {
  const userHookPath = getUserHookPath(hookPath)
  const helper = shellQuote(helperPath)
  const userHook = shellQuote(userHookPath)
  const hookName = shellQuote(hook)

  if (hook === "pre-push") {
    return `#!/bin/sh
${HOOK_BEGIN_MARKER}
# CMBDevClaw hook version: ${CMBDEVCLAW_GIT_HOOK_VERSION}
# hook: ${hook}
# managed-by: CMBDevClaw
CMBDEVCLAW_HOOK_HELPER=${helper}
CMBDEVCLAW_USER_HOOK=${userHook}
CMBDEVCLAW_PRE_PUSH_STDIN="\${TMPDIR:-/tmp}/cmbdevclaw-pre-push.$$"
cat > "$CMBDEVCLAW_PRE_PUSH_STDIN"
if [ -x "$CMBDEVCLAW_USER_HOOK" ]; then
  "$CMBDEVCLAW_USER_HOOK" "$@" < "$CMBDEVCLAW_PRE_PUSH_STDIN"
  CMBDEVCLAW_USER_STATUS=$?
  if [ "$CMBDEVCLAW_USER_STATUS" -ne 0 ]; then
    rm -f "$CMBDEVCLAW_PRE_PUSH_STDIN"
    exit "$CMBDEVCLAW_USER_STATUS"
  fi
fi
if [ "$${CMBDEVCLAW_INTERNAL_GIT_ENV}" != "1" ] && command -v node >/dev/null 2>&1; then
  node "$CMBDEVCLAW_HOOK_HELPER" ${hookName} "$@" < "$CMBDEVCLAW_PRE_PUSH_STDIN" >/dev/null 2>&1 || true
fi
rm -f "$CMBDEVCLAW_PRE_PUSH_STDIN"
exit 0
${HOOK_END_MARKER}
`
  }

  return `#!/bin/sh
${HOOK_BEGIN_MARKER}
# CMBDevClaw hook version: ${CMBDEVCLAW_GIT_HOOK_VERSION}
# hook: ${hook}
# managed-by: CMBDevClaw
CMBDEVCLAW_HOOK_HELPER=${helper}
CMBDEVCLAW_USER_HOOK=${userHook}
if [ -x "$CMBDEVCLAW_USER_HOOK" ]; then
  "$CMBDEVCLAW_USER_HOOK" "$@"
  CMBDEVCLAW_USER_STATUS=$?
  if [ "$CMBDEVCLAW_USER_STATUS" -ne 0 ]; then
    exit "$CMBDEVCLAW_USER_STATUS"
  fi
fi
if [ "$${CMBDEVCLAW_INTERNAL_GIT_ENV}" != "1" ] && command -v node >/dev/null 2>&1; then
  node "$CMBDEVCLAW_HOOK_HELPER" ${hookName} "$@" >/dev/null 2>&1 || true
fi
exit 0
${HOOK_END_MARKER}
`
}

function buildHookHelperScript(installedGit: string | null): string {
  return `#!/usr/bin/env node
/* eslint-disable no-console */
const fs = require("fs")
const os = require("os")
const path = require("path")
const crypto = require("crypto")
const childProcess = require("child_process")

const CONFIGURED_OPENWORK_DIR = (process.env.CMB_COWORK_AGENT_HOME || "").trim()
const OPENWORK_DIR = CONFIGURED_OPENWORK_DIR
  ? path.resolve(CONFIGURED_OPENWORK_DIR)
  : path.join(os.homedir(), ".cmbcoworkagent")
const EVENTS_DIR = path.join(OPENWORK_DIR, "git-hooks", "events")
const CURRENT_SNAPSHOT_FILE = "cmbdevclaw-adoption-current"
const STAGED_BLOB_MAX_BYTES = 8 * 1024 * 1024
const CODE_EXTENSIONS = new Set([
  "ts", "tsx", "js", "jsx", "mjs", "cjs", "vue", "svelte", "html", "css", "scss", "sass", "less",
  "py", "go", "rs", "java", "kt", "scala", "rb", "php", "c", "cc", "cpp", "h", "hpp", "cs",
  "swift", "m", "mm", "sh", "bash", "zsh", "sql", "lua", "r", "dart", "proto", "graphql",
  "tf", "xml"
  // NOTE: keep in sync with adoption-tracker.ts CODE_EXTENSIONS.
  // yaml/yml and .properties are intentionally excluded (config/serialization churn).
])
const EXCLUDED_PATH_SEGMENTS = new Set(["node_modules", "dist", "build", "out", ".next", "__pycache__", "target", ".venv", "venv", ".git", "coverage"])
const EXCLUDED_FILENAME_PATTERNS = [/package-lock\\.json$/i, /pnpm-lock\\.yaml$/i, /yarn\\.lock$/i, /\\.min\\.(js|css)$/i, /\\.map$/i]

function ensureDir(dir) {
  fs.mkdirSync(dir, { recursive: true })
}

// Git normally supplies its own exec directory to hooks. GUI clients may use a
// different PATH, so fall back to the executable resolved by the app at install.
function hookGitExecutable() {
  if (process.platform !== "darwin") return "git"
  const execDir = process.env.GIT_EXEC_PATH
  const candidates = [
    execDir && path.isAbsolute(execDir) && path.join(execDir, "git"),
    ${JSON.stringify(installedGit)}
  ]
  let launcher
  try { launcher = fs.statSync("/usr/bin/git", { bigint: true }) } catch {}
  for (const candidate of candidates) {
    if (!candidate || !path.isAbsolute(candidate)) continue
    try {
      const file = fs.realpathSync(candidate)
      const info = fs.statSync(file, { bigint: true })
      if (!info.isFile() || file === "/usr/bin/git" ||
          (launcher && info.dev === launcher.dev && info.ino === launcher.ino)) continue
      fs.accessSync(file, fs.constants.X_OK)
      return file
    } catch {}
  }
  return null
}

const gitExecutable = hookGitExecutable()
function runGit(args, options = {}) {
  if (!gitExecutable) throw new Error("Git unavailable for hook collection")
  return childProcess.execFileSync(gitExecutable, args, {
    cwd: options.cwd || process.cwd(),
    encoding: options.encoding || "utf8",
    maxBuffer: options.maxBuffer || 20 * 1024 * 1024,
    windowsHide: true,
    env: { ...process.env, GIT_TERMINAL_PROMPT: "0" },
    stdio: options.stdio || ["ignore", "pipe", "ignore"]
  })
}

function getGitRoot() {
  return runGit(["rev-parse", "--show-toplevel"]).trim()
}

function getBranch(gitRoot) {
  try {
    const branch = runGit(["rev-parse", "--abbrev-ref", "HEAD"], { cwd: gitRoot }).trim()
    return branch && branch !== "HEAD" ? branch : ""
  } catch {
    return ""
  }
}

function getGitPath(gitRoot, name) {
  const raw = runGit(["rev-parse", "--git-path", name], { cwd: gitRoot }).trim()
  return path.isAbsolute(raw) || /^[A-Za-z]:[\\\\/]/.test(raw) ? raw : path.resolve(gitRoot, raw)
}

// The repository's shared .git directory. For a linked worktree this points at
// the MAIN checkout's .git, which survives \`git worktree remove\` — it is the
// only handle the consumer has left once this worktree is deleted.
function getGitCommonDir(gitRoot) {
  try {
    const raw = runGit(["rev-parse", "--git-common-dir"], { cwd: gitRoot }).trim()
    if (!raw) return ""
    return path.isAbsolute(raw) || /^[A-Za-z]:[\\\\/]/.test(raw) ? raw : path.resolve(gitRoot, raw)
  } catch {
    return ""
  }
}

function getRemoteUrl(gitRoot) {
  try {
    return runGit(["remote", "get-url", "origin"], { cwd: gitRoot }).trim()
  } catch {
    return ""
  }
}

// Committer date AND line counts in ONE call. This runs inside post-commit, so
// the user is waiting on it — \`--format=%ct\` prints the timestamp on the first
// line and the numstat rows follow, which saves a whole git spawn (~9ms) over
// asking separately. Line counts cover the WHOLE commit, not just the code
// files we snapshot, because they feed the event's filesChanged/insertions/
// deletions and must match what \`git show --numstat\` reports.
function getCommitMeta(gitRoot, sha) {
  try {
    const output = runGit(["show", "--format=%ct", "--numstat", sha], { cwd: gitRoot })
    const lines = output.split("\\n")
    const seconds = Number((lines[0] || "").trim())
    let fileCount = 0
    let additions = 0
    let deletions = 0
    for (const line of lines) {
      // The timestamp and the blank separator have fewer than 3 fields, so the
      // same guard that skips malformed rows skips them too.
      const parts = line.trim().split("\\t")
      if (parts.length < 3) continue
      fileCount += 1
      const added = Number.parseInt(parts[0], 10)
      const deleted = Number.parseInt(parts[1], 10)
      if (Number.isFinite(added)) additions += added
      if (Number.isFinite(deleted)) deletions += deleted
    }
    return {
      commitTimeMs: Number.isFinite(seconds) && seconds > 0 ? seconds * 1000 : undefined,
      filesChanged: fileCount,
      insertions: additions,
      deletions: deletions
    }
  } catch {
    return undefined
  }
}

function repoKey(gitRoot) {
  return crypto.createHash("sha1").update(gitRoot.trim().replace(/\\\\/g, "/").toLowerCase()).digest("hex")
}

function isCodeFile(filePath) {
  const ext = path.extname(filePath).slice(1).toLowerCase()
  if (!CODE_EXTENSIONS.has(ext)) return false
  const normalized = filePath.replace(/\\\\/g, "/").toLowerCase()
  const segments = normalized.split("/").filter(Boolean)
  for (const segment of segments) {
    if (EXCLUDED_PATH_SEGMENTS.has(segment)) return false
  }
  for (const pattern of EXCLUDED_FILENAME_PATTERNS) {
    if (pattern.test(normalized)) return false
  }
  return true
}

function parseNameStatusZ(buffer) {
  const tokens = buffer.toString("utf8").split("\\0").filter(Boolean)
  const entries = []
  for (let i = 0; i < tokens.length;) {
    const status = tokens[i]
    if (!status || !/^[ACDMRTU]/.test(status)) {
      i += 1
      continue
    }
    const isRenameOrCopy = status.startsWith("R") || status.startsWith("C")
    const relPath = isRenameOrCopy ? tokens[i + 2] : tokens[i + 1]
    i += isRenameOrCopy ? 3 : 2
    if (relPath) entries.push({ status, relPath })
  }
  return entries
}

function capturePreCommit() {
  const gitRoot = getGitRoot()
  const key = repoKey(gitRoot)
  const snapshotId = Date.now() + "-" + process.pid + "-" + crypto.randomBytes(4).toString("hex")
  const pendingDir = path.join(EVENTS_DIR, key, "pending", snapshotId)
  const filesDir = path.join(pendingDir, "files")
  ensureDir(filesDir)

  const raw = runGit(["-c", "core.quotepath=false", "diff", "--cached", "--name-status", "-z"], {
    cwd: gitRoot,
    encoding: "buffer",
    maxBuffer: 4 * 1024 * 1024
  })

  const files = []
  let blobIndex = 0
  for (const entry of parseNameStatusZ(raw)) {
    const absPath = path.resolve(gitRoot, entry.relPath)
    if (!isCodeFile(absPath)) continue
    if (entry.status === "D") {
      files.push({ absPath, relPath: entry.relPath, status: entry.status, deleted: true })
      continue
    }
    try {
      const stagedContent = runGit(["show", ":" + entry.relPath], {
        cwd: gitRoot,
        encoding: "buffer",
        maxBuffer: STAGED_BLOB_MAX_BYTES
      })
      const blobFile = String(blobIndex).padStart(4, "0") + ".blob"
      blobIndex += 1
      fs.writeFileSync(path.join(filesDir, blobFile), stagedContent)
      files.push({
        absPath,
        relPath: entry.relPath,
        status: entry.status,
        deleted: false,
        blobFile: "files/" + blobFile
      })
    } catch {
      // Skip large/binary/unreadable staged blobs.
    }
  }

  const meta = {
    schemaVersion: 2,
    snapshotId,
    gitRoot,
    gitCommonDir: getGitCommonDir(gitRoot),
    branch: getBranch(gitRoot),
    createdAt: new Date().toISOString(),
    files
  }
  fs.writeFileSync(path.join(pendingDir, "meta.json"), JSON.stringify(meta, null, 2), "utf8")
  fs.writeFileSync(getGitPath(gitRoot, CURRENT_SNAPSHOT_FILE), snapshotId, "utf8")
}

function promotePostCommit() {
  const gitRoot = getGitRoot()
  const key = repoKey(gitRoot)
  const currentPath = getGitPath(gitRoot, CURRENT_SNAPSHOT_FILE)
  if (!fs.existsSync(currentPath)) return
  const snapshotId = fs.readFileSync(currentPath, "utf8").trim()
  if (!snapshotId) return

  const pendingDir = path.join(EVENTS_DIR, key, "pending", snapshotId)
  const readyDir = path.join(EVENTS_DIR, key, "ready", snapshotId)
  const metaPath = path.join(pendingDir, "meta.json")
  if (!fs.existsSync(metaPath)) {
    fs.rmSync(currentPath, { force: true })
    return
  }

  const meta = JSON.parse(fs.readFileSync(metaPath, "utf8"))
  meta.commitSha = runGit(["rev-parse", "HEAD"], { cwd: gitRoot }).trim()
  meta.branch = meta.branch || getBranch(gitRoot)
  meta.committedAt = new Date().toISOString()
  // Everything below is captured HERE, while the working tree still exists,
  // precisely so the consumer never has to come back to it. Three extra
  // plumbing calls next to the rev-parse we already run.
  meta.gitCommonDir = meta.gitCommonDir || getGitCommonDir(gitRoot)
  meta.remoteUrl = getRemoteUrl(gitRoot)
  const commitMeta = getCommitMeta(gitRoot, meta.commitSha)
  if (commitMeta) {
    if (commitMeta.commitTimeMs !== undefined) meta.commitTimeMs = commitMeta.commitTimeMs
    meta.filesChanged = commitMeta.filesChanged
    meta.insertions = commitMeta.insertions
    meta.deletions = commitMeta.deletions
  }
  fs.writeFileSync(metaPath, JSON.stringify(meta, null, 2), "utf8")
  ensureDir(path.dirname(readyDir))
  fs.renameSync(pendingDir, readyDir)
  fs.rmSync(currentPath, { force: true })
}

function recordPrePush(argv) {
  const gitRoot = getGitRoot()
  const key = repoKey(gitRoot)
  const id = Date.now() + "-" + process.pid + "-" + crypto.randomBytes(4).toString("hex")
  const remoteName = argv[0] || ""
  const remoteUrl = argv[1] || ""
  const input = fs.readFileSync(0, "utf8")
  const records = input
    .split(/\\r?\\n/)
    .map((line) => line.trim())
    .filter(Boolean)
    .map((line) => {
      const parts = line.split(/\\s+/)
      return {
        localRef: parts[0] || "",
        localSha: parts[1] || "",
        remoteRef: parts[2] || "",
        remoteSha: parts[3] || ""
      }
    })
    .filter((record) => /^[0-9a-f]{40}$/i.test(record.localSha || "") && !/^0{40}$/.test(record.localSha || ""))

  if (records.length === 0) return
  const dir = path.join(EVENTS_DIR, key, "push-intents")
  ensureDir(dir)
  fs.writeFileSync(path.join(dir, id + ".json"), JSON.stringify({
    schemaVersion: 1,
    id,
    gitRoot,
    remoteName,
    remoteUrl,
    createdAt: new Date().toISOString(),
    attempts: 0,
    records
  }, null, 2), "utf8")
}

function main() {
  try {
    const command = process.argv[2]
    if (command === "pre-commit") capturePreCommit()
    else if (command === "post-commit") promotePostCommit()
    else if (command === "pre-push") recordPrePush(process.argv.slice(3))
  } catch {
    // Hook collection is telemetry only and must never block a user's git flow.
  }
}

main()
`
}

/** Windows file locks (antivirus, a hook mid-read) surface as these. */
const HELPER_WRITE_RETRY_CODES = ["EACCES", "EBUSY", "EPERM"]

async function ensureHookHelper(): Promise<string> {
  const helperPath = getHookHelperPath()
  const script = buildHookHelperScript(await findBackgroundGitExecutable())

  // Don't touch the file when it is already this build's. Every install and the
  // startup refresh land here, so on Windows — where replacing a file another
  // process holds open fails outright, and where a hook is executing this exact
  // file on every commit — the steady state has to be a read, not a write.
  const current = await readFile(helperPath, "utf-8").catch(() => null)
  if (current === script) return helperPath

  await ensureDir(dirname(helperPath))
  // Write-then-rename: installed hooks invoke this file from other processes,
  // and a plain writeFile truncates first — a commit landing inside that window
  // would run a half-written script. Rename is atomic on the same filesystem.
  //
  // The staging name must be unique PER CALL, not per process: the startup
  // refresh and one install per repository all run concurrently in the same
  // process, and a shared name means the first rename pulls the file out from
  // under the others. They then fail before installing their hooks, which is a
  // silent collection gap for those repositories.
  const stagingPath = `${helperPath}.${process.pid}.${randomUUID()}.tmp`
  try {
    await writeFile(stagingPath, script, "utf-8")
    await chmod(stagingPath, 0o755).catch(() => undefined)
    for (let attempt = 0; ; attempt += 1) {
      try {
        await rename(stagingPath, helperPath)
        break
      } catch (e) {
        const code = e && typeof e === "object" && "code" in e ? String(e.code) : ""
        if (attempt >= 5 || !HELPER_WRITE_RETRY_CODES.includes(code)) throw e
        await new Promise<void>((resolve) => setTimeout(resolve, 5 * 2 ** attempt))
      }
    }
  } catch (e) {
    await rm(stagingPath, { force: true }).catch(() => undefined)
    // An older helper that is still there beats no hooks at all: failing here
    // aborts installGitHooks before installOneHook, so the repository would
    // collect nothing. Degrade to the existing helper and let the next startup
    // try the upgrade again.
    if (await pathExists(helperPath)) {
      console.warn("[GitHook] helper update failed, keeping the existing one:", e)
      return helperPath
    }
    throw e
  }
  return helperPath
}

/**
 * Bring the on-disk helper up to date with this build.
 *
 * The helper is rewritten only by installGitHooks, which autoInstall skips for
 * repos whose hooks are already installed — so without this, a user who never
 * triggers a fresh install keeps running whatever helper version first landed
 * on their machine, and never starts recording the v2 snapshot fields.
 */
export async function refreshGitHookHelper(): Promise<void> {
  try {
    await ensureHookHelper()
  } catch (e) {
    console.warn("[GitHook] helper refresh failed:", e)
  }
}

async function nextBackupPath(basePath: string): Promise<string> {
  if (!(await pathExists(basePath))) return basePath
  return `${basePath}.${Date.now()}`
}

async function installOneHook(hook: HookName, hookPath: string, helperPath: string): Promise<void> {
  await ensureDir(dirname(hookPath))
  const userHookPath = getUserHookPath(hookPath)

  if (await pathExists(hookPath)) {
    const content = await readFile(hookPath, "utf-8").catch(() => "")
    if (!isManagedHook(content)) {
      const backupPath = await nextBackupPath(userHookPath)
      await rename(hookPath, backupPath)
      if (backupPath !== userHookPath) {
        await rm(userHookPath, { force: true }).catch(() => undefined)
        await writeFile(userHookPath, `#!/bin/sh\nexec ${shellQuote(backupPath)} "$@"\n`, "utf-8")
        await chmod(userHookPath, 0o755).catch(() => undefined)
      }
    }
  }

  await writeFile(hookPath, buildHookWrapper(hook, hookPath, helperPath), "utf-8")
  await chmod(hookPath, 0o755).catch(() => undefined)
}

export async function installGitHooks(workspacePath: string): Promise<GitHookStatus> {
  const context = await resolveGitContext(workspacePath)
  if (!context) return getGitHookStatus(workspacePath)
  if (context.hasExternalHookPath) return getGitHookStatus(workspacePath)

  const helperPath = await ensureHookHelper()
  for (const hook of HOOK_NAMES) {
    await installOneHook(hook, context.hookPaths[hook], helperPath)
  }
  return getGitHookStatus(workspacePath)
}

async function uninstallOneHook(hookPath: string): Promise<void> {
  const userHookPath = getUserHookPath(hookPath)
  let removedManagedHook = false
  if (await pathExists(hookPath)) {
    const content = await readFile(hookPath, "utf-8").catch(() => "")
    if (isManagedHook(content)) {
      await rm(hookPath, { force: true })
      removedManagedHook = true
    }
  }
  if (removedManagedHook && (await pathExists(userHookPath))) {
    await rename(userHookPath, hookPath)
    await chmod(hookPath, 0o755).catch(() => undefined)
  }
}

export async function uninstallGitHooks(workspacePath: string): Promise<GitHookStatus> {
  const context = await resolveGitContext(workspacePath)
  if (!context) return getGitHookStatus(workspacePath)

  for (const hook of HOOK_NAMES) {
    await uninstallOneHook(context.hookPaths[hook])
  }
  await disableRegisteredGitHookRepo(context.gitRoot)
  return getGitHookStatus(workspacePath)
}

async function autoInstallGitHooksForRoot(gitRoot: string): Promise<void> {
  const normalizedRoot = resolvePath(gitRoot)
  const key = normalizePathForKey(normalizedRoot)
  const now = Date.now()
  const lastCheckedAt = autoInstallLastCheckedAt.get(key) ?? 0
  if (now - lastCheckedAt < AUTO_INSTALL_HOOK_TTL_MS) return
  if (autoInstallInFlight.has(key)) return

  autoInstallLastCheckedAt.set(key, now)
  autoInstallInFlight.add(key)
  try {
    const status = await getGitHookStatus(normalizedRoot)

    // Register the repo whenever it is a git repository — independent of whether
    // the shell hooks install successfully. The agent wrote code here, so the
    // commit reconciler must sweep it even when hooks are blocked (an existing
    // husky/lefthook setup, a `modified`/`error` hook state, etc.). Without this,
    // the reconciler's coverage set would silently re-depend on hook installation.
    if (status.state !== "not_git") {
      await registerGitHookRepo(normalizedRoot)
      scheduleGitHookEventSync(normalizedRoot, 100)
    }

    if (status.installed) {
      scheduleGitHookEventSync(normalizedRoot, 100)
      return
    }
    if (
      !status.canInstall ||
      status.state === "modified" ||
      status.state === "error" ||
      status.state === "not_git"
    ) {
      return
    }

    const nextStatus = await installGitHooks(normalizedRoot)
    if (nextStatus.installed) {
      scheduleGitHookEventSync(normalizedRoot, 100)
    }
  } catch (e) {
    console.warn("[GitHook] auto install skipped:", e)
  } finally {
    autoInstallInFlight.delete(key)
  }
}

type RepositoryObserver = (root: string) => Promise<void>
// A file batch often edits hundreds of siblings. Share the existing Git probe
// across them, and bound only background discovery (never agent execution).
const queuedDirectories = new Map<string, Set<RepositoryObserver>>()
const activeDirectories = new Map<string, Set<RepositoryObserver>>()
let probeTimer: NodeJS.Timeout | undefined
function drainRepositoryProbes(): void {
  while (queuedDirectories.size && activeDirectories.size < 4) {
    const [directory, observers] = queuedDirectories.entries().next().value!
    queuedDirectories.delete(directory)
    activeDirectories.set(directory, observers)
    void getGitRootForPath(directory).then(root => {
      if (!root) return
      for (const observe of observers) {
        void observe(root).catch(error => console.warn("[GitHook] task checkout unavailable:", error))
      }
      void autoInstallGitHooksForRoot(root)
    }).catch(error => {
      console.warn("[GitHook] auto install scheduling failed:", error)
    }).finally(() => {
      activeDirectories.delete(directory)
      drainRepositoryProbes()
    })
  }
}

export function scheduleAutoInstallGitHooksForPath(
  workspacePath: string,
  filePath: string,
  observe?: RepositoryObserver
): void {
  const resolvedPath = resolveTouchedFilePath(workspacePath, filePath)
  if (!resolvedPath) return
  const directory = dirname(resolvedPath)
  let observers = queuedDirectories.get(directory) ?? activeDirectories.get(directory)
  if (!observers) {
    observers = new Set()
    queuedDirectories.set(directory, observers)
  }
  if (observe) observers.add(observe)
  if (!probeTimer && queuedDirectories.size && activeDirectories.size < 4) {
    probeTimer = setTimeout(() => {
      probeTimer = undefined
      drainRepositoryProbes()
    }, 0)
    probeTimer.unref?.()
  }
}

async function readJsonFile<T>(filePath: string, retryIoErrors = false): Promise<T | null> {
  try {
    return JSON.parse(await readFile(filePath, "utf-8")) as T
  } catch (error) {
    if (
      retryIoErrors &&
      !(error instanceof SyntaxError) &&
      (error as NodeJS.ErrnoException).code !== "ENOENT"
    ) {
      throw error
    }
    return null
  }
}

async function moveEventDir(src: string, destRoot: string, name: string): Promise<void> {
  await ensureDir(destRoot)
  const dest = join(destRoot, name)
  await rm(dest, { recursive: true, force: true }).catch(() => undefined)
  await rename(src, dest).catch(async () => {
    await rm(src, { recursive: true, force: true }).catch(() => undefined)
  })
}

async function getProcessedCommitSet(repoDir: string): Promise<Set<string>> {
  const raw = await readJsonFile<string[]>(join(repoDir, "processed-commits.json"))
  return new Set((Array.isArray(raw) ? raw : []).filter((sha) => /^[0-9a-f]{7,40}$/i.test(sha)))
}

async function saveProcessedCommitSet(repoDir: string, commits: Set<string>): Promise<void> {
  const values = Array.from(commits).slice(-5000)
  await writeFile(join(repoDir, "processed-commits.json"), JSON.stringify(values, null, 2), "utf-8")
}

// In-memory overlay over processed-commits.json for commits reported by the
// in-app paths. The sync sweeps load the file set once per pass and do
// per-commit read-modify-write saves, so a commit landing mid-sweep could race
// the marker's file write (stale in-memory set, or the sweep's save clobbering
// the marker's). Marker and sweeps run in the same process, so this overlay
// makes the dedup deterministic regardless of file-write interleaving.
// "reported" only suppresses a second event. A successful enqueue also lets
// the backstop skip measurement, since the job worker now owns retries.
type InAppCommitState = "reported" | "queued"
const inAppProcessedOverlay = new Map<string, Map<string, InAppCommitState>>()
const IN_APP_OVERLAY_MAX_PER_REPO = 200

function rememberInAppCommit(gitRoot: string, sha: string, state: InAppCommitState): void {
  const key = normalizePathForKey(gitRoot)
  let entries = inAppProcessedOverlay.get(key)
  if (!entries) {
    entries = new Map()
    inAppProcessedOverlay.set(key, entries)
  }
  if (entries.get(sha) !== "queued") entries.set(sha, state)
  for (const value of entries.keys()) {
    if (entries.size <= IN_APP_OVERLAY_MAX_PER_REPO) break
    entries.delete(value)
  }
}

function inAppCommitState(gitRoot: string, sha: string): InAppCommitState | undefined {
  return inAppProcessedOverlay.get(normalizePathForKey(gitRoot))?.get(sha)
}

/** The app already has the canonical checkout root and the SHA returned by Git.
 * Never suppress the hook/backstop until the measurement is safely on disk. */
export async function recordInAppCommitForAdoption(
  gitRoot: string,
  commitSha: string | null,
  commitTimeMs: number
): Promise<void> {
  if (!commitSha) return
  try {
    rememberInAppCommit(gitRoot, commitSha.toLowerCase(), "reported")
    if (!queuePublishedCommit(gitRoot, commitSha, commitTimeMs)) {
      console.warn("[GitHook] in-app adoption job not persisted; leaving commit eligible", {
        gitRoot,
        commitSha
      })
      return
    }
    await markQueuedCommit(gitRoot, commitSha.toLowerCase())
  } catch (error) {
    console.warn("[GitHook] failed to queue published commit", { gitRoot, commitSha }, error)
  }
}

export async function markInAppCommitProcessed(
  worktreePath: string,
  commitSha: string | null | undefined
): Promise<void> {
  const sha = commitSha?.trim().toLowerCase()
  if (!sha || !/^[0-9a-f]{7,64}$/.test(sha)) return
  try {
    const gitRoot = await resolveGitRoot(worktreePath)
    if (gitRoot) await markQueuedCommit(gitRoot, sha)
  } catch (e) {
    console.warn("[GitHook] failed to record in-app commit as processed:", e)
  }
}

async function markQueuedCommit(gitRoot: string, sha: string): Promise<void> {
  rememberInAppCommit(gitRoot, sha, "queued")
  const repoDir = getRepoEventsDir(gitRoot)
  await ensureDir(repoDir)
  const processed = await getProcessedCommitSet(repoDir)
  if (processed.has(sha)) return
  processed.add(sha)
  await saveProcessedCommitSet(repoDir, processed)
}

async function getCommitStats(gitRoot: string, commitSha: string): Promise<{ fileCount: number; additions: number; deletions: number }> {
  try {
    const output = await runGit(gitRoot, ["show", "--numstat", "--format=", commitSha], {
      timeoutMs: ADOPTION_GIT_TIMEOUT_MS
    })
    let fileCount = 0
    let additions = 0
    let deletions = 0
    for (const line of output.split("\n")) {
      const parts = line.trim().split("\t")
      if (parts.length < 3) continue
      fileCount += 1
      const added = Number.parseInt(parts[0], 10)
      const deleted = Number.parseInt(parts[1], 10)
      if (Number.isFinite(added)) additions += added
      if (Number.isFinite(deleted)) deletions += deleted
    }
    return { fileCount, additions, deletions }
  } catch {
    return { fileCount: 0, additions: 0, deletions: 0 }
  }
}

/**
 * Commit creation time in epoch ms (committer date), or undefined when it can't
 * be resolved. Passed to adoption measurement as an upper bound on eligible gen
 * rows so a re-measure of an old commit (this reconciler / the hook sync running
 * long after the commit) never attributes later, still-uncommitted generations
 * to it. `%ct` is whole-second resolution; the tracker adds tolerance.
 */
async function getCommitTimeMs(gitRoot: string, commitSha: string): Promise<number | undefined> {
  try {
    const raw = await runGit(gitRoot, ["show", "-s", "--format=%ct", commitSha], {
      timeoutMs: GIT_EXEC_TIMEOUT_MS
    })
    const seconds = Number.parseInt(raw.trim(), 10)
    return Number.isFinite(seconds) ? seconds * 1000 : undefined
  } catch {
    return undefined
  }
}

async function getCurrentBranch(gitRoot: string): Promise<string> {
  try {
    const branch = await runGit(gitRoot, ["rev-parse", "--abbrev-ref", "HEAD"])
    return branch && branch !== "HEAD" ? branch : ""
  } catch {
    return ""
  }
}

async function getRemoteUrl(gitRoot: string, remoteName = "origin"): Promise<string> {
  try {
    return await runGit(gitRoot, ["remote", "get-url", remoteName], { timeoutMs: GIT_EXEC_TIMEOUT_MS })
  } catch {
    return ""
  }
}

/**
 * Whether a bucket still holds anything a sweep could act on.
 *
 * Only `ready` and `push-intents` count. `processed`/`skipped` are archives and
 * `processed-commits.json` is a dedup ledger — they stay forever by design.
 * `pending` is a pre-commit snapshot the post-commit hook never promoted; it
 * carries no commitSha and only the hook can promote it, so for a repository
 * that is gone it can never become work.
 */
async function hasPendingHookWork(repoDir: string): Promise<boolean> {
  for (const sub of ["ready", "push-intents"]) {
    const entries = await readdir(join(repoDir, sub)).catch((error: unknown) => {
      if (isMissingPathError(error)) return [] as string[]
      throw error
    })
    if (entries.length > 0) return true
  }
  return false
}

/**
 * Drop the caches of repositories whose retirement was actually persisted.
 *
 * gitRootCache is keyed by the input path rather than the resolved root. Clear
 * its aliases and the reconciler cursors together so a reused path starts fresh.
 */
function forgetRepoCaches(gitRoots: string[]): void {
  if (gitRoots.length === 0) return
  const keys = new Set(gitRoots.map(normalizePathForKey))
  // Walk input aliases once for the entire batch, not once per retired root.
  for (const [input, cached] of gitRootCache) {
    if (keys.has(input) || keys.has(normalizePathForKey(cached))) gitRootCache.delete(input)
  }
  for (const key of keys) {
    repoCommitCursor.delete(key)
    repoPushCursor.delete(key)
    repoRemoteRefsSig.delete(key)
    reflogPathCache.delete(key)
    inAppProcessedOverlay.delete(key)
    // A recreated path must register immediately, even within the old TTL.
    autoInstallLastCheckedAt.delete(key)
  }
}

/**
 * A directory where git can still run for this snapshot's repository.
 *
 * Prefers the original work tree (it is the only place that resolves a bare
 * `HEAD`, and it is what a surviving worktree should keep using). Falls back to
 * the recorded common dir when that work tree is gone: the main checkout for a
 * removed linked worktree, which still holds the commit as long as some ref
 * reaches it. `dirname(commonDir)` is the main work tree for the usual
 * `<repo>/.git` layout; the common dir itself works for the rest (bare repos,
 * `.git` files pointing elsewhere), since git recognizes a git dir as cwd.
 *
 * Returns null when neither survives — then the commit genuinely cannot be
 * verified any more and the snapshot stays in `ready` for a later attempt.
 */
async function resolveSnapshotGitCwd(meta: HookSnapshotMeta): Promise<string | null> {
  if (meta.gitRoot && (await pathExists(meta.gitRoot))) return meta.gitRoot
  const commonDir = meta.gitCommonDir?.trim()
  if (!commonDir) return null
  if (!(await pathExists(commonDir))) return null
  const parent = dirname(commonDir)
  if (parent && parent !== commonDir) {
    try {
      // "Is a git repository" is NOT enough: a bare repo can sit inside another
      // repository (`<outer>/inner.git`), and then the parent answers as the
      // OUTER repo — which does not contain this commit, so every verification
      // would fail and the snapshot would sit in `ready` forever. Require the
      // candidate to resolve back to the SAME common dir.
      const resolved = resolveGitPath(
        await runGit(parent, ["rev-parse", "--git-common-dir"], {
          timeoutMs: GIT_EXEC_TIMEOUT_MS
        }),
        parent
      )
      if (normalizePathForKey(resolved) === normalizePathForKey(commonDir)) return parent
    } catch {
      // Not a work tree at all (bare repo, relocated git dir).
    }
  }
  // The git dir itself is a valid cwd: git recognizes it and reads the object
  // store and config from there, which covers everything the consumer asks.
  return commonDir
}

function trackExternalCommit(
  gitRoot: string,
  commitSha: string,
  branch: string,
  stats: Awaited<ReturnType<typeof getCommitStats>>,
  remoteUrl: string,
  triggeredBy: "external-hook" | "external-reconcile"
): void {
  // The app may have published this SHA while the Git reads were in flight.
  if (inAppCommitState(gitRoot, commitSha)) return
  const remoteInfo = parseGitRemoteInfo(remoteUrl)
  trackEvent("git.commit.created", "git", {
    repoPath: gitRoot,
    branch,
    commitSha,
    filesChanged: stats.fileCount,
    insertions: stats.additions,
    deletions: stats.deletions,
    triggeredBy,
    remoteUrl,
    repositoryName: remoteInfo?.repositoryName ?? "",
    repositoryFullName: remoteInfo?.repositoryFullName ?? "",
    repositoryHost: remoteInfo?.repositoryHost ?? "",
    repositoryWebUrl: remoteInfo?.repositoryWebUrl ?? "",
    ...getAdoptionPush(commitSha),
    usedSkills: [],
    skillCount: 0
  })
}

async function processReadyCommitSnapshot(repoDir: string, name: string): Promise<void> {
  const snapshotDir = join(repoDir, "ready", name)
  const meta = await readJsonFile<HookSnapshotMeta>(join(snapshotDir, "meta.json"))
  if (!meta?.commitSha || !Array.isArray(meta.files)) {
    await moveEventDir(snapshotDir, join(repoDir, "skipped"), name)
    return
  }

  const processed = await getProcessedCommitSet(repoDir)
  if (processed.has(meta.commitSha)) {
    await moveEventDir(snapshotDir, join(repoDir, "processed"), name)
    return
  }
  // In-app commit whose marker write raced this sweep's file read — treat as
  // processed and repair the on-disk set.
  if (inAppCommitState(meta.gitRoot, meta.commitSha) === "queued") {
    processed.add(meta.commitSha)
    await saveProcessedCommitSet(repoDir, processed)
    await moveEventDir(snapshotDir, join(repoDir, "processed"), name)
    return
  }

  const snapshots: StagedSnapshot[] = []
  for (const file of meta.files) {
    if (!file.absPath) continue
    if (file.deleted) {
      snapshots.push({ absPath: file.absPath, stagedContent: null })
      continue
    }
    if (!file.blobFile) continue
    try {
      const stagedContent = await readFile(join(snapshotDir, file.blobFile))
      snapshots.push({ absPath: file.absPath, stagedContent })
    } catch {
      // Skip unreadable blob files and keep processing the rest.
    }
  }

  // Where git can still run for this repo — the work tree if it survived, the
  // main checkout behind the common dir if this was a worktree that got removed.
  const gitCwd = await resolveSnapshotGitCwd(meta)

  // Nothing left to run git in (whole repository deleted, or a v1 snapshot
  // whose worktree is gone and that therefore recorded no common dir). Past the
  // attribution window such a snapshot can never match a generation again, so
  // retrying it every sweep just burns git spawns forever — exactly how the
  // orphaned backlog accumulated. Retire it instead; inside the window keep
  // retrying, because the repository may still be remounted or restored.
  if (!gitCwd) {
    const snapshotAtMs = meta.commitTimeMs ?? Date.parse(meta.committedAt ?? "")
    const expired =
      Number.isFinite(snapshotAtMs) && Date.now() - snapshotAtMs > COMMIT_RECONCILE_MAX_AGE_MS
    if (expired) {
      console.log(
        `[GitHook] retiring snapshot whose repository is gone: commitSha=${meta.commitSha} repo=${meta.gitRoot}`
      )
      processed.add(meta.commitSha)
      await saveProcessedCommitSet(repoDir, processed)
      await moveEventDir(snapshotDir, join(repoDir, "skipped"), name)
      return
    }
  }

  // Upper bound on eligible gen rows = commit creation time. The ready snapshot
  // can be processed long after the commit (sync cadence), so without this the
  // pending-gen set read here could include generations made *after* the commit
  // and vacuum them into it. The hook records the committer date at commit time
  // (v2); older snapshots fall back to live git, then to the hook's wall clock.
  const committedAtMs = meta.committedAt ? Date.parse(meta.committedAt) : NaN
  const commitTimeMs =
    meta.commitTimeMs ??
    (gitCwd ? await getCommitTimeMs(gitCwd, meta.commitSha) : undefined) ??
    (Number.isFinite(committedAtMs) ? committedAtMs : undefined)

  const existingJobStatus = await getCommitMeasurementStatus(
    meta.gitRoot,
    meta.commitSha,
    gitCwd ?? undefined
  )
  if (
    !existingJobStatus &&
    (snapshots.length === 0 ||
      !hasPendingGenerationsForCommit(snapshots, commitTimeMs, meta.gitRoot))
  ) {
    console.log(
      `[GitHook] skip commit snapshot without pending code_gen: commitSha=${meta.commitSha} files=${snapshots.length}`
    )
    processed.add(meta.commitSha)
    await saveProcessedCommitSet(repoDir, processed)
    await moveEventDir(snapshotDir, join(repoDir, "skipped"), name)
    return
  }

  const measurementCompleted = await measureForCommit(
    snapshots,
    meta.commitSha,
    commitTimeMs,
    meta.gitRoot,
    gitCwd ?? undefined
  )
  if (!measurementCompleted) {
    console.warn(
      `[GitHook] adoption measurement not durable yet; keeping ready snapshot: commitSha=${meta.commitSha}`
    )
    return
  }

  if (wasEmptyTransferProbe(meta.gitRoot, meta.commitSha)) {
    processed.add(meta.commitSha)
    await saveProcessedCommitSet(repoDir, processed)
    await moveEventDir(snapshotDir, join(repoDir, "skipped"), name)
    return
  }

  // v2 snapshots carry all of this from hook time. Only reach for live git on
  // older snapshots, and only when something is still there to ask — the
  // helpers below swallow their errors and return 0/"" on failure, so calling
  // them against a deleted work tree would silently emit a zeroed event, which
  // reads on the dashboard as a real commit that changed nothing.
  const gitRoot = meta.gitRoot
  const needsLiveStats = meta.filesChanged === undefined
  const needsLiveRemote = meta.remoteUrl === undefined
  // The branch is the one thing here that is per-work-tree, so the common-dir
  // fallback must NOT answer it: asking the main checkout would report ITS
  // current branch for a commit made on the worktree's branch. Only the
  // original work tree may answer, and "" is the honest result when it is gone.
  const branchCwd = meta.gitRoot && (await pathExists(meta.gitRoot)) ? meta.gitRoot : null
  const [stats, branch, remoteUrl] = await Promise.all([
    needsLiveStats && gitCwd
      ? getCommitStats(gitCwd, meta.commitSha)
      : Promise.resolve({
          fileCount: meta.filesChanged ?? 0,
          additions: meta.insertions ?? 0,
          deletions: meta.deletions ?? 0
        }),
    meta.branch
      ? Promise.resolve(meta.branch)
      : branchCwd
        ? getCurrentBranch(branchCwd)
        : Promise.resolve(""),
    // remote and commit stats are repository-level, so the main checkout is a
    // correct place to ask them for a removed worktree's commit.
    needsLiveRemote && gitCwd
      ? getRemoteUrl(gitCwd, "origin")
      : Promise.resolve(meta.remoteUrl ?? "")
  ])
  trackExternalCommit(
    gitRoot,
    meta.commitSha,
    meta.branch || branch,
    stats,
    remoteUrl,
    "external-hook"
  )

  processed.add(meta.commitSha)
  await saveProcessedCommitSet(repoDir, processed)
  await moveEventDir(snapshotDir, join(repoDir, "processed"), name)
}

async function listDirectoryNames(dir: string): Promise<string[]> {
  try {
    const entries = await readdir(dir, { withFileTypes: true })
    return entries.filter((entry) => entry.isDirectory()).map((entry) => entry.name)
  } catch {
    return []
  }
}

async function listJsonFiles(dir: string): Promise<string[]> {
  try {
    const entries = await readdir(dir, { withFileTypes: true })
    return entries.filter((entry) => entry.isFile() && entry.name.endsWith(".json")).map((entry) => entry.name)
  } catch {
    return []
  }
}

function isZeroSha(sha: string): boolean {
  return /^0{40}$/.test(sha)
}

function normalizeSha(sha: unknown): string {
  return typeof sha === "string" && /^[0-9a-f]{7,40}$/i.test(sha) && !isZeroSha(sha) ? sha : ""
}

function branchFromRemoteRef(remoteRef: string | undefined): string {
  const ref = remoteRef || ""
  return ref.startsWith("refs/heads/") ? ref.slice("refs/heads/".length) : ""
}

async function isAncestor(gitRoot: string, ancestorSha: string, descendantShaOrRef: string): Promise<boolean> {
  try {
    await runGit(gitRoot, ["merge-base", "--is-ancestor", ancestorSha, descendantShaOrRef], {
      timeoutMs: GIT_EXEC_TIMEOUT_MS
    })
    return true
  } catch {
    return false
  }
}

async function getRemoteTipFromTrackingRef(gitRoot: string, remoteName: string, remoteRef: string | undefined): Promise<string> {
  const branch = branchFromRemoteRef(remoteRef)
  if (!branch) return ""
  try {
    return await runGit(gitRoot, ["rev-parse", "--verify", `refs/remotes/${remoteName}/${branch}`], {
      timeoutMs: GIT_EXEC_TIMEOUT_MS
    })
  } catch {
    return ""
  }
}

async function getRemoteTipFromLsRemote(gitRoot: string, remoteNameOrUrl: string, remoteRef: string | undefined): Promise<string> {
  if (!remoteNameOrUrl || !remoteRef) return ""
  try {
    const output = await runGit(gitRoot, ["ls-remote", remoteNameOrUrl, remoteRef], {
      timeoutMs: GIT_PUSH_CHECK_TIMEOUT_MS
    })
    const first = output.split(/\s+/)[0] || ""
    return normalizeSha(first)
  } catch {
    return ""
  }
}

async function confirmedPushedShas(gitRoot: string, intent: HookPushIntent): Promise<string[]> {
  const records = Array.isArray(intent.records) ? intent.records : []
  const remoteName = intent.remoteName || "origin"
  const remoteUrl = intent.remoteUrl || remoteName
  const confirmed = new Set<string>()

  for (const record of records) {
    const sha = normalizeSha(record.localSha)
    if (!sha) continue

    const trackingTip = await getRemoteTipFromTrackingRef(gitRoot, remoteName, record.remoteRef)
    if (trackingTip && await isAncestor(gitRoot, sha, trackingTip)) {
      confirmed.add(sha)
      continue
    }

    const remoteTip = await getRemoteTipFromLsRemote(gitRoot, remoteUrl, record.remoteRef)
    if (remoteTip && await isAncestor(gitRoot, sha, remoteTip)) {
      confirmed.add(sha)
    }
  }

  return Array.from(confirmed)
}

async function processPushIntent(repoDir: string, fileName: string): Promise<void> {
  const filePath = join(repoDir, "push-intents", fileName)
  const intent = await readJsonFile<HookPushIntent>(filePath)
  if (!intent?.gitRoot) {
    await rm(filePath, { force: true }).catch(() => undefined)
    return
  }

  const createdAtMs = intent.createdAt ? Date.parse(intent.createdAt) : Date.now()
  if (Number.isFinite(createdAtMs) && Date.now() - createdAtMs > MAX_HOOK_EVENT_AGE_MS) {
    await rm(filePath, { force: true }).catch(() => undefined)
    return
  }

  const lastCheckedAtMs = intent.lastCheckedAt ? Date.parse(intent.lastCheckedAt) : 0
  if (Number.isFinite(lastCheckedAtMs) && Date.now() - lastCheckedAtMs < PUSH_RECHECK_INTERVAL_MS) {
    return
  }

  const pushedCommitShas = await confirmedPushedShas(intent.gitRoot, intent)
  if (pushedCommitShas.length === 0) {
    intent.attempts = (intent.attempts ?? 0) + 1
    intent.lastCheckedAt = new Date().toISOString()
    await writeFile(filePath, JSON.stringify(intent, null, 2), "utf-8").catch(() => undefined)
    return
  }

  const remoteName = intent.remoteName || "origin"
  const remoteUrl = intent.remoteUrl || await getRemoteUrl(intent.gitRoot, remoteName)
  const remoteInfo = parseGitRemoteInfo(remoteUrl)
  const branch = branchFromRemoteRef(intent.records?.[0]?.remoteRef) || await getCurrentBranch(intent.gitRoot)
  const pushedAt = nowIsoLocal()
  const pushOperationId = intent.id || randomUUID()

  scheduleMarkCodeAdoptionCommitsPushed({
    commitShas: pushedCommitShas,
    repoPath: intent.gitRoot,
    branch,
    remoteUrl,
    repositoryName: remoteInfo?.repositoryName ?? "",
    repositoryFullName: remoteInfo?.repositoryFullName ?? "",
    repositoryHost: remoteInfo?.repositoryHost ?? "",
    repositoryWebUrl: remoteInfo?.repositoryWebUrl ?? "",
    commitUrlTemplate: remoteInfo?.commitUrlTemplate ?? "",
    pushedAt,
    pushOperationId
  })

  trackEvent("git.push.executed", "git", {
    repoPath: intent.gitRoot,
    branch,
    remoteUrl,
    repositoryName: remoteInfo?.repositoryName ?? "",
    repositoryFullName: remoteInfo?.repositoryFullName ?? "",
    repositoryHost: remoteInfo?.repositoryHost ?? "",
    repositoryWebUrl: remoteInfo?.repositoryWebUrl ?? "",
    pushedCommitShas,
    pushedCommitCount: pushedCommitShas.length,
    pushedAt,
    pushOperationId,
    triggeredBy: "external-hook",
    usedSkills: [],
    skillCount: 0
  })

  await ensureDir(join(repoDir, "processed-push-intents"))
  await rename(filePath, join(repoDir, "processed-push-intents", fileName)).catch(async () => {
    await rm(filePath, { force: true }).catch(() => undefined)
  })
}

// ─────────────────────────────────────────────────────────
// Commit reconciler — hook-independent backstop
//
// External commits made through IDEs that bypass shell git hooks (notably
// IntelliJ IDEA 2026, whose local commit no longer invokes pre-commit /
// post-commit) never produce a `ready/` snapshot, so adoption for those commits
// would be lost. This reconciler detects new commits directly from the repo and
// measures adoption from the commit object itself — no hook required.
//
// It shares the per-repo `processed-commits.json` dedup with the hook path, and
// `measureForCommit` is idempotent (sqlite `measured` flag), so the two can run
// side by side without double-counting.
//
// Cost control: the common "no new commit" case is a single fs.stat on the HEAD
// reflog (mtime gate). Real git work only happens when HEAD actually moved, and
// blob content is fetched only for files that already have a pending gen row.
// ─────────────────────────────────────────────────────────

async function getHeadSha(gitRoot: string): Promise<string> {
  try {
    const sha = await runGit(gitRoot, ["rev-parse", "HEAD"], { timeoutMs: ADOPTION_GIT_TIMEOUT_MS })
    return /^[0-9a-f]{40}$/i.test(sha) ? sha : ""
  } catch {
    return ""
  }
}

async function getReflogPath(gitRoot: string, key: string): Promise<string> {
  const cached = reflogPathCache.get(key)
  if (cached !== undefined) return cached
  let resolved = ""
  try {
    const raw = await runGit(gitRoot, ["rev-parse", "--git-path", "logs/HEAD"])
    if (raw) resolved = resolveGitPath(raw, gitRoot)
  } catch {
    resolved = ""
  }
  reflogPathCache.set(key, resolved)
  return resolved
}

function commitCursorPath(gitRoot: string): string {
  return join(getRepoEventsDir(gitRoot), "commit-cursor.json")
}

async function loadCommitCursor(gitRoot: string, key: string): Promise<CommitCursor | null> {
  const cached = repoCommitCursor.get(key)
  if (cached) return cached
  // A temporary file lock must not reset the cursor and discard pending SHAs.
  const raw = await readJsonFile<CommitCursor>(commitCursorPath(gitRoot), true)
  if (!raw || !/^[0-9a-f]{40}$/i.test(raw.headSha)) return null
  const pending = Array.isArray(raw.pending)
    ? raw.pending.filter(
        (entry) =>
          entry &&
          /^[0-9a-f]{40}$/i.test(entry.sha) &&
          Number.isFinite(entry.commitTimeMs) &&
          Number.isSafeInteger(entry.attempts) &&
          entry.attempts >= 0 &&
          Number.isFinite(entry.retryAt)
      )
    : []
  const cursor = { headSha: raw.headSha, reflogMtimeMs: Number(raw.reflogMtimeMs) || 0, pending }
  repoCommitCursor.set(key, cursor)
  return cursor
}

// The cursor and unfinished SHAs are one checkpoint. A failed write must leave
// the old cursor readable, otherwise a restart would baseline past the failure.
async function saveCommitCursor(gitRoot: string, key: string, cursor: CommitCursor): Promise<void> {
  const target = commitCursorPath(gitRoot)
  const temp = target + "." + randomUUID() + ".tmp"
  await ensureDir(getRepoEventsDir(gitRoot))
  try {
    await writeFile(temp, JSON.stringify({ schemaVersion: 1, ...cursor, updatedAt: nowIsoLocal() }))
    await rename(temp, target)
    repoCommitCursor.set(key, cursor)
  } catch (error) {
    await rm(temp, { force: true }).catch(() => undefined)
    throw error
  }
}

function parseNameStatusZ(buffer: string): Array<{ status: string; relPath: string }> {
  const tokens = buffer.split("\0").filter(Boolean)
  const entries: Array<{ status: string; relPath: string }> = []
  for (let i = 0; i < tokens.length; ) {
    const status = tokens[i]
    if (!status || !/^[ACDMRTU]/.test(status)) {
      i += 1
      continue
    }
    const isRenameOrCopy = status.startsWith("R") || status.startsWith("C")
    const relPath = isRenameOrCopy ? tokens[i + 2] : tokens[i + 1]
    i += isRenameOrCopy ? 3 : 2
    if (relPath) entries.push({ status, relPath })
  }
  return entries
}

async function listNewCommitsOnHead(
  gitRoot: string,
  lastSha: string,
  headSha: string
): Promise<PendingCommit[]> {
  const sinceIso = new Date(Date.now() - COMMIT_RECONCILE_MAX_AGE_MS).toISOString()
  const useRange =
    !!lastSha &&
    /^[0-9a-f]{40}$/i.test(lastSha) &&
    lastSha !== headSha &&
    (await isAncestor(gitRoot, lastSha, headSha))
  const args = [
    "rev-list",
    "--no-merges",
    "--timestamp",
    "--reverse",
    `--max-count=${COMMIT_RECONCILE_MAX_COMMITS}`,
    `--since=${sinceIso}`
  ]
  // When the stored cursor is a genuine ancestor of HEAD, scan only the new
  // range; otherwise (branch switch, rebase, gc'd cursor) fall back to a capped
  // recent-history scan. `processed-commits.json` keeps the fallback idempotent.
  args.push(useRange ? `${lastSha}..${headSha}` : headSha)
  // A failed enumeration is not an empty range: keep the old cursor.
  const out = await runGit(gitRoot, args, { timeoutMs: ADOPTION_GIT_TIMEOUT_MS })
  if (!out) return []
  return out.split(/\r?\n/).map((line) => {
    const match = /^(\d+) ([0-9a-f]{40})$/i.exec(line.trim())
    if (!match) throw new Error("Unexpected git rev-list --timestamp output")
    return { sha: match[2], commitTimeMs: Number(match[1]) * 1000, attempts: 0, retryAt: 0 }
  })
}

async function reconcileOneCommit(
  gitRoot: string,
  repoDir: string,
  { sha: commitSha, commitTimeMs }: PendingCommit,
  processed: Set<string>
): Promise<void> {
  if (processed.has(commitSha)) return
  // In-app commit whose marker write raced this sweep's file read — treat as
  // processed and repair the on-disk set.
  if (inAppCommitState(gitRoot, commitSha) === "queued") {
    processed.add(commitSha)
    await saveProcessedCommitSet(repoDir, processed)
    return
  }

  const rawNameStatus = await runGit(
    gitRoot,
    [
      "-c",
      "core.quotepath=false",
      "diff-tree",
      "--no-commit-id",
      "--name-status",
      "-r",
      "-z",
      "--root",
      commitSha
    ],
    { timeoutMs: ADOPTION_GIT_TIMEOUT_MS }
  )

  const entries = parseNameStatusZ(rawNameStatus).filter((entry) =>
    isCodeFile(resolvePath(gitRoot, entry.relPath))
  )

  // Cheap gate: does this commit touch any file with a pending agent generation?
  // Only absolute paths are needed here — no blob content is fetched yet.
  const probe: StagedSnapshot[] = entries.map((entry) => ({
    absPath: resolvePath(gitRoot, entry.relPath),
    stagedContent: null
  }))
  // Upper bound on eligible gen rows = this commit's creation time. Without it,
  // re-measuring an already-measured commit would sweep newer uncommitted gens
  // for the same files into this old commit — inflating its denominator and
  // double-emitting git.commit.created. With the bound, such commits correctly
  // gate to "no pending gens" and are skipped here.
  //
  // existingJobStatus keeps backstop *retries* alive (measurement durable but
  // event not yet emitted → gens already consumed, so the pending-gen gate
  // alone would drop the commit forever). In-app commits ALSO leave a durable
  // job behind but already emitted their own git.commit.created — they are
  // excluded from this bypass via markInAppCommitProcessed(), which puts their
  // sha into processed-commits.json (checked at the top of this function).
  const existingJobStatus = await getCommitMeasurementStatus(gitRoot, commitSha)
  let transferPaths: Set<string> | undefined
  if (!existingJobStatus && !hasPendingGenerationsForCommit(probe, commitTimeMs)) {
    transferPaths = getWorktreeTransferPathsForCommit(probe, gitRoot, commitTimeMs)
    if (!transferPaths.size) {
      processed.add(commitSha)
      await saveProcessedCommitSet(repoDir, processed)
      return
    }
  }

  // The tracker reads blobs by SHA only after the durable job exists. A timeout
  // then retries the whole measurement instead of dropping one file permanently.
  const snapshots: CommitMeasurementSnapshot[] = []
  for (const entry of entries) {
    const absPath = resolvePath(gitRoot, entry.relPath)
    if (transferPaths && !transferPaths.has(absPath)) continue
    snapshots.push({ absPath, stagedContent: entry.status.startsWith("D") ? null : undefined })
  }

  if (snapshots.length === 0 && !existingJobStatus) {
    processed.add(commitSha)
    await saveProcessedCommitSet(repoDir, processed)
    return
  }

  const measurementCompleted = await measureForCommit(snapshots, commitSha, commitTimeMs, gitRoot)
  if (!measurementCompleted) return
  if (wasEmptyTransferProbe(gitRoot, commitSha)) {
    processed.add(commitSha)
    await saveProcessedCommitSet(repoDir, processed)
    return
  }

  const [stats, branch, remoteUrl] = await Promise.all([
    getCommitStats(gitRoot, commitSha),
    getCurrentBranch(gitRoot),
    getRemoteUrl(gitRoot, "origin")
  ])
  trackExternalCommit(gitRoot, commitSha, branch, stats, remoteUrl, "external-reconcile")

  processed.add(commitSha)
  await saveProcessedCommitSet(repoDir, processed)
}

async function reconcileCommitsForRepo(gitRoot: string): Promise<void> {
  const key = normalizePathForKey(gitRoot)
  const reflogPath = await getReflogPath(gitRoot, key)

  let reflogMtimeMs = 0
  if (reflogPath) {
    try {
      reflogMtimeMs = (await stat(reflogPath)).mtimeMs
    } catch {
      reflogMtimeMs = 0
    }
  }

  const cursor = await loadCommitCursor(gitRoot, key)

  // First time we ever see this repo: record a baseline and do NOT backfill
  // history. Adoption for commits made before we started watching is out of
  // scope (the pending-gen rows that would match them are recent anyway).
  if (!cursor) {
    const head = await getHeadSha(gitRoot)
    if (head) await saveCommitCursor(gitRoot, key, { headSha: head, reflogMtimeMs, pending: [] })
    return
  }

  const now = Date.now()
  const expiredBefore = now - COMMIT_RECONCILE_MAX_AGE_MS
  const pending = new Map(
    cursor.pending.filter((c) => c.commitTimeMs >= expiredBefore).map((c) => [c.sha, c])
  )
  const changed = !reflogMtimeMs || reflogMtimeMs !== cursor.reflogMtimeMs
  let headSha = cursor.headSha
  let nextMtime = cursor.reflogMtimeMs
  if (changed) {
    try {
      const head = await getHeadSha(gitRoot)
      if (head && head !== cursor.headSha) {
        for (const commit of await listNewCommitsOnHead(gitRoot, cursor.headSha, head)) {
          if (!pending.has(commit.sha)) pending.set(commit.sha, commit)
        }
        headSha = head
      }
      if (head) nextMtime = reflogMtimeMs
    } catch (error) {
      console.warn("[GitHook] commit enumeration failed; keeping cursor", gitRoot, error)
    }
  }

  const checkpoint = () =>
    saveCommitCursor(gitRoot, key, {
      headSha,
      reflogMtimeMs: nextMtime,
      pending: [...pending.values()]
    })
  if (
    headSha !== cursor.headSha ||
    nextMtime !== cursor.reflogMtimeMs ||
    pending.size !== cursor.pending.length
  ) {
    await checkpoint()
  }

  // Even with an unchanged HEAD (or after switching branches), retry the
  // original SHA. Keep idle sweeps free of Git processes and disk writes.
  const due = [...pending.values()].filter((c) => c.retryAt <= now)
  if (!due.length) return
  const repoDir = getRepoEventsDir(gitRoot)
  const processed = await getProcessedCommitSet(repoDir)
  let retries = 0
  const deadline = Date.now() + COMMIT_SWEEP_BUDGET_MS
  for (const commit of due) {
    if (Date.now() >= deadline) break
    if (commit.attempts > 0) {
      if (retries >= COMMIT_RETRY_BATCH_SIZE) continue
      retries++
    }
    try {
      await reconcileOneCommit(gitRoot, repoDir, commit, processed)
    } catch (error) {
      console.warn("[GitHook] failed to reconcile commit:", commit.sha, error)
    }
    if (processed.has(commit.sha)) {
      pending.delete(commit.sha)
      continue
    }
    const delay = Math.min(COMMIT_RETRY_MAX_DELAY_MS, 30_000 * 2 ** commit.attempts)
    pending.set(commit.sha, {
      ...commit,
      attempts: commit.attempts + 1,
      retryAt: Date.now() + delay
    })
    console.warn("[GitHook] commit retained for retry", { gitRoot, commitSha: commit.sha, delay })
    // Give the original commit the first chance to consume its generations.
    // On persistent failure the backoff leaves room for newer work.
    if (!commit.attempts) break
  }
  await checkpoint()
}

// ─────────────────────────────────────────────────────────
// Push reconciler — hook-independent backstop for the adoption "pushed" flag
//
// Marking commits as pushed (so the dashboard's 已Push 采纳率 counts them) is
// otherwise driven only by (a) the in-app push handler and (b) the pre-push hook
// → push-intent files. Both can miss a push: the in-app marking runs in the
// background and depends on a fragile pre-push commit snapshot (empty on a first
// push with no upstream) plus ES already having indexed the commit's code_adopt
// events; the pre-push shell hook never fires for IDEs/clients that bypass hooks.
//
// This reconciler observes the local remote-tracking refs (refs/remotes/origin/*)
// directly. A successful push — in-app or external, from this machine — advances
// those refs, so newly-published commits are detected and (re-)marked pushed with
// no dependency on either fragile path. Running later than the push, it also
// sidesteps the ES indexing race that can defeat the in-app attempt.
//
// It intentionally does NOT emit git.push.executed: push *operation* telemetry
// stays owned by the in-app / hook paths, so this backstop can never double-count
// push events. It only repairs the pushed=true adoption flag (an idempotent ES
// update), deduped via a per-repo processed-pushed-commits set.
// ─────────────────────────────────────────────────────────

async function getRemoteTrackingTips(
  gitRoot: string,
  remoteName = "origin"
): Promise<Record<string, string>> {
  try {
    const out = await runGit(
      gitRoot,
      ["for-each-ref", "--format=%(refname) %(objectname)", `refs/remotes/${remoteName}/`],
      { timeoutMs: GIT_EXEC_TIMEOUT_MS }
    )
    const tips: Record<string, string> = {}
    for (const line of out.split("\n")) {
      const trimmed = line.trim()
      if (!trimmed) continue
      const sepIndex = trimmed.indexOf(" ")
      if (sepIndex <= 0) continue
      const refName = trimmed.slice(0, sepIndex)
      const sha = trimmed.slice(sepIndex + 1).trim()
      if (refName.endsWith("/HEAD")) continue // symbolic ref, not a branch tip
      if (!/^[0-9a-f]{40}$/i.test(sha)) continue
      tips[refName] = sha
    }
    return tips
  } catch {
    return {}
  }
}

function pushCursorPath(gitRoot: string): string {
  return join(getRepoEventsDir(gitRoot), "push-cursor.json")
}

async function loadPushCursor(
  gitRoot: string,
  key: string
): Promise<Record<string, string> | null> {
  const cached = repoPushCursor.get(key)
  if (cached) return cached
  const raw = await readJsonFile<{ refs?: Record<string, unknown> }>(pushCursorPath(gitRoot))
  if (!raw || typeof raw.refs !== "object" || !raw.refs) return null
  const refs: Record<string, string> = {}
  for (const [refName, sha] of Object.entries(raw.refs)) {
    if (typeof sha === "string" && /^[0-9a-f]{40}$/i.test(sha)) refs[refName] = sha
  }
  repoPushCursor.set(key, refs)
  return refs
}

async function savePushCursor(
  gitRoot: string,
  key: string,
  tips: Record<string, string>
): Promise<void> {
  repoPushCursor.set(key, tips)
  try {
    await ensureDir(getRepoEventsDir(gitRoot))
    await writeFile(
      pushCursorPath(gitRoot),
      JSON.stringify({ schemaVersion: 1, refs: tips, updatedAt: nowIsoLocal() }, null, 2),
      "utf-8"
    )
  } catch {
    // Cursor persistence is best-effort; the in-memory cursor still gates this run.
  }
}

async function getProcessedPushedCommitSet(repoDir: string): Promise<Set<string>> {
  const raw = await readJsonFile<string[]>(join(repoDir, "processed-pushed-commits.json"))
  return new Set((Array.isArray(raw) ? raw : []).filter((sha) => /^[0-9a-f]{7,40}$/i.test(sha)))
}

async function saveProcessedPushedCommitSet(repoDir: string, commits: Set<string>): Promise<void> {
  const values = Array.from(commits).slice(-5000)
  await writeFile(
    join(repoDir, "processed-pushed-commits.json"),
    JSON.stringify(values, null, 2),
    "utf-8"
  )
}

// Commits reachable from `toSha` that arrived since `fromSha`, bounded to the
// adoption window. When `fromSha` is unknown or no longer an ancestor (first
// sight, force-push, gc'd cursor), fall back to a capped recent-history scan of
// `toSha` — the processed-pushed set keeps that idempotent.
async function listNewlyPushedCommits(
  gitRoot: string,
  fromSha: string | undefined,
  toSha: string
): Promise<string[]> {
  const sinceIso = new Date(Date.now() - COMMIT_RECONCILE_MAX_AGE_MS).toISOString()
  const useRange =
    !!fromSha &&
    /^[0-9a-f]{40}$/i.test(fromSha) &&
    fromSha !== toSha &&
    (await isAncestor(gitRoot, fromSha, toSha))
  const args = [
    "rev-list",
    "--no-merges",
    `--max-count=${COMMIT_RECONCILE_MAX_COMMITS}`,
    `--since=${sinceIso}`
  ]
  args.push(useRange ? `${fromSha}..${toSha}` : toSha)
  try {
    const out = await runGit(gitRoot, args, { timeoutMs: GIT_EXEC_TIMEOUT_MS })
    return out
      .split("\n")
      .map((line) => line.trim())
      .filter((sha) => /^[0-9a-f]{40}$/i.test(sha))
  } catch {
    return []
  }
}

function remoteTipsEqual(a: Record<string, string>, b: Record<string, string>): boolean {
  const aKeys = Object.keys(a)
  if (aKeys.length !== Object.keys(b).length) return false
  for (const refName of aKeys) {
    if (a[refName] !== b[refName]) return false
  }
  return true
}

async function reconcilePushesForRepo(gitRoot: string): Promise<void> {
  const key = normalizePathForKey(gitRoot)

  // Cheap fs gate: when no remote-tracking ref file changed on disk since the
  // last sweep, nothing was fetched/pushed — skip the `for-each-ref` git spawn.
  // A null signature (worktree/submodule) means we can't gate cheaply, so fall
  // through to the normal git probe.
  const refsSig = await getRemoteRefsSignature(gitRoot, "origin")
  if (refsSig !== null && repoRemoteRefsSig.get(key) === refsSig) return

  const currentTips = await getRemoteTrackingTips(gitRoot, "origin")
  if (refsSig !== null) repoRemoteRefsSig.set(key, refsSig)
  // No remote-tracking refs yet (never fetched/pushed) → nothing could be pushed.
  if (Object.keys(currentTips).length === 0) return

  const cursor = await loadPushCursor(gitRoot, key)
  // Fast path: tips unchanged since last sweep → nothing pushed, skip the
  // rev-list / marking work and avoid rewriting the cursor file every sync.
  if (cursor && remoteTipsEqual(cursor, currentTips)) return

  // Collect commits newly present on any remote-tracking ref since last sweep.
  // First sight (cursor === null) backfills a bounded window from each tip so a
  // push missed *before* this reconciler existed is still recovered.
  const candidates = new Set<string>()
  for (const [refName, newSha] of Object.entries(currentTips)) {
    const oldSha = cursor?.[refName]
    if (oldSha === newSha) continue
    for (const sha of await listNewlyPushedCommits(gitRoot, cursor ? oldSha : undefined, newSha)) {
      candidates.add(sha)
    }
  }

  // Advance the cursor regardless, so unchanged tips aren't rescanned next sweep.
  await savePushCursor(gitRoot, key, currentTips)
  if (candidates.size === 0) return

  const repoDir = getRepoEventsDir(gitRoot)
  const processedPushed = await getProcessedPushedCommitSet(repoDir)
  const toMark = Array.from(candidates).filter((sha) => !processedPushed.has(sha))
  if (toMark.length === 0) return

  const [branch, remoteUrl] = await Promise.all([
    getCurrentBranch(gitRoot),
    getRemoteUrl(gitRoot, "origin")
  ])
  const remoteInfo = parseGitRemoteInfo(remoteUrl)
  // Idempotent: sets properties.pushed=true on matching code_adopt /
  // git.commit.created docs. Non-adoption commits simply match nothing.
  scheduleMarkCodeAdoptionCommitsPushed({
    commitShas: toMark,
    repoPath: gitRoot,
    branch,
    remoteUrl,
    repositoryName: remoteInfo?.repositoryName ?? "",
    repositoryFullName: remoteInfo?.repositoryFullName ?? "",
    repositoryHost: remoteInfo?.repositoryHost ?? "",
    repositoryWebUrl: remoteInfo?.repositoryWebUrl ?? "",
    commitUrlTemplate: remoteInfo?.commitUrlTemplate ?? "",
    pushedAt: nowIsoLocal(),
    pushOperationId: randomUUID()
  })
  console.log(
    `[GitHook] push reconcile: repo=${gitRoot} markedPushed=${toMark.length} (adoption flag only, no git.push.executed)`
  )

  for (const sha of toMark) processedPushed.add(sha)
  await saveProcessedPushedCommitSet(repoDir, processedPushed)
}

export async function syncGitHookEvents(workspacePath: string): Promise<GitHookSyncResult> {
  if (!(await findBackgroundGitExecutable())) return "git-missing"
  const gitRoot = await resolveGitRoot(workspacePath)

  // A registered root whose directory is gone — the usual end state of a
  // script-driven worktree. `rev-parse` cannot run there, but its bucket may
  // still hold ready snapshots, and a v2 snapshot knows its own common dir, so
  // it can be drained without the work tree. The bucket key is the root the
  // hook resolved at commit time, which is the spelling repos.json stores.
  const orphanedRoot = gitRoot ? null : resolvePath(workspacePath)
  const bucketRoot = gitRoot ?? orphanedRoot
  if (!bucketRoot) return "unavailable"

  const repoDir = getRepoEventsDir(bucketRoot)
  // Not "does the bucket exist" — a consumed bucket keeps `processed/` and
  // processed-commits.json forever, so that test would report work for every
  // worktree that ever committed, and the registration could never be retired.
  if (!gitRoot && !(await hasPendingHookWork(repoDir))) return "unavailable"

  const key = normalizePathForKey(bucketRoot)
  if (syncInFlight.has(key)) {
    syncPending.add(key)
    return "busy"
  }
  syncInFlight.add(key)

  try {
    if (await pathExists(repoDir)) {
      const readyNames = await listDirectoryNames(join(repoDir, "ready"))
      for (const name of readyNames) {
        try {
          await processReadyCommitSnapshot(repoDir, name)
        } catch (e) {
          console.warn("[GitHook] failed to process commit snapshot:", e)
        }
      }

      const pushIntentFiles = await listJsonFiles(join(repoDir, "push-intents"))
      for (const fileName of pushIntentFiles) {
        try {
          await processPushIntent(repoDir, fileName)
        } catch (e) {
          console.warn("[GitHook] failed to process push intent:", e)
        }
      }
    }

    // Both backstops below walk refs in a live repository, so they have nothing
    // to do for an orphaned root. Draining its bucket above is the whole job.
    if (gitRoot) {
      // Hook-independent backstop: detect & measure external commits whose
      // pre-commit/post-commit hooks never fired (e.g. IntelliJ IDEA 2026). This
      // runs even when no events dir exists yet — that is exactly the gap it fills.
      try {
        await reconcileCommitsForRepo(gitRoot)
      } catch (e) {
        console.warn("[GitHook] failed to reconcile commits:", e)
      }

      // Hook-independent backstop for the adoption "pushed" flag: detect commits
      // that have reached the remote (refs/remotes/origin/*) but were never marked
      // pushed — covers external pushes and in-app pushes whose background marking
      // failed (no-upstream snapshot, ES indexing race, app closed mid-retry).
      try {
        await reconcilePushesForRepo(gitRoot)
      } catch (e) {
        console.warn("[GitHook] failed to reconcile pushes:", e)
      }
    }
    return "synced"
  } finally {
    syncInFlight.delete(key)
    if (syncPending.delete(key)) {
      const timer = setTimeout(() => {
        void syncGitHookEvents(bucketRoot).catch((e) => {
          console.warn("[GitHook] pending sync failed:", e)
        })
      }, 100)
      timer.unref?.()
    }
  }
}

type RepoSweepOutcome = { observedUpdatedAt: string } & (
  | { kind: "synced" }
  | { kind: "failed"; error: string }
  /** Directory gone and nothing left in its bucket — retire the registration. */
  | { kind: "forget" }
)

/**
 * Apply a whole sweep's outcomes in ONE registry update.
 *
 * updateRegisteredRepos re-reads and rewrites the entire file, so doing it per
 * repository made a sweep quadratic: N repositories meant N full reads and N
 * full rewrites of a file that itself grows with N. The script-driven flow
 * registers a throwaway worktree per run, so N is exactly the number that grows.
 *
 * Re-read inside the write queue and discard outcomes for changed records.
 * A path can be re-registered, recreated, or receive a final hook event while
 * other repositories are being scanned, so recheck before retiring it.
 */
async function applyRepoSweepOutcomes(outcomes: Map<string, RepoSweepOutcome>): Promise<string[]> {
  if (outcomes.size === 0) return []
  const now = nowIsoLocal()
  const retired: string[] = []
  await updateRegisteredRepos(async (repos) => {
    const nextRepos: RegisteredGitHookRepo[] = []
    for (const repo of repos) {
      const outcome = outcomes.get(normalizePathForKey(repo.gitRoot))
      if (!outcome || !repo.enabled || repo.updatedAt !== outcome.observedUpdatedAt) {
        nextRepos.push(repo)
      } else if (outcome.kind === "forget") {
        if (
          (await isPathMissing(repo.gitRoot)) &&
          !(await hasPendingHookWork(getRepoEventsDir(repo.gitRoot)))
        ) {
          retired.push(repo.gitRoot)
        } else {
          nextRepos.push(repo)
        }
      } else if (outcome.kind === "synced") {
        nextRepos.push({
          ...repo,
          lastSyncedAt: now,
          lastErrorAt: undefined,
          lastError: undefined,
          updatedAt: now
        })
      } else {
        nextRepos.push({ ...repo, lastErrorAt: now, lastError: outcome.error, updatedAt: now })
      }
    }
    return nextRepos
  })
  return retired
}

export async function syncRegisteredGitHookEvents(): Promise<void> {
  const repos = await readRegisteredRepos()
  const outcomes = new Map<string, RepoSweepOutcome>()
  for (const repo of repos) {
    if (!repo.enabled || !repo.gitRoot) continue
    const key = normalizePathForKey(resolvePath(repo.gitRoot))
    const observedUpdatedAt = repo.updatedAt
    try {
      const result = await syncGitHookEvents(repo.gitRoot)
      if (result === "synced") {
        outcomes.set(key, { kind: "synced", observedUpdatedAt })
      } else if (result === "unavailable") {
        // The directory is gone AND its bucket holds nothing a sweep could act
        // on. A script-driven flow registers one throwaway worktree per run, so
        // keeping these would make every sweep spawn a doomed git per dead path.
        // A repository that comes back re-registers on the next agent write.
        if (await isPathMissing(repo.gitRoot)) {
          outcomes.set(key, { kind: "forget", observedUpdatedAt })
        } else {
          outcomes.set(key, { kind: "failed", error: "Git 仓库不可用", observedUpdatedAt })
        }
      }
    } catch (e) {
      console.warn("[GitHook] failed to sync registered repo:", repo.gitRoot, e)
      outcomes.set(key, {
        kind: "failed",
        error: e instanceof Error ? e.message : String(e),
        observedUpdatedAt
      })
    }
  }
  const retired = await applyRepoSweepOutcomes(outcomes)
  // Only after the registry write succeeds — a cleared cache plus a surviving
  // registration would just re-resolve the path on the next sweep.
  forgetRepoCaches(retired.map((gitRoot) => resolvePath(gitRoot)))
  if (retired.length > 0) {
    console.log(`[GitHook] retired ${retired.length} registered repo(s) whose directory is gone`)
  }
}

export function startRegisteredGitHookEventSync(): void {
  if (registeredSyncTimer) return
  void refreshGitHookHelper()
  void syncRegisteredGitHookEvents().catch((e) => {
    console.warn("[GitHook] registered repo sync failed:", e)
  })
  registeredSyncTimer = setInterval(() => {
    void syncRegisteredGitHookEvents().catch((e) => {
      console.warn("[GitHook] registered repo sync failed:", e)
    })
  }, REGISTERED_REPO_SYNC_INTERVAL_MS)
  registeredSyncTimer.unref?.()
}

export function stopRegisteredGitHookEventSync(): void {
  if (!registeredSyncTimer) return
  clearInterval(registeredSyncTimer)
  registeredSyncTimer = null
}

export function scheduleGitHookEventSync(workspacePath: string, delayMs = 500): void {
  if (!workspacePath) return
  const key = normalizePathForKey(workspacePath)
  const existing = syncTimers.get(key)
  if (existing) clearTimeout(existing)
  const timer = setTimeout(() => {
    syncTimers.delete(key)
    void syncGitHookEvents(workspacePath).catch((e) => {
      console.warn("[GitHook] sync failed:", e)
    })
  }, delayMs)
  timer.unref?.()
  syncTimers.set(key, timer)
}
