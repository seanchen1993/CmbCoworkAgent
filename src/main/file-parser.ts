import type { WordTextLayer } from "./word-emf-text"
import type { TableCollector } from "./desktop-reader/table"
import * as path from "path"
import { createHash, randomUUID } from "node:crypto"
import { decodeDocumentText, detectEncoding, decodeTextFileAutoEncoding } from "./text-decoding"
import * as iconv from "iconv-lite"
import {
  assertBoundedOfficeArchive,
  checkedOfficeData,
  checkOfficeDirectory,
  MAX_ATTACHMENT_ARCHIVE_ENTRY_BYTES,
  openOfficeArchive,
  prepareOfficeDocument,
  sizeError
} from "./office-archive"
export {
  MAX_ATTACHMENT_ARCHIVE_ENTRIES,
  MAX_ATTACHMENT_ARCHIVE_ENTRY_BYTES,
  MAX_ATTACHMENT_ARCHIVE_TOTAL_BYTES,
  prepareOfficeDocument
} from "./office-archive"
import { PagedDocument, UnreadableDocument } from "./paged-document"
// Keep both decoder call sites visible to the bundler. With two dynamic imports
// the production worker specialized the decoder for validation only and removed
// the text observer needed for first/last-line selection.
import { assertTextOrWorkbook, readChatDocument } from "./chat-document"
import { PassageCollector, type PassageObserver } from "./file-attachment-parser/excerpts"
import { checkWorkbook, prepareWorkbook } from "./file-attachment-parser/sheet-passages"
import { MAX_DRAFT_PREVIEW_CHARS, type DraftPreviewText, type LegacyDocumentOptions } from "./file-attachment-parser/protocol"
import { DocumentImages, spreadsheetImageLabels, type DocumentImage, type DocumentPreviewPage, type FigureDescription, type FigureObserver } from "./document-attachment-images"
import {
  attachmentExtensions,
  attachmentFormatLabel,
  attachmentMimeTypes,
  chatOfficeExtension,
  chatDocumentMime,
  isSupportedAttachmentExtension,
  attachmentFileLimitError,
  documentFigureNumber,
  MAX_ATTACHMENT_IMAGE_BYTES,
  DEFAULT_ATTACHMENT_TOTAL_CHARS,
  MAX_ATTACHMENT_TOTAL_CHARS,
  MAX_CHAT_IMAGE_REFERENCES,
  MAX_ATTACHMENT_FILE_NAME_LENGTH
} from "../shared/file-attachment"

/** Parsed result returned to the renderer. */
import type { FileAttachment } from "../shared/file-attachment"
export type ParsedAttachment = FileAttachment
export type ParsedDocument = FileAttachment & {
  documentImages?: DocumentImage[]
  structurePartial?: true
}
type ParseOptions = LegacyDocumentOptions & {
  chatFile?: true
  fairText?: true
  localExcerpt?: true
  deferredPreview?: true
  // Internal to the desktop index worker, never accepted over renderer IPC.
  describeFigure?: FigureObserver
  countPages?(count: number): void
  table?: TableCollector
  wordLayer?: WordTextLayer
  chargeEntry?: (size: number, media: boolean) => void
}

