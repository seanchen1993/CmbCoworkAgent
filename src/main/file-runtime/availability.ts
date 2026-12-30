import { app } from "electron"
import { existsSync } from "node:fs"
import { join } from "node:path"
import { getWindowsSandboxMode } from "../storage"
import { canRunFileProgram } from "./platform"

declare const __CMB_DEV_RUNTIME_ROOT__: string

export function runtimeRoot() {
  if (app?.isPackaged) return join(process.resourcesPath, "file-runtime")
  return app?.isPackaged === false && typeof __CMB_DEV_RUNTIME_ROOT__ === "string"
    ? __CMB_DEV_RUNTIME_ROOT__
    : ""
}

export function runtimeAvailable() {
  const root = runtimeRoot()
  return (
    !!root &&
    process.env.CMB_ATTACHMENT_ON_DEMAND === "1" &&
    process.env.CMB_DESKTOP_ATTACHMENT_QA_DISABLED !== "1" &&
    (process.platform !== "win32" || getWindowsSandboxMode() !== "readonly") &&
    canRunFileProgram() &&
    existsSync(join(root, "manifest.json"))
  )
}
