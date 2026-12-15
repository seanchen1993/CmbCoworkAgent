import * as path from "path"
import { createHash, randomUUID } from "node:crypto"
import * as chardet from "jschardet"
import * as iconv from "iconv-lite"
import AdmZip from "adm-zip"
import type { LegacyDocumentOptions } from "./file-attachment-parser/protocol"
import { DocumentImages, spreadsheetImageLabels, type DocumentImage, type DocumentPreviewPage } from "./document-attachment-images"
import {
  attachmentExtensions,
  attachmentFormatLabel,
  attachmentMimeTypes,
  isSupportedAttachmentExtension,
  MAX_ATTACHMENT_FILE_BYTES,
  MAX_ATTACHMENT_FILE_NAME_LENGTH
} from "../shared/file-attachment"

export { MAX_ATTACHMENT_FILE_BYTES } from "../shared/file-attachment"

/** Parsed result returned to the renderer. */
import type { FileAttachment } from "../shared/file-attachment"
export type ParsedAttachment = FileAttachment
export type ParsedDocument = FileAttachment & { documentImages?: DocumentImage[] }

/** Max text length (characters) to inject into context. ~24k chars ≈ ~6-7k tokens */
export const MAX_ATTACHMENT_TEXT_LENGTH = 24_000
export const MAX_ATTACHMENT_ARCHIVE_ENTRIES = 4_096
export const MAX_ATTACHMENT_ARCHIVE_ENTRY_BYTES = 32 * 1024 * 1024
export const MAX_ATTACHMENT_ARCHIVE_TOTAL_BYTES = 64 * 1024 * 1024

const SUPPORTED_EXTENSIONS = new Set(attachmentExtensions)
// Only legacy receipts with omitted candidates need an index rebuilt from their immutable original.
const legacyPreviewIndices = new Map<string, number[]>()

export function isSupportedFile(filePath: string): boolean {
  return isSupportedAttachmentExtension(path.extname(filePath))
}

export function getSupportedExtensions(): string[] {
  return [...SUPPORTED_EXTENSIONS]
}

/**
 * Truncate text content to MAX_TEXT_LENGTH with a clear summary of what was lost.
 * For line-based content (csv, xlsx), truncates at line boundaries.
 */
function truncateContent(
  content: string,
  isLineBased: boolean,
  maxLen: number = MAX_ATTACHMENT_TEXT_LENGTH
): { content: string; truncated: boolean } {
  if (content.length <= maxLen) {
    return { content, truncated: false }
  }

  const prefix = content.slice(0, maxLen)
  const boundary = prefix.lastIndexOf("\n")
  return {
    content: boundary > 0 && (isLineBased || boundary > maxLen * 0.8)
      ? prefix.slice(0, boundary)
      : prefix,
    truncated: true
  }
}

/** Parse bytes obtained from a browser File selected by an explicit drop gesture. */
export async function parseFileBytes(
  fileName: string,
  bytes: ArrayBuffer,
  maxLength?: number,
  includeImageBytes: boolean | DocumentPreviewPage = false,
  allowHtmlSource = false,
  checkCancelled?: () => void,
  legacy?: LegacyDocumentOptions
): Promise<ParsedDocument> {
  if (
    typeof fileName !== "string" ||
    !fileName ||
    fileName.length > MAX_ATTACHMENT_FILE_NAME_LENGTH ||
    fileName.includes("\0")
  ) {
    throw new Error("无效的附件文件名")
  }
  if (!(bytes instanceof ArrayBuffer)) throw new Error("无效的附件内容")
  const filename = path.basename(fileName)
  return parseAttachmentBuffer(Buffer.from(bytes), filename, filename, maxLength, includeImageBytes, allowHtmlSource, checkCancelled, legacy)
}

