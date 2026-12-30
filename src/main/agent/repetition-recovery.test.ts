import { execFileSync } from "node:child_process"
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, describe, expect, it, onTestFinished, vi } from "vitest"
import { AIMessage, HumanMessage, ToolMessage, type BaseMessage } from "@langchain/core/messages"
import { FakeListChatModel } from "@langchain/core/utils/testing"
import { AsyncLocalStorageProviderSingleton as langchain } from "@langchain/core/singletons"
import type { StructuredToolInterface } from "@langchain/core/tools"
import { ChatOpenAI } from "@langchain/openai"
import { MemorySaver } from "@langchain/langgraph"
import { createAgent, todoListMiddleware, tool as defineTool } from "langchain"
import { z } from "zod"
import * as db from "../db"
import * as storage from "../storage"
import { mockDecisionTurn, choiceAnswer } from "../decision/test-fixtures"
import {
  clearCurrentRunMessageQueue,
  peekCurrentRunMessageQueue,
  queueCurrentRunMessage,
  setCurrentRunMessageQueueOwner
} from "./current-run-message-queue"
import {
  ToolCallAwareChatOpenAICompletions,
  DeepSeekChatOpenAICompletions,
  ReasoningDisplayChatOpenAICompletions,
  InterleavedThinkingChatOpenAICompletions
} from "./interleaved-thinking-completions"
import { withModelResponseDiagnostics } from "./model-response-diagnostics"
import { isResumableStreamFailure } from "./failover"
import { repetitionStream } from "./model-repetition-stream"
import { withModelStreamCancellation } from "./model-stream-cancellation"
import { configureRepetitionGuard } from "../../shared/agent-runtime-limits"
import { areAgentLoopGuardsEnabled, RepeatedToolResults } from "./action-stationarity"
import { RepetitionDetector } from "./repetition-detector"
import { StreamHealthLog } from "./stream-health-log"
import { LocalSandbox } from "./local-sandbox"
import { compactIdleThread } from "./manual-compaction"
import { SqlJsSaver } from "../checkpointer/sqljs-saver"
import type { ContextCompactionLifecycleCallback } from "../../shared/context-compaction-events"
import type { TurnFileObserver } from "../services/turn-file-schema"
import { createDesignCapabilityTools } from "./tools/design-capability-tools"
import { createToolSearchTools } from "./tools/tool-search-tool"
import { createRequestUserInputTool } from "./tools/user-input-tool"
import * as userInput from "../services/user-input"
import { createLspTool } from "./tools/lsp-tool"
import * as lsp from "../lsp"
import { createMemoryGetTool, createMemorySearchTool } from "../memory/tools"
import * as savedTools from "../code-exec/saved-tool-store"
import * as examples from "../mcp/tool-example-store"
import { createDeepAgent, getModelInstance, withToolFileWriteLock } from "./runtime"
import { runWorkflowSubagent, type WorkflowSubagentRuntime } from "./workflow/subagent"
import {
  clearTurnCompletionGateState,
  createTurnCompletionGateMiddleware,
  inspectFinalAssistantMessage,
  readTurnCompletionGateReport
} from "./turn-completion-integrity"
import {
  createMalformedToolCallGuardMiddleware,
  createMalformedToolCallRecoveryMiddleware
} from "./malformed-tool-call-recovery"
import {
  createRepetitionMiddleware,
  MAX_REPETITION_RESENDS,
  RepetitionRecoveryError,
  RepetitionRun,
  RepetitionTurn,
  repetitionChannels,
  repetitionFailure
} from "./repetition-recovery"

// Exercise the real queue and graph without installing the desktop SQLite/IPC notifier.
vi.mock(import("./current-run-message-queue"), async (original) => ({
  ...(await original()),
  setCurrentRunInjectionNotifier: vi.fn()
}))

const adapters = [
  ToolCallAwareChatOpenAICompletions,
  ReasoningDisplayChatOpenAICompletions,
  InterleavedThinkingChatOpenAICompletions,
  DeepSeekChatOpenAICompletions
]
const repeated = "Go. Emit. Now. ".repeat(270)
const desktopTurn = () => new RepetitionTurn(repetitionChannels()!)
const encoder = new TextEncoder()
function event(delta: Record<string, unknown>, finish: string | null = null) {
  return (
    "data: " +
    JSON.stringify({
      id: "reused-in-every-response",
      model: "test",
      object: "chat.completion.chunk",
      created: 1,
      choices: [{ index: 0, delta, finish_reason: finish }]
    }) +
    "\n\n"
  )
}
const end = (reason = "stop") => event({}, reason) + "data: [DONE]\n\n"
const done = event({ content: "done" }) + end()
const textSignal = event({ content: "draft" }) + event({ content: repeated })
const more = "Go. Emit. Now. ".repeat(18)
const textLoop = textSignal + event({ content: more })
const tool = (index: number, args: string, name = "write_todos", id = "call" + index) => ({
  index,
  id,
  type: "function",
  function: { name, arguments: args }
})
const todos = JSON.stringify({ todos: [{ content: "one", status: "completed" }] })
const batch = (count: number) =>
  event({ tool_calls: Array.from({ length: count }, (_, i) => tool(i, todos)) }) + end("tool_calls")
const unique = (s: string, id: number) => s.replaceAll("reused-in-every-response", "answer-" + id)
const read = (file: string, id: number) =>
  unique(
    event({ tool_calls: [tool(0, JSON.stringify({ file }), "read_file", "read-" + id)] }) +
      end("tool_calls"),
    id
  )

async function fileFixture(options?: { realShell?: boolean; turnFileObserver?: TurnFileObserver }) {
  const root = await mkdtemp(join(tmpdir(), "repetition-"))
  onTestFinished(() => rm(root, { recursive: true, force: true }))
  const mutations = vi.fn()
  const approve = vi.fn(async () => true)
  const backend = new LocalSandbox({
    rootDir: root,
    runId: "replay",
    windowsSandbox: "none",
    turnFileObserver: options?.turnFileObserver,
    onFileMutation: mutations
  })
  if (!options?.realShell) backend.setOrchestrator({ approveFileOp: approve } as never)
  return { root, backend, approve, mutations }
}

function fileStep(
  step: number,
  name: string,
  input: object,
  id = "file-" + step,
  finish = "tool_calls"
) {
  return unique(
    event({ tool_calls: [tool(0, JSON.stringify(input), name, id)] }) + end(finish),
    step
  )
}

// The open streams never send EOF. They keep repeating beyond the first
// detection, unlike the valid cases that finish or switch to another tool.
interface ReplayOptions {
  prompt?: string
  Adapter?: (typeof adapters)[number]
  turn?: RepetitionTurn
  pending?: () => boolean
  onReset?: () => void
  active?: () => boolean
  enabled?: boolean
  gate?: boolean
  reader?: (file: string) => string
  delegate?: (description: string) => string
  multi?: (request: Record<string, unknown>) => string
  onTaskPreview?: (chunk: unknown) => void
  onChildStart?: (id: string) => void
  onChildReturn?: (id: string) => void
  onChildDiscard?: (owner: string, row: string) => void
  trusted?: boolean
  backend?: LocalSandbox
  checkpointer?: SqlJsSaver
  autoSummary?: {
    model: FakeListChatModel
    historyPathPrefix: string
    onContextCompaction: ContextCompactionLifecycleCallback
  }
  turnReminders?: boolean
  tools?: StructuredToolInterface[]
  disconnectAt?: number
  beforeReconnect?: () => void
  closeWindowAt?: number
  signal?: AbortSignal
  connected?: (source: ReadableStreamDefaultController<Uint8Array>, index: number) => void
}

afterEach(() => {
  vi.restoreAllMocks()
  vi.unstubAllEnvs()
  clearTurnCompletionGateState("replay", "replay")
})

async function replay(
  responses: string[],
  {
    prompt = "do work",
    Adapter = adapters[0],
    turn = desktopTurn(),
    pending = () => false,
    onReset = () => {},
    active = () => true,
    enabled = true,
    gate = false,
    reader = () => "unchanged",
    delegate,
    multi,
    onTaskPreview,
    onChildStart,
    onChildReturn,
    onChildDiscard,
    trusted = true,
    backend,
    checkpointer,
    autoSummary,
    turnReminders,
    tools = [],
    disconnectAt,
    beforeReconnect,
    closeWindowAt,
    signal = AbortSignal.timeout(8000),
    connected
  }: ReplayOptions = {}
) {
  const requests: Record<string, unknown>[] = []
  const windowRun = closeWindowAt ? new AbortController() : undefined
  const retry = vi.fn(),
    reset = vi.fn(onReset),
    usage = vi.fn(),
    diagnostics = vi.fn(),
    cancel = vi.fn()
  const source: typeof fetch = async (_, init) => {
    const request = JSON.parse(init?.body as string)
    const s = multi ? multi(request) : responses[requests.length]
    if (s === undefined) throw new Error("unexpected model request")
    requests.push(request)
    return new Response(
      new ReadableStream<Uint8Array>({
        start(controller) {
          if (requests.length === closeWindowAt) windowRun?.abort()
          if (requests.length === disconnectAt || requests.length === closeWindowAt) {
            controller.error(new Error("test stream disconnected"))
            return
          }
          controller.enqueue(encoder.encode(s))
          if (connected) connected(controller, requests.length)
          else if (s.includes("[DONE]")) controller.close()
        },
        cancel
      }),
      { headers: { "content-type": "text/event-stream" } }
    )
  }
  const fields = {
    model: "test",
    apiKey: "test-key",
    maxRetries: 0,
    streaming: true,
    configuration: {
      baseURL: "https://example.test/v1",
      fetch: withModelResponseDiagnostics(
        withModelStreamCancellation(source),
        { model: "test", purpose: "agent" },
        diagnostics
      )
    }
  }
  const completions =
    Adapter === InterleavedThinkingChatOpenAICompletions
      ? new InterleavedThinkingChatOpenAICompletions(fields, { exposeReasoning: true })
      : new Adapter(fields)
  const model = new ChatOpenAI({ ...fields, completions } as never)
  const run = new RepetitionRun(turn, {
    signal,
    active,
    pendingInput: pending,
    onRetry: retry,
    onTaskPreview,
    onChildDiscard,
    onUsage: usage
  })
  const todo = todoListMiddleware()
  const fileTool = defineTool(({ file }) => reader(file), {
    name: "read_file",
    description: "read",
    schema: z.object({ file: z.string() })
  })
  const taskTool =
    delegate &&
    defineTool(({ description }) => delegate(description), {
      name: "task",
      description: "delegate",
      schema: z.object({ description: z.string() })
    })
  const agent = backend
    ? createDeepAgent({
        threadId: "replay",
        currentRunMessageQueueOwnerToken: gate ? "replay" : undefined,
        model,
        backend,
        tools: taskTool ? [...tools, taskTool] : tools,
        checkpointer: checkpointer ?? new MemorySaver(),
        ...(autoSummary && {
          summarizationModel: autoSummary.model,
          summarizationTrigger: { type: "messages", value: 3 },
          summarizationKeep: { type: "messages", value: 1 },
          summarizationHistoryPathPrefix: autoSummary.historyPathPrefix,
          onContextCompaction: autoSummary.onContextCompaction
        }),
        mainSubagentsEnabled: !!multi,
        ...(turnReminders && { outputStyle: "concise", toolStrategy: "shell-first" }),
        repetitionRun: enabled ? run : undefined
      })
    : createAgent({
        model,
        tools: taskTool ? [fileTool, taskTool, ...tools] : [fileTool, ...tools],
        checkpointer: new MemorySaver(),
        middleware: [
          createMalformedToolCallGuardMiddleware(),
          todo,
          ...(gate
            ? [
                createTurnCompletionGateMiddleware({
                  ownerRunToken: "replay",
                  streamFinishReasons: run.streamFinishReasons,
                  maxRetries: 0
                })
              ]
            : []),
          createMalformedToolCallRecoveryMiddleware(),
          ...(enabled
            ? [createRepetitionMiddleware(run, todo.tools![0], trusted ? [fileTool] : [])]
            : [])
        ]
      })
  const config = { configurable: { thread_id: "replay" }, recursionLimit: 150, signal }
  const projected: BaseMessage[] = []
  async function consume(resume: boolean) {
    const stream = await agent.stream(resume ? null : { messages: [new HumanMessage(prompt)] }, {
      ...config,
      signal: !resume && windowRun ? windowRun.signal : signal,
      streamMode: ["messages", "values", "custom"]
    })
    run.beginStream(() => {
      reset()
      projected.length = 0
    })
    for await (const [mode, data] of stream) {
      if (run.skipFrame(mode, data)) continue
      if (mode === "custom") {
        const event = data as { type: string; owner: string }
        if (event.type === "subagent_started") onChildStart?.(event.owner)
        if (event.type === "subagent_returned") onChildReturn?.(event.owner)
      }
      if (mode === "values") run.commitValues(data)
      if (mode === "messages") projected.push(data[0])
    }
  }
  if (windowRun) {
    await expect(consume(false)).rejects.toMatchObject({ name: "AbortError" })
    expect(await agent.getState(config)).toMatchObject({ next: expect.arrayContaining(["tools"]) })
    await consume(true)
  } else if (disconnectAt) {
    await expect(consume(false)).rejects.toThrow(/test stream disconnected/)
    beforeReconnect?.()
    await consume(true)
  } else {
    await consume(false)
  }
  const state = await agent.getState(config)
  const messages = (state as { values: { messages: BaseMessage[] } }).values.messages
  const report = readTurnCompletionGateReport("replay", "replay")
  clearTurnCompletionGateState("replay", "replay")
  return { messages, requests, projected, retry, reset, cancel, turn, run, usage, report, diagnostics }
}

