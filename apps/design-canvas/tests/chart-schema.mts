import assert from "node:assert/strict"
import { defaultChartSpec } from "../src/charts/chart-types"
import { isChartSpec, validateChartSpec } from "../src/charts/chart-schema"
const spec = defaultChartSpec("donut")
assert.equal(validateChartSpec(spec).type, "donut")
assert.ok(isChartSpec(spec))
assert.throws(() => validateChartSpec({ ...spec, series: [{ ...spec.series[0], values: [1] }] }))
assert.throws(() => validateChartSpec({ ...spec, palette: ["red"] }))
console.log("chart-schema: ok")
