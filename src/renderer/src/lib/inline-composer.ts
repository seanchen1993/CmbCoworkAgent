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

export function inlineRanges(parts: readonly InlinePart[]) {
  let offset = 0, number = 0
  return parts.map(part => {
    const label = part.type === "text" ? part.text : part.type === "paste" ?
      `[粘贴文本 · ${pasteCharacterCount(part.text)} 字符]` : `[附件 ${++number}]`
    const start = offset
    offset += label.length
    return { part, start, end: offset, label }
  })
}

export function inlineDisplay(parts: readonly InlinePart[]) {
  return inlineRanges(parts).map(row => row.label).join("")
}

export function replaceInline(parts: readonly InlinePart[], start: number, end: number, insert: readonly InlinePart[]): InlineDraft {
  const before: InlinePart[] = [], after: InlinePart[] = []
  for (const row of inlineRanges(parts)) {
    if (row.end <= start) before.push(row.part)
    else if (row.start >= end) after.push(row.part)
    else if (row.part.type === "text") {
      before.push({ type: "text", text: row.label.slice(0, Math.max(0, start - row.start)) })
      after.push({ type: "text", text: row.label.slice(Math.max(0, end - row.start)) })
    } else if (start === end) before.push(row.part)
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

export function reconcileInline(draft: InlineDraft, value: string, selectionEnd: number): InlineDraft {
  const prev = inlineDisplay(draft.parts)
  let prefix = 0, suffix = 0
  while (prefix < selectionEnd && prefix < prev.length && prev[prefix] === value[prefix]) prefix++
  while (suffix < value.length - selectionEnd && suffix < prev.length - prefix &&
    prev[prev.length - 1 - suffix] === value[value.length - 1 - suffix]) suffix++
  return replaceInline(draft.parts, prefix, prev.length - suffix,
    [{ type: "text", text: value.slice(prefix, value.length - suffix) }])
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
