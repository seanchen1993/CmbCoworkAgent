import assert from "node:assert/strict"
import { formatTextLength, parseTextLength } from "../src/components/inspector/inspector-format"
assert.equal(parseTextLength("自动", { value: 14, unit: "PIXELS" }), null)
assert.deepEqual(parseTextLength("18px", null), { value: 18, unit: "PIXELS" })
assert.deepEqual(parseTextLength("120%", null), { value: 120, unit: "PERCENT" })
assert.equal(formatTextLength({ value: 2, unit: "PIXELS" }), "2px")
assert.equal(formatTextLength({ value: 120, unit: "PERCENT" }), "120%")
console.log("inspector-typography: ok")
