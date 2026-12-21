import { createElement } from "react"
import { renderToStaticMarkup } from "react-dom/server"
import { describe, expect, it, vi } from "vitest"
import { DocumentSelection } from "../components/chat/DocumentSelection"
import type { FileAttachment } from "../../../shared/file-attachment"
import { attachmentSelectionEntrySchema, type AttachmentSelection } from "../../../shared/attachment-selection"
import { botDraftContentSchema } from "./bot-draft-storage"
import { describeRecipientDelivery, ordinarySubmissionFile } from "./attachment-preflight"
import {
  automaticDraftSelection,
  draftSelectionLabel,
  findDraftText,
  initializeDraftSelection,
  mapDraftRange,
  needsTypedSelectionReview,
  sentPreviewHint,
  suggestedTailIndex,
  toggleDraftFigure
} from "./draft-selection"

vi.mock("../components/chat/AttachmentFigureList", () => ({ FigurePage: () => null }))

const file: FileAttachment = {
  filename: "报告.docx", filePath: "", size: 20, content: "文字", truncated: false,
  fairText: true, mimeType: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  embeddedImageCount: 18, botInputId: "input-" + crypto.randomUUID()
}

describe("local attachment controls", () => {
  function panel(truncated: boolean, count: number, picked: number[], imageOnly = false) {
    const selection: AttachmentSelection = { entry: "bot-private",
      text: picked.length ? "none" : "auto", figures: picked }
    return renderToStaticMarkup(createElement(DocumentSelection, {
      file: { ...file, truncated, selection, embeddedImageCount: count,
        textSource: { firstAuthorOffset: imageOnly ? null : 0 } },
      selection, scope: { kind: "bot", botId: "b" }, read: async () => [], onSelect: vi.fn(),
      figures: Array.from({ length: count }, (_, i) => ({ id: String(i), filename: "f", available: true }))
    }))
  }

  it("offers direct delivery only when the full draft text is verifiable", () => {
    for (const count of [0, 2]) {
      const html = panel(true, count, [])
      expect(html).toContain("不能直接发送全文")
      expect(html).toContain("查找选段")
      expect(html).not.toMatch(/直接发送全部正文|原图文直发/)
    }
    expect(panel(false, 0, [])).toContain("直接发送全部正文")
    expect(panel(false, 2, [])).toContain("原图文直发")
  })

  it("shows what explicit reset would send without silently dropping the final selection", () => {
    const text = panel(false, 2, [1])
    expect(text).toMatch(/disabled=""[^>]*>已选图 1/)
    expect(text).toContain("恢复自动会按可用额度发送正文")
    expect(panel(false, 2, [1], true)).toContain("恢复自动会重新选择全部 2 张图")
    expect(panel(false, 2, [1, 2])).toContain("取消选择图 1")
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
    expect(draftSelectionLabel(selected)).toBe("默认不发 18 张内嵌图")
    const next = { ...selected, selection: toggleDraftFigure(selected.selection!, 12) }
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

  it("orders explicit figure numbers and clears any earlier direct mode", () => {
    const all: AttachmentSelection = { entry: "ordinary", text: "all", figures: [1, 2, 3] }
    const third = toggleDraftFigure(all, 3)
    expect(third).toEqual({ entry: "ordinary", text: "none", figures: [3] })
    const both = toggleDraftFigure(third, 1)
    expect(both.figures).toEqual([1, 3])
    expect(toggleDraftFigure(both, 3).figures).toEqual([1])
    expect(toggleDraftFigure(third, 3)).toBe(third)
    expect(automaticDraftSelection(file, third.entry)).toEqual({ entry: "ordinary", text: "auto", figures: [] })
  })

  it("keeps all verified pure document images on automatic reset without upgrading clipped documents", () => {
    const scope = { kind: "bot" as const, botId: "b", entry: "bot-private" as const, fairText: true as const }
    const pure = { ...file, selectionEntry: scope.entry, content: "", embeddedImageCount: 2,
      textSource: { firstAuthorOffset: null } }
    const selected = initializeDraftSelection(pure, scope)
    expect(selected.selection).toEqual({ entry: scope.entry, text: "auto", figures: [1, 2] })
    expect(draftSelectionLabel(selected)).toContain("纯图文档")
    const second = toggleDraftFigure(selected.selection!, 2)
    expect(toggleDraftFigure(second, 2)).toBe(second)
    expect(automaticDraftSelection(pure, second.entry)).toEqual(selected.selection)
    expect(initializeDraftSelection({ ...pure, truncated: true }, scope).selection?.figures).toEqual([])
    expect(initializeDraftSelection({ ...pure, textSource: undefined }, scope).selection?.figures).toEqual([])
  })

  it("preserves a proven clipped scan and the exact manual subset across a draft reload", () => {
    const scope = { kind: "bot", botId: "b", entry: "bot-private", fairText: true } as const
    const preview = { ...file, selectionEntry: scope.entry, draftImageOnly: true as const,
      content: "", truncated: true, textSource: { firstAuthorOffset: null }, embeddedImageCount: 2 }
    const initial = initializeDraftSelection(preview, scope)
    expect(initial.selection?.figures).toEqual([1, 2])
    const selection = toggleDraftFigure(initial.selection!, 2)
    const [saved] = botDraftContentSchema.parse({
      text: "", attachments: [{ ...preview, selection }]
    }).attachments
    expect(initializeDraftSelection(saved, scope).selection?.figures).toEqual([2])
    expect(automaticDraftSelection(saved, scope.entry)).toEqual(initial.selection)
    const panel = renderToStaticMarkup(createElement(DocumentSelection, {
      file: saved, selection, scope, read: async () => [], onSelect: vi.fn(),
      figures: ["a", "b"].map(id => ({ id, filename: "f", available: true }))
    }))
    expect(panel).toContain("已选图 2")
    expect(panel).toContain("恢复自动会重新选择全部 2 张图")
    expect(panel).not.toMatch(/不能直接发送全文|原图文直发/)
  })

  it("requires user reselection when a sent attachment cannot provide more material", () => {
    expect(sentPreviewHint()).toContain("重新添加原文件")
    expect(sentPreviewHint({ ...file, selectionLocation: "第 2 段" })).toContain("重新添加原文件")
    expect(sentPreviewHint({ ...file, truncated: true })).toContain("核对版本")
    expect(sentPreviewHint(file)).toBeUndefined()
    expect(sentPreviewHint({ ...file, fileInfoOnly: true, truncated: true })).toBeUndefined()
  })

  it("suggests only a single unambiguous source in selection order", () => {
    expect(suggestedTailIndex("第二份最后一段是什么？", 2)).toBe(1)
    expect(suggestedTailIndex("请看第2个文件的末段", 2)).toBe(1)
    expect(suggestedTailIndex("最后一段是什么", 1)).toBe(0)
    for (const question of ["最后一段是什么", "第三份最后一段", "第二份末段和第一份有什么不同", "下载原件"])
      expect(suggestedTailIndex(question, 2)).toBe(-1)
  })

  it("wraps literal search and converts display offsets without splitting UTF-16 or CRLF", () => {
    const text = "[]甲[]"
    expect(findDraftText(text, "[]", 0, 2, false)).toEqual({ start: 3, end: 5 })
    expect(findDraftText(text, "[]", 3, 5, false)).toEqual({ start: 0, end: 2 })
    expect(findDraftText(text, "[]", 0, 2, true)).toEqual({ start: 3, end: 5 })
    expect(findDraftText(text, "乙", 0, 0, true)).toBeUndefined()
    const original = "a\r\n\r\n🌎中\r\n文"
    expect(mapDraftRange(original, 3, 8)).toEqual({ start: 5, end: 11 })
    expect(mapDraftRange(original, 3, 4)).toBeUndefined()
    expect(mapDraftRange(original, 4, 5)).toBeUndefined()
    expect(mapDraftRange(original, 1, 3)).toBeUndefined()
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
