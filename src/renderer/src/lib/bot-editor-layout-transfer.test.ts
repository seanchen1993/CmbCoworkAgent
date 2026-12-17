import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { groupEditorDraft } from "./bot-editor-document"
import {
  botSubmissionParts,
  loadBotEditorLayout,
  restoreTransferredBotLayout,
  saveBotEditorLayout,
  transferBotEditorLayout
} from "./bot-editor-layout"
import type { FileAttachment } from "../../../shared/file-attachment"

const file: FileAttachment = { attachmentId: "picked", botInputId: "receipt", filename: "report.txt",
  filePath: "", mimeType: "text/plain", size: 1, content: "a", truncated: false }
const anchor = { type: "attachment", attachmentId: file.attachmentId! } as const
const mention = { botId: "bot-a", label: "甲", start: 0, end: 2 }

describe("new Bot chat draft transfer", () => {
  beforeEach(() => {
    const data = new Map<string, string>()
    vi.stubGlobal("localStorage", { getItem: (k: string) => data.get(k) ?? null,
      setItem: (k: string, v: string) => data.set(k, v), removeItem: (k: string) => data.delete(k) })
  })
  afterEach(() => { vi.unstubAllGlobals() })

  it("retries a failed cold rollback and protects a later edit with the same text", () => {
    const key = "private:retry"
    const text = "original"
    transferBotEditorLayout("new:local", key, text, "", text, [file], [])
    const previous = loadBotEditorLayout(key, text)!
    const incoming = { ...file, attachmentId: "new-label", botInputId: "new-receipt" }
    const stage = () => transferBotEditorLayout(
      "new:local", key, "", text, text, [incoming], [file], [], "new-label"
    )
    const recover = () => restoreTransferredBotLayout(key, text, "new-label", previous)
    stage()
    const staged = loadBotEditorLayout(key, text)
    vi.spyOn(localStorage, "setItem").mockImplementationOnce(() => { throw new Error("disk full") })
    expect(recover).toThrow("disk full")
    expect(loadBotEditorLayout(key, text)).toEqual(staged)
    recover()
    expect(loadBotEditorLayout(key, text)).toEqual(previous)

    stage()
    const later = { ...previous, from: 3, to: 3 }
    saveBotEditorLayout(key, later)
    recover()
    expect(loadBotEditorLayout(key, text)).toEqual(later)
  })

  it.each(['["local","group"]', "private:thread"])(
    "keeps a pending destination atom through text and file transfers and rollback in %s",
    (key) => {
      const left = { type: "text", text: "L" } as const
      const right = { type: "text", text: "R" } as const
      const atom = { type: "botAttachment", attrs: { attachmentId: "picked" } }
      const original = {
        doc: { type: "doc", content: [{ type: "paragraph", content: [left, atom, right] }] },
        parts: [left, anchor, right],
        text: "LR",
        mentions: [],
        from: 2,
        to: 2
      }
      saveBotEditorLayout(key, original)
      const merged = "LR\n\nNEW"
      // A pending job already owns its editor position but has no retained file yet.
      const undo = transferBotEditorLayout("new:local", key, "NEW", "LR", merged, [], [])
      expect(loadBotEditorLayout(key, merged)?.doc.content?.[0]).toEqual(original.doc.content[0])
      expect(botSubmissionParts(key, merged, [])).toBeUndefined()
      expect(botSubmissionParts(key, merged, [file])).toEqual([
        left,
        { type: "attachment", attachmentId: "receipt" },
        { type: "text", text: "R\n\nNEW" }
      ])
      undo?.()
      expect(loadBotEditorLayout(key, "LR")).toEqual(original)

      const incoming = { ...file, attachmentId: "incoming", botInputId: "receipt-2" }
      const revert = transferBotEditorLayout("new:local", key, "NEW", "LR", merged, [incoming], [])
      const beforeReselect = botSubmissionParts(key, merged, [incoming])
      expect(beforeReselect).toEqual([
        { type: "text", text: merged },
        { type: "attachment", attachmentId: "receipt-2" }
      ])
      expect(botSubmissionParts(key, merged, [incoming, file])).toEqual([
        left,
        { type: "attachment", attachmentId: "receipt" },
        { type: "text", text: "R\n\nNEW" },
        { type: "attachment", attachmentId: "receipt-2" }
      ])
      revert?.()
      expect(loadBotEditorLayout(key, "LR")).toEqual(original)

      const rollback = transferBotEditorLayout("new:local", key, "NEW", "LR", merged, [], [file])
      const later = { ...loadBotEditorLayout(key, merged)!, from: 3, to: 3 }
      saveBotEditorLayout(key, later)
      rollback?.()
      expect(loadBotEditorLayout(key, merged)).toEqual(later)
    }
  )

  it("rebuilds an older destination mention and retains a file between the new words", () => {
    const doc = { type: "doc", content: [{ type: "paragraph", content: [
      { type: "text", text: "左" }, { type: "botAttachment", attrs: { attachmentId: "picked" } },
      { type: "text", text: "右" }
    ] }] }
    saveBotEditorLayout("new", { doc, parts: [{ type: "text", text: "左" }, anchor, { type: "text", text: "右" }],
      text: "左右", mentions: [], from: 2, to: 2 })
    const text = "@甲 请看\n\n左右"
    const undo = transferBotEditorLayout("new", "group", "左右", "@甲 请看", text, [file], [], [mention])
    const saved = loadBotEditorLayout("group", text, [mention])
    expect(groupEditorDraft(saved!.doc)).toEqual({ text, mentions: [mention] })
    expect(botSubmissionParts("group", text, [file], text + "!")).toEqual([
      { type: "text", text: "@甲 请看\n\n左" }, { type: "attachment", attachmentId: "receipt" }, { type: "text", text: "右!" }
    ])
    undo?.()
    expect(loadBotEditorLayout("group", text)).toBeUndefined()
  })

  it("retains the authorized file when the handoff omits whitespace-only source text", () => {
    transferBotEditorLayout("new", "private", "   ", "保留原文", "保留原文", [file], [])
    expect(botSubmissionParts("private", "保留原文", [file])).toEqual([
      { type: "text", text: "保留原文" }, { type: "attachment", attachmentId: "receipt" }
    ])
  })

  it("keeps the merged atom order without adding visible ordinals", () => {
    const first = { ...file, attachmentId: "first" }
    const text = "已有\n\n新增"
    transferBotEditorLayout("new", "group", "新增", "已有", text, [file], [first])
    const doc = loadBotEditorLayout("group", text)!.doc
    const anchors = doc
      .content!.flatMap((p) => p.content ?? [])
      .filter((node) => node.type === "botAttachment")
    expect(anchors.map((node) => [node.attrs?.attachmentId, node.attrs?.ordinal])).toEqual([
      ["first", undefined],
      ["picked", undefined]
    ])
  })
})
