import type { JSONContent } from "@tiptap/core"
import type { BotMessageMention } from "../../../shared/bots/contracts"
import { parseBotMessageMentions } from "../../../shared/bots/message-mentions"
import { validGroupMentions, type BotGroupMention } from "./bot-group-mentions"

// Adapted from Grok's rich-text-editor.tsx: a plain prompt with inline mention atoms,
// native history and paragraph serialization. Durable state remains the existing draft.
export function groupEditorContent(
  text: string,
  mentions: readonly BotGroupMention[]
): JSONContent {
  return mentionEditorContent(text, validGroupMentions(text, mentions))
}

export function mentionEditorContent(text: string, mentions: readonly (BotGroupMention | BotMessageMention)[]): JSONContent {
  const content: JSONContent[] = [{ type: "paragraph", content: [] }]
  const append = (value: string) => {
    value.split("\n").forEach((line, index) => {
      if (index) content.push({ type: "paragraph", content: [] })
      if (line) content.at(-1)!.content!.push({ type: "text", text: line })
    })
  }
  let offset = 0
  for (const mention of mentions) {
    append(text.slice(offset, mention.start))
    content.at(-1)!.content!.push({
      type: "groupMention",
      attrs: "kind" in mention && mention.kind === "group"
        ? { kind: "group", groupId: mention.groupId, groupSource: mention.groupSource ?? null, label: mention.label }
        : { botId: mention.botId, label: mention.label }
    })
    offset = mention.end
  }
  append(text.slice(offset))
  return { type: "doc", content }
}

/** Private chat shares the atom/clipboard model; selected IDs remain the existing message contract. */
export function privateEditorContent(text: string, mentions: readonly BotMessageMention[]): JSONContent {
  return mentionEditorContent(text, parseBotMessageMentions(text, mentions))
}

export function privateEditorDraft(doc: JSONContent): { text: string; mentions: BotMessageMention[] } {
  const draft = mentionEditorDraft(doc)
  return { text: draft.text, mentions: parseBotMessageMentions(draft.text, draft.mentions) }
}

export function groupEditorDraft(doc: JSONContent): { text: string; mentions: BotGroupMention[] } {
  const draft = mentionEditorDraft(doc)
  return { text: draft.text, mentions: draft.mentions.filter((item): item is BotGroupMention => !("kind" in item)) }
}

export function mentionEditorDraft(doc: JSONContent): { text: string; mentions: (BotGroupMention | BotMessageMention)[] } {
  let text = ""
  const mentions: (BotGroupMention | BotMessageMention)[] = []
  const visit = (node: JSONContent) => {
    if (node.type === "text") text += node.text ?? ""
    else if (node.type === "botAttachment") return
    else if (node.type === "hardBreak") text += "\n"
    else if (node.type === "pastedText") text += String(node.attrs?.text ?? "")
    else if (node.type === "groupMention" && typeof node.attrs?.label === "string") {
      const { label, botId } = node.attrs
      const start = text.length
      text += `@${label}`
      if (node.attrs.kind === "group" && typeof node.attrs.groupId === "string")
        mentions.push({ start, end: text.length, kind: "group", groupId: node.attrs.groupId, ...(node.attrs.groupSource ? { groupSource: node.attrs.groupSource } : {}), label })
      else if (botId === null || typeof botId === "string")
        mentions.push({ start, end: text.length, botId, label })
    } else node.content?.forEach(visit)
  }
  doc.content?.forEach((node, index) => {
    if (index) text += "\n"
    visit(node)
  })
  return { text, mentions }
}

/** Renderer state contains local selection IDs only. IPC receives immutable Bot receipt IDs. */
export function botEditorParts(doc: JSONContent, boundaries?: number[]): import("../../../shared/attachment-message-v2").AttachmentPartV2[] {
  let offset = 0
  const parts: import("../../../shared/attachment-message-v2").AttachmentPartV2[] = []
  const append = (text: string) => {
    offset += text.length
    const last = parts.at(-1)
    if (last?.type === "text") last.text += text
    else if (text) parts.push({ type: "text", text })
  }
  const visit = (node: JSONContent) => {
    if (node.type === "botAttachment") {
      boundaries?.push(offset)
      parts.push({ type: "attachment", attachmentId: String(node.attrs?.attachmentId) })
    }
    else if (node.type === "groupMention") append("@" + node.attrs?.label)
    else if (node.type === "pastedText") {
      boundaries?.push(offset)
      append(String(node.attrs?.text ?? ""))
      boundaries?.push(offset)
    }
    else if (node.type === "hardBreak") append("\n")
    else if (node.type === "text") append(node.text ?? "")
    else node.content?.forEach(visit)
  }
  doc.content?.forEach((node, index) => { if (index) append("\n"); visit(node) })
  return parts
}
