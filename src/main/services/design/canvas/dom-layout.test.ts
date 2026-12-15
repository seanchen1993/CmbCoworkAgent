import { describe, expect, it, vi } from "vitest"
import type { DomSnapshotNode } from "../../../../shared/design-canvas-dom-snapshot"
import { planDomImage } from "./dom-image-paint"
import { planDomLayout, tryDomLayout } from "./dom-layout"
import { isDomVectorSvg, mayCaptureDomPreview, prepareDomSvgFallbacks } from "./dom-svg"

const bounds = { x: 0, y: 0, width: 100, height: 40 }
const box = (style: DomSnapshotNode["style"], geometry = bounds): DomSnapshotNode =>
  ({ kind: "box", name: "box", bounds: geometry, style })

describe("DOM layout planning", () => {
  it("plans flexible fill with zero basis and keeps out-of-flow items absolute", () => {
    const row = box({ display: "flex", flexDirection: "row", justifyContent: "normal", alignItems: "center", columnGap: "10px" })
    const child = box({ flexBasis: "0%", flexGrow: "2", minWidth: "8px", maxWidth: "70px" }, { ...bounds, width: 60 })
    const floating = box({ position: "absolute" }, { ...bounds, x: -7 })
    expect(planDomLayout(row, [child, floating])).toMatchObject({
      frame: { layoutMode: "HORIZONTAL", itemSpacing: 10, counterAxisAlign: "CENTER" },
      children: [{ layoutGrow: 2, minWidth: 8, maxWidth: 70 }, { layoutPositioning: "ABSOLUTE" }]
    })
    expect(planDomLayout(row, [{ ...child, style: { marginLeft: "-2px" } }])).toBeUndefined()
    expect(planDomLayout(row, [{ ...child, bounds: { ...bounds, width: 104 } }])).toBeUndefined()
  })

  it("maps explicit Grid tracks and spans, rejecting implicit tracks and named lines", () => {
    const grid = { ...box({ display: "grid", gridTemplateColumns: "45px 45px", gridTemplateRows: "40px", columnGap: "10px" }),
      layout: { display: "grid", position: "static", gridColumns: "repeat(2, minmax(0px, 1fr))", gridRows: "40px" } }
    const spanning = box({ gridColumnStart: "1", gridColumnEnd: "span 2", gridRowStart: "1" })
    expect(planDomLayout(grid, [spanning])).toMatchObject({
      frame: { layoutMode: "GRID", gridColumnGap: 10, gridTemplateColumns: [{ sizing: "FR", value: 1 }, { sizing: "FR", value: 1 }] },
      children: [{ gridPosition: { column: 1, row: 1, columnSpan: 2, rowSpan: 1 }, layoutGrow: 1, layoutAlignSelf: "STRETCH" }]
    })
    for (const gridColumns of ["45px", "[start] 45px 45px", "subgrid", "repeat(auto-fit, 45px)"])
      expect(planDomLayout({ ...grid, layout: { ...grid.layout, gridColumns } }, [spanning])).toBeUndefined()
  })

  it.each([false, true])("restores the full subtree after divergence or an engine exception (%s)", throws => {
    const before = [
      { id: "root", bounds, fields: { layoutMode: "NONE" } },
      { id: "child", bounds: { ...bounds, width: 40 }, fields: { layoutMode: "GRID", layoutGrow: 0 } },
      { id: "nested", bounds: { ...bounds, x: 5, width: 10 }, fields: { layoutAlignSelf: "AUTO", gridPosition: { row: 2 } } }
    ]
    const nodes = new Map(before.map(node => [node.id, { ...node.bounds, ...node.fields }]))
    const graph = {
      snapshotLayout: () => before, get: (id: string) => nodes.get(id)!,
      update: (id: string, fields: Record<string, unknown>) => { nodes.set(id, { ...nodes.get(id)!, ...fields }) },
      layout: () => {
        graph.update("nested", { x: 19, layoutAlignSelf: "STRETCH", gridPosition: null })
        if (throws) throw new Error("layout was interrupted")
      }
    }
    expect(tryDomLayout(graph, "root", ["child"], { frame: { layoutMode: "HORIZONTAL" }, children: [{ layoutGrow: 1 }] })).toBe(false)
    expect(nodes.get("child")).toMatchObject({ layoutMode: "GRID", layoutGrow: 0, layoutPositioning: "ABSOLUTE", width: 40 })
    expect(nodes.get("nested")).toMatchObject({ x: 5, layoutAlignSelf: "AUTO", gridPosition: { row: 2 } })
  })
})

describe("DOM image plans", () => {
  it("maps a noncenter cover crop and an aligned scaled tile", () => {
    const cover = planDomImage({ area: bounds, clip: bounds, intrinsic: { width: 100, height: 100 }, size: "cover", position: "right bottom", object: true })
    expect(cover?.paint).toMatchObject({ imageScaleMode: "CROP", imageTransform: { m00: 1, m02: 0, m11: 0.4, m12: 0.6 } })
    const tile = planDomImage({ area: bounds, clip: bounds, intrinsic: { width: 10, height: 10 }, size: "20px 20px", position: "0% 0%", repeat: "repeat" })
    expect(tile).toMatchObject({ bounds, paint: { imageScaleMode: "TILE", scale: 2 }, approximated: false })
    expect(planDomImage({ area: bounds, clip: bounds, intrinsic: { width: 20, height: 20 }, size: "none", position: "right bottom", object: true })?.bounds)
      .toEqual({ x: 80, y: 20, width: 20, height: 20 })
  })

  it("spends SVG fallback only on failed vectors and caps attempts at sixteen", async () => {
    const good = '<svg width="100" height="40"><rect width="100" height="40"/></svg>'
    const unsupported = '<svg><g clip-path="url(#clip)"><rect width="10" height="10"/></g></svg>'
    expect(isDomVectorSvg(good)).toBe(true)
    expect(isDomVectorSvg(unsupported)).toBe(false)
    const vector = vi.fn((_, bounds) => bounds.x === 0)
    const raster = vi.fn(async () => "asset")
    const candidates: DomSnapshotNode[] = [
      ...Array.from({ length: 20 }, () => ({ ...box({}), kind: "svg" as const, svg: good })),
      { ...box({}, { ...bounds, width: 90, x: 1 }), kind: "svg", svg: good },
      ...Array.from({ length: 20 }, () => ({ ...box({}), kind: "svg" as const, rasterSvg: unsupported }))
    ]
    const snapshot = { title: "page", bounds, children: candidates, sensitiveRects: [bounds] }
    await prepareDomSvgFallbacks(snapshot, { vector, raster })
    expect(vector).toHaveBeenCalledTimes(21)
    expect(raster).toHaveBeenCalledTimes(16)
    expect(candidates.filter(node => node.fallback === "asset")).toHaveLength(16)
    expect(candidates.slice(0, 20).every(node => !node.fallback)).toBe(true)
    expect(mayCaptureDomPreview(snapshot)).toBe(false)
  })
})
