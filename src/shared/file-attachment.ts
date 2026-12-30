import { FILE_PROGRAM_INPUT_MIB } from "./file-program-limits"

export const attachmentMimeTypes: Readonly<Record<string, string>> = {
  ".txt": "text/plain",
  ".md": "text/markdown",
  ".csv": "text/csv",
  ".docx": "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  ".xlsx": "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
  ".xls": "application/vnd.ms-excel",
  ".html": "text/html",
  ".htm": "text/html",
  ".json": "application/json",
  ".jsonl": "application/x-ndjson",
  ".yaml": "application/yaml",
  ".yml": "application/yaml",
  ".xml": "application/xml",
  ".log": "text/plain",
  ".tsv": "text/tab-separated-values"
}

export const attachmentExtensions = Object.keys(attachmentMimeTypes)
export const attachmentFormatLabel = attachmentExtensions.map(ext => ext.slice(1)).join("、")
const supportedAttachmentExtensions = new Set(attachmentExtensions)

export function isSupportedAttachmentExtension(extension: string): boolean {
  return supportedAttachmentExtensions.has(extension.toLowerCase())
}

export const chatImageExtensions = [".png", ".jpg", ".jpeg", ".webp"]
export function isChatImagePath(filePath: string): boolean {
  const filename = filePath.replace(/\\/g, "/").split("/").pop() ?? ""
  return chatImageExtensions.includes(filename.slice(filename.lastIndexOf(".")).toLowerCase())
}

// Only chat import and preview use these aliases. They never authorize original-file transfer.
export function chatOfficeExtension(ext: string) {
  switch (ext) {
    case ".docm": return ".docx"
    case ".xlsm": return ".xlsx"
    case ".pptm":
    case ".ppsx":
    case ".ppsm": return ".pptx"
    default: return ext
  }
}

export function chatDocumentMime(ext: string) {
  const kind = chatOfficeExtension(ext)
  if (kind === ".xlsb") return "application/vnd.ms-excel.sheet.binary.macroEnabled.12"
  if (kind === ".doc") return "application/msword"
  if (kind === ".ppt") return "application/vnd.ms-powerpoint"
  if (kind === ".pdf") return "application/pdf"
  if (kind === ".pptx") return presentationMime
  return attachmentMimeTypes[kind] ?? "text/plain"
}

/** Chat-only readers. Never extend the generic file/preview allowlist with these. */
export function isPagedChatDocument(filename: string): boolean {
  return /\.(?:pdf|pp[ts][xm])$/i.test(filename)
}

export const presentationImageNotice = "幻灯片使用嵌入原图，可能包含裁剪区域之外的内容。"
export const presentationMime = "application/vnd.openxmlformats-officedocument.presentationml.presentation"

/** Legacy Bot receipts can have an opaque original of the same name. */
export function isParsedPagedDocument(file?: FileAttachment) {
  return !!file && isPagedChatDocument(file.filename) &&
    (file.mimeType === "application/pdf" || file.mimeType === presentationMime)
}

export function isVisualDocumentPath(filename: string): boolean {
  return /\.(?:doc[xm]|xls[xm]|html?)$/i.test(filename) || isPagedChatDocument(filename)
}

/** Display-only inspection of an authorized reference. No staged image IDs or file grants. */
export interface WorkspaceMentionInspection {
  deferredDocument?: true
  fileInfoOnly?: true
  filename: string
  mimeType: string
  size: number
  chars: number
  firstAuthorOffset: number | null
  imageCount: number
  endpoint: import("./attachment-delivery").AttachmentEndpoint
}

export interface WorkspaceChatImageRequest {
  existingBytes?: number
  maxLength?: number
  threadId: string
  workspacePath: string
  filePath: string
}

export type ChatImageOwnerRequest = {
  threadId: string
  workspacePath: string | null
  incarnation?: string
} & (
  | { action: "pin"; messageId: string; ids: string[]; previousMessageId?: string }
  | { action: "unpin"; messageId: string }
  | { action: "abandon"; messageId: string; incarnation: string }
  | { action: "discard"; ids: string[] }
)

export interface ChatImageStatusRequest {
  threadId: string
  workspacePath: string | null
  incarnation: string
  messageId: string
}

