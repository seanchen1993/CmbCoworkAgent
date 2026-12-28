// Availability checks also run in plain Node Bot and workflow processes.
// Keep this module independent of Electron and bundled launcher resources.
import { accessSync, constants, existsSync } from "node:fs"
import { release } from "node:os"
import { isAbsolute, join } from "node:path"

export const system = process.env.SystemRoot ?? ""
export const powershell = join(system, "System32/WindowsPowerShell/v1.0/powershell.exe")
export const compiler = join(system, "Microsoft.NET/Framework64/v4.0.30319/csc.exe")

export function windowsSandboxAvailable(): boolean {
  return (
    process.platform === "win32" &&
    process.arch === "x64" &&
    isAbsolute(system) &&
    Number(release().split(".")[2]) >= 17763 &&
    [powershell, compiler].every(existsSync)
  )
}

export const sandbox = "/usr/bin/sandbox-exec"
export const ps = "/bin/ps"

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

export const bwrap = "/usr/bin/bwrap"
export const libs = "/lib/x86_64-linux-gnu"

export function canRunFileProgram(): boolean {
  if (process.platform === "win32") return windowsSandboxAvailable()
  if (process.platform === "darwin") return macosSandboxAvailable()
  return (
    process.platform === "linux" &&
    process.arch === "x64" &&
    process.getuid?.() !== 0 &&
    [bwrap, libs + "/libseccomp.so.2", "/lib64", "/dev/shm"].every(existsSync)
  )
}
