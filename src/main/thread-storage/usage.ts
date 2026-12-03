import { lstat, opendir, realpath } from "node:fs/promises"
import { dirname, join, relative } from "node:path"
import { sqliteDurableVariantBase, sqliteQuarantineVariantBase } from "../utils/sqlite-durable-file"
import { threadStorageLibraryState, threadStorageOwnerId } from "./routes"
import type { ThreadStorageOwner } from "./owners"

// Size estimation reads directory entries and file lengths. Transfer preflight separately
// proves ownership, volume identity and available space for the user's actual selection.
export async function estimateThreadStorage(primary: string, owners: ThreadStorageOwner[]) {
  const online = new Set([
    primary,
    ...threadStorageLibraryState(primary)
      .libraries.filter((lib) => lib.online)
      .map((lib) => lib.root)
  ])
  const rows = owners.map((owner) => {
    const root = owner.root
    return {
      id: owner.id,
      title: owner.title,
      root,
      bytes: 0,
      blocker: owner.blocker || (online.has(root) ? undefined : "请连接原会话存储盘")
    }
  })
  const indexed = new Map(rows.map((row) => [row.id, row]))
  async function walk(path: string, add: (bytes: number) => void): Promise<void> {
    const stack = [path]
    while (stack.length) {
      const dir = stack.pop()!
      if (relative(dir, await realpath(dir))) throw new Error("遇到目录链接")
      for await (const entry of await opendir(dir)) {
        const child = join(dir, entry.name)
        if (entry.isDirectory()) stack.push(child)
        else if (entry.isFile()) add((await lstat(child)).size)
      }
    }
  }
  const missing = (e: unknown) => (e as NodeJS.ErrnoException).code === "ENOENT"
  for (const root of new Set(rows.map((row) => row.root))) {
    if (!online.has(root)) continue
    const dir = join(root, "threads")
    try {
      if (relative(dir, await realpath(dir))) throw new Error("会话目录是链接")
      for await (const entry of await opendir(dir)) {
        const id = sqliteDurableVariantBase(entry.name) ?? sqliteQuarantineVariantBase(entry.name)
        const row = id && indexed.get(threadStorageOwnerId(id))
        if (row && row.root === root && entry.isFile())
          row.bytes += (await lstat(join(dir, entry.name))).size
      }
    } catch (e) {
      if (!missing(e)) throw e
    }
  }
  for (const [index, owner] of owners.entries()) {
    const row = rows[index]
    if (!online.has(row.root) || row.blocker) continue
    for (const sub of [
      ...owner.projectDirs,
      ...(owner.imagePresent && owner.imageDir ? [owner.imageDir] : [])
    ]) {
      const path = join(row.root, sub)
      try {
        if (relative(dirname(path), await realpath(dirname(path)))) throw new Error("目录链接")
        await walk(path, (size) => {
          row.bytes += size
        })
      } catch (e) {
        if (!missing(e)) row.blocker = "部分会话目录无法安全读取"
      }
    }
  }
  return rows.sort((a, b) => b.bytes - a.bytes || a.id.localeCompare(b.id))
}
