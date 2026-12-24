import assert from "node:assert/strict"
import { commandLabels, customCommandLabels } from "../src/canvas-menu-labels"
assert.equal(commandLabels["selection.booleanUnion"], "联集")
assert.equal(commandLabels["selection.booleanSubtract"], "减去顶层")
assert.equal(commandLabels["selection.booleanIntersect"], "交集")
assert.equal(commandLabels["selection.booleanExclude"], "差集")
assert.equal(commandLabels["selection.flatten"], "路径拼合")
for (const [id, label] of Object.entries({ ...commandLabels, ...customCommandLabels })) {
  assert.ok(label)
  assert.ok(!/[A-Za-z]{3}/.test(label), `${id} leaked English`)
}
console.log("canvas-menu-labels: ok")
