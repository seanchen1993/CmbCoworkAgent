import { execFile } from "node:child_process"
import { constants, type BigIntStats } from "node:fs"
import { access, realpath, stat } from "node:fs/promises"
import { posix as path } from "node:path"
import { promisify } from "node:util"

// Background collection on managed Windows desktops can spend several seconds
// just starting Git. Interactive edit capture has a separate, shorter budget.
export const ADOPTION_GIT_TIMEOUT_MS = 20_000

const exec = promisify(execFile)
const appleShim = "/usr/bin/git"
const cacheMs = 60_000
let missingUntilRestart = false
let cached: { key: string; until: number; executable: Promise<string | null> } | undefined

async function executablePath(
  candidate: string,
  launcher: BigIntStats | null
): Promise<string | null | undefined> {
  try {
    const file = await realpath(candidate)
    const info = await stat(file, { bigint: true })
    if (!info.isFile()) return null
    if (launcher && info.dev === launcher.dev && info.ino === launcher.ino) return appleShim
    await access(file, constants.X_OK)
    return file
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code
    return ["ENOENT", "ENOTDIR", "EACCES"].includes(code ?? "") ? null : undefined
  }
}

// null means no usable installation. An inconclusive probe can be retried.
async function findMacGit(searchPath: string): Promise<string | null | undefined> {
  // Executing Apple's launcher (even with --version) can open the system installer.
  // Resolve symlinks too, so an alias to that launcher cannot bypass the check.
  const launcher = await stat(appleShim, { bigint: true }).catch(() => null)
  let sawAppleLauncher = false
  let inconclusive = false
  for (const dir of new Set(searchPath.split(":"))) {
    if (!path.isAbsolute(dir)) continue
    const git = await executablePath(path.join(dir, "git"), launcher)
    if (git === appleShim) sawAppleLauncher = true
    else if (git) return git
    else if (git === undefined) inconclusive = true
  }
  if (!sawAppleLauncher) return inconclusive ? undefined : null
  try {
    const { stdout } = await exec("/usr/bin/xcode-select", ["--print-path"], {
      timeout: 1000,
      maxBuffer: 8192
    })
    const developerDir = stdout.trim()
    if (!path.isAbsolute(developerDir)) return undefined
    const git = await executablePath(path.join(developerDir, "usr/bin/git"), launcher)
    if (git && git !== appleShim) return git
    return inconclusive || git === undefined ? undefined : null
  } catch (error) {
    const code = (error as { code?: number | string }).code
    return !inconclusive && (code === 2 || code === 1 || code === "ENOENT") ? null : undefined
  }
}

/** Coalesce concurrent probes, including misses. Never run a Git command to detect Git. */
export async function findBackgroundGitExecutable(): Promise<string | null> {
  if (process.platform !== "darwin") return "git"
  if (missingUntilRestart) return null
  const searchPath = process.env.PATH ?? "/usr/bin:/bin"
  const key = searchPath + "\0" + (process.env.DEVELOPER_DIR ?? "")
  if (!cached || cached.key !== key || cached.until <= Date.now()) {
    const executable = findMacGit(searchPath).then((git) => {
      if (git === null && cached?.executable === executable) missingUntilRestart = true
      return git ?? null
    })
    cached = { key, until: Date.now() + cacheMs, executable }
  }
  return cached.executable
}

export async function backgroundGitExecutable(): Promise<string> {
  const git = await findBackgroundGitExecutable()
  if (!git)
    throw Object.assign(new Error("Git unavailable for background collection"), { code: "ENOENT" })
  return git
}
