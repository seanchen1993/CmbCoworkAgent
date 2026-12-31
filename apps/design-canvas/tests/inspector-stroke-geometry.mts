import assert from "node:assert/strict"
import { isCanvasPaintInput, parseCanvasPaint } from "../../../src/shared/design-canvas-paint"

const caps = ["NONE", "ROUND", "SQUARE", "ARROW_LINES", "ARROW_EQUILATERAL", "DIAMOND_FILLED", "CIRCLE_FILLED", "TRIANGLE_FILLED"] as const
for (const cap of caps) {
  const stroke = parseCanvasPaint({ type: "SOLID", color: "#336699", weight: 2, cap }, true)
  assert.equal(stroke.cap, cap)
}
assert.equal(isCanvasPaintInput({ type: "SOLID", color: "#336699", weight: 2, join: "MITER" }, true), true)
assert.equal(isCanvasPaintInput({ type: "SOLID", color: "#336699", weight: 2, dashPattern: [8, 4] }, true), true)
assert.equal(isCanvasPaintInput({ type: "SOLID", color: "#336699", weight: 2, dashPattern: [0, 0] }, true), false)
assert.throws(() => parseCanvasPaint({ type: "SOLID", color: "#336699", weight: 2, miterLimit: 4 }, true))
console.log("inspector-stroke-geometry: ok")
