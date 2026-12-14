import type { JSONContent } from "@tiptap/core"
import type { FileAttachment } from "../../../shared/file-attachment"
import { botEditorParts } from "./bot-editor-document"
import { expandedParts, inlineDisplay, type InlineDraft, type InlinePart } from "./inline-composer"

export function botLayoutFromInline(draft: InlineDraft, files: readonly FileAttachment[]) {
  const selected = new Map(files.map(file => [file.attachmentId, file.filename]))
  const paragraphs: JSONContent[] = [{ type: "paragraph", content: [] }]
  let ordinal = 0
  for (const part of draft.parts) {
    const line = paragraphs[paragraphs.length - 1].content!
    if (part.type === "attachment") {
      const label = selected.get(part.attachmentId)
      if (!label) throw Error("附件仍在准备或已变化，请检查草稿后再关联。")
      selected.delete(part.attachmentId)
      line.push({
        type: "botAttachment",
        attrs: { attachmentId: part.attachmentId, label, ordinal: ++ordinal }
      })
    } else if (part.type === "paste") line.push({ type: "pastedText", attrs: { text: part.text } })
    else part.text.split("\n").forEach((text, i) => {
      if (i) paragraphs.push({ type: "paragraph", content: [] })
      if (text) paragraphs[paragraphs.length - 1].content!.push({ type: "text", text })
    })
  }
  const doc = { type: "doc", content: paragraphs }
  const parts = botEditorParts(doc)
  return { doc, parts, text: parts.map(part => part.type === "text" ? part.text : "").join(""), from: 1, to: 1, mentions: [] }
}

export function inlineFromBotLayout(doc: JSONContent, text: string, files: readonly FileAttachment[]) {
  const available = new Set(files.map(file => file.attachmentId))
  const parts: InlinePart[] = []
  function append(value: string) {
    const last = parts.at(-1)
    if (last?.type === "text") last.text += value
    else if (value) parts.push({ type: "text", text: value })
  }
  function visit(node: JSONContent) {
    if (node.type === "text") append(node.text ?? "")
    else if (node.type === "hardBreak") append("\n")
    else if (node.type === "groupMention") append("@" + node.attrs?.label)
    else if (node.type === "pastedText") parts.push({ type: "paste", text: String(node.attrs?.text ?? "") })
    else if (node.type === "botAttachment") {
      const id = node.attrs?.attachmentId
      if (typeof id !== "string" || !available.delete(id)) throw Error("附件绑定已变化，请检查原草稿。")
      parts.push({ type: "attachment", attachmentId: id })
    } else node.content?.forEach(visit)
  }
  doc.content?.forEach((paragraph, i) => { if (i) append("\n"); visit(paragraph) })
  if (expandedParts(parts).map(part => part.type === "text" ? part.text : "").join("") !== text)
    throw Error("草稿编辑位置已变化，请检查原草稿。")
  const value = inlineDisplay(parts)
  return { version: 2 as const, parts, start: value.length, end: value.length }
}
