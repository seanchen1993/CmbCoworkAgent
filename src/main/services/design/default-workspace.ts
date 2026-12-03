import { lstatSync, mkdirSync } from "node:fs"
import { join } from "node:path"
import { windowsStorageLocation } from "../../storage-management/runtime-location"

/** Only use the new default after a Windows storage selection or deployment override. */
export function managedDesignWorkspace(): string | undefined {
  if (process.platform !== "win32") return undefined
  const location = windowsStorageLocation()
  if (location.source === "default") return undefined
  const workspace = join(location.root, "design-workspace")
  // Never recreate the registered data root if its volume disappears.
  try {
    mkdirSync(workspace, { mode: 0o700 })
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error
  }
  if (!lstatSync(workspace).isDirectory())
    throw new Error("设计默认工作区不是普通目录：" + workspace)
  return workspace
}
