import type { WordTextLayer } from "../word-emf-text"
import { createHash } from "node:crypto"
import { extname } from "node:path"
import sharp from "sharp"
import {
  attachmentFileLimitError,
  chatOfficeExtension,
  isChatImagePath,
  isWordDrawingOrder,
  type FileAttachment,
  MAX_ATTACHMENT_EMBEDDED_BYTES,
  MAX_ATTACHMENT_TOTAL_CHARS,
  MAX_ATTACHMENT_FILE_NAME_LENGTH
} from "../../shared/file-attachment"
import { resolveSheetRange, type SheetRange } from "../../shared/sheet-range"
import type { DraftExcerpt } from "../../shared/file-jobs"
import { longTailNotice, noLastPageText, type PassageObserver } from "../file-attachment-parser/excerpts"
import { FILE_ATTACHMENT_PARSE_TIMEOUT_MS } from "../file-attachment-parser/protocol"
import { parseFileBytes, WORD_SINGLE_PNG_PIXELS } from "../file-parser"
import type { FigureObserver } from "../document-attachment-images"
import type { VaultSnapshot } from "./vault"
import { TableCollector } from "../desktop-reader/table"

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
export const projectionLimit = "附件索引超过安全上限，请缩小范围"
const pieceUnits = 440 // Reserve room for escaped text, location and tool framing.
const maxPieces = 100_000

/** One allowance for a serial batch. Discard it on failure. */
export class ProjectionBudget {
  private pieces = 0
  private textBytes = 0
  private imageBytes = 0

  passage(text: string, location: string) {
    this.textBytes += Buffer.byteLength(text) + Buffer.byteLength(location) + 256
    if (++this.pieces > maxPieces || this.textBytes > 128 * 1024 * 1024)
      throw new Error(projectionLimit)
  }

  figure(size: number) {
    if ((this.imageBytes += size) > MAX_ATTACHMENT_EMBEDDED_BYTES) throw new Error(projectionLimit)
  }
}

class IndexBuilder implements PassageObserver {
  readonly passages: { number: number; location: string; text: string }[] = []
  private pieces: string[] = []
  private pending = ""
  splitTail = false
  readonly pageStarts: number[] = []
  pageTotal?: number
  startPage(page: number) {
    // Older projections omit hidden slides and have no physical page map.
    if (this.pageTotal === undefined) return
    if (page !== this.pageStarts.length + 1) throw new Error(invalid)
    this.pageStarts.push(this.passages.length + 1)
  }
  visibleSheetCount = 0
  visibleSheet() { this.visibleSheetCount++ }

  constructor(
    private readonly check: () => void,
    private readonly budget: ProjectionBudget,
    readonly desktopIndex = false,
    private readonly table?: TableCollector
  ) {}

  append(value: string) {
    if (!value) return
    const data = this.pending + value
    let start = 0
    while (data.length - start > pieceUnits) {
      if (this.pieces.length + this.passages.length >= maxPieces) throw new Error(projectionLimit)
      let end = start + pieceUnits
      if (/[\uD800-\uDBFF]/.test(data[end - 1])) end--
      this.pieces.push(data.slice(start, end))
      start = end
    }
    this.pending = data.slice(start)
  }

