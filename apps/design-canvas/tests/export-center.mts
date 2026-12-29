import assert from "node:assert/strict"
import { createDefaultEditorState, createDocumentGraph, createEditor } from "@open-pencil/core"
import { deduplicateExportFilenames, executeCanvasExport, resolveExportDimensions, resolveExportTargets } from "../src/export/export-targets"
import { normalizeExportSetting } from "../src/components/ExportPanel"

const graph = createDocumentGraph("design", "light")
const editor = createEditor({ graph, state: createDefaultEditorState(graph.getPages()[0].id) })
try {
  const page = graph.getPages()[0]
  const first = graph.createNode("RECTANGLE", page.id, { name: "Card", width: 100, height: 50 })
  const second = graph.createNode("RECTANGLE", page.id, { name: "Card", width: 80, height: 30 })
  graph.updateNode(first.id, { exportSettings: [{ format: "png", scale: 2, suffix: "hero" }] })
  assert.deepEqual(deduplicateExportFilenames(["Card.png", "Card.png", "Card.png"]), ["Card.png", "Card-2.png", "Card-3.png"])
  assert.deepEqual(normalizeExportSetting({ format: "svg" }), { format: "svg", scale: 1 })
  const targets = resolveExportTargets(graph, { target: "batch", nodeIds: [first.id, second.id], format: "PNG", scale: 2 })
  assert.equal(targets.length, 2)
  assert.notEqual(targets[0].filename, targets[1].filename)
  const savedTargets = resolveExportTargets(graph, { target: "batch", nodeIds: [first.id, second.id], format: "PNG", respectNodeSettings: true })
  assert.equal(savedTargets[0].setting.format, "png")
  assert.equal(savedTargets[0].setting.scale, 2)
  assert.deepEqual(resolveExportDimensions(graph, [first.id], { scale: 2 }, {}), { scale: 2, width: 200, height: 100 })
  assert.deepEqual(resolveExportDimensions(graph, [first.id], { scale: 1 }, { width: 200 }), { scale: 1, width: 200, height: 100 })
  const files = await executeCanvasExport(graph, { target: "selection", nodeIds: [first.id, second.id], format: "SVG" }, {
    renderSVG: () => "<svg />"
  })
  assert.equal(files.length, 1)
  assert.equal(new TextDecoder().decode(files[0].bytes), "<svg />")
  await assert.rejects(() => executeCanvasExport(graph, { target: "node", nodeIds: [], format: "PNG" }, { renderSVG: () => "<svg />" }), /没有可导出/)
  console.log("export-center: ok")
} finally {
  editor.dispose()
}
