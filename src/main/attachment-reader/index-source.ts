import { createHash } from "node:crypto"
import { extname } from "node:path"
import sharp from "sharp"
import {
  attachmentFileLimitError,
  isChatImagePath,
  MAX_ATTACHMENT_EMBEDDED_BYTES,
  MAX_ATTACHMENT_TOTAL_CHARS,
  MAX_ATTACHMENT_FILE_NAME_LENGTH
} from "../../shared/file-attachment"
import { resolveSheetRange, type SheetRange } from "../../shared/sheet-range"
import type { DraftExcerpt } from "../../shared/file-jobs"
import type { PassageObserver } from "../file-attachment-parser/excerpts"
import { FILE_ATTACHMENT_PARSE_TIMEOUT_MS } from "../file-attachment-parser/protocol"
import { parseFileBytes } from "../file-parser"
import type { VaultSnapshot } from "./vault"

type Source = Pick<VaultSnapshot, "name" | "original" | "sha256" | "operation" | "consent">
interface ParserHost {
  /** Revalidate the protected parser identity, authorized selection and retention choice. */
  authorized(): boolean
  signal: AbortSignal
  allowPdfTextLayer?: true
  allowUncroppedSlides?: true
  sheetRange?: SheetRange
}
const invalid = "原件或解析范围无法核实，请重新选择"
const limit = "附件索引超过安全上限，请缩小范围"
const pieceUnits = 440 // Reserve room for escaped text, location and tool framing.
const maxPieces = 100_000

class IndexBuilder implements PassageObserver {
  readonly passages: { number: number; location: string; text: string }[] = []
  private pieces: string[] = []
  private pending = ""
  private used = 0
  splitTail = false

  constructor(private readonly check: () => void) {}

  append(value: string) {
    if (!value) return
    const data = this.pending + value
    let start = 0
    while (data.length - start > pieceUnits) {
      if (this.pieces.length + this.passages.length >= maxPieces) throw new Error(limit)
      let end = start + pieceUnits
      if (/[\uD800-\uDBFF]/.test(data[end - 1])) end--
      this.pieces.push(data.slice(start, end))
      start = end
    }
    this.pending = data.slice(start)
  }

  end(location: string, authored: boolean) {
    if (authored) {
      this.splitTail = this.pieces.length > 0
      this.pieces.push(this.pending)
      let start = 1
      for (const text of this.pieces) {
        if (this.passages.length % 256 === 0) this.check()
        const at = this.splitTail
          ? location + "，字符 " + start + "–" + (start + text.length - 1)
          : location
        this.used += Buffer.byteLength(text) + Buffer.byteLength(at) + 256
        if (this.passages.length >= maxPieces || this.used > 128 * 1024 * 1024)
          throw new Error(limit)
        this.passages.push({ number: this.passages.length + 1, text, location: at })
        start += text.length
      }
    }
    this.pieces = []
    this.pending = ""
  }
}

// The protected parser has no Electron worker bridge or writable staging path. Match
// the desktop decoder's static-only admission and strip metadata when normalizing.
async function normalize(bytes: Uint8Array, extension: string, check: () => void) {
  check()
  const raw = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength)
  const image = sharp(raw, { limitInputPixels: 16_000_000, failOn: "warning" })
  const info = await image.metadata()
  const expected = extension === ".jpg" ? "jpeg" : extension.slice(1)
  if (
    info.format !== expected ||
    !info.width ||
    !info.height ||
    Math.max(info.width, info.height) > 8192 ||
    (info.pages ?? 1) > 1
  )
    throw new Error(invalid)
  if (expected === "png") {
    for (let i = 8; i + 12 <= raw.length; i += raw.readUInt32BE(i) + 12)
      if (raw.toString("ascii", i + 4, i + 8) === "acTL") throw new Error(invalid)
  }
  for (const edge of [2048, 1536, 1024]) {
    check()
    const webp = await image
      .clone()
      .rotate()
      .resize(edge, edge, { fit: "inside", withoutEnlargement: true })
      .webp({ quality: 92 })
      .toBuffer()
    if (webp.length <= 2 * 1024 * 1024) return webp
  }
  throw new Error(limit)
}

