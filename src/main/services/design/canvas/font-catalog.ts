import { lstat, open, readdir } from "node:fs/promises"
import { homedir } from "node:os"
import { join } from "node:path"
import type { CanvasFontResult } from "../../../../shared/design-canvas"

const MAX_FONT_BYTES = 24 * 1024 * 1024
const MAX_FILES = 1600

function fontNames(bytes: Buffer) {
  if (
    bytes.length < 12 ||
    !["\x00\x01\x00\x00", "OTTO", "true"].includes(bytes.toString("latin1", 0, 4))
  )
    return null
  const count = bytes.readUInt16BE(4)
  for (let i = 0; i < count && 12 + 16 * (i + 1) <= bytes.length; i++) {
    const pos = 12 + i * 16
    if (bytes.toString("ascii", pos, pos + 4) !== "name") continue
    const start = bytes.readUInt32BE(pos + 8)
    const end = start + bytes.readUInt32BE(pos + 12)
    if (end > bytes.length || start + 6 > end) return null
    const strings = start + bytes.readUInt16BE(start + 4)
    const records = bytes.readUInt16BE(start + 2)
    const names = new Map<number, { value: string; score: number }>()
    for (let j = 0; j < records; j++) {
      const at = start + 6 + j * 12
      if (at + 12 > end) break
      const platform = bytes.readUInt16BE(at)
      const locale = bytes.readUInt16BE(at + 4)
      const name = bytes.readUInt16BE(at + 6)
      if (![1, 2, 16, 17].includes(name) || ![0, 1, 3].includes(platform)) continue
      const size = bytes.readUInt16BE(at + 8)
      const offset = strings + bytes.readUInt16BE(at + 10)
      if (size > 512 || offset + size > end || (platform !== 1 && size % 2)) continue
      const value =
        platform === 1
          ? bytes.toString("latin1", offset, offset + size)
          : Buffer.from(bytes.subarray(offset, offset + size))
              .swap16()
              .toString("utf16le")
      const score = platform === 3 && locale === 0x409 ? 3 : platform !== 1 ? 2 : 1
      const trimmed = value.trim()
      if (
        trimmed &&
        !Array.from(value).some((char) => char.charCodeAt(0) < 32) &&
        score > (names.get(name)?.score ?? 0)
      )
        names.set(name, { value: trimmed, score })
    }
    const family = names.get(16)?.value ?? names.get(1)?.value
    const style = names.get(17)?.value ?? names.get(2)?.value ?? "Regular"
    return family ? { family, style } : null
  }
  return null
}

function systemRoots() {
  if (process.platform === "darwin")
    return ["/System/Library/Fonts", "/Library/Fonts", join(homedir(), "Library/Fonts")]
  if (process.platform === "win32") return [join(process.env.SystemRoot || "C:\\Windows", "Fonts")]
  return ["/usr/share/fonts", "/usr/local/share/fonts", join(homedir(), ".local/share/fonts")]
}

async function readFace(path: string) {
  const stat = await lstat(path)
  if (!stat.isFile() || stat.size > MAX_FONT_BYTES) return null
  const handle = await open(path, "r")
  try {
    const actual = await handle.stat()
    if (actual.dev !== stat.dev || actual.ino !== stat.ino || actual.size !== stat.size) return null
    const bytes = Buffer.alloc(actual.size)
    const { bytesRead } = await handle.read(bytes, 0, bytes.length, 0)
    return bytesRead === bytes.length ? bytes : null
  } finally {
    await handle.close()
  }
}

export class CanvasFontCatalog {
  private index?: Promise<Map<string, Map<string, string>>>

  async request(family?: string, style?: string): Promise<CanvasFontResult> {
    if (family !== undefined && (typeof family !== "string" || family.length > 256))
      return { bytes: null }
    if (style !== undefined && (typeof style !== "string" || style.length > 256))
      return { bytes: null }
    const index = await (this.index ??= this.scan())
    if (family === undefined)
      return {
        fonts: Array.from(index, ([familyName, faces]) => ({
          family: familyName,
          styles: [...faces.keys()]
        }))
      }
    const file = index.get(family)?.get(style ?? "Regular")
    if (!file) return { bytes: null }
    const bytes = await readFace(file).catch(() => null)
    return { bytes: bytes ? Uint8Array.from(bytes) : null }
  }

  private async scan() {
    const index = new Map<string, Map<string, string>>()
    let visited = 0
    const walk = async (root: string, depth: number): Promise<void> => {
      if (!(await lstat(root).catch(() => null))?.isDirectory()) return
      const files = await readdir(root, { withFileTypes: true }).catch(() => [])
      for (const entry of files) {
        if (++visited > MAX_FILES) return
        const path = join(root, entry.name)
        if (entry.isDirectory() && depth < 5) await walk(path, depth + 1)
        if (!entry.isFile() || !/\.(ttf|otf)$/i.test(entry.name)) continue
        const bytes = await readFace(path).catch(() => null)
        const info = bytes && fontNames(bytes)
        if (!info) continue
        const faces = index.get(info.family) ?? new Map()
        if (!faces.has(info.style)) faces.set(info.style, path)
        index.set(info.family, faces)
      }
    }
    for (const root of systemRoots()) await walk(root, 0)
    return index
  }
}