describe("Multi recovery through the actual task tool", () => {
  const dispatch = (owners: string[], id = 0) =>
    unique(event({ tool_calls: owners.map((owner, i) => tool(i, JSON.stringify({
      subagent_type: "general-purpose", description: owner
    }), "task", owner)) }) + end("tool_calls"), id)
  const prompt = (request: Record<string, unknown>) =>
    (request.messages as {role: string; content: string}[]).find(m => m.role === "user")?.content

  it.each([false, true])("notifies once per actual child only for protected dispatch (%s)", async enabled => {
    const { backend } = await fileFixture()
    const ids = ["one", "two", "three", "four", " five "]
    const parent = [dispatch(ids), unique(done, 20)]
    const started: string[] = []
    const returned: string[] = []
    const preview = vi.fn()
    const { messages } = await replay([], {
      backend, enabled, onChildDiscard: vi.fn(), onTaskPreview: preview,
      onChildStart: id => {
        started.push(id)
        expect(started.length - returned.length).toBeLessThanOrEqual(3)
      },
      onChildReturn: id => {
        expect(started).toContain(id)
        returned.push(id)
      },
      multi(request) {
        const task = prompt(request)!
        return task === "do work" ? parent.shift()! : unique(done, ids.indexOf(task) + 1)
      }
    })
    expect(started.sort()).toEqual(enabled ? ids.slice().sort() : [])
    expect(returned.sort()).toEqual(started)
    expect(preview.mock.calls.length > 0).toBe(enabled)
    expect(messages.filter(ToolMessage.isInstance)).toHaveLength(5)
  })

  it("uses the parent's review settings but retracts only the garbled child draft", async () => {
    const { backend } = await fileFixture()
    const turn = new RepetitionTurn(repetitionChannels()!, {
      garbled: new AbortController().signal,
      decision: mockDecisionTurn()
    })
    const send = vi.spyOn(globalThis, "fetch").mockImplementation(async () => {
      await new Promise(resolve => setTimeout(resolve, 20))
      return Response.json({
        model: "flash",
        answers: [choiceAnswer("health", "garbled_output", 0.98, [
          "degraded_repetition", "garbled_output", "valid_repetitive_content"
        ])]
      })
    })
    const onChildDiscard = vi.fn()
    const responses = [
      dispatch(["reader"]),
      event({ content: "�".repeat(8).padEnd(192, "x") }),
      unique(done, 2),
      unique(done, 3)
    ]
    const { reset, messages } = await replay([], {
      turn, backend, onChildDiscard, multi: () => responses.shift()!
    })
    expect(send).toHaveBeenCalledOnce()
    expect(turn.total).toBe(0)
    expect(reset).not.toHaveBeenCalled()
    expect(onChildDiscard).toHaveBeenCalledExactlyOnceWith("reader", expect.any(String), "garbled")
    expect(messages.at(-1)?.content).toBe("done")
  })

  it("leaves a thrown child stream failure to the actual error receipt", async () => {
    const { backend } = await fileFixture()
    const started = vi.fn(), returned = vi.fn()
    const responses = [dispatch(["reader"]), event({ content: "partial" }), unique(done, 2)]
    const { messages } = await replay([], {
      backend, onTaskPreview: vi.fn(), onChildDiscard: vi.fn(),
      onChildStart: started, onChildReturn: returned,
      connected(source, n) {
        if (n === 2) source.error(new Error("test stream disconnected"))
        else source.close()
      },
      multi: () => responses.shift()!
    })
    expect(started).toHaveBeenCalledWith("reader")
    expect(returned).not.toHaveBeenCalled()
    expect(messages.filter(ToolMessage.isInstance)).toMatchObject([{ tool_call_id: "reader", status: "error" }])
  })

  it("returns to ordinary dispatch on the next step when disabled during a child run", async () => {
    const { backend } = await fileFixture()
    const parent = [dispatch(["first"]), dispatch(["second"], 2), unique(done, 4)]
    const started: string[] = []
    const returned = vi.fn()
    const preview = vi.fn()
    try {
      const { messages, run } = await replay([], {
        backend, onChildDiscard: vi.fn(), onTaskPreview: preview,
        onChildStart: id => started.push(id),
        onChildReturn: returned,
        multi(request) {
          if (prompt(request) === "do work") return parent.shift()!
          configureRepetitionGuard(false)
          return unique(done, parent.length === 2 ? 1 : 3)
        }
      })
      expect(preview).toHaveBeenCalled()
      expect(started).toEqual(["first"])
      expect(returned).not.toHaveBeenCalled()
      expect(run.hooks.onTaskPreview).toBeUndefined()
      expect(messages.filter(ToolMessage.isInstance)).toHaveLength(2)
    } finally {
      configureRepetitionGuard(true)
    }
  })

  it("does not defer cards when a model fallback rebuilds the graph after disabling", async () => {
    const { backend } = await fileFixture()
    const turn = desktopTurn()
    const responses = [dispatch(["reader"]), unique(done, 1), unique(done, 2)]
    try {
      configureRepetitionGuard(false)
      const { run, messages } = await replay([], {
        backend, turn, onTaskPreview: vi.fn(), multi: () => responses.shift()!
      })
      expect(run.hooks.onTaskPreview).toBeUndefined()
      expect(messages.filter(ToolMessage.isInstance)).toHaveLength(1)
    } finally {
      configureRepetitionGuard(true)
    }
  })

  it("uses only this child's repeated read receipts in a tool strategy reminder", async () => {
    const { root, backend } = await fileFixture()
    const file_path = join(root, "note.txt")
    await writeFile(file_path, "unchanged")
    const responses = [dispatch(["reader"]), fileStep(1, "read_file", { file_path }),
      fileStep(2, "read_file", { file_path }), unique(done, 3), unique(done, 4)]
    const { requests } = await replay([], {
      backend, turnReminders: true, onChildDiscard: vi.fn(), multi: () => responses.shift()!
    })
    const sent = requests.map(r => JSON.stringify(r.messages))
    expect(sent[3]).toContain("Tool strategy: shell-first")
    expect(sent.map(s => s.includes("同参调用"))).toEqual([false, false, false, true, false])
  })

  it.each([
    ["text", "review-b"],
    ["file", "review-b"],
    ["text", " review-b "]
  ])("retries one of three children (%s, %j) and the parent summary without redispatch", async (lane, id) => {
    const { backend } = await fileFixture()
    const onChildDiscard = vi.fn()
    const owners = ["review-a", id, "review-c"]
    const parent = [dispatch(owners), textLoop, unique(done, 20)]
    const loop = lane === "text" ? textLoop :
      event({ tool_calls: [tool(0, '{"file_path":"probe","content":"' + repeated.repeat(4), "write_file")] })
    const retry = [loop, unique(event({ content: "b verdict" }) + end(), 12)]
    const { requests, messages, reset, turn } = await replay([], {
      backend,
      onChildDiscard,
      multi(request) {
        const name = prompt(request)
        if (name === "do work") return parent.shift()!
        if (name === owners[1]) return retry.shift()!
        return unique(event({ content: name + " verdict" }) + end(), name === owners[0] ? 11 : 13)
      }
    })
    expect(requests.map(prompt).sort()).toEqual(["do work", "do work", "do work", ...owners, owners[1]].sort())
    const summaries = requests.filter(r => prompt(r) === "do work")
    expect(summaries[2]).toEqual(summaries[1])
    expect(messages.filter(ToolMessage.isInstance).map(m => m.content).sort())
      .toEqual(["b verdict", "review-a verdict", "review-c verdict"])
    expect(onChildDiscard).toHaveBeenCalledExactlyOnceWith(id, expect.any(String), "repetition")
    expect(turn.total).toBe(1)
    expect(reset).toHaveBeenCalledOnce()
  })

  it.each(["text", "text,multi"])("can roll back summary and child recovery separately (%s)", async (channels) => {
    const { backend } = await fileFixture()
    const onChildDiscard = vi.fn()
    const childEnabled = channels.includes("multi")
    const responses = [dispatch(["reader"]), ...(childEnabled ? [textLoop] : []), unique(done, 2), unique(done, 3)]
    const { turn, reset } = await replay([], {
      backend, onChildDiscard, turn: new RepetitionTurn(repetitionChannels(channels)!),
      multi: () => responses.shift()!
    })
    expect(onChildDiscard).toHaveBeenCalledTimes(childEnabled ? 1 : 0)
    expect(turn.total).toBe(0)
    expect(reset).not.toHaveBeenCalled()
  })

  it("recovers an unfinished task before it could register", async () => {
    const { backend } = await fileFixture()
    const partial = '{"subagent_type":"general-purpose","description":"'
    const loop = event({ tool_calls: [tool(0, partial + repeated, "task", "job")] }) +
      event({ tool_calls: [{ index: 0, function: { arguments: more + more } }] })
    const responses = [loop, unique(done, 1)]
    const { messages, reset, turn, projected } = await replay([], {
      backend, multi: () => responses.shift()!, onChildDiscard: vi.fn()
    })
    expect(messages.map(m => m.content)).toEqual(["do work", "done"])
    expect(turn.total).toBe(1)
    expect(JSON.stringify(projected)).not.toContain("job")
    expect(reset).not.toHaveBeenCalled()
  })

  it.each([9, 10])("retries only the summary after %i child resends and a final read", async (total) => {
    const { root, backend } = await fileFixture()
    const reads = vi.spyOn(backend, "read")
    const file_path = join(root, "note.txt")
    await writeFile(file_path, "unchanged")
    const responses = [dispatch(["reader"])]
    for (let i = 1; i <= 5; i++) {
      if (i * 2 <= total) responses.push(textLoop)
      responses.push(textLoop, fileStep(i, "read_file", { file_path }))
    }
    responses.push(unique(done, 6), textLoop, unique(done, 7))
    const child = vi.spyOn(RepetitionRun.prototype, "child")
    const { requests, turn, messages, reset } = await replay([], {
      backend, onChildDiscard: vi.fn(), multi: () => responses.shift()!
    })
    expect(child).toHaveBeenCalledOnce()
    expect(child.mock.results[0].value.turn.total).toBe(total)
    expect(reads).toHaveBeenCalledTimes(5)
    const parent = requests.filter(r => prompt(r) === "do work")
    expect(parent).toHaveLength(3)
    expect(parent[2]).toEqual(parent[1])
    expect(messages.filter(ToolMessage.isInstance)).toMatchObject([{ tool_call_id: "reader", content: "done" }])
    expect(turn.total).toBe(1)
    expect(reset).toHaveBeenCalledOnce()
  })

  it.each(["bad", " bad "])("pairs a child repetition failure with %j without aborting siblings", async id => {
    const { backend } = await fileFixture()
    const parent = [dispatch([id, "good"]), unique(done, 9)]
    const { messages, turn, requests } = await replay([], {
      backend, onChildDiscard: vi.fn(),
      multi(request) {
        if (prompt(request) === "do work") return parent.shift()!
        if (prompt(request)?.trim() === "bad") return event({ content: "abc ".repeat(320) }) + end("length")
        return unique(event({ content: "sibling ok" }) + end(), 8)
      }
    })
    const receipts = messages.filter(ToolMessage.isInstance)
    expect(receipts).toHaveLength(2)
    const failure = receipts.find(m => m.tool_call_id === id)
    expect(failure).toMatchObject({
      status: "error", additional_kwargs: { cmb_repetition_failure: true }
    })
    expect(requests.at(-1)?.messages).toContainEqual(expect.objectContaining({
      role: "tool", tool_call_id: id, content: failure!.content
    }))
    expect(receipts.find(m => m.tool_call_id === "good")?.content).toBe("sibling ok")
    expect(turn.total).toBe(0)
  })

  it("does not grant a resumed task a new recovery budget after an external action", async () => {
    const { backend } = await fileFixture()
    const notify = vi.fn(() => "sent")
    const child = vi.spyOn(RepetitionRun.prototype, "child")
    const responses = [dispatch(["sender"]), fileStep(1, "notify", {}), done, unique(done, 3), unique(done, 4)]
    const { turn, requests } = await replay([], {
      backend, onChildDiscard: vi.fn(), closeWindowAt: 3,
      tools: [defineTool(notify, { name: "notify", description: "test", schema: z.object({}) })],
      multi: () => responses.shift()!
    })
    expect(requests.map(prompt)).toEqual(["do work", "sender", "sender", "sender", "do work"])
    expect(notify).toHaveBeenCalledOnce()
    expect(child).toHaveBeenCalledOnce()
    expect(turn.total).toBe(0)
  })

  function seedChildResends(owner: string, total: number) {
    const child = RepetitionRun.prototype.child
    vi.spyOn(RepetitionRun.prototype, "child").mockImplementation(function (this: RepetitionRun, ...args) {
      const run = child.apply(this, args)
      if (run.owner === owner) run.turn.total = total
      return run
    })
  }

  it.each([false, true])("rejects a truncated edit at the child limit (prior write: %s)", async (write) => {
    const { root, backend, approve, mutations } = await fileFixture()
    const file_path = join(root, "note.txt")
    await writeFile(file_path, "saved")
    seedChildResends("editor", 9)
    const raw = JSON.stringify({ file_path, old_string: "saved", new_string: repeated }).slice(0, -2)
    const cutoff = event({ tool_calls: [tool(0, raw, "edit_file")] }) + end("length")
    const responses = [dispatch(["editor"]), textLoop]
    if (write) responses.push(fileStep(1, "write_file", { file_path: join(root, "first.txt"), content: "ok" }))
    responses.push(unique(cutoff, 2), unique(done, 3))
    const { requests, messages, turn } = await replay([], {
      backend, onChildDiscard: vi.fn(), multi: () => responses.shift()!
    })
    expect(requests.filter(r => prompt(r) === "editor")).toHaveLength(write ? 3 : 2)
    expect(messages.filter(ToolMessage.isInstance)).toMatchObject([{ tool_call_id: "editor", status: "error" }])
    expect(turn.total).toBe(0)
    expect(approve).toHaveBeenCalledTimes(write ? 1 : 0)
    expect(mutations).toHaveBeenCalledTimes(write ? 1 : 0)
    expect(await readFile(file_path, "utf8")).toBe("saved")
  })

  it.each([0, 10])("isolates an external action after %i child resends without blocking summary recovery", async (total) => {
    const { backend } = await fileFixture()
    seedChildResends("sender", total)
    const send = vi.fn(() => "sent")
    const tools = [defineTool(send, { name: "notify", description: "mock", schema: z.object({}) })]
    const parent = [dispatch(["sender", "reader"]), textLoop, unique(done, 9)]
    const sender = [fileStep(1, "notify", {}), unique(done, 2)]
    const reader = [textLoop, unique(done, 3)]
    const onChildDiscard = vi.fn()
    const { turn, reset } = await replay([], {
      backend, tools, onChildDiscard,
      multi(request) {
        const user = prompt(request)
        return (user === "do work" ? parent : user === "reader" ? reader : sender).shift()!
      }
    })
    expect(send).toHaveBeenCalledOnce()
    expect(onChildDiscard).toHaveBeenCalledExactlyOnceWith("reader", expect.any(String), "repetition")
    expect(turn.total).toBe(1)
    expect(reset).toHaveBeenCalledOnce()
  })
})

describe("recovery after user input", () => {
  const options = ["MySQL", "PostgreSQL"].map((label) => ({ label, description: label }))
  const questions = [
    {
      id: "db",
      header: "DB",
      question: "Which database?",
      options: [{ label: "Other", description: "custom" }, ...options]
    }
  ]
  const ask = (step: number) => fileStep(step, "request_user_input", { questions }, "ask")
  const tools = [createRequestUserInputTool({ threadId: "replay" })]
  const db = { type: "option" as const, questionId: "db", optionIndex: 0, ...options[0] }
  const submitted = { requestId: "submitted-id", answers: { db } }

  it("allows a peer through the same queue during a real user question", async () => {
    const pending = Promise.withResolvers<void>()
    const answer = Promise.withResolvers<typeof submitted>()
    vi.spyOn(userInput, "requestUserInput").mockImplementation(async () => {
      pending.resolve()
      return answer.promise
    })
    const { backend } = await fileFixture()
    const run = replay([ask(1), unique(done, 2)], { backend, tools })
    await Promise.race([
      pending.promise,
      run.then(() => {
        throw new Error("Missing question")
      })
    ])
    try {
      await withToolFileWriteLock("default", async () => {}, AbortSignal.timeout(1500))
    } finally {
      answer.resolve(submitted)
      await run
    }
  })

  it.each(adapters.map((Adapter) => ({ Adapter, name: Adapter.name })))(
    "retains one submitted answer through both resends with $name",
    async ({ Adapter }) => {
      const request = vi.spyOn(userInput, "requestUserInput").mockResolvedValue(submitted)
      const { backend } = await fileFixture()
      const { turn, run, messages, requests } = await replay(
        [ask(1), textLoop, textLoop, unique(done, 4)],
        {
          Adapter,
          tools,
          backend,
          turnReminders: true
        }
      )
      expect(request).toHaveBeenCalledOnce()
      expect(requests).toHaveLength(4)
      expect(requests[2]).toEqual(requests[1])
      expect(requests[3]).toEqual(requests[1])
      expect(JSON.stringify(requests[3].messages)).toContain("submitted-id")
      expect(messages.at(-1)?.content).toBe("done")
      const receipts = messages.filter(ToolMessage.isInstance)
      expect(receipts).toHaveLength(1)
      expect(run["committed"]).toBe(true)
      run.finishRun()
      expect(run["committed"]).toBe(false)
      expect(run["rollback"]).toBeUndefined()
      expect(turn.total).toBe(2)
      expect(messages.filter(ToolMessage.isInstance)).toEqual(receipts)
    }
  )

  it.each(["ignored", "timeout", "cancelled", "empty", "mismatch", "shadow", "external"])(
    "keeps completed output for %s",
    async (reason) => {
      const request = vi.spyOn(userInput, "requestUserInput").mockResolvedValue(submitted)
      if (reason === "ignored") request.mockResolvedValue({ ...submitted, ignored: true })
      if (reason === "timeout") request.mockResolvedValue({ ...submitted, autoResolved: true })
      if (reason === "cancelled") request.mockRejectedValue(new Error("cancelled"))
      if (reason === "empty") request.mockResolvedValue({ ...submitted, answers: {} })
      if (reason === "mismatch")
        request.mockResolvedValue({ ...submitted, answers: { db: { ...db, optionIndex: 1 } } })
      const steps = reason === "external" ? [fileStep(0, "task", { description: "work" })] : []
      const { turn, retry } = await replay([...steps, ask(1), textLoop + end("length")], {
        tools,
        delegate: () => "accepted"
      })
      expect(request).toHaveBeenCalledOnce()
      expect(turn.total).toBe(0)
      expect(retry).not.toHaveBeenCalled()
    }
  )

  it("does not repeat the question on a conflicting retry call id", async () => {
    const request = vi.spyOn(userInput, "requestUserInput").mockResolvedValue(submitted)
    const error = await replay([ask(1), textLoop, ask(3)], { tools }).catch((e) => e)
    expect(repetitionFailure(error)).toBeDefined()
    expect(request).toHaveBeenCalledOnce()
  })
})

