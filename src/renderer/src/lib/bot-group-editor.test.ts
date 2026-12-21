import { afterEach, describe, expect, it, vi } from "vitest"
import { getSchema } from "@tiptap/core"
import { AllSelection, EditorState, TextSelection } from "@tiptap/pm/state"
import type { EditorView } from "@tiptap/pm/view"
import { history, undo, redo, closeHistory } from "@tiptap/pm/history"
import {
  appendAtBotCards,
  botAttachmentPlugin,
  botEditorParts,
  groupEditorContent,
  privateEditorContent,
  privateEditorDraft,
  groupEditorPosition,
  groupEditorDraft,
  groupEditorExtensions,
  groupEditorOffset,
  groupEditorDeleteMention,
  groupEditorLineBoundary,
  groupEditorMotionPlugin,
  groupEditorClipboardPlugin,
  restoreEmptyBotCards,
  pasteBotEditorFiles
} from "./bot-group-editor"
import { botPreflightFiles, botSubmissionParts, saveBotEditorLayout } from "./bot-editor-layout"
import { groupMessageRecipients, groupMentionQuery } from "./bot-group-mentions"
import { InlineComposerSession } from "./inline-composer-session"

const schema = getSchema(groupEditorExtensions())
const member = { start: 0, end: 3, botId: "a", label: "甲乙" }
afterEach(() => vi.unstubAllGlobals())

