import "../src/engine-extensions/install.mjs"
import assert from "node:assert/strict"
import { pixsoFixture } from "../../../tests/support/pixso-fixture"
import { restorePixsoScene } from "../src/pixso-scene-engine"

const restored = restorePixsoScene(JSON.stringify(pixsoFixture), "Pixso fidelity")
assert.ok(restored.graph.getPages().length > 0)
assert.ok(restored.diagnostics.every((item) => item.message && (item.nodeId === undefined || restored.graph.getNode(item.nodeId) || item.code.startsWith("pixso-"))))
const nodes = [...restored.graph.getAllNodes()]
assert.ok(nodes.some((node) => node.type === "TEXT" && node.styleRuns.length >= 1))
assert.ok(nodes.some((node) => node.layoutGrids.length > 0 || node.type === "VECTOR"))
assert.ok(nodes.every((node) => node.strokes.every((stroke) => stroke.cap)))
const focused = restorePixsoScene(JSON.stringify([
  { id: "image", type: "RECTANGLE", width: 20, height: 20, fills: [{ type: "IMAGE", imageHash: "raw-image", scaleMode: "CROP", imageTransform: [[1, 0, 2], [0, 1, 3]], rotation: 12, filters: { exposure: 0.2 } }] },
  { id: "text", type: "TEXT", characters: "AB", styledTextSegments: [{ start: 0, end: 1, fontSize: 18, fontWeight: 700 }, { start: 1, end: 2, fontSize: 12 }] },
  { id: "grid", type: "FRAME", layoutMode: "GRID", layoutGrids: [{ pattern: "COLUMNS", count: 4, gutterSize: 8 }], children: [{ id: "child", type: "RECTANGLE", gridRowAnchorIndex: 0, gridColumnAnchorIndex: 1 }] },
  { id: "arrow", type: "LINE", strokes: [{ type: "SOLID", color: { r: 1, g: 0, b: 0 }, cap: "ARROW_EQUILATERAL", weight: 2 }] },
  { id: "sides", type: "RECTANGLE", independentStrokeWeights: true, individualStrokeWeights: { top: 1, right: 2, bottom: 3, left: 4 } },
  { id: "master", type: "COMPONENT", children: [{ id: "master-text", type: "TEXT", characters: "Master" }] },
  { id: "instance", type: "INSTANCE", mainComponentId: "master", overrides: [{ id: "instance-text", overriddenFields: ["characters"], properties: { characters: "Override" } }], children: [{ id: "instance-text", type: "TEXT", characters: "Override" }] }
]), "Pixso focused")
const focusedNodes = [...focused.graph.getAllNodes()]
assert.equal(focusedNodes.find((node) => node.source.id === "image")?.fills[0].type, "SOLID", "missing raw image is diagnosed without crashing")
assert.equal(focusedNodes.find((node) => node.source.id === "text")?.styleRuns.length, 2)
assert.equal(focusedNodes.find((node) => node.source.id === "grid")?.layoutGrids[0].count, 4)
assert.equal(focusedNodes.find((node) => node.source.id === "arrow")?.strokes[0].cap, "ARROW_EQUILATERAL")
assert.deepEqual(["borderTopWeight", "borderRightWeight", "borderBottomWeight", "borderLeftWeight"].map((field) => focusedNodes.find((node) => node.source.id === "sides")?.[field as "borderTopWeight" | "borderRightWeight" | "borderBottomWeight" | "borderLeftWeight"]), [1, 2, 3, 4])
console.log("pixso-fidelity-regression: ok")
