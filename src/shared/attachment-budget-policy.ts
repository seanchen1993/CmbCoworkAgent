import {
  MAX_ATTACHMENT_DOCUMENT_BYTES,
  MAX_ATTACHMENT_IMAGE_BYTES,
  MAX_ATTACHMENT_PICKER_FILES,
  MAX_ATTACHMENT_TOTAL_BYTES,
  MAX_ATTACHMENT_TOTAL_CHARS,
  MAX_CHAT_IMAGE_REFERENCES,
  type FileAttachment
} from "./file-attachment"

/** The single ordinary-attachment budget shared by Chat and Design. */
export interface AttachmentBudgetPolicy {
  maxFiles: number
  maxDocumentBytes: number
  maxImageBytes: number
  maxTotalBytes: number
  maxTextChars: number
  maxImageRefs: number
}

export const DEFAULT_ATTACHMENT_BUDGET_POLICY: Readonly<AttachmentBudgetPolicy> = {
  maxFiles: MAX_ATTACHMENT_PICKER_FILES,
  maxDocumentBytes: MAX_ATTACHMENT_DOCUMENT_BYTES,
  maxImageBytes: MAX_ATTACHMENT_IMAGE_BYTES,
  maxTotalBytes: MAX_ATTACHMENT_TOTAL_BYTES,
  maxTextChars: MAX_ATTACHMENT_TOTAL_CHARS,
  maxImageRefs: MAX_CHAT_IMAGE_REFERENCES
}

export function attachmentBudgetForFiles(
  files: readonly FileAttachment[],
  policy: AttachmentBudgetPolicy = DEFAULT_ATTACHMENT_BUDGET_POLICY
) {
  return {
    count: files.length,
    bytes: files.reduce((sum, file) => sum + Math.max(0, file.size), 0),
    chars: files.reduce((sum, file) => sum + file.content.length, 0),
    images: files.reduce((sum, file) => sum + (file.image ? 1 : file.embeddedImages?.length ?? 0), 0),
    policy
  }
}
