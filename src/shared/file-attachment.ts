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

export function isVisualDocumentPath(filename: string): boolean {
  return /\.(?:docx|xlsx|html?)$/i.test(filename)
}

export interface WorkspaceChatImageRequest {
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
  id: string
  filename: string
  slot: number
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
}

export interface DraftChatImageRequest {
  threadId: string
  workspacePath: string | null
  imageId: string
}

export const MAX_CHAT_IMAGES = 3
export const MAX_ATTACHMENT_FILE_BYTES = 5 * 1024 * 1024
export const MAX_ATTACHMENT_TOTAL_CHARS = 24_000
export const MAX_ATTACHMENT_PICKER_FILES = 3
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
  return [
    attachment.embeddedImageCount ? "已附加正文，文档内嵌图片已跳过" : undefined,
    attachment.visualNotice
  ].filter(Boolean).join("。") || undefined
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

/** Text extraction plus the retained original file's identity. */
export interface FileAttachment {
  image?: ChatImageRef
  embeddedImages?: ChatImageRef[]
  embeddedImageCount?: number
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
  return files.flatMap(file => attachmentImages(file))
    .map(({ id, filename }, slot) => ({ id, filename, slot }))
}

/** A pure visual turn already has a payload; the UI must preserve the user's empty text. */
export function attachmentFallbackText(files: readonly FileAttachment[]): string {
  const hasDocument = files.some(file => !file.image &&
    !(file.botInputId && ["image/png", "image/jpeg", "image/webp"].includes(file.mimeType)))
  return hasDocument ? "请分析以下文件内容。" : ""
}
