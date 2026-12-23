import {
  createContext,
  useContext,
  useEffect,
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type CSSProperties,
  type RefObject
} from "react"
import {
  EditorContent,
  NodeViewWrapper,
  ReactNodeViewRenderer,
  useEditor,
  type NodeViewProps
} from "@tiptap/react"
import type { EditorView } from "@tiptap/pm/view"
import { EditorState, TextSelection } from "@tiptap/pm/state"
import { closeHistory, isHistoryTransaction } from "@tiptap/pm/history"
import { retainDocumentForUndo } from "@/lib/draft-document-tickets"
import { BotUndoFiles } from "@/lib/bot-undo-files"
import { FileText, Users } from "lucide-react"
import type { BotDefinition, BotMessageMention } from "../../../../shared/bots/contracts"
import type { BotGroupTarget } from "../../../../shared/bots/im-channel"
import { groupMentionQuery, type BotGroupMention } from "@/lib/bot-group-mentions"
import {
  appendAtBotCards,
  botEditorParts,
  BOT_EDITOR_TEXT_LIMIT,
  GroupMentionNode,
  groupEditorContent,
  groupEditorDraft,
  groupEditorExtensions,
  groupEditorOffset,
  groupEditorPosition,
  pasteBotEditorFiles,
  privateEditorContent,
  privateEditorDraft,
  restoreEmptyBotCards,
  skipBotAttachmentKey
} from "@/lib/bot-group-editor"
import type { AtFileSuggestion } from "@/features/mentions/useAtFileMentions"
import { BotAvatar } from "./BotAvatar"
import { BotMentionLabel } from "./BotMentionLabel"
import { readComposerPaste, type ComposerFileInput } from "@/lib/composer-file-jobs"
import { toast } from "sonner"
import { loadBotEditorLayout, observeBotLayoutReset, saveBotEditorLayout } from "@/lib/bot-editor-layout"
import type { FileAttachment } from "../../../../shared/file-attachment"

export interface BotGroupInputControl {
  insertAttachments?(ids: string[], range?: { start: number; end: number }): void
  removeAttachment?(id: string): boolean
  focus(): void
  readonly selectionStart: number
  readonly composing?: boolean
  readonly form?: HTMLFormElement | null
  readonly value?: string
  setSelectionRange(start: number, end: number): void
}
const MentionMembers = createContext<readonly BotDefinition[]>([])

function MentionView({ node, selected }: NodeViewProps) {
  const members = useContext(MentionMembers)
  const mention = node.attrs.kind === "group"
    ? { start: 0, end: 0, kind: "group" as const, groupId: node.attrs.groupId, groupSource: node.attrs.groupSource ?? undefined, label: node.attrs.label }
    : { start: 0, end: 0, botId: node.attrs.botId, label: node.attrs.label }
  return (
    <NodeViewWrapper
      as="span"
      contentEditable={false}
      className="bot-composer-mention"
      data-selected={selected}
    >
      <BotMentionLabel mention={mention} bot={members.find((bot) => bot.id === ("botId" in mention ? mention.botId : undefined))} />
    </NodeViewWrapper>
  )
}

const extensions = groupEditorExtensions(
  GroupMentionNode.extend({
    addNodeView: () => ReactNodeViewRenderer(MentionView)
  })
)

type Mention = BotGroupMention | BotMessageMention
interface InputProps<M extends Mention> {
  layoutKey?: string
  ariaLabel?: string
  attachments?: FileAttachment[]
  updateAttachments?(files: FileAttachment[]): void
  pendingRemoved?(id: string): string | undefined
  pendingRestored?(id: string, filename: string): void
  pendingAttachmentIds?: string[]
  text: string
  mentions: M[]
  members: BotDefinition[]
  placeholder?: string
  inputRef: RefObject<BotGroupInputControl | null>
  onEdit(patch: { text: string; mentions: M[] }): void
  onLayout?(multiline: boolean, hasText: boolean): void
  onCancelReply(): boolean
  onPasteFiles(files: File[]): void
  onPasteInputs?(inputs: ComposerFileInput[]): void
  onPasteError?(message: string): void
}
interface PrivateInputOptions {
  groups: readonly (Pick<BotGroupTarget, "id" | "name"> & Partial<BotGroupTarget>)[]
  disabled: boolean
  files: readonly AtFileSuggestion[]
  filesOnly?: boolean
  onSelectFile(file: AtFileSuggestion, range: { start: number; end: number }): void
  onKeyDown(event: KeyboardEvent): void
  onCaret(offset: number): void
  className?: string
}

