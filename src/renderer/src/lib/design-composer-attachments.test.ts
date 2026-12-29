import { describe, expect, it } from "vitest"
import { designAttachmentImageIds, hasInFlightDesignAttachmentRows, hasUnresolvedDesignAttachmentRows, hasVisualDesignAttachments, matchesDesignAttachmentIdentity, stripDesignVisualAttachments } from "./design-composer-attachments"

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

  it("matches staged requirement files by attachment id and legacy files by non-empty path", () => {
    expect(matchesDesignAttachmentIdentity(
      { attachmentId: "job-1", filePath: "" },
      { attachmentId: "job-1", filePath: "" }
    )).toBe(true)
    expect(matchesDesignAttachmentIdentity(
      { attachmentId: "job-2", filePath: "" },
      { attachmentId: "job-1", filePath: "" }
    )).toBe(false)
    expect(matchesDesignAttachmentIdentity(
      { attachmentId: undefined, filePath: "/tmp/brief.md" },
      { attachmentId: undefined, filePath: "/tmp/brief.md" }
    )).toBe(true)
    expect(matchesDesignAttachmentIdentity(
      { attachmentId: undefined, filePath: "" },
      { attachmentId: undefined, filePath: "" }
    )).toBe(false)
  })

  it("keeps the attachment context row visible while any job is unresolved", () => {
    expect(hasUnresolvedDesignAttachmentRows([{ state: "ready" }])).toBe(false)
    expect(hasUnresolvedDesignAttachmentRows([{ state: "failed" }])).toBe(true)
    expect(hasUnresolvedDesignAttachmentRows([{ state: "ready" }, { state: "waiting" }])).toBe(true)
  })

  it("only treats active attachment jobs as in flight", () => {
    expect(hasInFlightDesignAttachmentRows([])).toBe(false)
    expect(hasInFlightDesignAttachmentRows([{ state: "failed" }, { state: "cancelled" }, { state: "ready" }])).toBe(false)
    expect(hasInFlightDesignAttachmentRows([{ state: "waiting" }])).toBe(true)
    expect(hasInFlightDesignAttachmentRows([{ state: "reading" }])).toBe(true)
    expect(hasInFlightDesignAttachmentRows([{ state: "saving" }])).toBe(true)
  })
})
