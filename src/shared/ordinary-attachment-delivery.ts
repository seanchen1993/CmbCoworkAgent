import type { AttachmentDeliveryScope } from "./attachment-delivery"
import {
  attachmentSourceBudgetError,
  isChatImagePath,
  isVisualDocumentPath,
  attachmentFileLimitError,
  MAX_ATTACHMENT_PICKER_FILES,
  MAX_ATTACHMENT_TOTAL_CHARS,
  MAX_CHAT_IMAGE_REFERENCES,
  type FileAttachment
} from "./file-attachment"

import { orderedAttachmentFiles, type AttachmentPartV2, type CompiledAttachmentMessageV2 } from "./attachment-message-v2"

export interface OrdinaryAttachmentInputs {
  partsV2?: AttachmentPartV2[]
  files: FileAttachment[]
  userText: string
  allowTextOnly: boolean
}

export interface AttachmentPreflightRequest extends OrdinaryAttachmentInputs {
  threadId: string
  workspacePath: string | null
  modelId?: string
  usedInputTokens?: number
  messageId?: string
}

export type AttachmentPreflightResult = AttachmentDeliveryScope & {
  compiledV2?: CompiledAttachmentMessageV2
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
  if (request.partsV2 !== undefined) {
    orderedAttachmentFiles(request.partsV2, request.files)
    const literal = request.partsV2.flatMap(part => part.type === "text" ? [part.text] : []).join("")
    if (literal.trim() !== request.userText.trim()) throw new Error("草稿正文与引用顺序已变更")
  }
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
      attachmentFileLimitError(file.filename, file.size) ||
      (file.sourceSeal !== undefined &&
        (typeof file.sourceSeal !== "string" || !/^[a-f0-9]{64}$/.test(file.sourceSeal))) ||
      (file.previewTextKey !== undefined && (!file.sourceSeal || file.draftTextToken || file.image ||
        typeof file.previewTextKey !== "string" || !/^[a-f0-9-]{36}$/.test(file.previewTextKey))) ||
      (file.figureAnchors !== undefined && (!Array.isArray(file.figureAnchors) ||
        file.figureAnchors.length > MAX_CHAT_IMAGE_REFERENCES)) ||
      (file.previewFigureOffsets !== undefined && (!file.sourceSeal || file.figureAnchors?.length ||
        !Array.isArray(file.previewFigureOffsets) || file.previewFigureOffsets.length > MAX_CHAT_IMAGE_REFERENCES ||
        file.previewFigureOffsets.some((pair, i, offsets) => !Array.isArray(pair) || pair.length !== 2 ||
          !Number.isSafeInteger(pair[0]) || pair[0] < 0 || pair[0] >= (file.embeddedImages?.length ?? 0) ||
          !Number.isSafeInteger(pair[1]) || pair[1] < (i ? offsets[i - 1][1] : 0) || pair[1] > file.content.length))) ||
      (file.fileInfoOnly !== undefined && (file.fileInfoOnly !== true || file.mimeType !== "application/octet-stream" ||
        file.content !== "" || file.image || file.embeddedImages || file.figureAnchors || file.sourceSeal ||
        file.textSource?.firstAuthorOffset !== null)) ||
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
