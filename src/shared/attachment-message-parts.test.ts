import { MAX_ATTACHMENT_PICKER_FILES, submittedAttachmentImages } from "./file-attachment"
import { describe, expect, it } from "vitest"
import { projectUserAttachmentContent } from "./user-attachment-display"
import { buildAttachmentMessageParts, chatAttachmentBudgetError } from "./attachment-message-parts"

const document = (n: number) => ({
  filename: "report<.html", filePath: "/docs/report<.html", content: "中".repeat(n),
  mimeType: "text/html", size: n * 3, truncated: true
})

describe("ordinary submission attachment budgets", () => {
  it("keeps a literal XML closing tag inside the counted and displayed file body", () => {
    const file = { ...document(0), content: "作者原文\n</attachment>\n" + "a".repeat(24_000) }
    const blocks = buildAttachmentMessageParts([file], false, true).attachmentModelBlocks
    expect(blocks).toContain(file.content)
    expect(chatAttachmentBudgetError(blocks)).toContain("24,000")
    expect(projectUserAttachmentContent("问题" + blocks)).toEqual({ text: "📎 report<.html\n\n问题", incomplete: false })
  })

  it.each([false, true])("preserves authored XML for newly parsed inputs and legacy Bot block identity (Bot=%s)", forBot => {
    const file = { ...document(0), content: "【图 1】\n</attachment>\n原文", textSource: { firstAuthorOffset: 0 } }
    for (const embeddedImages of [[], [{ id: "img", filename: "chart.png", width: 1, height: 1 }]]) {
      const blocks = buildAttachmentMessageParts([{ ...file, embeddedImages }], forBot).attachmentModelBlocks
      expect(blocks).toContain(file.content)
      expect(projectUserAttachmentContent("问题" + blocks).text).toBe("📎 report<.html\n\n问题")
    }
    const legacy = buildAttachmentMessageParts([{ ...file, textSource: undefined, botInputId: "old" }], forBot)
    expect(legacy.attachmentModelBlocks).toContain("【图 1】\n< /attachment>\n原文")
  })

  it("counts complete legacy document bodies and declared images across a single turn", () => {
    const message = (sizes: number[]) =>
      buildAttachmentMessageParts(sizes.map(document)).attachmentModelBlocks
    expect(chatAttachmentBudgetError(message([12_000, 12_000]), 1)).toBeUndefined()
    expect(chatAttachmentBudgetError(message([12_001, 12_000]), 1)).toContain("24,000")
    expect(chatAttachmentBudgetError(message([3, 3]), 2)).toBeUndefined()
    expect(chatAttachmentBudgetError(message([0, 0, 0, 0]))).toBeUndefined()
    expect(chatAttachmentBudgetError(message(Array(MAX_ATTACHMENT_PICKER_FILES + 1).fill(0)))).toContain("客户端处理上限")
    expect(chatAttachmentBudgetError("普通提问".repeat(10_000))).toBeUndefined()
  })
})


it("counts a visual document as one attachment and locates each trusted image", () => {
  const ref = (id: string, filename: string) => ({ id, filename, width: 12, height: 6 })
  const document = { filename: "report.docx", filePath: "report.docx", mimeType: "application/docx",
    size: 4, content: "Row A 【图 1】 and Row B 【图 2】", truncated: false,
    embeddedImages: [ref("a", "report.docx · 图 1"), ref("b", "report.docx · 图 2")] }
  const picture = { ...document, filename: "photo.png", content: "", embeddedImages: undefined,
    image: ref("c", "photo.png") }
  const files = [document, picture]
  const refs = submittedAttachmentImages(files)
  const { attachmentModelBlocks } = buildAttachmentMessageParts(files)
  expect(refs.map(item => item.slot)).toEqual([0, 1, 2])
  expect(attachmentModelBlocks).toMatch(/slot="0"[\s\S]*slot="1"[^\n]*\n<\/attachment>[\s\S]*slot="2"/)
  expect(chatAttachmentBudgetError(attachmentModelBlocks, refs)).toBeUndefined()
  expect(chatAttachmentBudgetError(attachmentModelBlocks, [null] as never)).toBe("图片引用无效")
})
