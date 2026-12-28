import { createHash, randomBytes } from "node:crypto"
import { spawn } from "node:child_process"
import { lstatSync, readdirSync, readFileSync } from "node:fs"
import { runtimeFailure, RuntimeFailure, supervisorFailure } from "./failure"
import { system, windowsSandboxAvailable } from "./platform"
import {
  lstat,
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  realpath,
  rm,
  rmdir,
  unlink,
  writeFile
} from "node:fs/promises"
import { tmpdir } from "node:os"
import { basename, join, isAbsolute, relative } from "node:path"
import launcher from "./isolated.py?raw"
import {
  ProgramFailure,
  requireValid,
  runPreparedProgram,
  type Launcher,
  type Program,
  type Runtime
} from "./runner"

export { windowsSandboxAvailable }
declare const __CMB_FILE_SANDBOX_SHA256__: string
declare const __CMB_DEV_RUNTIME_ROOT__: string

// The launcher has full user rights. Also pin the signed binary in the
// application and reject sidecars (including .config) before every spawn.
export function verifiedLauncher(dir: string, expected: string) {
  try {
    const file = join(dir, "sandbox.exe")
    const stat = lstatSync(file)
    if (
      !isAbsolute(dir) ||
      !lstatSync(dir).isDirectory() ||
      !stat.isFile() ||
      stat.nlink !== 1 ||
      stat.size > 1024 * 1024 ||
      readdirSync(dir).length !== 1 ||
      createHash("sha256").update(readFileSync(file)).digest("hex") !== expected
    )
      throw new RuntimeFailure("launcher")
    return file
  } catch (error) {
    throw runtimeFailure("launcher", error)
  }
}

function launcherPath() {
  if (typeof __CMB_FILE_SANDBOX_SHA256__ !== "string") throw new RuntimeFailure("launcher")
  return verifiedLauncher(
    join(__CMB_DEV_RUNTIME_ROOT__ || join(process.resourcesPath, "file-runtime"), "file-sandbox"),
    __CMB_FILE_SANDBOX_SHA256__
  )
}

// Drop inherited permissions before placing any private data or executables here.
export async function protectWindowsDirectory(dir: string) {
  await privateAcl(dir, true)
}

async function privateAcl(dir: string, initialize: boolean, readSid = "", extra = false) {
  if (!windowsSandboxAvailable() || !/^[A-Za-z]:\\/.test(dir)) throw new RuntimeFailure("acl")
  await supervise(
    ["--acl", dir, initialize ? "init" : "check", readSid ? (extra ? "BC" : "B") : ""],
    readSid
  )
}

const launch: Launcher = async (runtime, dir, inputs, outputs, check, signal) => {
  requireValid(!signal.aborted, "cancelled")
  const args = [
    dir,
    runtime.python,
    runtime.root,
    runtime.extra ?? "-",
    check ? "check" : "run",
    ...inputs,
    ...outputs
  ]
  if (!check) args.push("report")
  await supervise(args, runtime.readSid, signal, check)
}

async function supervise(args: string[], readSid = "", signal?: AbortSignal, check = false) {
  const exe = launcherPath()
  await new Promise<void>((resolve, reject) => {
    const child = spawn(exe, args, {
      cwd: system,
      windowsHide: true,
      env: { SystemRoot: system, CMB_RUNTIME_SID: readSid },
      stdio: ["pipe", "ignore", "pipe"]
    })
    let diagnostic = ""
    child.stderr.on("data", (data: Buffer) => {
      diagnostic = (diagnostic + data.subarray(0, 64).toString("ascii")).slice(0, 64)
    })
    // EOF also covers an Electron crash. Give the supervisor time to terminate
    // the job and remove the profile before resorting to kill-on-close.
    const stop = () => child.stdin.destroy()
    let timeout = false
    const timer = setTimeout(
      () => {
        timeout = true
        child.kill()
      },
      signal ? 35000 : 10000
    )
    signal?.addEventListener("abort", stop, { once: true })
    let failed: RuntimeFailure | undefined
    const fail = (error: Error) => {
      failed = runtimeFailure("start", error)
    }
    child.once("error", fail)
    child.stdin.on("error", fail)
    child.stderr.on("error", fail)
    child.once("close", (code) => {
      clearTimeout(timer)
      signal?.removeEventListener("abort", stop)
      if (signal?.aborted) reject(new ProgramFailure("cancelled"))
      else if (timeout) reject(new RuntimeFailure("timeout"))
      else if (failed) reject(failed)
      else if (!signal && code !== 0) reject(supervisorFailure(diagnostic, code))
      else if (code !== null && code >>> 0 === 0xc0000044)
        reject(new ProgramFailure("limit_exceeded"))
      else if (code === 70 || code === null || code >>> 0 >= 0xc0000000)
        reject(supervisorFailure(diagnostic, code))
      else if (code === 0) resolve()
      else if (check) reject(new ProgramFailure("verification_failed"))
      else if (code === 71) reject(new ProgramFailure("missing_module"))
      else if (code === 72) reject(new ProgramFailure("limit_exceeded"))
      else if (code === 73) reject(new ProgramFailure("permission_denied"))
      else reject(new ProgramFailure("program_error"))
    })
  })
}

