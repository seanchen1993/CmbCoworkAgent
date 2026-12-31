import type { AttachmentPartV2 } from "../../../shared/attachment-message-v2"

export type InlinePart = AttachmentPartV2 | { type: "paste"; text: string }
export type InlineDraft = { version: 2; parts: InlinePart[]; start: number; end: number }

// Codex counts Unicode scalar values; textarea selection offsets remain UTF-16.
export function pasteCharacterCount(text: string) {
  let count = 0
  for (let offset = 0; offset < text.length; count++) {
    offset += text.codePointAt(offset)! > 0xffff ? 2 : 1
  }
  return count
}

export function inlineRanges(parts: readonly InlinePart[], legacyLabels = false) {
  let offset = 0, number = 0
  return parts.map(part => {
    const label = part.type === "text" ? part.text : part.type === "paste" ?
      `[粘贴文本 · ${pasteCharacterCount(part.text)} 字符]` : legacyLabels ? `[附件 ${++number}]` : ""
    const start = offset
    offset += label.length
    return { part, start, end: offset, label }
  })
}

export function inlineDisplay(parts: readonly InlinePart[]) {
  return inlineRanges(parts).map(row => row.label).join("")
}

/** Strip only labels proven to belong to a previous structured draft. Never parse typed text. */
export function migrateInlineDisplay(text: string, inline: InlineDraft) {
  const value = inlineDisplay(inline.parts)
  if (text === value) return { text, inline }
  const legacy = inlineRanges(inline.parts, true)
  if (text !== legacy.map(row => row.label).join("")) return { text, inline }
  const project = (offset: number) => Math.min(offset, text.length) - legacy.reduce((removed, row) =>
    row.part.type === "attachment" ? removed + Math.max(0, Math.min(offset, row.end) - row.start) : removed, 0)
  return { text: value, inline: { ...inline, start: project(inline.start), end: project(inline.end) } }
}

export function replaceInline(parts: readonly InlinePart[], start: number, end: number,
  insert: readonly InlinePart[], cut = false): InlineDraft {
  // Mixed paste replaces text first. At the resulting caret, new files follow
  // any cards already on the right edge, just as in the Bot editor.
  if (start < end && insert.length > 1 && insert[0].type !== "attachment" &&
      insert.slice(1).every(part => part.type === "attachment")) {
    const text = replaceInline(parts, start, end, [insert[0]], cut)
    return replaceInline(text.parts, text.start, text.end, insert.slice(1))
  }
  const before: InlinePart[] = [], after: InlinePart[] = []
  for (const row of inlineRanges(parts)) {
    if (row.end <= start) before.push(row.part)
    else if (row.start >= end) after.push(row.part)
    else if (row.part.type === "text") {
      before.push({ type: "text", text: row.label.slice(0, Math.max(0, start - row.start)) })
      after.push({ type: "text", text: row.label.slice(Math.max(0, end - row.start)) })
    } else if (start === end || (row.part.type === "attachment" && !cut)) before.push(row.part)
  }
  const caret = inlineDisplay([...before, ...insert]).length
  const next: InlinePart[] = []
  for (const part of [...before, ...insert, ...after]) {
    if (part.type === "text" && !part.text) continue
    const previous = next.at(-1)
    if (previous?.type === "text" && part.type === "text") next[next.length - 1] = { type: "text", text: previous.text + part.text }
    else next.push(part)
  }
  return { version: 2, parts: next, start: caret, end: caret }
}

export function inlineEditRange(prev: string, value: string, selectionEnd: number,
  selection?: { start: number; end: number }) {
  if (selection && selection.start < selection.end && selection.start <= selectionEnd &&
      prev.slice(0, selection.start) === value.slice(0, selection.start) &&
      prev.slice(selection.end) === value.slice(selectionEnd)) {
    return { start: selection.start, end: selection.end, text: value.slice(selection.start, selectionEnd) }
  }
  let prefix = 0, suffix = 0
  // The native caret ends the edit. Match its untouched suffix first so
  // inserting a repeated character cannot push the edit past a hidden card.
  while (suffix < value.length - selectionEnd && suffix < prev.length &&
    prev[prev.length - 1 - suffix] === value[value.length - 1 - suffix]) suffix++
  while (prefix < selectionEnd && prefix < prev.length - suffix && prev[prefix] === value[prefix]) prefix++
  return { start: prefix, end: prev.length - suffix, text: value.slice(prefix, value.length - suffix) }
}

export function reconcileInline(draft: InlineDraft, value: string, selectionEnd: number): InlineDraft {
  const edit = inlineEditRange(inlineDisplay(draft.parts), value, selectionEnd)
  return replaceInline(draft.parts, edit.start, edit.end, [{ type: "text", text: edit.text }])
}

export function expandedParts(parts: readonly InlinePart[]): AttachmentPartV2[] {
  const expanded: AttachmentPartV2[] = []
  for (const part of parts) {
    const last = expanded.at(-1)
    if (part.type === "attachment") expanded.push(part)
    else if (last?.type === "text") last.text += part.text
    else expanded.push({ type: "text", text: part.text })
  }
  return expanded
}
