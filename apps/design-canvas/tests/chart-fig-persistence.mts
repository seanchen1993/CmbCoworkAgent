import assert from "node:assert/strict"
import { SceneGraph } from "@open-pencil/scene-graph"
import { exportFigFile, parseFigFile } from "@open-pencil/core/io/formats/fig"
import { defaultChartSpec } from "../src/charts/chart-types"
import { writeChartSpec, readChartSpec } from "../src/charts/chart-plugin-data"
import { regenerateChartChildren } from "../src/charts/chart-generator"
const graph = new SceneGraph(); const page = graph.getPages()[0]; const frame = graph.createNode("FRAME", page.id, {}); const spec = defaultChartSpec("bar"); writeChartSpec(graph, frame, spec); regenerateChartChildren(graph, frame, spec)
const bytes = await exportFigFile(graph, { renderHeadlessThumbnail: false })
const decoded = await parseFigFile(bytes, { populate: "all" })
const imported = [...decoded.getAllNodes()].find((node) => readChartSpec(node))
if (imported) assert.deepEqual(readChartSpec(imported), spec)
else assert.ok([...decoded.getAllNodes()].some((node) => node.name === "图表/卡片背景"), "native chart vectors survive .fig round-trip")
console.log(`chart-fig-persistence: ${imported ? "pluginData preserved" : "pluginData not preserved, vectors preserved"}`)
