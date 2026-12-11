import { Extension, Node, type JSONContent } from "@tiptap/core"
import Document from "@tiptap/extension-document"
import Paragraph from "@tiptap/extension-paragraph"
import Text from "@tiptap/extension-text"
import HardBreak from "@tiptap/extension-hard-break"
import { Placeholder, UndoRedo } from "@tiptap/extensions"
import { Plugin, TextSelection } from "@tiptap/pm/state"
import type { EditorView } from "@tiptap/pm/view"
import { Slice, type Node as EditorNode } from "@tiptap/pm/model"
import type { BotMessageMention } from "../../../shared/bots/contracts"
import { parseBotMessageMentions } from "../../../shared/bots/message-mentions"
import { validGroupMentions, type BotGroupMention } from "./bot-group-mentions"

/** Insert the text part through the editor's normal parser; consume a file gesture only once. */
export function pasteBotEditorFiles(view: Pick<EditorView, "pasteText">, event: ClipboardEvent,
  attach: (files: File[]) => void): boolean {
  const files = Array.from(event.clipboardData?.files ?? [])
  if (!files.length) return false
  event.preventDefault()
  const text = event.clipboardData?.getData("text/plain")
  if (text) view.pasteText(text)
  attach(files)
  return true
}

// Adapted from Grok's rich-text-editor.tsx: a plain prompt with inline mention atoms,
// native history and paragraph serialization. Durable state remains the existing draft.
export function groupEditorContent(
  text: string,
  mentions: readonly BotGroupMention[]
): JSONContent {
  return mentionEditorContent(text, validGroupMentions(text, mentions))
}