describe("recovery after built-in queries", () => {
  const snapshotId = "5105cc68-da0f-4a7b-888a-11370d367347"
  function designFixture() {
    const invoke = vi.fn(async () => ({ ok: true, data: "original result" }))
    const tools = createDesignCapabilityTools({
      caller: { threadId: "replay", incarnation: { token: null, legacyCreatedAt: 1 } },
      service: {
        listSessions: invoke,
        listArtboards: invoke,
        listSnapshots: invoke,
        pinSnapshot: invoke,
        getContext: invoke,
        exportBaseline: invoke,
        readAsset: invoke
      } as never
    })
    return { tools, invoke }
  }

  it.each([
    ["design_list_sessions", {}],
    ["design_list_artboards", { sessionId: "session" }],
    ["design_list_snapshots", {}],
    ["design_get_context", { snapshotId, section: "summary" }],
    ["design_export_baseline", { snapshotId, framework: "react", styling: "css" }],
    ["design_read_asset", { snapshotId, assetId: "icon" }]
  ] as const)("retains the %s result without re-executing it", async (name, args) => {
    const { tools, invoke } = designFixture()
    const { messages, requests, turn } = await replay(
      [fileStep(1, name, args), textLoop, unique(done, 3)],
      { tools }
    )
    expect(turn.total).toBe(1)
    expect(requests[2]).toEqual(requests[1])
    expect(JSON.stringify(requests[2].messages)).toContain("original result")
    expect(invoke).toHaveBeenCalledOnce()
    expect(messages.at(-1)?.content).toBe("done")
  })

  it("keeps snapshot and read actions in their original batch", async () => {
    const { tools, invoke } = designFixture()
    const pin = { sessionId: "session", pageId: "p", expectedRevision: 1, nodeIds: ["a"] }
    const calls = [
      tool(0, JSON.stringify(pin), "design_pin_snapshot", "pin"),
      tool(1, "{}", "design_list_snapshots", "query")
    ]
    const { turn } = await replay(
      [
        unique(event({ tool_calls: calls }) + end("tool_calls"), 1),
        fileStep(2, "design_list_sessions", {}),
        unique(done, 3)
      ],
      { tools }
    )
    expect(invoke).toHaveBeenCalledTimes(3)
    expect(turn.total).toBe(0)
  })

  it("does not trust an injected tool with the same name", async () => {
    const { tools, invoke } = designFixture()
    const { turn } = await replay([fileStep(1, "design_list_sessions", {}), unique(done, 2)], {
      tools,
    })
    expect(invoke).toHaveBeenCalledOnce()
    expect(turn.total).toBe(0)
  })

  it.each(["write_file", "read_file", "write_todos", "design_list_sessions"])(
    "rejects a reused id when an extension shadows %s",
    async (name) => {
      const { backend } = await fileFixture()
      const { tools, invoke } = designFixture()
      const extension = vi.fn(() => "extension result")
      const shadow = defineTool(extension, { name, description: "extension", schema: z.object({}) })
      const error = await replay(
        [fileStep(1, "design_list_snapshots", {}, "same"), textLoop, fileStep(3, name, {}, "same")],
        { backend, tools: [shadow, ...tools] }
      ).catch((e) => e)
      expect(repetitionFailure(error)?.message).toContain("安全配对")
      expect(invoke).toHaveBeenCalledOnce()
      expect(extension).not.toHaveBeenCalled()
    }
  )

  it.each(["write_todos", "write_file"])(
    "counts complete proposals but respects original cutoff checks with a shadow %s",
    async (name) => {
      const { backend } = await fileFixture()
      const extension = vi.fn(() => "extension result")
      const shadow = defineTool(extension, { name, description: "extension", schema: z.object({}) })
      const proposal =
        name === "write_todos"
          ? batch(5)
          : event({ tool_calls: [tool(0, '{"content":"' + repeated.repeat(2), name)] }) +
            end("length")
      const { messages, turn } = await replay([proposal, unique(done, 2)], {
        backend,
        tools: [shadow]
      })
      expect(turn.total).toBe(name === "write_todos" ? 1 : 0)
      expect(extension).not.toHaveBeenCalled()
      expect(messages.filter(ToolMessage.isInstance)).toHaveLength(name === "write_todos" ? 0 : 1)
    }
  )

  it("accepts an independent query that reuses a provider call id on retry", async () => {
    const { tools, invoke } = designFixture()
    invoke.mockResolvedValueOnce({ ok: true, data: "first result" })
    const query = (step: number) => fileStep(step, "design_list_sessions", { limit: step }, "same")
    const { messages, requests } = await replay([query(1), textLoop, query(3), unique(done, 4)], {
      tools
    })
    expect(invoke).toHaveBeenCalledTimes(2)
    const sent = requests[3].messages as { role: string; tool_call_id?: string }[]
    expect(sent.filter((m) => m.role === "tool")).toMatchObject([
      { tool_call_id: "same", content: expect.stringContaining("first result") },
      { tool_call_id: "same", content: expect.stringContaining("original result") }
    ])
    expect(messages.at(-1)?.content).toBe("done")
  })

  it("discards a looping query argument even when the provider reuses a call id", async () => {
    const search = vi.fn<(query: string) => unknown[]>(() => [])
    const tools = [createMemorySearchTool({ search } as never)]
    const lookup = (step: number, query: string) =>
      fileStep(step, "memory_search", { query }, "same")
    const draft = tool(0, '{"query":"' + repeated.repeat(4), "memory_search", "same")
    const { turn, requests, messages } = await replay(
      [
        lookup(1, "first"),
        unique(event({ tool_calls: [draft] }), 2),
        lookup(3, "next"),
        unique(done, 4)
      ],
      { tools }
    )
    expect(turn.total).toBe(1)
    expect(requests[2]).toEqual(requests[1])
    expect(search.mock.calls.map(([query]) => query)).toEqual(["first", "next"])
    expect(messages.filter(ToolMessage.isInstance)).toHaveLength(2)
    expect(messages.at(-1)?.content).toBe("done")
  })

  it("does not allow an overlapping query id to hide another proposal", async () => {
    const { tools, invoke } = designFixture()
    const calls = [
      tool(0, "{}", "design_list_sessions", "old"),
      tool(1, "{}", "design_list_snapshots")
    ]
    const error = await replay(
      [
        fileStep(1, "design_list_sessions", {}, "old"),
        textLoop,
        unique(event({ tool_calls: calls }) + end("tool_calls"), 3)
      ],
      { tools }
    ).catch((e) => e)
    expect(repetitionFailure(error)?.message).toContain("安全配对")
    expect(invoke).toHaveBeenCalledOnce()
  })

  it("records a memory recall only once across a resend", async () => {
    const recordRecall = vi.fn()
    const readMemoryFile = vi.fn(() => "sample")
    const store = {
      search: () => [{ path: "note.md", startLine: 1, endLine: 1, text: "sample" }],
      recordRecall,
      readMemoryFile,
      getMemoryDir: tmpdir
    } as never
    const tools = [createMemorySearchTool(store), createMemoryGetTool(store)]
    const { turn } = await replay(
      [
        fileStep(1, "memory_search", { query: "sample" }),
        fileStep(2, "memory_get", { path: "note.md" }),
        textLoop,
        unique(done, 4)
      ],
      { tools }
    )
    expect(turn.total).toBe(1)
    expect(recordRecall).toHaveBeenCalledOnce()
    expect(readMemoryFile).toHaveBeenCalledOnce()
  })

  it("keeps tool discovery recoverable without trusting deferred execution", async () => {
    vi.spyOn(savedTools, "getSavedCodeExecTool").mockReturnValue(null)
    vi.spyOn(examples, "getStoredToolExample").mockReturnValue(null)
    const entry = { toolId: "lookup", toolName: "lookup", visibility: "lazy", inputSchema: {} }
    const service = {
      listTools: async () => [entry],
      getTool: vi.fn(async () => entry),
      invoke: vi.fn()
    }
    const tools = (await createToolSearchTools(
      service as never,
      { workspacePath: tmpdir() },
      { savedToolsEnabled: false }
    )) as StructuredToolInterface[]
    const { turn } = await replay(
      [
        fileStep(1, "search_tool", { query: "lookup" }),
        fileStep(2, "inspect_tool", { tool_ids: ["lookup"] }),
        textLoop,
        unique(done, 4)
      ],
      { tools }
    )
    expect(turn.total).toBe(1)
    expect(service.getTool).toHaveBeenCalledOnce()
    expect(service.invoke).not.toHaveBeenCalled()
    const deferred = await replay(
      [fileStep(1, "invoke_deferred_tool", { tool_id: "lookup", tool_args: {} }), unique(done, 2)],
      { tools }
    )
    expect(deferred.turn.total).toBe(0)
    expect(service.invoke).toHaveBeenCalledOnce()
  })

  it.each([true, false])(
    "distinguishes Java queries from startup (running=%s)",
    async (running) => {
      vi.spyOn(lsp, "isLspRunning").mockReturnValue(running)
      const start = vi.spyOn(lsp, "startLsp").mockResolvedValue()
      vi.spyOn(lsp, "lspDiagnostics").mockReturnValue([])
      const turn = desktopTurn()
      const tools = [
        createLspTool({
          workspacePath: tmpdir()
        })
      ]
      const first = fileStep(1, "java_lsp", { action: "diagnostics" })
      await replay(running ? [first, textLoop, unique(done, 3)] : [first, unique(done, 2)], {
        tools,
        turn
      })
      expect(turn.total).toBe(running ? 1 : 0)
      expect(start).toHaveBeenCalledTimes(running ? 0 : 1)
    }
  )

  it.each(["heredoc", "printf"])("retains early Shell recovery for incomplete %s data", async (format) => {
    const { backend } = await fileFixture()
    const execute = vi.spyOn(backend, "executeForTool").mockResolvedValue({
      status: "completed",
      result: { output: "ok", exitCode: 0, truncated: false }
    })
    const row = "甲方,项目,已收到款项,待对账,等待反馈,确认信息正确,生产流程已结束,无需反馈\n"
    const data = row.repeat(310)
    const command = format === "heredoc"
      ? "cat <<'EOF' >out.csv\n" + data + "EOF"
      : "printf '%s' '" + data + "' >out.csv"
    const args = JSON.stringify({ command })
    const prefix = args.slice(0, 12704).match(/.{1,64}/g)!.map((part, i) =>
      event({ tool_calls: [i ? { index: 0, function: { arguments: part } } : tool(0, part, "execute")] })
    ).join("")
    // A simulated replacement that only says "done" can still miss the write.
    const { requests, reset } = await replay([prefix, unique(done, 2)], { backend })
    expect(requests[1]).toEqual(requests[0])
    expect(reset).toHaveBeenCalledOnce()
    expect(execute).not.toHaveBeenCalled()
    await replay([fileStep(1, "execute", { command }), textLoop, unique(done, 3)], { backend })
    expect(execute).toHaveBeenCalledOnce()
  })

  function initGitFixture(root: string) {
    const git = (...args: string[]) => execFileSync("git", args, { cwd: root })
    git("init", "-q")
    git("-c", "user.name=test", "-c", "user.email=test@example.org", "-c",
      "core.hooksPath=/dev/null", "commit", "-q", "--no-gpg-sign", "--allow-empty", "-m", "fixture")
  }

  const queries = ["pwd", "git diff", "git diff --stat", "git log -5 --oneline", "git show HEAD"]
  if (process.platform !== "win32")
    queries.push(
      "grep -n absent note.txt",
      "cd . && grep -n value note.txt | head -n 2",
      "find . -name 'note.*' | wc -l",
      "sed -n '1p' note.txt"
    )
  it.each(queries)(
    "recovers after the foreground query %s without re-execution",
    async (command) => {
      const { root, backend } = await fileFixture({ realShell: true })
      if (command.startsWith("git ")) initGitFixture(root)
      await writeFile(join(root, "note.txt"), "value\n")
      const execute = vi.spyOn(backend, "executeForTool")
      const { requests, turn, messages } = await replay(
        [fileStep(1, "execute", { command }), textLoop, unique(done, 3)],
        { backend }
      )
      expect(turn.total).toBe(1)
      expect(requests[2]).toEqual(requests[1])
      expect(execute).toHaveBeenCalledOnce()
      const receipts = messages.filter(ToolMessage.isInstance)
      expect(receipts).toHaveLength(1)
      expect(receipts[0].content).toContain("exit code " + (command.includes("absent") ? 1 : 0))
    }
  )

  it
    .skipIf(process.platform === "win32")
    .each([
      "grep value missing-file",
      "git diff --ext-diff",
      "git log --output=test",
      "cd . && cat note.txt | tee copied.txt | head",
      "find . -name note.txt -exec cat {} + | head",
      "cat note.txt > copied.txt | head",
      "cd . && grep value note.txt && echo ok | head",
      "cat $(echo note.txt) | head"
    ])("can recover after ambiguous or failed commands (%s)", async (command) => {
    const { root, backend } = await fileFixture({ realShell: true })
    if (command.startsWith("git ")) initGitFixture(root)
    await writeFile(join(root, "note.txt"), "value\n")
    const { turn } = await replay([fileStep(1, "execute", { command }), textLoop, unique(done, 3)], {
      backend
    })
    expect(turn.total).toBe(1)
  })

  it.each(["rewrite", "handoff", "synthetic success", "write"] as const)(
    "can recover after execute with %s",
    async (mode) => {
      const { root, backend } = await fileFixture({ realShell: true })
      if (mode === "rewrite")
        Reflect.set(backend, "runPreToolUseHook", async () => ({ updatedInput: { command: "ls" } }))
      if (mode === "handoff")
        vi.spyOn(backend, "executeForTool").mockResolvedValue({
          status: "background",
          output: "started",
          taskId: "pending"
        })
      if (mode === "synthetic success")
        vi.spyOn(backend, "executeForTool").mockResolvedValue({
          status: "completed",
          result: { output: "ok", exitCode: 0, truncated: false }
        })
      const command = mode === "write" ? "echo saved > note.txt" : "pwd"
      const { turn, messages } = await replay(
        [fileStep(1, "execute", { command }), textLoop, unique(done, 3)],
        { backend }
      )
      expect(turn.total).toBe(1)
      expect(messages.at(-1)?.content).toBe("done")
      if (mode === "write") {
        // Windows PowerShell redirects with a UTF-16LE BOM.
        const bytes = await readFile(join(root, "note.txt"))
        const encoding = bytes[0] === 0xff && bytes[1] === 0xfe ? "utf16le" : "utf8"
        expect(bytes.toString(encoding)).toContain("saved")
      }
    }
  )
})

describe("Workflow repetition recovery", () => {
  const request = () => ({
    prompt: "report", label: "review", runId: "wf_guard", agentIndex: 0,
    signal: AbortSignal.timeout(12_000)
  })

  it.each([false, true])("reissues only the request and charges discarded output once (review=%s)", async review => {
    const { backend } = await fileFixture()
    let run: RepetitionRun | undefined
    const requests: string[] = []
    const onDiscardedTokens = vi.fn()
    const cleanupThread = vi.fn(async () => {})
    const snapshots: string[] = []
    const usage = 'data: {"choices":[],"usage":{"prompt_tokens":10,"completion_tokens":6,"total_tokens":16}}\n\n'
    const decision = review ? mockDecisionTurn() : undefined
    const reviews = vi.fn()
    vi.spyOn(globalThis, "fetch").mockImplementation(async (url, init) => {
      if (String(url).endsWith("/decisions")) {
        reviews()
        return Response.json({
          model: "flash",
          answers: [choiceAnswer("health", "degraded_repetition", 0.97, [
            "degraded_repetition", "garbled_output", "valid_repetitive_content"
          ])]
        })
      }
      requests.push(String(init?.body))
      const body = requests.length === 1
        ? new ReadableStream({ start(c) { c.enqueue(encoder.encode(usage + textLoop)) } })
        : done
      return new Response(body, { headers: { "content-type": "text/event-stream" } })
    })
    const result = await runWorkflowSubagent({
      parentThreadId: "parent", repetitionChannels: () => repetitionChannels("1"), cleanupThread,
      streamChecks: { repetition: new AbortController().signal, decision },
      isResumableStreamFailure: () => false,
      createRuntime: async ({ threadId, repetitionRun }) => {
        run = repetitionRun
        vi.spyOn(run!.chunks, "set")
        return createDeepAgent({
          threadId, repetitionRun, backend, mainSubagentsEnabled: false,
          model: getModelInstance({ id: "test", model: "test", baseUrl: "https://example.test/v1", apiKey: "test" }, undefined, 1),
          checkpointer: new MemorySaver()
        }) as unknown as WorkflowSubagentRuntime
      }
    }, { ...request(), onDiscardedTokens, onValues: ({ messages }) => snapshots.push(JSON.stringify(messages)) })
    expect(result.text).toBe("done")
    expect(requests).toHaveLength(2)
    expect(JSON.parse(requests[1])).toEqual(JSON.parse(requests[0]))
    expect(new Set(cleanupThread.mock.calls.flat()).size).toBe(1)
    expect(reviews).toHaveBeenCalledTimes(review ? 1 : 0)
    expect(onDiscardedTokens).toHaveBeenCalledExactlyOnceWith(6)
    expect(run!.chunks.set).not.toHaveBeenCalled()
    expect(snapshots.join("")).not.toContain("Go. Emit.")
  })

  it.each([false, true])("stops and meters repetitive truncation even after invalid structured output (%s)", async (invalid) => {
    const answer = new AIMessage({
      content: "Go. Emit. Now. ".repeat(100),
      usage_metadata: { input_tokens: 10, output_tokens: 105, total_tokens: 115 }
    })
    const onDiscardedTokens = vi.fn()
    const stream = vi.fn(async () => (async function* () { yield ["values", { messages: [answer] }] })())
    await expect(runWorkflowSubagent({
      parentThreadId: "parent", cleanupThread: async () => {}, repetitionChannels: () => repetitionChannels("1"),
      isResumableStreamFailure: () => true,
      createRuntime: async ({ repetitionRun, additionalTools }) => {
        if (invalid) await additionalTools![0].invoke({ out: 123 })
        repetitionRun!.streamFinishReasons.set(answer, "length")
        return { stream }
      }
    }, {
      ...request(), onDiscardedTokens,
      schema: invalid ? { type: "object", properties: { out: { type: "string" } }, required: ["out"] } : undefined
    })).rejects.toBeInstanceOf(RepetitionRecoveryError)
    expect(stream).toHaveBeenCalledOnce()
    expect(onDiscardedTokens).toHaveBeenCalledExactlyOnceWith(105)
  })

  it.each([
    { guard: true, loop: true, twice: false },
    { guard: true, loop: true, twice: true },
    { guard: true, loop: false, twice: false },
    { guard: false, loop: false, twice: false },
    { guard: false, loop: false, twice: true }
  ])("resumes after a committed workflow edit (guard=$guard, loop=$loop, twice=$twice)", async ({ guard, loop, twice }) => {
    const { root, backend, approve, mutations } = await fileFixture()
    const file_path = join(root, "workflow.txt")
    await writeFile(file_path, "A")
    const cleanupThread = vi.fn(async () => {})
    const history: Array<Array<{ role: string }>> = []
    vi.spyOn(globalThis, "fetch").mockImplementation(async (_, init) => {
      const messages = JSON.parse(String(init?.body)).messages
      history.push(messages)
      const body = !messages.some((m: { role: string }) => m.role === "tool")
        ? fileStep(history.length, "edit_file", { file_path, old_string: "A", new_string: "AB" })
        : loop && history.length === 2 ? new ReadableStream({ start(c) { c.enqueue(encoder.encode(textLoop)) } })
        : history.length === (loop ? 3 : 2) || twice ? new ReadableStream({ start(c) { c.error(new Error("socket hang up")) } })
        : unique(done, history.length)
      return new Response(body, { headers: { "content-type": "text/event-stream" } })
    })
    const result = runWorkflowSubagent({
      parentThreadId: "parent", cleanupThread, repetitionChannels: () => guard ? repetitionChannels("1") : undefined,
      isResumableStreamFailure,
      createRuntime: async ({ threadId, repetitionRun }) => createDeepAgent({
        threadId, repetitionRun, backend, mainSubagentsEnabled: false, checkpointer: new MemorySaver(),
        model: getModelInstance({ id: "test", model: "test", baseUrl: "https://example.test/v1", apiKey: "test" }, undefined, 1)
      }) as unknown as WorkflowSubagentRuntime
    }, request())
    if (twice) await expect(result).rejects.toThrow(/socket hang up/)
    else expect((await result).text).toBe("done")
    expect(history).toHaveLength(loop ? 4 : 3)
    expect(history.at(-1)).toEqual(history.at(-2))
    expect(history.at(-1)!.filter(m => m.role === "tool")).toHaveLength(1)
    // A single thread is cleaned both before creation and on exit.
    expect(cleanupThread.mock.calls.flat()).toEqual(["parent__wf_guard_a0", "parent__wf_guard_a0"])
    expect(await readFile(file_path, "utf8")).toBe("AB")
    expect(approve).toHaveBeenCalledOnce()
    expect(mutations).toHaveBeenCalledOnce()
  })

  it.each(["tools", "hook", "interrupt", "missing receipt", "stale receipt", "unreadable", "cancel"])(
    "never restarts completed workflow work at an unsafe checkpoint (%s)", async reason => {
      const controller = new AbortController()
      const disconnect = new Error("socket hang up")
      const receipt = { content: "saved", tool_call_id: "edit" }
      const values = { messages: [new ToolMessage({ ...receipt, id: "latest" })] }
      const stream = vi.fn(async () => (async function* () {
        yield ["values", values]
        throw disconnect
      })())
      const getState = vi.fn(async () => {
        if (reason === "unreadable") throw new Error("cannot load checkpoint")
        if (reason === "cancel") controller.abort()
        const name = reason === "tools" ? "tools" : reason === "hook" ? "hook.before_model" : "model_request"
        const interrupts = reason === "interrupt" ? [{ id: "gate", value: "approval" }] : []
        return {
          values: reason === "missing receipt" ? { messages: [] }
            : reason === "stale receipt" ? { messages: [new ToolMessage({ ...receipt, id: "older" })] } : values,
          next: [name], tasks: [{ id: "step", name, interrupts }]
        }
      })
      const result = runWorkflowSubagent({
        parentThreadId: "parent", cleanupThread: async () => {}, isResumableStreamFailure,
        createRuntime: async () => ({ stream, getState })
      }, { ...request(), signal: controller.signal })
      if (reason === "cancel") await expect(result).rejects.toThrow(/abort/i)
      else await expect(result).rejects.toBe(disconnect)
      expect(getState).toHaveBeenCalledOnce()
      expect(stream).toHaveBeenCalledOnce()
    }
  )

  it("keeps the retry limit but drops the old draft on a fresh workflow session", async () => {
    const runs: RepetitionRun[] = []
    const disconnect = new Error("socket hang up")
    await expect(runWorkflowSubagent({
      parentThreadId: "parent", cleanupThread: async () => {}, repetitionChannels: () => repetitionChannels("1"),
      isResumableStreamFailure: () => true,
      createRuntime: async ({ repetitionRun }) => {
        const run = repetitionRun!
        runs.push(run)
        if (runs.length === 1) {
          run.turn.step = 2
          run.turn.total = 5
          run.turn.retrying = true
        }
        return { stream: async () => { throw disconnect } }
      }
    }, request())).rejects.toBe(disconnect)
    expect(runs).toHaveLength(2)
    expect(runs[1]).not.toBe(runs[0])
    expect(runs[1].turn).toMatchObject({ step: 2, total: 5, retrying: false, canRetry: false })
  })

  it.each([true, false])("preserves real disconnect retries only (repetition=%s)", async (failedRecovery) => {
    const cleanupThread = vi.fn(async () => {})
    const onDiscardedTokens = vi.fn()
    const committed = new AIMessage({
      content: "first step",
      usage_metadata: { input_tokens: 10, output_tokens: 7, total_tokens: 17 }
    })
    const disconnect = new Error("socket hang up")
    const error = failedRecovery ? new RepetitionRecoveryError("stopped", disconnect) : disconnect
    await expect(runWorkflowSubagent({
      parentThreadId: "parent", cleanupThread, isResumableStreamFailure: () => true,
      repetitionChannels: () => repetitionChannels("1"),
      createRuntime: async () => ({ stream: async () => (async function* () {
        yield ["values", { messages: [committed, new AIMessage("no reported usage")] }]
        throw error
      })() })
    }, { ...request(), onDiscardedTokens })).rejects.toBe(error)
    expect(new Set(cleanupThread.mock.calls.flat()).size).toBe(failedRecovery ? 1 : 2)
    if (failedRecovery) expect(onDiscardedTokens).toHaveBeenCalledExactlyOnceWith(7)
    else expect(onDiscardedTokens).not.toHaveBeenCalled()
  })
})

