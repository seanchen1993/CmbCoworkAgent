import assert from "node:assert/strict"
import { gridPositionPatch, parseGridPosition, parseGridTracks, spaceBetweenPatch } from "../src/components/inspector/AutoLayoutEditor"

assert.deepEqual(spaceBetweenPatch("primary", true), { primaryAxisAlign: "SPACE_BETWEEN" })
assert.deepEqual(spaceBetweenPatch("primary", false), { primaryAxisAlign: "MIN" })
assert.deepEqual(spaceBetweenPatch("counter", true), { counterAxisAlignContent: "SPACE_BETWEEN" })
assert.deepEqual(spaceBetweenPatch("counter", false), { counterAxisAlignContent: "AUTO" })
assert.deepEqual(parseGridTracks('[{"sizing":"FR","value":1},{"sizing":"AUTO","value":0}]'), [{ sizing: "FR", value: 1 }, { sizing: "AUTO", value: 0 }])
assert.equal(parseGridTracks('[{"sizing":"FR","value":0}]'), undefined)
assert.deepEqual(parseGridPosition("1,2,3,4"), { column: 1, row: 2, columnSpan: 3, rowSpan: 4 })
const gridChild = { type: "RECTANGLE" as const, gridPosition: null }
Object.assign(gridChild, gridPositionPatch("1,2,3,4", "GRID"))
assert.deepEqual(gridChild.gridPosition, { column: 1, row: 2, columnSpan: 3, rowSpan: 4 })
assert.equal(gridPositionPatch("1,2,3,4", "HORIZONTAL"), undefined)
assert.equal(parseGridPosition("1,2,0,4"), undefined)
console.log("inspector-autolayout-extended: ok")
