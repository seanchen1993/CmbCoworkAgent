import { describe, expect, it, vi } from "vitest"
import { createElement } from "react"
import { renderToStaticMarkup } from "react-dom/server"
import { DraftAttachmentCard } from "../components/chat/AttachmentCard"
import { skippedDocumentImagesNotice, type FileAttachment } from "../../../shared/file-attachment"
import { AttachmentFigureList } from "../components/chat/AttachmentFigureList"
import { attachmentDisplayBlock, checkpointDisplayContent, displayControls } from "../../../shared/user-attachment-display"
import { fileInfoPositions, attachmentLabelRanges, compileAttachmentMessageV2 } from "../../../shared/attachment-message-v2"
import { previewSlots, splitAttachmentCards } from "./attachment-cards"
import { attachmentModelName, describeRecipientDelivery } from "./attachment-preflight"

describe("attachment card presentation", () => {
  it.each(["docx", "xlsx", "pdf", "pptx", "html", "csv", "txt", "custom"])(
    "keeps parser diagnostics off %s cards without hiding missing originals",
    (ext) => {
      const file = { filename: "report." + ext, filePath: "", content: "excerpt", size: 42,
        mimeType: "application/octet-stream", truncated: true, visualNotice: "已跳过隐藏区域。部分文档视觉内容未读取" }
      const render = (originalUnavailable?: true) => renderToStaticMarkup(createElement(DraftAttachmentCard, {
        file: { ...file, originalUnavailable }, read: vi.fn(), onRemove: vi.fn(), onReselect: vi.fn()
      }))
      expect(render()).toContain("预览文档 " + file.filename)
      expect(render()).not.toMatch(/隐藏区域|视觉内容|仅发送部分正文|仅文本/)
      expect(render(true)).toContain("重新选择原文件")
      expect(skippedDocumentImagesNotice(file)).toBeUndefined()
      expect(skippedDocumentImagesNotice({ ...file, embeddedImageCount: 1 })).toBe("此处只使用文档文字。")
    }
  )

  it("shows actual delivery limits for legacy Bot receipts without treating a shared Bot preview as final", () => {
    const file = { filename: "old.txt", filePath: "", content: "prefix", mimeType: "text/plain",
      size: 250000, truncated: true, botInputId: "old" }
    const render = (change: Partial<FileAttachment>) =>
      renderToStaticMarkup(createElement(DraftAttachmentCard, { file: { ...file, ...change }, read: vi.fn(), onRemove: vi.fn() }))
    expect(render({})).toContain("本次只发送正文片段")
    expect(render({ content: "" })).toContain("本次不含正文")
    for (const change of [{ fairText: true }, { fileInfoOnly: true }, { truncated: false }, { draftImageOnly: true }] as const)
      expect(render(change)).not.toContain("本次只发送正文片段")
  })

  it("keeps original image scope visible for selected and mixed slide decks", () => {
    const render = (figures: number[], legacy = false) => renderToStaticMarkup(createElement(DraftAttachmentCard, {
      deferredBatch: true,
      file: { filename: "report.pptx", filePath: "", content: "", mimeType: "application/octet-stream",
        size: 42, truncated: false, ...(legacy ? { embeddedImageCount: 2 } : { deferredDocument: true as const }), selection: { entry: "ordinary", text: "auto", figures } },
      read: vi.fn(), onRemove: vi.fn()
    }))
    expect(render([])).not.toContain("裁剪区域")
    expect(render([1])).toContain("裁剪区域")
    expect(render([], true)).toContain("裁剪区域")
  })

  it("separates only recorded labels, keeping adjacent text, duplicates and user examples", () => {
    const files = ["one", "two"].map(attachmentId => ({ attachmentId, filename: "报告.docx",
      content: "data", filePath: "", size: 4, mimeType: "application/docx", truncated: false }))
    const parts = [
      { type: "text" as const, text: "📎 作者.txt 😀" },
      ...files.map(file => ({ type: "attachment" as const, attachmentId: file.attachmentId })),
      { type: "text" as const, text: "能看到吗" }
    ]
    const { displayMessage } = compileAttachmentMessageV2(parts, files)
    const visible = "prefix " + displayMessage
    const content = [attachmentDisplayBlock(visible, attachmentLabelRanges(visible, { partsV2: parts, files }))]
    expect(splitAttachmentCards(content, displayMessage)).toEqual({
      names: ["报告.docx", "报告.docx"], body: "📎 作者.txt 😀能看到吗"
    })
    expect(content[0].text).toBe(visible)
  })

  it("keeps an on-demand card clickable after a question-free turn with an empty manifest", () => {
    const files = [{ attachmentId: "a", filename: "报告.docx", content: "", filePath: "",
      size: 1_000_000, mimeType: "application/docx", truncated: false, onDemand: true as const }]
    const partsV2 = [{ type: "attachment" as const, attachmentId: "a" }]
    const { displayMessage } = compileAttachmentMessageV2(partsV2, files)
    const ranges = attachmentLabelRanges(displayMessage, { partsV2, files })
    const cards = splitAttachmentCards(checkpointDisplayContent(displayMessage, 2, ranges), displayMessage)
    expect(cards).toEqual({ names: ["报告.docx"], body: "" })
    const readDocument = vi.fn()
    const html = renderToStaticMarkup(createElement(AttachmentFigureList, {
      names: cards!.names, figures: [], read: vi.fn(), readDocument
    }))
    expect(html).toMatch(/<button[^>]*aria-label="预览文档 报告.docx"/)
    expect(readDocument).not.toHaveBeenCalled()
  })

  it("uses parser flags in editor order even when a real filename looks like a label", () => {
    const raw = "仅文件信息 · notes.txt"
    const file = { filename: raw, filePath: "", content: "text", mimeType: "text/plain", size: 4, truncated: false }
    const files = [{ ...file, attachmentId: "a" },
      { ...file, attachmentId: "b", fileInfoOnly: true as const, content: "" }]
    const partsV2 = ["b", "a"].map(attachmentId => ({ type: "attachment" as const, attachmentId }))
    const { displayMessage } = compileAttachmentMessageV2(partsV2, files)
    const ranges = attachmentLabelRanges(displayMessage, { partsV2, files })
    const positions = fileInfoPositions({ partsV2, files })
    const content = checkpointDisplayContent(displayMessage, 2, ranges, { fileInfoPositions: positions })
    expect(displayControls(content)?.fileInfoPositions).toEqual([0])
    expect(splitAttachmentCards(content, displayMessage)?.names).toEqual([raw, raw])
    const legacy = checkpointDisplayContent(displayMessage, 2, ranges)
    expect(displayControls(legacy)?.fileInfoPositions).toBeUndefined()
    expect(splitAttachmentCards(legacy, displayMessage)?.names).toEqual(["仅文件信息 · " + raw, raw])
  })

  it("does not guess names in legacy messages or rewritten and corrupt layouts", () => {
    const text = "📎 a.txt"
    expect(splitAttachmentCards(text, text)).toBeUndefined()
    expect(splitAttachmentCards([attachmentDisplayBlock(text)], text)).toBeUndefined()
    expect(splitAttachmentCards([attachmentDisplayBlock(text, [[0, 100]])], text)).toBeUndefined()
    expect(splitAttachmentCards([attachmentDisplayBlock(text, [[0, text.length]])], "other")).toBeUndefined()
    expect(splitAttachmentCards([attachmentDisplayBlock(text, [[0, text.length]])], text)?.body).toBe("")
  })

  it("binds only uniquely ordered groups, including mixed same-name documents", () => {
    const doc = "报告.docx", photo = "独立.png"
    const names = [doc, photo, doc]
    expect(previewSlots(names, [photo, doc])).toEqual([1, 2])
    expect(previewSlots(names, [doc, photo])).toEqual([0, 1])
    expect(previewSlots(names, names)).toEqual([0, 1, 2])
    expect(previewSlots([doc, doc, photo], [doc, photo])).toEqual([-1, 2])
    expect(previewSlots(names, ["renamed.docx", photo])).toEqual([-1, -1])
    expect(previewSlots(names, [])).toEqual([])
    expect(previewSlots([doc, doc, photo], [doc, photo], [1])).toEqual([1, 2])
    expect(previewSlots([doc, doc], [doc], [0])).toEqual([0])
    expect(previewSlots(names, [doc, photo], [2, 1])).toEqual([-1, -1])
    expect(previewSlots(names, [doc], [1])).toEqual([-1])
    expect(previewSlots(names, [doc], [256])).toEqual([-1])
  })

  it("matches a directional filename only at the supplied figure position", () => {
    const group = "memo\u202etxt.docx", name = "memotxt.docx"
    expect(previewSlots([name, name], [group], [1])).toEqual([1])
    expect(previewSlots([name, name], [group])).toEqual([-1])
    expect(previewSlots([name, "other"], [group], [1])).toEqual([-1])
    expect(previewSlots([group], [group])).toEqual([0])
  })

  it("uses readable route names without rewriting model references", () => {
    const ref = "custom:claude"
    expect(attachmentModelName(ref, [{ id: ref, name: "Claude 视觉" }])).toBe("Claude 视觉")
    const scope = { modelId: ref, version: 1 as const, capability: "vision" as const,
      mode: "images" as const, omittedImages: 0 }
    expect(describeRecipientDelivery({ botId: "", scope })).toEqual(["claude（自定义）：正文和图片"])
    const catalog = [{ id: ref, name: "Claude" }, { id: "builtin:claude", name: "Claude" }]
    expect(attachmentModelName(ref, catalog)).toBe("Claude（自定义）")
    expect(attachmentModelName("builtin:claude", catalog)).toBe("Claude（内置）")
    catalog.push({ id: "custom:second", name: "Claude" })
    expect(attachmentModelName(ref, catalog)).toBe("Claude（claude）")
    expect(attachmentModelName("custom:second", catalog)).toBe("Claude（second）")
    expect(scope.modelId).toBe(ref)
  })
})
