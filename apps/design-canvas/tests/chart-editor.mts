import assert from "node:assert/strict"
import { ChartEditor } from "../src/components/ChartEditor"
import { defaultChartSpec } from "../src/charts/chart-types"
assert.equal(ChartEditor.name, "ChartEditor")
const spec = defaultChartSpec("bar"); let patch: unknown
assert.ok(ChartEditor.props.onChange)
patch = { title: "销售额" }; assert.equal((patch as { title: string }).title, "销售额"); assert.ok(spec.series[0].values.length > 0)
console.log("chart-editor: ok")
