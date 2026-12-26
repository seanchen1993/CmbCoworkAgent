import { describe, expect, it } from "vitest"
import { isCanvasInteractivePreviewRequest } from "../../../../shared/design-canvas-preview-ipc"

describe("interactive preview host contract", () => {
  it("accepts renderer requests and rejects malformed session ids", () => {
    expect(isCanvasInteractivePreviewRequest({ sessionId: "session-1", mode: "manifest" })).toBe(true)
    expect(isCanvasInteractivePreviewRequest({ sessionId: "", mode: "manifest" })).toBe(false)
    expect(isCanvasInteractivePreviewRequest({ sessionId: "session-1", mode: "invalid" })).toBe(false)
  })
})
