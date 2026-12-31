import { expect, it } from "vitest"
import { canUseCanvasAttachments } from "./can-use-canvas-attachments"

it("uses the unified chat attachment budget for canvas context", () => {
  const file = { filename: "draft.md", filePath: "draft.md", mimeType: "text/markdown",
    truncated: false, content: "a".repeat(8_000), size: 5 * 1024 * 1024 }
  expect(canUseCanvasAttachments([file, file, file])).toBe(true)
  expect(canUseCanvasAttachments([{ ...file, size: 50 * 1024 * 1024 + 1 }])).toBe(false)
  expect(canUseCanvasAttachments([{ ...file, content: "b".repeat(96_001) }])).toBe(false)
  expect(canUseCanvasAttachments(Array(257).fill({ ...file, content: "a" }))).toBe(false)
})

it("accepts pure images and image-only documents without fabricated text", () => {
  const image = { filename: "screen.png", filePath: "", mimeType: "image/png", truncated: false, content: "", size: 1024, image: { id: "img", filename: "screen.png", width: 10, height: 10 } }
  expect(canUseCanvasAttachments([image])).toBe(true)
})
