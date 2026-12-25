import { execFile } from "child_process"
import { randomUUID } from "node:crypto"
import { cp, lstat, mkdir, mkdtemp, readdir, realpath, rename, rm } from "fs/promises"
import { join } from "path"
import { setTimeout as delay } from "timers/promises"
import { pathToFileURL } from "url"
import { promisify } from "util"
import { getCmbCoworkAgentDataRoot } from "../app-data-root"
import { withoutGitRepositoryOverrides } from "./git-environment"
import { resolvePrivateGitExecutable } from "./git-push-executable"
import { knowledgeGitAuthEnvironment } from "./git-auth-environment"
import { runGitProcessTree } from "./git-graph-process"
import {
  formatKnowledgeSyncError,
  isKnowledgeFileBusy,
  knowledgeAuthIssue
} from "./knowledge-sync-error"
import type { KnowledgeGitLogin, KnowledgeWorkspaceRole } from "../../shared/knowledge-base-types"
import { knowledgeDirectory } from "./knowledge-base-state"

const execFileAsync = promisify(execFile)
const GIT_TIMEOUT_MS = 120_000
const HTTPS_REMOTE_CHECK_TIMEOUT_MS = 20_000
const HTTPS_CLONE_TIMEOUT_MS = 240_000
const LOGIN_TIMEOUT_MS = 10 * 60_000
const BRANCH_VALIDATION_TIMEOUT_MS = 10_000
const FILE_RETRY_DELAYS = [100, 300, 600]
const LOCAL_EDITS =
  "本地有未提交的改动，已暂停更新。请在「查看变更」中提交并推送，或还原改动以恢复自动更新。"

export interface KnowledgeRepositorySource {
  idKey: string
  role: KnowledgeWorkspaceRole
  url: string
  /** Branch name, such as main or release/2026. */
  ref?: string
  sshUrl?: string
}

export interface KnowledgeRepositoryResult extends KnowledgeRepositorySource {
  ref: string
  path: string
  commit: string
  updated: boolean
}

export class KnowledgeRepositoryLocalChangesError extends Error {
  readonly code = "KNOWLEDGE_LOCAL_CHANGES"

  constructor(message = LOCAL_EDITS) {
    super(message)
    this.name = "KnowledgeRepositoryLocalChangesError"
  }
}

export class KnowledgeRepositoryFallbackError extends AggregateError {
  constructor(
    message: string,
    primaryError: unknown,
    readonly sshError: unknown
  ) {
    super([primaryError, sshError], message)
  }
}

function normalizeSource(
  source: KnowledgeRepositorySource
): KnowledgeRepositorySource & { ref: string } {
  const url = source.url?.trim()
  const idKey = source.idKey?.trim()
  const ref = source.ref?.trim() || "main"
  const sshUrl = source.sshUrl?.trim()
  if (
    !idKey ||
    !url ||
    url.includes("\0") ||
    ref.includes("\0") ||
    url.startsWith("-") ||
    sshUrl?.includes("\0") ||
    sshUrl?.startsWith("-")
  ) {
    throw new Error("知识库 Git 地址和分支不能为空或包含非法字符")
  }
  knowledgeDirectory(idKey, source.role)
  if (!source.ref?.trim()) console.log("[knowledge_manage] 未配置 ref，回退使用 main 分支")
  return { idKey, role: source.role, url, ref, ...(sshUrl ? { sshUrl } : {}) }
}

async function attachKnowledgeGit(
  error: Error,
  info: {
    operation: string
    cwd: string
    startedAt: number
    timeoutMs: number
    code?: string | number | null
    killed?: boolean
    signal?: string
  }
): Promise<void> {
  const elapsedMs = Math.round(performance.now() - info.startedAt)
  const gitPathFromPath = await resolvePrivateGitExecutable(info.cwd).catch(() => null)
  Object.assign(error, {
    knowledgeGit: {
      operation: info.operation,
      gitPathFromPath,
      elapsedMs,
      timeoutMs: info.timeoutMs,
      code: info.code,
      killed: info.killed,
      signal: info.signal
    }
  })
}

