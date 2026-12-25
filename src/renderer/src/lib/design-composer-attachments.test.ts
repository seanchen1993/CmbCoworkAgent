import { describe, expect, it } from "vitest"
import { designAttachmentImageIds, hasVisualDesignAttachments, stripDesignVisualAttachments } from "./design-composer-attachments"

const image = { id: "img-1", filename: "a.png", width: 10, height: 10 }

describe("design composer attachment helpers", () => {
  it("detects ordinary and embedded visual references", () => {
    expect(hasVisualDesignAttachments([{ filename: "a.png", filePath: "", mimeType: "image/png", content: "", size: 1, truncated: false, image }])).toBe(true)
    expect(hasVisualDesignAttachments([{ filename: "a.docx", filePath: "", mimeType: "application/docx", content: "正文", size: 1, truncated: false }])).toBe(false)
  })

  it("returns all image ids in stable document order", () => {
    expect(designAttachmentImageIds([
      { filename: "a", filePath: "", mimeType: "", content: "", size: 1, truncated: false, image },
      { filename: "b", filePath: "", mimeType: "", content: "", size: 1, truncated: false, embeddedImages: [{ ...image, id: "img-2" }, { ...image, id: "img-3" }] }
    ])).toEqual(["img-1", "img-2", "img-3"])
  })

  it("strips visual refs only for explicit text-only submission", () => {
    const files = [{ filename: "a", filePath: "", mimeType: "", content: "正文", size: 1, truncated: false, image }]
    expect(stripDesignVisualAttachments(files)[0]).toMatchObject({ content: "正文", image: undefined, embeddedImages: undefined })
  })
})