  end(location: string, authored: boolean) {
    this.table?.record(this.pieces, this.pending)
    if (authored) {
      this.splitTail = this.pieces.length > 0
      this.pieces.push(this.pending)
      let start = 1
      for (const text of this.pieces) {
        if (this.passages.length % 256 === 0) this.check()
        const at = this.splitTail
          ? location + "，字符 " + start + "–" + (start + text.length - 1)
          : location
        this.budget.passage(text, at)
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
async function normalize(
  bytes: Uint8Array, extension: string, check: () => void, limitInputPixels = 16_000_000
) {
  check()
  const raw = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength)
  const image = sharp(raw, { limitInputPixels, failOn: "warning" })
  const info = await image.metadata()
  // Bound the extra decode allowance to static 8-bit Word PNGs only.
  if (info.width * info.height > 16_000_000 && (info.depth !== "uchar" || info.channels > 4))
    throw new Error("尺寸超限")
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
  throw new Error(projectionLimit)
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
  const { missing, ...projection } = await parseSourceProjection(name, original, sha256, {
    check,
    budget: new ProjectionBudget(),
    sheetRange: host.sheetRange,
    risk(kind) {
      if (kind === "pdf" && host.allowPdfTextLayer !== true)
        throw new Error("请先确认允许使用可能含不可见文字的 PDF 文字层")
      if (kind === "pptx" && host.allowUncroppedSlides !== true)
        throw new Error("请先确认允许读取幻灯片中的未裁剪图片")
    }
  })
  check()
  return {
    snapshot: {
      name,
      operation,
      sha256,
      consent,
      parserVersion: "protected-1",
      original,
      ...projection
    },
    missing
  }
}

export type DeferredScan = {
  wordLayer?: WordTextLayer
  describeFigure: FigureObserver
  chargeEntry(size: number, media: boolean): void
}

/** One new-format image, from an already verified original and immutable candidate index. */
export async function parseDesktopFigure(
  name: string, original: Uint8Array<ArrayBuffer>, index: number, count: number,
  chargeEntry: DeferredScan["chargeEntry"], check: () => void
) {
  const parsed = await parseFileBytes(name, original.buffer, 1, {
    indices: [index], count, sources: Array.from({ length: count }, (_, i) => i)
  }, false, check, { chatFile: true, deferredPreview: true, chargeEntry })
  check()
  const image = parsed.documentImages?.[0]
  if (!image || parsed.documentImages?.length !== 1 || image.index !== index ||
      image.sourceIndex !== index) throw new Error(invalid)
  const wordPng = /\.doc[xm]$/i.test(name) && image.extension === ".png"
  return normalize(new Uint8Array(image.bytes), image.extension, check,
    wordPng ? WORD_SINGLE_PNG_PIXELS : undefined)
}

/** Consumes the parser's private, exact-length buffer. Carries no service identity or grant. */
export async function parseSourceProjection(
  name: string,
  original: Uint8Array<ArrayBuffer>,
  sha256: string,
  options: {
    check(): void
    risk(kind: "pdf" | "pptx"): void
    desktopCoverage?(complete: boolean): void
    deferred?: DeferredScan
    budget: ProjectionBudget
    sheetRange?: SheetRange
  }
) {
  const { check, budget, sheetRange, deferred } = options
  if (deferred && (!options.desktopCoverage || sheetRange || isChatImagePath(name)))
    throw new Error(invalid)
  const ext = chatOfficeExtension(extname(name).toLowerCase())
  const table = deferred && [".xlsx", ".xlsb", ".csv", ".tsv"].includes(ext)
    ? new TableCollector(ext) : undefined
  const builder = new IndexBuilder(check, budget, !!options.desktopCoverage, table)
  const missing: string[] = []
  const figures: { number: number; webp: Uint8Array }[] = []
  let completeTail = false
  let candidates = 0
  let structurePartial = false
  let wordDrawingOrder: FileAttachment["wordDrawingOrder"]
  if (sheetRange && ![".xls", ".xlsx"].includes(ext)) throw new Error(invalid)
  if (isChatImagePath(name)) {
    const webp = await normalize(original, ext, check)
    budget.figure(webp.length)
    figures.push({ number: 1, webp })
  } else {
    let excerpt: DraftExcerpt | undefined
    const parsed = await parseFileBytes(
      name,
      original.buffer,
      MAX_ATTACHMENT_TOTAL_CHARS,
      !deferred,
      false,
      check,
      { chatFile: true, fairText: true, localExcerpt: true,
        ...(deferred ? { deferredPreview: true, ...deferred, table,
          countPages: (count: number) => { builder.pageTotal = count } } : {}) },
      (preview) => {
        excerpt = preview.excerpt
      },
      sheetRange ? undefined : builder
    )
    check()
    if (parsed.fileInfoOnly || !excerpt || excerpt.sha256 !== sha256) throw new Error(invalid)
    if (sheetRange) {
      // Publish only a selected cell projection. The stored original is never a
      // fallback if the rectangle is invalid, hidden, incomplete or later revoked.
      const selected = resolveSheetRange(excerpt.workbook, sheetRange)
      builder.append(selected.text)
      builder.end(selected.location, true)
      return {
        passages: builder.passages,
        figures,
        completeTail: false,
        missing: ["仅开放 " + selected.location + "，不含其他区域和图片。"]
      }
    }
    const images = parsed.documentImages ?? []
    candidates = parsed.embeddedImageCount ?? 0
    structurePartial = !!parsed.structurePartial
    if (images.length !== (deferred ? 0 : candidates)) throw new Error(invalid)
    if (deferred && parsed.visualNotice) missing.push(parsed.visualNotice)
    // protected-1 stores only consecutive figure numbers. A desktop caller can
    // bind the verified body order separately, but protected-1 cannot represent gaps.
    wordDrawingOrder = parsed.wordDrawingOrder
    if (
      wordDrawingOrder &&
      (ext !== ".docx" ||
        !options.desktopCoverage ||
        !isWordDrawingOrder(wordDrawingOrder) ||
        wordDrawingOrder.filter((reason) => reason === null).length !== candidates)
    )
      throw new Error(invalid)
    if (ext === ".pdf" && builder.passages.length) options.risk("pdf")
    if (ext === ".pptx" && candidates) options.risk("pptx")
    // A long record can overflow the preview sample even though the index
    // observed all of its slices. Other extraction gaps still block a sweep.
    const splitOnly = builder.splitTail && excerpt.unavailable === longTailNotice
    // An empty final page does not invalidate earlier text. Require an actual
    // boundary for every physical page, and never promote the previous tail.
    const emptyLastPage = excerpt.unavailable === noLastPageText &&
      builder.pageTotal === builder.pageStarts.length &&
      builder.pageStarts.at(-1) === builder.passages.length + 1
    options.desktopCoverage?.(builder.passages.length > 0 && (!!excerpt.tail || splitOnly || emptyLastPage))
    if (excerpt.unavailable && !(options.desktopCoverage && splitOnly))
      missing.push(excerpt.unavailable)
    if (builder.splitTail) missing.push("末段跨越多个片段，请按范围读取。")
    completeTail = !!excerpt.tail && !builder.splitTail && builder.passages.length > 0
    for (const image of images) {
      if (
        !Number.isSafeInteger(image.sourceIndex) ||
        image.index !== figures.length ||
        (wordDrawingOrder
          ? image.sourceIndex < image.index ||
            image.sourceIndex >= wordDrawingOrder.length ||
            (image.index > 0 && image.sourceIndex <= images[image.index - 1].sourceIndex)
          : image.sourceIndex !== image.index)
      )
        throw new Error(invalid)
      const webp = await normalize(new Uint8Array(image.bytes), image.extension, check)
      budget.figure(webp.length)
      figures.push({ number: image.index + 1, webp })
    }
  }
  check()
  if (!builder.passages.length && !figures.length && !(deferred && (candidates || wordDrawingOrder)))
    throw new Error(invalid)
  return {
    passages: builder.passages,
    figures,
    completeTail,
    missing,
    ...(deferred ? { candidates, structurePartial } : {}),
    ...(deferred && builder.pageStarts.length ? {
      pageStarts: builder.pageStarts, pageCount: builder.pageTotal ?? builder.pageStarts.length
    } : {}),
    ...(table?.sheets?.length ? { tables: table.sheets } : {}),
    ...(options.desktopCoverage && builder.visibleSheetCount ? { visibleSheetCount: builder.visibleSheetCount } : {}),
    ...(wordDrawingOrder ? { wordDrawingOrder } : {})
  }
}
