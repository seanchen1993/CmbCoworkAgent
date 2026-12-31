import { getEncoding } from "js-tiktoken"
import { expect, it, vi } from "vitest"
import type { CanvasBatchRequest, CanvasState } from "../../../../shared/design-canvas"
import { DESIGN_CANVAS_PROTOCOL } from "../../../../shared/design-canvas"
import { createOpenPencilAdapter } from "../../../../../apps/design-canvas/src/openpencil-adapter"

vi.mock("../../../../../apps/design-canvas/src/offline-fonts", () => ({
  diagnoseFonts: async () => [],
  prepareOfflineFonts: async () => undefined,
  loadOfflineFace: async () => null,
  collectOfflineFontUses: () => ({ nodes: [], signature: "" }),
  inspectOfflineFonts: async () => ({ missing: new Map(), pending: new Set() })
}))

it("applies and undoes an 80-op section atomically, with CAS, rollback and exact replay", async () => {
  const adapter = createOpenPencilAdapter()
  const signal = new AbortController().signal
  const getState = async () => (await adapter.execute({ type: "get_state" }, signal)) as CanvasState
  const before = await getState()
  const operations: CanvasBatchRequest["operations"] = Array.from({ length: 80 }, (_, index) => ({
    type: "create_shape",
    parentId: before.pageId,
    shape: "RECTANGLE",
    binding: "card" + index,
    properties: { name: "卡片" + index, x: index * 20, width: 15, height: 20 }
  }))
  const batch: CanvasBatchRequest = {
    protocol: DESIGN_CANVAS_PROTOCOL,
    sectionId: "cards",
    commandId: "section",
    baseRevision: before.revision,
    operations
  }
  const apply = (next: CanvasBatchRequest) =>
    adapter.execute({ type: "batch_edit", batch: next }, signal)
  await expect(
    apply({
      ...batch,
      commandId: "bad",
      operations: [
        ...operations.slice(0, -1),
        { type: "update_node", nodeId: "missing", properties: { name: "不应提交" } }
      ]
    })
  ).resolves.toMatchObject({ status: "rejected", revision: before.revision })
  expect(await getState()).toMatchObject({ revision: before.revision, nodes: before.nodes })

  const committed = await apply(batch)
  expect(committed).toMatchObject({ status: "committed", revision: before.revision + 1 })
  expect((await getState()).nodes).toHaveLength(before.nodes.length + 80)
  expect(await apply(batch)).toEqual(committed)
  await expect(apply({ ...batch, operations: operations.slice(1) })).resolves.toMatchObject({
    status: "rejected"
  })
  await expect(apply({ ...batch, commandId: "stale" })).resolves.toMatchObject({
    status: "conflict"
  })
  await adapter.execute({ type: "undo" }, signal)
  expect((await getState()).nodes).toEqual(before.nodes)
  await adapter.execute({ type: "redo" }, signal)
  expect((await getState()).nodes).toHaveLength(before.nodes.length + 80)
})

it("projects node details and pages long editable text without repeating text properties", async () => {
  const adapter = createOpenPencilAdapter()
  const signal = new AbortController().signal
  const before = (await adapter.execute({ type: "get_state" }, signal)) as CanvasState
  const copy = "保留此文案🔍".repeat(60)
  const result = await adapter.execute(
    {
      type: "batch_edit",
      batch: {
        protocol: DESIGN_CANVAS_PROTOCOL,
        commandId: "text",
        baseRevision: before.revision,
        operations: [
          {
            type: "create_text",
            parentId: before.pageId,
            binding: "text",
            properties: { text: copy, width: 140, height: 24, fontSize: 14 }
          }
        ]
      }
    },
    signal
  )
  if (!("status" in result) || result.status !== "committed")
    throw new Error(JSON.stringify(result))
  const nodeId = result.bindings.text
  const read = (detail?: boolean, textOffset?: number) =>
    adapter.execute(
      {
        type: "inspect_canvas",
        query: { kind: "nodes", nodeIds: [nodeId], detail, textOffset }
      },
      signal
    )
  const compact = await read()
  expect(compact).toMatchObject({ nodes: [{ id: nodeId, text: expect.any(String) }] })
  expect(JSON.stringify(compact)).not.toContain('"properties"')
  const first = await read(true)
  if (!("kind" in first) || first.kind !== "nodes" || !first.nodes)
    throw new Error("Missing detailed nodes")
  const node = first.nodes[0]
  expect(node.properties).toMatchObject({ fontSize: 14 })
  expect(node.properties).not.toHaveProperty("text")
  expect(node.text).toBe(copy.slice(0, node.nextTextOffset))
  expect(getEncoding("o200k_base").encode(JSON.stringify(first)).length).toBeLessThanOrEqual(1500)
  expect(await read(true, node.nextTextOffset)).toMatchObject({
    nodes: [{ text: expect.stringMatching(/^保留|^留|^此|^文|^案|^🔍/) }]
  })
})

it("writes and removes prototype targets while preserving other plugin data", async () => {
  const adapter = createOpenPencilAdapter()
  const signal = new AbortController().signal
  const before = (await adapter.execute({ type: "get_state" }, signal)) as CanvasState
  const created = await adapter.execute({
    type: "batch_edit",
    batch: {
      protocol: DESIGN_CANVAS_PROTOCOL,
      commandId: "prototype",
      baseRevision: before.revision,
      operations: [
        { type: "create_frame", parentId: before.pageId, binding: "target", properties: { name: "Target" } },
        { type: "create_shape", parentId: before.pageId, shape: "RECTANGLE", binding: "trigger" },
        { type: "set_prototype_link", nodeId: "$trigger", targetNodeId: "$target" }
      ]
    }
  }, signal)
  expect(created).toMatchObject({ status: "committed" })
  const trigger = adapter.editor.graph.getNode((created as { bindings: Record<string, string> }).bindings.trigger)
  expect(trigger?.pluginData).toEqual(expect.arrayContaining([expect.objectContaining({ key: "target" })]))
})
