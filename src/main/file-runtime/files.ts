import { constants } from "node:fs"
import { open, lstat } from "node:fs/promises"
import { extname } from "node:path"
import type { Material } from "./session"

// Sandbox names are generated. Unknown inputs remain opaque bytes.
export function inputFormat(name: string) {
  const suffix = extname(name).slice(1).toLowerCase()
  return /^[a-z0-9]{1,12}$/.test(suffix) ? suffix : "bin"
}

export async function readSelection(paths: string[], check: () => void): Promise<Material[]> {
  if (!paths.length || paths.length > 32) throw Error("selection")
  const items: Material[] = []
  let remaining = 32 * 1024 * 1024
  for (const path of paths) {
    check()
    const format = inputFormat(path)
    if (!(await lstat(path)).isFile()) throw Error("file")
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