export type ChatImageSubmissionStatus =
  | "missing" | "pending" | "unknown" | "accepted" | "running" | "awaiting"
  | "succeeded" | "failed" | "rejected" | "cancelled"
export const chatUploadExtensions = [...attachmentExtensions, ...chatImageExtensions]
export const chatUploadLabel = chatUploadExtensions.map(ext => ext.slice(1)).join("、")

export interface SubmittedChatImage {
  layoutVersion?: 2
  id: string
  filename: string
  slot: number
  parentAttachmentId?: string
  figureIndex?: number
  /** Parent document filename for images extracted from a document attachment. */
  group?: string
}

export interface ChatImageRef {
  draftWorkspace?: string
  id: string
  filename: string
  width: number
  height: number
}

export interface DraftAttachmentImage {
  filename: string
  url: string
  /** Parent document filename for images extracted from a document attachment. */
  group?: string
}

export interface DraftChatImageRequest {
  threadId: string
  workspacePath: string | null
  imageId: string
}

/** Client metadata/decoding work guard, independent of model image capabilities. */
export const MAX_CHAT_IMAGE_REFERENCES = 256
export function isWordDrawingOrder(value: unknown): value is NonNullable<FileAttachment["wordDrawingOrder"]> {
  return Array.isArray(value) && value.length > 0 && value.length <= MAX_CHAT_IMAGE_REFERENCES &&
    value.every(reason => [null, "EMF", "WMF", "尺寸超限", "文件过大", "无法读取"].includes(reason))
}

/** Storage and selection use zero-based compact slots. Labels use original body positions. */
export function documentFigureNumber(order: FileAttachment["wordDrawingOrder"], index: number): number {
  if (order) {
    let slot = 0
    for (let n = 0; n < order.length; n++) {
      if (order[n] === null && slot++ === index) return n + 1
    }
  }
  return index + 1
}

export function displayedFigureNumber(
  file: Pick<FileAttachment, "documentFigureNumbers" | "wordDrawingOrder" | "selection" | "selectionLocation">,
  index: number
): number {
  const number = file.documentFigureNumbers?.[index]
  if (number !== undefined) return number
  const slot = file.selectionLocation ? file.selection?.figures[index] : undefined
  return documentFigureNumber(file.wordDrawingOrder, slot === undefined ? index : slot - 1)
}

// Source bytes, extracted image bytes and the final model request have separate budgets.
const MIB = 1024 * 1024
export const MAX_ATTACHMENT_DOCUMENT_BYTES = 50 * MIB
export const MAX_ATTACHMENT_IMAGE_BYTES = 20 * MIB
export const MAX_ATTACHMENT_EMBEDDED_BYTES = 24 * MIB
export const MAX_ATTACHMENT_TOTAL_BYTES = 100 * MIB
export const MAX_REQUIREMENT_DRAFT_BYTES = 5 * MIB
// Design canvas requests embed the references directly, outside the chat job pipeline.
export const MAX_DESIGN_FILE_BYTES = 5 * MIB
export const MAX_DESIGN_PICKER_FILES = 3
export const MAX_DESIGN_ATTACHMENT_CHARS = 24_000
export const DEFAULT_ATTACHMENT_TOTAL_CHARS = 24_000
export const MAX_ATTACHMENT_TOTAL_CHARS = 96_000

export function attachmentFileByteLimit(filename: string) {
  return isChatImagePath(filename) ? MAX_ATTACHMENT_IMAGE_BYTES : MAX_ATTACHMENT_DOCUMENT_BYTES
}

const largeFileHint = `。普通附件每批最多 ${MAX_ATTACHMENT_TOTAL_BYTES / MIB} MiB；如聊天提供“文件编程”，可在那里另选原件，每批最多 ${FILE_PROGRAM_INPUT_MIB} MiB。`
export const attachmentTotalLimitMessage = `附件原始大小合计超限` + largeFileHint

export function attachmentFileLimitError(filename: string, size: number): string | undefined {
  if (!Number.isSafeInteger(size) || size < 0) return "附件大小无效"
  const limit = attachmentFileByteLimit(filename)
  if (size > limit)
    return (isChatImagePath(filename) ? "单张图片" : "单个文档") + "不能超过 " + limit / MIB + " MiB" + largeFileHint
  return undefined
}

