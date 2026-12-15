import type { JSONContent } from "@tiptap/core"
import { botEditorParts, mentionEditorContent, mentionEditorDraft } from "./bot-editor-document"
import type { BotGroupMention, BotMessageMention } from "../../../shared/bots/contracts"
import { attachmentDisplayName, type FileAttachment } from "../../../shared/file-attachment"
import type { AttachmentPartV2 } from "../../../shared/attachment-message-v2"
import type { AtFileEdit } from "../features/mentions/atFileAttachments"
import { replaceSubmissionText, resolveSubmissionParts } from "./ordered-submission"

export interface BotEditorLayout {
  doc: JSONContent
  parts: AttachmentPartV2[]
  text: string
  mentions: unknown[]
  from: number
  to: number
  handoffLabel?: string
}

const unsaved = new Map<string, BotEditorLayout>()
const resetListeners = new Map<string, Set<() => void>>()

export function observeBotLayoutReset(key: string, callback: () => void) {
  const listeners = resetListeners.get(key) ?? new Set<() => void>()
  listeners.add(callback)
  resetListeners.set(key, listeners)
  return () => {
    listeners.delete(callback)
    if (!listeners.size) resetListeners.delete(key)
  }
}

export function clearBotEditorLayout(key: string) {
  unsaved.delete(key)
  try { globalThis.localStorage?.removeItem("bot-editor-v2:" + key) } catch { /* storage unavailable */ }
  for (const callback of resetListeners.get(key) ?? []) callback()
}

export function pruneBotEditorLayouts(hostId: string, groupIds: readonly string[]) {
  const prefix = JSON.stringify([hostId]).slice(0, -1) + ","
  const keep = new Set(groupIds.map(id => JSON.stringify([hostId, id])))
  const keys = new Set([...unsaved.keys(), ...resetListeners.keys()])
  const storage = globalThis.localStorage
  for (let i = 0; i < (storage?.length ?? 0); i++) {
    const key = storage.key(i)
    if (key?.startsWith("bot-editor-v2:" + prefix)) keys.add(key.slice("bot-editor-v2:".length))
  }
  for (const key of keys) if (key.startsWith(prefix) && !keep.has(key)) clearBotEditorLayout(key)
}

export function saveBotEditorLayout(key: string | undefined, layout: BotEditorLayout) {
  if (!key) return
  const storageKey = "bot-editor-v2:" + key
  try {
    // The new-chat composer keeps plain text in the session, including after the last removal.
    if ((key !== "new:local" && layout.text) || layout.parts.some(p => p.type === "attachment"))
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
    const mentionFields = ["start", "end", "label", "botId", "kind", "groupId", "groupSource"]
    if (layout?.text === text && Array.isArray(layout.parts) && layout.doc?.type === "doc" &&
        (!mentions || JSON.stringify(layout.mentions, mentionFields) === JSON.stringify(mentions, mentionFields))) return layout
  } catch { /* Read legacy plain drafts when local storage is unavailable. */ }
  return undefined
}

/** Order the preflight copy only. Snapshot and excerpt identities stay in selection order. */
export function botPreflightFiles(files: FileAttachment[], parts?: readonly AttachmentPartV2[]) {
  if (!parts) return files
  const rank = new Map(parts.flatMap(p => p.type === "attachment" ? [p.attachmentId] : [])
    .map((id, index) => [id, index]))
  return files.map((file, index) => ({
    file, at: rank.get(file.botInputId ?? "excerpt-" + (index + 1)) ?? rank.size
  })).sort((a, b) => a.at - b.at).map(item => item.file)
}

export function botAttachmentLabels(files: readonly FileAttachment[]) {
  return Object.fromEntries(files.map((f, i) => [f.botInputId ?? "excerpt-" + (i + 1), attachmentDisplayName(f)]))
}

