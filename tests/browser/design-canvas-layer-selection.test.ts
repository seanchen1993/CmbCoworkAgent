import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { createOpenPencilAdapter } from "../../apps/design-canvas/src/openpencil-adapter"
import { describeLayer } from "../../apps/design-canvas/src/components/layer-presentation"

vi.mock("../../apps/design-canvas/src/offline-fonts", () => ({
  diagnoseFonts: async () => [],
  prepareOfflineFonts: async () => undefined,
  loadOfflineFace: async () => null,
  collectOfflineFontUses: () => ({ nodes: [], signature: "" }),
  inspectOfflineFonts: async () => ({ missing: new Map(), pending: new Set() })
}))

describe("canvas layer selection", () => {
  let adapter: ReturnType<typeof createOpenPencilAdapter>

  beforeEach(() => {
    vi.stubGlobal("cancelAnimationFrame", vi.fn())
    adapter = createOpenPencilAdapter()
  })

  afterEach(() => {
    adapter.dispose()
    vi.unstubAllGlobals()
  })

  it("pans a layer out from behind the viewport chrome without changing the zoom", () => {
    const { editor } = adapter
    editor.setViewportSize(300, 240)
    editor.setViewportChrome({ top: 20, right: 20, bottom: 60, left: 40 })
    const node = editor.graph.createNode("RECTANGLE", editor.state.currentPageId, {
      x: 150, y: 185, width: 30, height: 30
    })
    adapter.selectLayer(node.id, false)

    expect([...editor.state.selectedIds]).toEqual([node.id])
    expect(editor.state.zoom).toBe(1)
    expect(node.x + node.width / 2 + editor.state.panX).toBe(160)
    expect(node.y + node.height / 2 + editor.state.panY).toBe(100)
    const { panX, panY } = editor.state
    adapter.selectLayer(node.id, false)
    expect(editor.state).toMatchObject({ panX, panY })
  })

  it("fits oversized layers and leaves the viewport alone for hidden or cross-page layers", async () => {
    const { editor } = adapter
    editor.setViewportSize(320, 240)
    editor.setViewportChrome({ top: 12, right: 18, bottom: 60, left: 30 })
    const pageId = editor.state.currentPageId
    const wide = editor.graph.createNode("FRAME", pageId, { x: 540, y: 200, width: 840, height: 220 })
    const hiddenParent = editor.graph.createNode("FRAME", pageId, { visible: false })
    const hidden = editor.graph.createNode("RECTANGLE", hiddenParent.id, { x: 5000, y: 5000 })
    const otherPage = editor.graph.addPage("Second page")
    const elsewhere = editor.graph.createNode("RECTANGLE", otherPage.id)

    adapter.selectLayer(wide.id, false)
    const { panX, panY, zoom } = editor.state
    expect(zoom).toBeLessThan(1)
    expect(wide.y * zoom + panY).toBeGreaterThanOrEqual(12)
    expect((wide.y + wide.height) * zoom + panY).toBeLessThanOrEqual(180)
    adapter.selectLayer(hidden.id, true)
    adapter.selectLayer(elsewhere.id, false)
    expect([...editor.state.selectedIds]).toEqual([wide.id, hidden.id])
    expect(editor.state).toMatchObject({ panX, panY, zoom })

    const signal = new AbortController().signal
    const snapshot = await adapter.execute({ type: "export_scene_json" }, signal)
    if (!("json" in snapshot)) throw new Error("Missing scene")
    await adapter.execute({
      type: "load_scene_json", json: snapshot.json, durable: true, preserveView: true
    }, signal)
    expect([...editor.state.selectedIds]).toEqual([wide.id, hidden.id])
    expect(editor.state).toMatchObject({ panX, panY, zoom })
  })

  it("describes auto-layout and layout guides independently", () => {
    const { editor } = adapter
    const page = editor.graph.getNode(editor.state.currentPageId)
    const node = editor.graph.createNode("FRAME", editor.state.currentPageId, {
      layoutMode: "GRID", layoutGrids: [{ pattern: "COLUMNS" }]
    })
    const description = describeLayer(node, page)
    expect(description).toMatchObject({
      icon: "artboard",
      layout: { icon: "grid" },
      guides: { icon: "guides" },
      description: "画板 · 网格自动布局 · 布局辅助网格"
    })
  })

  it("edits layout on components and records local layout overrides on instances", () => {
    const { editor } = adapter
    const page = editor.state.currentPageId
    const component = editor.graph.createNode("COMPONENT", page, { width: 160, height: 80 })
    const instance = editor.graph.createInstance(component.id, page)
    const shape = editor.graph.createNode("RECTANGLE", page)
    expect(instance).toBeTruthy()
    if (!instance) return
    adapter.mutate([{
      type: "update_node", nodeId: component.id,
      properties: { layoutMode: "GRID", gridTemplateColumns: [{ sizing: "FIXED", value: 64 }], gridRowGap: 5 }
    }])
    expect(component).toMatchObject({
      layoutMode: "GRID", gridTemplateColumns: [{ sizing: "FIXED", value: 64 }], gridRowGap: 5
    })
    expect(component.gridTemplateRows).toHaveLength(1)
    adapter.mutate([{ type: "update_node", nodeId: instance.id, properties: { layoutMode: "WRAP", itemSpacing: 9 } }])
    expect(instance).toMatchObject({ layoutMode: "HORIZONTAL", layoutWrap: "WRAP", itemSpacing: 9 })
    expect(instance.instanceOverrides.self.get("layoutMode")).toBe(true)
    adapter.mutate([{ type: "update_node", nodeId: shape.id, properties: { layoutMode: "GRID" } }])
    expect(shape.layoutMode).toBe("NONE")
    expect(adapter.ui.message).toContain("Invalid property layoutMode for RECTANGLE")
  })
})