// runtime must be the private verified snapshot, never the installed trees.
export async function runWindowsProgram(runtime: Runtime, request: Program, signal: AbortSignal) {
  const python = relative(runtime.root, runtime.python)
  requireValid(
    windowsSandboxAvailable() && python && !python.startsWith("..") && !isAbsolute(python),
    "runtime_unavailable"
  )
  // The snapshot parent has an owner-only inheritable ACL. A fresh sibling
  // of B/C inherits it without granting the runtime reader access to any job.
  const parent = join(runtime.root, "..")
  if (runtime.readSid) requireValid((await lstat(parent)).isDirectory(), "runtime_unavailable")
  const dir = runtime.readSid
    ? await mkdtemp(join(parent, "job-"))
    : await createPrivateDirectory("job")
  try {
    requireValid(!signal.aborted, "cancelled")
    await mkdir(join(dir, "run"))
    await mkdir(join(dir, "check"))
    await writeFile(join(dir, "launcher.py"), launcher, { flag: "wx" })
    requireValid(!signal.aborted, "cancelled")
    return await runPreparedProgram(runtime, request, signal, dir, launch, (name) =>
      join(dir, name)
    )
  } finally {
    await rm(dir, { recursive: true, force: true, maxRetries: 5 })
  }
}
const prefix = "cmb-win-v1-"

// The marker is created only inside a protected directory and is inaccessible
// to the sandbox. Reuse of a PID conservatively defers collection.
export async function reclaimWindowsJobs(parent: string) {
  for (const name of await readdir(parent)) {
    if (!name.startsWith(prefix)) continue
    const match = /^(snapshot|job)-([1-9][0-9]{0,9})-[a-zA-Z0-9]{6}$/.exec(
      name.slice(prefix.length)
    )
    if (!match) continue
    try {
      process.kill(Number(match[2]), 0)
      continue
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ESRCH") continue
    }
    const dir = join(parent, name)
    try {
      if (!(await lstat(dir)).isDirectory()) continue
      await privateAcl(dir, false)
      const owner = join(dir, ".owner")
      const stat = await lstat(owner)
      if (
        !stat.isFile() ||
        stat.nlink !== 1 ||
        stat.size !== name.length ||
        (await readFile(owner, "utf8")) !== name
      )
        continue
      const entries = await readdir(dir, { withFileTypes: true })
      for (const entry of entries) {
        if (entry.name === ".owner") continue
        if (
          entry.isDirectory() &&
          (match[1] === "snapshot" ? /^(?:[BC]|job-[a-zA-Z0-9]{6})$/ : /^(run|check)$/).test(
            entry.name
          )
        )
          continue
        if (
          match[1] !== "job" ||
          !entry.isFile() ||
          !/^(job|report|launcher\.py|sandbox\.(cs|exe)|(?:in|out)\d{1,2}\.[a-zA-Z0-9]{1,16})$/.test(
            entry.name
          ) ||
          (await lstat(join(dir, entry.name))).nlink !== 1
        )
          throw Error()
      }
      for (const entry of entries)
        if (entry.name !== ".owner")
          await rm(join(dir, entry.name), { recursive: true, force: true, maxRetries: 3 })
      await unlink(owner)
      await rmdir(dir)
    } catch {
      // Incomplete evidence, an open file, or another instance already collected it.
    }
  }
}

async function createPrivateDirectory(kind: "snapshot" | "job", readSid = "", extra = false) {
  const parent = await realpath(tmpdir())
  await reclaimWindowsJobs(parent)
  const dir = await mkdtemp(join(parent, prefix + kind + "-" + process.pid + "-"))
  try {
    await privateAcl(dir, true, readSid, extra)
    await writeFile(join(dir, ".owner"), basename(dir), { flag: "wx" })
    return dir
  } catch (error) {
    if (readSid) for (const pack of ["B", "C"]) await rmdir(join(dir, pack)).catch(() => {})
    await rmdir(dir).catch(() => {})
    throw error
  }
}

// A random capability SID scopes read/execute to this tree. Grant it before
// files are created so launching a new LPAC never rewrites their ACLs.
export async function createWindowsSnapshotDirectory(extra: boolean) {
  const bytes = randomBytes(32)
  const readSid =
    "S-1-15-3-1024-" + Array.from({ length: 8 }, (_, i) => bytes.readUInt32LE(i * 4)).join("-")
  return { dir: await createPrivateDirectory("snapshot", readSid, extra), readSid }
}