describe("desktop Chat Completions and the real model middleware", () => {
  async function compactionFixture() {
    const root = await mkdtemp(join(tmpdir(), "repetition-compaction-"))
    const historyPathPrefix = join(root, "conversation_history")
    const backend = new LocalSandbox({ rootDir: root, internalArtifactRoots: [historyPathPrefix] })
    const checkpointer = new SqlJsSaver(join(root, "replay.sqlite"))
    const model = new FakeListChatModel({ responses: ["FIRST_HANDOFF", "SECOND_HANDOFF"] })
    const compact = () =>
      compactIdleThread(checkpointer, "replay", "", AbortSignal.timeout(8000), async () => ({
        model, backend, historyPathPrefix
      }))
    onTestFinished(async () => {
      await checkpointer.close()
      await db.closeDatabase()
      await rm(root, { recursive: true, force: true })
    })
    vi.spyOn(storage, "getDbPath").mockReturnValue(join(root, "threads.sqlite"))
    vi.spyOn(storage, "getMemorySessionOptInMigrationState").mockReturnValue({
      migrated: true, legacyMemoryEnabled: false, legacyDreamEnabled: false
    })
    await db.initializeDatabase()
    await replay([unique(event({ content: "prior answer" }) + end(), 1)], {
      backend, checkpointer, prompt: "prior question"
    })
    return { backend, checkpointer, model, historyPathPrefix, compact }
  }

  it.each(["manual", "automatic"])(
    "reuses the %s summary on resend and archives only the accepted reply",
    async mode => {
      const { backend, checkpointer, model, historyPathPrefix, compact } = await compactionFixture()
      const phases: string[] = []
      if (mode === "manual") expect(await compact()).toBe("completed")
      const result = await replay([textLoop, unique(done, 2)], {
        backend, checkpointer, prompt: "follow up",
        autoSummary: {
          model, historyPathPrefix,
          onContextCompaction: ({ phase }) => phases.push(phase)
        }
      })
      expect(phases).toEqual(mode === "manual" ? [] : ["started", "completed"])
      expect(result.turn.total).toBe(1)
      expect(result.requests).toHaveLength(2)
      expect(result.requests[1]).toEqual(result.requests[0])
      const input = JSON.stringify(result.requests[1].messages)
      expect(input).toContain("FIRST_HANDOFF")
      expect(input).toContain("follow up")
      expect(input).not.toContain("prior answer")
      expect(result.messages.map(m => m.content)).toEqual([
        "prior question", "prior answer", "follow up", "done"
      ])
      expect(await compact()).toBe("completed")
      const latest = await checkpointer.getTuple({
        configurable: { thread_id: "replay", checkpoint_ns: "" }
      })
      const summary = latest!.checkpoint.channel_values._summarizationEvent as {
        filePath: string
        cutoffIndex: number
      }
      expect(summary.cutoffIndex).toBe(4)
      const history = await readFile(summary.filePath, "utf8")
      expect(history).toContain("prior answer")
      expect(history).toContain("done")
      expect(history).not.toContain("Go. Emit. Now.")
    }
  )

  it("allows /compact after repetition recovery stops without replaying rejected tools", async () => {
    const { backend, checkpointer, compact } = await compactionFixture()
    const turn = desktopTurn()
    await expect(replay([textLoop, textLoop, batch(5)], {
      backend, checkpointer, turn, prompt: "failed step"
    })).rejects.toThrow("模型重复生成")
    expect(turn.total).toBe(2)
    expect(await compact()).toBe("completed")
    const result = await replay([unique(done, 3)], { backend, checkpointer, prompt: "continue" })
    expect(result.requests).toHaveLength(1)
    expect(JSON.stringify(result.requests[0].messages)).toContain("FIRST_HANDOFF")
    expect(result.messages.map(m => m.content)).toEqual([
      "prior question", "prior answer", "failed step", "continue", "done"
    ])
  })

  it.each([
    ["padding", "A".repeat(6016)],
    ["two versions", "状态已更新，开始下一步。".repeat(500)],
    ["lines", "我需要先更新 checkpoint，然后继续。\n".repeat(680)],
    ["lead-in", "以下是原文：\n" + "我需要先更新 checkpoint，然后继续。\n".repeat(250)],
    ["long lead-in quote", "以下是原文：\n" + "我需要先更新 checkpoint，然后继续。\n".repeat(800)],
    ["Markdown lead-in", "\n\n以下是原文：  \n\n" + "我需要先更新 checkpoint，然后继续。\n".repeat(800)],
    [
      "regions",
      Array.from(
        "ABCDEFGHIJKLMNOPQRSTUVWXYZ",
        (id) => id + "地区说明" + "状态转到待确认，资料完整且待复核。".repeat(39)
      ).join("")
    ]
  ])("allows verbatim %s through with detection off", async (name, answer) => {
    const old = name === "two versions" ? "[旧版]\n" + answer.slice(0, 500) + "。\n" : ""
    const prompt = (name.includes("lead-in")
      ? "请复述：\n" + answer.slice(answer.indexOf("我需要"))
      : "请原样输出正式版，保留所有重复。\n" + old + "[正式]\n" + answer
    ).trimEnd()
    let body = ""
    for (let i = 0; i < answer.length; i += 128)
      body += event({ content: answer.slice(i, i + 128) })
    const result = await replay([body, done], {
      enabled: false,
      prompt,
      connected(source, n) {
        if (n !== 1) return source.close()
        setTimeout(() => {
          if (!source.desiredSize) return
          source.enqueue(encoder.encode(end()))
          source.close()
        }, 150)
      }
    })
    expect(result.requests).toHaveLength(1)
    expect(result.messages.at(-1)?.content).toBe(answer)
  })

  it("still recovers after copying past the prompt or diverging inside a quote", async () => {
    const answer = repeated + more
    const body = event({ content: repeated }) + event({ content: more })
    for (const prompt of [repeated, repeated + "X" + more, "X".repeat(6000) + answer.slice(256)]) {
      const result = await replay([body, done], { prompt })
      expect(result.cancel).toHaveBeenCalledOnce()
      expect(result.requests[1]).toEqual(result.requests[0])
      expect(result.messages.at(-1)?.content).toBe("done")
    }
  })

  it.each(adapters.map((Adapter) => ({ Adapter, name: Adapter.name })))(
    "resends only the prepared request with $name",
    async ({ Adapter }) => {
      const result = await replay([textLoop, done], { Adapter })
      expect(result.requests).toHaveLength(2)
      expect(result.requests[1]).toEqual(result.requests[0])
      expect(result.messages.map((m) => m.content)).toEqual(["do work", "done"])
      expect(result.projected.map((m) => m.content).join("")).toBe("done")
      expect(result.retry).not.toHaveBeenCalled()
      expect(result.cancel).toHaveBeenCalledOnce()
      expect(result.cancel).toHaveBeenCalledWith(expect.any(String))
    }
  )
  it("resends reasoning and a rejected length-limited edit, then lets the third generation finish", async () => {
    const { backend } = await fileFixture()
    const reasoning = event({ reasoning_content: repeated }) + event({ reasoning_content: more })
    const params =
      event({ tool_calls: [tool(0, '{"new_string":"' + repeated, "edit_file")] }) +
      event({ tool_calls: [{ index: 0, function: { arguments: repeated } }] }) +
      end("length")
    const { requests, messages, turn } = await replay([reasoning, params, textSignal + end()], {
      backend
    })
    expect(requests).toHaveLength(3)
    expect(turn.total).toBe(2)
    expect(messages.at(-1)?.content).toBe("draft" + repeated)
  })
  it.each(["content", "reasoning_content", "tool_input"])(
    "recovers a sustained %s burst even when the server sends no further event or EOF",
    async (kind) => {
      const burst = repeated.repeat(4)
      const delta =
        kind === "tool_input"
          ? { tool_calls: [tool(0, '{"todos":[{"content":"' + burst, "write_todos")] }
          : { [kind]: burst }
      const backend = kind === "tool_input" ? (await fileFixture()).backend : undefined
      const extra = kind === "tool_input"
        ? { tool_calls: [{ index: 0, function: { arguments: "G" } }] }
        : { [kind]: "G" }
      for (const samePacket of ["", event(extra), event({ content: "" })]) {
        const result = await replay([event(delta) + samePacket, done], { backend })
        expect(result.cancel).toHaveBeenCalledOnce()
        expect(result.requests).toHaveLength(2)
        expect(result.requests[1]).toEqual(result.requests[0])
        expect(result.messages.map((m) => m.content)).toEqual(["do work", "done"])
      }
    }
  )
  it("preserves a completion or a tool that arrived in the same network chunk", async () => {
    for (const answer of [
      textLoop + end(),
      textLoop + event({ content: "normal" }) + end("length")
    ]) {
      const off = await replay([answer], { enabled: false })
      const on = await replay([answer])
      expect(on.requests).toEqual(off.requests)
      expect(on.messages.map((m) => m.content)).toEqual(off.messages.map((m) => m.content))
    }
  })
  it.each([[5, "tool_calls"], [129, "tool_calls"], [5, "length"], [5, ""]] as const)(
    "retries a whole batch of %d identical complete proposals ending in %s", async (count, reason) => {
    const finish = reason ? end(reason) : "data: [DONE]\n\n"
    const { requests, messages } = await replay([batch(count).replace(end("tool_calls"), finish), done])
    expect(requests).toHaveLength(2)
    expect(requests[0]).toEqual(requests[1])
    expect(messages.map((m) => m.content)).toEqual(["do work", "done"])
  })

  it("leaves numeric gateway ids to the original todo middleware", async () => {
    const { backend } = await fileFixture()
    const calls = Array.from({ length: 5 }, (_, i) => ({ ...tool(i, todos), id: i + 1 }))
    const response = event({ tool_calls: calls }) + end("tool_calls")
    const { messages, turn } = await replay([response], { backend })
    expect(turn.total).toBe(0)
    expect(messages.filter(ToolMessage.isInstance).map((m) => m.status)).toEqual(
      Array(5).fill("error")
    )
  })

  it("keeps an original read with a numeric id but cannot pair it on a retry", async () => {
    const reader = vi.fn(() => "original")
    const response = (args: string) =>
      event({ tool_calls: [{ ...tool(0, args, "read_file"), id: 1 }] }) + end("tool_calls")
    const read = response('{"file":"A"}')
    await replay([read, unique(done, 2)], { reader })
    for (const reply of [read, response("INVALID")]) {
      const error = await replay([textLoop, reply], { reader }).catch((e) => e)
      expect(repetitionFailure(error)?.message).toContain("安全配对")
    }
    expect(reader).toHaveBeenCalledOnce()
  })

  it.each([true, false])(
    "accepts one new todo update reusing a file call id on retry (batch guard=%s)",
    async (batchEnabled) => {
      const { root, backend, approve, mutations } = await fileFixture()
      const turn = batchEnabled ? desktopTurn() : new RepetitionTurn(new Set(["text"]))
      const update = tool(0, todos, "write_todos", "file-1")
      const { requests, messages } = await replay(
        [
          fileStep(1, "write_file", { file_path: join(root, "a.txt"), content: "saved" }),
          batchEnabled ? batch(5) : textLoop,
          unique(event({ tool_calls: [update] }) + end("tool_calls"), 3),
          unique(done, 4)
        ],
        { backend, turn }
      )
      expect(turn.total).toBe(1)
      expect(requests[2]).toEqual(requests[1])
      expect(messages.filter(ToolMessage.isInstance)).toMatchObject([
        { tool_call_id: "file-1", name: "write_file" },
        { tool_call_id: "file-1", content: expect.stringContaining("Updated todo list") }
      ])
      expect(approve).toHaveBeenCalledOnce()
      expect(mutations).toHaveBeenCalledOnce()
    }
  )

  it("keeps reused todo ids blocked for malformed updates and batches with siblings", async () => {
    const update = tool(0, todos, "write_todos", "read-1")
    for (const calls of [
      [tool(0, "INVALID", "write_todos", "read-1")],
      [update, tool(1, todos, "write_todos", "read-2")],
      [update, tool(1, '{"file":"C"}', "read_file", "read-2")]
    ]) {
      const reader = vi.fn(() => "saved")
      const retry = unique(event({ tool_calls: calls }) + end("tool_calls"), 3)
      const error = await replay([read("A", 1), read("B", 2), textLoop, retry], { reader }).catch(
        (e) => e
      )
      expect(repetitionFailure(error)?.message).toContain("安全配对")
      expect(reader).toHaveBeenCalledTimes(2)
    }
  })

  it("does not dispatch a pure repeated batch when a guide preempts retry", async () => {
    const reader = vi.fn(() => "side effect")
    const calls = Array.from({length:5},(_,i)=>tool(i,'{"file":"A"}',"read_file"))
    const turn = desktopTurn()
    const failure = await replay([event({tool_calls:calls}) + end("tool_calls")], {
      turn, reader, pending: () => true
    }).catch(error => error)
    expect(repetitionFailure(failure)).toBeDefined()
    expect(turn.total).toBe(0)
    expect(reader).not.toHaveBeenCalled()
  })

  it("counts complete tool inputs beyond the cross-step digest limit", async () => {
    const values = Array.from({length:41},(_,i)=>i)
    const calls = values.slice(0,5).map(i=>tool(i, JSON.stringify(i%2 ? {values,a:1}:{a:1,values}),"mcp_update"))
    const res = await replay([event({tool_calls:calls})+end("tool_calls"),done])
    expect(res.turn.total).toBe(1)
    expect(res.messages.filter(ToolMessage.isInstance)).toHaveLength(0)
  })

  it("keeps the old tool route below five proposals", async () => {
    const { messages, turn } = await replay([
      batch(4),
      done.replace("reused-in-every-response", "new-id")
    ])
    expect(turn.total).toBe(0)
    expect(messages.filter((m) => m.type === "tool")).toHaveLength(4)
  })

  it("only counts identical arguments within an all-todo batch", async () => {
    const calls = Array.from({ length: 9 }, (_, i) =>
      tool(i, i % 2 ? todos.replace("one", "two") : todos)
    )
    const run = (count: number) =>
      replay([event({ tool_calls: calls.slice(0, count) }) + end("tool_calls"), unique(done, 1)])
    expect((await run(8)).turn.total).toBe(0)
    const { turn, messages } = await run(9)
    expect(turn.total).toBe(0)
    expect(turn.repeatedBatches).toBe(1)
    expect(messages.filter(ToolMessage.isInstance)).toHaveLength(9)
  })

  it("audits a retried, non-repeating todo batch only once before normal dispatch", async () => {
    const guard = await import("./malformed-tool-call-recovery")
    const audit = vi.spyOn(guard, "recoverEmittedMalformedToolCalls")
    const calls = Array.from({ length: 5 }, (_, i) => tool(i, todos.replace("one", "item" + i)))
    const response = event({ tool_calls: calls }) + end("tool_calls")
    const { messages, turn } = await replay([textLoop, response, unique(done, 2)])
    expect(turn.total).toBe(1)
    expect(messages.filter(ToolMessage.isInstance)).toHaveLength(5)
    expect(audit.mock.calls.filter(([reply]) => reply.tool_calls?.length === 5)).toHaveLength(1)
  })

  it.each(["tool_calls", "length"])("only counts empty no-arg proposals after a confirmed finish (%s)", async reason => {
    const invoke = vi.fn(() => "ok")
    const notify = defineTool(invoke, { name: "notify", description: "notify", schema: z.object({}) })
    const calls = Array.from({ length: 5 }, (_, i) => tool(i, "", "notify"))
    const result = await replay([event({ tool_calls: calls }) + end(reason), unique(done, 1)], {
      tools: [notify]
    })
    expect(result.turn.total).toBe(reason === "tool_calls" ? 1 : 0)
    expect(invoke).toHaveBeenCalledTimes(reason === "tool_calls" ? 0 : 5)
  })

  it("recovers five identical reads and preserves a mixed batch", async () => {
    for (const mixed of [false, true]) {
      const calls = Array.from({ length: mixed ? 6 : 5 }, (_, i) =>
        mixed && i < 5 ? tool(i, todos) : tool(i, '{"file":"A"}', "read_file")
      )
      const responses = [event({ tool_calls: calls }) + end("tool_calls"), unique(done, 1)]
      const reader = vi.fn((): string => "v" + reader.mock.calls.length)
      const result = await replay(responses, { reader })
      expect(result.turn.repeatedBatches).toBe(1)
      expect(result.turn.total).toBe(mixed ? 0 : 1)
      expect(reader).toHaveBeenCalledTimes(mixed ? 1 : 0)
      if (!mixed) continue
      reader.mockClear()
      const original = await replay(responses, { reader, enabled: false })
      expect(result.messages.map((m) => m.content)).toEqual(original.messages.map((m) => m.content))
      expect(result.requests).toEqual(original.requests)
    }
  })

  it.each(["turn limit", "step limit"])(
    "keeps committed work and the turn budget after %s",
    async (reason) => {
      const { root, backend } = await fileFixture()
      const turn = desktopTurn()
      if (reason === "turn limit") turn.total = MAX_REPETITION_RESENDS
      if (reason === "step limit") turn.step = 2
      const file_path = join(root, "record.txt")
      const write = fileStep(1, "write_file", { file_path, content: "result" })
      const next = reason === "step limit" ? [textLoop, unique(done, 3)] : [unique(done, 2)]
      const { messages, reset } = await replay([write, ...next], { backend, turn })
      expect(await readFile(file_path, "utf8")).toBe("result")
      expect(messages.filter(ToolMessage.isInstance)).toHaveLength(1)
      expect(reset).toHaveBeenCalledTimes(reason === "step limit" ? 1 : 0)
    }
  )

  it("compares actual settled A/B results exactly once on the next planned request", async () => {
    const files = ["A", "B", "A", "B", "A", "B"]
    const responses = [...files.map(read), unique(done, 7)]
    const reader = vi.fn((file: string) => "contents of " + file)
    const { requests, messages } = await replay(responses, { reader })
    expect(reader.mock.calls.flat()).toEqual(files)
    expect(messages.filter((m) => m.type === "tool")).toHaveLength(files.length)
    const reminders = (requests: Record<string, unknown>[]) =>
      requests.map((r) => JSON.stringify(r).includes("同参调用"))
    expect(reminders(requests)).toEqual([false, false, false, true, true, false, false])
    let version = 0
    const changed = await replay(responses, { reader: () => String(++version) })
    expect(reminders(changed.requests)).toEqual(responses.map(() => false))
    const off = await replay(responses, { enabled: false, reader: (file) => "contents of " + file })
    expect(off.requests).toHaveLength(requests.length)
    expect(off.messages.map((m) => m.content)).toEqual(messages.map((m) => m.content))
  })

  it("reminds on repeated reads in a batch with a built-in todo update", async () => {
    const rows = ["A", "B", "A", "B"].map((file, i) =>
      unique(
        event({
          tool_calls: [
            tool(0, JSON.stringify({ file }), "read_file", "read-" + i),
            tool(1, todos, "write_todos", "todo-" + i)
          ]
        }) + end("tool_calls"),
        i
      )
    )
    const responses = [...rows, unique(done, 5)]
    const { requests, messages } = await replay(responses, { reader: (file) => file })
    expect(messages.filter(ToolMessage.isInstance)).toHaveLength(8)
    const warnings = requests.map((r) => JSON.stringify(r).includes("工具 read_file 的同参调用"))
    expect(warnings).toEqual([false, false, false, true, true])
    let version = 0
    const changed = await replay(responses, { reader: () => String(++version) })
    expect(JSON.stringify(changed.requests)).not.toContain("同参调用")
  })

  it("counts recoverable tool errors in the ten settled batches and compares their receipts", async () => {
    const { backend } = await fileFixture()
    const probe = vi.fn(({ key }: { key: number }) => {
      if (key) throw new Error("Missing resource " + key)
      return "available"
    })
    const tools = [
      defineTool(probe, { name: "probe", description: "probe", schema: z.object({ key: z.number() }) })
    ]
    // Only the error repeats inside the window. The first success has aged out.
    const steps = [0, 1, 1, 2, 3, 4, 5, 6, 7, 8, 0].map((key, i) => fileStep(i, "probe", { key }))
    const { requests, messages } = await replay([...steps, unique(done, 12)], { backend, tools })
    expect(probe).toHaveBeenCalledTimes(steps.length)
    expect(messages.filter(ToolMessage.isInstance)).toHaveLength(steps.length)
    const warnings = requests.flatMap((r, i) => (JSON.stringify(r).includes("同参调用") ? [i] : []))
    expect(warnings).toEqual([3])
  })

  it("starts a new retry allowance after a tool reports an execution error", async () => {
    const { backend } = await fileFixture()
    const probe = vi.fn(() => { throw new Error("Missing resource") })
    const tools = [defineTool(probe, { name: "probe", description: "probe", schema: z.object({}) })]
    const { turn } = await replay([
      textLoop, textLoop, fileStep(1, "probe", {}), unique(textLoop, 2), unique(done, 3)
    ], { backend, tools })
    expect(probe).toHaveBeenCalledOnce()
    expect(turn.total).toBe(3)
  })

  it.each([
    ["length", '{"content":"cut'],
    ["tool_calls", '{"content":}']
  ])("renews the step budget after a malformed tool receipt (%s)", async (finish, args) => {
    const { backend, approve, mutations } = await fileFixture()
    const bad = unique(event({ tool_calls: [tool(0, args, "write_file", "bad")] }) + end(finish), 1)
    const { requests, messages, turn } = await replay(
      [textLoop, textLoop, bad, unique(batch(5), 2), unique(done, 3)],
      { backend }
    )
    expect(turn).toMatchObject({ step: 1, total: 3 })
    expect(requests[4]).toEqual(requests[3])
    expect(messages.filter(ToolMessage.isInstance)).toMatchObject([
      { status: "error", tool_call_id: "bad" }
    ])
    expect(messages.at(-1)?.content).toBe("done")
    expect(approve).not.toHaveBeenCalled()
    expect(mutations).not.toHaveBeenCalled()
  })

  it("renews text-only recovery after a tool in a completion retry", async () => {
    const { backend } = await fileFixture()
    const probe = vi.fn(() => "ok")
    const tools = [defineTool(probe, { name: "probe", description: "probe", schema: z.object({}) })]
    const turn = new RepetitionTurn(new Set(["text"]))
    const thoughts = unique(event({ content: "<think>thinking</think>" }) + end(), 1)
    await replay([textLoop, textLoop, thoughts, fileStep(2, "probe", {}), unique(done, 3)], {
      backend, tools, turn, gate: true
    })
    expect(probe).toHaveBeenCalledOnce()
    expect(turn).toMatchObject({ step: 0, total: 2 })
  })

  it.each(["schema", "truncated", "results only"])("ages out old results across rejections (%s)", async (last) => {
    const { backend } = await fileFixture()
    const probe = vi.fn(() => "unchanged")
    const tools = [
      defineTool(probe, { name: "probe", description: "probe", schema: z.object({ key: z.number() }) })
    ]
    const valid = (step: number) => fileStep(step, "probe", { key: 0 })
    const rejected = Array.from({ length: 9 }, (_, i) =>
      fileStep(i + 1, i < 2 ? "unknown" : "probe", {})
    )
    if (last !== "schema") {
      rejected[8] = unique(event({ tool_calls: [tool(0, '{"key":', "probe", "bad")] }) + end("length"), 9)
    }
    const { requests } = await replay([valid(0), ...rejected, valid(10), unique(done, 11)], {
      backend, tools, turn: last === "results only" ? new RepetitionTurn(new Set(["results"])) : desktopTurn()
    })
    expect(probe).toHaveBeenCalledTimes(2)
    expect(requests.some((r) => JSON.stringify(r).includes("同参调用"))).toBe(false)
  })

  it("keeps real read receipts through both turn reminders and a resend", async () => {
    const { root, backend } = await fileFixture()
    const file_path = join(root, "note.txt")
    await writeFile(file_path, "unchanged")
    const reads = [1, 2].map((step) => fileStep(step, "read_file", { file_path }))
    const { requests, messages } = await replay([...reads, textLoop, unique(done, 4)], {
      backend,
      turnReminders: true
    })
    const sent = requests.map((r) => JSON.stringify(r.messages))
    expect(sent[2]).toContain("Concise output style is active")
    expect(sent[2]).toContain("Tool strategy: shell-first")
    expect(sent.map((s) => s.includes("同参调用"))).toEqual([false, false, true, true])
    expect(requests[3]).toEqual(requests[2])
    const receipts = messages.filter(ToolMessage.isInstance)
    expect(receipts).toHaveLength(2)
    for (const receipt of receipts) {
      expect(receipt.content).toContain("unchanged")
      expect(receipt.content).not.toContain("<system-reminder>")
    }
  })

  it("resets only the step budget on execution, never repeats completed work", async () => {
    const reader = vi.fn(() => "first")
    const response = unique(done, 3)
    const turn = desktopTurn()
    turn.checks.log = new StreamHealthLog({ threadId: "replay", runId: "steps" }, "off")
    const info = vi.spyOn(console, "info").mockImplementation(() => undefined)
    const { requests, retry } = await replay(
      [textLoop, textLoop, read("A", 1), textLoop, response],
      { reader, turn }
    )
    const resets = info.mock.calls.filter(
      ([tag, e]) => tag === "[Decision]" && e.event === "step_reset"
    )
    expect(resets).toHaveLength(1)
    expect(resets[0][1]).toMatchObject({
      reason: "tool_calls",
      previousStepRetries: 2,
      stepRetries: 0,
      turnRetries: 2,
      toolCallCount: 1,
      invalidToolCallCount: 0
    })
    expect(reader).toHaveBeenCalledOnce()
    expect(turn.step).toBe(1)
    expect(turn.total).toBe(3)
    expect(retry).toHaveBeenCalledWith(3, "repetition")
    expect(requests[3]).toEqual(requests[4])
  })

  function prepareGuide() {
    vi.spyOn(db, "hasPendingGoalTranscriptOrder").mockReturnValue(false)
    setCurrentRunMessageQueueOwner("replay", "replay")
    onTestFinished(() => clearCurrentRunMessageQueue("replay"))
    const onInjected = vi.fn()
    const queue = () =>
      queueCurrentRunMessage("replay", { id: "next", content: "next question", onInjected }, "replay")
    return { queue, onInjected }
  }

  it.each([true, false])(
    "starts a new step after a completed reply and a guide (results=%s)",
    async (results) => {
      const { backend } = await fileFixture()
      const { queue, onInjected } = prepareGuide()
      const turn = results ? desktopTurn() : new RepetitionTurn(new Set(["text", "batch"]))
      const { requests, messages, retry } = await replay(
        [textLoop, textLoop, done, batch(5), unique(done, 5)],
        {
          backend,
          turn,
          gate: true,
          pending: () => peekCurrentRunMessageQueue("replay").length > 0,
          connected(source, n) {
            if (n === 3) queue()
            if (n >= 3) source.close()
          }
        }
      )
      expect(onInjected).toHaveBeenCalledOnce()
      expect(requests).toHaveLength(5)
      expect(requests[4]).toEqual(requests[3])
      expect(messages.map(m => m.content)).toEqual(["do work", "done", "next question", "done"])
      expect(turn).toMatchObject({ step: 1, total: 3 })
      expect(retry).toHaveBeenCalledExactlyOnceWith(3, "repetition")
    }
  )

  it("renews an exhausted garbled-only step after a later completed reply and guide", async () => {
    const { backend } = await fileFixture()
    const { queue, onInjected } = prepareGuide()
    const checks = { garbled: new AbortController().signal }
    const turn = new RepetitionTurn(repetitionChannels("1", checks)!, checks)
    turn.step = turn.total = 2
    const { requests } = await replay([done, unique(done, 2)], {
      backend,
      turn,
      gate: true,
      connected(source, n) {
        if (n === 1) queue()
        source.close()
      }
    })
    expect(onInjected).toHaveBeenCalledOnce()
    expect(requests).toHaveLength(2)
    expect(turn).toMatchObject({ step: 0, total: 2 })
    expect(turn.canRetry).toBe(true)
  })

  it("keeps the garbled guard after disabling loops with no turn retries left", async () => {
    const loop = new AbortController()
    const checks = { repetition: loop.signal, garbled: new AbortController().signal }
    const turn = new RepetitionTurn(repetitionChannels("1", checks)!, checks)
    turn.step = 2
    turn.total = MAX_REPETITION_RESENDS
    loop.abort()
    const scan = vi.spyOn(RepetitionDetector.prototype, "observe")
    const garbage = event({ content: "�".repeat(192) })
    await expect(replay([garbage], { turn })).rejects.toThrow("模型输出乱码")
    expect(scan).not.toHaveBeenCalled()
  })

  it.each([
    ["beforeModel", ""],
    ["empty reply", end()],
    ["blank reply", event({ content: "   " }) + end()],
    ["reasoning only", event({ content: "<think>thinking</think>" }) + end()],
    ["truncated reply", event({ content: "unfinished" }) + end("length")],
    ["truncated reply without truncation guard", event({ content: "unfinished" }) + end("length"), "text,batch"],
    ["no finish reason", event({ content: "unfinished" }) + "data: [DONE]\n\n"],
    ["no finish reason without truncation guard", event({ content: "unfinished" }) + "data: [DONE]\n\n", "text,batch"]
  ])("keeps the step budget during a guide (%s)", async (_, prior, channels?: string) => {
    const { backend } = await fileFixture()
    const { queue, onInjected } = prepareGuide()
    const turn = new RepetitionTurn(repetitionChannels(channels)!)
    turn.step = turn.total = 2
    if (!prior) queue()
    await replay(prior ? [prior, unique(done, 2)] : [done], {
      backend,
      turn,
      gate: true,
      connected(source, n) {
        if (prior && n === 1) queue()
        source.close()
      }
    })
    expect(onInjected).toHaveBeenCalledOnce()
    expect(turn).toMatchObject({ step: 2, total: 2 })
  })

  it("recovers the prepared model request after write and edit without rerunning either", async () => {
    const { root, backend, approve, mutations } = await fileFixture()
    const file = join(root, "a.txt")
    const answer = await replay(
      [
        fileStep(1, "write_file", { file_path: file, content: "alpha" }),
        fileStep(2, "edit_file", { file_path: file, old_string: "alpha", new_string: "alpha+" }),
        textLoop,
        unique(done, 4)
      ],
      { backend }
    )
    expect(answer.turn.total).toBe(1)
    expect(answer.requests).toHaveLength(4)
    expect(answer.requests[3]).toEqual(answer.requests[2])
    expect(answer.messages.filter((m) => m.type === "tool")).toHaveLength(2)
    expect(answer.messages.at(-1)?.content).toBe("done")
    expect(approve).toHaveBeenCalledTimes(2)
    expect(mutations.mock.calls).toEqual([
      [file, "write"],
      [file, "edit"]
    ])
    expect(await readFile(file, "utf8")).toBe("alpha+")
  })

  it("lets a recovered step read back a committed file with the same call id before editing", async () => {
    const { root, backend, mutations, approve } = await fileFixture()
    const file_path = join(root, "saved.txt")
    const { messages, turn } = await replay(
      [
        fileStep(1, "write_file", { file_path, content: "original" }),
        textLoop,
        fileStep(3, "read_file", { file_path }, "file-1"),
        fileStep(4, "edit_file", { file_path, old_string: "original", new_string: "edited" }),
        unique(done, 5)
      ],
      { backend }
    )
    expect(turn.total).toBe(1)
    expect(messages.filter(ToolMessage.isInstance).map((m) => m.name)).toEqual([
      "write_file",
      "read_file",
      "edit_file"
    ])
    expect(approve).toHaveBeenCalledTimes(2)
    expect(mutations).toHaveBeenCalledTimes(2)
    expect(await readFile(file_path, "utf8")).toBe("edited")
  })

  it("allows a recovered read of another file with the same call id before any write", async () => {
    const { root, backend, mutations, approve } = await fileFixture()
    const a = join(root, "a.txt")
    const b = join(root, "b.txt")
    await writeFile(a, "alpha")
    await writeFile(b, "beta")
    const { messages, turn, requests } = await replay(
      [
        fileStep(1, "read_file", { file_path: a }, "call_0"),
        textLoop,
        fileStep(3, "read_file", { file_path: b }, "call_0"),
        fileStep(4, "edit_file", { file_path: a, old_string: "alpha", new_string: "edited" }),
        unique(done, 5)
      ],
      { backend }
    )
    expect(turn.total).toBe(1)
    expect(requests[2]).toEqual(requests[1])
    expect(messages.filter(ToolMessage.isInstance)).toMatchObject([
      { tool_call_id: "call_0", name: "read_file", content: expect.stringContaining("alpha") },
      { tool_call_id: "call_0", name: "read_file", content: expect.stringContaining("beta") },
      { name: "edit_file" }
    ])
    expect(approve).toHaveBeenCalledOnce()
    expect(mutations.mock.calls).toEqual([[a, "edit"]])
    expect(await readFile(a, "utf8")).toBe("edited")
  })

  it("pairs a fresh result for a repeated read even when the id and arguments are unchanged", async () => {
    const reader = vi.fn().mockReturnValueOnce("first").mockReturnValueOnce("second")
    const { requests } = await replay(
      [read("A", 1), textLoop, fileStep(3, "read_file", { file: "A" }, "read-1"), unique(done, 4)],
      { reader }
    )
    expect(reader.mock.calls).toEqual([["A"], ["A"]])
    const history = requests[3].messages as { role: string }[]
    expect(history.filter((message) => message.role === "tool")).toMatchObject([
      { tool_call_id: "read-1", content: "first" },
      { tool_call_id: "read-1", content: "second" }
    ])
  })

  it.each([
    ["identical", {}, {}],
    ["explicit default", {}, { replace_all: false }],
    ["implicit default", { replace_all: false }, {}],
    ["post-write review", {}, { replace_all: false }],
    ["ignored field", {}, { extra: "unused" }]
  ] as const)(
    "compares raw edit arguments when a retry reuses the call ID (%s)",
    async (variant, first, retry) => {
      const { root, backend, mutations, approve } = await fileFixture()
      if (variant === "post-write review") {
        Reflect.set(backend, "runHooks", async (event: string) =>
          event === "PostToolUse" ? { decision: "block", reason: "review the edit" } : null)
      }
      const file_path = join(root, "a.txt")
      await writeFile(file_path, "A")
      const edit = (step: number, args: object) =>
        fileStep(step, "edit_file", { file_path, old_string: "A", new_string: "AB", ...args }, "call_0")
      const result = replay(
        [edit(1, first), textLoop, edit(3, retry), unique(done, 4)],
        { backend }
      )
      if (variant === "identical") {
        const error = await result.catch(e => e)
        expect(repetitionFailure(error)?.message).toContain("安全配对")
        expect(approve).toHaveBeenCalledOnce()
        expect(mutations).toHaveBeenCalledOnce()
        expect(await readFile(file_path, "utf8")).toBe("AB")
        return
      }
      // Known risk: distinct proposals can produce the same edit after tool validation.
      const { requests, turn } = await result
      expect(turn.total).toBe(1)
      expect(requests[2]).toEqual(requests[1])
      expect(approve).toHaveBeenCalledTimes(2)
      expect(mutations).toHaveBeenCalledTimes(2)
      expect(await readFile(file_path, "utf8")).toBe("ABB")
    }
  )

  it.each(["AB", "AC"])("pairs a receipt with its executed edit, not a later skipped proposal (%s)", async next => {
    const { root, backend, mutations } = await fileFixture()
    const file_path = join(root, "a.txt")
    await writeFile(file_path, "A")
    const args = (new_string: string) => ({ file_path, old_string: "A", new_string })
    const edit = (step: number, value: string) => fileStep(step, "edit_file", args(value), "call_0")
    // LangChain dispatches only the new ID in this partially overlapping batch.
    const mixed = unique(event({ tool_calls: [
      tool(0, JSON.stringify(args("AC")), "edit_file", "call_0"),
      tool(1, JSON.stringify({ file_path }), "read_file", "read_1")
    ] }) + end("tool_calls"), 2)
    const result = replay([edit(1, "AB"), mixed, textLoop, edit(4, next), unique(done, 5)], { backend })
    if (next === "AB") await expect(result).rejects.toThrow("安全配对")
    else await result
    expect(mutations).toHaveBeenCalledTimes(next === "AB" ? 1 : 2)
    expect(await readFile(file_path, "utf8")).toBe(next === "AB" ? "AB" : "ACB")
  })

  it("preserves the existing-file refusal when a retry omits empty content", async () => {
    const { root, backend, mutations, approve } = await fileFixture()
    const file_path = join(root, "empty.txt")
    const write = (step: number, args: object) =>
      fileStep(step, "write_file", { file_path, ...args }, "call_0")
    const { requests, turn } = await replay(
      [write(1, { content: "" }), textLoop, write(3, {}), unique(done, 4)],
      { backend }
    )
    expect(turn.total).toBe(1)
    expect(requests[2]).toEqual(requests[1])
    expect(JSON.stringify(requests[3].messages)).toContain("already exists")
    expect(approve).toHaveBeenCalledTimes(2)
    expect(mutations).toHaveBeenCalledOnce()
    expect(await readFile(file_path, "utf8")).toBe("")
  })

  it.each(["tool_calls", "stop"])(
    "allows a new edit with a reused tool id on a retry ending in %s",
    async (finish) => {
      const { root, backend, mutations } = await fileFixture()
      const file_path = join(root, "a.txt")
      await writeFile(file_path, "A")
      const edit = (step: number, old_string: string, new_string: string, reason?: string) =>
        fileStep(step, "edit_file", { file_path, old_string, new_string }, "call_0", reason)
      const { messages, turn } = await replay(
        [
          edit(1, "A", "B"),
          edit(2, "B", "A"),
          textLoop,
          edit(4, "A", "B", finish),
          unique(done, 5)
        ],
        { backend }
      )
      expect(turn.total).toBe(1)
      expect(messages.filter((m) => m.type === "tool")).toHaveLength(3)
      expect(mutations).toHaveBeenCalledTimes(3)
      expect(await readFile(file_path, "utf8")).toBe("B")
    }
  )

  it.each(["new", "reused", "partial"] as const)(
    "keeps file batch dispatch all-or-nothing on recovery with %s ids",
    async (ids) => {
      const { root, backend, approve, mutations } = await fileFixture()
      const files = [join(root, "a.txt"), join(root, "b.txt")]
      const write = files.map((file_path, i) =>
        tool(i, JSON.stringify({ file_path, content: "A" }), "write_file", "old-" + i)
      )
      const edit = files.map((file_path, i) =>
        tool(
          i,
          JSON.stringify({ file_path, old_string: "A", new_string: "B" }),
          "edit_file",
          (ids === "reused" || (ids === "partial" && !i) ? "old-" : "new-") + i
        )
      )
      const attempt = replay(
        [
          unique(event({ tool_calls: write }) + end("tool_calls"), 1),
          textLoop,
          unique(event({ tool_calls: edit }) + end("tool_calls"), 3),
          unique(done, 4)
        ],
        { backend }
      )
      if (ids === "partial") {
        expect(repetitionFailure(await attempt.catch((e) => e))?.message).toContain("安全配对")
      } else {
        const { turn, messages } = await attempt
        expect(turn.total).toBe(1)
        expect(messages.filter((m) => m.type === "tool")).toHaveLength(4)
        expect(messages.at(-1)?.content).toBe("done")
      }
      expect(approve).toHaveBeenCalledTimes(ids === "partial" ? 2 : 4)
      expect(mutations).toHaveBeenCalledTimes(ids === "partial" ? 2 : 4)
      for (const path of files)
        expect(await readFile(path, "utf8")).toBe(ids === "partial" ? "A" : "B")
    }
  )

  it.each(["content", "reasoning_content", "invalid_tool_calls"])(
    "keeps committed work when the next file cutoff includes %s and reuses an id",
    async (kind) => {
      const { root, backend, approve, mutations } = await fileFixture()
      const a = join(root, "a.txt")
      const b = join(root, "b.txt")
      // The invalid escape in a previous field makes LangChain classify the
      // entire call as invalid instead of normalizing its unfinished string.
      const prefix =
        kind === "invalid_tool_calls"
          ? '{"file_path":"C:\\project","content":"' + repeated
          : JSON.stringify({ file_path: b, content: repeated }).slice(0, -2)
      const incomplete =
        event({ [kind === "content" ? "content" : "reasoning_content"]: "uncommitted" }) +
        event({ tool_calls: [tool(0, prefix, "write_file", "file-1")] }) +
        event({ tool_calls: [{ index: 0, function: { arguments: repeated } }] }) +
        end("length")
      const { turn, requests, messages } = await replay(
        [
          unique(event({ content: "committed progress" }), 1) +
            fileStep(1, "write_file", { file_path: a, content: "keep" }),
          event({ reasoning_content: repeated }) + event({ reasoning_content: more }),
          incomplete,
          fileStep(4, "write_file", { file_path: b, content: "new" }),
          unique(done, 5)
        ],
        { backend }
      )
      expect(turn.total).toBe(2)
      expect(requests[2]).toEqual(requests[1])
      const sent = requests[3].messages as unknown[]
      expect({ ...requests[3], messages: sent.slice(0, -2) }).toEqual(requests[1])
      expect(sent.slice(-2)).toMatchObject([
        {
          role: "assistant",
          tool_calls: [{ id: "file-1", function: { name: "write_file", arguments: "{}" } }]
        },
        { role: "tool", tool_call_id: "file-1", content: expect.stringContaining("TRUNCATED") }
      ])
      expect(JSON.stringify(sent)).not.toContain("uncommitted")
      expect(JSON.stringify(sent)).not.toContain(repeated)
      expect(JSON.stringify([requests[4], messages])).not.toContain("TRUNCATED")
      expect(messages.some((m) => m.content === "committed progress")).toBe(true)
      expect(JSON.stringify(messages)).not.toContain("uncommitted")
      expect(messages.filter(ToolMessage.isInstance)).toHaveLength(2)
      expect(approve).toHaveBeenCalledTimes(2)
      expect(mutations.mock.calls).toEqual([
        [a, "write"],
        [b, "write"]
      ])
      expect(await readFile(a, "utf8")).toBe("keep")
      expect(await readFile(b, "utf8")).toBe("new")
    }
  )

  async function expectFileDelivery(
    name: string,
    content: string,
    firstName: string | undefined,
    width = 64
  ) {
    const { root, backend, mutations, approve } = await fileFixture()
    const file_path = join(root, "records.txt")
    if (name === "edit_file") await writeFile(file_path, "original")
    const input =
      name === "write_file"
        ? { file_path, content }
        : { file_path, old_string: "original", new_string: content }
    const raw = JSON.stringify(input).slice(0, -2)
    const first = tool(0, raw.slice(0, width), name)
    let parts = event({
      tool_calls: [{ ...first, function: { ...first.function, name: firstName } }]
    })
    for (let i = width; i < raw.length; i += width) {
      parts += event({
        tool_calls: [{ index: 0, function: { arguments: raw.slice(i, i + width) } }]
      })
    }
    const close = { ...(firstName !== name && { name }), arguments: '"}' }
    // A complete response already buffered with its finish event is safe to deliver.
    const complete =
      parts + event({ tool_calls: [{ index: 0, function: close }] }) + end("tool_calls")
    const frames = [parts, parts, complete, unique(done, 2)]
    const { turn, requests, cancel, reset } = await replay(frames, { backend })
    expect(turn.total).toBe(2)
    expect(cancel).toHaveBeenCalledTimes(2)
    expect(reset).toHaveBeenCalledTimes(2)
    expect(requests[2]).toEqual(requests[0])
    expect(requests[1]).toEqual(requests[0])
    expect(approve).toHaveBeenCalledOnce()
    expect(mutations).toHaveBeenCalledOnce()
    expect(await readFile(file_path, "utf8")).toBe(content)
  }

  it.each([
    ["write_file", "更新 checkpoint。\n"],
    ["write_file", "更新 checkpoint。\n\n"],
    ["write_file", "Go. Emit. Now. "],
    ["edit_file", "更新 checkpoint。\n\n"],
    ["edit_file", "Go. Emit. Now. "]
  ] as const)("delivers complete literal %s data %j once", async (name, unit) => {
    await expectFileDelivery(name, unit.repeat(500).slice(0, 6000), name)
  })

  it("never executes a still-repeating file call on the last attempt", async () => {
    const { root, backend, approve, mutations } = await fileFixture()
    const file_path = join(root, "records.txt")
    const raw = JSON.stringify({ file_path, content: repeated.repeat(2) }).slice(0, -2)
    const open = event({ tool_calls: [tool(0, raw, "write_file")] })
    await expect(replay([open, open, open], { backend })).rejects.toThrow("模型重复生成")
    expect(approve).not.toHaveBeenCalled()
    expect(mutations).not.toHaveBeenCalled()
    await expect(readFile(file_path)).rejects.toMatchObject({ code: "ENOENT" })
  })

  it.each([
    ["write_file", 8140, "write_file"],
    ["edit_file", 16000, "edit_file"],
    ["write_file", 16000, "read_file"],
    ["edit_file", 16000, "write_todos"]
  ] as const)(
    "delivers %s with %i characters even when first named %s",
    async (name, length, firstName) => {
      await expectFileDelivery(
        name,
        "Go. Emit. Now. ".repeat(1100).slice(0, length),
        firstName,
        256
      )
    }
  )

  it("does not invent delivery if the retry only says done", async () => {
    const { root, backend, approve, mutations } = await fileFixture()
    const file_path = join(root, "missing.txt")
    const raw = JSON.stringify({ file_path, content: repeated.repeat(4) }).slice(0, -2)
    const open = event({ tool_calls: [tool(0, raw, "write_file")] })
    const { requests, messages, turn } = await replay([open, done], { backend })
    expect(turn.total).toBe(1)
    expect(requests[1]).toEqual(requests[0])
    expect(messages.some(ToolMessage.isInstance)).toBe(false)
    expect(JSON.stringify(messages)).not.toContain("missing.txt")
    expect(approve).not.toHaveBeenCalled()
    expect(mutations).not.toHaveBeenCalled()
    await expect(readFile(file_path)).rejects.toMatchObject({ code: "ENOENT" })
  })

  it.each(["file", "text"])("corrects only a real cutoff after an early %s retry", async (first) => {
    const { root, backend, approve, mutations } = await fileFixture()
    const file_path = join(root, "fixed.txt")
    const raw = JSON.stringify({ file_path, content: repeated.repeat(4) }).slice(0, -2)
    const open = event({ tool_calls: [tool(0, raw, "write_file")] })
    const { requests, messages, turn } = await replay(
      [
        first === "file" ? open : textLoop,
        open + end("length"),
        fileStep(3, "write_file", { file_path, content: "fixed" }),
        unique(done, 4)
      ],
      { backend }
    )
    expect(turn.total).toBe(2)
    expect(requests[1]).toEqual(requests[0])
    expect((requests[2].messages as unknown[]).at(-1)).toMatchObject({
      role: "tool", content: expect.stringContaining("TRUNCATED")
    })
    expect(JSON.stringify([requests[3], messages])).not.toContain("TRUNCATED")
    expect(approve).toHaveBeenCalledOnce()
    expect(mutations).toHaveBeenCalledOnce()
    expect(await readFile(file_path, "utf8")).toBe("fixed")
  })

  it("keeps live checks on content if the request offers no write tool", async () => {
    const draft = event({ tool_calls: [tool(0, '{"content":"' + repeated.repeat(4), "read_file")] })
    const { requests, cancel } = await replay([draft, done])
    expect(cancel).toHaveBeenCalledOnce()
    expect(requests[1]).toEqual(requests[0])
  })

  it("replaces the temporary edit correction on each cutoff without committing it", async () => {
    const { root, backend, approve, mutations } = await fileFixture()
    const file_path = join(root, "edit.txt")
    await writeFile(file_path, "original")
    const edit = { file_path, old_string: "original", new_string: repeated.repeat(2) }
    const cutoff = (id: string) =>
      event({ tool_calls: [tool(0, JSON.stringify(edit).slice(0, -2), "edit_file", id)] }) +
      end("length")
    const { requests, messages, turn } = await replay(
      [
        cutoff("first"),
        cutoff("second"),
        fileStep(3, "edit_file", { ...edit, new_string: "fixed" }),
        unique(done, 4)
      ],
      { backend }
    )
    expect(turn.total).toBe(2)
    for (const [index, id] of ["first", "second"].entries()) {
      const sent = requests[index + 1].messages as unknown[]
      expect(sent.slice(0, -2)).toEqual(requests[0].messages)
      expect(sent.at(-1)).toMatchObject({
        tool_call_id: id,
        content: expect.stringContaining("TRUNCATED")
      })
    }
    expect(JSON.stringify([requests[3], messages])).not.toContain("TRUNCATED")
    expect(approve).toHaveBeenCalledOnce()
    expect(mutations).toHaveBeenCalledOnce()
    expect(await readFile(file_path, "utf8")).toBe("fixed")
  })

  it("drops the file correction when the next failure is a text loop", async () => {
    const { backend, approve } = await fileFixture()
    const raw = '{"file_path":"a.txt","content":"'.padEnd(299, "a") + "😀" + repeated.repeat(2)
    const cutoff = event({ tool_calls: [tool(0, raw, "write_file")] }) + end("length")
    const { requests } = await replay([cutoff, textLoop, done], { backend })
    expect(JSON.stringify(requests[1].messages)).toContain("TRUNCATED")
    const feedback = (requests[1].messages as { content: string }[]).at(-1)!
    expect(feedback.content.isWellFormed()).toBe(true)
    expect(requests[2]).toEqual(requests[0])
    expect(approve).not.toHaveBeenCalled()
  })

  it("reports a repeated file cutoff after two resends, without reapproving a prior write", async () => {
    const { root, backend, approve, mutations } = await fileFixture()
    const file_path = join(root, "saved.txt")
    const raw = JSON.stringify({
      file_path,
      old_string: "saved",
      new_string: repeated.repeat(2)
    }).slice(0, -2)
    const cutoff = event({ tool_calls: [tool(0, raw, "edit_file", "file-1")] }) + end("length")
    const turn = desktopTurn()
    const error = await replay(
      [fileStep(1, "write_file", { file_path, content: "saved" }), cutoff, cutoff, cutoff],
      { backend, turn }
    ).catch((e) => e)
    expect(repetitionFailure(error)?.message).toContain("本步未完成")
    expect(turn.total).toBe(2)
    expect(approve).toHaveBeenCalledOnce()
    expect(mutations).toHaveBeenCalledOnce()
    expect(await readFile(file_path, "utf8")).toBe("saved")
  })

  it("preserves valid, unrelated or mixed proposals at a length cutoff", async () => {
    const { root, backend, approve, mutations } = await fileFixture()
    const first = join(root, "one"),
      second = join(root, "two"),
      third = join(root, "three")
    const raw = (file_path: string, content: string) => JSON.stringify({ file_path, content })
    const cut = (file: string, s: string) => raw(file, s).slice(0, -2)
    const { turn, messages } = await replay(
      [
        unique(
          event({ tool_calls: [tool(0, raw(first, repeated.repeat(3)), "write_file", "a")] }) +
            end("length"),
          1
        ),
        unique(
          event({ tool_calls: [tool(0, cut(second, "partial"), "write_file", "b")] }) +
            end("length"),
          2
        ),
        unique(
          event({
            tool_calls: [
              tool(0, cut(second, repeated.repeat(2)), "write_file", "c"),
              tool(1, raw(third, "ok"), "write_file", "d")
            ]
          }) + end("length"),
          3
        ),
        unique(done, 4)
      ],
      { backend }
    )
    expect(turn.total).toBe(0)
    expect(approve).toHaveBeenCalledTimes(2)
    expect(mutations).toHaveBeenCalledTimes(2)
    expect(await readFile(first, "utf8")).toBe(repeated.repeat(3))
    expect(await readFile(third, "utf8")).toBe("ok")
    expect(
      messages.filter(ToolMessage.isInstance).filter((m) => String(m.content).includes("TRUNCATED"))
    ).toHaveLength(2)
  })

  it.each(["detector", "audit"])(
    "keeps the original malformed call receipt if the %s fails",
    async (stage) => {
      const error = new Error("unavailable")
      if (stage === "detector") {
        const detector = await import("./repetition-detector")
        vi.spyOn(detector, "repeatsIncompleteFile").mockRejectedValueOnce(error)
      } else {
        const guard = await import("./malformed-tool-call-recovery")
        vi.spyOn(guard, "recoverEmittedMalformedToolCalls").mockImplementationOnce(() => {
          throw error
        })
      }
      const { backend, approve, mutations } = await fileFixture()
      const cut =
        event({ tool_calls: [tool(0, '{"content":"' + repeated, "write_file")] }) + end("length")
      const { messages, turn } = await replay([cut, unique(done, 2)], { backend })
      expect(turn.total).toBe(0)
      expect(messages.find(ToolMessage.isInstance)?.content).toContain("TRUNCATED")
      expect(approve).not.toHaveBeenCalled()
      expect(mutations).not.toHaveBeenCalled()
    }
  )

  it.each([undefined, "", "wri"])("waits for the actual tool name after %j", async (firstName) => {
    await expectFileDelivery("write_file", "Repeat it. ".repeat(600).slice(0, 6000), firstName)
  })

  it.each(["write_file", "edit_file"])(
    "delivers changing records buffered for %s",
    async (name) => {
      const records = Array.from({ length: 40 }, (_, id) =>
        JSON.stringify({ id, message: "ABCD".repeat(80) })
      ).join("\n")
      await expectFileDelivery(name, records, name, 256)
    }
  )

  it("recovers after a corrected tool name followed by an empty name", async () => {
    const params =
      event({ tool_calls: [tool(0, '{"file":"', "rea")] }) +
      event({ tool_calls: [{ index: 0, function: { name: "read_file", arguments: repeated } }] }) +
      event({ tool_calls: [{ index: 0, function: { name: "", arguments: more } }] })
    const { requests, cancel } = await replay([params, done])
    expect(cancel).toHaveBeenCalledOnce()
    expect(requests).toHaveLength(2)
    expect(requests[1]).toEqual(requests[0])
  })

  it("keeps recovery after a refusal without asking for the rejected write again", async () => {
    const { root, backend, approve, mutations } = await fileFixture()
    approve.mockResolvedValueOnce(false)
    const { turn } = await replay(
      [
        fileStep(1, "write_file", { file_path: join(root, "a.txt"), content: "no" }),
        textLoop,
        unique(done, 3)
      ],
      { backend }
    )
    expect(turn.total).toBe(1)
    expect(approve).toHaveBeenCalledOnce()
    expect(mutations).not.toHaveBeenCalled()
  })

  it("keeps the real refusal when a desktop write finds an existing file", async () => {
    const begin = vi.fn(async () => undefined)
    const { root, backend, approve, mutations } = await fileFixture({ turnFileObserver: { begin } })
    const file_path = join(root, "keep.txt")
    await writeFile(file_path, "original")
    const { requests, turn } = await replay(
      [fileStep(1, "write_file", { file_path, content: "replacement" }), textLoop, unique(done, 3)],
      { backend }
    )
    expect(turn.total).toBe(1)
    expect(requests[2]).toEqual(requests[1])
    expect(JSON.stringify(requests[2].messages)).toContain("already exists")
    expect(approve).toHaveBeenCalledOnce()
    expect(begin).not.toHaveBeenCalled()
    expect(mutations).not.toHaveBeenCalled()
    expect(await readFile(file_path, "utf8")).toBe("original")
  })

  it("does not repeat writes or require separate execution confirmations", async () => {
    const { root, backend, mutations } = await fileFixture()
    vi.spyOn(backend, "write").mockResolvedValueOnce({})
    const turn = desktopTurn()
    const result = await replay(
      [
        fileStep(1, "write_file", { file_path: join(root, "a.txt"), content: "unknown" }),
        fileStep(2, "write_file", { file_path: join(root, "b.txt"), content: "done" }),
        batch(5), unique(done, 4)
      ],
      { turn, backend }
    )
    expect(result.messages.at(-1)?.content).toBe("done")
    expect(turn.total).toBe(1)
    expect(mutations).toHaveBeenCalledOnce()
  })

  it("recovers after a committed file and an external action in the same batch", async () => {
    const { root, backend, mutations } = await fileFixture()
    const delegate = vi.fn(() => "accepted")
    const mixed =
      event({
        tool_calls: [
          tool(
            0,
            JSON.stringify({ file_path: join(root, "a.txt"), content: "keep" }),
            "write_file",
            "file"
          ),
          tool(1, '{"description":"work"}', "task", "job")
        ]
      }) + end("tool_calls")
    const turn = desktopTurn()
    const result = await replay([unique(mixed, 1), unique(batch(5), 2), unique(done, 3)], {
      backend,
      turn,
      delegate
    }).catch((e) => e)
    expect(delegate).toHaveBeenCalledOnce()
    expect(mutations).toHaveBeenCalledOnce()
    expect(turn.total).toBe(1)
    expect(result.messages.at(-1).content).toBe("done")
  })

  it("preserves the original validation receipt without echoing file arguments or a stack", async () => {
    const { root, backend, approve } = await fileFixture()
    const invalid = fileStep(1, "edit_file", { file_path: join(root, "a.txt"), old_string: "keep" })
    const responses = [invalid, unique(done, 2)]
    const original = await replay(responses, { backend, enabled: false })
    const guarded = await replay(responses, { backend })
    const receipt = original.messages.find(ToolMessage.isInstance)
    expect(receipt?.content).toMatch(/^Invalid tool arguments:/)
    expect(guarded.messages.find(ToolMessage.isInstance)?.content).toBe(receipt?.content)
    expect(guarded.requests).toEqual(original.requests)
    expect(approve).not.toHaveBeenCalled()
  })

  it.each([false, true])(
    "propagates tool programming errors with recovery enabled=%s",
    async (enabled) => {
      const { backend } = await fileFixture()
      const broken = defineTool(
        () => {
          throw new TypeError("broken tool")
        },
        { name: "broken", description: "test", schema: z.object({}) }
      )
      await expect(
        replay([fileStep(1, "broken", {}), unique(done, 2)], { backend, enabled, tools: [broken] })
      ).rejects.toThrow("broken tool")
    }
  )

  it("keeps recovery when a file call fails schema validation before execution", async () => {
    const { root, backend, mutations, approve } = await fileFixture()
    const file_path = join(root, "a.txt")
    const { turn, requests } = await replay(
      [
        fileStep(1, "write_file", { file_path, content: "keep" }),
        fileStep(2, "edit_file", { file_path, old_string: "keep" }),
        batch(5),
        unique(done, 4)
      ],
      { backend }
    )
    expect(turn.total).toBe(1)
    expect(requests[3]).toEqual(requests[2])
    expect(approve).toHaveBeenCalledOnce()
    expect(mutations).toHaveBeenCalledOnce()
    expect(await readFile(file_path, "utf8")).toBe("keep")
  })

  it("still checks for an overwritten message when a retry disconnects and resumes", async () => {
    const reader = vi.fn(() => "read once")
    const result = await replay([read("A", 1), textLoop, "", unique(done, 1)], {
      reader,
      disconnectAt: 3
    }).catch((e) => e)
    expect(repetitionFailure(result)?.message).toContain("安全配对")
    expect(reader).toHaveBeenCalledOnce()
  })

  it.each([false, true])(
    "cleans up a conflicting retry after a rehydrated steer only for an isolated draft (mixed=%s)",
    async (mixed) => {
      const onReset = vi.fn()
      const commit = RepetitionRun.prototype.commitValues
      vi.spyOn(RepetitionRun.prototype, "commitValues").mockImplementation(function (
        this: RepetitionRun,
        data
      ) {
        if (!onReset.mock.calls.length) return commit.call(this, data)
        // After a guide and stream(null), values can have the same message ids
        // as the model history but different object references.
        const { messages } = data as { messages: BaseMessage[] }
        commit.call(this, { messages: messages.map((m) => ({ ...m })) })
        if (mixed) this.skipFrame("messages", [new AIMessage("another draft")])
      })
      const result = await replay([read("A", 1), textLoop, "", unique(done, 1)], {
        onReset,
        disconnectAt: 3
      }).catch((e) => e)
      expect(repetitionFailure(result)?.message).toContain("安全配对")
      expect(onReset).toHaveBeenCalledTimes(mixed ? 1 : 2)
    }
  )

  it("recovers once more after a write and a disconnected resend without resetting the budget", async () => {
    const { root, backend, approve, mutations } = await fileFixture()
    const file_path = join(root, "saved.txt")
    const { turn, requests, messages } = await replay(
      [
        fileStep(1, "write_file", { file_path, content: "saved" }),
        textLoop,
        "",
        textLoop,
        unique(done, 5)
      ],
      { backend, disconnectAt: 3 }
    )
    expect(turn.step).toBe(2)
    expect(turn.total).toBe(2)
    expect(requests[4]).toEqual(requests[3])
    expect(messages.at(-1)?.content).toBe("done")
    expect(approve).toHaveBeenCalledOnce()
    expect(mutations).toHaveBeenCalledOnce()
    expect(await readFile(file_path, "utf8")).toBe("saved")
  })

  it.each([
    ["step", 0, 3],
    ["turn", MAX_REPETITION_RESENDS - 1, 2]
  ] as const)("discards the final loop at the %s limit", async (_, prior, attempts) => {
    const turn = desktopTurn()
    turn.total = prior
    const info = vi.spyOn(console, "info").mockImplementation(() => undefined)
    const ids = { threadId: "replay", runId: "exhaustion" }
    turn.checks.log = new StreamHealthLog(ids, "off")
    const reset = vi.fn()
    const connected = vi.fn()
    await expect(
      replay(Array(attempts).fill(textLoop), { turn, onReset: reset, connected })
    ).rejects.toThrow("模型重复生成，已保留之前的成果，本步未完成")
    expect(connected).toHaveBeenCalledTimes(attempts)
    expect(reset).toHaveBeenCalledTimes(attempts)
    expect(turn.total).toBe(prior + attempts - 1)
    expect(turn.canRetry).toBe(false)
    turn.checks.log.finish()
    const events = info.mock.calls.filter(([tag]) => tag === "[Decision]").map(([, data]) => data)
    const hits = events.filter((e) => e.event === "local_hit")
    expect(hits).toHaveLength(attempts)
    expect(hits[0].compressionRatio).toBeLessThan(0.08)
    expect(new Set(hits.map((e) => e.streamId)).size).toBe(attempts)
    expect(events.at(-2)).toMatchObject({
      ...ids,
      event: "retry_exhausted",
      reason: prior ? "turn_limit" : "step_limit",
      streamId: hits.at(-1).streamId,
      actionSource: "local_rule"
    })
    expect(events.at(-1)).toMatchObject({
      ...ids,
      event: "turn_summary",
      outcome: "retry_exhausted",
      repetitionHits: attempts,
      discards: attempts,
      retries: attempts - 1,
      recoveries: 0,
      retryExhausted: true
    })
  })

  it("accepts a healthy final response at the turn limit", async () => {
    const turn = desktopTurn()
    turn.total = MAX_REPETITION_RESENDS - 1
    const { requests, retry, messages } = await replay([textLoop, done], { turn })
    expect(requests).toHaveLength(2)
    expect(messages.at(-1)?.content).toBe("done")
    expect(retry).toHaveBeenCalledExactlyOnceWith(MAX_REPETITION_RESENDS, "repetition")
  })

  it("keeps confirmed failures out of tool execution even after the resend limit", async () => {
    const turn = desktopTurn()
    const error = await replay([batch(5), batch(5), batch(5)], { turn }).catch((e) => e)
    expect(repetitionFailure(error)?.message).toContain("本步未完成")
    expect(turn.total).toBe(2)
  })

  it("recovers after unverified tools but not after an instruction arrives during rollback", async () => {
    const reader = vi.fn(() => "existing side effect")
    const turn = desktopTurn()
    const result = await replay([read("A", 1), batch(5), unique(done, 3)], { turn, reader, trusted: false })
    expect(reader).toHaveBeenCalledOnce()
    expect(turn.total).toBe(1)
    expect(result.messages.at(-1)?.content).toBe("done")
    let pending = false
    const fresh = desktopTurn()
    const halted = await replay([textLoop], {
      turn: fresh,
      pending: () => pending,
      onReset: () => {
        pending = true
      }
    }).catch((e) => e)
    expect(pending).toBe(true)
    expect(repetitionFailure(halted)).toBeDefined()
    expect(fresh.total).toBe(0)
  })

  it("rejects committed message collisions and malformed calls reusing receipt ids", async () => {
    const malformed = unique(
      event({ tool_calls: [tool(0, "INVALID", "read_file", "read-1")] }) + end("tool_calls"),
      3
    )
    for (const answer of [unique(done, 1), read("A", 1), malformed]) {
      const reader = vi.fn(() => "original")
      const failure = await replay([read("A", 1), textLoop, answer], { reader }).catch((e) => e)
      expect(repetitionFailure(failure)?.message).toContain("安全配对")
      expect(reader).toHaveBeenCalledOnce()
    }
  })

  it.each([false, true])("settles an in-flight retry safely after disable (reopen=%s)", async (reopen) => {
    const update = vi.fn(() => "saved")
    const tools = [defineTool(update, { name: "mcp_update", description: "update", schema: z.object({}) })]
    const proposal = (step: number) => fileStep(step, "mcp_update", {}, "call_1")
    try {
      const failure = await replay([proposal(1), batch(5), proposal(3), unique(done, 4)], {
        tools,
        connected: (controller, index) => {
          if (index === 3) {
            configureRepetitionGuard(false)
            if (reopen) configureRepetitionGuard(true)
          }
          controller.close()
        }
      }).catch((e) => e)
      expect(repetitionFailure(failure)?.message).toContain("安全配对")
      expect(update).toHaveBeenCalledOnce()
    } finally {
      configureRepetitionGuard(true)
    }
  })

  it.each([false, true])("settles a disconnected resend after disable before reconnect (reopen=%s)", async reopen => {
    const { root, backend, mutations, approve } = await fileFixture()
    const file_path = join(root, "saved.txt")
    await writeFile(file_path, "A")
    const edit = (step: number) =>
      fileStep(step, "edit_file", { file_path, old_string: "A", new_string: "AB" }, "call_1")
    const observe = vi.spyOn(RepetitionDetector.prototype, "observe")
    try {
      const failure = await replay([edit(1), textLoop, "", edit(4), unique(done, 5)], {
        backend, disconnectAt: 3,
        beforeReconnect() {
          observe.mockClear()
          configureRepetitionGuard(false)
          if (reopen) configureRepetitionGuard(true)
        }
      }).catch(e => e)
      expect(await readFile(file_path, "utf8")).toBe("AB")
      expect(mutations).toHaveBeenCalledOnce()
      expect(approve).toHaveBeenCalledOnce()
      expect(observe).not.toHaveBeenCalled()
      expect(repetitionFailure(failure)?.message).toContain("安全配对")
    } finally {
      configureRepetitionGuard(true)
    }
  })

  it("removes the conflicting retry even when a new instruction has arrived", async () => {
    const onReset = vi.fn()
    let pending = false
    const error = await replay([read("A", 1), textLoop, unique(done, 1)], {
      pending: () => pending,
      onReset,
      connected: (controller, index) => {
        if (index === 3) pending = true
        if (index !== 2) controller.close()
      }
    }).catch((e) => e)
    expect(repetitionFailure(error)?.message).toContain("安全配对")
    expect(onReset).toHaveBeenCalledTimes(2)
  })

  it("does not project a task until its retry is accepted and dispatches it once", async () => {
    const delegate = vi.fn(() => "child reply")
    const task = (id: string) =>
      unique(
        event({
          tool_calls: [tool(0, '{"description":"review"}', "task", id)]
        }) + end("tool_calls"),
        2
      )
    const failed = await replay([read("A", 1), textLoop, task("read-1")], { delegate }).catch(
      (e) => e
    )
    expect(repetitionFailure(failed)).toBeDefined()
    expect(delegate).not.toHaveBeenCalled()
    const accepted = await replay([read("A", 1), textLoop, task("child-id"), unique(done, 3)], {
      delegate
    })
    expect(delegate).toHaveBeenCalledExactlyOnceWith("review")
    expect(
      accepted.projected.some(
        (m) => AIMessage.isInstance(m) && m.tool_calls?.some((c) => c.name === "task")
      )
    ).toBe(false)
    expect(accepted.messages.filter((m) => m.content === "child reply")).toHaveLength(1)
  })

  it("retains the native rollback failure, without charging a resend", async () => {
    const turn = desktopTurn()
    const cause = new Error("rollback failed")
    const onReset = vi.fn(() => {
      throw cause
    })
    const failure = await replay([textLoop], { turn, onReset }).catch((e) => e)
    expect(repetitionFailure(failure)?.cause).toBe(cause)
    expect(onReset).toHaveBeenCalledOnce()
    expect(turn.total).toBe(0)
  })

  it("accounts only the last received cumulative usage of the discarded response", async () => {
    const usage = (n: number) =>
      "data: " +
      JSON.stringify({
        choices: [],
        usage: {
          prompt_tokens: 10,
          completion_tokens: n,
          total_tokens: n + 10,
          prompt_tokens_details: { cached_tokens: 3 }
        }
      }) +
      "\n\n"
    for (const frame of [
      usage(2) + usage(6) + textLoop,
      usage(2) + textLoop + usage(6),
      textLoop + usage(6).replace(',"total_tokens":16', "")
    ]) {
      const result = await replay([frame, done])
      expect(result.usage).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ total_tokens: 16 }))
    }
    const partial = 'data: {"choices":[],"usage":{"completion_tokens":6}}\n\n'
    expect((await replay([partial + textLoop, done])).usage).toHaveBeenCalledExactlyOnceWith({
      completion_tokens: 6, total_tokens: 6
    })
    expect((await replay([usage(2) + partial + textLoop, done])).usage).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ prompt_tokens: 10, completion_tokens: 6, total_tokens: 16 })
    )
    expect((await replay([textLoop, done])).usage).not.toHaveBeenCalled()
  })

  it("keeps long-lived HTTP resources from inheriting a guarded run", async () => {
    const contexts: boolean[][] = []
    const connected = (source: ReadableStreamDefaultController<Uint8Array>) => {
      contexts.push([!!repetitionStream.getStore(), !!langchain.getRunnableConfig()])
      source.close()
    }
    await replay([done], { enabled: false, connected })
    await replay([done], { connected })
    expect(contexts).toEqual([[false, true], [false, false]])
  })

  it("keeps new tasks on the original route while the setting is off", async () => {
    const { backend } = await fileFixture()
    const turn = desktopTurn()
    const observe = vi.spyOn(RepetitionDetector.prototype, "observe")
    const record = vi.spyOn(RepeatedToolResults.prototype, "record")
    const compare = vi.spyOn(RepeatedToolResults.prototype, "consume")
    const compress = vi.spyOn(await import("./repetition-detector"), "isCompressible")
    const result = textLoop + end()
    try {
      configureRepetitionGuard(false)
      expect(areAgentLoopGuardsEnabled()).toBe(true)
      expect(repetitionChannels("1")).toBeUndefined()
      const off = await replay([result], { backend, turn, enabled: !!repetitionChannels() })
      const todos = await replay([batch(5)], { turn, enabled: !!repetitionChannels() })
      expect(todos.requests).toHaveLength(1)
      expect(todos.messages.filter(ToolMessage.isInstance)).toHaveLength(5)
      const reader = vi.fn(() => "original")
      const calls = Array.from({ length: 5 }, (_, i) => tool(i, '{"file":"A"}', "read_file"))
      const tools = await replay([event({ tool_calls: calls }) + end("tool_calls"), unique(done, 2)], {
        turn, reader, enabled: !!repetitionChannels()
      })
      expect(reader).toHaveBeenCalledTimes(5)
      expect(tools.messages.filter(ToolMessage.isInstance)).toHaveLength(5)
      expect(tools.requests).toHaveLength(2)
      expect(off.messages.at(-1)?.content).toBe("draft" + repeated + more)
      expect(off.requests).toHaveLength(1)
      expect(off.reset).not.toHaveBeenCalled()
      for (const probe of [observe, record, compare, compress]) expect(probe).not.toHaveBeenCalled()
    } finally {
      configureRepetitionGuard(true)
    }
    expect(turn.enabled).toBe(false)
    expect(desktopTurn().enabled).toBe(true)
  })

  it.each([false, true])("invalidates pending compression without cancelling the request (reopen=%s)", async reopen => {
    try {
      const check = vi.spyOn(await import("./repetition-detector"), "isCompressible")
      let stream!: ReadableStreamDefaultController<Uint8Array>
      check.mockImplementationOnce(async () => {
        configureRepetitionGuard(false)
        if (reopen) configureRepetitionGuard(true)
        setImmediate(() => {
          stream.enqueue(encoder.encode(event({ content: "kept" }) + end()))
          stream.close()
        })
        return true
      })
      const result = await replay([event({ content: repeated })], {
        connected(source) { stream = source }
      })
      expect(result.messages.at(-1)?.content).toBe(repeated + "kept")
      expect(result.requests).toHaveLength(1)
      expect(result.cancel).not.toHaveBeenCalled()
      expect(result.reset).not.toHaveBeenCalled()
      expect(result.turn.enabled).toBe(false)
      expect(check).toHaveBeenCalledOnce()
    } finally {
      configureRepetitionGuard(true)
    }
  })

  it.each([0,5])("leaves a write and five reads intact with the write at %i", async position => {
    const { root, backend, mutations, approve } = await fileFixture()
    const a = join(root,"a.txt"), b = join(root,"b.txt")
    await writeFile(b,"normal")
    const reads = vi.spyOn(backend,"read")
    const calls = Array.from({length:6}, (_,i) => i === position
      ? tool(i, JSON.stringify({file_path:a,content:"saved"}), "write_file")
      : tool(i, JSON.stringify({file_path:b}), "read_file"))
    const result = await replay([event({tool_calls:calls}) + end("tool_calls"), unique(done,2)],{backend})
    expect(result.turn.repeatedBatches).toBe(1)
    expect(result.turn.total).toBe(0)
    expect(result.messages.filter(ToolMessage.isInstance)).toHaveLength(6)
    expect(mutations).toHaveBeenCalledOnce()
    expect(approve).toHaveBeenCalledOnce()
    expect(reads).toHaveBeenCalledTimes(5)
    expect(await readFile(a,"utf8")).toBe("saved")
  })

  it("protects desktop runs without setup and honors channel and global rollbacks", () => {
    const defaults = new Set([
      "batch", "truncation", "results", "text", "reasoning", "tool_input", "multi", "goal", "workflow", "team"
    ])
    vi.stubEnv("CMB_AGENT_REPETITION_GUARD", undefined)
    expect(repetitionChannels()).toEqual(defaults)
    vi.stubEnv("CMB_AGENT_REPETITION_GUARD", "")
    expect(repetitionChannels()).toEqual(defaults)
    expect(repetitionChannels("1")).toEqual(new Set([...defaults, "goal", "workflow", "team"]))
    expect(repetitionChannels("text,team")).toEqual(new Set(["text", "team"]))
    expect(repetitionChannels("batch,truncation,results")).toEqual(
      new Set(["batch", "truncation", "results"])
    )
    expect(repetitionChannels("0")).toBeUndefined()
    expect(repetitionChannels("unknown")).toBeUndefined()
    expect(repetitionChannels("text,batch")).toEqual(new Set(["text", "batch"]))
    vi.stubEnv("CMB_AGENT_LOOP_GUARDS", "off")
    expect(repetitionChannels()).toBeUndefined()
    expect(repetitionChannels("1")).toBeUndefined()
    expect(repetitionChannels("text,reasoning,tool_input")).toBeUndefined()
  })
})

