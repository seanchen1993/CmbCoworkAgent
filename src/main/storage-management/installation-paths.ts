import { realpathSync } from "node:fs"
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path"

function canonical(path: string): string {
  try {
    return realpathSync.native(path)
  } catch (error) {
    if (!["ENOENT", "ENOTDIR"].includes((error as NodeJS.ErrnoException).code ?? "")) throw error
    const parent = dirname(path)
    return parent === path ? path : join(canonical(parent), basename(path))
  }
}

function contains(parent: string, child: string): boolean {
  const path = relative(parent, child)
  return !path || (path !== ".." && !path.startsWith(".." + sep) && !isAbsolute(path))
}

/** Sibling directories that Windows full update and rollback can recursively replace. */
export const windowsZipExtractionName = "cmbdevclaw_update_tmp"
export const windowsUpdateSuffix = {
  backup: ".bak",
  stage: ".new",
  failed: ".failed",
  restore: ".restore"
} as const

export function assertOutsideInstallation(root: string, exe = process.execPath): void {
  if (process.platform !== "win32") return
  const path = resolve(root)
  const datasets = new Set([path, canonical(path)])
  const app = dirname(resolve(exe))
  const boundaries = new Set<string>()
  for (const base of new Set([app, canonical(app)])) {
    for (const suffix of ["", ...Object.values(windowsUpdateSuffix)]) boundaries.add(base + suffix)
  }
  if (process.env.TEMP) boundaries.add(resolve(process.env.TEMP, windowsZipExtractionName))
  for (const boundary of boundaries) {
    for (const area of new Set([boundary, canonical(boundary)])) {
      for (const data of datasets) {
        if (contains(area, data) || contains(data, area)) {
          throw new Error("数据目录与应用安装、更新或回滚目录重叠，请在其他位置保存数据：" + root)
        }
      }
    }
  }
}
