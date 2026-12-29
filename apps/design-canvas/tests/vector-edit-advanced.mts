import assert from "node:assert/strict"
import { clearVertexHandles, reverseVectorNetwork, setSelectedVertexMirroring, setVectorPathClosed, updateVectorRegionFill } from "../src/components/VectorEditPanel"
import { canConvertTextToOutline, outlineConversionPatch } from "../src/components/TextOutlineCommand"
import { hexToColor } from "../src/components/inspector/inspector-format"

const network = {
  vertices: [{ x: 0, y: 0, handleMirroring: "NONE" as const }, { x: 10, y: 0 }, { x: 10, y: 10 }],
  segments: [
    { start: 0, end: 1, tangentStart: { x: 1, y: 0 }, tangentEnd: { x: -1, y: 0 } },
    { start: 1, end: 2, tangentStart: { x: 0, y: 1 }, tangentEnd: { x: 0, y: -1 } }
  ],
  regions: [{ windingRule: "NONZERO" as const, loops: [[0, 1]] }]
}
const reversed = reverseVectorNetwork(network)
assert.deepEqual([reversed.segments[0].start, reversed.segments[0].end], [1, 0])
assert.deepEqual(reversed.segments[0].tangentStart, { x: -1, y: 0 })
const closed = setVectorPathClosed(network, true)
assert.equal(closed.segments.length, 3)
assert.equal(setVectorPathClosed(closed, false).segments.length, 2)
assert.equal(setSelectedVertexMirroring(network, [0, 2], "ANGLE_AND_LENGTH").vertices[2].handleMirroring, "ANGLE_AND_LENGTH")
const cleared: number[] = []
clearVertexHandles([0, 2, 4], (index) => cleared.push(index))
assert.deepEqual(cleared, [0, 2, 4])
const filled = updateVectorRegionFill(network, 0, [{ type: "SOLID", color: { r: 1, g: 0, b: 0, a: 1 }, opacity: 1, visible: true }])
assert.equal(filled.regions[0].fills?.[0].color.r, 1)
assert.equal(hexToColor("#3366ff")?.b, 1)
assert.equal(canConvertTextToOutline({ type: "TEXT", text: "Hello" } as never), true)
assert.equal(canConvertTextToOutline({ type: "TEXT", text: "" } as never), false)
assert.equal(outlineConversionPatch({ id: "text-1", pluginData: [] }, network).pluginData?.at(-1)?.value, "text-1")
console.log("vector-edit-advanced: ok")
