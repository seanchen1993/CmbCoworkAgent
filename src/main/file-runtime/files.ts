import { constants, linkSync } from "node:fs"
import { open, unlink, lstat, mkdtemp, rmdir } from "node:fs/promises"
import { dirname, extname, join } from "node:path"
import type { Material } from "./session"

export async function readSelection(paths: string[], check: () => void): Promise<Material[]> {
  if (!paths.length || paths.length > 32) throw Error("selection")
  const items: Material[] = []
  let remaining = 32 * 1024 * 1024
  for (const path of paths) {
    check()
    const format = extname(path).slice(1).toLowerCase()
    if (!/^[a-z0-9]{1,12}$/.test(format) || !(await lstat(path)).isFile()) throw Error("file")
    const fd = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
    try {
      const before = await fd.stat()
      if (!before.isFile() || before.size > remaining) throw Error("limit")
      const bytes = Buffer.alloc(before.size)
      let offset = 0
      while (offset < bytes.length) {
        check()
        const { bytesRead } = await fd.read(bytes, offset, bytes.length - offset, offset)
        if (!bytesRead) throw Error("changed")
        offset += bytesRead
      }
      const after = await fd.stat()
      if (before.ctimeMs !== after.ctimeMs || before.size !== after.size) throw Error("changed")
      remaining -= bytes.length
      items.push({ format, bytes })
    } finally {
      await fd.close()
    }
  }
  check()
  return items
}

// Atomic no-replace publish on a local Linux filesystem. Link is the commit
// point. Cleanup never removes a user's destination, including after failure.
export async function publish(path: string, item: Material, check: () => void) {
  if (extname(path).slice(1).toLowerCase() !== item.format) throw Error("format")
  check()
  const dir = await mkdtemp(join(dirname(path), ".cmb-file-"))
  const stage = join(dir, "result")
  try {
    const fd = await open(stage, "wx", 0o600)
    try {
      await fd.writeFile(item.bytes)
      await fd.sync()
    } finally {
      await fd.close()
    }
    check()
    linkSync(stage, path)
  } finally {
    await unlink(stage).catch(() => {})
    await rmdir(dir).catch(() => {})
  }
}
