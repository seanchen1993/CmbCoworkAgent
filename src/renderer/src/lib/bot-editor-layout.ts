import type { JSONContent } from "@tiptap/core"
import { botEditorParts, groupEditorContent } from "./bot-editor-document"
import type { FileAttachment } from "../../../shared/file-attachment"
import type { AttachmentPartV2 } from "../../../shared/attachment-message-v2"
import { replaceSubmissionText, resolveSubmissionParts } from "./ordered-submission"

interface BotEditorLayout {
  doc: JSONContent
  parts: AttachmentPartV2[]
  text: string
  mentions: unknown[]
  from: number
  to: number
}

const unsaved = new Map<string, BotEditorLayout>()

export function saveBotEditorLayout(key: string | undefined, layout: BotEditorLayout) {
  if (!key) return
  const storageKey = "bot-editor-v2:" + key
  try {
    if (layout.parts.some(p => p.type === "attachment") || JSON.stringify(layout.doc).includes('"type":"pastedText"'))
      localStorage.setItem(storageKey, JSON.stringify(layout))
    else localStorage.removeItem(storageKey)
    unsaved.delete(key)
  } catch {
    unsaved.set(key, layout)
    return "编辑位置暂未保存到磁盘，请在离开前重试。"
  }
  return undefined
}

export function loadBotEditorLayout(key: string | undefined, text: string, mentions?: unknown[]) {
  if (!key) return
  try {
    const layout = unsaved.get(key) ?? JSON.parse(localStorage.getItem("bot-editor-v2:" + key) ?? "null") as BotEditorLayout | null
    if (layout?.text === text && Array.isArray(layout.parts) && layout.doc?.type === "doc" &&
        (!mentions || JSON.stringify(layout.mentions) === JSON.stringify(mentions))) return layout
  } catch { /* Read legacy plain drafts when local storage is unavailable. */ }
  return undefined
}

export function botAttachmentLabels(files: readonly FileAttachment[]) {
  return Object.fromEntries(files.map((f, i) => [f.botInputId ?? "excerpt-" + (i + 1), f.filename]))
}

/** Move selection positions together with the exact files accepted by the destination. */
export function transferBotEditorLayout(sourceKey: string, targetKey: string, sourceText: string, previousText: string,
  finalText: string, files: readonly FileAttachment[], previousFiles: readonly FileAttachment[]) {
  if (!files.length || files.some(file => !file.attachmentId)) return
  const read = (key: string, text: string, selected: readonly FileAttachment[]) => {
    const saved = loadBotEditorLayout(key, text)
    const doc = structuredClone(saved?.doc ?? groupEditorContent(text, []))
    const ids = new Set(selected.map(file => file.attachmentId))
    for (const paragraph of doc.content ?? []) paragraph.content = paragraph.content?.filter(node =>
      node.type !== "botAttachment" || ids.delete(node.attrs?.attachmentId))
    for (const file of selected) if (file.attachmentId && ids.delete(file.attachmentId)) {
      const paragraph = doc.content!.at(-1)!
      ;(paragraph.content ??= []).push({ type: "botAttachment", attrs: { attachmentId: file.attachmentId, label: file.filename } })
    }
    return { doc, mentions: saved?.mentions ?? [] }
  }
  const source = read(sourceKey, sourceText, files)
  const prior = read(targetKey, previousText, previousFiles)
  const paragraphs = prior.doc.content!
  const added = source.doc.content!
  if (previousText && sourceText && finalText === previousText + "\n\n" + sourceText)
    paragraphs.push({ type: "paragraph" }, ...added)
  else if (finalText === sourceText && !previousFiles.length) paragraphs.splice(0, paragraphs.length, ...added)
  else {
    const paragraph = paragraphs.at(-1)!
    ;(paragraph.content ??= []).push(...(added[0]?.content ?? []))
    paragraphs.push(...added.slice(1))
  }
  const parts = botEditorParts(prior.doc)
  if (parts.map(p => p.type === "text" ? p.text : "").join("") !== finalText)
    throw new Error("草稿位置已变化，请重新选择目标。")
  const error = saveBotEditorLayout(targetKey, { doc: prior.doc, parts, text: finalText, mentions: prior.mentions, from: 1, to: 1 })
  if (error) throw new Error(error)
}

export function botSubmissionParts(key: string, text: string, files: readonly FileAttachment[], raw = text,
  edits: readonly { start: number; end: number; text: string }[] = [], workspace?: string | null) {
  const saved = loadBotEditorLayout(key, text)
  if (!files.length || files.some(f => !f.botInputId && !f.originalUnavailable) ||
      (!saved && !edits.length && files.every(f => !f.attachmentId && !f.originalUnavailable))) return
  const items = files.map((f, index) => {
    const receipt = f.botInputId ?? "excerpt-" + (index + 1)
    return { ...f, attachmentId: f.attachmentId ?? receipt, receipt }
  })
  const selected = new Map(items.map(f => [f.attachmentId, f.receipt]))
  const parts = (saved?.parts ?? [{ type: "text" as const, text }])
    .filter(p => p.type === "text" || selected.has(p.attachmentId))
  return resolveSubmissionParts(replaceSubmissionText(parts, raw), items, raw, edits, workspace)
    .map(p => p.type === "attachment" ? { ...p, attachmentId: selected.get(p.attachmentId)! } : p)
}
