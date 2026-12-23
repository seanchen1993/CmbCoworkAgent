import * as path from "path"
import { createHash, randomUUID } from "node:crypto"
import { inflateRawSync } from "node:zlib"
import * as chardet from "jschardet"
import * as iconv from "iconv-lite"
import AdmZip from "adm-zip"
import { PagedDocument, UnreadableDocument } from "./paged-document"
// Keep both decoder call sites visible to the bundler. With two dynamic imports
// the production worker specialized the decoder for validation only and removed
// the text observer needed for first/last-line selection.
import { assertTextOrWorkbook, readChatDocument } from "./chat-document"
import { PassageCollector, type PassageObserver } from "./file-attachment-parser/excerpts"
import { checkWorkbook, prepareWorkbook } from "./file-attachment-parser/sheet-passages"
import { MAX_DRAFT_PREVIEW_CHARS, type DraftPreviewText, type LegacyDocumentOptions } from "./file-attachment-parser/protocol"
import { DocumentImages, spreadsheetImageLabels, type DocumentImage, type DocumentPreviewPage } from "./document-attachment-images"
import {
  attachmentExtensions,
  attachmentFormatLabel,
  attachmentMimeTypes,
  presentationMime,
  isSupportedAttachmentExtension,
  attachmentFileLimitError,
  DEFAULT_ATTACHMENT_TOTAL_CHARS,
  MAX_ATTACHMENT_TOTAL_CHARS,
  MAX_ATTACHMENT_FILE_NAME_LENGTH
} from "../shared/file-attachment"

/** Parsed result returned to the renderer. */
import type { FileAttachment } from "../shared/file-attachment"
export type ParsedAttachment = FileAttachment
export type ParsedDocument = FileAttachment & { documentImages?: DocumentImage[] }

