import { describe, expect, it } from "vitest"
import type { FileAttachment } from "../../../shared/file-attachment"
import { attachmentSelectionEntrySchema, type AttachmentSelection } from "../../../shared/attachment-selection"
import { botDraftContentSchema } from "./bot-draft-storage"
import { describeRecipientDelivery, ordinarySubmissionFile } from "./attachment-preflight"
import { findPreviewText } from "./file-preview-search"
import {
  automaticDraftSelection,
  draftSelectionLabel,

  initializeDraftSelection,
  needsTypedSelectionReview
} from "./draft-selection"

const file: FileAttachment = {
  filename: "报告.docx", filePath: "", size: 20, content: "文字", truncated: false,
  fairText: true, mimeType: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  embeddedImageCount: 18, botInputId: "input-" + crypto.randomUUID()
}

describe("automatic document delivery and old saved drafts", () => {
  it("starts deferred documents automatically, even when metadata mentions embedded images", () => {
    const scope = { kind: "bot", botId: "b", entry: "bot-private", fairText: true } as const
    const doc = { ...file, selectionEntry: scope.entry, deferredDocument: true as const }
    expect(initializeDraftSelection(doc, scope).selection).toEqual({ entry: scope.entry, text: "auto", figures: [] })
  })

  it("defers typed Bot text previews to recipient preflight but keeps image and ordinary review", () => {
    const scope = { kind: "bot" as const, botId: "b", entry: "bot-private" as const, fairText: true as const }
    const preview = initializeDraftSelection({
      ...file, filename: "first.txt", mimeType: "text/plain", embeddedImageCount: 0,
      selectionEntry: scope.entry, truncated: true
    }, scope)
    expect(needsTypedSelectionReview(preview)).toBe(false)
    expect(needsTypedSelectionReview({ ...preview, botInputId: undefined })).toBe(true)
    expect(needsTypedSelectionReview({ ...preview, fairText: undefined })).toBe(true)
    expect(needsTypedSelectionReview({ ...preview, embeddedImageCount: 1 })).toBe(true)
    expect(needsTypedSelectionReview({ ...preview, selection: undefined })).toBe(false)
  })

  it.each(attachmentSelectionEntrySchema.options)("starts %s in text-only auto mode and restores the exact choice", entry => {
    const scope = { kind: "bot" as const, botId: "a", fairText: true as const, entry }
    const selected = initializeDraftSelection({ ...file, selectionEntry: entry }, scope)
    expect(selected.selection).toEqual({ entry, text: "auto", figures: [] })
    expect(draftSelectionLabel(selected)).toBeUndefined()
    const next = { ...selected, selection: { entry, text: "none" as const, figures: [12] } }
    expect(next.selection).toEqual({ entry, text: "none", figures: [12] })
    expect(botDraftContentSchema.parse({ text: "", attachments: [next] }).attachments).toEqual([next])
    expect(() => ordinarySubmissionFile(next)).toThrow(/无法核实/)
    expect(initializeDraftSelection(next, scope)).toBe(next)
  })

  it("does not add capabilities to legacy, mismatched, detached or standalone images", () => {
    const scope = { kind: "bot" as const, botId: "b", fairText: true as const, entry: "bot-private" as const }
    const receipt = { ...file, selectionEntry: scope.entry }
    for (const item of [file, { ...receipt, fileInfoOnly: true as const }, { ...receipt, fairText: undefined },
      { ...receipt, mimeType: "image/webp" }, { ...receipt, selectionEntry: "bot-group" as const }])
      expect(initializeDraftSelection(item, scope)).toBe(item)
    expect(initializeDraftSelection(receipt, { ...scope, fairText: undefined })).toBe(receipt)
  })

  it("keeps all verified pure document images on import without upgrading clipped documents", () => {
    const scope = { kind: "bot" as const, botId: "b", entry: "bot-private" as const, fairText: true as const }
    const pure = { ...file, selectionEntry: scope.entry, content: "", embeddedImageCount: 2,
      textSource: { firstAuthorOffset: null } }
    const selected = initializeDraftSelection(pure, scope)
    expect(selected.selection).toEqual({ entry: scope.entry, text: "auto", figures: [1, 2] })
    expect(draftSelectionLabel(selected)).toContain("纯图文档")
    expect(initializeDraftSelection({ ...pure, truncated: true }, scope).selection?.figures).toEqual([])
    expect(initializeDraftSelection({ ...pure, textSource: undefined }, scope).selection?.figures).toEqual([])
  })

  it("preserves a proven clipped scan and the exact manual subset across a draft reload", () => {
    const scope = { kind: "bot", botId: "b", entry: "bot-private", fairText: true } as const
    const preview = { ...file, selectionEntry: scope.entry, draftImageOnly: true as const,
      content: "", truncated: true, textSource: { firstAuthorOffset: null }, embeddedImageCount: 2 }
    const initial = initializeDraftSelection(preview, scope)
    expect(initial.selection?.figures).toEqual([1, 2])
    const selection = { entry: scope.entry, text: "none" as const, figures: [2] }
    const [saved] = botDraftContentSchema.parse({
      text: "", attachments: [{ ...preview, selection }]
    }).attachments
    expect(initializeDraftSelection(saved, scope).selection?.figures).toEqual([2])
    expect(automaticDraftSelection(saved, scope.entry)).toEqual(initial.selection)
  })

  it("keeps original Word numbers in the restored card summary", () => {
    const scope = { kind: "bot", botId: "b", entry: "bot-private", fairText: true } as const
    const selection: AttachmentSelection = { entry: scope.entry, text: "none", figures: [2] }
    const draft = { ...file, selection, selectionEntry: scope.entry, embeddedImageCount: 2,
      wordDrawingOrder: [null, "EMF", "尺寸超限", null] }
    const [saved] = botDraftContentSchema.parse({ text: "", attachments: [draft] }).attachments
    expect(saved.selection?.figures).toEqual([2])
    expect(draftSelectionLabel(saved)).toBe("仅发第 4 张")
    expect(botDraftContentSchema.safeParse({
      text: "", attachments: [{ ...draft, wordDrawingOrder: [null, "unknown", null] }]
    }).success).toBe(false)
    expect(botDraftContentSchema.safeParse({
      text: "", attachments: [{ ...draft, wordDrawingOrder: [null, "EMF"] }]
    }).success).toBe(false)
  })

  it("wraps literal search in the read-only preview", () => {
    const text = "[]甲[]"
    expect(findPreviewText(text, "[]", 0, 2, false)).toEqual({ start: 3, end: 5 })
    expect(findPreviewText(text, "[]", 3, 5, false)).toEqual({ start: 0, end: 2 })
    expect(findPreviewText(text, "[]", 0, 2, true)).toEqual({ start: 3, end: 5 })
    expect(findPreviewText(text, "乙", 0, 0, true)).toBeUndefined()
  })

  it("displays the verified selection location for the correct recipient", () => {
    const lines = describeRecipientDelivery({
      botId: "b",
      scope: { version: 1, mode: "text", modelId: "private", capability: "text", omittedImages: 0 },
      fileSummaries: [{ position: 2, kind: "document", mode: "text", imageCount: 0,
        filename: file.filename, selectionLocation: "第 312 段 · 不含文档内图" }]
    }, () => "审核员")
    expect(lines[1]).toBe("附件 2 · 报告.docx — 第 312 段 · 不含文档内图")
  })
})
