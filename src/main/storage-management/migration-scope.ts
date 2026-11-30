import { basename, dirname, relative, resolve } from "node:path"

const fixedAtSource = new Set([
  "browser-native-host",
  ".cmb-storage-desktop-lease.sqlite",
  ".cmb-storage-desktop-lease.sqlite-wal",
  ".cmb-storage-desktop-lease.sqlite-shm",
  ".cmb-storage-desktop-lease.sqlite-journal"
])

export function keepAtSource(root: string, path: string): boolean {
  if (!relative(root, dirname(path)) && fixedAtSource.has(basename(path).toLowerCase())) return true
  const trace = process.env.CMB_COWORK_TRACES_DIR?.trim()
  return Boolean(trace && !relative(resolve(trace), path))
}
