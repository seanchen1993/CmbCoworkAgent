import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { createOpenPencilAdapter } from "../../apps/design-canvas/src/openpencil-adapter"
import { firstImportPage } from "../../apps/design-canvas/src/import-viewport"
import { domSceneEngine } from "../../apps/design-canvas/src/dom-scene-engine"
import {
  mergeCanvasRoots,
  mergeDomArtboard
} from "../../src/main/services/design/canvas/dom-to-scene"
import type { CanvasImportFocus, SerializedCanvasScene } from "../../src/shared/design-canvas"

vi.mock("../../apps/design-canvas/src/offline-fonts", () => ({
  diagnoseFonts: async () => [],
  prepareOfflineFonts: async () => undefined,
  loadOfflineFace: async () => null,
  collectOfflineFontUses: () => ({ nodes: [], signature: "" }),
  inspectOfflineFonts: async () => ({ missing: new Map(), pending: new Set() })
}))

function board(x = 0, y = 0, width = 1440, height = 900) {
  const graph = domSceneEngine.create("Imported")
  const artboardId = graph.create("FRAME", graph.pageId, { x, y, width, height })
  return { scene: graph.serialize(), artboardId, diagnostics: [] }
}

describe("canvas import viewport", () => {
  let adapter: ReturnType<typeof createOpenPencilAdapter>
  const signal = new AbortController().signal
  const frames = new Map<number, FrameRequestCallback>()
  function tick() {
    const batch = [...frames.values()]
    frames.clear()
    for (const callback of batch) callback(0)
  }
  function load(scene: SerializedCanvasScene, fitImport?: CanvasImportFocus, preserveView = false) {
    return adapter.execute(
      {
        type: "load_scene_json",
        json: JSON.stringify(scene),
        durable: true,
        preserveView,
        fitImport
      },
      signal
    )
  }
  function viewport() {
    const { panX, panY, zoom } = adapter.editor.state
    return { panX, panY, zoom }
  }
  function expectCentered(x: number, y: number, scale: number) {
    const { panX, panY, zoom } = viewport()
    const { width, height } = adapter.editor.getViewportSize()
    const chrome = adapter.editor.getViewportChrome()
    expect(zoom).toBeCloseTo(scale)
    expect(x * zoom + panX).toBeCloseTo((width + chrome.left - chrome.right) / 2)
    expect(y * zoom + panY).toBeCloseTo((height + chrome.top - chrome.bottom) / 2)
  }

  beforeEach(() => {
    let sequence = 0
    vi.stubGlobal("requestAnimationFrame", (callback: FrameRequestCallback) => {
      frames.set(++sequence, callback)
      return sequence
    })
    vi.stubGlobal("cancelAnimationFrame", (id: number) => frames.delete(id))
    adapter = createOpenPencilAdapter()
    vi.stubGlobal("document", { hidden: false })
    adapter.editor.setViewportChrome({ left: 10, right: 20, top: 12, bottom: 60 })
    adapter.importViewport.resize(670, 552)
  })
  afterEach(() => {
    adapter.dispose()
    frames.clear()
    vi.unstubAllGlobals()
  })

  it("fits offset content after a placeholder resize and stops after layout settles", async () => {
    adapter.importViewport.resize(1, 1)
    const imported = board(-2400, 4700)
    await load(imported.scene, "page")
    tick()
    tick()
    adapter.importViewport.resize(430, 552)
    expectCentered(-1680, 5150, 336 / 1440)
    tick()
    adapter.importViewport.resize(670, 552)
    expectCentered(-1680, 5150, 576 / 1440)
    tick()
    tick()
    const settled = viewport()
    adapter.importViewport.resize(1200, 900)
    expect(viewport()).toEqual(settled)
    expect(adapter.editor.graph.getNode(imported.artboardId)).toMatchObject({ x: -2400, y: 4700 })
  })

  it("fits just the appended DOM board, retaining the original selection and undo view", async () => {
    const initial = board()
    await load(initial.scene, "page")
    adapter.selectLayer(initial.artboardId, false)
    adapter.editor.zoomToLevel(1)
    const merged = mergeDomArtboard(initial.scene, board(), "append", domSceneEngine)
    expect(merged.insertedRootIds).toEqual([merged.artboardId])
    await load(merged.scene, { nodeIds: merged.insertedRootIds! }, true)
    expectCentered(1488 + 720, 450, 576 / 1440)
    expect([...adapter.editor.state.selectedIds]).toEqual([initial.artboardId])
    const focused = viewport()
    await load(initial.scene, undefined, true)
    adapter.importViewport.resize(900, 800)
    expect(viewport()).toEqual(focused)
    await load(merged.scene, undefined, true)
    expect(viewport()).toEqual(focused)
  })

  it("fits all newly merged visible roots, excluding hidden and unrelated content", async () => {
    const initial = board()
    await load(initial.scene, "page")
    const graph = domSceneEngine.create("Pixso")
    graph.create("FRAME", graph.pageId, { x: 0, y: 0, width: 500, height: 800 })
    graph.create("FRAME", graph.pageId, { x: 650, y: 0, width: 500, height: 800 })
    graph.create("FRAME", graph.pageId, { x: 8000, y: 0, width: 50, height: 50, visible: false })
    const merged = mergeCanvasRoots(
      initial.scene,
      { scene: graph.serialize(), diagnostics: [] },
      "multi",
      domSceneEngine
    )
    expect(merged.insertedRootIds).toHaveLength(3)
    await load(merged.scene, { nodeIds: merged.insertedRootIds! }, true)
    expectCentered(1488 + 575, 400, 576 / 1150)
    expect(adapter.editor.state.selectedIds.size).toBe(0)
  })

  it("uses the first page with visible artwork and never enlarges a small import", async () => {
    const { graph, state } = adapter.editor
    graph.createNode("FRAME", state.currentPageId, { visible: false })
    const second = graph.addPage("Design")
    graph.createNode("FRAME", second.id, { width: 80, height: 60 })
    expect(firstImportPage(graph).id).toBe(second.id)
    await load(board(3000, -200, 80, 60).scene, "page")
    expectCentered(3040, -170, 1)
  })

  it("keeps the fit pending while hidden and measures rotated artboards in world coordinates", async () => {
    const graph = domSceneEngine.create("Rotated")
    graph.create("FRAME", graph.pageId, { x: 100, y: -800, width: 1200, height: 100, rotation: 90 })
    const scene = graph.serialize()
    const [box] = domSceneEngine.occupied(scene)
    expect(box.height).toBeCloseTo(1200)
    await load(scene, "page")
    tick()
    vi.stubGlobal("document", { hidden: true })
    tick()
    adapter.importViewport.resize(640, 496)
    vi.stubGlobal("document", { hidden: false })
    adapter.importViewport.fit()
    expectCentered(box.x + box.width / 2, box.y + box.height / 2, 360 / 1200)
  })

  it.each(["pan", "zoom", "restore"])(
    "respects %s before an outstanding resize",
    async (action) => {
      await load(board().scene, "page")
      if (action === "pan") adapter.editor.pan(50, -75)
      if (action === "zoom") adapter.editor.zoomToLevel(1.25)
      if (action === "restore")
        await adapter.execute(
          {
            type: "set_viewport",
            viewport: { x: 10, y: 230, zoom: 1.5 }
          },
          signal
        )
      const chosen = viewport()
      adapter.importViewport.resize(300, 300)
      expect(viewport()).toEqual(chosen)
    }
  )
})