function gitConfig(): string[] {
  const windows = process.platform === "win32"
  const config = ["-c", windows ? "core.hooksPath=NUL" : "core.hooksPath=/dev/null"]
  config.push("-c", "core.fsmonitor=false", "-c", "core.quotePath=false")
  if (windows) config.push("-c", "core.longpaths=true")
  return config
}

async function git(
  args: string[],
  cwd: string,
  signal?: AbortSignal,
  timeout = GIT_TIMEOUT_MS,
  options?: { useExecTimeout?: boolean; onSettled?: () => void }
): Promise<string> {
  const startedAt = performance.now()
  try {
    const command = [...gitConfig(), "-c", "core.askPass=", ...args]
    const { stdout } = await execFileAsync("git", command, {
      cwd,
      env: knowledgeGitAuthEnvironment(withoutGitRepositoryOverrides(process.env), "quiet"),
      ...(options?.useExecTimeout === false ? {} : { timeout }),
      maxBuffer: 1024 * 1024,
      windowsHide: true,
      signal
    })
    options?.onSettled?.()
    return args.includes("-z") ? stdout : stdout.trim()
  } catch (error) {
    const aborted = isAborted(error, signal)
    options?.onSettled?.()
    if (error instanceof Error && !aborted) {
      const failure = error as NodeJS.ErrnoException & {
        code?: string | number | null
        killed?: boolean
        signal?: string
      }
      await attachKnowledgeGit(error, {
        operation: args[0],
        cwd,
        startedAt,
        timeoutMs: timeout,
        code: failure.code,
        killed: failure.killed,
        signal: failure.signal
      })
    }
    throw error
  }
}

function isAbortError(error: unknown): boolean {
  return (
    Boolean(error) &&
    typeof error === "object" &&
    (error as { name?: unknown }).name === "AbortError"
  )
}

export function isAborted(error: unknown, signal?: AbortSignal): boolean {
  return signal?.aborted === true || isAbortError(error)
}

async function withPreferredRemote<T>(
  source: KnowledgeRepositorySource,
  operation: "远端检查" | "克隆" | "增量获取",
  run: (url: string, timeout: number) => Promise<T>,
  signal?: AbortSignal,
  prepareFallback?: () => Promise<void>
): Promise<T> {
  const https = source.url.toLowerCase().startsWith("https://")
  const httpsTimeout =
    operation === "远端检查" ? HTTPS_REMOTE_CHECK_TIMEOUT_MS : HTTPS_CLONE_TIMEOUT_MS
  const primaryTimeout = https ? httpsTimeout : GIT_TIMEOUT_MS
  if (!source.sshUrl || source.sshUrl === source.url) return run(source.url, primaryTimeout)

  try {
    return await run(source.sshUrl, GIT_TIMEOUT_MS)
  } catch (sshError) {
    if (
      isAborted(sshError, signal) ||
      isKnowledgeFileBusy(sshError) ||
      sshError instanceof KnowledgeRepositoryLocalChangesError
    )
      throw sshError
    const fallback = https ? "HTTPS" : "配置的仓库地址"
    console.log(`[knowledge_manage] SSH ${operation}失败或超时，回退使用 ${fallback} 重试`, {
      ref: source.ref
    })
    await prepareFallback?.()
    signal?.throwIfAborted()
    try {
      return await run(source.url, primaryTimeout)
    } catch (primaryError) {
      if (isAborted(primaryError, signal)) throw primaryError
      // The existing error formatter uses the configured primary URL's error.
      throw new KnowledgeRepositoryFallbackError(
        `知识库 SSH 和 ${fallback} ${operation}均失败`,
        primaryError,
        sshError
      )
    }
  }
}

