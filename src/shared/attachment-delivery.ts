import { buildAttachmentMessageParts } from "./attachment-message-parts"
import { isVisualDocumentPath, type WorkspaceMentionInspection, type FileAttachment } from "./file-attachment"
import type { ImageCapability } from "./model-catalog"

export type AttachmentReceiptStatus =
  | "pending" | "confirmed" | "rejected" | "unknown" | "not-attempted"
  | "stopped-unconfirmed" | "stopped-unsent"
export type AttachmentEndpoint = {
  modelId: string
  capability: ImageCapability
  /** Opaque commitment to the resolved model route. Legacy receipts predate this field. */
  routeFingerprint?: string
}
export type AttachmentDeliveryScope = AttachmentEndpoint & {
  version: 1
  mode: "images" | "text"
  omittedImages: number
  /** Bot V2 only. Rebuild the recipient's excerpts from the immutable picker receipts. */
  textPlan?: {
    chars: number
    digest: string
    partial: boolean
    /** Display only. Never accepted as proof of access or used for replay. */
    readableRemainder?: true
    /** Host-only replay data. The preflight IPC returns the digest, never the passage. */
    selections?: Array<{
      inputId: string
      selection: import("./attachment-selection").AttachmentSelection
      location?: string
      passage?: import("./file-jobs").DraftExcerpt["tail"]
      deferredProjection?: FileAttachment
    }>
  }
}

const inspectedMention = Symbol("workspace mention inspection")
type InspectedMention = WorkspaceMentionInspection & { [inspectedMention]: true }
type PlannableFile = FileAttachment | InspectedMention

/** IPC file descriptors cannot impersonate display-only facts inside submission verification. */
export function mentionForDisplay(inspection: WorkspaceMentionInspection): InspectedMention {
  return { ...inspection, [inspectedMention]: true }
}

export function attachmentVisualCount(file: PlannableFile): number {
  if (inspectedMention in file) return file.imageCount
  if (file.image || (file.botInputId && ["image/png", "image/jpeg", "image/webp"].includes(file.mimeType))) return 1
  return file.embeddedImages?.length || file.embeddedImageCount || 0
}

export function hasAuthoredAttachmentText(file: PlannableFile): boolean {
  if (file.fileInfoOnly) return false
  if (inspectedMention in file) return file.firstAuthorOffset !== null && file.firstAuthorOffset < file.chars
  if (file.image || ["image/png", "image/jpeg", "image/webp"].includes(file.mimeType)) return false
  const offset = file.textSource?.firstAuthorOffset
  if (offset !== undefined)
    return offset !== null && Number.isSafeInteger(offset) && offset >= 0 && offset < file.content.length
  // Plain text did not acquire any generated headings or image labels in older versions.
  return !isVisualDocumentPath(file.filename) && !/\.xls$/i.test(file.filename) && Boolean(file.content.trim())
}

/** For authorized preflight display only. Positions distinguish same-name submissions. */
export interface AttachmentFileSummary {
  selectionLocation?: string
  position: number
  filename: string
  kind: "image" | "document"
  mode: "images" | "text" | "omitted" | "info"
  imageCount: number
  excerptOnly?: true
  /** Preflight only. The replay budget cannot tell whether a complete character fit. */
  textCoverage?: "none" | "partial" | "full" | "on-demand"
}

