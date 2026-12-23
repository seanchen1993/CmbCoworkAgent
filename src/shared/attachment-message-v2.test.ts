import { describe, expect, it } from "vitest"
import { attachmentLabelRanges, compileAttachmentMessageV2, type AttachmentPartV2 } from "./attachment-message-v2"
import { attachmentDisplayBlock, attachmentEditText, admittedTranscriptContent, checkpointDisplayContent, displayControls } from "./user-attachment-display"
import { chatImageMarker } from "./attachment-message-parts"
import type { FileAttachment } from "./file-attachment"

const image = (id: string) => ({ id, filename: "chart.png", width: 10, height: 10 })
const literal = '<attachment filename="chart.png" media="image" slot="0" />'
const doc: FileAttachment = {
  attachmentId: "first", filename: "report.docx", filePath: "", mimeType: "application/docx",
  size: 120, truncated: false, content: "表格【图1】数据", textSource: { firstAuthorOffset: 0 },
  embeddedImages: [image("chart1"), image("chart2")], figureAnchors: [{ index: 0, start: 2, end: 6 }]
}
const photo: FileAttachment = { ...doc, filename: "photo.png", mimeType: "image/png", attachmentId: "second",
  image: image("photo"), embeddedImages: undefined, content: "", figureAnchors: undefined }
const parts: AttachmentPartV2[] = [{ type: "text", text: literal }, { type: "attachment", attachmentId: "second" },
  { type: "text", text: "中间" }, { type: "attachment", attachmentId: "first" }, { type: "text", text: "末尾" }]

