import { extname } from "node:path"
import { sheetDrawingParts } from "./sheet-drawing-parts"
import type AdmZip from "adm-zip"
import { MAX_ATTACHMENT_EMBEDDED_BYTES, MAX_ATTACHMENT_IMAGE_BYTES, MAX_CHAT_IMAGE_REFERENCES } from "../shared/file-attachment"

function encodeExcelCell(row: number, col: number): string {
  let column = ""
  for (let current = col; current >= 0; current = Math.floor(current / 26) - 1) {
    column = String.fromCharCode(65 + (current % 26)) + column
  }
  return `${column}${row + 1}`
}

export interface DocumentImage {
  index: number
  sourceIndex: number
  extension: string
  bytes: ArrayBuffer
}

/** The source ordinal counts supported candidates, including ones omitted during original admission. */
export interface DocumentPreviewPage {
  indices: readonly number[]
  count: number
  sources?: readonly number[]
}

const formats: Record<string, string> = {
  "image/png": ".png", "image/jpeg": ".jpg", "image/webp": ".webp"
}

export function documentImageLabel(filename: string, index: number) {
  return filename.slice(0, 480) + " · 图 " + (index + 1)
}

export type FigureDescription = {
  format: string
  location: string
  caption?: string
  /** All candidates when more than one caption refers to this object. */
  captions?: string[]
  ambiguous?: boolean
  /** The drawing's visible text is indexed in its containing Word paragraph. */
  indexedText?: true
  unavailable?: string
}
export type FigureObserver = (item: FigureDescription, resource?: string) => void

export class DocumentImages {
  readonly images: DocumentImage[] = []
  count = 0
  private totalBytes = 0
  private readonly omissions = new Set<string>()

  candidates = 0
  structurePartial = false

  constructor(private readonly selected?: ReadonlyMap<number, number>,
    private readonly checkCancelled?: () => void,
    private readonly figureLabel = (index: number) => `【图 ${index + 1}】`,
    private readonly legacyImageLimit?: 3,
    private readonly legacyEmbeddedBytes = false,
    readonly deferredPreview = false,
    readonly describe?: FigureObserver) {}

  omit(reason: string) {
    this.omissions.add(reason)
    return "【图片未读取：" + reason + "】"
  }

  get notice() {
    return this.omissions.size ? "部分文档视觉内容未读取：" + [...this.omissions].join("、") : undefined
  }

  private candidate(mime: string) {
    this.checkCancelled?.()
    const extension = formats[mime.toLowerCase()]
    if (!extension && !this.deferredPreview) return this.omit("图片格式不支持")
    const sourceIndex = this.candidates++
    if (this.selected && !this.selected.has(sourceIndex)) return "【附图】"
    if (this.legacyImageLimit === 3 && this.count >= 3) return this.omit("超过图片数量上限")
    if (this.count >= MAX_CHAT_IMAGE_REFERENCES) return this.omit("超过客户端图片处理上限")
    // Reserve every candidate, even one that later fails validation. The page worker
    // can then use the same source ordinal without extracting earlier candidates.
    if (this.deferredPreview && !this.selected) return this.figureLabel(this.count++)
    if (!extension) return this.omit("图片格式不支持")
    return { extension, sourceIndex }
  }

  /** Old receipts only kept the accepted count. Reapply their byte and count limits
   * from the original ZIP directory, without loading all media to recover a page. */
  legacyWordSources(sizes: number[]) {
    const sources: number[] = []
    let remaining = this.legacyEmbeddedBytes ? 5 * 1024 * 1024 : MAX_ATTACHMENT_EMBEDDED_BYTES
    for (const [index, size] of sizes.entries()) {
      if (!size || size > MAX_ATTACHMENT_IMAGE_BYTES || size > remaining) continue
      sources.push(index)
      remaining -= size
      if (sources.length === (this.legacyImageLimit ?? MAX_CHAT_IMAGE_REFERENCES)) break
    }
    return sources
  }

  private accept({ extension, sourceIndex }: { extension: string; sourceIndex: number }, bytes: Buffer) {
    if (!bytes.length) return this.omit("内嵌图片为空")
    if (this.legacyEmbeddedBytes && bytes.length + this.totalBytes > 5 * 1024 * 1024)
      return this.omit("内嵌图片合计超过上限")
    if (bytes.length > MAX_ATTACHMENT_IMAGE_BYTES) return this.omit("单张内嵌图片超过 20 MiB")
    if (bytes.length + this.totalBytes > MAX_ATTACHMENT_EMBEDDED_BYTES)
      return this.omit("内嵌图片合计超过 24 MiB")
    const index = this.selected?.get(sourceIndex) ?? this.count
    this.count++
    this.totalBytes += bytes.length
    this.images.push({ index, sourceIndex, extension, bytes: Uint8Array.from(bytes).buffer })
    return this.figureLabel(index)
  }

