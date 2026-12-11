import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { groupEditorDraft } from "./bot-editor-document"
import { botSubmissionParts, loadBotEditorLayout, saveBotEditorLayout, transferBotEditorLayout } from "./bot-editor-layout"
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
})
