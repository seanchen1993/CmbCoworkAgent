import assert from "node:assert/strict"
import { SceneGraph } from "@open-pencil/scene-graph"
import { defaultChartSpec } from "../src/charts/chart-types"
import { chartCardSize, regenerateChartChildren } from "../src/charts/chart-generator"
const graph = new SceneGraph(); const page = graph.getPages()[0]; const frame = graph.createNode("FRAME", page.id, {})
for (const type of ["bar", "line", "area", "pie", "donut"] as const) {
  regenerateChartChildren(graph, frame, defaultChartSpec(type))
  assert.equal(frame.width, chartCardSize.width)
  assert.ok(frame.childIds.some((id) => graph.getNode(id)?.type === "TEXT"))
  assert.ok(frame.childIds.some((id) => graph.getNode(id)?.type === "RECTANGLE" || graph.getNode(id)?.type === "VECTOR"))
}
const pie = defaultChartSpec("pie")
pie.labels = ["总计"]
pie.series = [{ ...pie.series[0], values: [100] }]
regenerateChartChildren(graph, frame, pie)
assert.equal(frame.childIds.filter((id) => graph.getNode(id)?.name?.startsWith("图表/图例/")).length, 1)
assert.ok(frame.childIds.some((id) => graph.getNode(id)?.type === "ELLIPSE"))
assert.ok(frame.childIds.some((id) => graph.getNode(id)?.type === "TEXT" && graph.getNode(id)?.fontFamily === "Noto Sans SC"))
console.log("chart-generator: ok")