describe("card-only Bot attachments", () => {
  const file = (attachmentId: string) => schema.node("botAttachment", { attachmentId })
  const doc = schema.node("doc", null, [schema.node("paragraph", null, [
    file("before"), schema.text("甲"), file("one"), file("two"), schema.text("乙"), file("after")
  ])])
  const parts = (state: EditorState) => botEditorParts(state.doc.toJSON()).map(part =>
    part.type === "text" ? part.text : part.attachmentId)

  it("restores a pre-mount drop before Ctrl+End and a workspace image in preflight and send", () => {
    const storage = new Map<string, string>()
    vi.stubGlobal("localStorage", { setItem: storage.set.bind(storage), getItem: storage.get.bind(storage) })
    let state = EditorState.create({ schema, plugins: [botAttachmentPlugin(), history()] })
    const drop = state.tr
    restoreEmptyBotCards(drop, ["text"])
    state = state.apply(drop.setMeta("addToHistory", false))
    expect(state.selection.head).toBe(2)
    state = state.apply(state.tr.setSelection(TextSelection.atEnd(state.doc)).insertText(" @quota-photo"))
    const end = state.selection.head
    state = state.apply(state.tr.replaceWith(end - "@quota-photo".length, end, file("photo")))
    expect(parts(state)).toEqual(["text", " ", "photo"])
    const doc = state.doc.toJSON()
    const key = "private:delayed"
    saveBotEditorLayout(key, { doc, parts: botEditorParts(doc), ...privateEditorDraft(doc),
      from: state.selection.from, to: state.selection.to })
    const files = ["text", "photo"].map(attachmentId => ({
      attachmentId, botInputId: "input-" + attachmentId, filePath: "", filename: attachmentId,
      size: 1, content: "", truncated: false, mimeType: attachmentId === "text" ? "text/plain" : "image/png"
    }))
    const submission = botSubmissionParts(key, " ", files)!
    expect(submission.flatMap(p => p.type === "attachment" ? [p.attachmentId] : []))
      .toEqual(["input-text", "input-photo"])
    expect(botPreflightFiles(files, submission)).toEqual(files)
  })

  it("never invents anchors in a typed message or reorders a saved layout", () => {
    for (const existing of [doc, schema.nodeFromJSON(privateEditorContent("@file.txt", []))]) {
      const tr = EditorState.create({ schema, doc: existing }).tr
      restoreEmptyBotCards(tr, ["other"])
      expect(tr.docChanged).toBe(false)
    }
  })

  it("keeps the first keystroke after a card-only row even before selectionchange", () => {
    const cards = schema.node("doc", null, [schema.node("paragraph", null, [file("a"), file("b")])])
    for (const at of [1, 2, 3]) {
      let state = EditorState.create({ schema, doc: cards, plugins: [botAttachmentPlugin(), history()] })
      const dispatch = (tr: typeof state.tr) => { state = state.apply(tr) }
      dispatch(state.tr.insertText("g", at))
      expect(parts(state)).toEqual(["a", "b", "g"])
      expect(undo(state, dispatch)).toBe(true)
      expect(state.doc.eq(cards)).toBe(true)
      expect(redo(state, dispatch)).toBe(true)
      dispatch(state.tr.setSelection(TextSelection.atEnd(state.doc)).insertText("roup 能看到吗"))
      expect(parts(state)).toEqual(["a", "b", "group 能看到吗"])
    }
  })

  it("preserves edge files and remaps internal files through replacement, undo and redo", () => {
    let state = EditorState.create({ schema, doc, plugins: [botAttachmentPlugin(), history()] })
    const dispatch = (tr: typeof state.tr) => { state = state.apply(tr) }
    dispatch(state.tr.setSelection(new AllSelection(doc)))
    expect([state.selection.from, state.selection.to]).toEqual([2, 6])
    dispatch(state.tr.insertText("新"))
    expect(parts(state)).toEqual(["before", "one", "two", "新", "after"])
    expect(undo(state, dispatch)).toBe(true)
    expect(state.doc.eq(doc)).toBe(true)
    expect(redo(state, dispatch)).toBe(true)
    expect(parts(state)).toEqual(["before", "one", "two", "新", "after"])
    dispatch(closeHistory(state.tr).delete(2, 3).setMeta("removeBotAttachments", true))
    expect(parts(state)).toEqual(["before", "two", "新", "after"])
    expect(undo(state, dispatch)).toBe(true)
    expect(parts(state)).toEqual(["before", "one", "two", "新", "after"])
  })

  it("places mixed paste files after existing right-edge cards in both editors", () => {
    let state = EditorState.create({ schema, doc, plugins: [botAttachmentPlugin(), history()] })
    const dispatch = (tr: typeof state.tr) => { state = state.apply(tr) }
    dispatch(state.tr.setSelection(TextSelection.create(doc, 2, 3)))
    dispatch(closeHistory(state.tr))
    dispatch(state.tr.insertText("新"))
    dispatch(appendAtBotCards(state, ["added"])!)
    expect(state.selection.head).toBe(6)
    expect(parts(state)).toEqual(["before", "新", "one", "two", "added", "乙", "after"])

    const session = new InlineComposerSession()
    const original = botEditorParts(doc.toJSON())
    session.restore({ version: 2, parts: original, start: 0, end: 1 })
    const next = session.edit("甲乙", 0, 1, [
      { type: "text", text: "新" }, { type: "attachment", attachmentId: "added" }
    ])
    expect(next.parts).toEqual(botEditorParts(state.doc.toJSON()))
    expect([next.start, next.end]).toEqual([1, 1])
    expect(session.undo("新乙", false)?.parts).toEqual(original)
    expect(undo(state, dispatch)).toBe(true)
    expect(state.doc.eq(doc)).toBe(true)
    expect(redo(state, dispatch)).toBe(true)
    expect(botEditorParts(state.doc.toJSON())).toEqual(next.parts)
  })

  it("keeps reversed selection direction and gives consecutive anchors no visible width", () => {
    const state = EditorState.create({ schema, doc, plugins: [botAttachmentPlugin()] })
    const reversed = state.apply(state.tr.setSelection(TextSelection.create(doc, 7, 1)))
    expect([reversed.selection.anchor, reversed.selection.head]).toEqual([6, 2])
    const hidden = state.apply(state.tr.setSelection(TextSelection.create(doc, 5, 3)))
    expect(hidden.selection.empty).toBe(true)
    expect(groupEditorOffset(doc, hidden.selection.head)).toBe(1)
    expect(groupEditorOffset(doc, 3)).toBe(groupEditorOffset(doc, 5))
  })

  it("keeps a single paragraph after clearing all text spanning an attachment", () => {
    const mixed = schema.node("doc", null, [
      schema.node("paragraph", null, [schema.text("前"), file("one")]),
      schema.node("paragraph", null, [file("two"), schema.text("后")])
    ])
    const state = EditorState.create({ schema, doc: mixed, plugins: [botAttachmentPlugin()] })
    const cleared = state.apply(state.tr.setSelection(new AllSelection(mixed)).deleteSelection())
    expect(cleared.doc.childCount).toBe(1)
    expect(parts(cleared)).toEqual(["one", "two"])
  })
})

