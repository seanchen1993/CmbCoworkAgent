import assert from "node:assert/strict"
import { parsePrototypeData, defaultPrototypeInteraction, serializePrototypeData, updatePrototypeInteraction, writePrototypeData } from "../src/components/PrototypeInteractionEditor"
import { prototypeDestination } from "../src/components/PlayModeOverlay"
import { prototypePlugin } from "../../../src/shared/design-canvas-split"

const legacy = { pluginData: [{ pluginId: prototypePlugin, key: "target", value: "frame-2" }] } as never
assert.equal(parsePrototypeData(legacy).interactions[0].destinationId, "frame-2")
const data = { version: 1 as const, interactions: [{ ...defaultPrototypeInteraction("frame-2"), trigger: "ON_HOVER" as const, action: "OPEN_OVERLAY" as const }], flowStartingPoint: true }
const roundTrip = parsePrototypeData({ pluginData: [{ pluginId: prototypePlugin, key: "design-canvas.prototype.v1", value: serializePrototypeData(data) }] } as never)
assert.equal(roundTrip.interactions[0].action, "OPEN_OVERLAY")
assert.equal(roundTrip.flowStartingPoint, true)
assert.equal(prototypeDestination({ pluginData: writePrototypeData({ pluginData: [] } as never, data) }), "frame-2")
assert.equal(updatePrototypeInteraction(data, 0, { transition: "DISSOLVE" }).interactions[0].transition, "DISSOLVE")
assert.equal(writePrototypeData({ pluginData: legacy.pluginData } as never, data).filter((entry) => entry.key === "target").length, 1)
assert.equal(writePrototypeData({ pluginData: legacy.pluginData } as never, data, null).some((entry) => entry.key === "target"), false)
console.log("prototype-play: ok")
