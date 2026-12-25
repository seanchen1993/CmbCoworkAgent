import { expect, it } from "vitest"
import { compileDesignAttachmentPayload } from "./design-attachment-payload"

it("compiles document and embedded image references without exposing bytes", () => {
  const result = compileDesignAttachmentPayload([{
    filename: "需求.docx", filePath: "", mimeType: "application/docx", content: "正文", size: 10, truncated: false,
    attachmentId: "att-1", embeddedImages: [{ id: "img-1", filename: "需求 · 图 1", width: 10, height: 10 }]
  }])
  expect(result).toEqual({ files: [{ filename: "需求.docx", content: "正文", attachmentId: "att-1", imageIds: ["img-1"] }], imageIds: ["img-1"] })
  expect(JSON.stringify(result)).not.toContain("base64")
})