/** Local hard ceiling. Each submission may ask for a smaller context-aware excerpt. */
export const MAX_ATTACHMENT_TEXT_LENGTH = MAX_ATTACHMENT_TOTAL_CHARS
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
  maxLen: number = MAX_ATTACHMENT_TEXT_LENGTH,
  keepPrefix = false
): { content: string; truncated: boolean } {
  if (content.length <= maxLen) {
    return { content, truncated: false }
  }

  // Keep a Unicode scalar intact when the excerpt ends between its UTF-16 units.
  const splitPair = /[\uD800-\uDBFF]/.test(content[maxLen - 1]) &&
    /[\uDC00-\uDFFF]/.test(content[maxLen])
  const prefix = content.slice(0, splitPair ? maxLen - 1 : maxLen)
  const boundary = prefix.lastIndexOf("\n")
  return {
    content: !keepPrefix && boundary > 0 && (isLineBased || boundary > maxLen * 0.8)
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
  legacy?: LegacyDocumentOptions & { chatFile?: true; fairText?: true; localExcerpt?: true },
  onPreview?: (preview: DraftPreviewText) => void,
  observer?: PassageObserver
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
  return parseAttachmentBuffer(Buffer.from(bytes), filename, filename, maxLength, includeImageBytes, allowHtmlSource, checkCancelled, legacy, onPreview, observer)
}

async function parseAttachmentBuffer(
  buffer: Buffer,
  filename: string,
  filePath: string,
  maxLength?: number,
  includeImageBytes: boolean | DocumentPreviewPage = false,
  allowHtmlSource = false,
  checkCancelled?: () => void,
  legacy?: LegacyDocumentOptions & { chatFile?: true; fairText?: true; localExcerpt?: true },
  onPreview?: (preview: DraftPreviewText) => void,
  observer?: PassageObserver
): Promise<ParsedDocument> {
  checkCancelled?.()
  if (
    maxLength !== undefined &&
    (!Number.isSafeInteger(maxLength) || maxLength <= 0)
  ) {
    throw new Error("附件字符预算无效")
  }
  const limitError = attachmentFileLimitError(filename, buffer.byteLength)
  if (limitError) throw new Error(limitError)
  const limit = Math.min(maxLength ?? DEFAULT_ATTACHMENT_TOTAL_CHARS, MAX_ATTACHMENT_TEXT_LENGTH)
  const retainLimit = onPreview ? MAX_DRAFT_PREVIEW_CHARS : limit
  const ext = path.extname(filename).toLowerCase()
  const collect = legacy?.chatFile && legacy.fairText && legacy.localExcerpt &&
    typeof includeImageBytes !== "object"
  // Spreadsheet boundary samples are not a complete row stream. Observe real rows below.
  let passages = collect ? new PassageCollector(ext === ".csv" || ext === ".tsv",
    ext === ".xlsx" || ext === ".xls" ? undefined : observer, !!onPreview && !observer) : undefined
  let unavailable: string | undefined
  const known = SUPPORTED_EXTENSIONS.has(ext)
  if (legacy?.chatFile && [".htm", ".html", ".xls"].includes(ext)) {
    assertTextOrWorkbook(buffer, ext, checkCancelled)
  }
  const paged = legacy?.chatFile && (ext === ".pdf" || ext === ".pptx")
  const metadata = (): ParsedDocument => ({
    filename, filePath: "", mimeType: "application/octet-stream", size: buffer.byteLength,
    fileInfoOnly: true, textSource: { firstAuthorOffset: null }, content: "", truncated: false
  })
  if (legacy?.chatFile && !paged && ![".html", ".htm", ".docx", ".xlsx", ".xls"].includes(ext)) {
    let text = readChatDocument(buffer, ext, known, limit, checkCancelled, retainLimit,
      passages ? block => passages!.write(block) : undefined)
    if (text === null) return metadata()
    // A recognized legacy encoding still gets the same bounded, scalar-safe candidate.
    if (text === undefined && legacy.fairText) {
      if (observer) throw new Error("无法核实文本编码，请另存为 UTF-8 后重新选择。")
      // A heuristic decoder cannot prove an exact passage. Discard even the apparently
      // valid initial chunks when the final fatal decode failed.
      if (passages) {
        passages = new PassageCollector()
        unavailable = "无法可靠确认文件编码，请另存为 UTF-8 后重新选择。"
      }
      text = decodeTextFileAutoEncoding(buffer, retainLimit, checkCancelled)
    }
    if (text !== undefined) {
      const excerpt = truncateContent(text, [".csv", ".jsonl", ".log", ".tsv"].includes(ext), limit, legacy.fairText)
      if (onPreview && (excerpt.truncated || passages))
        onPreview({ ...truncateContent(text, false, retainLimit, true),
          ...(passages ? { excerpt: passages.finish(buffer, unavailable) } : {}) })
      const first = excerpt.content.search(/\S/u)
      return { filename, filePath, size: buffer.byteLength, mimeType: attachmentMimeTypes[ext] ?? "text/plain",
        ...excerpt, textSource: { firstAuthorOffset: first < 0 ? null : first } }
    }
  }
  if (!known && !paged) {
    throw new Error(`不支持的文件类型: ${ext}，仅支持 ${attachmentFormatLabel}`)
  }
  const officeZip = ext === ".docx" || ext === ".xlsx" ||
    (ext === ".xls" && buffer.length >= 4 && buffer.readUInt32LE(0) === 0x04034b50)
  const archive = officeZip ? assertBoundedOfficeArchive(buffer) : undefined
  const page = typeof includeImageBytes === "object" ? includeImageBytes : undefined
  const legacyKey = page && !page.sources
    ? [ext, page.count, legacy?.legacyImageLimit, legacy?.legacyEmbeddedBytes, createHash("sha256").update(buffer).digest("hex")].join(":")
    : undefined
  const sources = page?.sources ?? (legacyKey ? legacyPreviewIndices.get(legacyKey) : undefined)
  // Office libraries use their own ZIP readers. Validate actual output before they expand
  // XML. For previews, only the selected media may be inflated.
  if (archive) verifyOfficeEntries(archive, Boolean(page), checkCancelled)
  const figurePrefix = `cmb-figure-${randomUUID()}-`
  const images = new DocumentImages(page ? new Map(page.indices.map(i => [sources?.[i] ?? i, i])) : undefined,
    checkCancelled, index => `${figurePrefix}${index};`, legacy?.legacyImageLimit, legacy?.legacyEmbeddedBytes)

  let content: string
  // Some readers also cap a single HTML text node or a sheet traversal before
  // truncating the final excerpt. Never mark that intermediate copy as complete.
  let clipped = false
  let sheetNotice = ""
  const noteClip = () => { clipped = true }
  const textSource: NonNullable<FileAttachment["textSource"]> = { firstAuthorOffset: null }
  const mimeType = ext === ".pdf" ? "application/pdf" : ext === ".pptx"
    ? presentationMime
    : attachmentMimeTypes[ext]
  const pages = paged ? new PagedDocument(images, checkCancelled ?? (() => {}), !!page,
    onPreview ? retainLimit : undefined, passages) : undefined
  const isLineBased = [".csv", ".xls", ".xlsx", ".jsonl", ".log", ".tsv"].includes(ext)
  switch (ext) {
    case ".pdf":
    case ".pptx": {
      if (!pages) throw new Error("仅聊天附件可读取分页文档")
      try {
        if (ext === ".pdf") {
          const { parsePdf } = await import("./pdf-attachment")
          await parsePdf(buffer, pages)
        } else {
          const { parsePptx } = await import("./pptx-attachment")
          if (buffer.length < 4 || buffer.readUInt32LE(0) !== 0x04034b50) throw new UnreadableDocument()
          await parsePptx(assertBoundedOfficeArchive(buffer, true), pages)
        }
      } catch (error) {
        checkCancelled?.()
        if (page || !(error instanceof UnreadableDocument)) throw error
        if (legacy?.localExcerpt)
          throw new Error("文档可能已加密、损坏或格式不符，请解锁或修复后重新选择。")
        return metadata()
      }
      if (!page && !images.count && pages.firstAuthorOffset === null) return metadata()
      if (passages && ext === ".pdf" && pages.firstAuthorOffset !== null)
        pages.notices.add("PDF 文字层可能包含页面上不可见的文字。")
      if (pages.notices.has("只解析前 500 页。")) unavailable = "只解析前 500 页，无法核对末页。"
      content = pages.content
      textSource.firstAuthorOffset = pages.firstAuthorOffset
      break
    }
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
      content = extractHtmlText(source, src => {
        const label = images.htmlSource(src)
        // In the desktop text index, omit only parser-generated image labels.
        // Authored text resembling a missing-image notice must stay literal.
        return observer?.desktopIndex && !label.startsWith(figurePrefix) ? "\n" : label
      }, textSource, noteClip)
      if (!content.trim()) {
        if (!allowHtmlSource) throw new Error("HTML 缺少静态正文，可用 @文件 分析源码")
        content = source
        textSource.firstAuthorOffset = source.search(/\S/u)
      }
      if (passages) {
        if (observer && (clipped || source.includes("\ufffd"))) throw new Error("无法核实 HTML 正文。")
        if (clipped || source.includes("\ufffd")) unavailable = "HTML 正文被截断或编码异常，无法核对末段。"
        else passages.write(content.replace(new RegExp(figurePrefix + "\\d+;", "g"), observer?.desktopIndex ? "\n" : ""))
      }
      break
    }
    case ".docx":
      content = await parseDocx(buffer, archive!, images, textSource, noteClip, passages, checkCancelled)
      break
    case ".xlsx":
    case ".xls":
      {
        const visibility = passages && checkWorkbook(buffer, archive, checkCancelled)
        const labels = ext === ".xlsx" && archive ? spreadsheetImageLabels(archive, images) : undefined
        content = page ? "" : await parseExcel(buffer, textSource, labels, checkCancelled,
          legacy?.legacySheetLayout, noteClip, passages, notice => { sheetNotice = notice }, observer, visibility)
        if (clipped) passages?.searchPartial()
        if (observer && clipped) throw new Error("工作表包含不可核实的范围，请缩小范围后重新选择。")
      }
      break
    default:
      content = decodeTextFileAutoEncoding(buffer, retainLimit, checkCancelled)
      textSource.firstAuthorOffset = content.search(/\S/u)
  }

  checkCancelled?.()
  if (page) {
    if (paged && (!sources || sources.length !== page.count || images.images.length !== page.indices.length ||
        images.images.some(image => sources[image.index] !== image.sourceIndex)))
      throw new Error("文档图片清单与原件不一致")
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

  if (observer && images.notice && !(observer.desktopIndex && textSource.firstAuthorOffset !== null)) throw new Error("部分图片位置无法核实，请检查原件。")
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
  // A generated label is indivisible. Never remove an author's identical literal.
  const partial = anchors.find(anchor => anchor.start < limit && limit < anchor.end)
  const { content: finalContent, truncated } = truncateContent(content, isLineBased, partial?.start ?? limit)
  const retainedAnchors = anchors.filter(anchor => anchor.end <= finalContent.length)
  const hasUnmappedImages = truncated &&
    retainedAnchors.length < images.count
  const visualNotice = [
    ...(pages?.notices ?? []), sheetNotice, images.notice, hasUnmappedImages ? "正文已截断，部分图片没有对应的正文位置。" : undefined
  ].filter(Boolean).join(" ")

  if (onPreview && (truncated || clipped || passages)) {
    const split = anchors.find(anchor => anchor.start < retainLimit && retainLimit < anchor.end)
    const body = truncateContent(content, false, split?.start ?? retainLimit, true)
    onPreview({
      ...(passages ? { excerpt: passages.finish(buffer, unavailable) } : {}),
      content: body.content,
      truncated: body.truncated || clipped || !!pages?.truncated,
      figureAnchors: anchors.filter(anchor => anchor.end <= body.content.length),
      visualNotice: [...(pages?.notices ?? []), sheetNotice, images.notice].filter(Boolean).join(" ") || undefined
    })
  }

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
    truncated: truncated || !!pages?.truncated || (!!passages && clipped),
    ...(images.count ? {
      embeddedImageCount: images.count,
      figureAnchors: retainedAnchors,
      ...(includeImageBytes ? { documentImages: images.images } : {})
    } : {}),
    ...(visualNotice ? { visualNotice } : {})
  }
}

