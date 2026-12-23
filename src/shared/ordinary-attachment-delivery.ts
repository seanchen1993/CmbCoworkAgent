import type { AttachmentDeliveryScope } from "./attachment-delivery"
import { attachmentSelectionSchema, hasNarrowedAttachmentSelection, ON_DEMAND_LOCATION } from "./attachment-selection"
import {
  attachmentSourceBudgetError,
  isWordDrawingOrder,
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
  /** The plain editor binds the route before the main process creates a receipt. */
  routeFingerprint?: string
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

export function requireAttachmentRouteFingerprint(value: unknown): string {
  if (typeof value !== "string" || !/^[a-f0-9]{64}$/.test(value))
    throw new Error("附件接收端无法核实，请重新核对附件后发送。")
  return value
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
  if (request.routeFingerprint !== undefined) requireAttachmentRouteFingerprint(request.routeFingerprint)
  if (request.partsV2 !== undefined) {
    orderedAttachmentFiles(request.partsV2, request.files)
    const literal = request.partsV2.flatMap(part => part.type === "text" ? [part.text] : []).join("")
    if (literal.trim() !== request.userText.trim()) throw new Error("草稿正文与引用顺序已变更")
  }
  let chars = 0,
    figures = 0
  for (const file of request.files) {
    const selectedInfo = file?.fileInfoOnly && file.selection?.text === "none" &&
      Array.isArray(file.selection.figures) && !file.selection.figures.length && !file.draftTextToken &&
      !!file.attachmentId && file.selectionLocation === "仅文件名和大小" && !file.filePath &&
      !file.inlineKey && !file.truncated
    if (
      !file ||
      typeof file.content !== "string" ||
      typeof file.filename !== "string" ||
      !file.filename ||
      file.filename.length > 512 ||
      typeof file.mimeType !== "string" ||
      typeof file.truncated !== "boolean" ||
      (file.wordDrawingOrder !== undefined && (!file.sourceSeal || !/\.doc[xm]$/i.test(file.filename) ||
        !isWordDrawingOrder(file.wordDrawingOrder))) ||
      (file.documentFigureNumbers !== undefined && (!file.sourceSeal || !file.selectionLocation ||
        !Array.isArray(file.documentFigureNumbers) || file.documentFigureNumbers.length > MAX_CHAT_IMAGE_REFERENCES ||
        file.documentFigureNumbers.some(n => !Number.isSafeInteger(n) || n < 1 || n > MAX_CHAT_IMAGE_REFERENCES))) ||
      ((file.deferredDelivery !== undefined || file.deferredRoute !== undefined) &&
        (typeof file.deferredRoute !== "string" || !/^[a-f0-9]{64}$/.test(file.deferredRoute) ||
        typeof file.deferredDelivery !== "string" ||
        !/^[a-f0-9-]{36}$/.test(file.deferredDelivery) || !file.sourceSeal ||
        !file.selectionEntry || !file.selectionLocation || file.deferredDocument || file.draftTextToken ||
        !file.attachmentId || file.filePath || file.image)) ||
      (file.onDemand !== undefined &&
        (file.onDemand !== true || !file.deferredDelivery || file.deferredDocument ||
        !file.attachmentId || file.draftTextToken || !file.sourceSeal || !file.selection?.inline ||
        !file.inlineKey || typeof file.inlineKey !== "string" || !/^[a-f0-9-]{36}$/.test(file.inlineKey) ||
        file.selectionLocation !== ON_DEMAND_LOCATION || file.content || file.truncated || file.filePath ||
        file.textSource?.firstAuthorOffset !== null || file.image || file.fileInfoOnly || file.originalUnavailable ||
        file.previewTextKey || file.embeddedImages || file.figureAnchors || file.wordDrawingOrder ||
        file.documentFigureNumbers)) ||
      (file.deferredDocument !== undefined && (file.deferredDocument !== true ||
        !file.selectionEntry || !file.draftTextToken || !file.sourceSeal || !file.attachmentId ||
        file.content || file.truncated || file.filePath || file.textSource?.firstAuthorOffset !== null ||
        file.inlineKey || file.selectionLocation !== undefined || file.image || file.fileInfoOnly ||
        file.embeddedImages || file.figureAnchors || file.wordDrawingOrder || file.documentFigureNumbers)) ||
      (file.draftImageOnly !== undefined && (file.draftImageOnly !== true || !file.draftTextToken ||
        !file.selectionEntry || !file.truncated || file.textSource?.firstAuthorOffset !== null ||
        !file.embeddedImages?.length)) ||
      ((file.selection !== undefined || file.selectionEntry !== undefined ||
        file.selectionLocation !== undefined) && (!file.sourceSeal || !file.selection ||
        !attachmentSelectionSchema.safeParse(file.selection).success ||
        file.selection.entry !== file.selectionEntry || file.selection.entry.startsWith("bot-") ||
        file.image || (file.fileInfoOnly && !selectedInfo) || (file.selectionLocation !== undefined &&
          (typeof file.selectionLocation !== "string" || file.selectionLocation.length > 4096)))) ||
      typeof file.filePath !== "string" ||
      file.filePath.length > 32768 ||
      attachmentFileLimitError(file.filename, file.size) ||
      (file.sourceSeal !== undefined &&
        (typeof file.sourceSeal !== "string" || !/^[a-f0-9]{64}$/.test(file.sourceSeal))) ||
      (file.previewOrigin !== undefined &&
        (typeof file.previewOrigin !== "string" || !/^[a-f0-9]{64}$/.test(file.previewOrigin) ||
          !file.sourceSeal || !file.attachmentId || file.image)) ||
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
        file.content !== "" || file.image || file.embeddedImages || file.figureAnchors || (file.sourceSeal && !selectedInfo) ||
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
  // Do not join independently authorized batches, even when both seals are valid.
  // Legacy cards have no original digest to compare with a restricted new selection.
  const documents = request.files.filter(file => !file.image && !file.fileInfoOnly)
  const batches = new Set(request.files.flatMap(file => file.deferredDelivery ? [file.deferredDelivery] : []))
  if (batches.size > 1) throw new Error("不能合并不同批次的附件，请重新确认发送范围。")
  if (hasNarrowedAttachmentSelection(request.files) &&
      request.files.some(file => file.deferredDocument || file.deferredDelivery) &&
      documents.some(file => !file.deferredDocument && !file.deferredDelivery))
    throw new Error("旧草稿和选区无法一起核实，请分开发送或重新添加文件。")
  const budget = attachmentSourceBudgetError(request.files)
  if (budget) throw new Error(budget)
}
