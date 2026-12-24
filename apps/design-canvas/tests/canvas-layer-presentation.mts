import assert from "node:assert/strict"
import { describeLayer } from "../src/components/layer-presentation"
import { defaultChartSpec } from "../src/charts/chart-types"
import { canvasIconRegistry } from "../src/components/icons/canvas-icon-registry"
const layer = { type: "FRAME" as const, layoutMode: "NONE" as const, layoutWrap: "NO_WRAP" as const, layoutGrids: [], pluginData: [{ pluginId: "cmb-design-chart", key: "spec", value: JSON.stringify(defaultChartSpec("pie")) }] }
assert.equal(describeLayer(layer).description, "饼图")
assert.equal(describeLayer({ ...layer, pluginData: [] }).description, "画框")
assert.notEqual(canvasIconRegistry.pen, canvasIconRegistry.pencil)
assert.ok(canvasIconRegistry.trash && canvasIconRegistry.close && canvasIconRegistry.search)
console.log("canvas-layer-presentation: ok")