/** Move selection positions together with the exact files accepted by the destination. */
export function transferBotEditorLayout(sourceKey: string, targetKey: string, sourceText: string, previousText: string,
  finalText: string, files: readonly FileAttachment[], previousFiles: readonly FileAttachment[],
  previousMentions: (BotGroupMention | BotMessageMention)[] = [], handoffLabel?: string) {
  if (files.some(file => !file.attachmentId)) return
  const original = loadBotEditorLayout(targetKey, previousText, previousMentions)
  if (!files.length && (finalText === previousText ||
    !original?.parts.some(part => part.type === "attachment"))) return
  const read = (saved: BotEditorLayout | undefined, text: string, selected: readonly FileAttachment[],
    mentions: (BotGroupMention | BotMessageMention)[], preservePending = false) => {
    const doc = structuredClone(saved?.doc ?? mentionEditorContent(text, mentions))
    const ids = new Set(selected.map(file => file.attachmentId))
    // The destination may already own positions for jobs awaiting a read or reselection.
    // These atoms carry no authority. botSubmissionParts still requires a selected file.
    const seen = new Set<string>()
    for (const paragraph of doc.content ?? []) paragraph.content = paragraph.content?.filter(node => {
      if (node.type !== "botAttachment") return true
      const id = node.attrs?.attachmentId
      if (!id || seen.has(id)) return false
      seen.add(id)
      return ids.delete(id) || (preservePending && !files.some(file => file.attachmentId === id))
    })
    for (const file of selected) if (file.attachmentId && ids.delete(file.attachmentId)) {
      const paragraph = doc.content!.at(-1)!
      ;(paragraph.content ??= []).push({ type: "botAttachment", attrs: { attachmentId: file.attachmentId, label: file.filename } })
    }
    return doc
  }
  const source = read(loadBotEditorLayout(sourceKey, sourceText), sourceText, files, [])
  const prior = read(original, previousText, previousFiles, previousMentions, true)
  const paragraphs = prior.content!
  const added = source.content!
  // A file-only handoff can omit whitespace while keeping every selected atom.
  const anchors = (nodes: JSONContent[]) => nodes.flatMap(node => node.content ?? []).filter(node => node.type === "botAttachment")
  if (previousText && sourceText && finalText === previousText + "\n\n" + sourceText)
    paragraphs.push({ type: "paragraph" }, ...added)
  else if (finalText === previousText && !sourceText.trim()) {
    const last = paragraphs.at(-1)!
    ;(last.content ??= []).push(...anchors(added))
  } else if (finalText === sourceText && !previousText.trim()) {
    const kept = anchors(paragraphs)
    paragraphs.splice(0, paragraphs.length, ...added)
    ;(paragraphs[0].content ??= []).unshift(...kept)
  }
  else {
    const paragraph = paragraphs.at(-1)!
    ;(paragraph.content ??= []).push(...(added[0]?.content ?? []))
    paragraphs.push(...added.slice(1))
  }
  const parts = botEditorParts(prior)
  if (parts.map(p => p.type === "text" ? p.text : "").join("") !== finalText)
    throw new Error("草稿位置已变化，请重新选择目标。")
  const layout = { doc: prior, parts, text: finalText, mentions: mentionEditorDraft(prior).mentions,
    from: 1, to: 1, handoffLabel }
  const error = saveBotEditorLayout(targetKey, layout)
  const rollback = () => {
    if (JSON.stringify(loadBotEditorLayout(targetKey, finalText)) !== JSON.stringify(layout)) return
    if (original) saveBotEditorLayout(targetKey, original)
    else clearBotEditorLayout(targetKey)
  }
  if (error) { rollback(); throw new Error(error) }
  return rollback
}

/** Only the staged write has this label. A subsequent editor save owns its own layout. */
export function restoreTransferredBotLayout(key: string, stagedText: string, label: string,
  previous?: BotEditorLayout) {
  if (loadBotEditorLayout(key, stagedText)?.handoffLabel !== label) return
  // Keep the staged layout and recovery intent retryable if this write fails.
  const storageKey = "bot-editor-v2:" + key
  if (previous) localStorage.setItem(storageKey, JSON.stringify(previous))
  else localStorage.removeItem(storageKey)
  unsaved.delete(key)
}

export function botSubmissionParts(key: string, text: string, files: readonly FileAttachment[], raw = text,
  edits: readonly AtFileEdit[] = []) {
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
  return resolveSubmissionParts(replaceSubmissionText(parts, raw), items, raw, edits)
    .map(p => p.type === "attachment" ? { ...p, attachmentId: selected.get(p.attachmentId)! } : p)
}

/** V1 keeps the normalized path. V2 keeps only the whitespace before each file atom. */
export function projectBotMentions(mentions: readonly BotMessageMention[], edits: readonly AtFileEdit[],
  partsText?: string) {
  let shift = partsText === undefined ? 0 : partsText.trimStart().length - partsText.length
  let index = 0
  return mentions.map(mention => {
    while (index < edits.length && edits[index].end <= mention.start) {
      const edit = edits[index++]
      shift += (partsText === undefined ? edit.start + edit.text.length : edit.tokenStart) - edit.end
    }
    return { ...mention, start: mention.start + shift, end: mention.end + shift }
  })
}
