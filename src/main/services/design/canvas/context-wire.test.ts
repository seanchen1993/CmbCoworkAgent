import { AIMessage, AIMessageChunk, HumanMessage, ToolMessage } from "@langchain/core/messages"
import { MemorySaver, type Checkpoint } from "@langchain/langgraph"
import { ChatOpenAI } from "@langchain/openai"
import { StateBackend } from "deepagents"
import { getEncoding } from "js-tiktoken"
import { createAgent } from "langchain"
import sharp from "sharp"
import { describe, expect, it } from "vitest"
import { configureContextCompactionModel } from "../../../agent/context-compaction"
import { createCmbSummarizationMiddleware } from "../../../agent/context-summarization-middleware"
import { calculateContextCompactionBudget } from "../../../../shared/model-token-budget"
import type {
  CanvasAgentNode,
  CanvasBatchResult,
  CanvasContextDocument,
  CanvasRunProgress
} from "../../../../shared/design-canvas"
import type { DesignRunEvent } from "../../../../shared/managed-design-session"
import { CONTEXT_COMPACTION_MODEL_TAG } from "../../../../shared/context-compaction-events"
import { STREAM_MESSAGE_REASONING_MODE_KEY, STREAM_TOOL_CALL_ARGS_MODE_KEY } from "../../../../shared/stream-message-wire-mode"
import { createDesignContextMeter, measureDesignRequest } from "../context-meter"
import type { CanvasAgentAccess } from "./agent-tools"
import { executeCanvasAgent } from "./agent-run"
import { buildCanvasUserPrompt, makeCanvasDocument } from "./context-documents"
import { projectCanvasHistory } from "./history-projection"

type WireToolCall = { id: string; function: { name: string; arguments: string } }
type WireMessage = {
  role: string
  content: string | null | Array<{ type: string; text?: string }>
  tool_calls?: WireToolCall[]
  tool_call_id?: string
}
type WireBody = { messages: WireMessage[]; tools?: object[]; stream?: boolean }
type Step = { name: string; args?: object } | { text: string } | { failure: true }
const encoding = getEncoding("o200k_base")
const tokens = (body: WireBody) =>
  encoding.encode(
    JSON.stringify({
      ...body,
      messages: body.messages.map((message) => ({
        ...message,
        content: Array.isArray(message.content)
          ? message.content.filter(({ type }) => type !== "image_url")
          : message.content
      }))
    })
  ).length
const budget = calculateContextCompactionBudget(32_768, 8192)
const operations = (count: number, label: string) =>
  Array.from({ length: count }, (_, index) => ({
    type: "create_text",
    parentId: "page",
    properties: { name: label + index, text: "指标 " + label + index, width: 100, height: 24 }
  }))
const batch = (id: string, revision: number, count: number, sectionId?: string): Step => ({
  name: "canvas_batch_edit",
  args: {
    commandId: id,
    baseRevision: revision,
    sectionId,
    operations: operations(count, sectionId ?? id)
  }
})

function canvas(nodes: CanvasAgentNode[] = []) {
  let revision = nodes.length ? 4 : 0
  let applied = 0
  const receipts = new Map<string, { args: string; result: CanvasBatchResult }>()
  const access: CanvasAgentAccess = {
    signal: new AbortController().signal,
    inspect: async (query) => ({
      kind: query.kind,
      revision,
      pageId: "page",
      nodeCount: nodes.length + applied,
      ...(query.kind === "nodes" && {
        nodes: nodes.slice(query.offset ?? 0, (query.offset ?? 0) + (query.limit ?? 12))
      }),
      ...(query.kind === "selection" && { nodes: nodes.slice(0, 1) }),
      ...(query.kind === "layout" && { layout: [] })
    }),
    capture: async () => ({ status: "unavailable", revision }),
    applyBatch: async ({ baseRevision, commandId, operations, sectionId }) => {
      const fingerprint = JSON.stringify({ baseRevision, operations, sectionId })
      const previous = receipts.get(commandId)
      if (previous)
        return previous.args === fingerprint
          ? previous.result
          : { status: "rejected", revision, message: "Command ID was reused" }
      if (baseRevision !== revision) return { status: "conflict", revision }
      applied += operations.length
      const result = { status: "committed", revision: ++revision, bindings: {} } as const
      receipts.set(commandId, { args: fingerprint, result })
      return result
    }
  }
  return { access, receipts, applied: () => applied }
}