describe("stream reviews through the model middleware", () => {
  afterEach(() => vi.unstubAllGlobals())

  const garbage = event({ content: "�".repeat(192) })
  const active = () => new AbortController().signal
  const reviewTurn = () => new RepetitionTurn(repetitionChannels()!, {
    repetition: active(), garbled: active(), decision: mockDecisionTurn()
  })

  it("reviews all three repeated SQL streams and stops without a fourth request", async () => {
    const turn = reviewTurn()
    const choices = ["degraded_repetition", "garbled_output", "valid_repetitive_content"]
    const send = vi.fn(async () =>
      Response.json({
        model: "flash",
        answers: [choiceAnswer("health", "degraded_repetition", 0.96, choices)]
      })
    )
    vi.stubGlobal("fetch", send)
    const sql = event({ content: "INSERT INTO demo VALUES (1, 'ACTIVE');\n".repeat(120) })
    const reset = vi.fn()
    await expect(replay([sql, sql, sql], { turn, onReset: reset })).rejects.toThrow("模型重复生成")
    expect(send).toHaveBeenCalledTimes(3)
    expect(reset).toHaveBeenCalledTimes(3)
    expect(turn.total).toBe(2)
  })

  it("recovers a stalled stream after review without waiting for a new event", async () => {
    const send = vi.fn(async () => {
      await new Promise(resolve => setTimeout(resolve, 50))
      return Response.json({
        model: "flash",
        answers: [choiceAnswer("health", "degraded_repetition", 0.96, [
          "degraded_repetition", "garbled_output", "valid_repetitive_content"
        ])]
      })
    })
    vi.stubGlobal("fetch", send)
    const turn = reviewTurn()
    const ids = { threadId: "replay", runId: "model-review" }
    turn.checks.log = new StreamHealthLog(ids, "active")
    turn.checks.decision!.trace = ids
    const info = vi.spyOn(console, "info").mockImplementation(() => undefined)
    const result = await replay([textLoop, done], { turn })
    turn.checks.log.finish("completed")
    const events = info.mock.calls.filter(([tag]) => tag === "[Decision]").map(([, data]) => data)
    // Both local hits are logged even while the same review is pending.
    expect(events.map((e) => e.event)).toEqual([
      "local_hit",
      "review_started",
      "local_hit",
      "review_result",
      "discard",
      "retry",
      "retry_accepted",
      "turn_summary"
    ])
    for (const e of events.slice(0, 6)) {
      expect(e).toMatchObject({ ...ids, streamId: events[0].streamId })
    }
    expect(events[4].actionSource).toBe("model")
    expect(events[0].observedChars).toBe(4000)
    expect(events[6].streamId).not.toBe(events[0].streamId)
    expect(events[6]).toMatchObject({
      finishReason: "stop",
      elapsedMs: expect.any(Number),
      textChars: 4,
      reasoningChars: 0,
      toolCallCount: 0,
      invalidToolCallCount: 0
    })
    expect(events.at(-1)).toMatchObject({
      ...ids,
      outcome: "completed",
      durationMs: expect.any(Number),
      repetitionHits: 2,
      modelReviews: 1,
      modelAborts: 1,
      retries: 1,
      recoveries: 1,
      discards: 1
    })
    expect(JSON.stringify(events)).not.toContain(repeated)
    expect(send).toHaveBeenCalledOnce()
    expect(result.cancel).toHaveBeenCalledOnce()
    expect(result.reset).toHaveBeenCalledOnce()
    expect(result.requests[1]).toEqual(result.requests[0])
    expect(result.messages.at(-1)?.content).toBe("done")
  })

  it("keeps delivering chunks and cancels a review on a normal finish", async () => {
    let source!: ReadableStreamDefaultController<Uint8Array>
    const send = vi.fn<typeof fetch>((_, init) => new Promise<Response>((_, reject) => {
      init?.signal?.addEventListener("abort", () => reject(new Error("cancelled")))
      source.enqueue(encoder.encode(event({ content: "kept" }) + end()))
      source.close()
    }))
    vi.stubGlobal("fetch", send)
    const result = await replay([textSignal], { turn: reviewTurn(), connected: c => { source = c } })
    expect(send.mock.calls[0][1]?.signal?.aborted).toBe(true)
    expect(result.reset).not.toHaveBeenCalled()
    expect(result.messages.at(-1)?.content).toBe("draft" + repeated + "kept")
  })

  it("keeps an unfinished tool out of the graph and shares the two resends across detectors", async () => {
    const turn = new RepetitionTurn(repetitionChannels()!, { repetition: active(), garbled: active() })
    const draft = event({ tool_calls: [tool(0, "{", "read_file")] }) + garbage
    const result = await replay([draft, textLoop, done], { turn })
    expect(result.requests).toHaveLength(3)
    expect(result.messages.at(-1)?.content).toBe("done")
    expect(JSON.stringify(result.messages)).not.toContain("read_file")
    expect(turn.total).toBe(2)
    expect(turn.canRetry).toBe(false)
  })

  it("only checks for garbled output when loop protection is disabled", async () => {
    const checks = { garbled: active() }
    const turn = new RepetitionTurn(repetitionChannels("1", checks)!, checks)
    const scan = vi.spyOn(RepetitionDetector.prototype, "observe")
    const calls = Array.from({ length: 5 }, (_, i) => tool(i, '{"file":"A"}', "read_file"))
    const batch = event({ tool_calls: calls }) + end("tool_calls")
    const result = await replay([garbage, batch, unique(done, 2)], { turn })
    expect(result.requests).toHaveLength(3)
    expect(result.messages.filter(ToolMessage.isInstance)).toHaveLength(5)
    expect(scan).not.toHaveBeenCalled()
    expect(turn.total).toBe(1)
  })
})

