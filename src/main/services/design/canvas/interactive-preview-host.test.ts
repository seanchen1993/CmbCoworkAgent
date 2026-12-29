import { describe, expect, it } from "vitest"
import { readFileSync } from "node:fs"
import { resolve } from "node:path"
import { isCanvasInteractivePreviewRequest } from "../../../../shared/design-canvas-preview-ipc"

describe("interactive preview host contract", () => {
  it("accepts renderer requests and rejects malformed session ids", () => {
    expect(isCanvasInteractivePreviewRequest({ sessionId: "session-1", mode: "manifest" })).toBe(true)
    expect(isCanvasInteractivePreviewRequest({ sessionId: "", mode: "manifest" })).toBe(false)
    expect(isCanvasInteractivePreviewRequest({ sessionId: "session-1", mode: "invalid" })).toBe(false)
  })

  it("warms one shared font catalog before the hidden compiler starts", () => {
    const source = readFileSync(resolve(process.cwd(), "src/main/services/design/canvas/interactive-preview-host.ts"), "utf8")
    expect(source).toContain("const sharedCanvasFontCatalog = new CanvasFontCatalog()")
    expect(source).toContain("await fonts.ready()")
  })
})
