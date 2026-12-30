import { describe, expect, it } from "vitest"
import type { FileAttachment } from "../../../shared/file-attachment"
import { attachmentSelectionEntrySchema, type AttachmentSelection } from "../../../shared/attachment-selection"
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
    const scope = { kind: "thread", threadId: "t", workspacePath: null, entry: "project", fairText: true } as const
    const doc = { ...file, selectionEntry: scope.entry, deferredDocument: true as const }
    expect(initializeDraftSelection(doc, scope).selection).toEqual({ entry: scope.entry, text: "auto", figures: [] })
  })

  it("never initializes desktop selections on Bot inputs", () => {
    const scope = { kind: "bot", botId: "b", entry: "bot-private", fairText: true } as const
    const legacy = { ...file, selectionEntry: scope.entry }
    expect(initializeDraftSelection(legacy, scope)).toBe(legacy)
    expect(needsTypedSelectionReview(legacy)).toBe(false)
  })

  it.each(attachmentSelectionEntrySchema.options.filter(entry => !entry.startsWith("bot-")))("starts %s in text-only auto mode and restores the exact choice", entry => {
    const scope = { kind: "thread" as const, threadId: "t", workspacePath: null, fairText: true as const, entry }
    const selected = initializeDraftSelection({ ...file, selectionEntry: entry }, scope)
    expect(selected.selection).toEqual({ entry, text: "auto", figures: [] })
    expect(draftSelectionLabel(selected)).toBeUndefined()
    const next = { ...selected, selection: { entry, text: "none" as const, figures: [12] } }
    expect(next.selection).toEqual({ entry, text: "none", figures: [12] })
    expect(() => ordinarySubmissionFile(next)).toThrow(/无法核实/)
    expect(initializeDraftSelection(next, scope)).toBe(next)
  })

  it("does not add capabilities to legacy, mismatched, detached or standalone images", () => {
    const scope = { kind: "thread" as const, threadId: "t", workspacePath: null, fairText: true as const, entry: "project" as const }
    const receipt = { ...file, selectionEntry: scope.entry }
    for (const item of [file, { ...receipt, fileInfoOnly: true as const }, { ...receipt, fairText: undefined },
      { ...receipt, mimeType: "image/webp" }, { ...receipt, selectionEntry: "bot-group" as const }])
      expect(initializeDraftSelection(item, scope)).toBe(item)
    expect(initializeDraftSelection(receipt, { ...scope, fairText: undefined })).toBe(receipt)
  })

  it("keeps all verified pure document images on import without upgrading clipped documents", () => {
    const scope = { kind: "thread" as const, threadId: "t", workspacePath: null, entry: "project" as const, fairText: true as const }
    const pure = { ...file, selectionEntry: scope.entry, content: "", embeddedImageCount: 2,
      textSource: { firstAuthorOffset: null } }
    const selected = initializeDraftSelection(pure, scope)
    expect(selected.selection).toEqual({ entry: scope.entry, text: "auto", figures: [1, 2] })
    expect(draftSelectionLabel(selected)).toContain("纯图文档")
    expect(initializeDraftSelection({ ...pure, truncated: true }, scope).selection?.figures).toEqual([])
    expect(initializeDraftSelection({ ...pure, textSource: undefined }, scope).selection?.figures).toEqual([])
  })

  it("preserves a proven clipped scan and the exact manual subset across a draft reload", () => {
    const scope = { kind: "thread", threadId: "t", workspacePath: null, entry: "project", fairText: true } as const
    const preview = { ...file, selectionEntry: scope.entry, draftImageOnly: true as const,
      content: "", truncated: true, textSource: { firstAuthorOffset: null }, embeddedImageCount: 2 }
    const initial = initializeDraftSelection(preview, scope)
    expect(initial.selection?.figures).toEqual([1, 2])
    const selection = { entry: scope.entry, text: "none" as const, figures: [2] }
    const saved = structuredClone({ ...preview, selection })
    expect(initializeDraftSelection(saved, scope).selection?.figures).toEqual([2])
    expect(automaticDraftSelection(saved, scope.entry)).toEqual(initial.selection)
  })

  it("keeps original Word numbers in the restored card summary", () => {
    const scope = { kind: "thread", threadId: "t", workspacePath: null, entry: "project", fairText: true } as const
    const selection: AttachmentSelection = { entry: scope.entry, text: "none", figures: [2] }
    const draft: FileAttachment = { ...file, selection, selectionEntry: scope.entry, embeddedImageCount: 2,
      wordDrawingOrder: [null, "EMF", "尺寸超限", null] }
    expect(draftSelectionLabel(structuredClone(draft))).toBe("仅发第 4 张")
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