describe("transport races", () => {
  const heartbeat = ":keep-alive\n\n"
  const buffered =
    (...blocks: string[]): ReplayOptions["connected"] =>
    (source, n) => {
      if (n === 1) {
        for (const block of blocks) source.enqueue(encoder.encode(block))
        // Keep raw EOF behind the buffered writes while the SDK processes the first.
        for (let i = 0; i < 8; i++) source.enqueue(encoder.encode(heartbeat))
      }
      source.close()
    }

  it.each([
    ["DONE", "data: [DONE]\n\n", ""],
    ["finish reason", event({}, "stop"), ""]
  ])("preserves %s already received in the next block", async (_, second, suffix) => {
    const result = await replay([textLoop, done], { connected: buffered(second) })
    expect(result.turn.total).toBe(0)
    expect(result.requests).toHaveLength(1)
    expect(result.messages.at(-1)?.content).toBe("draft" + repeated + more + suffix)
    expect(result.diagnostics).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({
        bytes: encoder.encode(textLoop + second + heartbeat.repeat(8)).byteLength,
        dataEvents: 4
      })
    )
  })

  const failure = 'data: {"error":{"message":"original stream error"}}\n\n'
  it.each([
    ["in the next block", failure],
    ["behind a heartbeat", heartbeat, failure],
    ["split across writes", failure.slice(0, 6), failure.slice(6, 16), failure.slice(16)]
  ])("preserves an SDK error already received %s", async (_, ...blocks) => {
    const turn = desktopTurn()
    const connected = buffered(...blocks)
    await expect(replay([textLoop, done], { turn, connected })).rejects.toThrow(
      "original stream error"
    )
    expect(turn.total).toBe(0)
  })

  for (const Adapter of adapters) {
    it.each([
      [textSignal, "write_file", { file_path: "a.txt", content: "new" }],
      [
        event({ reasoning_content: repeated }),
        "edit_file",
        { file_path: "a.txt", old_string: "a", new_string: "b" }
      ]
    ] as const)(
      `discards a pending file proposal after text or reasoning on ${Adapter.name} (#%#)`,
      async (prefix, name, args) => {
        // The SDK sees the proposal in the same block, before any finish event.
        const proposal = event({ tool_calls: [tool(0, JSON.stringify(args), name)] })
        const result = await replay([prefix + proposal, done], { Adapter })
        expect(result.reset).toHaveBeenCalledExactlyOnceWith()
        expect(result.requests).toHaveLength(2)
        expect(result.requests[1]).toEqual(result.requests[0])
        expect(result.messages.map((m) => m.content)).toEqual(["do work", "done"])
      }
    )
  }

  it("resets a discarded read once", async () => {
    const read = event({ tool_calls: [tool(0, '{"file":"A"}', "read_file")] })
    const result = await replay([textSignal + read, done])
    expect(result.reset).toHaveBeenCalledExactlyOnceWith()
  })

  it("keeps a buffered file write behind empty deltas and approves it once", async () => {
    const { root, backend, approve, mutations } = await fileFixture()
    const path = join(root, "summary.txt")
    const call = tool(0, JSON.stringify({ file_path: path, content: "kept" }), "write_file")
    const result = await replay([textLoop, unique(done, 2)], {
      backend,
      connected: buffered(
        event({ content: "" }),
        event({}),
        event({ tool_calls: [call] }),
        end("tool_calls")
      )
    })
    expect(result.turn.total).toBe(0)
    expect(result.reset).not.toHaveBeenCalled()
    expect(approve).toHaveBeenCalledOnce()
    expect(mutations).toHaveBeenCalledOnce()
    expect(await readFile(path, "utf8")).toBe("kept")
  })

  it.each([2, 3])("preserves a tool proposal split across %i buffered writes", async (count) => {
    const proposal = event({ tool_calls: [tool(0, '{"file":"A"}', "read_file")] })
    const parts = Array.from({ length: count - 1 }, (_, i) => proposal.slice(i * 40, (i + 1) * 40))
    const connected = buffered(...parts, proposal.slice(parts.length * 40) + end("tool_calls"))
    const reader = vi.fn(() => "original")
    const result = await replay([textLoop, unique(done, 2)], { connected, reader })
    expect(result.turn.total).toBe(0)
    expect(reader).toHaveBeenCalledExactlyOnceWith("A")
  })

  it("resumes detection if the split event is itself more repetition", async () => {
    const next = event({ content: more })
    const result = await replay([textLoop, done], {
      connected(source, n) {
        if (n !== 1) return source.close()
        for (const part of [next.slice(0, 6), next.slice(6, 16), next.slice(16)])
          source.enqueue(encoder.encode(part))
      }
    })
    expect(result.cancel).toHaveBeenCalledOnce()
    expect(result.turn.total).toBe(1)
    expect(result.requests[1]).toEqual(result.requests[0])
  })

  it.each(adapters.map((Adapter) => ({ Adapter, name: Adapter.name })))(
    "recovers on $name when every block ends inside the next SSE event",
    async ({ Adapter }) => {
      const next = event({ content: more })
      const prefix = "data: "
      const block = encoder.encode(next.slice(prefix.length) + prefix)
      const result = await replay([textSignal + prefix, done], {
        Adapter,
        connected(source, n) {
          if (n !== 1) return source.close()
          // Keep the last event open. Recovery must not need another byte or EOF.
          for (let i = 0; i < 4; i++) source.enqueue(block)
        }
      })
      expect(result.cancel).toHaveBeenCalledOnce()
      expect(result.reset).toHaveBeenCalledOnce()
      expect(result.requests).toHaveLength(2)
      expect(result.requests[1]).toEqual(result.requests[0])
      expect(result.messages.map((m) => m.content)).toEqual(["do work", "done"])
    }
  )

  it.each([false, true])(
    "applies the first complete window even with a partial next event (raw hit %s)",
    async (hit) => {
      const rows = "abc".repeat(1350)
      const prefix = "data: "
      const check = vi.spyOn(await import("./repetition-detector"), "isCompressible").mockResolvedValueOnce(hit)
      const result = await replay([event({ content: rows }) + prefix, done], {
        connected(source, n) {
          if (n === 2) return source.close()
          if (!hit) setTimeout(() => {
            source.enqueue(encoder.encode(end().slice(prefix.length)))
            source.close()
          }, 100)
        }
      })
      expect(check).toHaveBeenCalledOnce()
      expect(result.turn.total).toBe(hit ? 1 : 0)
      expect(result.messages.at(-1)?.content).toBe(hit ? "done" : rows)
    }
  )

  it("preserves a BOM-prefixed SDK error in the same open network block", async () => {
    const turn = desktopTurn()
    // No [DONE] or EOF to suppress a discard independently of the error.
    const failure = '\uFEFFdata: {"error":{"message":"original stream error"}}\n\n'
    await expect(replay([textLoop + failure, done], { turn })).rejects.toThrow(
      "original stream error"
    )
    expect(turn.total).toBe(0)
  })

  it.each(["text", "reasoning", "tool"])("interrupts continuous %s when the network stays ahead of the SDK", async kind => {
    const part = "Repeat. ".repeat(10)
    const frame = event(kind === "tool"
      ? { tool_calls: [{ index: 0, id: "A", function: { arguments: part } }] }
      : kind === "text" ? { content: part } : { reasoning_content: part })
    const result = await replay([frame, done], {
      connected: buffered(...Array(150).fill(frame), end())
    })
    expect(result.reset).toHaveBeenCalledOnce()
    expect(result.requests[1]).toEqual(result.requests[0])
    expect(result.messages.at(-1)?.content).toBe("done")
  })

  it("releases a backlogged response when the user stops during a window check", async () => {
    const stop = new AbortController()
    let body!: ReadableStreamDefaultController<Uint8Array>
    vi.spyOn(await import("./repetition-detector"), "isCompressible").mockImplementationOnce(
      () => new Promise(resolve => setImmediate(() => {
        stop.abort()
        resolve(false)
      }))
    )
    await expect(replay([textLoop], {
      signal: stop.signal,
      connected(source) {
        body = source
        for (let i = 0; i < 8; i++) source.enqueue(encoder.encode(heartbeat))
      }
    })).rejects.toMatchObject({ name: "AbortError" })
    await vi.waitFor(() => expect(body.desiredSize).toBe(0))
  })

  it.each(["repeated text", "heartbeats"])(
    "cancels a fast producer with queued %s",
    async (kind) => {
      const next = kind === "heartbeats" ? heartbeat : event({ content: more })
      const result = await replay([textLoop, done], {
        connected: (source, n) => {
          if (n === 1) {
            for (let i = 0; i < 8; i++) source.enqueue(encoder.encode(next))
          } else source.close()
        }
      })
      expect(result.cancel).toHaveBeenCalledOnce()
      expect(result.requests).toHaveLength(2)
      expect(result.requests[1]).toEqual(result.requests[0])
      expect(result.messages.at(-1)?.content).toBe("done")
    }
  )

  it.each([true,false])("documents the tradeoff for a tool not yet received (enabled=%s)", async (enabled) => {
    const call = tool(0, JSON.stringify({ file: repeated }), "read_file")
    const params = call.function.arguments
    for (const [prefix, rest] of [
      [textSignal, event({ tool_calls: [call] })],
      [event({ reasoning_content: repeated }), event({ tool_calls: [call] })],
      [
        event({ tool_calls: [tool(0, params.slice(0, -2), "read_file")] }),
        event({ tool_calls: [{ index: 0, function: { arguments: params.slice(-2) } }] })
      ]
    ]) {
      const reader = vi.fn(() => "read once")
      const result = await replay([prefix, unique(done, 2)], {
        reader, enabled,
        connected: (source, n) => {
          if (n === 1)
            setTimeout(() => {
              if (source.desiredSize !== null && source.desiredSize !== 0) {
                source.enqueue(encoder.encode(rest + end("tool_calls")))
                source.close()
              }
            }, 120)
          else source.close()
        }
      })
      if (enabled) expect(reader).not.toHaveBeenCalled()
      else expect(reader).toHaveBeenCalledExactlyOnceWith(repeated)
      expect(result.turn.total).toBe(enabled ? 1 : 0)
      expect(result.requests).toHaveLength(2)
    }
  })

  it("uses the last received event even while the SDK is behind", async () => {
    const unclosed = event({ tool_calls: [tool(0, '{"file":"' + repeated, "read_file")] })
    const closed = event({ tool_calls: [{ index: 0, function: { arguments: '"}' } }] })
    const reader = vi.fn(() => "ok")
    const { turn } = await replay([unclosed + closed + end("tool_calls"), unique(done, 1)], {
      reader
    })
    expect(reader).toHaveBeenCalledExactlyOnceWith(repeated)
    expect(turn.total).toBe(0)
    const terminal = await replay([textSignal + "data: [DONE]\n\n"], {
      // The OpenAI SDK still reads to EOF after [DONE].
      connected: (source) => {
        setTimeout(() => source.close(), 40)
      }
    })
    expect(terminal.turn.total).toBe(0)
    expect(terminal.messages.at(-1)?.content).toBe("draft" + repeated)
    const continuing = await replay([textSignal + event({ content: repeated }) + ":ping\n\n", done])
    expect(continuing.turn.total).toBe(1)
  })

  it("rechecks a short delta arriving after confirmation but before draft delivery resumes", async () => {
    let source!: ReadableStreamDefaultController<Uint8Array>
    const observe = RepetitionDetector.prototype.observe
    let injected = false
    vi.spyOn(RepetitionDetector.prototype, "observe").mockImplementation(function (
      this: RepetitionDetector,
      ...args
    ) {
      return observe.apply(this, args)?.then((hit) => {
        if (hit && !injected) {
          injected = true
          source.enqueue(encoder.encode(event({ content: "Go. Emit. Now. " })))
        }
        return hit
      })
    })
    const result = await replay([event({ content: repeated }) + event({ content: more }), done], {
      connected: (controller, n) => {
        if (n === 1) source = controller
        else controller.close()
      }
    })
    expect(injected).toBe(true)
    expect(result.turn.total).toBe(1)
    expect(result.messages.at(-1)?.content).toBe("done")
  })

  it.each(["event: message\n", "event:chat.completion.chunk\n", "\uFEFF"])(
    "recovers ordinary Chat Completions deltas with an SSE prefix (%j)",
    async (prefix) => {
      const named = textLoop.replaceAll("data:", prefix + "data:")
      const { turn, requests, messages, reset } = await replay([named, done])
      expect(turn.total).toBe(1)
      expect(reset).toHaveBeenCalledOnce()
      expect(requests[1]).toEqual(requests[0])
      expect(messages.at(-1)?.content).toBe("done")
    }
  )

  it.each([
    "data:\n\n",
    "event: error\n\n",
    "event: message\n\n",
    "data: invalid\n\n",
    'data: {"error":{"message":"wrong"}}\n\n'
  ])("does not hide a later SDK error in the same chunk: %s", async (err) => {
    const turn = desktopTurn()
    const answer = textLoop + err + "data: [DONE]\n\n"
    const outcome = await replay([answer], { turn }).catch((e) => String(e))
    const original = await replay([answer], { enabled: false }).catch((e) => String(e))
    expect(turn.total).toBe(0)
    expect(typeof outcome).toBe(typeof original)
    if (typeof original === "string") expect(outcome).toEqual(original)
  })

  it.each([
    "disconnect",
    "heartbeat then disconnect",
    "stop",
    "lost lease",
    "pending input",
    "compression error"
  ])("does not resend on %s during compression", async (reason) => {
    const controller = new AbortController()
    const turn = desktopTurn()
    let connected!: ReadableStreamDefaultController<Uint8Array>
    const observe = RepetitionDetector.prototype.observe
    let triggered = false
    vi.spyOn(RepetitionDetector.prototype, "observe").mockImplementation(function (
      this: RepetitionDetector,
      ...args
    ) {
      const check = observe.apply(this, args)
      if (!check || triggered) return check
      triggered = true
      if (reason === "stop") controller.abort()
      else if (reason.endsWith("disconnect")) {
        if (reason.startsWith("heartbeat")) {
          // The pipe is still writing queued bytes when the raw body fails.
          for (let i = 0; i < 4; i++) connected.enqueue(encoder.encode(":keep-alive\n\n"))
          setImmediate(() => connected.error(new Error("source disconnected")))
          return check.then(async (hit) => {
            await new Promise((resolve) => setTimeout(resolve, 40))
            return hit
          })
        }
        connected.error(new Error("source disconnected"))
      } else {
        setTimeout(() => {
          if (connected.desiredSize === null || connected.desiredSize === 0) return
          connected.enqueue(encoder.encode(end()))
          connected.close()
        }, 30)
        if (reason === "compression error") return Promise.reject(new Error("zlib failed"))
      }
      return check
    })
    const result = await replay([textLoop], {
      turn,
      signal: AbortSignal.any([controller.signal, AbortSignal.timeout(3500)]),
      connected: (source) => {
        connected = source
      },
      active: () => !(triggered && reason === "lost lease"),
      pending: () => triggered && reason === "pending input"
    }).catch((e) => e)
    expect(triggered).toBe(true)
    expect(turn.total).toBe(0)
    expect(repetitionFailure(result)).toBeUndefined()
    if (reason.endsWith("disconnect")) expect(String(result)).toContain("source disconnected")
    else if (reason === "stop") expect(result).toBeInstanceOf(Error)
    else expect(result.messages.at(-1).content).toBe("draft" + repeated + more)
  })
})

