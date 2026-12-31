import assert from "node:assert/strict"
import { SceneGraph } from "@open-pencil/scene-graph"
import { defaultChartSpec } from "../src/charts/chart-types"
import { readChartSpec, writeChartSpec } from "../src/charts/chart-plugin-data"
import { exportSceneJson, loadSceneJson } from "../src/scene-json"
const graph = new SceneGraph(); const page = graph.getPages()[0]; const frame = graph.createNode("FRAME", page.id, { pluginData: [{ pluginId: "other", key: "keep", value: "yes" }] }); const spec = defaultChartSpec("line")
writeChartSpec(graph, frame, spec)
const loaded = loadSceneJson(exportSceneJson(graph, page.id, 3)); const next = loaded.graph.getNode(frame.id)!
assert.deepEqual(readChartSpec(next), spec); assert.ok(next.pluginData.some((item) => item.pluginId === "other" && item.key === "keep"))
console.log("chart-persistence: ok")