function assertPairs(messages: WireMessage[]) {
  const pending = new Set<string>()
  for (const message of messages) {
    if (message.role === "tool") expect(pending.delete(message.tool_call_id!)).toBe(true)
    else {
      expect(pending.size).toBe(0)
      for (const call of message.tool_calls ?? []) pending.add(call.id)
    }
  }
  expect(pending.size).toBe(0)
}

function createProvider(steps: Step[], allowContext: number) {
  const requests: WireBody[] = []
  const statistics: ReturnType<typeof measureDesignRequest>[] = []
  const meter = createDesignContextMeter("fixture", "canvas", "mock", undefined, () => undefined)
  let mainCall = 0
  let overflow = 0
  const model = new ChatOpenAI({
    model: "gpt-4o",
    apiKey: "fixture",
    maxTokens: 8192,
    maxRetries: 0,
    configuration: {
      baseURL: "http://canvas.test/v1",
      fetch: async (_url, init) => {
        const body = String(init?.body)
        const request = JSON.parse(body) as WireBody
        requests.push(request)
        statistics.push(measureDesignRequest(body))
        meter.http({ body, attempt: 1, status: 200, elapsedMs: 0 })
        assertPairs(request.messages)
        const input = tokens(request)
        const images = statistics.at(-1)!.imageCount
        if (input + images * 4096 > allowContext) {
          overflow++
          return Response.json(
            {
              error: { code: "context_length_exceeded", message: "maximum context length exceeded" }
            },
            { status: 400 }
          )
        }

        const step = request.tools?.length
          ? steps[mainCall++]
          : {
              text: "## Goal\n完成仪表盘。\n## Completed\n保留已持久化区块。\n## Next Step\n继续剩余区块。"
            }
        if (!step) throw new Error("Unexpected model request #" + mainCall)
        if ("failure" in step)
          return Response.json({ error: { message: "fixture disconnected" } }, { status: 503 })
        const toolCalls =
          "name" in step
            ? [
                {
                  id: "call-" + mainCall,
                  type: "function",
                  function: { name: step.name, arguments: JSON.stringify(step.args ?? {}) }
                }
              ]
            : undefined
        const message = {
          role: "assistant",
          content: "text" in step ? step.text : null,
          tool_calls: toolCalls
        }
        const finish_reason = toolCalls ? "tool_calls" : "stop"
        const common = { id: "mock-" + requests.length, created: 1, model: "gpt-4o" }
        const usage = {
          prompt_tokens: input + images * 4096,
          completion_tokens: 20,
          total_tokens: input + images * 4096 + 20
        }
        if (request.stream) {
          const delta = {
            ...message,
            tool_calls: toolCalls?.map((call, index) => ({ ...call, index }))
          }
          const chunk = { ...common, choices: [{ index: 0, delta, finish_reason }], usage }
          return new Response("data: " + JSON.stringify(chunk) + "\n\ndata: [DONE]\n\n", {
            headers: { "content-type": "text/event-stream" }
          })
        }
        return Response.json({ ...common, choices: [{ index: 0, message, finish_reason }], usage })
      }
    }
  })
  return { model, requests, statistics, overflow: () => overflow }
}

