import { AIMessage, HumanMessage, ToolMessage } from "@langchain/core/messages"
import { describe, expect, it, vi } from "vitest"
import type { CanvasAgentAccess } from "./agent-tools"
import { createCanvasAgentTools, createCanvasVisionContext, locateCanvasSpace } from "./agent-tools"
import { buildCanvasPrompt, inferCanvasScenario } from "./canvas-prompt"

const png = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jRMsAAAAASUVORK5CYII=", "base64")

function fixture(vision = false, resolveImage?: (id: string) => Promise<Uint8Array>) {
  const abort = new AbortController()
  const lease = new AbortController()
  const access = {
    signal: lease.signal,
    inspect: vi.fn<CanvasAgentAccess["inspect"]>(async (query) => ({
      kind: query.kind, pageId: "page", revision: 4, nodeCount: 1,
      occupiedBounds: [{ x: 0, y: 0, width: 100, height: 150 }]
    })),
    applyBatch: vi.fn<CanvasAgentAccess["applyBatch"]>(async () => ({ status: "conflict", revision: 4 })),
    capture: vi.fn<CanvasAgentAccess["capture"]>(async () => ({ bytes: png, revision: 4 }))
  }
  const visionContext = vision ? createCanvasVisionContext() : undefined
  const tools = createCanvasAgentTools({ access, runId: "run", signal: abort.signal, vision: visionContext, resolveImage })
  const call = (name: string, args: Record<string, unknown> = {}) => tools.find((item) => item.name === name)!
    .invoke({ type: "tool_call", name, id: "test-call", args })
  return { access, call, lease, abort, visionContext }
}

describe("in-process canvas agent", () => {
  it("resolves free space and preserves state and selection revisions", async () => {
    const { call } = fixture()
    const state = await call("canvas_get_state")
    expect(JSON.parse(state.content)).toMatchObject({ status: "ok", revision: 4, pageId: "page", nodeCount: 1 })
    expect(JSON.parse(state.content)).not.toHaveProperty("occupiedBounds")
    const space = await call("canvas_locate_space", { width: 100, height: 100, padding: 10 })
    expect(JSON.parse(space.content)).toMatchObject({ x: 110, y: 0, revision: 4 })
    expect(locateCanvasSpace([], 200, 200)).toEqual({ x: 0, y: 0 })
    expect(JSON.parse((await call("canvas_get_selection")).content)).toMatchObject({ kind: "selection", revision: 4 })
  })

  it("passes the CAS and bindings through one batch and rejects oversize input", async () => {
    const { call, access, lease } = fixture()
    const operations = [
      { type: "create_frame", parentId: "page", binding: "frame" },
      { type: "create_text", parentId: "$frame", properties: { text: "营业指标" } }
    ]
    const result = await call("canvas_batch_edit", { commandId: "x", baseRevision: 3, operations })
    expect(JSON.parse(result.content)).toEqual({ status: "conflict", revision: 4 })
    expect(access.applyBatch).toHaveBeenCalledWith(expect.objectContaining({ baseRevision: 3, operations }), expect.any(AbortSignal), "run")
    lease.abort()
    expect(access.applyBatch.mock.calls[0][1].aborted).toBe(true)
    await expect(call("canvas_batch_edit", { commandId: "x", baseRevision: 4, operations: Array(26).fill(operations[0]) }))
      .rejects.toThrow()
    expect(access.applyBatch).toHaveBeenCalledTimes(1)
  })

  it("resolves an authorized image in a text-only run and retains the bounded legacy input", async () => {
    const assetId = "a".repeat(64)
    const resolveImage = async (id: string) => {
      if (id !== assetId) throw new Error("not authorized")
      return Uint8Array.from(png)
    }
    const { call, access } = fixture(false, resolveImage)
    const batch = (image: object) => call("canvas_batch_edit", { commandId: "image", baseRevision: 4,
      operations: [{ type: "image_fill", nodeId: "card", ...image }] })
    await batch({ assetId, fillIndex: 1 })
    expect(access.applyBatch.mock.calls[0][0].operations[0]).toMatchObject({ bytes: Uint8Array.from(png), fillIndex: 1 })
    await expect(batch({ assetId: "b".repeat(64) })).rejects.toThrow("not authorized")
    await expect(batch({ assetId, imageBase64: png.toString("base64") })).rejects.toThrow("须提供一个")
    await expect(batch({ imageBase64: "not@base64" })).rejects.toThrow()
    await batch({ imageBase64: png.toString("base64") })
    expect(access.applyBatch).toHaveBeenCalledTimes(2)
  })

  it("uses the same batch API for variable creation, mode and binding", async () => {
    const { call, access } = fixture()
    const operations = [
      { type: "create_variable_collection", name: "主题", binding: "theme" },
      { type: "create_variable_mode", name: "暗色", collectionId: "$theme", binding: "dark" },
      { type: "create_variable", name: "Accent", collectionId: "$theme", variableType: "COLOR", value: "#151515", binding: "accent" },
      { type: "bind_variable", nodeId: "rect", field: "fills.0.color", variableId: "$accent" }
    ]
    await call("canvas_apply_variables", { commandId: "tokens", baseRevision: 4, operations })
    expect(access.applyBatch).toHaveBeenCalledWith(expect.objectContaining({ operations }), expect.any(AbortSignal), "run")
  })

  it("never captures for text-only models and projects the current PNG for vision", async () => {
    const text = fixture()
    const skipped = await text.call("canvas_capture_screenshot")
    expect(JSON.parse(skipped.content)).toEqual({ status: "skipped", reason: "model_lacks_vision" })
    expect(text.access.capture).not.toHaveBeenCalled()

    const vision = fixture(true)
    const result = await vision.call("canvas_capture_screenshot", { nodeId: "artboard" })
    expect(JSON.parse(result.content)).toMatchObject({ revision: 4, mimeType: "image/png", bytes: png.length })
    const other = new ToolMessage({ content: "layout", tool_call_id: "layout", name: "canvas_check_layout" })
    const replies = [new HumanMessage("Validate"), result, other]
    const modelInput = vision.visionContext!.project(replies)
    expect(modelInput.slice(0, -1)).toEqual(replies)
    expect(modelInput.at(-1)?.content).toContainEqual({
      type: "image_url", image_url: { url: "data:image/png;base64," + png.toString("base64") }
    })
    expect(vision.visionContext!.project([...replies, new AIMessage("done")])).toHaveLength(4)
  })

  it("instructs the model to continue committed edits and re-read after conflicts", () => {
    const prompt = buildCanvasPrompt({ scenario: inferCanvasScenario("运营仪表盘"), vision: false, resume: true,
      designSystemContext: "# DESIGN.md", preferences: "保持蓝色", selection: [{ id: "node-1", name: "卡片" }] })
    expect(prompt).toContain("Dashboard:")
    expect(prompt).toContain("# DESIGN.md")
    expect(prompt).toContain("保持蓝色")
    expect(prompt).toContain("node-1")
    expect(prompt).toContain("at most two rounds")
    expect(prompt).toContain("canvas_get_state and canvas_get_selection before retrying")
  })
})
