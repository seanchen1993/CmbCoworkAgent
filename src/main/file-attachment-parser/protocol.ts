import type { DraftDocumentSnapshot } from "../../shared/file-jobs"
import { MAX_FIGURES } from "../paged-document"
import type { ParsedDocument } from "../file-parser"
import type { DocumentPreviewPage } from "../document-attachment-images"
import {
  MAX_ATTACHMENT_EMBEDDED_BYTES, MAX_ATTACHMENT_IMAGE_BYTES, MAX_ATTACHMENT_TOTAL_CHARS,
  MAX_CHAT_IMAGE_REFERENCES, isParsedPagedDocument, type FileAttachment
} from "../../shared/file-attachment"

/** Local reader safety ceiling, independent of the model context and delivery limits. */
export const MAX_DRAFT_PREVIEW_CHARS = 1024 * 1024
export type DraftPreviewText = Omit<DraftDocumentSnapshot, "pdf">
export type CaptureDraftPreview = (preview: DraftPreviewText, pdf?: ArrayBuffer) => void
export function boundedDraftPreview(preview: DraftPreviewText) {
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
}

/** Rebuild the admitted representation before comparing it to an unmodified old receipt. */
export function legacyDocumentOptions(file?: FileAttachment): LegacyDocumentOptions {
  if (!file) return {}
  const options: LegacyDocumentOptions = {}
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

/** Called only after validating the stored Bot snapshot's digest. */
export function botFigureRead(file: FileAttachment | undefined, count: number) {
  if (!isParsedPagedDocument(file)) return { options: legacyDocumentOptions(file) }
  const sources = file?.embeddedImageSources
  if (!sources || sources.length !== count || sources.some((index, i) =>
    !Number.isSafeInteger(index) || index < 0 || index >= MAX_FIGURES || (i > 0 && sources[i - 1] >= index)))
    throw new Error("文档图片清单与原件不一致")
  return {
    options: { chatFile: true as const },
    page: { indices: sources.map((_, i) => i), count, sources }
  }
}

export type FileAttachmentParserSource = LegacyDocumentOptions & {
  kind: "bytes"
  fileName: string
  bytes: ArrayBuffer
  chatFile?: true
  fairText?: true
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
