import type { WordTextLayer } from "./word-emf-text"
import * as path from "node:path"
import { inflateRawSync } from "node:zlib"
import AdmZip from "adm-zip"
import { croppedEmfText, wordPictureCrop } from "./word-emf-text"
import { MAX_ATTACHMENT_IMAGE_BYTES, MAX_CHAT_IMAGE_REFERENCES } from "../shared/file-attachment"
import { computeCrc32 as crc32 } from "./zip-crc32"
import { wordDrawingParts } from "./word-drawing-parts"
import { UnreadableDocument } from "./paged-document"

export const MAX_ATTACHMENT_ARCHIVE_ENTRIES = 4_096
export const MAX_ATTACHMENT_ARCHIVE_ENTRY_BYTES = 32 * 1024 * 1024
export const MAX_ATTACHMENT_ARCHIVE_TOTAL_BYTES = 64 * 1024 * 1024

export function openOfficeArchive(buffer: Buffer, allowUnreadable = false): AdmZip {
  let archive: AdmZip
  let entries: ReturnType<AdmZip["getEntries"]>
  try {
    archive = new AdmZip(buffer)
    // Avoid allocating thousands of entry objects for oversized central directories.
    const count = archive.getEntryCount()
    if (allowUnreadable && !count) throw new UnreadableDocument()
    entries = count <= MAX_ATTACHMENT_ARCHIVE_ENTRIES ? archive.getEntries() : []
  } catch {
    if (allowUnreadable) throw new UnreadableDocument()
    throw new Error("Office 附件不是有效的 ZIP 文档")
  }
  if (entries.length === 0 || entries.length > MAX_ATTACHMENT_ARCHIVE_ENTRIES) {
    throw new Error(`Office 附件条目数超过 ${MAX_ATTACHMENT_ARCHIVE_ENTRIES} 个上限`)
  }
  return archive
}

type OfficeEntry = ReturnType<AdmZip["getEntries"]>[number]

export function sizeError(entries: OfficeEntry[]) {
  let total = 0
  for (const {
    header: { size }
  } of entries) {
    if (!Number.isSafeInteger(size) || size < 0) throw new Error("Office 附件包含无效条目")
    if (size > MAX_ATTACHMENT_ARCHIVE_ENTRY_BYTES)
      return "Office 附件中有单个条目解压后超过 32 MiB，请压缩图片或拆分文档。"
    total += size
    if (total > MAX_ATTACHMENT_ARCHIVE_TOTAL_BYTES)
      return "Office 附件解压后的内容超过 64 MiB，请压缩图片或拆分文档。"
  }
  return undefined
}

export function assertBoundedOfficeArchive(buffer: Buffer, allowUnreadable = false) {
  const archive = openOfficeArchive(buffer, allowUnreadable)
  const error = sizeError(archive.getEntries())
  if (error) throw new Error(error)
  return archive
}

export function checkedOfficeData(entry: OfficeEntry, bytes: Buffer) {
  const { size, method, crc, compressedSize } = entry.header
  try {
    const compressed = entry.getCompressedData()
    if (compressed.length !== compressedSize || (method !== 0 && method !== 8))
      throw new Error("压缩方式或长度无效")
    const data =
      method === 0 ? compressed : inflateRawSync(compressed, { maxOutputLength: Math.max(1, size) })
    const { offset, flags } = entry.header
    // With a data descriptor the local header may carry zero placeholders.
    if (
      data.length !== size ||
      crc32(data) !== crc ||
      (!(flags & 8) &&
        (bytes.readUInt32LE(offset + 14) !== crc ||
          bytes.readUInt32LE(offset + 18) !== compressedSize ||
          bytes.readUInt32LE(offset + 22) !== size))
    )
      throw new Error("解压长度或 CRC 不匹配")
    return data
  } catch (cause) {
    throw new Error("Office 附件实际解压长度与声明不一致或数据已损坏", { cause })
  }
}

export function checkOfficeDirectory(bytes: Buffer, entries: OfficeEntry[]) {
  const seen = new Set<string>()
  for (const entry of entries) {
    const name = entry.entryName
    const { offset, method, encrypted } = entry.header
    if (
      !name ||
      seen.has(name) ||
      path.posix.normalize(name) !== name ||
      /[\\:\0]|^\/|(?:^|\/)\.{1,2}(?:\/|$)/.test(name) ||
      offset + 30 > bytes.length ||
      bytes.readUInt32LE(offset) !== 0x04034b50 ||
      bytes.toString("utf8", offset + 30, offset + 30 + bytes.readUInt16LE(offset + 26)) !== name
    )
      throw new Error("Office 附件条目路径无效或重复")
    if (
      encrypted ||
      (bytes.readUInt16LE(offset + 6) & 9) !== (entry.header.flags & 9) ||
      bytes.readUInt16LE(offset + 8) !== method
    )
      throw new Error("Office 附件已加密或数据已损坏")
    seen.add(name)
  }
}