  add(mime: string, load: () => Buffer): string {
    const candidate = this.candidate(mime)
    if (typeof candidate === "string") return candidate
    try { return this.accept(candidate, load()) } catch { return this.omit("图片原件无法读取") }
  }

  // A loader may return its own omission label after the source ordinal has
  // been consumed. A failed ZIP integrity check must abort the entire read.
  async addAsync(mime: string, load: () => Promise<Buffer | string>, strict = false): Promise<string> {
    const candidate = this.candidate(mime)
    if (typeof candidate === "string") return candidate
    try {
      const data = await load()
      return typeof data === "string" ? data : this.accept(candidate, data)
    } catch (error) {
      if (strict) throw error
      return this.omit("图片原件无法读取")
    }
  }

  /** An unopenable drawing still occupies an original position on a deferred page. */
  unavailable(item: FigureDescription & { unavailable: string }, resource?: string) {
    const label = this.omit(item.unavailable)
    if (!this.deferredPreview) return label
    this.describe?.(item, resource)
    return this.add("image/unsupported", () => { throw new Error("图片不可用") })
  }

  htmlSource(src: string): string {
    const match = /^data:(image\/[a-z0-9.+-]+);base64,([a-z0-9+/]+={0,2})$/i.exec(src)
    if (match) this.describe?.({
      format: formats[match[1].toLowerCase()]?.slice(1).toUpperCase() ?? "未知",
      location: "HTML 内嵌图 " + (this.candidates + 1),
      ...(!formats[match[1].toLowerCase()] ? { unavailable: "图片格式不支持" } : {})
    })
    return match
      ? this.add(match[1], () => Buffer.from(match[2], "base64"))
      : this.unavailable({
          format: "未知", location: "HTML 图片对象 " + (this.candidates + 1),
          unavailable: /^data:/i.test(src) ? "内嵌图片编码不支持" : "图片引用外部文件或网址"
        })
  }
}

export function spreadsheetImageLabels(
  zip: AdmZip,
  images: DocumentImages,
  proof: import("./workbook-visibility").SheetVisibility[],
  readMedia?: (part: string) => Buffer,
  mediaSize?: (part: string) => number | undefined
) {
  const bySheet = new Map<string, string[]>()
  const entries = zip.getEntries()
  if (entries.some((entry) => entry.entryName.startsWith("xl/richData/"))) {
    images.structurePartial = true
    images.omit("Excel 单元格内的富数据图片")
  }
  const deferred = images.deferredPreview
  for (const { name, parts } of sheetDrawingParts(zip, proof, deferred)) {
    const labels: string[] = []
    for (const { row, col, part, reason, excluded } of parts) {
      if (excluded) {
        // A historical source ordinal must never shift to a neighbouring image.
        // Do not disclose the sheet name, coordinates, resource or bytes.
        if (!deferred) images.candidates++
        images.unavailable({ format: "未知", location: "工作表配图",
          unavailable: "图片已隐藏或无法确认位置" })
        continue
      }
      const position =
        Number.isInteger(row) &&
        row >= 0 &&
        row < 1048576 &&
        Number.isInteger(col) &&
        col >= 0 &&
        col < 16384
          ? encodeExcelCell(row, col) + " 附近 "
          : ""
      if (reason) {
        labels.push(position + images.omit(reason))
        continue
      }
      const mime = Object.keys(formats).find(
        (type) =>
          formats[type] === extname(part ?? "").toLowerCase() ||
          (type === "image/jpeg" && /\.jpeg$/i.test(part ?? ""))
      )
      const location = "工作表 " + name.slice(0, 80) + " " + position
      if (deferred) {
        const resource = part && /^xl\/media\/[^/]+$/.test(part) ? part : undefined
        const size = resource
          ? (mediaSize?.(resource) ?? zip.getEntry(resource)?.header.size)
          : undefined
        const extension = extname(resource ?? "")
          .slice(1)
          .toUpperCase()
        const format = /^[A-Z0-9]{1,12}$/.test(extension) ? extension : "未知"
        const unavailable = !resource
          ? "图片关系缺失或为外部链接"
          : !size
            ? "缺少图片原件"
            : !mime
              ? format + " 格式不支持"
              : size > MAX_ATTACHMENT_IMAGE_BYTES
                ? "文件过大"
                : undefined
        if (unavailable) {
          labels.push(
            position +
              images.unavailable({ format, location, unavailable }, size ? resource : undefined)
          )
          continue
        }
        images.describe?.({ format, location }, resource)
      }
      const label =
        part?.startsWith("xl/media/") && mime
          ? images.add(mime, () => {
              if (readMedia) return readMedia(part)
              const entry = zip.getEntry(part)
              if (!entry) throw new Error("图片缺失")
              return entry.getData()
            })
          : images.omit("表格图片格式或链接不支持")
      labels.push(position + label)
    }
    bySheet.set(name, labels)
  }
  return bySheet
}
