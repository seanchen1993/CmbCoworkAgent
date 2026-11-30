import { resolve } from "node:path"

/** Key format used by persisted records that preserve the host's native separators. */
export function normalizeNativePathKey(path: string): string {
  const native = resolve(path)
  return process.platform === "win32" ? native.toLowerCase() : native
}
