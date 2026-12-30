// Availability checks also run in plain Node Bot and workflow processes.
// Keep this module independent of Electron and bundled launcher resources.
import { accessSync, constants, existsSync } from "node:fs"
import { release } from "node:os"
import { isAbsolute } from "node:path"

export const system = process.env.SystemRoot ?? ""

export function windowsSandboxAvailable(): boolean {
  return (
    process.platform === "win32" &&
    process.arch === "x64" &&
    isAbsolute(system) &&
    Number(release().split(".")[2]) >= 17763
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

export const bwrap = "file-sandbox/bin/bwrap"
export const linuxSandboxFiles = [
  bwrap,
  "file-sandbox/lib/libcap.so.2",
  "file-sandbox/lib/libseccomp.so.2"
]
export const libs = "/lib/x86_64-linux-gnu"

export function canRunFileProgram(): boolean {
  if (process.platform === "win32") return windowsSandboxAvailable()
  if (process.platform === "darwin") return macosSandboxAvailable()
  return (
    process.platform === "linux" &&
    process.arch === "x64" &&
    process.getuid?.() !== 0 &&
    [libs, "/lib64", "/dev/shm"].every(existsSync)
  )
}
