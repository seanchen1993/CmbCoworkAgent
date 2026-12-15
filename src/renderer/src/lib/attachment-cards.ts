import { attachmentDisplayText, attachmentEditText } from "../../../shared/user-attachment-display"

/** Only remove ranges recorded by the compiler. A typed paperclip is ordinary text. */
export function splitAttachmentCards(content: unknown, visible: string) {
  const text = attachmentDisplayText(content)
  if (!text || !visible || !Array.isArray(content) || attachmentEditText(content) === text) return
  const start = text.indexOf(visible)
  if (start < 0 || start !== text.lastIndexOf(visible)) return
  const names: string[] = []
  let cursor = start
  let body = ""
  for (const [from, to] of content[0].attachmentLabelRanges as [number, number][]) {
    if (from < cursor || to > start + visible.length) return
    body += text.slice(cursor, from)
    names.push(text.slice(from + "📎 ".length, to))
    cursor = to
  }
  return { names, body: body + text.slice(cursor, start + visible.length) }
}

/** The manifest omits text-only files. Bind a group only if every ordered
 * embedding in the transcript gives the same position. */
export function previewSlots(names: string[], groups: string[]): number[] {
  const unbound = groups.map(() => -1)
  const slots: number[] = []
  let next = 0
  for (const group of groups) {
    const index = names.indexOf(group, next)
    if (index < 0) return unbound
    slots.push(index)
    next = index + 1
  }
  let last = names.length
  for (let i = groups.length - 1; i >= 0; i--) {
    last = names.lastIndexOf(groups[i], last - 1)
    if (last !== slots[i]) slots[i] = -1
  }
  return slots
}