/** Local hard ceiling. Each submission may ask for a smaller context-aware excerpt. */
export const MAX_ATTACHMENT_TEXT_LENGTH = MAX_ATTACHMENT_TOTAL_CHARS
// Only one verified Word drawing is inflated in the on-demand worker.
export const WORD_SINGLE_PNG_PIXELS = 24_000_000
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
  legacy?: ParseOptions,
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
  legacy?: ParseOptions,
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
  const rawExt = path.extname(filename).toLowerCase()
  const ext = legacy?.chatFile ? chatOfficeExtension(rawExt) : rawExt
  const binaryOffice = legacy?.chatFile && (ext === ".rtf" || (ext === ".doc" || ext === ".ppt") &&
    buffer.toString("hex", 0, 8) === "d0cf11e0a1b11ae1" ||
    ext === ".xlsb" && buffer.toString("hex", 0, 4) === "504b0304")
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
  if (legacy?.chatFile && !binaryOffice && !paged && ![".html", ".htm", ".docx", ".xlsx", ".xls"].includes(ext)) {
    let text = readChatDocument(buffer, ext, known, limit, checkCancelled, retainLimit,
      passages ? block => passages!.write(block) : undefined)
    if (text === null) return metadata()
    // A recognized legacy encoding still gets the same bounded, scalar-safe candidate.
    if (text === undefined && legacy.fairText) {
      if (observer || legacy.deferredPreview) throw new Error("无法核实文本编码，请另存为 UTF-8 后重新选择。")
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
  if (!known && !paged && !binaryOffice) {
    throw new Error(`不支持的文件类型: ${ext}，仅支持 ${attachmentFormatLabel}`)
  }
  const officeZip = ext === ".docx" || ext === ".xlsx" ||
    (ext === ".xls" && buffer.length >= 4 && buffer.readUInt32LE(0) === 0x04034b50)
  const page = typeof includeImageBytes === "object" ? includeImageBytes : undefined
  const deferred = legacy?.deferredPreview === true
  if (deferred && (includeImageBytes === true || (page && !page.sources)))
    throw new Error("预览只能按已核实的图片位置读取")
  const office = officeZip
    ? await prepareOfficeDocument(buffer, {
        word: ext === ".docx",
        page: !!page,
        check: checkCancelled,
        deferred,
        chargeEntry: legacy?.chargeEntry,
        wordLayer: deferred && !page && observer?.desktopIndex && legacy?.describeFigure
          ? legacy.wordLayer : undefined
      })
    : undefined
  const archive = office?.archive
  const legacyKey = page && ext !== ".docx" && !page.sources
    ? [ext, page.count, legacy?.legacyImageLimit, legacy?.legacyEmbeddedBytes, createHash("sha256").update(buffer).digest("hex")].join(":")
    : undefined
  const sources = page?.sources ?? (legacyKey ? legacyPreviewIndices.get(legacyKey) : undefined)
  const figurePrefix = `cmb-figure-${randomUUID()}-`
  const selected = page ? new Map(page.indices.map(i => [sources?.[i] ?? i, i])) : undefined
  const images = new DocumentImages(selected,
    checkCancelled, index => `${figurePrefix}${index};`, legacy?.legacyImageLimit,
    legacy?.legacyEmbeddedBytes, deferred, legacy?.describeFigure)

  let content: string
  // Some readers also cap a single HTML text node or a sheet traversal before
  // truncating the final excerpt. Never mark that intermediate copy as complete.
  let clipped = false
  let sheetNotice = ""
  let wordDrawingOrder: FileAttachment["wordDrawingOrder"]
  const noteClip = () => { clipped = true }
  const textSource: NonNullable<FileAttachment["textSource"]> = { firstAuthorOffset: null }
  const mimeType = chatDocumentMime(ext)
  const pages = paged ? new PagedDocument(images, checkCancelled ?? (() => {}), !!page,
    onPreview ? retainLimit : undefined, passages) : undefined
  const isLineBased = [".csv", ".xls", ".xlsx", ".jsonl", ".log", ".tsv"].includes(ext)
  switch (ext) {
    case ".rtf": {
      const { parseRtfText } = await import("./rtf-text")
      content = parseRtfText(buffer, checkCancelled)
      textSource.firstAuthorOffset = content.search(/\S/u)
      passages?.write(content)
      break
    }
    case ".xlsb": {
      const { parseBinaryWorkbook } = await import("./binary-workbook")
      // Native Node ESM exposes SSF only on SheetJS's CommonJS default.
      const XLSX = legacy?.table ? await import("xlsx").then(m => m.default ?? m) : undefined
      const cells = observer?.desktopIndex ? passages : undefined
      content = parseBinaryWorkbook(buffer, checkCancelled, legacy?.chargeEntry,
        (title, values, hidden, date1904) => {
          observer?.visibleSheet?.()
          const table = legacy?.table
          if (!table || !XLSX) return
          table.begin(title, [...hidden].map(c => c + 1))
          for (const [address, cell] of values) {
            let display: string | undefined
            if (typeof cell === "string") display = cell
            else if ("error" in cell) {
              if ([0, 7, 15, 23, 29, 36, 42, 43].includes(cell.error))
                display = XLSX.utils.format_cell({ t: "e", v: cell.error })
            } else {
              // Use only known built-in formats. Never evaluate workbook code.
              const z = XLSX.SSF.get_table()[cell.format]
              if (typeof z === "string") {
                try {
                  display = XLSX.SSF.format(z, Number(cell.raw), { date1904 })
                } catch {
                  // A display value we cannot verify invalidates this sheet's statistics.
                }
              }
            }
            table.cell(Math.floor(address / 16384) + 1, (address % 16384) + 1, display)
          }
        }, cells && ((value, location) => cells.row(value, location)))
      textSource.firstAuthorOffset = content.indexOf("\t") + 1
      if (!cells) passages?.write(content)
      break
    }
    case ".doc":
    case ".ppt": {
      const { parseLegacyOffice } = await import("./legacy-office")
      content = parseLegacyOffice(buffer, ext, checkCancelled)
      const first = content.search(/\S/u)
      if (first < 0) throw new Error("没有可读取的 Office 正文，请另存为新版格式。")
      textSource.firstAuthorOffset = first
      passages?.write(content)
      break
    }
    case ".pdf":
    case ".pptx": {
      if (!pages) throw new Error("仅聊天附件可读取分页文档")
      try {
        if (ext === ".pdf") {
          const { parsePdf } = await import("./pdf-attachment")
          await parsePdf(buffer, pages, legacy?.countPages)
        } else {
          const { parsePptx } = await import("./pptx-attachment")
          if (buffer.length < 4 || buffer.readUInt32LE(0) !== 0x04034b50) throw new UnreadableDocument()
          // Keep document positions continuous without indexing hidden slide content
          // or adding a synthetic header to the visible preview.
          const boundaries = {
            countPages: legacy?.countPages,
            skippedPage: legacy?.countPages
              ? (index: number) => passages?.page(index, "张幻灯片")
              : undefined
          }
          if (deferred) {
            const slides = openOfficeArchive(buffer, true)
            const entries = slides.getEntries()
            checkOfficeDirectory(buffer, entries)
            if (!legacy.chargeEntry) {
              const error = sizeError(entries.filter(entry => !entry.entryName.startsWith("ppt/media/")))
              if (error) throw new Error(error)
            }
            await parsePptx(slides, pages, entry => {
              legacy.chargeEntry?.(entry.header.size, entry.entryName.startsWith("ppt/media/"))
              return checkedOfficeData(entry, buffer)
            }, boundaries)
          } else {
            await parsePptx(assertBoundedOfficeArchive(buffer, true), pages, undefined, boundaries)
          }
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
      let encoding: string | undefined
      if (buffer[0] === 0xef && buffer[1] === 0xbb && buffer[2] === 0xbf) {
        encoding = "utf8"
      } else if (buffer[0] === 0xff && buffer[1] === 0xfe) {
        encoding = "utf16le"
      } else if (buffer[0] === 0xfe && buffer[1] === 0xff) {
        encoding = "utf16be"
      } else {
        const declared = htmlEncodingDeclaration(buffer.toString("latin1", 0, 4096))
        if (declared && iconv.encodingExists(declared)) encoding = declared
      }
      const source = encoding ? iconv.decode(buffer, encoding) :
        (legacy?.chatFile && decodeDocumentText(buffer, true, true, buffer.length, checkCancelled)) ||
        iconv.decode(buffer, detectEncoding(buffer))
      if (deferred && source.includes("\uFFFD"))
        throw new Error("无法核实 HTML 编码，请另存为 UTF-8 后重新选择。")
      content = extractHtmlText(source, src => {
        const label = images.htmlSource(src)
        // In the desktop text index, omit only parser-generated image labels.
        // Authored text resembling a missing-image notice must stay literal.
        return observer?.desktopIndex && !label.startsWith(figurePrefix) ? "\n" : label
      }, textSource, noteClip, deferred)
      if (!content.trim()) {
        if (deferred || !allowHtmlSource) throw new Error("HTML 缺少静态正文，可用 @文件 分析源码")
        content = source
        textSource.firstAuthorOffset = source.search(/\S/u)
      }
      if (passages) {
        if (observer && (clipped || source.includes("\ufffd"))) throw new Error("无法核实 HTML 正文。")
        if (clipped || source.includes("\ufffd")) unavailable = "HTML 正文被截断或编码异常，无法核对末段。"
        else passages.write(content.replace(new RegExp(figurePrefix + "\\d+;", "g"), observer?.desktopIndex || deferred ? "\n" : ""))
      }
      break
    }
    case ".docx":
      wordDrawingOrder = legacy?.legacyWordOrder || legacy?.legacyEmbeddedBytes ||
        legacy?.legacyImageLimit || page ? undefined : []
      content = await parseDocx(office!, images, textSource, noteClip, passages,
        checkCancelled, wordDrawingOrder, page, selected, !!legacy?.legacyWordOrder,
        page && deferred && legacy?.chargeEntry ? WORD_SINGLE_PNG_PIXELS : undefined)
      break
    case ".xlsx":
    case ".xls":
      {
        // Page reads and legacy direct imports are separate requests. Recheck
        // sheet and anchor visibility even when no excerpt was requested.
        // BIFF8 has no ZIP metadata. Direct chat and @file must still apply
        // the same sheet/row/column filter as the on-demand reader.
        if (legacy?.chatFile && !archive && !page && !passages) passages = new PassageCollector()
        const visibility = (passages || archive) ? checkWorkbook(buffer, archive, checkCancelled) : undefined
        if (!page && !passages && visibility?.some(s =>
          s.hidden || s.rows.length || s.columns.length || s.merges.length || s.uncached.size))
          passages = new PassageCollector()
        const labels = ext === ".xlsx" && archive && visibility
          ? spreadsheetImageLabels(archive, images, visibility, office?.readMedia, office?.mediaSize) : undefined
        content = page ? "" : await parseExcel(office?.bytes ?? buffer, textSource, labels, checkCancelled,
          legacy?.legacySheetLayout, noteClip, passages, notice => { sheetNotice = notice }, observer,
          visibility, legacy?.table)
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

  // The deferred worker verifies every candidate against the separate structure table.
  // A chart or header omission can coexist with valid sheet rows and picture anchors.
  if (observer && images.notice &&
      !(observer.desktopIndex && (legacy?.describeFigure || textSource.firstAuthorOffset !== null)))
    throw new Error("部分图片位置无法核实，请检查原件。")
  // Only parser events carry the nonce. Identical-looking authored text stays literal.
  const anchors: NonNullable<FileAttachment["figureAnchors"]> = []
  let removed = 0
  const author = textSource.firstAuthorOffset
  content = content.replace(new RegExp(`${figurePrefix}(\\d+);`, "g"), (token, digits: string, offset: number) => {
    const index = Number(digits)
    const label = `【图 ${documentFigureNumber(wordDrawingOrder, index)}】`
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
  const wordNotice = !wordDrawingOrder?.some(reason => reason !== null) ? "" : deferred
    ? "部分图片无法显示，原因见原文位置。"
    : `原文 ${wordDrawingOrder.length} 张图，${wordDrawingOrder.length - images.count} 张未读取，位置和原因见预览。`
  const visualNotice = [
    ...(pages?.notices ?? []), sheetNotice,
    // Structured reads report each affected object with its position and reason.
    legacy?.describeFigure ? undefined : wordNotice, images.notice, hasUnmappedImages ? "正文已截断，部分图片没有对应的正文位置。" : undefined
  ].filter(Boolean).join(" ")

  if (onPreview && (truncated || clipped || passages)) {
    const split = anchors.find(anchor => anchor.start < retainLimit && retainLimit < anchor.end)
    const body = truncateContent(content, false, split?.start ?? retainLimit, true)
    onPreview({
      ...(passages ? { excerpt: passages.finish(buffer, unavailable) } : {}),
      content: body.content,
      truncated: body.truncated || clipped || !!pages?.truncated,
      figureAnchors: anchors.filter(anchor => anchor.end <= body.content.length),
      visualNotice: [...(pages?.notices ?? []), sheetNotice, wordNotice, images.notice].filter(Boolean).join(" ") || undefined
    })
  }

  const retainedAuthor = textSource.firstAuthorOffset !== null && textSource.firstAuthorOffset >= 0 &&
    textSource.firstAuthorOffset < finalContent.length ? textSource.firstAuthorOffset : null
  if (!images.count && (images.notice || wordNotice) && retainedAuthor === null &&
      !(deferred && wordNotice))
    throw new Error("文档没有可用正文或图片。" + (wordNotice || images.notice))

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
    ...(legacy?.describeFigure && (pages?.structurePartial || images.structurePartial) ? { structurePartial: true } : {}),
    ...(wordNotice ? { wordDrawingOrder } : {}),
    ...(visualNotice ? { visualNotice } : {})
  }
}

// ---------------------------------------------------------------------------
// Format-specific parsers
// ---------------------------------------------------------------------------

async function parseDocx(
  office: Awaited<ReturnType<typeof prepareOfficeDocument>>,
  images: DocumentImages,
  textSource: NonNullable<FileAttachment["textSource"]>,
  onClip: () => void,
  passages?: PassageCollector,
  checkCancelled?: () => void,
  order?: FileAttachment["wordDrawingOrder"],
  page?: DocumentPreviewPage,
  selected?: Map<number, number>,
  legacy = false,
  pngPixelLimit = 16_000_000
): Promise<string> {
  const { bytes: buffer, archive, drawings } = office
  const mammoth = await import("mammoth")
  const { extractHtmlText } = await import("./html-attachment")
  const events: { mime: string; part: string }[] = []
  // Use the text index's paragraph order. A standalone caption can sit directly
  // above or below an image. Do not carry candidates across intervening paragraphs.
  type Position = Pick<FigureDescription, "location" | "caption" | "captions" | "ambiguous">
  const positions: Position[] = []
  const byNumber = new Map<string, Position>()
  let incompleteCaptions = false
  let preceding = 0
  let above: { heading: string; clipped: boolean } | undefined
  const describeParagraph = (number: number, prefix: string, count: number, beforeImage: string) => {
    if (positions.length + count > MAX_CHAT_IMAGE_REFERENCES)
      throw new Error("Word 正文图片过多，请拆分文档。")
    for (let i = 0; i < count; i++) positions.push({ location: "第 " + number + " 段" })
    // An intervening heading can belong to either adjacent drawing. A line
    // break before a picture also prevents assigning the heading to it alone.
    const sample = prefix.trim()
    const startOfLabel = sample.search(/^[^\S\r\n]*图[^\S\r\n]*\d/mu)
    const current = startOfLabel > 0 ? sample.slice(startOfLabel).trimStart() : sample
    // A standalone heading can precede even the very first drawing. When it
    // also follows another drawing, both are candidates. Preserve uncertainty
    // if a clipped prefix could hide another number.
    const previousLine = count && !beforeImage.trim() ? above : undefined
    const headings = previousLine ? [previousLine.heading, current] : [current]
    const clipped = prefix.length === 160
    above = !count && (clipped || /^图\s*\d/u.test(current)) ? { heading: current, clipped } : undefined
    const targets = count && /[\r\n]/u.test(beforeImage) ? preceding + count : count || preceding
    if ((targets && clipped) || previousLine?.clipped) incompleteCaptions = true
    for (const heading of headings) {
      if (!targets || !/^图\s*\d/u.test(heading)) continue
      const labels = [...heading.matchAll(/图[^\S\r\n]*\d+(?:[^\S\r\n]*[-－–][^\S\r\n]*\d+)*(?!\d|[^\S\r\n]*[-－–.．][^\S\r\n]*\d)/gu)]
      const group = positions.slice(-targets)
      for (const [index, label] of labels.entries()) {
        const key = label[0].replace(/\s+/gu, "").replace(/[－–]/gu, "-")
        const start = label.index + label[0].length
        const end = Math.min(labels[index + 1]?.index ?? heading.length, start + 100)
        const caption = label[0] + heading.slice(start, end).split(/[\r\n]/u, 1)[0].trimEnd()
        for (const item of group) {
          const previous = byNumber.get(key)
          if (previous) previous.ambiguous = true
          if (previous || item.caption || targets > 1) item.ambiguous = true
          if (item.caption) (item.captions ??= [item.caption]).push(caption)
          else item.caption = caption
          byNumber.set(key, item)
        }
      }
    }
    preceding = count
  }
  const doc = await mammoth.convertToHtml({ buffer }, {
    externalFileAccess: false,
    includeEmbeddedStyleMap: false,
    ...(passages ? { transformDocument: (doc: Parameters<PassageCollector["word"]>[0]) =>
      passages.word(doc, checkCancelled, images.describe ? describeParagraph : undefined,
        images.deferredPreview, office.drawingText) } : {}),
    convertImage: mammoth.images.imgElement(async image => {
      checkCancelled?.()
      const part = (await image.readAsBuffer()).toString("utf8")
      const src = String(events.length)
      events.push({ part, mime: image.contentType })
      return { src }
    })
  }).catch(error => {
    throw new Error("无法解析 Word 文档，图片关联或文档结构可能已损坏", { cause: error })
  })
  checkCancelled?.()
  if (events.length !== drawings.length || events.some((event, i) => event.part !== drawings[i]))
    throw new Error("无法解析 Word 文档，图片位置无法核实。")

  if (images.describe && positions.length !== events.length)
    throw new Error("无法解析 Word 文档，图片段落无法核实。")
  if (incompleteCaptions)
    for (const item of positions) if (item.caption) item.ambiguous = true
  const supported = (mime: string) => ["image/png", "image/jpeg", "image/webp"].includes(mime)
  const mismatch = "文档图片清单与原件不一致"
  if (page && selected) {
    const sizes = events.filter(event => supported(event.mime))
      .map(event => archive.getEntry(event.part)?.header.size ?? 0)
    const sources = page.sources ?? images.legacyWordSources(sizes)
    if (sources.length !== page.count || sources.some((index, i) =>
      !Number.isSafeInteger(index) || index < 0 || index >= sizes.length ||
      (i > 0 && sources[i - 1] >= index)) ||
      page.indices.some(i => !Number.isSafeInteger(i) || i < 0 || i >= page.count))
      throw new Error(mismatch)
    selected.clear()
    for (const i of page.indices) selected.set(sources[i], i)
  }

  const labels: string[] = []
  for (const [i, { mime, part }] of events.entries()) {
    if (images.describe) {
      const entry = archive.getEntry(part)
      const format = /^image\/(?:x-)?([a-z0-9]{1,12})$/i.exec(mime)?.[1].toUpperCase() ?? "未知"
      const unavailable = office.drawingText?.has(i)
        ? "EMF 文字已编入所在段落，可用正文工具读取，无法查看画面"
        : !entry || !entry.header.size ? "缺少图片原件"
        : !supported(mime) || /\.(emf|wmf)$/i.test(part) ? format + " 格式不支持"
        : entry.header.size > MAX_ATTACHMENT_IMAGE_BYTES ? "文件过大" : undefined
      images.describe({ ...positions[i], format, ...(unavailable ? { unavailable } : {}),
        ...(office.drawingText?.has(i) ? { indexedText: true } : {}) },
        entry ? part : undefined)
    }
    const before = images.count
    let reason: NonNullable<FileAttachment["wordDrawingOrder"]>[number] = null
    let label: string
    if (order && i >= MAX_CHAT_IMAGE_REFERENCES) {
      label = images.omit("超过客户端图片处理上限")
    } else if (!supported(mime)) {
      const vector = /^image\/(?:x-)?(emf|wmf)$/i.exec(mime)?.[1].toLowerCase() ??
        /\.(emf|wmf)$/i.exec(part)?.[1].toLowerCase()
      reason = vector === "emf" ? "EMF" : vector === "wmf" ? "WMF" : "无法读取"
      label = order && vector ? "" : images.omit("图片格式不支持")
    } else {
      label = await images.addAsync(mime, async () => {
        const entry = archive.getEntry(part)
        if (!entry || /\.(emf|wmf)$/i.test(part)) return images.omit("图片原件无法读取")
        // The candidate has a position, but its declared content cannot be admitted.
        // Leave it compressed. A forged smaller declaration still goes through bounded inflation.
        if (page && entry.header.size > MAX_ATTACHMENT_ARCHIVE_ENTRY_BYTES)
          throw new Error("所选图片解压后超过 32 MiB，无法读取。")
        if (entry.header.size > MAX_ATTACHMENT_IMAGE_BYTES)
          return order ? "文件过大" : images.omit("单张内嵌图片超过 20 MiB")
        const data = office.read(entry)
        if ((order || (page && !legacy)) && mime === "image/png" && data.length >= 24 &&
            data.readUInt32BE(0) === 0x89504e47 &&
            data.readUInt32BE(16) * data.readUInt32BE(20) > pngPixelLimit) {
          if (page && images.deferredPreview) throw new Error("尺寸超限")
          return "尺寸超限"
        }
        return data
      }, true)
    }
    if (order && i < MAX_CHAT_IMAGE_REFERENCES) {
      if (images.count === before) {
        reason ??= label === "尺寸超限" || label === "文件过大" ? label : "无法读取"
        const detail = reason === "尺寸超限" ? "超过 1600 万像素" :
          reason === "文件过大" ? "图片文件超过 20 MiB" : reason
        label = "【原文第 " + (i + 1) + " 张图未读取：" + detail + "】"
      }
      order.push(reason)
    }
    labels.push(label)
  }
  if (page && images.count !== page.indices.length) throw new Error(mismatch)
  if (order && events.length > MAX_CHAT_IMAGE_REFERENCES && order.some(reason => reason !== null))
    throw new Error("Word 正文图片过多，请拆分文档。")
  if (office.headerImage) images.omit("页眉或页脚中的图片")
  if (doc.messages.some(message => /image|blip/i.test(message.message) &&
      !(order && /^Image of type .* is unlikely to display in web browsers/.test(message.message))))
    images.omit("部分 Word 图片原件无法读取")
  const text = extractHtmlText(doc.value, src => labels[Number(src)] ?? images.omit("图片原件无法读取"), textSource, onClip)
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

const modernExcelErrors = new Set([
  "#SPILL!", "#CALC!", "#FIELD!", "#BLOCKED!", "#UNKNOWN!", "#CONNECT!", "#BUSY!"
])

async function parseExcel(buffer: Buffer, textSource: NonNullable<FileAttachment["textSource"]>,
  imageLabels?: ReadonlyMap<string, string[]>, checkCancelled?: () => void,
  legacySheetLayout = false, onClip?: () => void, passages?: PassageCollector,
  onNotice?: (notice: string) => void, observer?: PassageObserver,
  proof?: ReturnType<typeof checkWorkbook>, table?: TableCollector): Promise<string> {
  const XLSX = await import("xlsx")
  // Disabling cellFormula preserves cached values and prevents manufacturing zero
  // for a missing calculation or falling back to the formula expression.
  const workbook = XLSX.read(buffer, { type: "buffer",
    ...(passages ? { cellStyles: true, cellFormula: false, cellHTML: false } : {}) })
  let ordinals: Map<string, number> | undefined
  if (passages) {
    const visibility = prepareWorkbook(workbook, XLSX.utils, passages, checkCancelled, proof)
    ordinals = visibility.ordinals
    onNotice?.(visibility.notice)
    // Verified hidden cells are outside the readable sheet. Preserve strict
    // completeness checks for archived readers, which cannot report omissions.
    const partial = visibility.hidden && !!observer && !observer.desktopIndex
    if (partial) onClip?.()
    if (observer?.desktopIndex && !partial) {
      // prepareWorkbook verified sheet identity and removed uncached values.
      // Visit populated rows only. Never expand a sparse !ref into a rectangle.
      let remaining = 4_000_000
      for (const name of workbook.SheetNames) {
        observer.visibleSheet?.()
        const sheet = workbook.Sheets[name]
        if (table) {
          const expected = proof?.[ordinals.get(name)! - 1]
          const hidden: number[] = []
          sheet["!cols"]?.forEach((col, i) => { if (col?.hidden) hidden.push(i + 1) })
          // A missing formula cache in one tab must not disable the others.
          table.begin(name, hidden, !expected || visibility.missingResults.has(name))
        }
        if (!sheet["!ref"]) continue
        const { s, e } = XLSX.utils.decode_range(sheet["!ref"])
        const rows = new Set<number>()
        // SheetJS has no numeric code for newer cached errors. Preserve only
        // recognized labels after prepareWorkbook removed hidden/merged cells.
        // Keep these sparse additions out of the original CSV passage stream.
        const errors = new Map<number, number[]>()
        for (const key in sheet) {
          if (!Object.hasOwn(sheet, key) || key.startsWith("!")) continue
          const { r, c } = XLSX.utils.decode_cell(key)
          const cell = sheet[key]
          if (cell.t === "e" && (typeof cell.v !== "number" || cell.v === 0xff) &&
              table?.sheets && !table.sheets.at(-1)?.incomplete) {
            if (r < s.r || r > e.r || c < s.c || c > e.c ||
                !modernExcelErrors.has(cell.w)) {
              table.cell(r + 1, c + 1, undefined)
            } else {
              const columns = errors.get(r) ?? []
              columns.push(c)
              errors.set(r, columns)
            }
          }
          if (cell.v == null) continue
          if (r >= s.r && r <= e.r && c >= s.c && c <= e.c) rows.add(r)
          else if (table) table.sheets = undefined
        }
        const oneRow = Object.create(sheet)
        const allRows = errors.size ? new Set([...rows, ...errors.keys()]) : rows
        for (const r of [...allRows].sort((a, b) => a - b)) {
          checkCancelled?.()
          for (const c of errors.get(r) ?? [])
            table?.cell(r + 1, c + 1, sheet[XLSX.utils.encode_cell({ r, c })].w)
          if (!rows.has(r)) continue
          if ((remaining -= e.c - s.c + 1) < 0) throw new Error("工作表索引过大，请拆分工作表")
          const from = XLSX.utils.encode_cell({ r, c: s.c })
          const to = XLSX.utils.encode_cell({ r, c: e.c })
          oneRow["!ref"] = from + ":" + to
          const record = XLSX.utils.sheet_to_csv(oneRow)
          if (firstCellValue(record) < 0) continue
          observer.append(record)
          observer.end(name + " " + oneRow["!ref"], true)
          // Capture the exact display values used by sheet_to_csv after
          // visibility and merge filtering. Do not parse passage delimiters.
          if (table?.sheets) for (let c = s.c; c <= e.c; c++) {
            const cell = sheet[XLSX.utils.encode_cell({ r, c })]
            table.cell(r + 1, c + 1, cell?.v != null ? XLSX.utils.format_cell(cell) : "")
          }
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