export async function validateKnowledgeRepositorySource(
  source: KnowledgeRepositorySource,
  signal?: AbortSignal
): Promise<KnowledgeRepositorySource & { ref: string }> {
  const normalized = normalizeSource(source)
  const cwd = process.cwd()
  const startedAt = performance.now()
  const controller = new AbortController()
  const timeout = setTimeout(() => controller.abort(), BRANCH_VALIDATION_TIMEOUT_MS)
  try {
    await git(
      ["check-ref-format", "--branch", normalized.ref],
      cwd,
      signal ? AbortSignal.any([signal, controller.signal]) : controller.signal,
      BRANCH_VALIDATION_TIMEOUT_MS,
      { useExecTimeout: false, onSettled: () => clearTimeout(timeout) }
    )
    return normalized
  } catch (error) {
    if (controller.signal.aborted && isAbortError(error)) {
      const timeoutError = Object.assign(new Error("Git 分支配置检查超时（10 秒）"), {
        name: "TimeoutError"
      })
      await attachKnowledgeGit(timeoutError, {
        operation: "check-ref-format",
        cwd,
        startedAt,
        timeoutMs: BRANCH_VALIDATION_TIMEOUT_MS,
        killed: true
      })
      throw timeoutError
    }
    throw error
  } finally {
    clearTimeout(timeout)
  }
}

export class KnowledgeCheckoutInvalidError extends Error {
  constructor(cause?: unknown) {
    super("本地知识库内容不完整", { cause })
  }
}

async function retryFileAccess<T>(operation: () => Promise<T>, signal?: AbortSignal): Promise<T> {
  for (let attempt = 0; ; attempt++) {
    signal?.throwIfAborted()
    try {
      return await operation()
    } catch (error) {
      const wait = FILE_RETRY_DELAYS[attempt]
      if (process.platform !== "win32" || !wait || !isKnowledgeFileBusy(error)) throw error
      console.log(`[knowledge_manage] 文件访问受阻，第 ${attempt + 1} 次重试`)
      await delay(wait, undefined, { signal })
    }
  }
}

async function inspectCheckout(
  destination: string,
  signal?: AbortSignal
): Promise<{ commit: string; branch: string; origin: string; tracking: string } | null> {
  const directory = await lstat(destination).catch((error) => {
    if (error.code === "ENOENT") return null
    throw error
  })
  if (!directory) return null
  if (!directory.isDirectory()) throw new KnowledgeCheckoutInvalidError()
  if (!(await readdir(destination)).length) return null

  const run = (args: string[]): Promise<string> => git(args, destination, signal)
  try {
    const topLevel = await run(["rev-parse", "--show-toplevel"])
    if ((await realpath(topLevel)) !== (await realpath(destination))) {
      throw new KnowledgeCheckoutInvalidError()
    }
    if (await knowledgeWorkspaceHasChanges(destination, signal)) {
      throw new KnowledgeRepositoryLocalChangesError()
    }
    const branch = await run(["branch", "--show-current"])
    if (!branch) throw new KnowledgeRepositoryLocalChangesError("当前不在目标分支，已暂停更新")
    const upstream = await run(["rev-parse", "--verify", "--symbolic-full-name", "@{upstream}"])
    if (upstream !== `refs/remotes/origin/${branch}`) {
      throw new KnowledgeRepositoryLocalChangesError("当前分支未跟踪对应的远端分支，已暂停更新")
    }
    const commit = await run(["rev-parse", "--verify", "HEAD^{commit}"])
    const tracking = await run(["rev-parse", "--verify", `${upstream}^{commit}`])
    if (
      commit !== tracking &&
      (await run(["rev-list", "--count", `${tracking}..${commit}`])) !== "0"
    ) {
      throw new KnowledgeRepositoryLocalChangesError(
        "本地有未推送的提交，已暂停更新。请在「查看变更」中推送后恢复自动更新。"
      )
    }
    const origin = await run(["remote", "get-url", "origin"])
    return { commit, branch, origin, tracking }
  } catch (error) {
    const stderr = localGitFailure(error)
    if (
      /no upstream configured|no such branch|@\{upstream\}.*unknown revision|upstream branch .*not stored/i.test(
        stderr
      )
    ) {
      throw new KnowledgeRepositoryLocalChangesError("无法确认本地知识库上游分支，已暂停更新")
    }
    if (isBrokenCheckout(error)) throw new KnowledgeCheckoutInvalidError(error)
    throw error
  }
}

