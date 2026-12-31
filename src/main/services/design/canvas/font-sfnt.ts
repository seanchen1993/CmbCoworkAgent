import { fontStyleAttributes } from "../../../../shared/design-canvas-fonts"

export const MAX_FONT_SOURCE_BYTES = 256 * 1024 * 1024
export const MAX_FONT_FACE_BYTES = 24 * 1024 * 1024
const MAX_FACES = 256
const MAX_TABLES = 256
const MAX_NAMES = 4096
const MAX_NAME_BYTES = 512 * 1024
const SFNT_VERSIONS = new Set([0x00010000, 0x4f54544f, 0x74727565])
const TTC_TAG = 0x74746366

export interface FontReader {
  size: number
  read(offset: number, length: number): Promise<Buffer>
}

interface Table {
  tag: string
  offset: number
  length: number
}

interface FaceDirectory {
  faceIndex: number
  version: number
  offset: number
  end: number
  tables: Table[]
}

export interface FontFaceInfo {
  faceIndex: number
  family: string
  style: string
  familyAliases: string[]
  faceAliases: string[]
  styleAliases: string[]
  weight: number
  italic: boolean
  variableWeight?: { min: number; max: number }
}

export class FontFaceTooLarge extends Error {}

function contains(size: number, offset: number, length: number): boolean {
  return (
    Number.isSafeInteger(offset) &&
    Number.isSafeInteger(length) &&
    offset >= 0 &&
    length >= 0 &&
    offset <= size &&
    length <= size - offset
  )
}

async function read(source: FontReader, offset: number, length: number): Promise<Buffer> {
  if (!contains(source.size, offset, length)) throw new Error("Font range is outside the file")
  const bytes = await source.read(offset, length)
  if (bytes.length !== length) throw new Error("Font file ended during a read")
  return bytes
}

async function directories(source: FontReader): Promise<FaceDirectory[]> {
  if (source.size < 12 || source.size > MAX_FONT_SOURCE_BYTES) return []
  const first = await read(source, 0, 12)
  let offsets = [0]
  let collectionHeaderEnd = 0
  let signature: { offset: number; length: number } | undefined
  if (first.readUInt32BE(0) === TTC_TAG) {
    const version = first.readUInt32BE(4)
    const count = first.readUInt32BE(8)
    if ((version !== 0x10000 && version !== 0x20000) || count === 0 || count > MAX_FACES) return []
    const tail = await read(source, 12, count * 4 + (version === 0x20000 ? 12 : 0))
    collectionHeaderEnd = 12 + tail.length
    offsets = Array.from({ length: count }, (_, index) => tail.readUInt32BE(index * 4))
    if (version === 0x20000) {
      const tag = tail.readUInt32BE(count * 4)
      const length = tail.readUInt32BE(count * 4 + 4)
      const offset = tail.readUInt32BE(count * 4 + 8)
      if (tag || length || offset) {
        if (
          tag !== 0x44534947 ||
          !length ||
          offset < collectionHeaderEnd ||
          !contains(source.size, offset, length)
        )
          return []
        signature = { offset, length }
      }
    }
  }

  const result: FaceDirectory[] = []
  const claimed = new Set<number>()
  for (const [faceIndex, offset] of offsets.entries()) {
    if (
      claimed.has(offset) ||
      offset % 4 ||
      offset < collectionHeaderEnd ||
      !contains(source.size, offset, 12)
    )
      continue
    claimed.add(offset)
    const header = offset === 0 ? first : await read(source, offset, 12)
    const version = header.readUInt32BE(0)
    const count = header.readUInt16BE(4)
    if (
      !SFNT_VERSIONS.has(version) ||
      !count ||
      count > MAX_TABLES ||
      !contains(source.size, offset + 12, count * 16)
    )
      continue
    const records = await read(source, offset + 12, count * 16)
    const tags = new Set<string>()
    const tables: Table[] = []
    for (let pos = 0; pos < records.length; pos += 16) {
      const tag = records.toString("latin1", pos, pos + 4)
      const start = records.readUInt32BE(pos + 8)
      const length = records.readUInt32BE(pos + 12)
      if (
        !/^[ -~]{4}$/u.test(tag) ||
        tags.has(tag) ||
        start % 4 ||
        !contains(source.size, start, length)
      )
        break
      tags.add(tag)
      tables.push({ tag, offset: start, length })
    }
    if (tables.length !== count) continue
    result.push({ faceIndex, version, offset, end: offset + 12 + records.length, tables })
  }
  const sorted = result.slice().sort((a, b) => a.offset - b.offset)
  if (sorted.some((face, index) => index > 0 && face.offset < sorted[index - 1].end)) return []
  return result.filter(({ tables }) => {
    let end = collectionHeaderEnd
    for (const table of tables
      .filter(({ length }) => length > 0)
      .sort((a, b) => a.offset - b.offset)) {
      if (table.offset < end) return false
      end = table.offset + table.length
      if (sorted.some((face) => table.offset < face.end && face.offset < end)) return false
      if (signature && table.offset < signature.offset + signature.length && signature.offset < end)
        return false
    }
    return tables.some(({ tag, length }) => tag === "head" && length >= 54)
  })
}