export function assertBoundedOfficeArchive(buffer: Buffer, allowUnreadable = false): AdmZip {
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

export function verifyOfficeEntries(archive: AdmZip, page: boolean, checkCancelled?: () => void) {
  for (const entry of archive.getEntries()) {
    checkCancelled?.()
    const { size, method } = entry.header
    // AdmZip caps inflation at the declared size, except when the header says zero.
    if (page && size > 0 && /^(?:xl|word)\/media\//i.test(entry.entryName)) continue
    const compressed = entry.getCompressedData()
    if (method === 0 && compressed.length === size) continue
    if (method !== 8) throw new Error("Office 附件压缩方式或条目长度无效")
    try {
      const bytes = inflateRawSync(compressed, { maxOutputLength: Math.max(1, size) })
      if (bytes.length !== size) throw new Error("解压长度不匹配")
    } catch (cause) {
      throw new Error("Office 附件实际解压长度与声明不一致或数据已损坏", { cause })
    }
  }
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

function decodeTextFileAutoEncoding(buffer: Buffer, limit: number, checkCancelled?: () => void) {
  // One additional character distinguishes an exact fit from a truncated excerpt.
  // Stateful encodings and partial multibyte sequences are handled by the decoder.
  const decoder = iconv.getDecoder(detectEncoding(buffer))
  const chunkBytes = 32 * 1024
  let prefix = ""
  for (let start = 0; start < buffer.length; start += chunkBytes) {
    checkCancelled?.()
    prefix += decoder.write(buffer.subarray(start, start + chunkBytes))
    if (prefix.length > limit) return prefix
  }
  return prefix + (decoder.end() ?? "")
}

// ---------------------------------------------------------------------------
// Format-specific parsers
// ---------------------------------------------------------------------------

async function parseDocx(buffer: Buffer, archive: AdmZip, images: DocumentImages,
  textSource: NonNullable<FileAttachment["textSource"]>, onClip: () => void,
  passages?: PassageCollector, checkCancelled?: () => void): Promise<string> {
  const mammoth = await import("mammoth")
  const { extractHtmlText } = await import("./html-attachment")
  const labels = new Map<string, string>()
  const doc = await mammoth.convertToHtml({ buffer }, {
    externalFileAccess: false,
    includeEmbeddedStyleMap: false,
    ...(passages ? { transformDocument: (doc: Parameters<PassageCollector["word"]>[0]) =>
      passages.word(doc, checkCancelled) } : {}),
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
  const text = extractHtmlText(doc.value, src => labels.get(src) ?? images.omit("图片原件无法读取"), textSource, onClip)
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
  legacySheetLayout = false, onClip?: () => void, passages?: PassageCollector,
  onNotice?: (notice: string) => void, observer?: PassageObserver,
  proof?: ReturnType<typeof checkWorkbook>): Promise<string> {
  const XLSX = await import("xlsx")
  // Disabling cellFormula preserves cached values and prevents manufacturing zero
  // for a missing calculation or falling back to the formula expression.
  const workbook = XLSX.read(buffer, { type: "buffer",
    ...(passages ? { cellStyles: true, cellFormula: false, cellHTML: false } : {}) })
  let ordinals: Map<string, number> | undefined
  if (passages) {
    const visibility = prepareWorkbook(workbook, XLSX.utils, passages, !!imageLabels?.size, checkCancelled, proof)
    ordinals = visibility.ordinals
    onNotice?.(visibility.notice)
    if (visibility.partial) onClip?.()
    if (observer?.desktopIndex && !visibility.partial) {
      // prepareWorkbook verified sheet identity and removed uncached values.
      // Visit populated rows only. Never expand a sparse !ref into a rectangle.
      let remaining = 4_000_000
      for (const name of workbook.SheetNames) {
        const sheet = workbook.Sheets[name]
        if (!sheet["!ref"]) continue
        const { s, e } = XLSX.utils.decode_range(sheet["!ref"])
        const rows = new Set<number>()
        for (const key in sheet) {
          if (!Object.hasOwn(sheet, key) || key.startsWith("!")) continue
          const { r, c } = XLSX.utils.decode_cell(key)
          if (r >= s.r && r <= e.r && c >= s.c && c <= e.c && sheet[key].v != null)
            rows.add(r)
        }
        const oneRow = Object.create(sheet)
        for (const r of [...rows].sort((a, b) => a - b)) {
          checkCancelled?.()
          if ((remaining -= e.c - s.c + 1) < 0) throw new Error("工作表索引过大，请拆分工作表")
          const from = XLSX.utils.encode_cell({ r, c: s.c })
          const to = XLSX.utils.encode_cell({ r, c: e.c })
          oneRow["!ref"] = from + ":" + to
          const record = XLSX.utils.sheet_to_csv(oneRow)
          if (firstCellValue(record) < 0) continue
          observer.append(record)
          observer.end(name + " " + oneRow["!ref"], true)
        }
      }
      return ""
    }
  }

  const parts: string[] = []
  for (const sheetName of workbook.SheetNames) {
    checkCancelled?.()
    const sheet = workbook.Sheets[sheetName]
    const range = sheet["!ref"] ? XLSX.utils.decode_range(sheet["!ref"]) : undefined
    let clipped = false
    if (range) {
      // SheetJS traverses even empty cells. Each exported row contributes at least
      // (columns - 1) separators and a line break, so a larger rectangle cannot
      // affect the excerpt. Keep the first row past the ceiling to signal truncation.
      const columns = range.e.c - range.s.c + 1
      if (!Number.isSafeInteger(columns) || columns < 1 || columns > 16_384 ||
          range.s.r < 0 || range.e.r > 1_048_575 || range.e.r < range.s.r)
        throw new Error("工作表行列范围无效")
      const end = range.s.r + Math.ceil((MAX_ATTACHMENT_TEXT_LENGTH + 1) / columns)
      if (range.e.r > end) {
        clipped = true
        onClip?.()
        range.e.r = end
        sheet["!ref"] = XLSX.utils.encode_range(range)
      }
    }
    const csv = XLSX.utils.sheet_to_csv(sheet)
    const labels = imageLabels?.get(sheetName) ?? []
    // A single-column sheet may start with more blank rows than fit in the excerpt.
    // Preserve its position if a real cell follows, without counting that cell as sent.
    if (csv.trim() || labels.length || (clipped && Object.keys(sheet).some(address => {
      if (address.startsWith("!")) return false
      const cell = sheet[address]
      return cell.v != null ? Boolean(XLSX.utils.format_cell(cell).trim()) : Boolean(cell.f)
    }))) {
      const heading = "## Sheet: " + sheetName
      const startRow = range?.s.r ?? 0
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
      if (byRow.size || observer || passages) {
        const rows: string[] = []
        let start = 0, row = startRow, quoted = false, added = 0
        for (let i = 0; i <= csv.length; i++) {
          if (csv[i] === '"') {
            if (quoted && csv[i + 1] === '"') i++
            else quoted = !quoted
          } else if (i === csv.length || (!quoted && csv[i] === "\n")) {
            const record = csv.slice(start, i)
            rows.push(record)
            if ((passages || observer) && range && firstCellValue(record) >= 0) {
              const from = XLSX.utils.encode_cell({ r: row, c: range.s.c })
              const to = XLSX.utils.encode_cell({ r: row, c: range.e.c })
              passages?.searchRow(record, `第 ${ordinals?.get(sheetName)} 张表，${from}:${to}`)
              observer?.append(record)
              observer?.end(sheetName + " " + from + ":" + to, true)
            }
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
      if (clipped) break
    }
  }

  return parts.join("\n\n")
}
