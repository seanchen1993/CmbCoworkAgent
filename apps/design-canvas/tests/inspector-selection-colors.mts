import assert from "node:assert/strict"
import { createDocumentGraph, replaceSelectionColor, selectionColors } from "@open-pencil/core"
const graph = createDocumentGraph("selection-test", "light")
const page = graph.getPages()[0]
const first = graph.createNode("RECTANGLE", page.id, { fills: [{ type: "SOLID", color: { r: 1, g: 0, b: 0, a: 1 }, opacity: 1, visible: true }] })
const second = graph.createNode("RECTANGLE", page.id, { fills: [{ type: "SOLID", color: { r: 1, g: 0, b: 0, a: 1 }, opacity: 1, visible: true }] })
const colors = selectionColors(graph, [first.id, second.id])
assert.equal(colors[0].count, 2)
const changes = replaceSelectionColor(graph, [first.id, second.id], colors[0], { color: { r: 0, g: 0, b: 1, a: 1 }, opacity: 1 })
assert.equal(changes.length, 2)
for (const change of changes) graph.updateNode(change.id, change.changes)
assert.equal(graph.getNode(first.id)!.fills[0].color.b, 1)
console.log("inspector-selection-colors: ok")