const unicode = new TextDecoder("utf-16be", { fatal: true, ignoreBOM: true })
const macRoman = new TextDecoder("macintosh")

function names(bytes: Buffer) {
  if (bytes.length < 6) return []
  const version = bytes.readUInt16BE(0)
  const count = bytes.readUInt16BE(2)
  const storage = bytes.readUInt16BE(4)
  const recordsEnd = 6 + count * 12
  if (
    version > 1 ||
    count > MAX_NAMES ||
    !contains(bytes.length, 0, recordsEnd) ||
    storage < recordsEnd ||
    storage > bytes.length
  )
    return []
  const languageTags: string[] = []
  if (version === 1) {
    if (storage < recordsEnd + 2) return []
    const size = bytes.readUInt16BE(recordsEnd)
    if (size > MAX_NAMES || storage < recordsEnd + 2 + size * 4) return []
    for (let i = 0; i < size; i++) {
      const record = recordsEnd + 2 + i * 4
      languageTags.push(
        decodeName(
          bytes,
          storage + bytes.readUInt16BE(record + 2),
          bytes.readUInt16BE(record),
          unicode
        )
      )
    }
  }
  const result: Array<{ id: number; value: string; locale: string; score: number }> = []
  for (let at = 6; at < recordsEnd; at += 12) {
    const platform = bytes.readUInt16BE(at)
    const encoding = bytes.readUInt16BE(at + 2)
    const locale = bytes.readUInt16BE(at + 4)
    const id = bytes.readUInt16BE(at + 6)
    if (![1, 2, 4, 6, 16, 17].includes(id)) continue
    const decoder =
      platform === 0 || (platform === 3 && [0, 1, 10].includes(encoding))
        ? unicode
        : platform === 1 && encoding === 0
          ? macRoman
          : undefined
    if (!decoder) continue
    const value = decodeName(
      bytes,
      storage + bytes.readUInt16BE(at + 10),
      bytes.readUInt16BE(at + 8),
      decoder
    )
    const language = languageTags[locale - 0x8000]
    const english =
      (platform === 3 && (locale & 0x3ff) === 9) ||
      (platform === 1 && locale === 0) ||
      /^en(?:-|$)/iu.test(language ?? "")
    if (value && value.length <= 256)
      result.push({
        id,
        value,
        locale: `${platform}:${locale}`,
        score: (english ? 4 : 0) + (platform === 3 ? 2 : platform === 0 ? 1 : 0)
      })
  }
  return result.sort((a, b) => b.score - a.score)
}

function decodeName(bytes: Buffer, offset: number, length: number, decoder: TextDecoder): string {
  if (
    !length ||
    length > 512 ||
    !contains(bytes.length, offset, length) ||
    (decoder === unicode && length % 2)
  )
    return ""
  try {
    const result = decoder.decode(bytes.subarray(offset, offset + length)).trim()
    return /\p{Cc}/u.test(result) ? "" : result
  } catch {
    return ""
  }
}

async function variableWeight(source: FontReader, table?: Table) {
  if (!table || table.length < 16) return undefined
  const header = await read(source, table.offset, 16)
  const start = header.readUInt16BE(4)
  const count = header.readUInt16BE(8)
  const size = header.readUInt16BE(10)
  if (
    header.readUInt32BE(0) !== 0x10000 ||
    start < 16 ||
    count > 64 ||
    size < 20 ||
    size > 64 ||
    !contains(table.length, start, count * size)
  )
    return undefined
  const axes = await read(source, table.offset + start, count * size)
  for (let at = 0; at < axes.length; at += size) {
    if (axes.toString("latin1", at, at + 4) !== "wght") continue
    const min = axes.readInt32BE(at + 4) / 65536
    const max = axes.readInt32BE(at + 12) / 65536
    if (min >= 1 && max <= 1000 && min <= max) return { min, max }
  }
  return undefined
}

