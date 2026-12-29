import { describe, expect, it } from "vitest"
import { buildDesignAttachmentContext, textByteLength } from "../components/design/design-attachment-context"

describe("design attachment context", () => {
  it("uses TextEncoder byte lengths and bounds total inline content", () => {
    const files = Array.from({ length: 8 }, (_, index) => ({
      filename: `file-${index}.txt`, filePath: `/tmp/file-${index}.txt`, content: "x".repeat(8_000),
      mimeType: "text/plain", size: 8_000, truncated: false
    }))
    const result = buildDesignAttachmentContext(files)
    expect(textByteLength(result.inline)).toBeLessThan(18_000)
    expect(result.inline).toContain("file-0.txt")
  })

  it("prefers a synced workspace path for large files", () => {
    const result = buildDesignAttachmentContext([
      { filename: "large.md", filePath: "/tmp/large.md", content: "x".repeat(9_000), mimeType: "text/markdown", size: 9_000, truncated: false }
    ], { attachmentsDir: "/workspace/.attachments", attachmentFiles: [{ filename: "large.md", targetPath: "/workspace/.attachments/large.md" }] })
    expect(result.workspace).toContain("large.md")
    expect(result.inline).not.toContain("### large.md")
  })
})
