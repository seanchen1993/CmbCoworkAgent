import { lstat, opendir, realpath, statfs } from "node:fs/promises"
import { resolve } from "node:path"

export function samePath(first: string, second: string): boolean {
  const left = resolve(first)
  const right = resolve(second)
  return process.platform === "win32" ? left.toLowerCase() === right.toLowerCase() : left === right
}

/** Require the entire path to resolve to itself, including parent junctions. */
export async function isPlainDirectory(path: string): Promise<boolean> {
  const info = await lstat(path)
  return info.isDirectory() && !info.isSymbolicLink() && samePath(await realpath(path), path)
}

export async function diskFreeBytes(path: string): Promise<number | null> {
  try {
    const disk = await statfs(path, { bigint: true })
    const bytes = disk.bavail * disk.bsize
    return bytes >= 0n && bytes <= BigInt(Number.MAX_SAFE_INTEGER) ? Number(bytes) : null
  } catch {
    return null
  }
}

export async function* directoryNames(path: string): AsyncGenerator<string> {
  const directory = await opendir(path, { bufferSize: 64 })
  for await (const item of directory) yield item.name
}
