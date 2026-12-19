import { execFile } from "child_process"
import { cp, mkdir, mkdtemp, realpath, rename, rm, stat } from "fs/promises"
import { join } from "path"
import { promisify } from "util"
import { getCmbCoworkAgentDataRoot } from "../app-data-root"
import { withoutGitRepositoryOverrides } from "./git-environment"
import { resolvePrivateGitExecutable } from "./git-push-executable"
import { gitAuthEnvironment } from "./git-auth-environment"
import { runGitProcessTree } from "./git-graph-process"
import { formatKnowledgeSyncError } from "./knowledge-sync-error"
import type { KnowledgeGitLogin, KnowledgeWorkspaceRole } from "../../shared/knowledge-base-types"
import { knowledgeDirectory } from "./knowledge-base-state"

const execFileAsync = promisify(execFile)
const GIT_TIMEOUT_MS = 120_000
const HTTPS_REMOTE_CHECK_TIMEOUT_MS = 20_000
const HTTPS_CLONE_TIMEOUT_MS = 240_000
const LOGIN_TIMEOUT_MS = 10 * 60_000
const BRANCH_VALIDATION_TIMEOUT_MS = 10_000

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

  constructor(message = "本地知识库存在未提交或未推送的改动，已暂停更新") {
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
      env: gitAuthEnvironment(withoutGitRepositoryOverrides(process.env), "quiet"),
      ...(options?.useExecTimeout === false ? {} : { timeout }),
      maxBuffer: 1024 * 1024,
      windowsHide: true,
      signal
    })
    options?.onSettled?.()
    return stdout.trim()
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
  operation: "远端检查" | "克隆",
  run: (url: string, timeout: number) => Promise<T>,
  signal?: AbortSignal,
  prepareFallback?: () => Promise<void>
): Promise<T> {
  const https = source.url.toLowerCase().startsWith("https://")
  const httpsTimeout = operation === "克隆" ? HTTPS_CLONE_TIMEOUT_MS : HTTPS_REMOTE_CHECK_TIMEOUT_MS
  const primaryTimeout = https ? httpsTimeout : GIT_TIMEOUT_MS
  if (!source.sshUrl || source.sshUrl === source.url) return run(source.url, primaryTimeout)

  try {
    return await run(source.sshUrl, GIT_TIMEOUT_MS)
  } catch (sshError) {
    if (isAborted(sshError, signal)) throw sshError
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

async function getReusableLocalCommit(
  destination: string,
  source: KnowledgeRepositorySource & { ref: string },
  signal?: AbortSignal
): Promise<string | null> {
  try {
    const directory = await stat(destination)
    if (!directory.isDirectory()) {
      console.log("[knowledge_manage] 本地知识库目录无效，回退重新克隆")
      return null
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null
    throw error
  }

  try {
    const topLevel = await git(["rev-parse", "--show-toplevel"], destination, signal)
    if ((await realpath(topLevel)) !== (await realpath(destination))) {
      console.log("[knowledge_manage] 本地知识库不是目标仓库，回退重新克隆")
      return null
    }
    const changes = await knowledgeWorkspaceHasChanges(destination, signal)
    if (changes) {
      throw new KnowledgeRepositoryLocalChangesError()
    }
    let upstream: string
    try {
      upstream = await git(
        ["rev-parse", "--abbrev-ref", "--symbolic-full-name", "@{upstream}"],
        destination,
        signal
      )
    } catch (error) {
      if (isAborted(error, signal)) throw error
      throw new KnowledgeRepositoryLocalChangesError("无法确认本地知识库 upstream，已暂停更新")
    }
    const ahead = await git(["rev-list", "--count", `${upstream}..HEAD`], destination, signal)
    if (Number.parseInt(ahead, 10) > 0) throw new KnowledgeRepositoryLocalChangesError()
    const branch = await git(["symbolic-ref", "--short", "HEAD"], destination, signal)
    const origin = await git(["remote", "get-url", "origin"], destination, signal)
    if (branch !== source.ref || (origin !== source.url && origin !== source.sshUrl)) return null
    const commit = await git(["rev-parse", "--verify", "HEAD^{commit}"], destination, signal)
    return commit
  } catch (error) {
    if (isAborted(error, signal) || error instanceof KnowledgeRepositoryLocalChangesError)
      throw error
    console.log("[knowledge_manage] 本地知识库无法复用，回退重新克隆")
    return null
  }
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

function cloneArgs(ref: string, url: string, checkout: string): string[] {
  return ["clone", "--depth", "1", "--single-branch", "--branch", ref, "--", url, checkout]
}

export interface KnowledgeLoginRequest extends Pick<KnowledgeGitLogin, "mode" | "repoUrl"> {
  parentHwnd?: string
  webContentsId: number
  signal: AbortSignal
}

export type KnowledgeCheckout = (checkout: string) => Promise<void>

async function cloneWithLogin(
  login: KnowledgeLoginRequest,
  ref: string,
  cwd: string,
  destination: string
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
    const env = gitAuthEnvironment(
      withoutGitRepositoryOverrides(process.env),
      mode,
      login.parentHwnd
    )
    const args = ["-C", cwd, ...gitConfig(), ...cloneArgs(ref, repoUrl, destination)]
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

// Clone once for both workspaces, even when the user opted out of a credential helper.
// Keep the pristine checkout private until both local-change checks and installs finish.
export async function withKnowledgeLogin<T>(
  login: KnowledgeLoginRequest,
  ref: string,
  sync: (prepare: KnowledgeCheckout) => Promise<T>
): Promise<T> {
  const root = join(getCmbCoworkAgentDataRoot(), "knowledge")
  await mkdir(root, { recursive: true })
  const temporary = await mkdtemp(join(root, ".login-"))
  const snapshot = join(temporary, "checkout")
  let cloned: Promise<void> | undefined
  try {
    return await sync(async (checkout) => {
      cloned ??= cloneWithLogin(login, ref, root, snapshot)
      await cloned
      login.signal.throwIfAborted()
      await cp(snapshot, checkout, { recursive: true, verbatimSymlinks: true })
      login.signal.throwIfAborted()
    })
  } finally {
    await rm(temporary, { recursive: true, force: true })
  }
}

/**
 * Synchronize one Git branch into <app data>/knowledge/<idKey>/<role>.
 *
 * Callers must await completion before synchronizing the same source again.
 * This primitive does not schedule background work or manage active readers.
 * The returned checkout is an app-owned cache; local edits pause synchronization.
 * An unchanged, clean checkout is reused after checking the remote branch head.
 */
export async function syncKnowledgeRepository(
  source: KnowledgeRepositorySource,
  options: { signal?: AbortSignal; prepareCheckout?: KnowledgeCheckout } = {}
): Promise<KnowledgeRepositoryResult> {
  const normalized = await validateKnowledgeRepositorySource(source, options.signal)
  const root = join(getCmbCoworkAgentDataRoot(), "knowledge")
  const destination = knowledgeDirectory(normalized.idKey, normalized.role)
  await mkdir(join(root, normalized.idKey), { recursive: true })
  const localCommit = await getReusableLocalCommit(destination, normalized, options.signal)
  const runGit = (args: string[], timeout: number): Promise<string> =>
    git(args, root, options.signal, timeout)
  if (localCommit && !options.prepareCheckout) {
    const remoteCommit = await getRemoteCommit(normalized, runGit, options.signal)
    if (remoteCommit === localCommit) {
      options.signal?.throwIfAborted()
      return { ...normalized, path: destination, commit: localCommit, updated: false }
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
    if (options.prepareCheckout) {
      await options.prepareCheckout(checkout)
      // Login can take minutes. Keep edits made while the credential window was open.
      if (localCommit !== (await getReusableLocalCommit(destination, normalized, options.signal))) {
        throw new KnowledgeRepositoryLocalChangesError()
      }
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
    options.signal?.throwIfAborted()
    try {
      await rename(destination, backup)
      hadPrevious = true
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error
    }
    try {
      await rename(checkout, destination)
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
