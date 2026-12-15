import { attachmentMimeTypes, isChatImagePath, MAX_ATTACHMENT_PICKER_FILES, MAX_ATTACHMENT_TOTAL_CHARS, isVisualDocumentPath, type FileAttachment } from "../file-attachment"
import { BotError } from "./contracts"

/** Inline draft text only. No path, ID, image, tool grant or original-file capability. */
export interface BotAttachmentExcerpt {
  position: number
  filename: string
  mimeType: string
  size: number
  truncated: boolean
  content: string
  fileInfoOnly?: true
  literalXml?: true
}

export function botDraftExcerpts(files: readonly FileAttachment[]): { excerpts?: BotAttachmentExcerpt[] } {
  const excerpts = files.flatMap((file, i) => file.originalUnavailable && !file.botInputId
    ? [{ position: i + 1, filename: file.filename, mimeType: file.mimeType, size: file.size,
        truncated: file.truncated, content: file.content,
        ...(file.fileInfoOnly ? { fileInfoOnly: true as const } : {}),
        ...(file.textSource && !file.legacyBotEnvelope && /<\/attachment>/i.test(file.content) ? { literalXml: true as const } : {}) }]
    : [])
  return excerpts.length ? { excerpts } : {}
}

export function parseBotExcerpts(value: unknown): { excerpts?: BotAttachmentExcerpt[] } {
  if (value === undefined) return {}
  const invalid = () => new BotError("INVALID_INPUT", "仅正文附件摘要无效，请核对草稿")
  if (!Array.isArray(value) || !value.length || value.length > MAX_ATTACHMENT_PICKER_FILES) throw invalid()
  let previous = 0, chars = 0
  const excerpts = value.map(item => {
    if (!item || typeof item !== "object" || Array.isArray(item) || Object.keys(item).some(key =>
      !["position", "filename", "mimeType", "size", "truncated", "content", "literalXml", "fileInfoOnly"].includes(key)) ||
      !Number.isSafeInteger(item.position) || item.position <= previous || item.position > MAX_ATTACHMENT_PICKER_FILES ||
      typeof item.filename !== "string" || !item.filename.trim() || item.filename.length > 1024 || /[\\/\0\r\n]/.test(item.filename) ||
      typeof item.mimeType !== "string" || !/^[\w.+-]+\/[\w.+-]+$/.test(item.mimeType) || /^image\//i.test(item.mimeType) ||
      isChatImagePath(item.filename) ||
      (item.fileInfoOnly !== undefined && (item.fileInfoOnly !== true || item.content !== "" ||
        item.mimeType !== "application/octet-stream" || item.literalXml || item.truncated)) ||
      typeof item.content !== "string" || item.content.includes("\0") || !Number.isSafeInteger(item.size) || item.size < 0 ||
      typeof item.truncated !== "boolean" || (item.literalXml !== undefined && item.literalXml !== true)) throw invalid()
    previous = item.position
    chars += item.content.length
    if (chars > MAX_ATTACHMENT_TOTAL_CHARS) throw invalid()
    return { position: item.position, filename: item.filename, mimeType: item.mimeType, size: item.size,
      ...(item.fileInfoOnly ? { fileInfoOnly: true as const } : {}),
      content: item.content, truncated: item.truncated, ...(item.literalXml ? { literalXml: true as const } : {}) }
  })
  return { excerpts }
}

export function excerptFile(excerpt: BotAttachmentExcerpt): FileAttachment {
  // Visual document headings and generated captions have no independently recoverable provenance here.
  const extension = excerpt.filename.slice(excerpt.filename.lastIndexOf(".")).toLowerCase()
  const plain = (attachmentMimeTypes[extension] === excerpt.mimeType || (!attachmentMimeTypes[extension] && excerpt.mimeType === "text/plain")) && !isVisualDocumentPath(excerpt.filename) && extension !== ".xls"
  const offset = plain ? excerpt.content.search(/\S/) : -1
  return { ...(excerpt.fileInfoOnly ? { fileInfoOnly: true as const } : {}), filename: excerpt.filename, mimeType: excerpt.mimeType, size: excerpt.size, content: excerpt.content,
    truncated: excerpt.truncated, filePath: "", originalUnavailable: true, legacyBotEnvelope: !excerpt.literalXml || undefined,
    textSource: { firstAuthorOffset: offset < 0 ? null : offset } }
}

export function withBotExcerpts(files: FileAttachment[], excerpts?: readonly BotAttachmentExcerpt[]) {
  if (!excerpts?.length) return files
  const ordered = [...files]
  for (const excerpt of excerpts) {
    if (excerpt.position > ordered.length + 1 || ordered.length >= MAX_ATTACHMENT_PICKER_FILES)
      throw new BotError("INVALID_INPUT", "附件摘要位置与原提交不一致")
    ordered.splice(excerpt.position - 1, 0, excerptFile(excerpt))
  }
  return ordered
}
