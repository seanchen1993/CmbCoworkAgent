import { mkdtempSync } from "node:fs"
import { mkdtemp } from "node:fs/promises"
import { basename, join, toNamespacedPath } from "node:path"

// libuv needs extended-length paths for mkdtemp on Windows. Keep exported application paths ordinary.
export async function createTemporaryDirectory(parent: string, prefix: string): Promise<string> {
  const created = await mkdtemp(toNamespacedPath(join(parent, prefix)))
  return join(parent, basename(created))
}

export function createTemporaryDirectorySync(parent: string, prefix: string): string {
  const created = mkdtempSync(toNamespacedPath(join(parent, prefix)))
  return join(parent, basename(created))
}
