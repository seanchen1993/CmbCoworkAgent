import { mkdirSync, realpathSync } from "node:fs"
import { join } from "node:path"
import { openSqliteFile } from "../db/sqlite-file"
import {
  equalStoragePaths,
  getDefaultStorageRoot,
  getStorageControlDir,
  type StorageLocation
} from "./location"

/** Unlike Electron's userData-scoped instance lock this also excludes --user-data-dir
 * launches that target the same business data. The OS releases it on process death. */
export const DESKTOP_ROOT_LEASE = ".cmb-storage-desktop-lease.sqlite"

function openLease(path: string): () => void {
  const lease = openSqliteFile(path, { timeout: 0 })
  try {
    lease.exec("BEGIN EXCLUSIVE")
  } catch (error) {
    lease.close()
    throw new Error("另一个应用实例或维护进程正在使用此数据目录。", { cause: error })
  }
  return () => lease.close()
}

export function acquireRootLease(root: string): () => void {
  return openLease(join(realpathSync.native(root), DESKTOP_ROOT_LEASE))
}

export function acquireStorageLease(location: StorageLocation, includeRoot = true): () => void {
  function canonical(path: string): string {
    try {
      return realpathSync.native(path)
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error
      return path
    }
  }
  const isolated =
    location.source === "environment" &&
    !location.datasetId &&
    !equalStoragePaths(canonical(location.root), canonical(getDefaultStorageRoot()))
  if (isolated) {
    mkdirSync(location.root, { recursive: true, mode: 0o700 })
    return acquireRootLease(location.root)
  }
  const control = getStorageControlDir()
  mkdirSync(control, { recursive: true, mode: 0o700 })
  const releaseControl = openLease(join(realpathSync.native(control), "desktop-lease.sqlite"))
  try {
    if (!includeRoot) return releaseControl
    if (!location.datasetId) mkdirSync(location.root, { recursive: true, mode: 0o700 })
    const releaseRoot = acquireRootLease(location.root)
    return () => {
      try {
        releaseRoot()
      } finally {
        releaseControl()
      }
    }
  } catch (error) {
    releaseControl()
    throw error
  }
}
