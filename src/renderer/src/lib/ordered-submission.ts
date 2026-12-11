import type { AttachmentPartV2 } from "../../../shared/attachment-message-v2"
import type { FileAttachment } from "../../../shared/file-attachment"
import { normalizeGitWorkspacePathKey } from "../../../shared/workspace-path"

/** Keep file identities while editing the text-only projection used by the queue. */
export function replaceSubmissionText(parts: AttachmentPartV2[], value: string): AttachmentPartV2[] {
  const text = parts.map(part => part.type === "text" ? part.text : "").join("")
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
  edits: readonly { start: number; end: number; text: string }[], workspace: string | null | undefined) {
  const selected = new Set(parts.flatMap(part => part.type === "attachment" ? [part.attachmentId] : []))
  const unplaced = files.filter(file => !selected.has(file.attachmentId!))
  const normalize = normalizeGitWorkspacePathKey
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
      const start = edit.start + leading, end = edit.end + leading
      if (start < cursor || end > cursor + part.text.length) continue
      const path = normalize(edit.text.trim())
      const index = unplaced.findIndex(file => normalize(file.filePath) === path ||
        normalize(file.filePath) === normalize(workspace ?? "") + "/" + path)
      if (index < 0) continue
      const before = part.text.slice(local, start - cursor) + (/^\s/u.test(edit.text) ? " " : "")
      if (before) next.push({ type: "text", text: before })
      next.push({ type: "attachment", attachmentId: unplaced.splice(index, 1)[0].attachmentId! })
      local = end - cursor
    }
    if (local < part.text.length) next.push({ type: "text", text: part.text.slice(local) })
    cursor += part.text.length
  }
  for (const file of unplaced) next.push({ type: "attachment", attachmentId: file.attachmentId! })
  const compact: AttachmentPartV2[] = []
  for (const part of next) {
    const last = compact.at(-1)
    if (part.type === "text" && last?.type === "text") last.text += part.text
    else compact.push({ ...part })
  }
  return compact
}
