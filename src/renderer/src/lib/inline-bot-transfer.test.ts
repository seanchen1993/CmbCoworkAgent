import { expect, it, vi } from "vitest"
import type { FileAttachment } from "../../../shared/file-attachment"
import type { InlineDraft } from "./inline-composer"

vi.mock("@tiptap/core", () => { throw new Error("Ordinary chat must not initialize the rich editor") })

it("converts ordinary chat drafts and loads Bot layout storage without initializing TipTap", async () => {
  const { botLayoutFromInline, inlineFromBotLayout } = await import("./inline-bot-transfer")
  const { loadBotEditorLayout } = await import("./bot-editor-layout")
  const draft: InlineDraft = { version: 2, parts: [{ type: "text", text: "A\nB" }], start: 3, end: 3 }
  const layout = botLayoutFromInline(draft, [])
  expect(layout.text).toBe("A\nB")
  expect(inlineFromBotLayout(layout.doc, layout.text, []).parts).toEqual(draft.parts)
  expect(loadBotEditorLayout(undefined, "")).toBeUndefined()
})

it("numbers linked attachments in draft order across paragraphs before the first edit", async () => {
  const { botLayoutFromInline, inlineFromBotLayout } = await import("./inline-bot-transfer")
  const files: FileAttachment[] = ["a", "b"].map((attachmentId) => ({
    attachmentId,
    filename: attachmentId + ".txt",
    filePath: "",
    content: "a",
    mimeType: "text/plain",
    size: 1,
    truncated: false
  }))
  const draft: InlineDraft = {
    version: 2,
    start: 0,
    end: 0,
    parts: [
      { type: "attachment", attachmentId: "b" },
      { type: "text", text: "\n" },
      { type: "attachment", attachmentId: "a" }
    ]
  }
  const { doc, text } = botLayoutFromInline(draft, files)
  expect(doc.content!.map((p) => p.content![0].attrs)).toEqual([
    { attachmentId: "b", label: "b.txt", ordinal: 1 },
    { attachmentId: "a", label: "a.txt", ordinal: 2 }
  ])
  expect(inlineFromBotLayout(doc, text, files).parts).toEqual(draft.parts)
})
