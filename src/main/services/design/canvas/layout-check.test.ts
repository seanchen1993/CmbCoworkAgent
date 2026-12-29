import { describe, expect, it } from "vitest"
import type { CanvasLayoutNode } from "../../../../shared/design-canvas"
import type { CanvasLayoutPlan } from "../../../../shared/design-canvas-plan"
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

  it("reports drift only for a matching top-level frame", () => {
    const plannedLayout: CanvasLayoutPlan = {
      version: 1,
      pageId: "page",
      baseRevision: 1,
      bounds: { x: 0, y: 0, width: 400, height: 300 },
      shells: [{
        viewId: "screen",
        parentId: "page",
        title: "登录页",
        x: 0,
        y: 0,
        width: 400,
        height: 300,
        contentBounds: { x: 0, y: 0, width: 400, height: 300 }
      }]
    }
    expect(checkCanvasLayout([
      layer("page", null, 0, 0, 0, 0, { type: "CANVAS" }),
      layer("screen", "page", 20, 0, 400, 300, { type: "FRAME", name: "登录页" }),
      layer("nested", "screen", 20, 16, 120, 20, { type: "FRAME", name: "登录页" }),
      layer("non-frame", "page", 500, 0, 400, 300, { type: "GROUP", name: "登录页" })
    ], { plannedLayout })).toEqual([
      expect.objectContaining({ nodeId: "screen", kind: "overflow", severity: "warning" })
    ])
  })

  it("does not flag an interior header text as a title-safe-zone violation", () => {
    const plan: CanvasLayoutPlan = {
      version: 1,
      pageId: "page",
      baseRevision: 1,
      bounds: { x: 0, y: 0, width: 400, height: 300 },
      shells: [{
        viewId: "screen",
        parentId: "page",
        title: "登录页",
        x: 0,
        y: 0,
        width: 400,
        height: 300,
        contentBounds: { x: 0, y: 0, width: 400, height: 300 }
      }]
    }
    expect(checkCanvasLayout([
      layer("page", null, 0, 0, 0, 0, { type: "CANVAS" }),
      layer("screen", "page", 0, 0, 400, 300, { type: "FRAME", name: "登录页" }),
      layer("header", "screen", 0, 16, 120, 20, { type: "TEXT", boundsInParent: { x: 0, y: 16, width: 120, height: 20 } })
    ], { plannedLayout: plan })).toEqual([])
  })

  it("reports top-level artboards whose title bands overlap", () => {
    const diagnostics = checkCanvasLayout([
      layer("page", null, 0, 0, 0, 0, { type: "CANVAS" }),
      layer("a", "page", 0, 100, 400, 300, { type: "FRAME" }),
      layer("b", "page", 0, 430, 400, 300, { type: "FRAME" })
    ])
    expect(diagnostics).toEqual(expect.arrayContaining([
      expect.objectContaining({ nodeId: "b", relatedNodeId: "a", kind: "overlap", severity: "warning" })
    ]))
  })

  it("checks full containment but does not compare artboards across pages or include groups", () => {
    const diagnostics = checkCanvasLayout([
      layer("page-a", null, 0, 0, 0, 0, { type: "CANVAS" }),
      layer("page-b", null, 0, 0, 0, 0, { type: "CANVAS" }),
      layer("a", "page-a", 0, 0, 400, 300, { type: "FRAME" }),
      layer("nested-bounds", "page-a", 0, 100, 100, 100, { type: "FRAME" }),
      layer("other-page", "page-b", 0, 0, 400, 300, { type: "FRAME" }),
      layer("group", "page-a", 0, 0, 400, 300, { type: "GROUP" })
    ])
    expect(diagnostics).toEqual([
      expect.objectContaining({ nodeId: "nested-bounds", relatedNodeId: "a", kind: "overlap" })
    ])
  })

  it("skips planned shell drift on a different page", () => {
    const plan: CanvasLayoutPlan = {
      version: 1,
      pageId: "page-a",
      baseRevision: 1,
      bounds: { x: 0, y: 0, width: 400, height: 300 },
      shells: [{
        viewId: "screen",
        parentId: "page-a",
        title: "登录页",
        x: 0,
        y: 0,
        width: 400,
        height: 300,
        contentBounds: { x: 0, y: 0, width: 400, height: 300 }
      }]
    }
    expect(checkCanvasLayout([
      layer("page-b", null, 0, 0, 0, 0, { type: "CANVAS" }),
      layer("screen", "page-b", 100, 100, 400, 300, { type: "FRAME", name: "登录页" })
    ], { pageId: "page-b", plannedLayout: plan })).toEqual([])
  })
})
