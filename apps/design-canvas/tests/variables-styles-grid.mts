import assert from "node:assert/strict"
import { createDefaultEditorState, createDocumentGraph, createEditor } from "@open-pencil/core"
import { createDefaultLayoutGrid, moveLayoutGrid, removeLayoutGridAt, updateLayoutGridAt } from "../src/components/inspector/LayoutGridEditor"
import { normalizeVariableValue } from "../src/components/DesignSystemPanel"

const grid = createDefaultLayoutGrid("COLUMNS")
assert.equal(grid.pattern, "COLUMNS")
assert.deepEqual(updateLayoutGridAt([grid], 0, { count: 6 })[0].count, 6)
const moved = moveLayoutGrid([grid, createDefaultLayoutGrid("ROWS")], 0, 1)
assert.equal(moved[0].pattern, "ROWS")
assert.equal(removeLayoutGridAt(moved, 0).length, 1)
assert.deepEqual(normalizeVariableValue("BOOLEAN", "true"), true)
assert.equal(normalizeVariableValue("FLOAT", "2.5"), 2.5)
assert.deepEqual(normalizeVariableValue("COLOR", "#3366ff"), { r: 0x33 / 255, g: 0x66 / 255, b: 1, a: 1 })

const graph = createDocumentGraph("design", "light")
const editor = createEditor({ graph, state: createDefaultEditorState(graph.getPages()[0].id) })
try {
  const collection = graph.createCollection("Brand")
  editor.addCollection(collection)
  assert.equal(editor.getCollections()[0].name, "Brand")
  const variable = graph.createVariable("gap", "FLOAT", collection.id, 8)
  editor.addVariable(variable)
  editor.updateVariableValue(variable.id, collection.defaultModeId, 12)
  assert.equal(graph.resolveNumberVariable(variable.id), 12)
  const modeId = editor.addMode(collection.id, "Dark")
  assert.ok(modeId)
  editor.updateVariableValue(variable.id, modeId!, 16)
  assert.equal(graph.getVariablesForCollection(collection.id)[0].valuesByMode[modeId!], 16)
  console.log("variables-styles-grid: ok")
} finally {
  editor.dispose()
}
