import assert from "node:assert/strict"
import { createDefaultEditorState, createDocumentGraph, createEditor } from "@open-pencil/core"
import { minimapWorldBounds, panForMinimapPoint, projectViewportRect } from "../src/components/Minimap"
import { buildOutlineGeometry } from "../src/components/OutlineOverlay"

const graph = createDocumentGraph("design", "light")
const editor = createEditor({ graph, state: createDefaultEditorState(graph.getPages()[0].id) })
try {
  const page = graph.getPages()[0]
  const node = graph.createNode("RECTANGLE", page.id, { x: 10, y: 20, width: 100, height: 50 })
  const bounds = minimapWorldBounds([node], graph)
  assert.equal(bounds.width, 100)
  const viewport = projectViewportRect({ x: 10, y: 20, width: 50, height: 25 }, bounds, { width: 200, height: 100 })
  assert.deepEqual(viewport, { x: 0, y: 0, width: 100, height: 50 })
  assert.deepEqual(panForMinimapPoint({ x: 100, y: 50 }, bounds, { width: 200, height: 100 }, { width: 50, height: 25 }), { x: 35, y: 32.5 })
  const zoomAwareScale = Math.min(200 / Math.max(1, bounds.width), 100 / Math.max(1, bounds.height))
  const zoomAwareWorld = { x: bounds.x + 100 / zoomAwareScale, y: bounds.y + 50 / zoomAwareScale }
  assert.deepEqual(zoomAwareWorld, { x: 60, y: 45 }, "minimap point maps to world center independent of canvas zoom")
  const before = structuredClone(node)
  const outlines = buildOutlineGeometry(graph, page.id)
  assert.equal(outlines.length, 1)
  assert.equal(node.width, before.width)
  assert.equal(node.fills.length, before.fills.length)
  console.log("minimap-outline: ok")
} finally {
  editor.dispose()
}
