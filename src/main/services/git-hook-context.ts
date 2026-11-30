import { execFile } from "node:child_process"
import { createHash } from "node:crypto"
import { homedir } from "node:os"
import { isAbsolute, relative, resolve as resolvePath } from "node:path"
import { promisify } from "node:util"
import { HOOK_NAMES, type HookName } from "./git-hook-wrapper"

const execFileAsync = promisify(execFile)
export const GIT_EXEC_TIMEOUT_MS = 10_000

export function gitHookRepoKey(gitRoot: string): string {
  return createHash("sha1").update(gitRoot.trim().replace(/\\/g, "/").toLowerCase()).digest("hex")
}

interface GitContext {
  gitRoot: string
  gitCommonDir: string
  hookPaths: Record<HookName, string>
  hasExternalHookPath: boolean
}

export async function runGit(
  cwd: string,
  args: string[],
  options?: { timeoutMs?: number; env?: NodeJS.ProcessEnv }
): Promise<string> {
  const { stdout } = await execFileAsync("git", args, {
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

export function resolveGitPath(rawPath: string, cwd: string): string {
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
  const rel = relative(normalizedParent, normalizedChild)
  return !rel || (!rel.startsWith("..") && !isAbsolute(rel))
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

export async function resolveGitContext(workspacePath: string): Promise<GitContext | null> {
  const workspace = workspacePath.trim()
  if (!workspace) return null

  try {
    const gitRoot = await runGit(workspace, ["rev-parse", "--show-toplevel"])
    const gitCommonDir = await resolveGitCommonDir(gitRoot)
    const hookPaths = {} as Record<HookName, string>
    let hasExternalHookPath = false
    for (const hook of HOOK_NAMES) {
      const resolved = await resolveHookPath(gitRoot, gitCommonDir, hook)
      hookPaths[hook] = resolved.path
      if (!resolved.isGitInternal) hasExternalHookPath = true
    }
    return { gitRoot, gitCommonDir, hookPaths, hasExternalHookPath }
  } catch {
    return null
  }
}