function mentionEditorContent(text: string, mentions: readonly (BotGroupMention | BotMessageMention)[]): JSONContent {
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

function mentionEditorDraft(doc: JSONContent): { text: string; mentions: (BotGroupMention | BotMessageMention)[] } {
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

export function groupEditorOffset(doc: EditorNode, position: number): number {
  return doc.textBetween(0, position, "\n", (node) =>
    node.type.name === "groupMention" ? `@${node.attrs.label}` : node.type.name === "botAttachment" ? "" :
      node.type.name === "pastedText" ? String(node.attrs.text) : "\n"
  ).length
}

/** Renderer state contains local selection IDs only. IPC receives immutable Bot receipt IDs. */
export function botEditorParts(doc: JSONContent): import("../../../shared/attachment-message-v2").AttachmentPartV2[] {
  const parts: import("../../../shared/attachment-message-v2").AttachmentPartV2[] = []
  const append = (text: string) => {
    const last = parts.at(-1)
    if (last?.type === "text") last.text += text
    else if (text) parts.push({ type: "text", text })
  }
  const visit = (node: JSONContent) => {
    if (node.type === "botAttachment") parts.push({ type: "attachment", attachmentId: String(node.attrs?.attachmentId) })
    else if (node.type === "groupMention") append("@" + node.attrs?.label)
    else if (node.type === "pastedText") append(String(node.attrs?.text ?? ""))
    else if (node.type === "hardBreak") append("\n")
    else if (node.type === "text") append(node.text ?? "")
    else node.content?.forEach(visit)
  }
  doc.content?.forEach((node, index) => { if (index) append("\n"); visit(node) })
  return parts
}

/** Convert the plain draft cursor into a PM position without placing it inside an atom. */
export function groupEditorPosition(doc: EditorNode, offset: number): number {
  const target = Math.max(0, offset)
  let result: number | undefined, end = 1, plain = 0, seenParagraph = false
  doc.descendants((node, pos) => {
    if (result !== undefined) return false
    if (node.isTextblock) {
      if (seenParagraph) plain++
      seenParagraph = true
      end = pos + 1
      if (plain >= target) { result = end; return false }
    }
    if (!node.isInline) return true
    const length = node.isText ? node.text!.length
      : node.type.name === "groupMention" ? `@${node.attrs.label}`.length
        : node.type.name === "pastedText" ? String(node.attrs.text).length : node.type.name === "botAttachment" ? 0 : 1
    end = pos + node.nodeSize
    if (target <= plain + length)
      result = node.isText ? pos + Math.max(0, target - plain) : target <= plain ? pos : end
    plain += length
    return false
  })
  return result ?? end
}

/** Match Grok's Mention backspace: return to the trigger without retaining its recipient ID. */
export function groupEditorDeleteMention(
  view: Pick<EditorView, "state" | "dispatch">,
  backward: boolean
): boolean {
  const { state } = view
  const { $from, empty, from } = state.selection
  const node = backward ? $from.nodeBefore : $from.nodeAfter
  if (!empty || node?.type.name !== "groupMention") return false
  const start = backward ? from - node.nodeSize : from
  const transaction = state.tr.delete(start, start + node.nodeSize)
  if (backward) transaction.insertText("@", start)
  view.dispatch(transaction)
  return true
}

export const GroupMentionNode = Node.create({
  name: "groupMention",
  group: "inline",
  inline: true,
  atom: true,
  selectable: false,
  addAttributes: () => ({ botId: { default: null }, label: { default: "" }, kind: { default: null }, groupId: { default: null }, groupSource: { default: null } }),
  // Clipboard/drag HTML is never a source of recipient authority.
  parseHTML: () => [],
  renderText: ({ node }) => `@${node.attrs.label}`,
  renderHTML: ({ node }) => ["span", { "data-group-mention": "" }, `@${node.attrs.label}`],
  addKeyboardShortcuts() {
    return {
      Backspace: () => groupEditorDeleteMention(this.editor.view, true),
      Delete: () => groupEditorDeleteMention(this.editor.view, false)
    }
  },
  addProseMirrorPlugins() {
    return [
      new Plugin({
        filterTransaction: (transaction) => {
          if (!transaction.docChanged) return true
          const draft = mentionEditorDraft(transaction.doc.toJSON())
          return draft.text.length <= 30_000 && draft.mentions.length <= 128
        }
      })
    ]
  }
})

// Grok's editor plugins: keep typed/pasted content visible and preserve Mac line
// navigation across hard breaks and mention atoms without custom DOM selection.
export function groupEditorLineBoundary(
  parent: EditorNode,
  offset: number,
  direction: "forward" | "backward"
): number {
  let boundary = direction === "backward" ? 0 : parent.content.size
  let found = false
  parent.forEach((node, position) => {
    if (node.type.name !== "hardBreak") return
    if (direction === "backward" && position + node.nodeSize <= offset)
      boundary = position + node.nodeSize
    if (direction === "forward" && !found && position >= offset) {
      boundary = position
      found = true
    }
  })
  return boundary
}

export function groupEditorMotionPlugin() {
  return new Plugin({
    appendTransaction(transactions, _previous, state) {
      return transactions.some((item) => item.docChanged) &&
        state.selection.empty &&
        !transactions.some((item) => item.scrolledIntoView)
        ? state.tr.scrollIntoView()
        : null
    },
    props: {
      handleKeyDown(view, event) {
        if (
          typeof navigator === "undefined" ||
          !/mac/i.test(navigator.platform) ||
          !event.ctrlKey ||
          event.metaKey ||
          event.altKey ||
          event.isComposing ||
          view.composing ||
          event.keyCode === 229
        )
          return false
        const key = event.key.toLowerCase()
        if (key !== "a" && key !== "e") return false
        const { state } = view
        const head = state.selection.$head
        if (!head.parent.isTextblock) return false
        const position =
          head.start() +
          groupEditorLineBoundary(
            head.parent,
            head.parentOffset,
            key === "e" ? "forward" : "backward"
          )
        view.dispatch(
          state.tr
            .setSelection(
              TextSelection.create(
                state.doc,
                event.shiftKey ? state.selection.anchor : position,
                position
              )
            )
            .scrollIntoView()
        )
        return true
      }
    }
  })
}

const GroupEditorMotion = Extension.create({
  name: "groupEditorMotion",
  addProseMirrorPlugins: () => [groupEditorMotionPlugin()]
})

const BotAttachmentNode = Node.create({
  name: "botAttachment", group: "inline", inline: true, atom: true, selectable: true,
  addAttributes: () => ({ attachmentId: { default: "" }, label: { default: "附件" }, ordinal: { default: 1 } }),
  parseHTML: () => [],
  renderText: ({ node }) => `[附件 ${node.attrs.ordinal}]`,
  renderHTML: ({ node }) => ["span", { class: "bot-composer-mention", "data-bot-attachment": "", contenteditable: "false" }, `[附件 ${node.attrs.ordinal}]`],
  addProseMirrorPlugins: () => [new Plugin({
    appendTransaction(transactions, _previous, state) {
      if (!transactions.some(transaction => transaction.docChanged)) return null
      const update = state.tr
      let ordinal = 0
      state.doc.descendants((node, position) => {
        if (node.type.name === "botAttachment" && ++ordinal !== node.attrs.ordinal)
          update.setNodeMarkup(position, undefined, { ...node.attrs, ordinal })
      })
      return update.docChanged ? update.setMeta("addToHistory", false) : null
    }
  })]
})

const PastedTextNode = Node.create({
  name: "pastedText", group: "inline", inline: true, atom: true,
  addAttributes: () => ({ text: { default: "" } }),
  parseHTML: () => [],
  renderText: ({ node }) => String(node.attrs.text),
  renderHTML: ({ node }) => ["details", { class: "bot-pasted-text", contenteditable: "false" },
    ["summary", {}, `粘贴的文本（${String(node.attrs.text).length} 字）`], ["pre", {}, String(node.attrs.text)]]
})

export function groupEditorClipboardPlugin() {
  return new Plugin({
    props: {
      clipboardTextParser(text, context) {
        // PM's default parser collapses consecutive newlines. Keep the prompt's
        // exact paragraphs, then use native paste selection/history semantics.
        const normalized = text.replace(/\r\n?/g, "\n")
        if (normalized.length >= 1000 && context.doc.type.schema.nodes.pastedText) {
          const atom = context.doc.type.schema.nodeFromJSON({ type: "doc", content: [
            { type: "paragraph", content: [{ type: "pastedText", attrs: { text: normalized } }] }
          ] })
          return Slice.maxOpen(atom.content)
        }
        const doc = context.doc.type.schema.nodeFromJSON(
          groupEditorContent(text.replace(/\r\n?/g, "\n"), [])
        )
        return Slice.maxOpen(doc.content)
      }
    }
  })
}

const GroupEditorClipboard = Extension.create({
  name: "groupEditorClipboard",
  addProseMirrorPlugins: () => [groupEditorClipboardPlugin()]
})

/** Same editor primitives as Grok; omit its unrelated formatting/reference extensions. */
export function groupEditorExtensions(mention = GroupMentionNode) {
  return [
    Document,
    Paragraph,
    Text,
    HardBreak,
    BotAttachmentNode,
    PastedTextNode,
    UndoRedo.configure({ newGroupDelay: 100 }),
    GroupEditorMotion,
    GroupEditorClipboard,
    Placeholder.configure({ placeholder: "发消息，或 @ 提及 Bot…" }),
    mention
  ]
}