export async function readFontFaces(source: FontReader): Promise<FontFaceInfo[]> {
  const result: FontFaceInfo[] = []
  const nameTables = new Map<string, ReturnType<typeof names>>()
  let nameBudget = 2 * 1024 * 1024
  for (const { tables, faceIndex } of await directories(source)) {
    const name = tables.find(({ tag }) => tag === "name")
    if (!name || name.length > MAX_NAME_BYTES) continue
    const key = `${name.offset}:${name.length}`
    let records = nameTables.get(key)
    if (!records) {
      if (name.length > nameBudget) continue
      nameBudget -= name.length
      records = names(await read(source, name.offset, name.length))
      nameTables.set(key, records)
    }
    const family =
      records.find(({ id }) => id === 16)?.value ?? records.find(({ id }) => id === 1)?.value
    const style =
      records.find(({ id }) => id === 17)?.value ??
      records.find(({ id }) => id === 2)?.value ??
      "Regular"
    if (!family) continue
    const aliases = (ids: number[]) =>
      [...new Set(records.filter(({ id }) => ids.includes(id)).map(({ value }) => value))].slice(
        0,
        64
      )
    const attributes = fontStyleAttributes(style)
    const typographicLocales = new Set(
      records.filter(({ id }) => id === 17).map(({ locale }) => locale)
    )
    const os2 = tables.find(({ tag }) => tag === "OS/2")
    if (os2 && os2.length >= 8) {
      const metrics = await read(source, os2.offset, Math.min(os2.length, 64))
      const weight = metrics.readUInt16BE(4)
      if (weight > 0 && weight <= 1000) attributes.weight = weight
      if (metrics.length === 64) attributes.italic ||= Boolean(metrics.readUInt16BE(62) & 0x201)
    }
    result.push({
      faceIndex,
      family,
      style,
      ...attributes,
      familyAliases: aliases([1, 16]),
      faceAliases: aliases([4, 6]),
      styleAliases: [
        ...new Set(
          records
            .filter(({ id, locale }) => id === 17 || (id === 2 && !typographicLocales.has(locale)))
            .map(({ value }) => value)
        )
      ].slice(0, 64),
      variableWeight: await variableWeight(
        source,
        tables.find(({ tag }) => tag === "fvar")
      )
    })
  }
  return result
}

function checksum(bytes: Buffer): number {
  let sum = 0
  for (let index = 0; index < bytes.length; index += 4)
    sum = (sum + bytes.readUInt32BE(index)) >>> 0
  return sum
}

const align = (length: number) => Math.ceil(length / 4) * 4

export async function extractSfntFace(
  source: FontReader,
  faceIndex: number
): Promise<Buffer | null> {
  const face = (await directories(source)).find((entry) => entry.faceIndex === faceIndex)
  if (!face) return null
  const tables = face.tables
    .filter(({ tag }) => tag !== "DSIG")
    .sort((a, b) => (a.tag < b.tag ? -1 : a.tag > b.tag ? 1 : 0))
  let offset = 12 + tables.length * 16
  const length = tables.reduce((end, table) => end + align(table.length), offset)
  if (length > MAX_FONT_FACE_BYTES)
    throw new FontFaceTooLarge("Font face exceeds the IPC size limit")
  const output = Buffer.alloc(length)
  const selector = Math.floor(Math.log2(tables.length))
  const searchRange = 2 ** selector * 16
  output.writeUInt32BE(face.version, 0)
  output.writeUInt16BE(tables.length, 4)
  output.writeUInt16BE(searchRange, 6)
  output.writeUInt16BE(selector, 8)
  output.writeUInt16BE(tables.length * 16 - searchRange, 10)
  let adjustment = 0
  for (const [index, table] of tables.entries()) {
    const record = 12 + index * 16
    if (table.length) (await read(source, table.offset, table.length)).copy(output, offset)
    if (table.tag === "head") {
      adjustment = offset + 8
      output.writeUInt32BE(0, adjustment)
    }
    output.write(table.tag, record, 4, "latin1")
    output.writeUInt32BE(
      checksum(output.subarray(offset, offset + align(table.length))),
      record + 4
    )
    output.writeUInt32BE(offset, record + 8)
    output.writeUInt32BE(table.length, record + 12)
    offset += align(table.length)
  }
  output.writeUInt32BE((0xb1b0afba - checksum(output)) >>> 0, adjustment)
  return output
}