// Only local Git diagnostics can establish corruption. Never infer it from an exit code.
function localGitFailure(error: unknown): string {
  if (!error || typeof error !== "object") return ""
  const { stderr, killed, signal, code } = error as NodeJS.ErrnoException & {
    stderr?: string
    killed?: boolean
    signal?: string
  }
  if (!stderr || killed || signal || code === "ETIMEDOUT" || isAborted(error)) return ""
  return isKnowledgeFileBusy(error) ||
    /permission denied|access is denied|resource busy|timed? out|timeout/i.test(stderr)
    ? ""
    : stderr
}

function isBrokenCheckout(error: unknown): boolean {
  return /not a git repository|bad object|invalid object|index file (?:corrupt|smaller)|bad index|unable to read tree|bad tree object|not a valid object|not a commit|not a tree object|not a branch|needs a single revision|needed a single revision|no such remote|object file .* is empty|object .* is corrupt|bad config line|invalid revision range/i.test(
    localGitFailure(error)
  )
}

async function getRemoteCommit(
  source: KnowledgeRepositorySource & { ref: string },
  runGit: (args: string[], timeout: number) => Promise<string>,
  signal?: AbortSignal
): Promise<string> {
  const branch = `refs/heads/${source.ref}`
  const probe = async (url: string, timeout: number): Promise<string> => {
    const output = await runGit(["ls-remote", "--exit-code", "--heads", "--", url, branch], timeout)
    const match = output.split("\n").find((line) => line.endsWith(`\t${branch}`))
    const commit = match?.split("\t", 1)[0]
    if (!commit || !/^[0-9a-f]{40,64}$/i.test(commit)) {
      throw new Error("知识库远端分支返回了无效 commit")
    }
    return commit
  }

  return withPreferredRemote(source, "远端检查", probe, signal)
}

export async function knowledgeWorkspaceHasChanges(
  path: string,
  signal?: AbortSignal
): Promise<boolean> {
  return Boolean(await git(["status", "--porcelain", "--untracked-files=normal"], path, signal))
}

// A .git entry alone is enough to offer a workspace for inspection, but not to delete its backup.
export async function verifyKnowledgeCheckout(path: string): Promise<void> {
  if (!(await lstat(path)).isDirectory() || !(await lstat(join(path, ".git"))).isDirectory()) {
    throw new KnowledgeCheckoutInvalidError()
  }
  await git(["rev-parse", "--verify", "HEAD^{tree}"], path)
}

async function checkoutMatches(path: string, commit: string): Promise<boolean> {
  return (
    (await git(["rev-parse", "--verify", "HEAD^{commit}"], path)) === commit &&
    !(await knowledgeWorkspaceHasChanges(path))
  )
}

function cloneArgs(ref: string, url: string, checkout: string): string[] {
  return ["clone", "--depth", "1", "--single-branch", "--branch", ref, "--", url, checkout]
}

export interface KnowledgeLoginRequest extends Pick<KnowledgeGitLogin, "mode" | "repoUrl"> {
  parentHwnd?: string
  webContentsId: number
  signal: AbortSignal
}

function fetchArgs(ref: string, url: string, destination?: string): string[] {
  // Keep origin/<branch> at the last known published revision until the worktree is updated.
  const branch = `refs/heads/${ref}`
  const refspec = destination ? `${branch}:${destination}` : branch
  return ["fetch", "--no-tags", "--no-recurse-submodules", "--", url, refspec]
}

export type KnowledgeCheckout = (checkout: string, existing?: boolean) => Promise<void>

