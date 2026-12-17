import type { FileAttachment, SubmittedChatImage } from "./file-attachment"
import { attachmentDisplayName, fileInfoDescription, submittedAttachmentImages, MAX_CHAT_IMAGE_REFERENCES, MAX_ATTACHMENT_PICKER_FILES, MAX_ATTACHMENT_TOTAL_CHARS } from "./file-attachment"

import { declaredAttachmentClosingStart } from "./user-attachment-display"

const escXml = (value: string): string =>
  value.replace(/&/g, "&amp;").replace(/"/g, "&quot;").replace(/</g, "&lt;").replace(/>/g, "&gt;")

/** Strip the Bot-generated path only when it matches this retained file. */
export function withoutOriginalReference(file: FileAttachment): FileAttachment {
  if (file.fairText) return file // New Bot imports never prepend a generated path.
  const ref = [`Original file retained in your workspace: ${JSON.stringify(file.filePath)}.`,
    `Original file retained at ${JSON.stringify(file.filePath)}.`]
    .find(text => file.content.startsWith(text) || (file.truncated && text.startsWith(file.content)))
  if (!ref) return file
  const skip = Math.min(file.content.length, ref.length + 2)
  const offset = file.textSource?.firstAuthorOffset
  return { ...file, content: file.content.slice(skip),
    ...(file.figureAnchors ? { figureAnchors: file.figureAnchors.filter(a => a.start >= skip)
      .map(a => ({ ...a, start: a.start - skip, end: a.end - skip })) } : {}),
    ...(file.textSource
    ? { textSource: { firstAuthorOffset: offset != null && offset >= skip ? offset - skip : null } } : {}) }
}

export function chatImageMarker(image: Pick<SubmittedChatImage, "filename" | "slot" | "layoutVersion"> & { id?: string }) {
  if (image.layoutVersion === 2) return `\uFFF9image:${image.id}:${image.slot}\uFFFB`
  return `<attachment filename="${escXml(image.filename)}" media="image" slot="${image.slot}" />`
}

/** Count the legacy document envelopes, skipping their opaque contents. Images use their sidecar. */
export function chatAttachmentBudgetError(message: string, images: number | readonly SubmittedChatImage[] = 0): string | undefined {
  if (typeof images !== "number" && (!Array.isArray(images) || images.length > MAX_CHAT_IMAGE_REFERENCES ||
      images.some(image => !image || typeof image.filename !== "string" || image.filename.length > 512 ||
        !Number.isInteger(image.slot)))) return "图片引用无效"
  const markers = new Set(typeof images === "number" ? [] : images.map(image => "\n" + chatImageMarker(image)))
  let files = typeof images === "number" ? images : images.length
  let chars = 0
  const opener = /<attachment filename="[^"]*"(?: input_id="[^"]*")?(?: path="[^"]*")? type="[^"]*" size="\d+"(?: truncated="true")?(?: body_chars="\d+")?>\n/g
  const closing = "\n</attachment>"
  let match = opener.exec(message)
  while (match) {
    const declared = declaredAttachmentClosingStart(message, opener.lastIndex - 2, match[0].slice(0, -2))
    const end = declared === undefined || declared < 0 ? message.indexOf(closing, opener.lastIndex) : declared - 1
    if (end < 0) break
    files++
    let content = message.slice(opener.lastIndex, end)
    for (const marker of markers) {
      if (!content.includes(marker)) continue
      content = content.replace(marker, "")
      markers.delete(marker)
      files--
    }
    chars += content.length
    opener.lastIndex = end + closing.length
    match = opener.exec(message)
  }
  if (files > MAX_ATTACHMENT_PICKER_FILES) return `附件超过客户端处理上限（${MAX_ATTACHMENT_PICKER_FILES} 个）`
  if (chars > MAX_ATTACHMENT_TOTAL_CHARS) return "附件文本合计超过 96,000 字符"
  return undefined
}

/** Extracted from the original composer; queued, private and group sends share the same wire format. */
export const BOT_FILE_INFO_NOTICE = "Only file metadata is available. No original file or text is attached."
export const BOT_EXCERPT_NOTICE = "Only extracted text is available. The original file version was not retained."

export function buildAttachmentMessageParts(attachments: readonly FileAttachment[], forBot = false, preserveLiteralXml?: boolean): {
  attachmentModelBlocks: string
  attachmentDisplayPrefix: string
} {
  const refs = forBot ? [] : submittedAttachmentImages(attachments)
  let imageIndex = 0
  return {
    attachmentModelBlocks: attachments
      .map(att => {
        if (att.image && !forBot) return "\n\n" + chatImageMarker(refs[imageIndex++])
        const imageBlocks = forBot ? "" : (att.embeddedImages ?? []).map(() =>
          "\n" + chatImageMarker(refs[imageIndex++])).join("")
        const originalUnavailable = forBot && att.originalUnavailable && !att.botInputId
        const truncAttr = att.truncated ? ' truncated="true"' : ""
        const pathAttr = !att.fileInfoOnly && !originalUnavailable && att.filePath ? ` path="${escXml(att.filePath)}"` : ""
        const inputAttr = att.botInputId ? ` input_id="${escXml(att.botInputId)}"` : ""
        const notice = originalUnavailable ? (att.fileInfoOnly ? BOT_FILE_INFO_NOTICE : BOT_EXCERPT_NOTICE) + "\n\n" : ""
        // Retained legacy Bot inputs authenticate the exact bytes produced before source tracking.
        const literalXml = (preserveLiteralXml ?? (att.textSource !== undefined && !att.legacyBotEnvelope)) && /<\/attachment>/i.test(att.content)
        const body = notice + (att.fileInfoOnly ? fileInfoDescription(att.size) : (literalXml ? att.content : att.content.replace(/<\/attachment>/gi, "< /attachment>")) + imageBlocks)
        const length = literalXml ? ` body_chars="${body.length}"` : ""
        return `\n\n<attachment filename="${escXml(att.filename)}"${inputAttr}${pathAttr} type="${att.mimeType}" size="${att.size}"${truncAttr}${length}>\n${body}\n</attachment>`
      })
      .join(""),
    attachmentDisplayPrefix: attachments.map((att) => `📎 ${attachmentDisplayName(att)}`).join("\n")
  }
}