/** Client attachment work guard; model admission uses the actual request budget. */
export const MAX_ATTACHMENT_PICKER_FILES = 256
export const MAX_ATTACHMENT_FILE_NAME_LENGTH = 512
export const MAX_REQUIREMENT_BACKGROUND_FILE_BYTES = 10 * 1024 * 1024
export const MAX_REQUIREMENT_BACKGROUND_FILES = 10
export const MAX_REQUIREMENT_BACKGROUND_URLS = 10
export const REQUIREMENT_BACKGROUND_FILE_ACCEPT =
  ".docx,.md,.txt,.html,.htm,.avif,.bmp,.gif,.heic,.heif,.jpg,.jpeg,.png,.svg,.webp"

export function isSupportedRequirementBackgroundFileName(fileName: string): boolean {
  return /\.(?:docx|md|txt|html?|avif|bmp|gif|heic|heif|jpe?g|png|svg|webp)$/i.test(fileName.trim())
}

export interface SelectedAttachmentFileGrant {
  filePath: string
  grant: string
}

export interface AttachmentFileSelectionResult {
  canceled: boolean
  files: SelectedAttachmentFileGrant[]
  error?: string
}

export interface AttachmentGrantParseRequest {
  threadId?: string
  workspacePath?: string | null
  grant: string
  filePath: string
  maxLength?: number
}

export interface AttachmentBytesParseRequest {
  threadId?: string
  workspacePath?: string | null
  fileName: string
  bytes: ArrayBuffer
  maxLength?: number
}

export type AttachmentPickerKind = "all" | "document" | "image"

export interface SelectedDocumentGrantParseRequest extends SelectedAttachmentFileGrant {
  maxLength?: number
}

export function skippedDocumentImagesNotice(attachment: FileAttachment): string | undefined {
  // These design and requirement inputs consume text only, unlike chat originals.
  return attachment.embeddedImageCount ? "此处只使用文档文字。" : undefined
}

export interface SelectedImageGrantParseRequest {
  grant: string
  filePath: string
}

export interface ParsedInlineImage {
  filename: string
  base64: string
  mimeType: "image/webp"
  previewUrl: string
  width: number
  height: number
  size: number
}

/** Do not allow a file to reverse the surrounding text. Keep the source name
 * unchanged for local lookup, signed receipts and legacy transcript replay. */
export function readableAttachmentName(name: string) {
  return name.replace(/[\u061c\u200e\u200f\u202a-\u202e\u2066-\u2069]/gu, "") || "未命名文件"
}

export function attachmentLabelName(file: FileAttachment) {
  return file.botDocumentVersion === 2 || file.onDemand || file.deferredDelivery || file.deferredDocument
    ? readableAttachmentName(file.filename) : file.filename
}

export function attachmentDisplayName(file: FileAttachment): string {
  const name = attachmentLabelName(file)
  return file.fileInfoOnly ? "仅文件信息 · " + name : name
}

export function fileInfoDescription(size: number): string {
  return "仅文件信息（" + size + " 字节），未提取正文。"
}