describe("group editor draft projection", () => {
  it("retains the selected channel after editing and restoring a private group mention", () => {
    const draft = { text:"请交给 @产品群", mentions:[{start:4,end:8,kind:"group" as const,groupId:"im-room",groupSource:"zhaohu" as const,label:"产品群"}] }
    const json = privateEditorContent(draft.text,draft.mentions)
    expect(privateEditorDraft(schema.nodeFromJSON(json).toJSON())).toEqual(draft)
  })
  it.each(["", "一行", "甲\n\n乙\n", "🙂\n<attachment> @普通文本"])(
    "keeps plain text unchanged: %s",
    (text) => {
      const doc = schema.nodeFromJSON(groupEditorContent(text, []))
      expect(groupEditorDraft(doc.toJSON())).toEqual({ text, mentions: [] })
    }
  )

  it("round trips multiple bound IDs, Everyone, Unicode and paragraphs", () => {
    const text = "🙂 @甲乙\n@所有人 完成"
    const mentions = [
      { ...member, start: 3, end: 6 },
      { start: 7, end: 11, botId: null, label: "所有人" }
    ]
    const doc = schema.nodeFromJSON(groupEditorContent(text, mentions))
    expect(groupEditorDraft(doc.toJSON())).toEqual({ text, mentions })
    expect(doc.firstChild!.child(1).isAtom).toBe(true)
  })

  it("does not bind typed labels or corrupted persisted ranges", () => {
    const text = "@甲乙 @甲乙"
    const doc = groupEditorContent(text, [{ ...member, start: 1, end: 4 }])
    expect(groupEditorDraft(doc)).toEqual({ text, mentions: [] })
  })

  it("preserves IDs through identical names and renaming in the external member list", () => {
    const text = "@甲乙 @甲乙"
    const mentions = [member, { ...member, start: 4, end: 7, botId: "b" }]
    expect(groupEditorDraft(groupEditorContent(text, mentions))).toEqual({ text, mentions })
    expect(groupMessageRecipients(mentions, ["a", "b"]).ids).toEqual(["a", "b"])
    expect(groupMessageRecipients(mentions, ["a"]).error).toBeTruthy()
  })

  it("preserves a legacy member label containing a newline as one atom", () => {
    const text = "前 @甲\n乙 后"
    const mentions = [{ start: 2, end: 6, botId: "a", label: "甲\n乙" }]
    const doc = schema.nodeFromJSON(groupEditorContent(text, mentions))
    expect(doc.childCount).toBe(1)
    expect(groupEditorDraft(doc.toJSON())).toEqual({ text, mentions })
  })

  it("projects the caret after atoms and paragraph boundaries to plain offsets", () => {
    const doc = schema.nodeFromJSON(groupEditorContent("@甲乙\n下一行 @", [member]))
    expect(groupEditorOffset(doc, 2)).toBe(3)
    expect(groupEditorOffset(doc, 4)).toBe(4)
    expect(groupEditorOffset(doc, 9)).toBe(9)
  })

  it("rebases bound ranges after real ProseMirror insert/delete transactions", () => {
    const doc = schema.nodeFromJSON(groupEditorContent("@甲乙 继续", [member]))
    let state = EditorState.create({ schema, doc })
    state = state.apply(state.tr.insertText("🙂 ", 1))
    expect(groupEditorDraft(state.doc.toJSON()).mentions).toEqual([{ ...member, start: 3, end: 6 }])
    state = state.apply(state.tr.delete(4, 5))
    expect(groupEditorDraft(state.doc.toJSON())).toEqual({ text: "🙂  继续", mentions: [] })
  })

  it("restores the exact member ID on native undo and removes it on redo", () => {
    let state = EditorState.create({
      schema,
      doc: schema.nodeFromJSON(groupEditorContent("@甲乙 ", [member])),
      plugins: [history()]
    })
    state = state.apply(closeHistory(state.tr).delete(1, 2))
    expect(groupEditorDraft(state.doc.toJSON()).mentions).toEqual([])
    expect(
      undo(state, (transaction) => {
        state = state.apply(transaction)
      })
    ).toBe(true)
    expect(groupEditorDraft(state.doc.toJSON()).mentions).toEqual([member])
    expect(
      redo(state, (transaction) => {
        state = state.apply(transaction)
      })
    ).toBe(true)
    expect(groupEditorDraft(state.doc.toJSON()).mentions).toEqual([])
  })

  it("returns a backspaced member to @, rebases later identities and restores exact IDs on undo", () => {
    const text = "@甲乙 @丙丁"
    const mentions = [member, { start: 4, end: 7, botId: "b", label: "丙丁" }]
    const doc = schema.nodeFromJSON(groupEditorContent(text, mentions))
    let state = EditorState.create({
      schema,
      doc,
      selection: TextSelection.create(doc, 2),
      plugins: [history()]
    })
    const view = {
      get state() {
        return state
      },
      dispatch: (transaction: typeof state.tr) => {
        state = state.apply(transaction)
      }
    }
    expect(groupEditorDeleteMention(view, true)).toBe(true)
    const changed = groupEditorDraft(state.doc.toJSON())
    expect(changed).toEqual({
      text: "@ @丙丁",
      mentions: [{ start: 2, end: 5, botId: "b", label: "丙丁" }]
    })
    expect(
      groupMentionQuery(
        changed.text,
        groupEditorOffset(state.doc, state.selection.from),
        changed.mentions
      )
    ).toEqual({ start: 0, end: 1, query: "" })
    expect(groupMessageRecipients(changed.mentions, ["a", "b"]).ids).toEqual(["b"])
    expect(undo(state, view.dispatch)).toBe(true)
    expect(groupEditorDraft(state.doc.toJSON())).toEqual({ text, mentions })
    expect(redo(state, view.dispatch)).toBe(true)
    expect(groupEditorDraft(state.doc.toJSON())).toEqual(changed)
  })

  it("keeps forward deletion atomic and leaves ordinary text or nonempty selections to the editor", () => {
    const doc = schema.nodeFromJSON(
      groupEditorContent("前 @甲乙 后", [{ ...member, start: 2, end: 5 }])
    )
    let state = EditorState.create({ schema, doc, selection: TextSelection.create(doc, 3) })
    const view = {
      get state() {
        return state
      },
      dispatch: (transaction: typeof state.tr) => {
        state = state.apply(transaction)
      }
    }
    expect(groupEditorDeleteMention(view, false)).toBe(true)
    expect(groupEditorDraft(state.doc.toJSON())).toEqual({ text: "前  后", mentions: [] })
    const previous = state
    expect(groupEditorDeleteMention(view, true)).toBe(false)
    expect(state).toBe(previous)
    state = EditorState.create({ schema, doc, selection: TextSelection.create(doc, 1, 4) })
    const selected = state
    expect(groupEditorDeleteMention(view, true)).toBe(false)
    expect(groupEditorDeleteMention(view, false)).toBe(false)
    expect(state).toBe(selected)
  })

  it("projects Shift+Enter hard breaks without dropping later atoms", () => {
    const doc = schema.node("doc", null, [
      schema.node("paragraph", null, [
        schema.text("前"),
        schema.node("hardBreak"),
        schema.node("groupMention", { botId: "b", label: "乙" })
      ])
    ])
    expect(groupEditorDraft(doc.toJSON())).toEqual({
      text: "前\n@乙",
      mentions: [{ start: 2, end: 4, botId: "b", label: "乙" }]
    })
  })
})

