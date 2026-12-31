import assert from "node:assert/strict"
import { independentCornerPatch, resizeWithAspectRatio } from "../src/components/inspector/inspector-edit"
assert.deepEqual(resizeWithAspectRatio(200, 100, "width", 300), { width: 300, height: 150 })
assert.deepEqual(resizeWithAspectRatio(200, 100, "height", 50), { width: 100, height: 50 })
assert.deepEqual(independentCornerPatch(8, true), { independentCorners: true, topLeftRadius: 8, topRightRadius: 8, bottomRightRadius: 8, bottomLeftRadius: 8 })
assert.deepEqual(independentCornerPatch(8, false), { independentCorners: false })
console.log("inspector-aspect-ratio: ok")