export function summarizeAttachmentFiles(files: readonly PlannableFile[], scope: AttachmentDeliveryScope): AttachmentFileSummary[] {
  return files.map((file, index) => {
    const imageCount = attachmentVisualCount(file)
    const directImage = inspectedMention in file ? /^image\//.test(file.mimeType) : Boolean(file.image) || Boolean(file.botInputId &&
      ["image/png", "image/jpeg", "image/webp"].includes(file.mimeType))
    const mode = file.fileInfoOnly ? "info" : !imageCount ? "text" : scope.mode === "images" ? "images" :
      hasAuthoredAttachmentText(file) ? "text" : "omitted"
    let textCoverage: AttachmentFileSummary["textCoverage"] =
      "onDemand" in file && file.onDemand ? "on-demand" : undefined
    // An empty, clipped document does not prove the original was image-only.
    // Ordinary and project submissions do not carry a Bot replay plan.
    if (textCoverage !== "on-demand" && !directImage && !file.fileInfoOnly && !(inspectedMention in file) &&
        (mode === "omitted" ? file.truncated : scope.textPlan?.partial)) {
      // Detached excerpts are sent even if they cannot establish A2 authorship.
      const sendsText = imageCount ? hasAuthoredAttachmentText(file) : file.content.length > 0
      textCoverage = file.truncated && file.selection?.inline && !file.originalUnavailable &&
        scope.routeFingerprint ? "on-demand" : !sendsText ? "none" : file.truncated ? "partial" : "full"
    }
    return { position: index + 1, filename: file.filename, kind: directImage ? "image" : "document", mode, imageCount,
      ...("selectionLocation" in file && file.selectionLocation && file.selection?.text !== "auto" &&
        file.selection?.text !== "all" && (scope.mode === "images" || !imageCount)
        ? { selectionLocation: file.selectionLocation } : {}),
      ...(textCoverage ? { textCoverage } : {}),
      ...("originalUnavailable" in file && file.originalUnavailable && !file.botInputId ? { excerptOnly: true as const } : {}) }
  })
}

export function planAttachmentDelivery(files: readonly PlannableFile[], userText: string,
  endpoint: AttachmentEndpoint, allowTextOnly = false): AttachmentDeliveryScope {
  const count = files.reduce((total, file) => total + attachmentVisualCount(file), 0)
  const visual = count > 0 && endpoint.capability === "vision"
  const scope: AttachmentDeliveryScope = { ...endpoint, version: 1,
    mode: visual ? "images" : "text", omittedImages: visual ? 0 : count }
  if (visual || !files.length) return scope
  if (files.some(file => attachmentVisualCount(file) && isVisualDocumentPath(file.filename) && !(inspectedMention in file) && !file.textSource))
    throw new Error("旧附件缺少正文来源，请重新选择文档后发送")
  if (!userText.trim() && files.every(file => file.fileInfoOnly))
    throw new Error("附件仅含文件信息，请输入问题后发送。")
  if (!userText.trim() && !files.some(hasAuthoredAttachmentText) &&
      !files.some(file => "onDemand" in file && file.onDemand))
    throw new Error("没有可发送的正文或表格，草稿已保留。请添加问题或更换视觉模型。")
  if (!count) return scope
  const reason = endpoint.capability === "text" ? "当前模型仅支持文字" :
    endpoint.capability === "catalog-unavailable" ? "模型目录暂不可读，图片能力未确认" : "模型未声明图片能力"
  if (!allowTextOnly && (endpoint.capability !== "text" ||
    files.some(file => "selection" in file && file.selection?.figures.length) ||
    files.some(file => attachmentVisualCount(file) > 0 && !hasAuthoredAttachmentText(file))))
    throw new Error(reason + "。请确认仅发送文字和可读附件，或保留草稿。")
  return scope
}

/** Compile without generating slots. Author text, including marker-shaped examples, stays literal. */
export function compileTextAttachmentParts(files: readonly FileAttachment[], forBot = false): string {
  const readable: FileAttachment[] = []
  let omitted = 0
  for (const file of files) {
    const count = attachmentVisualCount(file)
    omitted += count
    if (!count) { readable.push(file); continue }
    if (hasAuthoredAttachmentText(file)) {
      readable.push({ ...file, image: undefined, embeddedImages: undefined, botInputId: undefined, filePath: "" })
    }
  }
  const blocks = buildAttachmentMessageParts(readable, forBot, true).attachmentModelBlocks
  return blocks + (omitted ? "\n\n（本次仅发送文字和可读附件，" + omitted + " 张图片未发送。）" : "")
}