async function runWithLogin(
  login: KnowledgeLoginRequest,
  cwd: string,
  command: string[]
): Promise<void> {
  const { repoUrl, mode } = login
  const timeout = AbortSignal.timeout(LOGIN_TIMEOUT_MS)
  const signal = AbortSignal.any([login.signal, timeout])
  try {
    // Check insteadOf locally before opening a prompt for the selected HTTPS address.
    const effective = await git(["ls-remote", "--get-url", "--", repoUrl], cwd, signal)
    if (effective !== repoUrl) {
      throw new KnowledgeLoginError("本机 Git 重写了仓库地址，请检查 Git 地址替换配置后重试。")
    }
    const terminalGit =
      mode === "terminal" && process.platform === "linux"
        ? await resolvePrivateGitExecutable(cwd)
        : undefined
    const env = knowledgeGitAuthEnvironment(withoutGitRepositoryOverrides(process.env), mode, {
      hwnd: login.parentHwnd,
      terminalGit
    })
    const args = ["-C", cwd, ...gitConfig(), ...command]
    if (mode === "system") {
      await runGitProcessTree(args, {
        cwd,
        env,
        signal,
        trustedGit: true,
        timeout: LOGIN_TIMEOUT_MS,
        maxBuffer: 1024 * 1024,
        operation: "知识库更新"
      })
    } else {
      const { runPrivateGitTerminal } = await import("./git-push-terminal")
      await runPrivateGitTerminal(args, {
        cwd,
        env,
        signal,
        webContentsId: login.webContentsId,
        cloneFailure: (output) => new KnowledgeLoginError(formatKnowledgeSyncError(output))
      })
    }
  } catch (error) {
    if (error instanceof KnowledgeLoginError) throw error
    if (timeout.aborted || (error instanceof Error && "killed" in error && error.killed)) {
      throw new KnowledgeLoginError("知识库登录超时，请重试。")
    }
    if (isAbortError(error) || /(?:user|authentication) cancel(?:l)?ed/i.test(String(error))) {
      throw new DOMException("已取消知识库登录", "AbortError")
    }
    // Only fixed messages may leave the credential flow, including in main-process logs.
    throw new KnowledgeLoginError(formatKnowledgeSyncError(error))
  }
}

export class KnowledgeLoginError extends Error {}

async function knowledgeCredentialsMissing(
  cwd: string,
  login: KnowledgeLoginRequest
): Promise<boolean> {
  const { repoUrl, signal } = login
  try {
    await runGitProcessTree(["-C", cwd, "credential", "fill"], {
      cwd,
      env: knowledgeGitAuthEnvironment(withoutGitRepositoryOverrides(process.env), "quiet"),
      input: `url=${new URL(repoUrl).href}\n\n`,
      // Git writes the secret on stdout. Do not retain or forward it.
      consume: () => {},
      signal,
      trustedGit: true,
      timeout: HTTPS_REMOTE_CHECK_TIMEOUT_MS,
      maxBuffer: 1024 * 1024,
      operation: "检查知识库凭据"
    })
    return false
  } catch (error) {
    return !signal.aborted && knowledgeAuthIssue(formatKnowledgeSyncError(error)) === "required"
  }
}

