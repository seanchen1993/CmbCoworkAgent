import { describe, expect, it } from "vitest"
import { hasPrototypeCycle, normalizePrototypeAction, readLegacyPrototypeData, screenId } from "./design-canvas-prototype"

describe("design canvas prototype schema", () => {
  it("normalizes legacy target metadata and uses page-qualified ids", () => {
    expect(screenId("page-a", "frame-a")).toBe("page-a:frame-a")
    expect(readLegacyPrototypeData({ pluginData: [{ pluginId: "design.web.prototype", key: "target", value: "frame-b" }] })).toMatchObject({
      interactions: [{ action: "NAVIGATE", destinationId: "frame-b" }]
    })
  })

  it("accepts rich actions and reports malformed actions", () => {
    const diagnostics: Array<{ code: string; severity: "warning"; message: string }> = []
    expect(normalizePrototypeAction({ type: "open-overlay", overlayId: "page:menu" }, diagnostics)).toEqual({ type: "open-overlay", overlayId: "page:menu" })
    expect(normalizePrototypeAction({ type: "unknown" }, diagnostics)).toBeUndefined()
    expect(diagnostics).toHaveLength(1)
  })

  it("detects navigation cycles without rejecting overlay-only graphs", () => {
    const screens = [
      { id: "p:a", canvasPageId: "p", nodeId: "a", title: "A", width: 1, height: 1, order: 0 },
      { id: "p:b", canvasPageId: "p", nodeId: "b", title: "B", width: 1, height: 1, order: 1 }
    ]
    expect(hasPrototypeCycle({ screens, triggers: [{ id: "a", sourceNodeId: "a", event: "click", actions: [{ type: "navigate", targetScreenId: "p:b" }] }, { id: "b", sourceNodeId: "b", event: "click", actions: [{ type: "navigate", targetScreenId: "p:a" }] }] })).toBe(true)
    expect(hasPrototypeCycle({ screens, triggers: [{ id: "overlay", sourceNodeId: "a", event: "click", actions: [{ type: "open-overlay", overlayId: "p:menu" }] }] })).toBe(false)
  })
})