async function parseAttachmentBuffer(
  buffer: Buffer,
  filename: string,
  filePath: string,
  maxLength?: number,
  includeImageBytes: boolean | DocumentPreviewPage = false,
  allowHtmlSource = false,
  checkCancelled?: () => void,
  legacy?: LegacyDocumentOptions
): Promise<ParsedDocument> {
  checkCancelled?.()
  if (
    maxLength !== undefined &&
    (!Number.isSafeInteger(maxLength) || maxLength <= 0)
  ) {
    throw new Error("附件字符预算无效")
  }
  if (buffer.byteLength > MAX_ATTACHMENT_FILE_BYTES) {
    throw new Error(
      `文件过大（${(buffer.byteLength / 1024 / 1024).toFixed(1)}MB），单文件不超过 5MB`
    )
  }
  const ext = path.extname(filename).toLowerCase()
  if (!SUPPORTED_EXTENSIONS.has(ext)) {
    throw new Error(`不支持的文件类型: ${ext}，仅支持 ${attachmentFormatLabel}`)
  }
  const archive = ext === ".docx" || ext === ".xlsx" ? assertBoundedOfficeArchive(buffer) : undefined
  const page = typeof includeImageBytes === "object" ? includeImageBytes : undefined
  const legacyKey = page && !page.sources
    ? [ext, page.count, legacy?.legacyImageLimit, createHash("sha256").update(buffer).digest("hex")].join(":")
    : undefined
  const sources = page?.sources ?? (legacyKey ? legacyPreviewIndices.get(legacyKey) : undefined)
  const figurePrefix = `cmb-figure-${randomUUID()}-`
  const images = new DocumentImages(page ? new Map(page.indices.map(i => [sources?.[i] ?? i, i])) : undefined,
    checkCancelled, index => `${figurePrefix}${index};`, legacy?.legacyImageLimit)

  let content: string
  const textSource: NonNullable<FileAttachment["textSource"]> = { firstAuthorOffset: null }
  const mimeType = attachmentMimeTypes[ext]
  const isLineBased = [".csv", ".xls", ".xlsx", ".jsonl", ".log", ".tsv"].includes(ext)
  switch (ext) {
    case ".html":
    case ".htm": {
      const { extractHtmlText, htmlEncodingDeclaration } = await import("./html-attachment")
      let encoding: string
      if (buffer[0] === 0xef && buffer[1] === 0xbb && buffer[2] === 0xbf) {
        encoding = "utf8"
      } else if (buffer[0] === 0xff && buffer[1] === 0xfe) {
        encoding = "utf16le"
      } else if (buffer[0] === 0xfe && buffer[1] === 0xff) {
        encoding = "utf16be"
      } else {
        const declared = htmlEncodingDeclaration(buffer.toString("latin1", 0, 4096))
        encoding = declared && iconv.encodingExists(declared) ? declared : detectEncoding(buffer)
      }
      const source = iconv.decode(buffer, encoding)
      content = extractHtmlText(source, src => images.htmlSource(src), textSource)
      if (!content.trim()) {
        if (!allowHtmlSource) throw new Error("HTML 缺少静态正文，可用 @文件 分析源码")
        content = source
        textSource.firstAuthorOffset = source.search(/\S/u)
      }
      break
    }
    case ".docx":
      content = await parseDocx(buffer, archive!, images, textSource)
      break
    case ".xlsx":
    case ".xls":
      {
        const labels = archive && spreadsheetImageLabels(archive, images)
        content = page ? "" : await parseExcel(buffer, textSource, labels, checkCancelled, legacy?.legacySheetLayout)
      }
      break
    default:
      content = decodeTextFileAutoEncoding(buffer)
      textSource.firstAuthorOffset = content.search(/\S/u)
  }

  checkCancelled?.()
  if (page) {
    // Older receipts record only the accepted count. If any candidates were omitted, recover
    // their exact source positions once. Never cache source bytes or carry grants across reads.
    if (!sources && legacyKey && images.candidates !== page.count) {
      const original = await parseAttachmentBuffer(buffer, filename, filePath, maxLength, true, allowHtmlSource, checkCancelled, legacy)
      const all = original.documentImages ?? []
      if (all.length !== page.count) throw new Error("文档图片清单与原件不一致")
      if (legacyPreviewIndices.size >= 128) legacyPreviewIndices.delete(legacyPreviewIndices.keys().next().value!)
      legacyPreviewIndices.set(legacyKey, all.map(image => image.sourceIndex))
      return { ...original, documentImages: all.filter(image => page.indices.includes(image.index)) }
    }
    return { filename, filePath, content: "", mimeType, size: buffer.byteLength, truncated: false,
      embeddedImageCount: page.count, documentImages: images.images }
  }

  const limit =
    maxLength !== undefined
      ? Math.min(maxLength, MAX_ATTACHMENT_TEXT_LENGTH)
      : MAX_ATTACHMENT_TEXT_LENGTH
  // Only parser events carry the nonce. Identical-looking authored text stays literal.
  const anchors: NonNullable<FileAttachment["figureAnchors"]> = []
  let removed = 0
  const author = textSource.firstAuthorOffset
  content = content.replace(new RegExp(`${figurePrefix}(\\d+);`, "g"), (token, digits: string, offset: number) => {
    const index = Number(digits)
    const label = `【图 ${index + 1}】`
    const start = offset - removed
    removed += token.length - label.length
    if (author !== null && offset < author) textSource.firstAuthorOffset = author - removed
    anchors.push({ index, start, end: start + label.length })
    return label
  })
  const { content: finalContent, truncated } = truncateContent(content, isLineBased, limit)
  const retainedAnchors = anchors.filter(anchor => anchor.end <= finalContent.length)
  const hasUnmappedImages = truncated &&
    retainedAnchors.length < images.count
  const visualNotice = [
    images.notice, hasUnmappedImages ? "正文已截断，部分图片没有对应的正文位置。" : undefined
  ].filter(Boolean).join(" ")

  const retainedAuthor = textSource.firstAuthorOffset !== null && textSource.firstAuthorOffset >= 0 &&
    textSource.firstAuthorOffset < finalContent.length ? textSource.firstAuthorOffset : null
  if (!images.count && images.notice && retainedAuthor === null)
    throw new Error("文档没有可用正文或图片。" + images.notice)

  return {
    filename,
    filePath,
    content: finalContent,
    textSource: { firstAuthorOffset: retainedAuthor },
    mimeType,
    size: buffer.byteLength,
    truncated,
    ...(images.count ? {
      embeddedImageCount: images.count,
      figureAnchors: retainedAnchors,
      ...(includeImageBytes ? { documentImages: images.images } : {})
    } : {}),
    ...(visualNotice ? { visualNotice } : {})
  }
}