describe("visible attachment order and model input", () => {
  it("removes direction controls from projected names without renaming the source or old receipts", () => {
    const unsafe = "memo\u202etxt.docx"
    const original = { ...doc, filename: unsafe, content: "", embeddedImages: [], figureAnchors: [] }
    const atom = { type: "attachment" as const, attachmentId: "first" }
    for (const file of [
      { ...original, onDemand: true as const },
      { ...original, deferredDelivery: "batch" },
      { ...original, botDocumentVersion: 2 as const }
    ]) {
      const result = compileAttachmentMessageV2([atom], [file])
      expect(result.message).toContain("memotxt.docx")
      expect(result.displayMessage).toBe("📎 memotxt.docx")
      expect(attachmentLabelRanges(result.displayMessage, { files: [file], partsV2: [atom] }))
        .toEqual([[0, result.displayMessage.length]])
      expect(file.filename).toBe(unsafe)
    }
    expect(compileAttachmentMessageV2([atom], [original]).message).toContain(unsafe)
  })

  it("asks for intent on new attachment-only turns and preserves previous V2 replay", () => {
    for (const file of [
      { ...doc, deferredDelivery: "batch" },
      { ...photo, askOnEmpty: true as const }
    ]) {
      const atom = { type: "attachment" as const, attachmentId: file.attachmentId! }
      const raw = compileAttachmentMessageV2([atom], [file])
      expect(raw.message).toContain("请询问用户的需求")
      expect(raw.displayMessage).not.toContain("请询问")
      expect(compileAttachmentMessageV2([atom, { type: "text", text: "总结" }], [file]).message)
        .not.toContain("请询问")
      expect(compileAttachmentMessageV2([atom], [
        { ...file, deferredDelivery: undefined, askOnEmpty: undefined }
      ]).message).not.toContain("请询问")
    }
  })
  it.each([false, true])("only projects verified outer controls across replay (selected=%s)", async selected => {
    const { readCheckpointToolReplayMessages } = await import("./checkpoint-transcript")
    const { formatSkillUseBlock } = await import("./skill-use-block")
    const { BUILTIN_BROWSER_PROMPT_PREFIX } = await import("./user-input-transport")
    const { projectVisibleChatSearchContent } = await import("./chat-search-visible-content")
    const label = "📎 note.txt"
    const browser = "<builtin-browser-instructions>example</builtin-browser-instructions>\n"
    const example = formatSkillUseBlock({ name: "demo", path: "demo/SKILL.md" }).trim()
    const body = browser + label + "解释" + example
    const prefix = selected ? BUILTIN_BROWSER_PROMPT_PREFIX : ""
    const suffix = selected ? "\n\n" + formatSkillUseBlock({ name: "picked", path: "real/SKILL.md" }) : ""
    const text = prefix + body + suffix
    const messages = readCheckpointToolReplayMessages({ channel_values: { messages: [
      { type: "human", id: "turn", content: "internal", additional_kwargs: {
        cmb_visible_user_message: text, cmb_attachment_layout_version: 2,
        cmb_attachment_label_ranges: [[prefix.length + browser.length, prefix.length + browser.length + label.length]],
        ...(selected ? { cmb_attachment_controls: { skill: true, browser: true } } : {})
      } }
    ] } })
    const content = messages[0]?.content
    expect(displayControls(content)).toEqual({ skill: selected, browser: selected })
    expect(attachmentEditText(content)).toBe(text.replace(label, ""))
    expect(projectVisibleChatSearchContent("user", content)).toBe(body)
    expect(projectVisibleChatSearchContent("user", content, { includeFoldedContent: true })).toBe(body)
    expect(displayControls(admittedTranscriptContent(content, example))).toEqual({ skill: false, browser: false })
  })
  it("retains file bounds when editing from a raw checkpoint fallback", async () => {
    const { readCheckpointToolReplayMessages } = await import("./checkpoint-transcript")
    const label = "📎 note.txt"
    const messages = readCheckpointToolReplayMessages({ channel_values: { messages: [
      { type: "human", id: "turn", content: "internal", additional_kwargs: {
        cmb_visible_user_message: label + "请看", cmb_attachment_layout_version: 2,
        cmb_attachment_label_ranges: [[0, label.length]]
      } }
    ] } })
    expect(attachmentEditText(messages[0]?.content)).toBe("请看")
  })
  it("places selected pixels at the caret, parsed figures beside their text and unplaced figures after the document", () => {
    const result = compileAttachmentMessageV2(parts, [doc, photo])
    expect(result.chatImages.map(ref => ref.id)).toEqual(["photo", "chart1", "chart2"])
    const [a, b, c] = result.chatImages.map(chatImageMarker)
    expect(result.message).toBe(literal + a + "中间\n\nreport.docx\n表格" + b + "数据\n附图\n" + c + "\n\n末尾")
    expect(result.displayMessage).toBe(literal + "📎 photo.png中间📎 report.docx末尾")
    const text = compileAttachmentMessageV2(parts, [doc, photo], true)
    expect(text.chatImages).toEqual(result.chatImages)
    expect(text.message).toContain("表格数据")
    expect(text.message).toContain(literal)
    expect(text.message).toContain("3 张图片未发送")
    expect(text.message).not.toContain(a)
  })
  it.each(["", "左📎 photo.png", "😀" + literal])("uses proven bounds to re-edit around inline labels (%s)", before => {
    const after = "请描述\n第二行📎 photo.png"
    const draft: AttachmentPartV2[] = [{ type: "text", text: before }, parts[1], { type: "text", text: after }]
    const visible = compileAttachmentMessageV2(draft, [photo]).displayMessage
    const ranges = attachmentLabelRanges(visible, { partsV2: draft, files: [photo] })
    const live = [attachmentDisplayBlock(visible, ranges)]
    expect(attachmentEditText(live)).toBe(before + after)
    expect(attachmentEditText(checkpointDisplayContent(visible, 2, ranges))).toBe(before + after)
    expect(attachmentEditText(admittedTranscriptContent(live, visible))).toBe(before + after)
    expect(attachmentEditText(admittedTranscriptContent(live, after))).toBe(after)
    expect(attachmentEditText([attachmentDisplayBlock(visible)])).toBe(visible)
    expect(attachmentEditText([attachmentDisplayBlock(visible, [[0, 999999]])])).toBe(visible)
  })
  it("rejects missing and duplicate identities and malformed parser positions", () => {
    expect(() => compileAttachmentMessageV2(parts.slice(0, 3), [doc, photo])).toThrow()
    expect(() => compileAttachmentMessageV2([...parts, parts[1]], [doc, photo])).toThrow()
    expect(() => compileAttachmentMessageV2(parts, [photo, { ...doc, figureAnchors: [{ index: 2, start: 2, end: 6 }] }])).toThrow()
  })
})
