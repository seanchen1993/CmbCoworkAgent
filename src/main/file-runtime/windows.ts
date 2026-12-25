import { randomBytes } from "node:crypto"
import { execFile, spawn } from "node:child_process"
import { existsSync } from "node:fs"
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
import { release, tmpdir } from "node:os"
import { basename, join, isAbsolute, relative } from "node:path"
import { promisify } from "node:util"
import launcher from "./isolated.py?raw"
import supervisor from "./windows.cs?raw"
import {
  ProgramFailure,
  requireValid,
  runPreparedProgram,
  type Launcher,
  type Program,
  type Runtime
} from "./runner"

const system = process.env.SystemRoot ?? ""
const powershell = join(system, "System32/WindowsPowerShell/v1.0/powershell.exe")
const compiler = join(system, "Microsoft.NET/Framework64/v4.0.30319/csc.exe")
const exec = promisify(execFile)

export function windowsSandboxAvailable(): boolean {
  return (
    process.platform === "win32" &&
    process.arch === "x64" &&
    isAbsolute(system) &&
    Number(release().split(".")[2]) >= 17763 &&
    [powershell, compiler].every(existsSync)
  )
}

// Drop inherited permissions before placing any private data or executables here.
// The path never becomes part of the fixed PowerShell command.
export async function protectWindowsDirectory(dir: string) {
  await privateAcl(dir, true)
}

async function privateAcl(dir: string, initialize: boolean, readSid = "", extra = false) {
  requireValid(windowsSandboxAvailable() && /^[A-Za-z]:\\/.test(dir), "runtime_unavailable")
  await exec(
    powershell,
    [
      "-NoProfile",
      "-NonInteractive",
      "-Command",
      `
    $ErrorActionPreference = 'Stop'
    $path = $env:CMB_PRIVATE_DIRECTORY
    $identity = [Security.Principal.WindowsIdentity]::GetCurrent()
    $sid = $identity.User
    if ([IO.File]::GetAttributes($path) -band [IO.FileAttributes]::ReparsePoint) { exit 1 }
    $owner = [IO.Directory]::GetAccessControl($path).GetOwner([Security.Principal.SecurityIdentifier])
    # Elevated runners may create directories owned by their token's Administrators group.
    if ($owner -ne $sid -and !($env:CMB_INITIALIZE -eq "1" -and $owner -eq $identity.Owner -and
        $owner.IsWellKnown([Security.Principal.WellKnownSidType]::BuiltinAdministratorsSid))) { exit 1 }
    $acl = [Security.AccessControl.DirectorySecurity]::new()
    $acl.SetAccessRuleProtection($true,$false)
    $acl.AddAccessRule([Security.AccessControl.FileSystemAccessRule]::new($sid,'FullControl','ContainerInherit,ObjectInherit','None','Allow'))
    if ($env:CMB_INITIALIZE -eq "1") {
      if ([IO.Directory]::GetFileSystemEntries($path).Length) { exit 1 }
      if ($owner -ne $sid) { $acl.SetOwner($sid) }
      [IO.Directory]::SetAccessControl($path,$acl)
      if ([IO.Directory]::GetFileSystemEntries($path).Length) { exit 1 }
    }
    $actual = [IO.Directory]::GetAccessControl($path)
    $rules = $actual.GetAccessRules($true,$true,[Security.Principal.SecurityIdentifier])
    if ($actual.GetOwner([Security.Principal.SecurityIdentifier]) -ne $sid -or
        !$actual.AreAccessRulesProtected -or $rules.Count -ne 1 -or $rules[0].IdentityReference -ne $sid -or
        $rules[0].AccessControlType -ne "Allow" -or $rules[0].FileSystemRights -ne "FullControl" -or
        $rules[0].InheritanceFlags -ne "ContainerInherit,ObjectInherit" -or $rules[0].PropagationFlags -ne "None") { exit 1 }
    if ($env:CMB_RUNTIME_SID) {
      $reader = [Security.Principal.SecurityIdentifier]::new($env:CMB_RUNTIME_SID)
      foreach ($pack in $env:CMB_PACKS.ToCharArray()) {
        $child = [IO.Directory]::CreateDirectory([IO.Path]::Combine($path,[string]$pack))
        if ($child.Attributes -band [IO.FileAttributes]::ReparsePoint) { exit 1 }
        $access = $child.GetAccessControl()
        $access.AddAccessRule([Security.AccessControl.FileSystemAccessRule]::new($reader,'ReadAndExecute','ContainerInherit,ObjectInherit','None','Allow'))
        $child.SetAccessControl($access)
      }
    }
  `
    ],
    {
      cwd: system,
      windowsHide: true,
      timeout: 10000,
      env: {
        SystemRoot: system,
        CMB_PRIVATE_DIRECTORY: dir,
        CMB_RUNTIME_SID: readSid,
        CMB_PACKS: extra ? "BC" : "B",
        CMB_INITIALIZE: initialize ? "1" : "0"
      }
    }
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
  await new Promise<void>((resolve, reject) => {
    const child = spawn(join(dir, "sandbox.exe"), args, {
      cwd: dir,
      windowsHide: true,
      env: { SystemRoot: system, CMB_RUNTIME_SID: runtime.readSid ?? "" },
      stdio: ["pipe", "ignore", "ignore"]
    })
    // EOF also covers an Electron crash. Give the supervisor time to terminate
    // the job and remove the profile before resorting to kill-on-close.
    const stop = () => child.stdin.destroy()
    const timer = setTimeout(() => child.kill(), 35000)
    signal.addEventListener("abort", stop, { once: true })
    let failed = false
    child.once("error", () => {
      failed = true
    })
    child.stdin.on("error", () => {
      failed = true
    })
    child.once("close", (code) => {
      clearTimeout(timer)
      signal.removeEventListener("abort", stop)
      if (signal.aborted) reject(new ProgramFailure("cancelled"))
      else if (code !== null && code >>> 0 === 0xc0000044)
        reject(new ProgramFailure("limit_exceeded"))
      else if (failed || code === 70 || code === null || code >>> 0 >= 0xc0000000)
        reject(new ProgramFailure("runtime_unavailable"))
      else if (code === 0) resolve()
      else if (check) reject(new ProgramFailure("verification_failed"))
      else if (code === 71) reject(new ProgramFailure("missing_module"))
      else if (code === 72) reject(new ProgramFailure("limit_exceeded"))
      else if (code === 73) reject(new ProgramFailure("permission_denied"))
      else reject(new ProgramFailure("program_error"))
    })
  })
}

// Cache only our fixed supervisor in main-process memory. Never reuse a job file,
// a sandbox identity, or a running interpreter. Failed builds remain retryable.
let supervisorImage: Buffer | undefined
async function stageSupervisor(dir: string) {
  const exe = join(dir, "sandbox.exe")
  if (supervisorImage) return writeFile(exe, supervisorImage, { flag: "wx" })
  await writeFile(join(dir, "sandbox.cs"), supervisor, { flag: "wx" })
  await exec(
    compiler,
    ["/noconfig", "/nologo", "/platform:x64", "/r:System.dll", "/out:sandbox.exe", "sandbox.cs"],
    {
      cwd: dir,
      windowsHide: true,
      timeout: 15000,
      env: { SystemRoot: system, TEMP: dir, TMP: dir }
    }
  )
  supervisorImage = await readFile(exe)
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
    await stageSupervisor(dir)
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