export function assertBoundedOfficeArchive(buffer: Buffer): AdmZip {
  let archive: AdmZip
  let entries: ReturnType<AdmZip["getEntries"]>
  try {
    archive = new AdmZip(buffer)
    entries = archive.getEntries()
  } catch {
    throw new Error("Office 附件不是有效的 ZIP 文档")
  }
  if (entries.length === 0 || entries.length > MAX_ATTACHMENT_ARCHIVE_ENTRIES) {
    throw new Error(`Office 附件条目数超过 ${MAX_ATTACHMENT_ARCHIVE_ENTRIES} 个上限`)
  }
  let totalBytes = 0
  for (const entry of entries) {
    const entryBytes = Number(entry.header.size)
    if (!Number.isSafeInteger(entryBytes) || entryBytes < 0) {
      throw new Error("Office 附件包含无效条目")
    }
    if (entryBytes > MAX_ATTACHMENT_ARCHIVE_ENTRY_BYTES) {
      throw new Error("Office 附件单个解压条目超过 32MB 上限")
    }
    totalBytes += entryBytes
    if (totalBytes > MAX_ATTACHMENT_ARCHIVE_TOTAL_BYTES) {
      throw new Error("Office 附件解压总量超过 64MB 上限")
    }
  }
  return archive
}

// ---------------------------------------------------------------------------
// Encoding detection (reuses jschardet + iconv-lite from local-sandbox)
// ---------------------------------------------------------------------------

/** Sample first 8KB for encoding detection (sufficient for accuracy, avoids scanning entire file) */
const ENCODING_SAMPLE_SIZE = 8192

function detectEncoding(buffer: Buffer): string {
  const sample = buffer.length > ENCODING_SAMPLE_SIZE ? buffer.subarray(0, ENCODING_SAMPLE_SIZE) : buffer
  const detected = chardet.detect(sample)
  if (detected && detected.encoding && iconv.encodingExists(detected.encoding)) {
    if (detected.encoding.toLowerCase() === "ascii") return "utf-8"
    return detected.encoding
  }
  return "utf-8"
}

function decodeTextFileAutoEncoding(buffer: Buffer): string {
  const encoding = detectEncoding(buffer)
  return iconv.decode(buffer, encoding)
}

// ---------------------------------------------------------------------------
// Format-specific parsers
// ---------------------------------------------------------------------------

