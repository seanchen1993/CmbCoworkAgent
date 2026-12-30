import type { DraftDocumentSnapshot, DraftExcerpt } from "../../shared/file-jobs"
import { MAX_PASSAGE_CHARS } from "./excerpts"
import { boundedSearchIndex } from "../draft-search"
import { workbookBytes } from "../../shared/sheet-range"
import { MAX_FIGURES } from "../paged-document"
import type { ParsedDocument } from "../file-parser"
import type { DocumentPreviewPage } from "../document-attachment-images"
import {
  MAX_ATTACHMENT_EMBEDDED_BYTES, MAX_ATTACHMENT_IMAGE_BYTES, MAX_ATTACHMENT_TOTAL_CHARS,
  MAX_CHAT_IMAGE_REFERENCES, isParsedPagedDocument, type FileAttachment
} from "../../shared/file-attachment"

/** Local reader safety ceiling, independent of the model context and delivery limits. */
export const MAX_DRAFT_PREVIEW_CHARS = 1024 * 1024
export type DraftPreviewText = Omit<DraftDocumentSnapshot, "pdf"> & { excerpt?: DraftExcerpt }
export type CaptureDraftPreview = (preview: DraftPreviewText, pdf?: ArrayBuffer) => void
export function boundedDraftPreview(preview: DraftPreviewText) {
  const excerpt = preview.excerpt
  if (excerpt && (excerpt.parserVersion !== 1 || !/^[a-f0-9]{64}$/.test(excerpt.sha256) ||
      (excerpt.unavailable?.length ?? 0) > 256 ||
      (excerpt.search && !boundedSearchIndex(excerpt.search)) ||
      (excerpt.workbook && !Number.isFinite(workbookBytes(excerpt.workbook))) ||
      [excerpt.head, excerpt.tail].some(part => part && (
        typeof part.text !== "string" || part.text.length > MAX_PASSAGE_CHARS ||
        typeof part.location !== "string" || part.location.length > 128)))) return false
  return typeof preview.content === "string" && preview.content.length <= MAX_DRAFT_PREVIEW_CHARS &&
    (preview.figureAnchors?.length ?? 0) <= MAX_CHAT_IMAGE_REFERENCES &&
    (preview.visualNotice?.length ?? 0) <= 8192
}

export const FILE_ATTACHMENT_PARSE_CANCELLED = "FILE_ATTACHMENT_PARSE_CANCELLED"
export const FILE_ATTACHMENT_PARSE_TIMEOUT = "FILE_ATTACHMENT_PARSE_TIMEOUT"
export const FILE_ATTACHMENT_PARSE_TIMEOUT_MS = 15_000
// Every UTF-16 unit can expand to six bytes in JSON. Reserve 64 KiB for labels and anchors.
export const FILE_ATTACHMENT_PARSE_MAX_RESPONSE_BYTES = 6 * MAX_ATTACHMENT_TOTAL_CHARS + 64 * 1024

export function isBoundedParseResponse(attachment: ParsedDocument): boolean {
  const { documentImages = [], ...metadata } = attachment
  return attachment.content.length <= MAX_ATTACHMENT_TOTAL_CHARS &&
    Buffer.byteLength(JSON.stringify(metadata), "utf8") <= FILE_ATTACHMENT_PARSE_MAX_RESPONSE_BYTES &&
    documentImages.length <= MAX_CHAT_IMAGE_REFERENCES &&
    documentImages.every(image => image.bytes instanceof ArrayBuffer &&
      image.bytes.byteLength > 0 && image.bytes.byteLength <= MAX_ATTACHMENT_IMAGE_BYTES) &&
    documentImages.reduce((total, image) => total + image.bytes.byteLength, 0) <= MAX_ATTACHMENT_EMBEDDED_BYTES
}

export interface LegacyDocumentOptions {
  legacyImageLimit?: 3
  legacyEmbeddedBytes?: true
  legacySheetLayout?: true
  legacyWordOrder?: true
}

/** Rebuild the admitted representation before comparing it to an unmodified old receipt. */
export function legacyDocumentOptions(file?: FileAttachment): LegacyDocumentOptions {
  if (!file) return {}
  const options: LegacyDocumentOptions = {}
  if (/\.doc[xm]$/i.test(file.filename) && !file.wordDrawingOrder) options.legacyWordOrder = true
  // A pre-D1 receipt may already have source ordinals but still omit figures above 5 MiB.
  if (file.visualNotice?.startsWith("部分文档视觉内容未读取：") &&
      file.visualNotice.includes("内嵌图片合计超过上限")) options.legacyEmbeddedBytes = true
  if (file.embeddedImageSources) return options
  const count = file.embeddedImageCount ?? file.embeddedImages?.length
  if (count === 3 && file.visualNotice?.startsWith("部分文档视觉内容未读取：") &&
      file.visualNotice.includes("超过图片数量上限")) options.legacyImageLimit = 3
  if (!file.textSource && /\.xlsx$/i.test(file.filename)) options.legacySheetLayout = true
  return options
}

