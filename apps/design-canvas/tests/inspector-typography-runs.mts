import assert from "node:assert/strict"
import { parseFontFeatures, parseFontVariations, updateStyleRun } from "../src/components/inspector/typography-logic"

assert.deepEqual(parseFontVariations('[{"axis":"wght","value":650}]'), [{ axis: "wght", value: 650 }])
assert.deepEqual(parseFontVariations(""), [])
assert.equal(parseFontVariations('[{"axis":"wght","value":"bad"}]'), undefined)
assert.deepEqual(parseFontFeatures('[{"tag":"liga","enabled":true}]'), [{ tag: "liga", enabled: true }])
assert.deepEqual(parseFontFeatures(""), [])
assert.equal(parseFontFeatures('[{"tag":"liga","enabled":"yes"}]'), undefined)
const runs = [
  { start: 0, length: 2, style: { fontSize: 12, fills: [{ type: "SOLID" as const }] } },
  { start: 2, length: 3, style: { fontWeight: 400 } }
]
const updated = updateStyleRun(runs, 0, { fontWeight: 700, textDecoration: "UNDERLINE" })
assert.equal(updated[0].style.fontWeight, 700)
assert.equal(updated[0].style.textDecoration, "UNDERLINE")
assert.equal(updated[1].style.fontWeight, 400)
assert.equal(updated[0].start, 0)
assert.equal(updated[1].start, 2)
console.log("inspector-typography-runs: ok")
