import { Extension, Node } from "@tiptap/core"
import Document from "@tiptap/extension-document"
import Paragraph from "@tiptap/extension-paragraph"
import Text from "@tiptap/extension-text"
import HardBreak from "@tiptap/extension-hard-break"
import { Placeholder, UndoRedo } from "@tiptap/extensions"
import { Plugin, TextSelection, type EditorState, type Transaction } from "@tiptap/pm/state"
import { isHistoryTransaction } from "@tiptap/pm/history"
import type { EditorView } from "@tiptap/pm/view"
import { Slice, type Node as EditorNode } from "@tiptap/pm/model"
import { groupEditorContent, mentionEditorDraft } from "./bot-editor-document"
import { pasteCharacterCount } from "./inline-composer"
export { botEditorParts, groupEditorContent, privateEditorContent, privateEditorDraft, groupEditorDraft } from "./bot-editor-document"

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

export function groupEditorOffset(doc: EditorNode, position: number): number {
  return doc.textBetween(0, position, "\n", (node) =>
    node.type.name === "groupMention" ? `@${node.attrs.label}` : node.type.name === "botAttachment" ? "" :
      node.type.name === "pastedText" ? String(node.attrs.text) : "\n"
  ).length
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

export const BOT_EDITOR_TEXT_LIMIT = 30_000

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
          return draft.text.length <= BOT_EDITOR_TEXT_LIMIT && draft.mentions.length <= 128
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

function skipAttachments(doc: EditorNode, position: number, direction: number) {
  for (;;) {
    const point = doc.resolve(position)
    const next = direction < 0 ? point.nodeBefore : point.nodeAfter
    if (next?.type.name !== "botAttachment") return position
    position += direction * next.nodeSize
  }
}

/** A drop can be accepted before the lazy editor exposes its insertion control.
 * An empty draft has one unambiguous boundary. Never reorder an existing layout
 * or assign positions to typed @paths that are resolved separately at submit. */
export function restoreEmptyBotCards(tr: Transaction, ids: readonly string[]) {
  if (!ids.length || tr.doc.childCount !== 1 || tr.doc.firstChild?.childCount !== 0) return
  const atoms = ids.map(attachmentId => tr.doc.type.schema.node("botAttachment", { attachmentId }))
  tr.insert(1, atoms).setSelection(TextSelection.atEnd(tr.doc))
}

/** Keep a mixed paste adjacent in ProseMirror history even when the cursor
 * skipped existing invisible cards after replacing the selected text. */
export function appendAtBotCards(state: EditorState, ids: readonly string[]) {
  const { doc, selection } = state
  if (!selection.empty) return
  const from = skipAttachments(doc, selection.head, -1)
  if (from === selection.head) return
  const cards = doc.slice(from, selection.head).content
  const added = ids.map(attachmentId => state.schema.node("botAttachment", { attachmentId }))
  return state.tr.replaceWith(from, selection.head, [...cards.content, ...added]).scrollIntoView()
}

/** Let the normal keymaps and browser handle the next visible character, including IME and emoji. */
export function skipBotAttachmentKey(view: EditorView, event: KeyboardEvent) {
  const { selection, doc } = view.state
  const arrow = event.key === "ArrowLeft" || event.key === "ArrowRight"
  if (!arrow && event.key !== "Backspace" && event.key !== "Delete") return false
  if (!selection.empty && !(arrow && event.shiftKey)) return false
  const direction = event.key === "ArrowLeft" || event.key === "Backspace" ? -1 : 1
  const head = skipAttachments(doc, selection.head, direction)
  if (head === selection.head) return false
  if (head === 1 || head === doc.content.size - 1) return true
  const anchor = selection.empty ? head : selection.anchor
  view.dispatch(view.state.tr.setSelection(TextSelection.create(doc, anchor, head))
    .setMeta("skipBotAttachment", true))
  return false
}

export function botAttachmentPlugin() {
  return new Plugin({
    appendTransaction(transactions, previous, state) {
      const { selection, doc } = state
      if (!transactions.some(tr => tr.docChanged)) {
        // Select only visible endpoints, even for Ctrl+A. A cut moves files
        // strictly inside the selected text, never those touching its edges.
        if (transactions.some(tr => tr.getMeta("skipBotAttachment"))) return null
        // Home, mouse clicks and arrow keys may land on either side of invisible
        // atoms. Use the same right affinity as the textarea at a shared offset.
        if (selection.empty) {
          if (!transactions.some(tr => tr.selectionSet)) return null
          const at = skipAttachments(doc, selection.head, 1)
          return at === selection.head ? null : state.tr.setSelection(TextSelection.create(doc, at))
        }
        const left = Math.max(1, selection.from)
        const right = Math.min(doc.content.size - 1, selection.to)
        const from = skipAttachments(doc, left, 1)
        const to = skipAttachments(doc, right, -1)
        if (from === left && to === right) return null
        return state.tr.setSelection(selection.anchor <= selection.head
          ? TextSelection.create(doc, from, Math.max(from, to))
          : TextSelection.create(doc, Math.max(from, to), from))
      }
      // Typing over a selection, pasting or joining lines can remove invisible
      // anchors. Reinsert them in the same history event as the text edit.
      if (transactions.some(tr => isHistoryTransaction(tr) || tr.getMeta("removeBotAttachments")))
        return null
      // Chrome can commit the first keystroke on the left of a zero-width card
      // before selectionchange. Keep the same right affinity as a pointer click.
      const prior = previous.doc.firstChild
      const paragraph = doc.firstChild
      if (previous.doc.childCount === 1 && doc.childCount === 1 && prior?.childCount &&
          paragraph?.childCount === prior.childCount + 1 && selection.empty &&
          prior.content.content.every(node => node.type.name === "botAttachment")) {
        const inserted = paragraph.content.content.findIndex(node => node.isText)
        if (inserted >= 0 && inserted < prior.childCount) {
          const text = paragraph.child(inserted)
          const from = 1 + inserted
          const moved = state.tr.delete(from, from + text.nodeSize)
          if (moved.doc.eq(previous.doc)) {
            moved.insert(1 + prior.childCount, text)
            return moved.setSelection(TextSelection.atEnd(moved.doc))
          }
        }
      }
      const live = new Set<string>()
      state.doc.descendants(node => {
        if (node.type.name === "botAttachment") live.add(node.attrs.attachmentId)
      })
      const update = state.tr
      previous.doc.descendants((node, position) => {
        if (node.type.name !== "botAttachment" || live.has(node.attrs.attachmentId)) return
        const at = transactions.reduce((pos, tr) => tr.mapping.map(pos, -1), position)
        // AllSelection may map the entire document to its outer boundary.
        const inside = TextSelection.near(doc.resolve(at)).from
        update.insert(update.mapping.map(inside), node)
      })
      // Backspace temporarily steps over an atom to delete the preceding
      // character. Once that edit lands, type or insert after the card again.
      if (update.selection.empty) {
        const head = update.selection.head
        const at = skipAttachments(update.doc, head, 1)
        if (at !== head) update.setSelection(TextSelection.create(update.doc, at))
      }
      return update.docChanged || update.selectionSet ? update : null
    }
  })
}

const BotAttachmentNode = Node.create({
  name: "botAttachment", group: "inline", inline: true, atom: true, selectable: false,
  addAttributes: () => ({ attachmentId: { default: "" }, label: { default: "附件" } }),
  parseHTML: () => [],
  renderText: () => "",
  // Chromium collapses display:none into the preceding text node while typing.
  // Keep distinct DOM positions on both sides without painting any content.
  renderHTML: () => ["span", {
    "data-bot-attachment": "", "aria-hidden": "true", contenteditable: "false",
    style: "display:inline-block;width:0;height:0;overflow:hidden"
  }],
  addProseMirrorPlugins: () => [botAttachmentPlugin()]
})

const PastedTextNode = Node.create({
  name: "pastedText", group: "inline", inline: true, atom: true,
  addAttributes: () => ({ text: { default: "" } }),
  parseHTML: () => [],
  renderText: ({ node }) => String(node.attrs.text),
  renderHTML: ({ node }) => ["details", { class: "bot-pasted-text", contenteditable: "false" },
    ["summary", {}, `粘贴的文本（${pasteCharacterCount(String(node.attrs.text))} 字符）`], ["pre", {}, String(node.attrs.text)]]
})

export function groupEditorClipboardPlugin() {
  return new Plugin({
    props: {
      clipboardTextParser(text, context) {
        // PM's default parser collapses consecutive newlines. Keep the prompt's
        // exact paragraphs, then use native paste selection/history semantics.
        const normalized = text.replace(/\r\n?/g, "\n")
        if (pasteCharacterCount(normalized) > 1000 && context.doc.type.schema.nodes.pastedText) {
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