/** Reproduce the stored Bot import policy, independent of today's rollout switches.
 * Early selection receipts already bind selectionEntry in their hash. Older fairText
 * receipts alone do not imply the filtered workbook layout. */
export function botDocumentOptions(file?: FileAttachment) {
  if (file?.botDocumentVersion === 2 && file.fairText &&
      ["bot-private", "bot-group", "bot-new"].includes(file.selectionEntry ?? "") &&
      (file.deferredDocument || file.selection?.entry === file.selectionEntry)) {
    return { chatFile: true, fairText: true, deferredPreview: true,
      ...(/\.xls[xm]?$/i.test(file.filename) ? { localExcerpt: true as const } : {})
    } as const
  }
  if (file?.botDocumentVersion === undefined && file?.selectionEntry === undefined && !file?.selection)
    return isParsedPagedDocument(file) ? { chatFile: true as const } : legacyDocumentOptions(file)
  if ((file?.botDocumentVersion !== undefined && file.botDocumentVersion !== 1) ||
      !file?.fairText || !["bot-private", "bot-group", "bot-new"].includes(file.selectionEntry ?? ""))
    throw new Error("无法核实文档解析版本，请重新选择")
  return { chatFile: true, fairText: true, localExcerpt: true,
    ...(/\.doc[xm]$/i.test(file.filename) && !file.wordDrawingOrder ? { legacyWordOrder: true as const } : {})
  } as const
}

/** Called only after validating the stored Bot snapshot's digest. */
export function botFigureRead(file: FileAttachment | undefined, count: number) {
  const options = botDocumentOptions(file)
  const paged = isParsedPagedDocument(file)
  if (!paged && file?.botDocumentVersion !== 2 && !("localExcerpt" in options)) return { options }
  const sources = file?.embeddedImageSources
  if (!sources || sources.length !== count || sources.some((index, i) =>
    !Number.isSafeInteger(index) || index < 0 || (paged && index >= MAX_FIGURES) ||
    (i > 0 && sources[i - 1] >= index)))
    throw new Error("文档图片清单与原件不一致")
  if (file?.botDocumentVersion === 2) {
    const numbers = file.documentFigureNumbers, selected = file.selection?.figures
    if (selected?.length !== count || numbers?.length !== count || sources.some((index, i) =>
      index >= MAX_CHAT_IMAGE_REFERENCES || index + 1 !== selected[i] ||
      !Number.isSafeInteger(numbers[i]) || numbers[i] < index + 1 ||
      numbers[i] > MAX_CHAT_IMAGE_REFERENCES || (i > 0 && numbers[i] <= numbers[i - 1])))
      throw new Error("文档图片清单与原件不一致")
  }
  return {
    options,
    page: { indices: sources.map((_, i) => i), count, sources }
  }
}

export type FileAttachmentParserSource = LegacyDocumentOptions & {
  kind: "bytes"
  fileName: string
  bytes: ArrayBuffer
  chatFile?: true
  fairText?: true
  localExcerpt?: true
  /** Internal preview only. A manifest records candidates without reading their pixels. */
  deferredPreview?: true
  allowHtmlSource?: true
}

export interface FileAttachmentParserRequest {
  type: "parse"
  requestId: number
  source: FileAttachmentParserSource
  maxLength?: number
  includeImageBytes?: boolean | DocumentPreviewPage
  capturePreview?: boolean
  cancellationBuffer: SharedArrayBuffer
}

export interface FileAttachmentParserShutdownRequest {
  type: "shutdown"
}

export type FileAttachmentParserWorkerRequest =
  | FileAttachmentParserRequest
  | FileAttachmentParserShutdownRequest

export interface FileAttachmentParserSuccess {
  type: "parse-result"
  requestId: number
  ok: true
  attachment: ParsedDocument
  preview?: DraftPreviewText
  pdf?: ArrayBuffer
}

export interface FileAttachmentParserFailure {
  type: "parse-result"
  requestId: number
  ok: false
  error: { code: string; message: string; stack?: string }
}

export interface FileAttachmentParserShutdownComplete {
  type: "shutdown-complete"
}

export type FileAttachmentParserWorkerResponse =
  | FileAttachmentParserSuccess
  | FileAttachmentParserFailure
  | FileAttachmentParserShutdownComplete
