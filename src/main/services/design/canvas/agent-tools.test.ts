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

  it("accepts prototype links with binding references", async () => {
    const { call, access } = fixture()
    await call("canvas_batch_edit", {
      commandId: "links",
      baseRevision: 4,
      operations: [
        { type: "create_frame", parentId: "page", binding: "target" },
        { type: "set_prototype_link", nodeId: "trigger", targetNodeId: "$target" }
      ]
    })
    expect(access.applyBatch.mock.calls[0][0].operations).toEqual([
      { type: "create_frame", parentId: "page", binding: "target" },
      { type: "set_prototype_link", nodeId: "trigger", targetNodeId: "$target" }
    ])
  })

  it("passes null prototype links through so the adapter can clear them", async () => {
    const { call, access } = fixture()
    await call("canvas_batch_edit", {
      commandId: "clear-link",
      baseRevision: 4,
      operations: [{ type: "set_prototype_link", nodeId: "trigger", targetNodeId: null }]
    })
    expect(access.applyBatch.mock.calls[0][0].operations).toEqual([
      { type: "set_prototype_link", nodeId: "trigger", targetNodeId: null }
    ])
    await expect(call("canvas_batch_edit", {
      commandId: "invalid-link",
      baseRevision: 4,
      operations: [{ type: "set_prototype_link", nodeId: "trigger", targetNodeId: 42 }]
    })).rejects.toThrow("targetNodeId")
  })

  it("validates indexed gradient operations independently of the compact wire schema", async () => {
    const { call, access } = fixture()
    const gradient = {
      type: "GRADIENT_LINEAR",
      gradientTransform: { m00: 1, m01: 0, m02: 0, m10: 0, m11: 1, m12: 0 },
      gradientStops: [0, 1].map(position => ({ position, color: { r: 1 - position, g: 0, b: position, a: 1 } }))
    }
    const invoke = (operation: object) => call("canvas_batch_edit", {
      baseRevision: 4, commandId: "paint", operations: [operation]
    })
    const operation = { type: "update_paint", nodeId: "text", target: "style_run_fills", runIndex: 2, index: 0, paint: gradient }
    await invoke(operation)
    expect(access.applyBatch.mock.calls[0][0].operations).toEqual([operation])
    await expect(invoke({ ...operation, runIndex: undefined })).rejects.toThrow("runIndex")
    await expect(invoke({ ...operation, target: "strokes", runIndex: undefined })).rejects.toThrow("绘制")
    await expect(invoke({ type: "update_node", nodeId: "text", properties: { gridTemplateRows: [{ sizing: "FR", value: 0 }] } })).rejects.toThrow()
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

describe("bounded Canvas tools", () => {
  it("plans native views with real page ids and gates fresh multi-view batches", async () => {
    const abort = new AbortController()
    const lease = new AbortController()
    const access = {
      signal: lease.signal,
      inspect: vi.fn<CanvasAgentAccess["inspect"]>(async (query) => ({
        kind: query.kind,
        pageId: "real-page",
        revision: 9,
        nodeCount: 1,
        artboardCount: 0,
        occupiedBounds: []
      })),
      applyBatch: vi.fn<CanvasAgentAccess["applyBatch"]>(async () => ({ status: "committed", revision: 10, bindings: {} })),
      capture: vi.fn<CanvasAgentAccess["capture"]>(async () => ({ bytes: png, revision: 9 }))
    }
    let viewPlan: unknown
    let layoutPlan: unknown
    const tools = createCanvasAgentTools({
      access,
      runId: "run",
      signal: abort.signal,
      planningProfile: "requirement-prototype",
      requiresInitialViewPlan: true,
      onViewPlan: (plan) => { viewPlan = plan; return true },
      onLayoutPlan: (plan) => { layoutPlan = plan; return true }
    })
    const invoke = (name: string, args: object) => tools.find((tool) => tool.name === name)!
      .invoke({ type: "tool_call", name, id: name, args })
    await expect(invoke("canvas_batch_edit", {
      commandId: "blocked", baseRevision: 9,
      operations: [
        { type: "create_frame", parentId: "real-page", properties: { name: "A", x: 0, y: 0, width: 1440, height: 900 } },
        { type: "create_frame", parentId: "real-page", properties: { name: "B", x: 1536, y: 0, width: 1440, height: 900 } }
      ]
    })).rejects.toMatchObject({ code: "tool_arguments" })
    await invoke("canvas_plan_views", { items: [
      { id: "screen", title: "01 | 登录页 / 默认", kind: "screen", dedupeKey: "screen:login", width: 1440, height: 900 },
      { id: "matrix", title: "01 | 登录页 / 状态与交互说明", kind: "state_matrix", baseScreenId: "screen", dedupeKey: "matrix:login", width: 760, height: 360 },
      { id: "dialog", title: "01 | 登录页 / 弹窗：重置密码（触发：忘记密码）", kind: "dialog", baseScreenId: "screen", triggerLabel: "忘记密码", dedupeKey: "dialog:reset", width: 560, height: 420 }
    ] })
    const layout = JSON.parse((await invoke("canvas_plan_layout", {})).content)
    expect(viewPlan).toMatchObject({ items: expect.any(Array) })
    expect(layoutPlan).toMatchObject({ pageId: "real-page", baseRevision: 9 })
    expect(layout.shells[0].parentId).toBe("real-page")
    expect(layout.shells.find((shell: { viewId: string }) => shell.viewId === "dialog").overlay.anchorLabel)
      .toBe("忘记密码")

    await invoke("canvas_plan_views", { items: [
      { id: "menu", title: "语言菜单", kind: "menu", baseScreenId: "screen", triggerLabel: "选择语言" }
    ] })
    const commit = {
      commandId: "screen", baseRevision: 9, sectionId: "screen",
      operations: [{ type: "create_frame", parentId: "real-page", properties: { name: layout.shells[0].title } }]
    }
    await expect(invoke("canvas_batch_edit", commit)).rejects.toThrow("视图 menu 尚未完成当前页面布局")
    expect(access.applyBatch).not.toHaveBeenCalled()

    // A live board further down the overlay lane takes precedence over its planned position.
    const main = layout.shells[0]
    const dialog = layout.shells.find((spec: { viewId: string }) => spec.viewId === "dialog")
    const occupied = { x: dialog.x, y: dialog.y + dialog.height + 152, width: 560, height: 300 }
    access.inspect.mockImplementation(async (query) => ({
      kind: query.kind, pageId: "real-page", revision: 9, occupiedBounds: [main, occupied]
    }))
    const updated = JSON.parse((await invoke("canvas_plan_layout", {})).content)
    expect(updated.shells[0]).toEqual(main)
    expect(updated.shells.find((spec: { viewId: string }) => spec.viewId === "menu")).toMatchObject({
      parentId: "real-page", x: dialog.x, y: occupied.y + occupied.height + 152
    })
    await invoke("canvas_batch_edit", commit)
    expect(access.applyBatch).toHaveBeenCalledTimes(1)

    access.inspect.mockImplementation(async (query) => ({
      kind: query.kind, pageId: "other-page", revision: 10, occupiedBounds: [main]
    }))
    await invoke("canvas_get_state", {})
    await expect(invoke("canvas_batch_edit", {
      ...commit, baseRevision: 10, operations: [{ type: "create_frame", parentId: "other-page" }]
    })).rejects.toThrow("请先在当前页面调用")
    const newPage = JSON.parse((await invoke("canvas_plan_layout", {})).content)
    expect(newPage).toMatchObject({ status: "ok", pageId: "other-page", baseRevision: 10 })
    expect(newPage.shells).toHaveLength(4)
    expect(newPage.shells.every((spec: { parentId: string }) => spec.parentId === "other-page")).toBe(true)
    expect(newPage.shells[0].x).toBeGreaterThan(main.x)
  })

  it("validates flat wire operations strictly and permits 80 operations in a registered section", async () => {
    const { access, abort } = fixture()
    const tools = createCanvasAgentTools({ access, runId: "run", signal: abort.signal,
      onPlan: (sections) => sections[0] === "metrics", allowSection: (section) => section === "metrics" })
    const invoke = (name: string, args: object) => tools.find((tool) => tool.name === name)!
      .invoke({ type: "tool_call", name, id: name, args })
    const operations = Array.from({ length: 80 }, () => ({ type: "create_frame", parentId: "page" }))
    const args = { commandId: "batch", baseRevision: 4, sectionId: "metrics", operations }
    expect(JSON.parse((await invoke("canvas_plan_sections", { sections: ["metrics"] })).content)).toEqual({ status: "ok" })
    await expect(invoke("canvas_batch_edit", { ...args, sectionId: "missing" })).rejects.toMatchObject({ code: "tool_arguments" })
    await expect(invoke("canvas_batch_edit", { ...args, operations: [{ type: "create_text", parentId: "page" }] }))
      .rejects.toMatchObject({ code: "tool_arguments" })
    await expect(invoke("canvas_batch_edit", { ...args, operations: [{ type: "delete_node", nodeId: "n", parentId: "unexpected" }] }))
      .rejects.toMatchObject({ code: "tool_arguments" })
    await expect(invoke("canvas_batch_edit", { ...args, operations: [...operations, operations[0]] })).rejects.toThrow()
    await invoke("canvas_batch_edit", args)
    expect(access.applyBatch).toHaveBeenCalledTimes(1)
    expect(access.applyBatch.mock.calls[0][0]).toMatchObject({ sectionId: "metrics", operations })
  })

  it("independently reports truncated layout samples and disallows broad detailed reads", async () => {
    const { call, access } = fixture()
    access.inspect.mockImplementation(async (query) => ({
      kind: query.kind, pageId: "page", revision: 4, layout: Array.from({ length: 30 }, (_, i) => ({
        id: "text" + i, parentId: null, type: "TEXT", name: "文字",
        bounds: { x: 0, y: i * 20, width: 100, height: 20 }, textTruncated: true
      }))
    }))
    const output = (await call("canvas_check_layout")).content
    expect(JSON.parse(output)).toMatchObject({ truncated: false, diagnosticsTruncated: true,
      counts: { error: 0, warning: 30, text_truncation: 30 } })
    expect(JSON.parse(output).diagnostics).toHaveLength(6)
    expect(Buffer.byteLength(output)).toBeLessThanOrEqual(1000)
    await expect(call("canvas_read_nodes", { detail: true, nodeIds: ["a", "b", "c", "d"] })).rejects.toMatchObject({ code: "tool_arguments" })
    await call("canvas_read_nodes", { detail: true, nodeIds: ["a", "b", "c"] })
    expect(access.inspect.mock.lastCall?.[0]).toMatchObject({ kind: "nodes", detail: true, nodeIds: ["a", "b", "c"] })
  })
})
