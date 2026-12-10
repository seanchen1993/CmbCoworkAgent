import type { AttachmentDeliveryScope } from "./attachment-delivery"
import {
  attachmentSourceBudgetError,
  isChatImagePath,
  isVisualDocumentPath,
  MAX_ATTACHMENT_FILE_BYTES,
  MAX_ATTACHMENT_PICKER_FILES,
  MAX_ATTACHMENT_TOTAL_CHARS,
  MAX_CHAT_IMAGE_REFERENCES,
  type FileAttachment
} from "./file-attachment"

export interface OrdinaryAttachmentInputs {
  files: FileAttachment[]
  userText: string
  allowTextOnly: boolean
}

export interface AttachmentPreflightRequest extends OrdinaryAttachmentInputs {
  threadId: string
  workspacePath: string | null
  modelId?: string
  messageId?: string
}

export type AttachmentPreflightResult = AttachmentDeliveryScope & {
  textAttachmentBlocks?: string
  fileSummaries?: import("./attachment-delivery").AttachmentFileSummary[]
}

export function validateOrdinaryAttachmentInputs(request: OrdinaryAttachmentInputs) {
  if (
    !request ||
    !Array.isArray(request.files) ||
    !request.files.length ||
    request.files.length > MAX_ATTACHMENT_PICKER_FILES ||
    typeof request.userText !== "string" ||
    typeof request.allowTextOnly !== "boolean"
  )
    throw new Error("附件来源或投递范围已变更，请重新选择附件")
  let chars = 0,
    figures = 0
  for (const file of request.files) {
    if (
      !file ||
      typeof file.content !== "string" ||
      typeof file.filename !== "string" ||
      !file.filename ||
      file.filename.length > 512 ||
      typeof file.mimeType !== "string" ||
      typeof file.truncated !== "boolean" ||
      typeof file.filePath !== "string" ||
      file.filePath.length > 32768 ||
      file.size > MAX_ATTACHMENT_FILE_BYTES ||
      (file.sourceSeal !== undefined &&
        (typeof file.sourceSeal !== "string" || !/^[a-f0-9]{64}$/.test(file.sourceSeal))) ||
      file.botInputId ||
      (file.image &&
        (file.embeddedImages?.length || file.content || !isChatImagePath(file.filename))) ||
      (file.embeddedImages !== undefined &&
        (!Array.isArray(file.embeddedImages) || !isVisualDocumentPath(file.filename))) ||
      (file.embeddedImageCount !== undefined &&
        file.embeddedImageCount !== (file.embeddedImages?.length ?? 0))
    )
      throw new Error("附件来源或投递范围已变更，请重新选择附件")
    chars += file.content.length
    figures += file.image ? 1 : (file.embeddedImages?.length ?? 0)
    if (chars > MAX_ATTACHMENT_TOTAL_CHARS || figures > MAX_CHAT_IMAGE_REFERENCES)
      throw new Error("附件来源或投递范围已变更，请重新选择附件")
  }
  const budget = attachmentSourceBudgetError(request.files)
  if (budget) throw new Error(budget)
}