async function parseDocx(buffer: Buffer, archive: AdmZip, images: DocumentImages,
  textSource: NonNullable<FileAttachment["textSource"]>): Promise<string> {
  const mammoth = await import("mammoth")
  const { extractHtmlText } = await import("./html-attachment")
  const labels = new Map<string, string>()
  const doc = await mammoth.convertToHtml({ buffer }, {
    externalFileAccess: false,
    includeEmbeddedStyleMap: false,
    convertImage: mammoth.images.imgElement(async image => {
      const supported = ["image/png", "image/jpeg", "image/webp"].includes(image.contentType)
      const label = supported ? await images.addAsync(image.contentType, () => image.readAsBuffer()) :
        images.omit("图片格式不支持")
      const src = String(labels.size)
      labels.set(src, label)
      return { src }
    })
  }).catch(error => {
    throw new Error("无法解析 Word 文档，图片关联或文档结构可能已损坏", { cause: error })
  })
  // Mammoth converts the body. Header/footer drawings need their own position model.
  if (archive.getEntries().some(entry => /^word\/(?:header|footer)\d+\.xml$/i.test(entry.entryName) &&
      /<(?:\w+:)?(?:drawing|pict)\b/.test(entry.getData().toString("utf8"))))
    images.omit("页眉或页脚中的图片")
  if (doc.messages.some(message => /image|blip/i.test(message.message)))
    images.omit("部分 Word 图片原件无法读取")
  const text = extractHtmlText(doc.value, src => labels.get(src) ?? images.omit("图片原件无法读取"), textSource)
  return text || images.notice || ""
}

/** Locate an actual cell value in SheetJS CSV. Quotes and delimiters outside a field are layout. */
function firstCellValue(csv: string) {
  let quoted = false
  for (let i = 0; i < csv.length; i++) {
    const char = csv[i]
    if (char === '"') {
      if (quoted && csv[i + 1] === '"') return i + 1
      quoted = !quoted
    } else if ((quoted || char !== ",") && /\S/u.test(char)) return i
  }
  return -1
}

async function parseExcel(buffer: Buffer, textSource: NonNullable<FileAttachment["textSource"]>,
  imageLabels?: ReadonlyMap<string, string[]>, checkCancelled?: () => void,
  legacySheetLayout = false): Promise<string> {
  const XLSX = await import("xlsx")
  const workbook = XLSX.read(buffer, { type: "buffer" })

  const parts: string[] = []
  for (const sheetName of workbook.SheetNames) {
    checkCancelled?.()
    const sheet = workbook.Sheets[sheetName]
    const csv = XLSX.utils.sheet_to_csv(sheet)
    const labels = imageLabels?.get(sheetName) ?? []
    if (csv.trim() || labels.length) {
      const heading = "## Sheet: " + sheetName
      const startRow = sheet["!ref"] ? XLSX.utils.decode_range(sheet["!ref"]).s.r : 0
      const byRow = new Map<number, string[]>()
      const appendix: string[] = []
      for (const label of labels) {
        if (legacySheetLayout) {
          appendix.push(label)
          continue
        }
        const cell = /^([A-Z]+[1-9]\d*) 附近 /.exec(label)
        if (!cell) { appendix.push(`附图 ${label}`); continue }
        const row = XLSX.utils.decode_cell(cell[1]).r
        const group = byRow.get(row) ?? []
        group.push(label)
        byRow.set(row, group)
      }
      let body = csv
      let first = firstCellValue(csv)
      if (byRow.size) {
        const rows: string[] = []
        let start = 0, row = startRow, quoted = false, added = 0
        for (let i = 0; i <= csv.length; i++) {
          if (csv[i] === '"') {
            if (quoted && csv[i + 1] === '"') i++
            else quoted = !quoted
          } else if (i === csv.length || (!quoted && csv[i] === "\n")) {
            rows.push(csv.slice(start, i))
            const drawings = byRow.get(row)
            if (drawings) {
              for (const drawing of drawings) rows.push(drawing)
              if (first > i) added += drawings.join("\n").length + 1
              byRow.delete(row)
            }
            row++
            start = i + 1
          }
        }
        body = rows.join("\n")
        first = first < 0 ? first : first + added
        for (const drawings of byRow.values()) for (const drawing of drawings) appendix.push(drawing)
      }
      if (textSource.firstAuthorOffset === null && first >= 0) textSource.firstAuthorOffset =
        parts.reduce((length, part) => length + part.length + 2, 0) + heading.length + 1 + first
      parts.push([heading, body, ...appendix].filter(Boolean).join("\n"))
    }
  }

  return parts.join("\n\n")
}