/** Same editor and native history in both conversations; no second send or draft store. */
function BotMentionInput<M extends Mention>({
  text, mentions, members, layoutKey, ariaLabel, attachments, pendingAttachmentIds, updateAttachments, pendingRemoved, pendingRestored, placeholder = "发消息，或 @ 提及 Bot…", inputRef,
  onEdit, onLayout, onCancelReply, onPasteFiles, onPasteInputs, onPasteError, privateChat
}: InputProps<M> & { privateChat?: PrivateInputOptions }) {
  const content = (value: string, selected: M[]) => privateChat
    ? privateEditorContent(value, selected as BotMessageMention[])
    : groupEditorContent(value, selected as BotGroupMention[])
  const draft = (doc: Parameters<typeof groupEditorDraft>[0]) =>
    (privateChat ? privateEditorDraft(doc) : groupEditorDraft(doc)) as { text: string; mentions: M[] }
  const id = useId()
  const retained = useRef(new BotUndoFiles<FileAttachment | string>())
  const syncing = useRef(false)
  const cut = useRef<{ token: string; until: number; slice: import("@tiptap/pm/model").Slice; ids: string[] } | null>(null)
  const files = useRef({ attachments, updateAttachments, pendingRemoved, pendingRestored })
  files.current = { attachments, updateAttachments, pendingRemoved, pendingRestored }
  const [caret, setCaret] = useState(0)
  const [focused, setFocused] = useState(false)
  const [composing, setComposing] = useState(false)
  const [dismissed, setDismissed] = useState<string | null>(null)
  const [selected, setSelected] = useState(0)
  const selectedRef = useRef<HTMLButtonElement | null>(null)
  const current = useRef({ onEdit, onLayout, onCancelReply, onPasteFiles, onPasteInputs, onPasteError, privateChat, draft })
  current.current = { onEdit, onLayout, onCancelReply, onPasteFiles, onPasteInputs, onPasteError, privateChat, draft }
  const measureLayout = useRef<() => void>(() => {})
  const actions = useRef<{ key(view: EditorView, event: KeyboardEvent): boolean }>({
    key: () => false
  })
  const [initial] = useState(() => loadBotEditorLayout(layoutKey, text, mentions)?.doc ?? content(text, mentions))
  const editor = useEditor({
    extensions,
    content: initial,
    immediatelyRender: false,
    shouldRerenderOnTransaction: false,
    editorProps: {
      attributes: {
        class: "bot-group-editor",
        role: "textbox",
        "aria-label": ariaLabel ?? (privateChat ? "私聊消息" : "群聊消息"),
        "aria-multiline": "true"
      },
      handleKeyDown: (view, event) => actions.current.key(view, event),
      handlePaste: (view, event) => {
        const saved = cut.current
        if (saved && saved.until >= Date.now() && event.clipboardData?.getData("application/x-cmb-editor-cut") === saved.token) {
          cut.current = null
          const live = botEditorParts(view.state.doc.toJSON())
          if (!live.some(p => p.type === "attachment" && saved.ids.includes(p.attachmentId))) {
            event.preventDefault()
            view.dispatch(view.state.tr.replaceSelection(saved.slice).setMeta("botCutRestore", true).scrollIntoView())
            return true
          }
        }
        const { onPasteInputs, onPasteError } = current.current
        // A filtered text transaction must not leave a second, file-only edit
        // that replaces the still-selected words. Check before requesting pixels.
        const pasted = event.clipboardData?.getData("text/plain").replace(/\r\n?/g, "\n")
        if (pasted) {
          const remaining = current.current.draft(view.state.tr.deleteSelection().doc.toJSON()).text
          if (remaining.length + pasted.length > BOT_EDITOR_TEXT_LIMIT) {
            event.preventDefault()
            ;(onPasteError ?? toast.error)("粘贴后消息超过 30000 字符，已保留原草稿。")
            return true
          }
        }
        if (!onPasteInputs || !event.clipboardData) return pasteBotEditorFiles(view, event, current.current.onPasteFiles)
        const paste = readComposerPaste(event.clipboardData, event.isTrusted)
        if (!paste.handled) return false
        event.preventDefault()
        // A mixed paste must never undo the preceding keystroke with its files.
        view.dispatch(closeHistory(view.state.tr))
        if (paste.text) view.pasteText(paste.text)
        void paste.inputs.then(onPasteInputs).catch(cause => (onPasteError ?? toast.error)(
          cause instanceof Error ? cause.message : "剪贴板图片无法读取，请重新粘贴"))
        return true
      },
      handleDrop: (_view, event) => {
        // File drops bubble to the existing composer attachment handler.
        return Boolean(event.dataTransfer?.files.length)
      },
      handleDOMEvents: {
        drop(view, event) {
          // Chromium may dispatch a file drop before selectionchange (e.g. Home).
          // Read the active caret now, before the composer claims attachment slots.
          if (event.dataTransfer?.files.length && view.hasFocus() && !view.composing) {
            const selection = view.dom.ownerDocument.getSelection()
            if (selection?.isCollapsed && selection.anchorNode && view.dom.contains(selection.anchorNode)) {
              const pos = view.posAtDOM(selection.anchorNode, selection.anchorOffset)
              if (pos >= 0 && (view.state.selection.head !== pos || !view.state.selection.empty))
                view.dispatch(view.state.tr.setSelection(TextSelection.near(view.state.doc.resolve(pos))))
            }
          }
          return false
        },
        cut(view, event) {
          if (!event.clipboardData || !view.editable || view.state.selection.empty) return false
          const slice = view.state.selection.content()
          const ids: string[] = []
          slice.content.descendants(node => {
            if (node.type.name === "botAttachment") ids.push(String(node.attrs.attachmentId))
          })
          if (!ids.length) return false
          const token = crypto.randomUUID()
          event.clipboardData.setData("text/plain", view.serializeForClipboard(slice).text)
          event.clipboardData.setData("application/x-cmb-editor-cut", token)
          cut.current = { token, until: Date.now() + 120000, slice, ids }
          event.preventDefault()
          view.dispatch(view.state.tr.deleteSelection()
            .setMeta("removeBotAttachments", true).scrollIntoView())
          return true
        },
        compositionstart: () => {
          setComposing(true)
          return false
        },
        compositionend: () => {
          setComposing(false)
          return false
        }
      }
    },
    onFocus: () => setFocused(true),
    onBlur: () => {
      setFocused(false)
      setDismissed(null)
    },
    onSelectionUpdate: ({ editor: value, transaction }) => {
      const offset = groupEditorOffset(value.state.doc, value.state.selection.from)
      setCaret(offset)
      // Content edits already notify the composer through its draft store. Only
      // selection-only changes need another parent update for file suggestions.
      if (!transaction.docChanged) {
        current.current.privateChat?.onCaret(offset)
        if (!syncing.current) {
          const doc = value.getJSON()
          const error = saveBotEditorLayout(layoutKey, { ...current.current.draft(doc), parts: botEditorParts(doc), doc,
            from: value.state.selection.from, to: value.state.selection.to })
          if (error) (current.current.onPasteError ?? toast.error)(error)
        }
      }
    },
    onUpdate: ({ editor: value, transaction }) => {
      setDismissed(null)
      setCaret(groupEditorOffset(value.state.doc, value.state.selection.from))
      const doc = value.getJSON()
      const before = botEditorParts(transaction.before.toJSON()).flatMap(p => p.type === "attachment" ? [p.attachmentId] : [])
      const parts = botEditorParts(doc)
      const now = parts.flatMap(p => p.type === "attachment" ? [p.attachmentId] : [])
      const binding = files.current
      const attached = binding.attachments ?? []
      let next = attached
      for (const id of before.filter(id => !now.includes(id))) {
        const file = attached.find(f => f.attachmentId === id)
        if (file) {
          // Removing a deferred card releases its original. Undo may restore
          // the position and filename but must obtain a fresh file grant.
          if (file.deferredDocument) {
            retained.current.remember(id, file.filename, file.filename.length * 2)
          } else {
            retained.current.remember(id, file, Math.max(file.size, file.content.length * 2),
              retainDocumentForUndo(file))
          }
          next = next.filter(f => f !== file)
        }
        else {
          const name = binding.pendingRemoved?.(id)
          if (name) retained.current.remember(id, name, name.length * 2)
        }
      }
      for (const id of now.filter(id => !before.includes(id))) {
        const old = retained.current.take(id)
        if (typeof old === "string") binding.pendingRestored?.(id, old)
        else if (old && !next.some(f => f.attachmentId === id)) next = [...next, old]
        else if (!old && (isHistoryTransaction(transaction) || transaction.getMeta("botCutRestore")))
          binding.pendingRestored?.(id, "附件")
      }
      if (next !== attached) binding.updateAttachments?.(next)
      const edited = current.current.draft(doc)
      const error = saveBotEditorLayout(layoutKey, { ...edited, parts, doc, from: value.state.selection.from, to: value.state.selection.to })
      if (error) (current.current.onPasteError ?? toast.error)(error)
      current.current.onEdit(edited)
    }
  })
  const candidateQuery = focused && !composing ? groupMentionQuery(text, caret, mentions) : null
  // Attachments have zero plain-text width. A picker may only replace contiguous
  // text immediately before the caret, never an intervening file or collapsed paste.
  const before = editor?.state.selection.$from.nodeBefore
  const query = candidateQuery && before?.isText &&
    before.text?.endsWith(text.slice(candidateQuery.start, candidateQuery.end)) ? candidateQuery : null
  const queryKey = query ? `${query.start}:${query.end}:${query.query}` : null
  const open = query !== null && queryKey !== dismissed && (!privateChat?.filesOnly || !!privateChat.files.length)
  type Candidate = { key: string; id: string | null; name: string; bot?: BotDefinition; groupId?: string; file?: AtFileSuggestion; source?: "app" | "zhaohu"; description?: string; available?: boolean }
  const identities: Candidate[] = [
    ...(!privateChat ? [{ key: "all", id: null, name: "所有人" }] : []),
    ...members.filter((bot) => !bot.archived && !bot.deleting)
      .map((bot) => ({ key: `bot:${bot.id}`, id: bot.id, name: bot.name, bot })),
    ...(privateChat?.groups ?? []).map((group) => ({ key: `group:${group.source ?? "app"}:${group.id}`, id: null, groupId: group.id, name: group.name, source: group.source ?? "app", description: group.description, available: group.available }))
  ]
  const candidates: Candidate[] = [
    ...identities.filter((item) => !query?.query || item.name.toLocaleLowerCase().includes(query.query.toLocaleLowerCase())),
    ...(privateChat?.files ?? []).map((file) => ({ key: `file:${file.id}`, id: null, name: file.displayPath, file }))
  ]
  const selectedIndex = Math.min(selected, Math.max(0, candidates.length - 1))
  const canChoose = (name: string) =>
    mentions.length < 128 &&
    Boolean(query && text.length - (query.end - query.start) + name.length + 2 <= BOT_EDITOR_TEXT_LIMIT)
  const choose = (candidate: (typeof candidates)[number]) => {
    if (!editor || !query || privateChat?.disabled || candidate.available === false) return
    if (candidate.file) {
      const end = editor.state.selection.from
      privateChat?.onSelectFile(candidate.file, { start: end - (query.end - query.start), end })
      return
    }
    if (!canChoose(candidate.name)) return
    // Active queries contain only text: their plain length is also their PM length.
    const end = editor.state.selection.from
    editor
      .chain()
      .focus()
      .insertContentAt({ from: end - (query.end - query.start), to: end }, [
        { type: "groupMention", attrs: candidate.groupId
          ? { kind: "group", groupId: candidate.groupId, groupSource: candidate.source, label: candidate.name }
          : { botId: candidate.id, label: candidate.name } },
        { type: "text", text: " " }
      ])
      .run()
    setDismissed(queryKey)
  }
  actions.current.key = (view, event) => {
    if (event.isComposing || view.composing || composing || event.keyCode === 229) return false
    if (open) {
      if (event.key === "Escape") {
        event.preventDefault()
        setDismissed(queryKey)
        return true
      }
      if (event.key === "ArrowDown" || event.key === "ArrowUp") {
        event.preventDefault()
        setSelected(
          (value) =>
            (value + (event.key === "ArrowDown" ? 1 : -1) + Math.max(1, candidates.length)) %
            Math.max(1, candidates.length)
        )
        return true
      }
      if ((event.key === "Enter" && !event.shiftKey) || event.key === "Tab") {
        event.preventDefault()
        if (candidates[selectedIndex]) choose(candidates[selectedIndex])
        return true
      }
    }
    // ProseMirror consumes Escape before it bubbles to the composer's form.
    if (event.key === "Escape" && current.current.onCancelReply()) {
      event.preventDefault()
      return true
    }
    if (privateChat) {
      privateChat.onKeyDown(event)
      return event.defaultPrevented || skipBotAttachmentKey(view, event)
    }
    if (event.key === "Enter" && !event.shiftKey) {
      event.preventDefault()
      view.dom.closest("form")?.requestSubmit()
      return true
    }
    return skipBotAttachmentKey(view, event)
  }
  useEffect(() => setSelected(0), [queryKey])
  useEffect(() => {
    selectedRef.current?.scrollIntoView({ block: "nearest" })
  }, [selectedIndex, open])
  useEffect(() => {
    if (!editor) return
    const saved = loadBotEditorLayout(layoutKey, text, mentions)
    if (saved && Number.isSafeInteger(saved.from) && Number.isSafeInteger(saved.to))
      editor.commands.setTextSelection({ from: saved.from, to: saved.to })
    const control = {
      removeAttachment: (id: string) => {
        let pos: number | undefined
        editor.state.doc.descendants((node, at) => {
          if (node.type.name === "botAttachment" && node.attrs.attachmentId === id) pos = at
        })
        if (pos === undefined) return false
        editor.view.dispatch(closeHistory(editor.state.tr).delete(pos, pos + 1)
          .setMeta("removeBotAttachments", true))
        return true
      },
      insertAttachments: (ids: string[], range?: { start: number; end: number }) => {
        if (editor.isDestroyed) return
        const missing = new Set(ids)
        editor.state.doc.descendants(node => {
          if (node.type.name === "botAttachment") missing.delete(String(node.attrs.attachmentId))
        })
        if (!missing.size) return
        const append = !range && appendAtBotCards(editor.state, [...missing])
        if (append) editor.view.dispatch(append)
        else {
          const atoms = [...missing].map(attachmentId => ({
            type: "botAttachment", attrs: { attachmentId, label: "附件" }
          }))
          if (range) editor.commands.insertContentAt({ from: range.start, to: range.end }, atoms)
          else editor.commands.insertContent(atoms)
        }
        // Focus at admission, never when a background file read completes.
        const { view } = editor
        if (view.editable && !view.hasFocus() && view.dom.getClientRects().length) view.focus()
      },
      focus: () => {
        if (!editor.isDestroyed) editor.commands.focus()
      },
      get form() { return editor.isDestroyed ? null : editor.view.dom.closest("form") },
      get value() { return editor.isDestroyed ? undefined : current.current.draft(editor.getJSON()).text },
      get composing() { return editor.isDestroyed || editor.view.composing },
      get selectionStart() { return groupEditorOffset(editor.state.doc, editor.state.selection.from) },
      setSelectionRange: (start: number, end: number) => {
        if (!editor.isDestroyed) editor.commands.setTextSelection({
          from: groupEditorPosition(editor.state.doc, start), to: groupEditorPosition(editor.state.doc, end)
        })
      }
    }
    inputRef.current = control
    return () => {
      if (inputRef.current === control) inputRef.current = null
    }
  }, [editor, inputRef])
  useLayoutEffect(() => {
    if (!editor) return
    const dom = editor.view.dom
    let previous: { multiline: boolean; hasText: boolean } | undefined
    const measure = () => {
      if (editor.isDestroyed) return
      const style = getComputedStyle(dom)
      const lineHeight = parseFloat(style.lineHeight)
      const padding = parseFloat(style.paddingTop) + parseFloat(style.paddingBottom)
      // Measure rendered lines, including soft wraps and atomic mentions.
      const multiline = dom.scrollHeight - padding > lineHeight * 1.5
      const hasText = editor.getText().length > 0
      if (previous?.multiline === multiline && previous.hasText === hasText) return
      previous = { multiline, hasText }
      current.current.onLayout?.(multiline, hasText)
    }
    measureLayout.current = measure
    const observer = new ResizeObserver(measure)
    observer.observe(dom)
    editor.on("update", measure)
    measure()
    return () => {
      observer.disconnect()
      editor.off("update", measure)
      measureLayout.current = () => {}
    }
  }, [editor])
  useEffect(() => {
    // Enabling the editor is not a user edit; preserve restored retry identities.
    if (editor && !editor.isDestroyed) editor.setEditable(!privateChat?.disabled, false)
  }, [editor, privateChat?.disabled])
  useLayoutEffect(() => {
    if (!editor || !layoutKey) return
    const cache = retained.current
    const stop = observeBotLayoutReset(layoutKey, () => {
      cache.clear()
      cut.current = null
      if (editor.isDestroyed) return
      const state = editor.state
      editor.view.updateState(EditorState.create({ schema: state.schema, plugins: state.plugins }))
      setCaret(0)
      measureLayout.current()
    })
    return () => { stop(); cache.clear(); cut.current = null }
  }, [editor, layoutKey])
  const draftIdentity = useMemo(() => JSON.stringify({ text, mentions }), [text, mentions])
  const attachmentIdentity = JSON.stringify([...(attachments ?? []).flatMap(file => file.attachmentId ? [file.attachmentId] : []),
    ...(pendingAttachmentIds ?? [])])
  useLayoutEffect(() => {
    if (!editor || editor.isDestroyed) return
    const authorized = new Set<string>(JSON.parse(attachmentIdentity))
    const changed = JSON.stringify(draft(editor.getJSON())) !== draftIdentity
    syncing.current = true
    try {
      if (changed) {
        const saved = loadBotEditorLayout(layoutKey, text, mentions)
        const state = editor.state
        const next = saved?.doc ?? content(text, mentions)
        // A parent replacing a slash query or recalling text leaves the cards
        // selected. Preserve the same boundary affinity as the textarea.
        let trailing = 0
        let retainedCount = 0
        if (!saved && authorized.size && next.content?.length) {
          const parts = botEditorParts(editor.getJSON())
          const lastText = parts.map(part => part.type).lastIndexOf("text")
          const nodes = parts.flatMap((part, index) => {
            if (part.type !== "attachment" || !authorized.has(part.attachmentId)) return []
            if (lastText >= 0 && index > lastText) trailing++
            return [{ type: "botAttachment", attrs: { attachmentId: part.attachmentId, label: "附件" } }]
          })
          retainedCount = nodes.length
          next.content[0].content!.unshift(...nodes.slice(0, retainedCount - trailing))
          next.content.at(-1)!.content!.push(...nodes.slice(retainedCount - trailing))
        }
        editor.view.updateState(EditorState.create({ schema: state.schema, plugins: state.plugins,
          doc: state.schema.nodeFromJSON(next) }))
        if (saved) editor.commands.setTextSelection({ from: saved.from, to: saved.to })
        else if (retainedCount) editor.commands.setTextSelection(editor.state.doc.content.size - 1 - trailing)
      }
      const clean = editor.state.tr
      editor.state.doc.descendants((node, pos) => {
        if (node.type.name === "botAttachment" && !authorized.has(node.attrs.attachmentId)) {
          const at = clean.mapping.map(pos)
          clean.delete(at, at + node.nodeSize)
        }
      })
      // Pending jobs normally get their atom from the synchronous admission callback.
      // Include them here only on late mount, when that callback had no editor to target.
      const ready = files.current.attachments ?? []
      restoreEmptyBotCards(clean, !inputRef.current ? [...authorized] :
        ready.flatMap(file => file.attachmentId ? [file.attachmentId] : []))
      if (clean.docChanged) editor.view.dispatch(clean.setMeta("removeBotAttachments", true)
        .setMeta("preventUpdate", true).setMeta("addToHistory", false))
      if (changed || clean.docChanged) {
        const doc = editor.getJSON()
        saveBotEditorLayout(layoutKey, { ...draft(doc), doc, parts: botEditorParts(doc),
          from: editor.state.selection.from, to: editor.state.selection.to })
        setCaret(groupEditorOffset(editor.state.doc, editor.state.selection.from))
        measureLayout.current()
      }
    } finally { syncing.current = false }
  }, [editor, draftIdentity, attachmentIdentity])
  useEffect(() => {
    if (!editor) return
    const dom = editor.view.dom
    dom.setAttribute("aria-placeholder", placeholder)
    dom.setAttribute("aria-expanded", String(open))
    dom.setAttribute("aria-autocomplete", "list")
    if (open) dom.setAttribute("aria-controls", id)
    else dom.removeAttribute("aria-controls")
    if (open && candidates.length)
      dom.setAttribute("aria-activedescendant", `${id}-${selectedIndex}`)
    else dom.removeAttribute("aria-activedescendant")
  }, [editor, open, candidates.length, id, selectedIndex, placeholder])
  return (
    <div
      className={`bot-group-input${privateChat ? " bot-private-input" : ""} ${privateChat?.className ?? ""}`}
      data-empty-draft={!text && !composing || undefined}
      style={{ "--bot-group-placeholder": JSON.stringify(placeholder) } as CSSProperties}
    >
      {open && (
        <div id={id} role="listbox" aria-label={privateChat ? "提及 Bot、群或文件" : "提及群成员"} className="bot-mention-options">
          <div className="bot-mention-heading">提及</div>
          {!candidates.length && <p className="bot-mention-empty">{privateChat ? "没有匹配的 Bot、群或文件" : "没有匹配的群成员"}</p>}
          {candidates.map((candidate, index) => (
            <button
              key={candidate.key}
              id={`${id}-${index}`}
              type="button"
              role="option"
              ref={index === selectedIndex ? selectedRef : null}
              aria-selected={index === selectedIndex}
              disabled={candidate.available === false || Boolean(privateChat?.disabled) || (!candidate.file && !canChoose(candidate.name))}
              onMouseDown={(event) => event.preventDefault()}
              onMouseEnter={() => setSelected(index)}
              onClick={() => choose(candidate)}
            >
              {candidate.bot ? (
                <BotAvatar
                  color={candidate.bot.color}
                  shape={candidate.bot.shape}
                  size={24}
                  animated={false}
                />
              ) : candidate.file ? (
                <FileText size={24} />
              ) : (
                <Users size={24} />
              )}
              <span className="bot-mention-option-copy">
                <span>{candidate.name}</span>
                {candidate.description && <small>{candidate.available === false ? "离线 · " : ""}{candidate.description}</small>}
              </span>
              <small>{candidate.file ? "文件" : candidate.groupId ? candidate.source === "zhaohu" ? "招乎群聊" : "App 群聊" : "Bot"}</small>
            </button>
          ))}
        </div>
      )}
      <MentionMembers.Provider value={members}>
        <EditorContent editor={editor} />
      </MentionMembers.Provider>
    </div>
  )
}

export function BotGroupMentionInput(props: InputProps<BotGroupMention>) {
  return <BotMentionInput {...props} />
}

export function BotPrivateMentionInput(props: InputProps<BotMessageMention> & { privateChat: PrivateInputOptions }) {
  return <BotMentionInput {...props} />
}