// Share only fetched commits between existing checkouts. Never copy a user's working tree.
export async function withKnowledgeLogin<T>(
  login: KnowledgeLoginRequest,
  ref: string,
  sync: (prepare: KnowledgeCheckout) => Promise<T>
): Promise<{ result: T; credentialsNotSaved: boolean }> {
  const root = join(getCmbCoworkAgentDataRoot(), "knowledge")
  await mkdir(root, { recursive: true })
  const temporary = await mkdtemp(join(root, ".login-"))
  const snapshot = join(temporary, "checkout")
  const loginRef = `refs/knowledge-login/${randomUUID()}`
  let loginRepository: string | undefined
  const authenticate = async (path: string, existing: boolean) => {
    const cwd = existing ? path : root
    // Keep the fetched commit reachable even if applying it in this workspace fails.
    if (existing) loginRepository = path
    const command = existing
      ? fetchArgs(ref, login.repoUrl, loginRef)
      : cloneArgs(ref, login.repoUrl, snapshot)
    await runWithLogin(login, cwd, command)
    const repository = existing ? path : snapshot
    const revision = existing ? loginRef : `refs/heads/${ref}`
    const commit = await git(
      ["rev-parse", "--verify", `${revision}^{commit}`],
      repository,
      login.signal
    )
    return { repository, revision, commit }
  }
  // Share the promise, including a cancelled or failed prompt, for the entire login.
  let authenticated: ReturnType<typeof authenticate> | undefined
  try {
    const result = await sync(async (checkout, existing = false) => {
      const { signal } = login
      signal.throwIfAborted()
      authenticated ??= authenticate(checkout, existing)
      const { repository, revision, commit } = await authenticated
      signal.throwIfAborted()
      if (repository === checkout) return
      if (!existing && repository === snapshot) {
        await cp(snapshot, checkout, { recursive: true, verbatimSymlinks: true })
        return
      }
      // The two shallow boundaries can differ.
      const url = pathToFileURL(repository).href
      const tracking = `refs/remotes/origin/${ref}`
      if (!existing) {
        await git(["init", "-q", "-b", ref, checkout], root, signal)
        await git(["remote", "add", "-t", ref, "origin", login.repoUrl], checkout, signal)
      }
      await git(
        [
          "fetch",
          "--no-tags",
          "--no-recurse-submodules",
          "--update-shallow",
          "--",
          url,
          existing ? revision : `${revision}:${tracking}`
        ],
        checkout,
        signal
      )
      if (!existing) await git(["checkout", "-B", ref, "--track", tracking], checkout, signal)
      const actual = await git(["rev-parse", "--verify", "FETCH_HEAD^{commit}"], checkout, signal)
      if (actual !== commit) throw new Error("本次获取未更新目标分支")
    })
    const completed = await authenticated?.catch(() => undefined)
    // Ordinary branch checks resolve credentials from the managed knowledge root.
    const credentialsNotSaved = completed ? await knowledgeCredentialsMissing(root, login) : false
    return { result, credentialsNotSaved }
  } finally {
    if (loginRepository) {
      await git(["update-ref", "-d", loginRef], loginRepository).catch(() => undefined)
    }
    await rm(temporary, { recursive: true, force: true }).catch(() => undefined)
  }
}

async function inspectForSync(
  path: string,
  source: KnowledgeRepositorySource & { ref: string },
  signal?: AbortSignal
) {
  const inspect = () => retryFileAccess(() => inspectCheckout(path, signal), signal)
  try {
    return await inspect()
  } catch (error) {
    if (source.role !== "read") throw error
    if (error instanceof KnowledgeCheckoutInvalidError) return null
    if (!(error instanceof KnowledgeRepositoryLocalChangesError)) throw error
  }

  // Only the managed read cache may discard edits. Never reset a linked worktree.
  if (!(await lstat(join(path, ".git"))).isDirectory()) return null
  const tracking = `refs/remotes/origin/${source.ref}`
  try {
    await git(["rev-parse", "--verify", `${tracking}^{commit}`], path, signal)
    await git(["checkout", "-f", "-B", source.ref, tracking], path, signal)
    await git(["branch", "--set-upstream-to", tracking, source.ref], path, signal)
    await git(["clean", "-fd"], path, signal)
    return await inspect()
  } catch (error) {
    if (
      error instanceof KnowledgeCheckoutInvalidError ||
      error instanceof KnowledgeRepositoryLocalChangesError ||
      isBrokenCheckout(error)
    )
      return null
    throw error
  }
}

