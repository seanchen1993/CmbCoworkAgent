import { readableAttachmentName } from "../../../shared/file-attachment"
import { attachmentDisplayText, attachmentEditText, displayControls } from "../../../shared/user-attachment-display"

/** Only remove ranges recorded by the compiler. A typed paperclip is ordinary text. */
export function splitAttachmentCards(content: unknown, visible: string) {
  const text = attachmentDisplayText(content)
  if (!text || !visible || !Array.isArray(content) || attachmentEditText(content) === text) return
  const start = text.indexOf(visible)
  if (start < 0 || start !== text.lastIndexOf(visible)) return
  const info = displayControls(content)?.fileInfoPositions
  const names: string[] = []
  let cursor = start
  let body = ""
  for (const [from, to] of content[0].attachmentLabelRanges as [number, number][]) {
    if (from < cursor || to > start + visible.length) return
    body += text.slice(cursor, from)
    const label = text.slice(from + "📎 ".length, to)
    names.push(info?.includes(names.length) ? label.replace(/^仅文件信息 · /, "") : label)
    cursor = to
  }
  return { names, body: body + text.slice(cursor, start + visible.length) }
}

/** The manifest omits text-only files. Bind a group only if every ordered
 * embedding in the transcript gives the same position. */
export function previewSlots(
  names: string[],
  groups: string[],
  positions: (number | undefined)[] = []
): number[] {
  const unbound = groups.map(() => -1)
  const slots: number[] = []
  let next = 0
  for (const [i, group] of groups.entries()) {
    const index = positions[i] ?? names.indexOf(group, next)
    // The receipt keeps the source name. A display alias is never a lookup key
    // for a legacy group that lacks a recorded card position.
    if (!Number.isInteger(index) || index < next ||
        (names[index] !== group && (positions[i] === undefined ||
          names[index] !== readableAttachmentName(group)))) return unbound
    slots.push(index)
    next = index + 1
  }
  let last = names.length
  for (let i = groups.length - 1; i >= 0; i--) {
    last = positions[i] ?? names.lastIndexOf(groups[i], last - 1)
    if (last !== slots[i]) slots[i] = -1
  }
  return slots
}