/** Runs only in the service's isolated, externally time-limited parser. No file
 * paths or renderer-provided positions are accepted. Never return this result to IPC. */
export async function indexProtectedSource(
  source: Source,
  host: ParserHost
): Promise<{ snapshot: VaultSnapshot; missing: string[] }> {
  const deadline = performance.now() + FILE_ATTACHMENT_PARSE_TIMEOUT_MS
  const check = () => {
    host.signal.throwIfAborted()
    if (performance.now() > deadline || host.authorized() !== true) throw new Error(invalid)
  }
  check()
  const { name, operation, sha256, consent } = source
  if (
    consent !== true ||
    !name ||
    name.length > MAX_ATTACHMENT_FILE_NAME_LENGTH ||
    /[\\/\p{Cc}:]/u.test(name) ||
    !(source.original instanceof Uint8Array) ||
    !source.original.length ||
    attachmentFileLimitError(name, source.original.length)
  )
    throw new Error(invalid)
  const original = Uint8Array.from(source.original)
  if (createHash("sha256").update(original).digest("hex") !== sha256) throw new Error(invalid)
  const builder = new IndexBuilder(check)
  const missing: string[] = []
  const figures: { number: number; webp: Uint8Array }[] = []
  let completeTail = false
  const ext = extname(name).toLowerCase()
  if (host.sheetRange && ![".xls", ".xlsx"].includes(ext)) throw new Error(invalid)
  if (isChatImagePath(name)) {
    figures.push({ number: 1, webp: await normalize(original, ext, check) })
  } else {
    let excerpt: DraftExcerpt | undefined
    const parsed = await parseFileBytes(
      name,
      original.buffer,
      MAX_ATTACHMENT_TOTAL_CHARS,
      true,
      false,
      check,
      { chatFile: true, fairText: true, localExcerpt: true },
      (preview) => {
        excerpt = preview.excerpt
      },
      host.sheetRange ? undefined : builder
    )
    check()
    if (parsed.fileInfoOnly || !excerpt || excerpt.sha256 !== sha256) throw new Error(invalid)
    if (host.sheetRange) {
      // Publish only a selected cell projection. The stored original is never a
      // fallback if the rectangle is invalid, hidden, incomplete or later revoked.
      const selected = resolveSheetRange(excerpt.workbook, host.sheetRange)
      builder.append(selected.text)
      builder.end(selected.location, true)
      return {
        snapshot: {
          name,
          operation,
          sha256,
          consent,
          parserVersion: "protected-1",
          original,
          passages: builder.passages,
          figures: [],
          completeTail: false
        },
        missing: ["仅开放 " + selected.location + "，不含其他区域和图片。"]
      }
    }
    const images = parsed.documentImages ?? []
    if (images.length !== (parsed.embeddedImageCount ?? 0)) throw new Error(invalid)
    if (ext === ".pdf" && builder.passages.length && host.allowPdfTextLayer !== true)
      throw new Error("请先确认允许使用可能含不可见文字的 PDF 文字层")
    if (ext === ".pptx" && images.length && host.allowUncroppedSlides !== true)
      throw new Error("请先确认允许读取幻灯片中的未裁剪图片")
    if (excerpt.unavailable) missing.push(excerpt.unavailable)
    if (builder.splitTail) missing.push("末段跨越多个片段，请按范围读取。")
    completeTail = !!excerpt.tail && !builder.splitTail && builder.passages.length > 0
    let total = 0
    for (const image of images) {
      if (image.index !== figures.length || image.sourceIndex !== image.index)
        throw new Error(invalid)
      const webp = await normalize(new Uint8Array(image.bytes), image.extension, check)
      if ((total += webp.length) > MAX_ATTACHMENT_EMBEDDED_BYTES) throw new Error(limit)
      figures.push({ number: image.index + 1, webp })
    }
  }
  check()
  if (!builder.passages.length && !figures.length) throw new Error(invalid)
  return {
    snapshot: {
      name,
      operation,
      sha256,
      consent,
      parserVersion: "protected-1",
      original,
      passages: builder.passages,
      figures,
      completeTail
    },
    missing
  }
}