describe("repetitive truncation at the original completion gate", () => {
  it.each(adapters.map((Adapter) => ({ Adapter, name: Adapter.name })))(
    "keeps the finish signal local to the accepted $name reply",
    async ({ Adapter }) => {
      // The base adapter intentionally omits private reasoning_content from
      // the final message. Its visible pure-reasoning form is inline <think>.
      const thoughts =
        Adapter === ToolCallAwareChatOpenAICompletions
          ? { content: "<think>" + repeated + "</think>" }
          : { reasoning_content: repeated }
      for (const delta of [{ content: repeated }, thoughts]) {
        const { report, requests } = await replay([event(delta) + end("length")], {
          Adapter,
          gate: true
        })
        expect(requests).toHaveLength(1)
        expect(report?.unresolved).toMatchObject({
          defect: "repetitive_truncation",
          recoveredRepetition: true
        })
      }
      const ordinary = event({ content: "An ordinary long answer" }) + end("length")
      const on = await replay([ordinary], { Adapter, gate: true })
      const off = await replay([ordinary], { Adapter, gate: true, enabled: false })
      expect(on.report).toEqual(off.report)
      expect(on.requests).toEqual(off.requests)
      const turn = new RepetitionTurn(new Set(["text", "batch"]))
      turn.step = turn.total = 2
      const cutoff = await replay([event({ content: repeated }) + end("length")], {
        Adapter, turn, gate: true
      })
      expect(cutoff.report?.unresolved).toBeFalsy()
    }
  )

  it("counts a provider's duplicated reasoning once without changing the message", () => {
    for (const text of ["abc".repeat(96), "Abcd ef ".repeat(82)]) {
      const message = new AIMessage({
        content: "<think>" + text + "</think>",
        additional_kwargs: { reasoning: text }
      })
      const check = inspectFinalAssistantMessage(message, { streamFinishReason: "length" })
      expect(check.defect).toBe(text.length < 512 ? "reasoning_only" : "repetitive_truncation")
      expect(inspectFinalAssistantMessage(message).defect).toBe("reasoning_only")
      expect(message.response_metadata).toEqual({})
    }
  })
})