// Never give Mammoth an unchecked media entry. Replace payloads in the
// in-memory view with their part names so each conversion event can be checked
// against the original relationship before any selected image is inflated.
export async function prepareOfficeDocument(
  bytes: Buffer,
  options: {
    word: boolean
    page?: boolean
    check?: () => void
    deferred?: boolean
    chargeEntry?: (size: number, media: boolean) => void
    linkedImagePlaceholders?: boolean
    wordLayer?: WordTextLayer
    drawEmf?: { index: number; visit(run: import("./word-emf-text").EmfRun): void }
  }
) {
  const { word, page, check, deferred, chargeEntry, linkedImagePlaceholders } = options
  const archive = openOfficeArchive(bytes)
  const entries = archive.getEntries()
  checkOfficeDirectory(bytes, entries)
  const media = word ? /^word\/media\//i : deferred ? /^xl\/media\//i : undefined
  const keep = entries.filter(
    ({ entryName }) =>
      !media?.test(entryName) &&
      (!chargeEntry ||
        entryName === "[Content_Types].xml" ||
        entryName === "_rels/.rels" ||
        (entryName.startsWith(word ? "word/" : "xl/") && /\.(?:xml|rels)$/i.test(entryName)))
  )
  const error = sizeError(keep)
  if (error) throw new Error(error)
  let remaining = MAX_ATTACHMENT_ARCHIVE_TOTAL_BYTES
  const read = (entry: OfficeEntry) => {
    check?.()
    if (entry.header.size > MAX_ATTACHMENT_ARCHIVE_ENTRY_BYTES)
      throw new Error("Office 附件中有单个条目解压后超过 32 MiB，请压缩图片或拆分文档。")
    if ((remaining -= entry.header.size) < 0)
      throw new Error("Office 附件解压后的内容超过 64 MiB，请压缩图片或拆分文档。")
    chargeEntry?.(entry.header.size, !!media?.test(entry.entryName))
    return checkedOfficeData(entry, bytes)
  }
  if (!word && !deferred) {
    for (const entry of keep) {
      if (page && /^xl\/media\//i.test(entry.entryName) && entry.header.size > 0) continue
      read(entry)
    }
    return { bytes, archive, read, drawings: [] as string[], headerImage: false }
  }
  const { default: JSZip } = await import("jszip")
  const reduced = new JSZip()
  const wordParts = word && deferred ? new Map<string, Buffer>() : undefined
  let body: Buffer | undefined
  let rels: Buffer | undefined
  let headerImage = false
  for (const entry of keep) {
    if (entry.isDirectory) continue
    const data = read(entry)
    const name = entry.entryName
    wordParts?.set(name, data)
    if (name === "word/document.xml") body = data
    if (name === "word/_rels/document.xml.rels") rels = data
    if (
      /^word\/(?:header|footer)\d+\.xml$/i.test(name) &&
      /<(?:\w+:)?(?:drawing|pict)\b/.test(data.toString("utf8"))
    )
      headerImage = true
    reduced.file(name, data, { createFolders: false })
  }
  if (!word) {
    // SheetJS and the drawing XML reader only see verified non-media entries.
    // Keep original image data behind the same bounded reader as Word.
    const view = await reduced.generateAsync({ type: "nodebuffer", compression: "STORE" })
    check?.()
    const readMedia = (part: string) => {
      const entry = archive.getEntry(part)
      if (!entry || entry.header.size > MAX_ATTACHMENT_IMAGE_BYTES) throw new Error("图片不可用")
      return read(entry)
    }
    const mediaSize = (part: string) => archive.getEntry(part)?.header.size
    return {
      bytes: view,
      archive: new AdmZip(view),
      read,
      readMedia,
      mediaSize,
      drawings: [],
      headerImage: false
    }
  }
  if (!body) throw new Error("无法解析 Word 文档，缺少正文")
  const { reserve, texts: drawingText } = (deferred && options.wordLayer) ||
    { reserve: undefined, texts: new Map<number, string>() }
  const crops = new Map<number, ReturnType<typeof wordPictureCrop>>()
  const drawings = wordDrawingParts(body, rels, wordParts, linkedImagePlaceholders,
    reserve ? (index, path, blip) => {
      if ((!options.drawEmf || options.drawEmf.index === index) &&
          index < MAX_CHAT_IMAGE_REFERENCES && /\.emf$/i.test(path))
        crops.set(index, wordPictureCrop(blip))
    } : undefined)
  // Index by occurrence, not filename: one EMF can supply several different crops.
  for (const [index, crop] of crops) {
    if (!crop || !/\.emf$/i.test(drawings[index])) continue
    check?.()
    const entry = archive.getEntry(drawings[index])
    if (!entry || !reserve?.(entry.header.size)) continue
    try {
      const text = croppedEmfText(checkedOfficeData(entry, bytes), crop, options.drawEmf?.visit)
      if (text) drawingText.set(index, text)
    } catch {
      // Corrupt vector data cannot supply text. Retain the original drawing gap.
    }
    check?.()
  }
  for (const name of new Set(drawings)) if (name) reduced.file(name, name, { createFolders: false })
  const view = await reduced.generateAsync({ type: "nodebuffer", compression: "STORE" })
  check?.()
  return { bytes: view, archive, read, drawings, drawingText, headerImage }
}