describe("group editor clipboard", () => {
  it("pastes mixed text and files once, preserving ordinary text-only pastes", () => {
    const view = { pasteText: vi.fn(() => true) }, attach = vi.fn()
    const image = { name: "diagram.png" } as File
    const event = { preventDefault: vi.fn(), clipboardData: { files: [image], getData: () => "@甲\n截图" } }
    expect(pasteBotEditorFiles(view, event as unknown as ClipboardEvent, attach)).toBe(true)
    expect(view.pasteText).toHaveBeenCalledExactlyOnceWith("@甲\n截图")
    expect(attach).toHaveBeenCalledExactlyOnceWith([image])
    event.clipboardData.files = []
    expect(pasteBotEditorFiles(view, event as unknown as ClipboardEvent, attach)).toBe(false)
    expect(event.preventDefault).toHaveBeenCalledTimes(1)
  })

  const clipboard = groupEditorClipboardPlugin()
  const paste = (state: EditorState, text: string) => {
    const slice = clipboard.props.clipboardTextParser!.call(
      clipboard,
      text,
      state.selection.$from,
      true,
      { state } as EditorView
    )
    return state.apply(state.tr.replaceSelection(slice!).setMeta("uiEvent", "paste"))
  }

  it.each([["🙂".repeat(500), "text"], ["a".repeat(1000), "text"], ["🙂".repeat(1001), "pastedText"]])(
    "uses the same Unicode paste threshold as the plain composer", (text, expected) => {
      expect(paste(EditorState.create({ schema }), text).doc.firstChild?.firstChild?.type.name).toBe(expected)
    })

  it("retains interleaved atom identity, literal labels and the full folded paste", () => {
    const text = "中文🙂".repeat(500)
    const state = paste(EditorState.create({ schema }), text)
    expect(state.doc.firstChild?.firstChild?.type.name).toBe("pastedText")
    expect(groupEditorDraft(state.doc.toJSON()).text).toBe(text)
    const doc = schema.node("doc", null, [schema.node("paragraph", null, [
      schema.text("[附件 1]前"), schema.node("botAttachment", { attachmentId: "chosen" }), schema.text("后")
    ])])
    expect(botEditorParts(doc.toJSON())).toEqual([{ type: "text", text: "[附件 1]前" },
      { type: "attachment", attachmentId: "chosen" }, { type: "text", text: "后" }])
  })

  it.each([
    "首段\n\n第二段\n\n- 第一项\n- 第二项\n\n```js\nconsole.log(82)\n```",
    "\n\n首段\n\n",
    "  缩进\t空格  \n\n🙂",
    "首段\r\n\r\n第二段\r末行"
  ])("preserves exact plain paragraphs through native paste replacement: %s", (text) => {
    const state = paste(EditorState.create({ schema }), text)
    expect(groupEditorDraft(state.doc.toJSON())).toEqual({
      text: text.replace(/\r\n?/g, "\n"),
      mentions: []
    })
    expect(groupEditorOffset(state.doc, state.selection.from)).toBe(
      text.replace(/\r\n?/g, "\n").length
    )
  })

  it("replaces selected text between bound atoms, preserving IDs and native undo/redo", () => {
    const text = "@甲乙 待替换 @甲乙"
    const mentions = [member, { ...member, start: 8, end: 11, botId: "b" }]
    const doc = schema.nodeFromJSON(groupEditorContent(text, mentions))
    let state = EditorState.create({
      schema,
      doc,
      selection: TextSelection.create(doc, 3, 6),
      plugins: [history()]
    })
    state = paste(state, "首段\n\n@甲乙\n末行")
    const pasted = groupEditorDraft(state.doc.toJSON())
    expect(pasted).toEqual({
      text: "@甲乙 首段\n\n@甲乙\n末行 @甲乙",
      mentions: [member, { ...member, botId: "b", start: 15, end: 18 }]
    })
    expect(groupEditorOffset(state.doc, state.selection.from)).toBe(14)
    expect(
      undo(state, (transaction) => {
        state = state.apply(transaction)
      })
    ).toBe(true)
    expect(groupEditorDraft(state.doc.toJSON())).toEqual({ text, mentions })
    expect(
      redo(state, (transaction) => {
        state = state.apply(transaction)
      })
    ).toBe(true)
    expect(groupEditorDraft(state.doc.toJSON())).toEqual(pasted)
  })

  it("keeps clipboard markup and typed mention labels as unbound text", () => {
    const text = '<span data-group-mention data-bot-id="a">@甲乙</span>\n\n@所有人'
    const state = paste(EditorState.create({ schema }), text)
    expect(groupEditorDraft(state.doc.toJSON())).toEqual({ text, mentions: [] })
  })
})

