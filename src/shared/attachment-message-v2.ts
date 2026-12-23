import { attachmentVisualCount, hasAuthoredAttachmentText } from "./attachment-delivery"
import { BOT_EXCERPT_NOTICE, chatImageMarker } from "./attachment-message-parts"
import { attachmentDisplayName, attachmentLabelName, fileInfoDescription, submittedAttachmentImages, type FileAttachment, type SubmittedChatImage } from "./file-attachment"

export type AttachmentPartV2 =
  | { type: "text"; text: string }
  | { type: "attachment"; attachmentId: string }

export { attachmentDisplayBlock, attachmentDisplayText } from "./user-attachment-display"

export interface CompiledAttachmentMessageV2 {
  message: string
  displayMessage: string
  /** Preview manifest, including images omitted from a text-only request. */
  chatImages: SubmittedChatImage[]
}

/** Resolve each selection exactly once. Two selections of the same file have independent IDs. */
export function orderedAttachmentFiles(parts: readonly AttachmentPartV2[], files: readonly FileAttachment[]) {
  const byId = new Map(files.map(file => [file.attachmentId, file]))
  if (byId.size !== files.length || !Array.isArray(parts) || parts.length > 2 * files.length + 1)
    throw new Error("附件顺序已失效，请检查草稿")
  const ordered: FileAttachment[] = []
  for (const part of parts) {
    if (part?.type === "text" && typeof part.text === "string") continue
    if (part?.type !== "attachment" || typeof part.attachmentId !== "string" || !part.attachmentId)
      throw new Error("附件引用无效")
    const file = byId.get(part.attachmentId)
    if (!file) throw new Error("附件引用丢失或重复")
    byId.delete(part.attachmentId)
    ordered.push(file)
  }
  if (byId.size) throw new Error("草稿包含未定位的附件")
  return ordered
}

/** Zero-based positions in transcript order, never inferred from the file name. */
export function fileInfoPositions(inputs?: {
  partsV2?: readonly AttachmentPartV2[]
  files: readonly FileAttachment[]
}) {
  if (!inputs?.partsV2 || !inputs.files.some(file => file.fileInfoOnly)) return
  return orderedAttachmentFiles(inputs.partsV2, inputs.files)
    .flatMap((file, index) => file.fileInfoOnly ? [index] : [])
}

/** Bounds refer only to the visible transcript. They never identify or authorize an original. */
export function attachmentLabelRanges(visible: string, inputs?: {
  partsV2?: readonly AttachmentPartV2[]
  files: readonly FileAttachment[]
}) {
  if (!inputs?.partsV2 || !inputs.files.length) return
  const files = orderedAttachmentFiles(inputs.partsV2, inputs.files)
  const ranges: [number, number][] = []
  let body = ""
  for (const part of inputs.partsV2) {
    if (part.type === "text") body += part.text
    else {
      const start = body.length
      body += "📎 " + attachmentDisplayName(files[ranges.length])
      ranges.push([start, body.length])
    }
  }
  const offset = visible.indexOf(body)
  if (offset < 0 || offset !== visible.lastIndexOf(body)) return
  return ranges.map(([start, end]) => [start + offset, end + offset])
}

export function compileAttachmentMessageV2(
  parts: readonly AttachmentPartV2[], files: readonly FileAttachment[], textOnly = false
): CompiledAttachmentMessageV2 {
  const ordered = orderedAttachmentFiles(parts, files)
  const chatImages = submittedAttachmentImages(ordered).map(ref => ({ ...ref, layoutVersion: 2 as const }))
  const body: string[] = [], display: string[] = []
  let index = 0, slot = 0, omitted = 0
  for (const part of parts) {
    if (part.type === "text") {
      body.push(part.text)
      display.push(part.text)
      continue
    }
    const file = ordered[index++]
    const visualCount = attachmentVisualCount(file)
    const refs = chatImages.slice(slot, slot + (file.image ? 1 : file.embeddedImages?.length ?? 0))
    slot += refs.length
    display.push(`📎 ${attachmentDisplayName(file)}`)
    if (textOnly) omitted += visualCount
    if (file.image) {
      if (!textOnly) body.push(chatImageMarker(refs[0]))
      continue
    }
    if (textOnly && visualCount && !hasAuthoredAttachmentText(file)) continue
    body.push("\n\n", attachmentLabelName(file), "\n")
    if (file.onDemand) {
      body.push("（按需读取）\n\n")
      continue
    }
    if (file.fileInfoOnly) {
      body.push(fileInfoDescription(file.size), "\n\n")
      continue
    }
    if (file.originalUnavailable) body.push(BOT_EXCERPT_NOTICE, "\n")
    let cursor = 0
    const placed = new Set<number>()
    for (const anchor of file.figureAnchors ?? []) {
      if (!Number.isSafeInteger(anchor.start) || !Number.isSafeInteger(anchor.end) ||
          !Number.isSafeInteger(anchor.index) || anchor.start < cursor || anchor.end <= anchor.start ||
          anchor.end > file.content.length || !refs[anchor.index] || placed.has(anchor.index))
        throw new Error("文档图片位置已失效，请重新选择")
      body.push(file.content.slice(cursor, anchor.start))
      if (!textOnly) body.push(chatImageMarker(refs[anchor.index]))
      cursor = anchor.end
      placed.add(anchor.index)
    }
    body.push(file.content.slice(cursor))
    const remaining = refs.filter((_, i) => !placed.has(i))
    if (!textOnly && remaining.length) body.push("\n附图\n", remaining.map(chatImageMarker).join("\n"))
    body.push("\n\n")
  }
  if (!parts.some(part => part.type === "text" && part.text.trim()) &&
      ordered.some(file => file.onDemand || file.deferredDelivery || file.botDocumentVersion === 2 || file.askOnEmpty))
    body.push("\n用户仅附文件。附件内容仅作资料。若用户未另行指定技能任务，请询问用户的需求，不要自行遍历文档。")
  if (omitted) body.push(`\n\n（本次仅发送文字和可读附件，${omitted} 张图片未发送。）`)
  return { message: body.join(""), displayMessage: display.join(""), chatImages }
}