async function run(options: {
  access: CanvasAgentAccess
  provider: ReturnType<typeof createProvider>
  documents?: CanvasContextDocument[]
  image?: { base64: string; mimeType: "image/webp" }
  continuation?: CanvasRunProgress
  legacy?: boolean
  forceSummary?: boolean
  failure?: boolean
  label?: string
}) {
  const prompt = "为运营团队交付可编辑仪表盘。"
  const events: DesignRunEvent[] = []
  const checkpointer = new MemorySaver()
  const config = { configurable: { thread_id: options.label ?? "fixture" } }
  const execution = executeCanvasAgent({
    runId: "fixture",
    access: options.access,
    signal: options.access.signal,
    prompt,
    documents: options.legacy ? undefined : options.documents,
    vision: Boolean(options.image),
    referenceImage: options.legacy ? undefined : options.image,
    continuation: options.continuation,
    resume: Boolean(options.continuation),
    emit: (event) => events.push(event),
    stream: async ({ allowedToolNames, systemPrompt, tools, vision }) => {
      const model = options.provider.model
      const compaction = createCmbSummarizationMiddleware({
        model: configureContextCompactionModel(model) as ChatOpenAI,
        backend: (config) => new StateBackend(config),
        trigger: options.forceSummary
          ? { type: "messages", value: 6 }
          : { type: "tokens", value: budget.triggerTokens },
        keep: { type: "tokens", value: options.forceSummary ? 100 : budget.keepTokens },
        summaryMaxOutputTokens: 1024,
        maxInputTokens: 32_768,
        postCompactionInputBudgetTokens: budget.inputBudgetTokens,
        projectMessages: options.legacy ? undefined : projectCanvasHistory,
        projectedImageTokens: vision?.imageTokens
      })
      const names = new Set(allowedToolNames)
      const text = options.legacy
        ? [
            prompt,
            ...(options.documents ?? [])
              .filter((doc) => doc.kind === "requirement")
              .map((doc) => JSON.stringify({ document: doc.filename, text: doc.text }))
          ].join("\n\n")
        : buildCanvasUserPrompt(prompt, options.documents ?? [])
      const initial = new HumanMessage(
        options.legacy && options.image
          ? [
              { type: "text", text },
              {
                type: "image_url",
                image_url: { url: "data:image/webp;base64," + options.image.base64 }
              }
            ]
          : text
      )
      const agent = createAgent({
        model,
        checkpointer,
        systemPrompt: options.legacy
          ? systemPrompt +
            "\n" +
            (options.documents
              ?.find((doc) => doc.kind === "design-system")
              ?.text.slice(0, 24_000) ?? "")
          : systemPrompt,
        tools: tools.filter(
          (tool) =>
            names.has(tool.name) && (!options.legacy || tool.name !== "canvas_plan_sections")
        ),
        middleware: [compaction, ...(vision ? [vision.middleware] : [])]
      })
      return agent.stream(
        { messages: [initial] },
        { ...config, streamMode: options.legacy ? "values" : ["messages", "values"], recursionLimit: 400 }
      )
    }
  })
  if (options.failure) await expect(execution).rejects.toThrow("fixture disconnected")
  else await execution
  const checkpoint: Checkpoint[] = []
  for await (const entry of checkpointer.list(config)) checkpoint.push(entry.checkpoint)
  return { events, checkpoint }
}

function systemText(body: WireBody) {
  const content = body.messages.find((message) => message.role === "system")?.content
  return Array.isArray(content) ? content.map((block) => block.text).join("") : (content ?? "")
}

const done = { text: "已完成画布。" } as const
const layout = { name: "canvas_check_layout" } as const