// A failed Git checkout can update files before writing the index or moving HEAD.
// Only undo changes attributable to this update, never a concurrent edit or commit.
async function rollbackUpdate(checkout: KnowledgeRepositoryResult, target: string): Promise<void> {
  const { path, ref: branch, commit: previous, role } = checkout
  const run = (args: string[]) => git(args, path)
  const head = await run(["rev-parse", "--verify", "HEAD^{commit}"])
  if (
    (head !== previous && head !== target) ||
    (await run(["branch", "--show-current"])) !== branch
  ) {
    throw new KnowledgeRepositoryLocalChangesError()
  }
  if (role === "write") {
    const changed = async (revision: string, flags: string[]) =>
      (await run(["diff", "--no-renames", "--name-only", "-z", ...flags, revision, "--"]))
        .split("\0")
        .filter(Boolean)
    for (const flags of [[], ["--cached"]]) {
      const paths = await changed(previous, flags)
      if (!paths.length) continue
      const unexpected = new Set(await changed(target, flags))
      if (paths.some((name) => unexpected.has(name)))
        throw new KnowledgeRepositoryLocalChangesError()
    }
    const added = (await run(["ls-files", "--others", "--exclude-standard", "-z"]))
      .split("\0")
      .filter(Boolean)
    for (const name of added) {
      const expected = await run(["rev-parse", "--verify", `${target}:${name}`])
      if (
        !(await lstat(join(path, name))).isFile() ||
        (await run(["hash-object", "--", name])) !== expected
      ) {
        throw new KnowledgeRepositoryLocalChangesError()
      }
    }
    if (added.length)
      await run(["--literal-pathspecs", "restore", "--staged", "--source", target, "--", ...added])
  }
  await run(["reset", "--hard", previous])
  if (role === "read") await run(["clean", "-fd"])
  if (!(await checkoutMatches(path, previous))) throw new KnowledgeCheckoutInvalidError()
}

async function applyUpdate(
  checkout: KnowledgeRepositoryResult,
  target: string,
  checkBeforeApply: () => Promise<void>,
  signal?: AbortSignal
): Promise<void> {
  const { path, ref: branch, commit: previous } = checkout
  const fastForward = await git(["merge-base", "--is-ancestor", previous, target], path, signal)
    .then(() => true)
    .catch((error) => {
      if (error.code === 1) return false
      throw error
    })
  const command = fastForward
    ? ["merge", "--ff-only", "--no-autostash", "--quiet", target]
    : ["reset", "--keep", target]
  const failure = await retryFileAccess(async () => {
    await checkBeforeApply()
    try {
      await git(command, path, signal)
      if (!(await checkoutMatches(path, target))) throw new KnowledgeCheckoutInvalidError()
      await git(["update-ref", `refs/remotes/origin/${branch}`, target], path)
      return null
    } catch (error) {
      const stderr = (error as { stderr?: string }).stderr ?? ""
      if (/would be overwritten by (?:merge|checkout)|not uptodate|not up to date/i.test(stderr)) {
        throw new KnowledgeRepositoryLocalChangesError()
      }
      // Only an intact checkout may enter the Windows retry loop.
      if (await checkoutMatches(path, previous).catch(() => false)) throw error
      return error
    }
  }, signal)
  if (!failure) return
  try {
    await rollbackUpdate(checkout, target)
  } catch (rollbackError) {
    if (rollbackError instanceof KnowledgeRepositoryLocalChangesError) throw rollbackError
    throw new KnowledgeCheckoutInvalidError(failure)
  }
  throw failure
}

/**
 * Synchronize one Git branch into <app data>/knowledge/<idKey>/<role>.
 *
 * Callers must await completion before synchronizing the same source again.
 * This primitive does not schedule background work or manage active readers.
 * The read checkout is managed by the app. Local edits pause write synchronization.
 * An unchanged, clean checkout is reused after checking the remote branch head.
 */
