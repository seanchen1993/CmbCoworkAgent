import assert from "node:assert/strict"
import { createDefaultEditorState, createDocumentGraph, createEditor } from "@open-pencil/core"
import { addSliceRegion, hitTestSliceRegion, parseSliceRegions, removeSliceRegion, updateSliceRegion, writeSliceRegions } from "../src/components/SliceTool"
import { resolveExportTargets } from "../src/export/export-targets"

const graph = createDocumentGraph("design", "light")
const editor = createEditor({ graph, state: createDefaultEditorState(graph.getPages()[0].id) })
try {
  const page = graph.getPages()[0]
  const node = graph.createNode("RECTANGLE", page.id, { name: "Hero", width: 100, height: 80 })
  const first = addSliceRegion([], { name: "Hero slice", x: 0, y: 0, width: 100, height: 80, scale: 2, format: "PNG", nodeIds: [node.id] })
  const duplicate = writeSliceRegions({ pluginData: [{ pluginId: "other", key: "keep", value: "yes" }] }, [...first, { ...first[0] }])
  const parsed = parseSliceRegions({ pluginData: duplicate })
  assert.equal(parsed.length, 1)
  assert.equal(duplicate.some((entry) => entry.key === "keep"), true)
  assert.equal(hitTestSliceRegion(parsed, 50, 30)?.name, "Hero slice")
  assert.equal(updateSliceRegion(parsed, parsed[0].id, { width: 120 })[0].width, 120)
  assert.equal(removeSliceRegion(parsed, parsed[0].id).length, 0)
  assert.throws(() => addSliceRegion([], { name: "bad", x: 0, y: 0, width: -1, height: 20, scale: 1, format: "PNG", nodeIds: [] }), /无效/)
  const targets = resolveExportTargets(graph, { target: "batch", nodeIds: [page.id], format: "PNG", sliceRegions: parsed })
  assert.equal(targets[0].filename, "Hero slice.png")
  console.log("slices-outline: ok")
} finally {
  editor.dispose()
}
