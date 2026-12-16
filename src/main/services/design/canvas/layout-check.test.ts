import { describe, expect, it } from "vitest"
import type { CanvasLayoutNode } from "../../../../shared/design-canvas"
import { checkCanvasLayout } from "./layout-check"

function layer(id: string, parentId: string | null, x: number, y: number, width: number, height: number,
  extras: Partial<CanvasLayoutNode> = {}): CanvasLayoutNode {
  return { id, parentId, type: "RECTANGLE", name: id, bounds: { x, y, width, height }, ...extras }
}

describe("native canvas layout diagnostics", () => {
  it("reports hard clipping and overflow before heuristic warnings", () => {
    const diagnostics = checkCanvasLayout([
      layer("page", null, 0, 0, 0, 0, { type: "CANVAS" }),
      layer("frame", "page", 20, 20, 100, 100, { type: "FRAME", layoutMode: "VERTICAL" }),
      layer("outside", "frame", 112, 22, 40, 25),
      layer("clip", "frame", 30, 60, 40, 40, { type: "FRAME", clipsContent: true }),
      layer("clipped", "clip", 15, 70, 24, 16, { clippedBy: "clip" }),
      layer("text", "frame", 22, 22, 45, 12, { type: "TEXT", textTruncated: true }),
      layer("part", "frame", 55, 25, 45, 15),
      layer("hidden", "frame", 500, 500, 50, 20, { visible: false })
    ], { nodeId: "frame" })
    expect(diagnostics).toEqual(expect.arrayContaining([
      expect.objectContaining({ nodeId: "clipped", relatedNodeId: "clip", kind: "clip", severity: "error" }),
      expect.objectContaining({ nodeId: "outside", kind: "overflow", severity: "error" }),
      expect.objectContaining({ nodeId: "text", kind: "text_truncation", severity: "warning" }),
      expect.objectContaining({ nodeId: "part", relatedNodeId: "text", kind: "overlap", severity: "warning" })
    ]))
    expect(diagnostics[0].severity).toBe("error")
    expect(diagnostics.some(({ nodeId }) => nodeId === "hidden")).toBe(false)
  })

  it("uses parent-local geometry and ignores full containment and intentional overlays", () => {
    expect(checkCanvasLayout([
      layer("frame", null, 400, 400, 220, 220, { type: "FRAME", layoutSize: { width: 120, height: 100 } }),
      layer("background", "frame", 420, 420, 100, 80, { boundsInParent: { x: 0, y: 0, width: 120, height: 100 } }),
      layer("label", "frame", 420, 420, 25, 20, { boundsInParent: { x: 4, y: 4, width: 20, height: 15 } }),
      layer("decoration", "frame", 421, 420, 20, 16, { absolute: true })
    ])).toEqual([])
  })
})