export async function syncKnowledgeRepository(
  source: KnowledgeRepositorySource,
  options: {
    signal?: AbortSignal
    prepareCheckout?: KnowledgeCheckout
    beforeApply?: () => void
  } = {}
): Promise<KnowledgeRepositoryResult> {
  const { signal, prepareCheckout, beforeApply } = options
  const normalized = await validateKnowledgeRepositorySource(source, signal)
  const root = join(getCmbCoworkAgentDataRoot(), "knowledge")
  const destination = knowledgeDirectory(normalized.idKey, normalized.role)
  await mkdir(join(root, normalized.idKey), { recursive: true })
  const local = await inspectForSync(destination, normalized, signal)
  const runGit = (args: string[], timeout: number): Promise<string> =>
    git(args, root, signal, timeout)
  const checkBeforeApply = async (): Promise<void> => {
    const current = await inspectCheckout(destination, signal)
    if (
      current?.commit !== local?.commit ||
      current?.branch !== local?.branch ||
      current?.tracking !== local?.tracking ||
      current?.origin !== local?.origin
    ) {
      throw new KnowledgeRepositoryLocalChangesError()
    }
    signal?.throwIfAborted()
    beforeApply?.()
  }
  if (
    local &&
    local.branch === normalized.ref &&
    (local.origin === normalized.url || local.origin === normalized.sshUrl)
  ) {
    const result = { ...normalized, path: destination, commit: local.commit, updated: false }
    const ref = normalized.ref
    if (prepareCheckout) {
      await prepareCheckout(destination, true)
    } else {
      if (
        (await getRemoteCommit(normalized, runGit, signal)) === local.commit &&
        local.tracking === local.commit
      ) {
        return result
      }
      await withPreferredRemote(
        normalized,
        "增量获取",
        (url, timeout) =>
          retryFileAccess(() => git(fetchArgs(ref, url), destination, signal, timeout), signal),
        signal
      )
    }
    const target = await git(["rev-parse", "--verify", "FETCH_HEAD^{commit}"], destination, signal)
    if (target === local.commit) {
      await checkBeforeApply()
      if (local.tracking !== target) {
        await git(
          ["update-ref", `refs/remotes/origin/${ref}`, target, local.tracking],
          destination,
          signal
        )
      }
      return result
    }
    try {
      await applyUpdate(result, target, checkBeforeApply, signal)
      return { ...result, commit: target, updated: true }
    } catch (error) {
      const failure = error instanceof KnowledgeCheckoutInvalidError ? error.cause : error
      if (normalized.role !== "read" || !isBrokenCheckout(failure)) throw error
    }
  }
  const staging = await mkdtemp(join(root, ".sync-"))
  const checkout = join(staging, "checkout")
  const backup = join(staging, "previous")
  let hadPrevious = false
  let preserveBackup = false
  const clone = (url: string, timeout: number): Promise<string> =>
    runGit(cloneArgs(normalized.ref, url, checkout), timeout)
  try {
    if (prepareCheckout) {
      await prepareCheckout(checkout)
    } else {
      await withPreferredRemote(normalized, "克隆", clone, options.signal, () =>
        rm(checkout, { recursive: true, force: true })
      )
    }
    // --branch also accepts tags; this API deliberately requires a branch.
    const commit = await git(
      ["rev-parse", "--verify", `refs/heads/${normalized.ref}^{commit}`],
      checkout,
      options.signal
    )
    if (!(await checkoutMatches(checkout, commit))) throw new KnowledgeCheckoutInvalidError()
    if (normalized.role === "write") await checkBeforeApply()
    else {
      signal?.throwIfAborted()
      beforeApply?.()
    }
    try {
      await retryFileAccess(() => rename(destination, backup), signal)
      hadPrevious = true
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error
    }
    try {
      await retryFileAccess(() => rename(checkout, destination), signal)
    } catch (error) {
      if (hadPrevious) {
        console.log("[knowledge_manage] 知识库替换失败，回退恢复旧版本")
        try {
          await rename(backup, destination)
        } catch (restoreError) {
          preserveBackup = true
          throw new AggregateError([error, restoreError], `知识库替换失败，旧版本保留在 ${backup}`)
        }
      }
      throw error
    }
    return { ...normalized, path: destination, commit, updated: true }
  } finally {
    // Cleanup must not turn a successful replacement into a reported sync failure.
    if (!preserveBackup) await rm(staging, { recursive: true, force: true }).catch(() => undefined)
  }
}
