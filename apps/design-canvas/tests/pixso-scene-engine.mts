import type { SceneNode } from "@open-pencil/scene-graph"
import assert from "node:assert/strict"
import { getWorldMatrix } from "@open-pencil/scene-graph/coordinate"
import { pixsoFixture } from "../../../tests/support/pixso-fixture"
import { restorePixsoScene } from "../src/pixso-scene-engine"
import { exportSceneJson, loadSceneJson } from "../src/scene-json"
import { mergeCanvasRoots } from "../../../src/main/services/design/canvas/dom-to-scene"
import { domSceneEngine } from "../src/dom-scene-engine"

const json = JSON.stringify(pixsoFixture)
const { graph, page, diagnostics } = restorePixsoScene(json, "Pixso 测试")
const find = (id: string): SceneNode => {
  const node = [...graph.getAllNodes()].find((node) => node.source.id === id)
  assert.ok(node, `Missing source node ${id}`)
  return node
}
const expectedMatrix = (id: string, expected: number[]): void => {
  const actual = getWorldMatrix(find(id), graph)
  assert.ok(
    actual.every((entry, index) => Math.abs(entry - expected[index]) < 0.0001),
    JSON.stringify(actual)
  )
}
const frame = find("37:82")
assert.equal(frame.layoutWrap, "WRAP")
assert.equal(frame.counterAxisSizing, "HUG")
assert.equal(frame.counterAxisAlign, "CENTER")
assert.equal(frame.counterAxisSpacing, 6)
assert.equal(frame.clipsContent, true)

const mask = find("37:83")
assert.equal(mask.maskType, "VECTOR")
assert.equal(mask.isMask, true)
assert.equal(mask.independentCorners, true)
assert.equal(mask.independentStrokeWeights, false)
assert.equal(mask.strokeWeight, 1)
assert.equal(mask.fills[0].color.a, 1)
assert.equal(mask.fills[1].type, "SOLID")
assert.equal(mask.fills[1].opacity, 0.6)
assert.equal(graph.images.size, 0)
assert.ok(
  diagnostics.some((item) => item.code === "pixso-image-placeholder" && item.nodeId === mask.id)
)

const group = find("37:84")
assert.equal(group.effects[0].color.a, 0.4)
assert.equal(group.effects[1].visible, false)
assert.equal(find("37:90").x, 11)
assert.equal(find("37:90").visible, false)
assert.equal(find("37:92").x, 5)
assert.equal(find("37:92").y, 6)
assert.equal(
  [...graph.getAllNodes()].some((node) => node.source.id === "37:91"),
  false
)
const vector = find("37:89")
assert.equal(vector.x, 40)
assert.equal(vector.y, 35)
assert.equal(vector.vectorNetwork?.vertices[1].x, 22)
assert.equal(vector.vectorNetwork?.vertices[0].handleMirroring, "NONE")
assert.deepEqual(vector.vectorNetwork?.segments[0].tangentStart, { x: 3, y: -2 })
assert.equal(vector.vectorNetwork?.regions[0].fills?.[0].color.a, 1)
assert.equal(find("37:118").vectorNetwork?.regions[0].windingRule, "EVENODD")

const text = find("37:101")
assert.equal(text.text, "文字😀")
assert.equal(text.fontWeight, 500)
assert.equal(text.strokeCap, "NONE")
assert.equal(text.fills[0].color.r, 0)
assert.equal(text.lineHeight, null)
assert.equal(text.layoutAlignSelf, "AUTO")
assert.equal(text.styleRuns[1].start, 2)
assert.equal(text.styleRuns[1].length, 2)
assert.equal(text.styleRuns[1].style.italic, true)
assert.deepEqual(text.styleRuns[1].style.lineHeight, { unit: "PIXELS", value: 24 })

const rotation = find("37:117")
assert.equal(rotation.type, "FRAME")
assert.equal(rotation.rotation, -90)
expectedMatrix("37:117", [0, 1, 558, -1, 0, 40, 0, 0, 1])
expectedMatrix("I37:117;34:5724", [0, 1, 562, -1, 0, 38, 0, 0, 1])

const bareText = {
  id: "text",
  type: "TEXT",
  characters: "😀",
  fills: [],
  styledTextSegments: [{ start: 0, end: 1 }]
}
const empty = restorePixsoScene(JSON.stringify([bareText]), "空填充")
const importedText = empty.graph.getChildren(empty.page.id)[0]
assert.deepEqual(importedText.fills, [])
assert.deepEqual(importedText.styleRuns, [])
assert.ok(empty.diagnostics.some((item) => item.code === "pixso-text-range"))
assert.throws(() => restorePixsoScene(JSON.stringify([bareText, bareText]), "重复"), /重复/)
let deep: object = bareText
for (let index = 0; index < 130; index++)
  deep = { id: String(index), type: "FRAME", children: [deep] }
assert.throws(() => restorePixsoScene(JSON.stringify([deep]), "过深"), /层级/)
const oversized = Array.from({ length: 50_001 }, (_, index) => ({
  id: "r" + index,
  type: "RECTANGLE",
  removed: true
}))
assert.throws(() => restorePixsoScene(JSON.stringify(oversized), "过多"), /数量/)
const scene = JSON.parse(exportSceneJson(graph, page.id, 0))
const joined = mergeCanvasRoots(scene, { scene, diagnostics }, "merge", domSceneEngine)
const loaded = loadSceneJson(JSON.stringify(joined.scene))
const roots = loaded.graph.getChildren(loaded.pageId)
assert.equal(loaded.revision, 1)
assert.equal(roots.length, 4)
assert.equal(roots[3].x - roots[2].x, roots[1].x - roots[0].x)
assert.equal(roots[3].y - roots[2].y, roots[1].y - roots[0].y)
assert.ok(joined.diagnostics.some((item) => item.nodeId?.startsWith("pixso_merge_")))
console.log("Pixso editable scene, geometry, diagnostics and multi-root merge passed")
