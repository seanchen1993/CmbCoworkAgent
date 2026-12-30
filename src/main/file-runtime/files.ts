import { checkFileInputBytes } from "../../shared/file-program-limits"
import { constants, type BigIntStats } from "node:fs"
import { open, lstat } from "node:fs/promises"
import { extname } from "node:path"
import type { Material } from "./session"

// Only sniff bytes already released to the program. Never open a file to
// choose a skill or infer permission from an extension. A ZIP local header
// is a hint only; never unpack untrusted content in the host.
export function materialFormat(format: string, bytes: Uint8Array) {
  const head = Buffer.from(bytes.buffer, bytes.byteOffset, Math.min(512, bytes.byteLength))
  const prefix = head.toString("latin1")
  if (/^%PDF-\d\.\d/.test(prefix)) return "pdf"
  if (prefix.startsWith("\x89PNG\r\n\x1a\n")) return "png"
  if (prefix.startsWith("\xff\xd8\xff")) return format === "jpeg" ? "jpeg" : "jpg"
  if (/^GIF8[79]a/.test(prefix)) return "gif"
  if (prefix.startsWith("RIFF") && prefix.slice(8, 12) === "WEBP") return "webp"
  if (prefix.startsWith("PK\x03\x04")) {
    // Preserve named ZIP-based formats (ODF, EPUB, OOXML, etc.) for
    // libraries which dispatch by suffix.
    return ["bin", "txt", "json", "csv", "tsv"].includes(format) ? "zip" : format
  }
  if (format === "bin" && /^\s*(?:\[|\{)/.test(head.toString("utf8")) && !head.includes(0))
    return "txt"
  return format
}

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

type SelectedFile = { path: string; original: BigIntStats }

// Bind each picker result before queueing. No file bytes or open handles are held while waiting.
export async function prepareSelection(paths: string[], check: () => void): Promise<SelectedFile[]> {
  if (!paths.length || paths.length > 32) throw Error("selection")
  let total = 0
  const selected: SelectedFile[] = []
  for (const path of paths) {
    check()
    const stat = await lstat(path, { bigint: true })
    if (!stat.isFile()) throw Error("file")
    checkFileInputBytes((total += Number(stat.size)))
    selected.push({ path, original: stat })
  }
  return selected
}

export async function readSelection(selected: SelectedFile[], check: () => void): Promise<Material[]> {
  const items: Material[] = []
  for (const { path, original } of selected) {
    check()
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
        const { bytesRead } = await fd.read(bytes, offset, Math.min(bytes.length - offset, 4 * 1024 ** 2), offset)
        if (!bytesRead) throw Error("file_changed")
        offset += bytesRead
      }
      if (!matchesSelection(original, await fd.stat({ bigint: true }))) throw Error("file_changed")
      items.push({ format: materialFormat(format, bytes), bytes })
    } finally {
      await fd.close()
    }
  }
  check()
  return items
}
