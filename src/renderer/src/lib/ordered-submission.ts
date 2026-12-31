import type { AttachmentPartV2 } from "../../../shared/attachment-message-v2"
import type { FileAttachment } from "../../../shared/file-attachment"
import type { AtFileEdit } from "../features/mentions/atFileAttachments"
import type { BotMessageMention } from "../../../shared/bots/contracts"
import { expandedParts, inlineEditRange, replaceInline } from "./inline-composer"

export function submissionText(parts: readonly AttachmentPartV2[]) {
  return parts.map(part => part.type === "text" ? part.text : "").join("")
}

export interface QueueEditLayout {
  parts: AttachmentPartV2[]
  mentions?: BotMessageMention[]
}

/** Rebase only the identities outside the actual edit. Retyping a label grants no identity. */
export function editQueueLayout(layout: QueueEditLayout, value: string, caret: number,
  selection?: { start: number; end: number }): QueueEditLayout {
  const previous = submissionText(layout.parts)
  const { start, end, text } = inlineEditRange(previous, value, caret, selection)
  const delta = value.length - previous.length
  const mentions = layout.mentions?.flatMap(item => {
    if (item.end <= start) return [item]
    if (item.start < end) return []
    return [{ ...item, start: item.start + delta, end: item.end + delta }]
  })
  const next = replaceInline(layout.parts, start, end, [{ type: "text", text }])
  return { parts: expandedParts(next.parts), mentions }
}

/** Keep file identities when projecting a different body for an existing submission. */
export function replaceSubmissionText(parts: AttachmentPartV2[], value: string): AttachmentPartV2[] {
  const text = submissionText(parts)
  if (text === value) return parts
  if (value === text.trim()) {
    const start = text.length - text.trimStart().length
    const end = text.trimEnd().length
    let offset = 0
    const trimmed: AttachmentPartV2[] = []
    for (const part of parts) {
      if (part.type === "attachment") { trimmed.push(part); continue }
      const kept = part.text.slice(Math.max(0, start - offset), Math.max(0, end - offset))
      offset += part.text.length
      if (kept) trimmed.push({ type: "text", text: kept })
    }
    return trimmed
  }
  let prefix = 0, suffix = 0
  while (prefix < text.length && prefix < value.length && text[prefix] === value[prefix]) prefix++
  while (suffix < Math.min(text.length, value.length) - prefix &&
    text[text.length - suffix - 1] === value[value.length - suffix - 1]) suffix++
  let oldOffset = 0, offset = 0
  const next: AttachmentPartV2[] = []
  for (const part of parts) {
    if (part.type === "text") { oldOffset += part.text.length; continue }
    const position = oldOffset <= prefix ? oldOffset : oldOffset >= text.length - suffix
      ? value.length - (text.length - oldOffset) : prefix
    if (position > offset) next.push({ type: "text", text: value.slice(offset, position) })
    next.push(part)
    offset = position
  }
  if (offset < value.length) next.push({ type: "text", text: value.slice(offset) })
  return next
}

export function resolveSubmissionParts(parts: AttachmentPartV2[], files: FileAttachment[], raw: string,
  edits: readonly AtFileEdit[]) {
  const selected = new Set(parts.flatMap(part => part.type === "attachment" ? [part.attachmentId] : []))
  // The mention parser works on trimmed text. Retain the exact whitespace on each
  // side of an inline attachment and translate the parser offsets into that projection.
  const literal = parts.map(part => part.type === "text" ? part.text : "").join("")
  const matchesTrimmed = literal.trim() === raw
  const leading = matchesTrimmed ? literal.length - literal.trimStart().length : 0
  const aligned = matchesTrimmed ? parts : replaceSubmissionText(parts, raw)
  const next: AttachmentPartV2[] = []
  let cursor = 0
  for (const part of aligned) {
    if (part.type === "attachment") { next.push(part); continue }
    let local = 0
    for (const edit of edits) {
      const start = edit.tokenStart + leading, end = edit.end + leading
      if (end <= cursor || start >= cursor + part.text.length) continue
      if (start >= cursor) {
        const before = part.text.slice(local, start - cursor)
        if (before) next.push({ type: "text", text: before })
        // Repeated references share a single selection, including existing inline anchors.
        const attachmentId = files[edit.attachmentIndex].attachmentId!
        if (!selected.has(attachmentId)) {
          next.push({ type: "attachment", attachmentId })
          selected.add(attachmentId)
        }
      }
      local = end - cursor
    }
    if (local < part.text.length) next.push({ type: "text", text: part.text.slice(local) })
    cursor += part.text.length
  }
  for (const file of files) if (!selected.has(file.attachmentId!))
    next.push({ type: "attachment", attachmentId: file.attachmentId! })
  const compact: AttachmentPartV2[] = []
  for (const part of next) {
    const last = compact.at(-1)
    if (part.type === "text" && last?.type === "text") last.text += part.text
    else compact.push({ ...part })
  }
  return compact
}
