import { execFile, spawn } from "node:child_process"
import { accessSync, constants } from "node:fs"
import { lstat, mkdtemp, mkdir, opendir, realpath, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { basename, join, relative, isAbsolute } from "node:path"
import { promisify } from "node:util"
import launcher from "./isolated.py?raw"
import {
  type Runtime,
  type Program,
  ProgramFailure,
  reclaimFileJobs,
  requireValid,
  runPreparedProgram
} from "./runner"

const sandbox = "/usr/bin/sandbox-exec"
const ps = "/bin/ps"

export function macosSandboxAvailable(): boolean {
  if (process.platform !== "darwin" || process.arch !== "arm64" || !process.getuid?.()) return false
  try {
    accessSync(sandbox, constants.X_OK)
    accessSync(ps, constants.X_OK)
    return true
  } catch {
    return false
  }
}

// Pass every path through sandbox-exec's parameter table, never as Scheme source.
// Only the bundled interpreter may exec. No fork, network, system services or
// ambient home/workspace reads. The second interpreter cannot modify artifacts.
export function macosSandboxArgs(
  runtime: Runtime,
  dir: string,
  inputs: string[],
  outputs: string[],
  check: boolean
) {
  const args: string[] = []
  function path(value: string, scope = "literal") {
    const name = "P" + args.length
    args.push("-D", name + "=" + value)
    return "(" + scope + ' (param "' + name + '"))'
  }
  const libraries = [
    '(subpath "/usr/lib")',
    '(subpath "/System/Library")',
    path(runtime.root, "subpath")
  ]
  if (runtime.extra) libraries.push(path(runtime.extra, "subpath"))
  const readable = ["job", ...(check ? [] : inputs), ...outputs].map((v) => path(join(dir, v)))
  const policy = [
    "(version 1)",
    "(deny default)",
    "(allow process-exec " + path(runtime.python) + ")",
    "(allow process-info* (target same-sandbox))",
    '(allow sysctl-read (sysctl-name-prefix "hw.") (sysctl-name "kern.osrelease") (sysctl-name "kern.osversion") (sysctl-name "kern.ostype") (sysctl-name "kern.osproductversion"))',
    "(allow file-read* file-map-executable " + libraries.join(" ") + ")",
    '(allow file-read* (literal "/dev/null") (literal "/dev/urandom") (literal "/dev/random"))',
    "(allow file-read* " + readable.join(" ") + ")",
    "(allow file-read-metadata " + path(dir) + ")"
  ]
  if (!check) {
    const scratch = path(join(dir, "scratch"), "subpath")
    const writable = ["report", ...outputs].map((v) => path(join(dir, v)))
    policy.push(
      "(allow file-write-data " + writable.join(" ") + ")",
      "(allow file-read* " + scratch + ")",
      "(allow file-write-create file-write-data file-write-unlink (require-all " +
        scratch +
        " (vnode-type REGULAR-FILE)))"
    )
  }
  return [...args, "-p", policy.join("\n")]
}

// Darwin's address-space limit isn't an RSS quota. Sample resident memory and
// aggregate scratch usage as well as the launcher's per-file and CPU limits.
async function withinBudget(pid: number, scratch?: string) {
  const { stdout } = await promisify(execFile)(ps, ["-o", "rss=", "-p", String(pid)], {
    env: {},
    timeout: 1000
  })
  if (!(Number(stdout) > 0 && Number(stdout) <= 1024 ** 2)) return false
  if (!scratch) return true
  let count = 0
  let bytes = 0
  for await (const entry of await opendir(scratch)) {
    if (++count > 256) return false
    try {
      const stat = await lstat(join(scratch, entry.name))
      if (!stat.isFile() || stat.nlink !== 1) return false
      bytes += stat.size
      if (bytes > 64 * 1024 ** 2) return false
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error
    }
  }
  return true
}

async function launch(
  runtime: Runtime,
  dir: string,
  inputs: string[],
  outputs: string[],
  check: boolean,
  signal: AbortSignal
) {
  const scratch = join(dir, "scratch")
  const args = macosSandboxArgs(runtime, dir, inputs, outputs, check)
  args.push(
    runtime.python,
    "-I",
    "-B",
    "-S",
    "-c",
    launcher,
    check ? "check" : "run",
    dir,
    runtime.root,
    runtime.extra ?? ""
  )
  requireValid(!signal.aborted, "cancelled")
  await new Promise<void>((resolve, reject) => {
    const child = spawn(sandbox, args, {
      cwd: dir,
      stdio: "ignore",
      env: {
        LANG: "en_US.UTF-8",
        HOME: scratch,
        TMPDIR: scratch,
        OPENBLAS_NUM_THREADS: "1",
        OMP_NUM_THREADS: "1",
        VECLIB_MAXIMUM_THREADS: "1"
      }
    })
    let failure = ""
    const stop = (code: string) => {
      failure = code
      child.kill("SIGKILL")
    }
    const cancel = () => stop("cancelled")
    const timeout = setTimeout(() => stop("limit_exceeded"), 20000)
    let pending = false
    const monitor = setInterval(async () => {
      if (pending || !child.pid) return
      pending = true
      try {
        if (!(await withinBudget(child.pid, check ? undefined : scratch))) stop("limit_exceeded")
      } catch {
        if (child.exitCode === null && child.signalCode === null) stop("runtime_unavailable")
      } finally {
        pending = false
      }
    }, 250)
    signal.addEventListener("abort", cancel, { once: true })
    child.on("error", () => {
      failure = "runtime_unavailable"
    })
    child.once("close", (code, killed) => {
      clearTimeout(timeout)
      clearInterval(monitor)
      signal.removeEventListener("abort", cancel)
      if (signal.aborted) reject(new ProgramFailure("cancelled"))
      else if (failure) reject(new ProgramFailure(failure))
      else if (code === 0) resolve()
      else if (code === 70) reject(new ProgramFailure("runtime_unavailable"))
      else if (check) reject(new ProgramFailure("verification_failed"))
      else if (killed || code === 72) reject(new ProgramFailure("limit_exceeded"))
      else if (code === 71) reject(new ProgramFailure("missing_module"))
      else if (code === 73) reject(new ProgramFailure("permission_denied"))
      else reject(new ProgramFailure("program_error"))
    })
  })
}

export async function runMacosProgram(runtime: Runtime, request: Program, signal: AbortSignal) {
  requireValid(macosSandboxAvailable() && process.getuid, "runtime_unavailable")
  const root = await realpath(runtime.root)
  const python = await realpath(runtime.python)
  const extra = runtime.extra && (await realpath(runtime.extra))
  const executable = relative(root, python)
  requireValid(
    executable && !executable.startsWith("..") && !isAbsolute(executable),
    "runtime_unavailable"
  )
  const base = await realpath(tmpdir())
  await reclaimFileJobs(base, "macos", process.getuid())
  requireValid(!signal.aborted, "cancelled")
  const dir = await mkdtemp(join(base, "cmb-file-v1-macos-" + process.pid + "-"))
  try {
    await writeFile(join(dir, ".owner"), basename(dir), { flag: "wx", mode: 0o600 })
    await mkdir(join(dir, "scratch"), { mode: 0o700 })
    return await runPreparedProgram(
      { ...runtime, root, python, extra },
      request,
      signal,
      dir,
      launch,
      (name) => join(dir, name)
    )
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
}