describe("Canvas mock provider wire budgets", () => {
  it("streams scoped activity and bounded tool metadata while values settle the run", async () => {
    const { access } = canvas()
    const events: DesignRunEvent[] = []
    const secret = "base64sentinel".repeat(5000)
    const streamedArgs = '{"operations":[{"imageBase64":"' + secret
    const call = {
      id: "edit", name: "canvas_batch_edit",
      args: { operations: [{ type: "image_fill", imageBase64: secret }] }
    }
    const editChunk = {
      type: "tool_call_chunk" as const, index: 0, id: call.id, name: call.name, args: streamedArgs,
      [STREAM_TOOL_CALL_ARGS_MODE_KEY]: "snapshot"
    }
    const toolRequest = new AIMessage({
      id: "persisted", content: "", tool_calls: [call],
      additional_kwargs: { reasoning_content: "先规划，再绘制" }
    })
    const toolResult = new ToolMessage({ content: secret, tool_call_id: "edit", name: call.name })
    await executeCanvasAgent({
      runId: "stream", access, signal: access.signal, vision: false, prompt: "绘制",
      emit: (event) => events.push(event),
      stream: async function* () {
        yield ["messages", [new AIMessageChunk({ content: "内部摘要" }), { tags: [CONTEXT_COMPACTION_MODEL_TAG] }]]
        yield ["messages", [new AIMessageChunk({
          content: "", additional_kwargs: { reasoning_content: "先规划" }
        }), { langgraph_step: 1 }]]
        yield ["messages", [new AIMessageChunk({
          id: "streamed", content: "", additional_kwargs: { reasoning_content: "先规划，再绘制" },
          tool_call_chunks: [editChunk]
        }), { langgraph_step: 1, [STREAM_MESSAGE_REASONING_MODE_KEY]: "snapshot" }]]
        yield ["values", { messages: [toolRequest] }]
        yield ["values", { messages: [toolRequest, toolResult] }]
        yield ["messages", [new AIMessageChunk({ content: "画布已" }), { langgraph_step: 3 }]]
        yield ["values", { messages: [toolRequest, toolResult] }]
        yield ["messages", [new AIMessageChunk({ content: "完成。" }), { langgraph_step: 3 }]]
        yield { messages: [toolRequest, toolResult, new AIMessage({
          content: "<think>已检查</think>画布已完成。<|DSML|tool_calls>不显示</|DSML|tool_calls>"
        })] }
      }
    })
    expect(events[0]).toMatchObject({ type: "metrics", metrics: { firstModelChunkAt: expect.any(Number) } })
    expect(events.filter(({ type }) => type === "metrics")).toHaveLength(1)
    const activities = events.flatMap(({ activity }) => activity ? [activity] : [])
    expect(activities.slice(0, 3)).toMatchObject([
      { reasoning: "先规划", reasoningMode: "delta" },
      { reasoning: "先规划，再绘制", reasoningMode: "snapshot", canvasToolCallChunks: [{
        id: "edit", index: 0, name: call.name, argumentChars: streamedArgs.length, argumentMode: "snapshot"
      }] },
      { reasoning: "先规划，再绘制", reasoningMode: "snapshot", completed: true }
    ])
    expect(activities.slice(0, 3).map(({ scope }) => scope)).toEqual(Array(3).fill(activities[0].scope))
    expect(activities[3].scope).not.toBe(activities[0].scope)
    expect(activities.slice(3).map(({ scope }) => scope)).toEqual(Array(3).fill(activities[3].scope))
    expect(events.filter(({ type }) => type === "token").map(({ token }) => token)).toEqual(["画布已", "完成。"])
    expect(events.filter(({ type }) => type === "execution")).toMatchObject([
      { event: { kind: "tool_call", args: { operationCount: 1 } } },
      { event: { kind: "tool_result", status: "success" } }
    ])
    expect(JSON.stringify(events)).not.toMatch(/base64sentinel|内部摘要/)
    expect(events.at(-1)).toMatchObject({ type: "done", canvasSummary: "画布已完成。" })
  })

  it("builds a blank canvas using native edits", async () => {
    const model = createProvider(
      [
        { name: "canvas_locate_space", args: { width: 800, height: 600 } },
        batch("first", 0, 4),
        layout,
        done
      ],
      budget.inputBudgetTokens
    )
    const page = canvas()
    const result = await run({ access: page.access, provider: model })
    expect(page.applied()).toBe(4)
    expect(result.events.some(({ activity }) =>
      activity?.canvasToolCallChunks?.some(({ name }) => name === "canvas_batch_edit")
    )).toBe(true)
    expect(result.events.at(-1)).toMatchObject({ type: "done", canvasOutcome: "completed" })
    expect(model.statistics[0].toolSchemas).toBeLessThanOrEqual(8192)
    expect(JSON.stringify(model.requests[0].tools)).not.toMatch(
      /anyOf|oneOf|\$ref|canvas_capture_screenshot|canvas_apply_variables/
    )
    expect(model.overflow()).toBe(0)
  })

  it("edits a selected target on a large canvas with a bounded node response", async () => {
    const nodes = Array.from(
      { length: 2500 },
      (_, i): CanvasAgentNode => ({
        id: "node:" + i,
        parentId: "page",
        type: "TEXT",
        name: "订单详情",
        text: "保留现有文案".repeat(12),
        layoutMode: "NONE",
        x: 0,
        y: i,
        width: 100,
        height: 24,
        bounds: { x: 0, y: i, width: 100, height: 24 },
        childCount: 0,
        locked: false,
        visible: true
      })
    )
    const model = createProvider(
      [
        { name: "canvas_read_nodes", args: { limit: 100 } },
        {
          name: "canvas_batch_edit",
          args: {
            baseRevision: 4,
            commandId: "selected",
            operations: [{ type: "update_node", nodeId: "node:0", properties: { fill: "#336699" } }]
          }
        },
        layout,
        done
      ],
      budget.inputBudgetTokens
    )
    await run({ access: canvas(nodes).access, provider: model })
    const read = model.requests[1].messages.find((message) => message.role === "tool")!
      .content as string
    expect(encoding.encode(read).length).toBeLessThanOrEqual(1500)
    expect(JSON.parse(read)).toMatchObject({ truncated: true, nextOffset: expect.any(Number) })
    expect(model.overflow()).toBe(0)
  })

  it("fits a 24k Chinese PRD and 36k DESIGN.md in a 32k model and reads tail constraints after compaction", async () => {
    const corpus =
      "负责人打开运营工作台后，必须确认未读告警、筛选地区并查看已归档的订单状态。保留今日待办和最近更新明细。\n"
    const tail = "## 尾部约束\n验收哨兵：历史告警要保留可追溯编号。"
    const makeText = (title: string, size: number) =>
      (title + corpus.repeat(1200)).slice(0, size - tail.length - 1) + "\n" + tail
    const docs = [
      makeCanvasDocument("requirement", "需求.md", makeText("# 需求\n", 24000)),
      makeCanvasDocument("design-system", "DESIGN.md", makeText("# 设计规范\n", 36000))
    ]
    const reads = docs.map((doc) => ({
      name: "canvas_read_document",
      args: { documentId: doc.documentId, section: 2 }
    }))
    const model = createProvider(
      [...reads, batch("main", 0, 1), layout, done],
      budget.inputBudgetTokens
    )
    const { events } = await run({ access: canvas().access, provider: model, documents: docs, forceSummary: true })
    expect(events.filter(({ type }) => type === "token").map(({ token }) => token).join("")).toBe(done.text)
    const start = tokens(model.requests[0])
    expect(start).toBeLessThanOrEqual(8000)
    expect(model.requests.some((request) => !request.tools?.length)).toBe(true)
    expect(
      model.requests.some((request) =>
        request.messages.some(
          (message) => message.role === "tool" && String(message.content).includes("验收哨兵")
        )
      )
    ).toBe(true)
    expect(model.overflow()).toBe(0)
    const baseline = createProvider([done], 64_000)
    await run({ access: canvas().access, provider: baseline, documents: docs, legacy: true })
    console.info("[Canvas benchmark] long first turn", {
      baseline: tokens(baseline.requests[0]),
      optimized: start
    })
  }, 30_000)

  it("retries an image run by section, projects pixels only when needed, and reduces wire traffic", async () => {
    const base64 = (
      await sharp({ create: { width: 80, height: 40, channels: 4, background: "#236789" } })
        .webp()
        .toBuffer()
    ).toString("base64")
    const image = { base64, mimeType: "image/webp" as const }
    const documents = [makeCanvasDocument("requirement", "看板.md", "六个运营区块。")]
    const sections = ["nav", "metrics", "alerts", "records", "status", "help"]
    const rendered = canvas()
    const first = createProvider(
      [
        { name: "canvas_plan_sections", args: { sections, referenceNotes: "深蓝页头，紧凑密度" } },
        {
          name: "canvas_read_reference_image",
          args: { crop: { x: 0.25, y: 0, width: 0.5, height: 1 } }
        },
        ...sections.slice(0, 4).map((id, index) => batch(id, index, 75, id)),
        { failure: true }
      ],
      budget.inputBudgetTokens
    )
    const failed = await run({
      access: rendered.access,
      provider: first,
      documents,
      image,
      failure: true
    })
    const progress: CanvasRunProgress = {
      runId: "fixture",
      startRevision: 0,
      latestRevision: 4,
      committedBatches: 4,
      documentIds: documents.map((doc) => doc.documentId),
      sections: failed.events.find((event) => event.type === "canvas_plan")!.canvasSections,
      completedSections: [...rendered.receipts.keys()],
      referenceObserved: failed.events.some((event) => event.type === "canvas_reference_observed"),
      referenceNotes: failed.events.find((event) => event.type === "canvas_plan")
        ?.canvasReferenceNotes
    }
    const second = createProvider(
      [...sections.slice(4).map((id, index) => batch(id, index + 4, 75, id)), layout, done],
      budget.inputBudgetTokens
    )
    const retried = await run({
      access: rendered.access,
      provider: second,
      documents,
      image,
      continuation: progress,
      label: "retry"
    })
    expect(retried.events.at(-1)).toMatchObject({ canvasOutcome: "completed" })
    expect(first.statistics.map((entry) => entry.imageCount)).toEqual([1, 0, 1, 0, 0, 0, 0])
    expect(second.statistics.map((entry) => entry.imageCount)).toEqual([0, 0, 0, 0])
    expect(systemText(second.requests[0])).toMatch(
      /Completed: \["nav","metrics","alerts","records"\]/
    )
    expect(systemText(second.requests[0])).toContain(documents[0].documentId)
    expect(
      first.requests
        .at(-1)
        ?.messages.some((message) =>
          message.tool_calls?.some((call) => JSON.parse(call.function.arguments).committed)
        )
    ).toBe(true)
    expect(JSON.stringify([...failed.checkpoint, ...retried.checkpoint])).not.toMatch(
      /data:image|image_url/
    )
    expect(rendered.applied()).toBe(450)
    expect(rendered.receipts.size).toBe(6)
    expect(first.overflow() + second.overflow()).toBe(0)
    // View planning adds two bounded native-canvas tool schemas.
    expect(first.statistics[0].toolSchemas).toBeLessThanOrEqual(9_000)

    // Conservative legacy comparison: keep the smaller, current tool schemas in
    // both arms. Restore the prior batching limit, history and image placement.
    const legacy = createProvider(
      Array.from({ length: 18 }, (_, index) => batch("legacy-" + index, index, 25)).concat(
        layout,
        done
      ),
      64_000
    )
    const legacyCanvas = canvas()
    await run({ access: legacyCanvas.access, provider: legacy, documents, image, legacy: true })
    expect(legacyCanvas.applied()).toBe(rendered.applied())
    const baselineCalls = legacy.requests.length
    const optimized = [...first.requests, ...second.requests]
    const sum = (requests: WireBody[]) =>
      requests.reduce((total, request) => total + tokens(request), 0)
    const metrics = {
      baselineCalls,
      optimizedCalls: optimized.length,
      baselineTokens: sum(legacy.requests),
      optimizedTokens: sum(optimized),
      schemaBytes: first.statistics[0].toolSchemas
    }
    console.info("[Canvas benchmark] complex image build and retry", metrics)
    expect(metrics.optimizedCalls / metrics.baselineCalls).toBeLessThanOrEqual(0.75)
    expect(metrics.optimizedTokens / metrics.baselineTokens).toBeLessThanOrEqual(0.6)
  }, 30_000)
})
