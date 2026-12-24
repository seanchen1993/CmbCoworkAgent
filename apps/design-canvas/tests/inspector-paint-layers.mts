import assert from "node:assert/strict"
import { paintLayerTypeLabel } from "../src/components/inspector/PaintLayerRow"
import { parseOpacity } from "../src/components/inspector/inspector-format"
assert.equal(paintLayerTypeLabel("SOLID"), "纯色")
assert.equal(paintLayerTypeLabel("GRADIENT_LINEAR"), "线性渐变")
let layers = ["SOLID", "GRADIENT_LINEAR"]
layers.push("GRADIENT_RADIAL"); layers[0] = "GRADIENT_ANGULAR"; layers.splice(1, 1)
assert.deepEqual(layers, ["GRADIENT_ANGULAR", "GRADIENT_RADIAL"])
assert.equal(parseOpacity("75%"), .75)
console.log("inspector-paint-layers: ok")
