import { checkFileInputBytes } from "../../shared/file-program-limits"
import { constants, type BigIntStats } from "node:fs"
import { open, lstat } from "node:fs/promises"
import { extname } from "node:path"
import type { Material } from "./session"

// Sandbox names are generated. Unknown inputs remain opaque bytes.
export function inputFormat(name: string) {
  const suffix = extname(name).slice(1).toLowerCase()
  return /^[a-z0-9]{1,12}$/.test(suffix) ? suffix : "bin"
}

function matchesSelection(selected: BigIntStats, actual: BigIntStats) {
  return (
    actual.isFile() &&
    selected.dev === actual.dev &&
    selected.ino === actual.ino &&
    selected.size === actual.size &&
    selected.ctimeNs === actual.ctimeNs &&
    selected.mtimeNs === actual.mtimeNs &&
    selected.birthtimeNs === actual.birthtimeNs
  )
}

export async function readSelection(paths: string[], check: () => void): Promise<Material[]> {
  if (!paths.length || paths.length > 32) throw Error("selection")
  const items: Material[] = []
  let total = 0
  const selected: BigIntStats[] = []
  for (const path of paths) {
    check()
    const stat = await lstat(path, { bigint: true })
    if (!stat.isFile()) throw Error("file")
    checkFileInputBytes((total += Number(stat.size)))
    selected.push(stat)
  }
  for (const [index, path] of paths.entries()) {
    check()
    const original = selected[index]
    // Windows may lack O_NOFOLLOW. Recheck the pathname and bind the handle
    // to the preflight identity before allocating or reading any bytes.
    if (!matchesSelection(original, await lstat(path, { bigint: true })))
      throw Error("file_changed")
    const format = inputFormat(path)
    const fd = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
    try {
      if (!matchesSelection(original, await fd.stat({ bigint: true }))) throw Error("file_changed")
      const bytes = Buffer.alloc(Number(original.size))
      let offset = 0
      while (offset < bytes.length) {
        check()
        const { bytesRead } = await fd.read(bytes, offset, bytes.length - offset, offset)
        if (!bytesRead) throw Error("file_changed")
        offset += bytesRead
      }
      if (!matchesSelection(original, await fd.stat({ bigint: true }))) throw Error("file_changed")
      items.push({ format, bytes })
    } finally {
      await fd.close()
    }
  }
  check()
  return items
}