describe("Grok editor motion adaptation", () => {
  it("requests a single caret scroll after content edits, never a transaction loop", () => {
    const state = EditorState.create({ schema, plugins: [groupEditorMotionPlugin()] })
    const edited = state.applyTransaction(state.tr.insertText("内容"))
    expect(edited.transactions).toHaveLength(2)
    expect(edited.transactions.at(-1)!.scrolledIntoView).toBe(true)
    expect(
      state.applyTransaction(state.tr.insertText("内容").scrollIntoView()).transactions
    ).toHaveLength(1)
    expect(
      edited.state.applyTransaction(edited.state.tr.setMeta("unrelated", true)).transactions
    ).toHaveLength(1)
  })

  it("uses actual node offsets across hard breaks and mention atoms", () => {
    const paragraph = schema.node("paragraph", null, [
      schema.text("前"),
      schema.node("groupMention", { botId: "a", label: "长名称" }),
      schema.node("hardBreak"),
      schema.text("后"),
      schema.node("hardBreak"),
      schema.text("尾")
    ])
    expect(groupEditorLineBoundary(paragraph, 3, "backward")).toBe(3)
    expect(groupEditorLineBoundary(paragraph, 3, "forward")).toBe(4)
    expect(groupEditorLineBoundary(paragraph, 6, "backward")).toBe(5)
  })

  it("moves and extends the Mac selection within the current hard-break line", () => {
    vi.stubGlobal("navigator", { platform: "MacIntel" })
    const doc = schema.node("doc", null, [
      schema.node("paragraph", null, [
        schema.text("第一行"),
        schema.node("hardBreak"),
        schema.text("第二行")
      ])
    ])
    let state = EditorState.create({ schema, doc, selection: TextSelection.create(doc, 7) })
    const view = {
      get state() {
        return state
      },
      composing: false,
      dispatch(transaction) {
        state = state.apply(transaction)
      }
    } as EditorView
    const plugin = groupEditorMotionPlugin()
    const press = (key: string, extra: object = {}) =>
      plugin.props.handleKeyDown!.call(plugin, view, {
        key,
        ctrlKey: true,
        ...extra
      } as KeyboardEvent)
    expect(press("a")).toBe(true)
    expect(state.selection.from).toBe(5)
    expect(press("e", { shiftKey: true })).toBe(true)
    expect([state.selection.anchor, state.selection.head]).toEqual([5, 8])
    expect(press("a", { isComposing: true })).toBe(false)
    vi.stubGlobal("navigator", { platform: "Win32" })
    expect(press("a")).toBe(false)
    expect([state.selection.anchor, state.selection.head]).toEqual([5, 8])
  })
})


