import { expect, it } from "vitest"
import { canUseCanvasAttachments } from "./can-use-canvas-attachments"

it("keeps the design canvas limits independent of large chat files", () => {
  const file = { filename: "draft.md", filePath: "draft.md", mimeType: "text/markdown",
    truncated: false, content: "a".repeat(8_000), size: 5 * 1024 * 1024 }
  expect(canUseCanvasAttachments([file, file, file])).toBe(true)
  expect(canUseCanvasAttachments([{ ...file, size: file.size + 1 }])).toBe(false)
  expect(canUseCanvasAttachments([{ ...file, content: "b".repeat(24_001) }])).toBe(false)
  expect(canUseCanvasAttachments(Array(4).fill({ ...file, content: "a" }))).toBe(false)
})