/** Text extraction plus the retained original file identity. */
export interface FileAttachment {
  /** Issued at import and covered by the original proof. */
  selectionEntry?: import("./attachment-selection").AttachmentSelection["entry"]
  /** A clipped preview of a complete image-only parse. Signed on ordinary drafts. */
  draftImageOnly?: true
  /** Signed draft only. The original remains in the main process until an authorized read. */
  deferredDocument?: true
  /** Final signed, tool-only receipt. Never a draft or a grant by itself. */
  onDemand?: true
  /** Final allocation under this login and project. Not a grant to read the original. */
  deferredDelivery?: string
  /** V2 standalone images created under the on-demand policy. No access rights. */
  askOnEmpty?: true
  deferredRoute?: string
  /** Bot snapshot parser policy, stored with and covered by the picker receipt. */
  botDocumentVersion?: 1 | 2
  /** Host-only digest of the restricted Bot image snapshot. */
  botSelectionDigest?: string
  /** Eligible private Bot snapshot. Reading also requires an admitted inline selection. */
  botInlineReader?: string
  /** Editable on the draft only. Bound to the final delivery proof after projection. */
  selection?: import("./attachment-selection").AttachmentSelection
  selectionLocation?: string
  /** Parser-owned candidate. Only the main process can issue a new delivery projection. */
  fairText?: true
  /** Temporary lookup key for an ordinary draft, never a filesystem grant. */
  draftTextToken?: string
  /** One final desktop allocation. Bound by sourceSeal, never a file read grant. */
  previewTextKey?: string
  /** Opaque import identity, bound to the host signature. Never a path or a read grant. */
  previewOrigin?: string
  /** Ties this signed projection to one main-process original, including identical prefixes. */
  inlineKey?: string
  /** Informational only. The main process checks the live ticket and parser proof. */
  inlineAvailable?: true
  /** D2 chat receipt. Generated descriptions never establish authored content or a tool grant. */
  fileInfoOnly?: true
  /** Local selection identity, independent of display name and retained bytes. */
  attachmentId?: string
  /** Main-process Design attachment store scope. Never a filesystem path or grant. */
  attachmentScope?: "design" | "design-draft"
  image?: ChatImageRef
  embeddedImages?: ChatImageRef[]
  embeddedImageCount?: number
  /** Word body order. Null entries are readable, other entries explain a gap. */
  wordDrawingOrder?: Array<null | "EMF" | "WMF" | "尺寸超限" | "文件过大" | "无法读取">
  /** Original body positions of a projected subset, in display order. */
  documentFigureNumbers?: number[]
  /** Source ordinals in the immutable Bot original, recorded by the main-process parser. */
  embeddedImageSources?: number[]
  /** UTF-16 ranges of parser-generated figure labels in content. */
  figureAnchors?: Array<{ index: number; start: number; end: number }>
  /** Signed [figure index, UTF-16 offset] pairs after desktop text-only delivery strips figure labels. */
  previewFigureOffsets?: [number, number][]
  /** Normalized byte lengths measured by the decoder for this retained Bot original. */
  previewImageBytes?: (number | null)[]
  /** First non-whitespace author character in the parser output. Null means only generated content survived. */
  textSource?: { firstAuthorOffset: number | null }
  /** An immutable Bot receipt written before length-delimited attachment text. */
  legacyBotEnvelope?: true
  /** Opaque desktop proof binding parser evidence and figure order to the selected thread. */
  sourceSeal?: string
  visualNotice?: string
  /** Bot picker receipt; ordinary attachments and message text cannot mint this identity. */
  botInputId?: string
  /** A linked ordinary draft retained the extracted text without an original file version. */
  originalUnavailable?: true
  filename: string
  filePath: string
  content: string
  mimeType: string
  size: number
  truncated: boolean
}

export function attachmentImages(file: FileAttachment): readonly ChatImageRef[] {
  return file.image ? [file.image] : file.embeddedImages ?? []
}

export function submittedAttachmentImages(files: readonly FileAttachment[]): SubmittedChatImage[] {
  return files.flatMap(file => {
    const group = file.embeddedImages?.length ? file.filename : undefined
    // The first staged figure uniquely identifies this selection across queue and reload.
    return attachmentImages(file).map(({ id, filename }, figureIndex) => ({ id, filename, group,
      ...(group ? { parentAttachmentId: file.embeddedImages![0].id, figureIndex } : {})
    }))
  }).map((image, slot) => ({ ...image, slot }))
}

/** A pure visual turn already has a payload; the UI must preserve the user's empty text. */
export function attachmentFallbackText(files: readonly FileAttachment[]): string {
  const hasDocument = files.some(file => !file.fileInfoOnly && !file.image &&
    !(file.botInputId && ["image/png", "image/jpeg", "image/webp"].includes(file.mimeType)))
  return hasDocument ? "请分析以下文件内容。" : ""
}

/** Check the entire selection before allocating its ArrayBuffers. */
export function attachmentSourceBudgetError(files: readonly { size: number }[], existingBytes = 0): string | undefined {
  if (!Number.isSafeInteger(existingBytes) || existingBytes < 0) return "附件大小无效"
  let total = existingBytes
  if (total > MAX_ATTACHMENT_TOTAL_BYTES) return attachmentTotalLimitMessage
  for (const file of files) {
    if (!Number.isSafeInteger(file.size) || file.size < 0) return "附件大小无效"
    total += file.size
    if (total > MAX_ATTACHMENT_TOTAL_BYTES) return attachmentTotalLimitMessage
  }
  return undefined
}