describe("private mention editor uses the same atoms without group broadcast", () => {
  it("round trips same-named Bot and group identities among Unicode and paragraphs", () => {
    const text = "🙂 @同名\n@同名 收到"
    const mentions = [
      { start: 3, end: 6, botId: "peer", label: "同名" },
      { start: 7, end: 10, kind: "group" as const, groupId: "room", label: "同名" }
    ]
    const doc = schema.nodeFromJSON(privateEditorContent(text, mentions))
    expect(privateEditorDraft(doc.toJSON())).toEqual({ text, mentions })
    for (const offset of [0, 2, 3, 6, 7, 10, 11, 13])
      expect(groupEditorOffset(doc, groupEditorPosition(doc, offset))).toBe(Math.min(offset, text.length))
    expect(groupEditorOffset(doc, groupEditorPosition(doc, 5))).toBe(6)
  })

  it("backspace drops the identity, undo restores it, pasted text binds no identity", () => {
    const text = "@乙"
    const mentions = [{ start: 0, end: 2, botId: "peer", label: "乙" }]
    let state = EditorState.create({ schema, doc: schema.nodeFromJSON(privateEditorContent(text, mentions)), plugins: [history()] })
    state = state.apply(state.tr.setSelection(TextSelection.create(state.doc, 2)))
    const view = { get state() { return state }, dispatch: (tr: Parameters<typeof state.apply>[0]) => { state = state.apply(tr) } }
    expect(groupEditorDeleteMention(view, true)).toBe(true)
    expect(privateEditorDraft(state.doc.toJSON())).toEqual({ text: "@", mentions: [] })
    undo(state, view.dispatch)
    expect(privateEditorDraft(state.doc.toJSON())).toEqual({ text, mentions })
    expect(privateEditorDraft(privateEditorContent(text, []))).toEqual({ text, mentions: [] })
  })

  it("rejects the group Everyone token in private chat rather than manufacturing a recipient", () => {
    expect(() => privateEditorDraft(groupEditorContent("@所有人", [{ start: 0, end: 4, botId: null, label: "所有人" }]))).toThrow()
  })
})
