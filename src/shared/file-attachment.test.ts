import { describe, expect, it } from "vitest"
import {
  attachmentSourceBudgetError, MAX_ATTACHMENT_TOTAL_BYTES, MAX_ATTACHMENT_FILE_BYTES,
  submittedAttachmentImages, type FileAttachment
} from "./file-attachment"

describe("attachment source allocation budget", () => {
  it("admits four small images and checks the complete source batch before reading it", () => {
    expect(attachmentSourceBudgetError(Array.from({ length: 4 }, () => ({ size: 1024 })))).toBeUndefined()
    expect(attachmentSourceBudgetError([{ size: MAX_ATTACHMENT_TOTAL_BYTES }])).toBeUndefined()
    expect(attachmentSourceBudgetError([{ size: MAX_ATTACHMENT_TOTAL_BYTES }], 1)).toContain("32 MiB")
    expect(attachmentSourceBudgetError(Array.from({ length: 7 }, () => ({ size: MAX_ATTACHMENT_FILE_BYTES })))).toContain("32 MiB")
  })

  it("rejects invalid restored sizes and an already exhausted budget", () => {
    for (const size of [-1, NaN, Infinity, 1.5])
      expect(attachmentSourceBudgetError([{ size }])).toContain("无效")
    expect(attachmentSourceBudgetError([], MAX_ATTACHMENT_TOTAL_BYTES + 1)).toContain("32 MiB")
  })
})

describe("submitted attachment images carry a document group", () => {
  const direct: FileAttachment = {
    image: { id: "direct-1", filename: "shot.png", width: 12, height: 6 },
    filename: "shot.png", filePath: "", content: "", mimeType: "image/png", size: 1, truncated: false
  }
  const doc: FileAttachment = {
    embeddedImages: [
      { id: "doc-1", filename: "报告.docx · 图 1", width: 12, height: 6 },
      { id: "doc-2", filename: "报告.docx · 图 2", width: 12, height: 6 }
    ],
    filename: "报告.docx", filePath: "", content: "正文",
    mimeType: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
    size: 1, truncated: false
  }

  it("tags document images with their parent filename and leaves direct images ungrouped", () => {
    const images = submittedAttachmentImages([direct, doc])
    expect(images.map(image => image.group)).toEqual([undefined, "报告.docx", "报告.docx"])
    expect(images.map(image => image.slot)).toEqual([0, 1, 2])
  })
})
