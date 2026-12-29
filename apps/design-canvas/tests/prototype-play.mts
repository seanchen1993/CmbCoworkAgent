import assert from "node:assert/strict"
import { parsePrototypeData, defaultPrototypeInteraction, serializePrototypeData, updatePrototypeInteraction, writePrototypeData } from "../src/components/PrototypeInteractionEditor"
import { prototypeDestination } from "../src/components/PlayModeOverlay"
import { resolvePlayStartNodeId, resolvePlayTargetNodeId, restorePlayModeState } from "../src/play-mode-state"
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

const page = { id: "page-1", type: "CANVAS", parentId: undefined }
const frame = { id: "frame-1", type: "FRAME", parentId: page.id, pluginData: [] }
const nested = { id: "frame-1-child", type: "FRAME", parentId: frame.id, pluginData: [] }
const flow = {
  id: "frame-2",
  type: "FRAME",
  parentId: page.id,
  pluginData: [{ pluginId: prototypePlugin, key: "design-canvas.prototype.v1", value: serializePrototypeData({ ...data, flowStartingPoint: true }) }]
}
const nodes = new Map([page, frame, nested, flow].map((node) => [node.id, node]))
const graph = {
  getNode: (id: string) => nodes.get(id),
  getAllNodes: () => nodes.values(),
  getChildren: (id: string) => [...nodes.values()].filter((node) => node.parentId === id),
  pageOf: (id: string) => {
    let node = nodes.get(id)
    while (node && node.type !== "CANVAS") node = node.parentId ? nodes.get(node.parentId) : undefined
    return node?.id
  }
} as never
assert.equal(resolvePlayStartNodeId(graph, page.id, nested.id), frame.id)
assert.equal(resolvePlayStartNodeId(graph, page.id, undefined, [nested.id]), frame.id)
assert.equal(resolvePlayStartNodeId(graph, page.id), flow.id)
assert.equal(resolvePlayTargetNodeId(graph, nested.id, page.id), frame.id)

const calls: string[] = []
const fakeEditor = {
  state: { panX: 20, panY: 30, zoom: 0.5 },
  setTool: (tool: string) => calls.push(`tool:${tool}`),
  select: (ids: string[]) => calls.push(`select:${ids.join(",")}`),
  zoomToLevel: (level: number) => { calls.push(`zoom:${level}`); fakeEditor.state.zoom = level },
  pan: (dx: number, dy: number) => { calls.push(`pan:${dx},${dy}`); fakeEditor.state.panX += dx; fakeEditor.state.panY += dy }
} as never
restorePlayModeState(fakeEditor, { tool: "SELECT", selection: [frame.id], panX: 5, panY: 7, zoom: 1.25, currentPageId: page.id })
assert.deepEqual(calls, ["tool:SELECT", "select:frame-1", "zoom:1.25", "pan:-15,-23"])
console.log("prototype-play: ok")
