import type { BrowserWindow } from "electron"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import {
  AIMessage,
  AIMessageChunk,
  HumanMessage,
  ToolMessage,
  type BaseMessage
} from "@langchain/core/messages"
import { afterEach, describe, expect, it, vi } from "vitest"
import { MemorySaver } from "@langchain/langgraph"
import { createAgent, tool } from "langchain"
import { z } from "zod"
import {
  STREAM_MESSAGE_CONTENT_MODE_KEY,
  STREAM_MESSAGE_REASONING_MODE_KEY,
  STREAM_TOOL_CALL_ARGS_MODE_KEY
} from "../../shared/stream-message-wire-mode"
import { LocalSandbox } from "../agent/local-sandbox"
import { createManagedTransportAgentRunDelivery } from "../agent/managed-transport-delivery"
import type { SchedulerRendererEvent } from "../agent/stream-converter"
import { waitForToolApproval, registerToolConcurrency } from "../agent/tool-admission"
import { createGradedToolConcurrencyMiddleware, createDeepAgent, getModelInstance, pendingApprovals } from "../agent/runtime"
import { configureRepetitionGuard } from "../../shared/agent-runtime-limits"
import {
  RepetitionRun,
  RepetitionTurn,
  RepetitionRecoveryError,
  repetitionChannels
} from "../agent/repetition-recovery"
import { clearTurnCompletionGateState } from "../agent/turn-completion-integrity"
import {
  buildModelRetryHooks,
  buildDesktopRunHooks,
  createDesktopStreamSerializer,
  createRepetitionReplay,
  desktopRepetitionRun,
  graphStillHasImageWork,
  emitErrorDetail,
  persistAndForwardPhysicalRunStreamChunk,
  resetFailedStreamAttempt,
  retryStreamAfterDisconnect
} from "./agent"
import {
  clearCurrentRunMessageQueue,
  createCurrentRunMessageQueueMiddleware,
  queueCurrentRunMessage,
  setCurrentRunMessageQueueOwner
} from "../agent/current-run-message-queue"
import { extractErrorDetail, isRetryableApiError } from "../agent/failover"
import * as db from "../db"
import {
  createSerializedValuesMessageAccumulator,
  createStreamDataSerializer,
  sanitizeStreamDataForRenderer
} from "./stream-data-serialization"

const storage = vi.hoisted(() => ({ dbPath: "" }))
vi.mock("electron", async (importOriginal) => ({
  ...(await importOriginal<typeof import("electron")>()),
  BrowserWindow: { getAllWindows: () => [] }
}))
vi.mock("../storage", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../storage")>()),
  getDbPath: () => storage.dbPath,
  getMemorySessionOptInMigrationState: () => ({ migrated: true })
}))

function fakeWindow(sent: unknown[]): BrowserWindow {
  return {
    isDestroyed: () => false,
    webContents: {
      isDestroyed: () => false,
      send: (_channel: string, payload: unknown) => sent.push(payload)
    }
  } as unknown as BrowserWindow
}

it("keeps text and completed siblings visible during task preview and clears partial JSON on retry", ({ onTestFinished }) => {
  const sent: unknown[] = []
  const window = fakeWindow(sent)
  setCurrentRunMessageQueueOwner("thread", "preview")
  onTestFinished(() => clearCurrentRunMessageQueue("thread", "preview"))
  const run = desktopRepetitionRun(
    new RepetitionTurn(repetitionChannels()!), window, "agent", "thread", "preview", new AbortController().signal
  )!
  const serialize = createDesktopStreamSerializer(run, () =>
    resetFailedStreamAttempt(window, "agent", "thread", "preview", [], new Set())
  )
  const push = (draft: { discarded: boolean; deferTask: boolean }, args: string, first = false, index = 0) => {
    const chunk = new AIMessageChunk({
      id: "reply", content: "", tool_call_chunks: [
        { index, args, ...(first && { name: "task", id: index ? "other" : "call" }), type: "tool_call_chunk" }
      ]
    })
    run.chunks.set(chunk, draft)
    expect(serialize("messages", [chunk, { langgraph_checkpoint_ns: "model:2" }])).toBeUndefined()
  }
  const draft = { discarded: false, deferTask: true }
  const text = (content: string) => {
    const chunk = new AIMessageChunk({ id: "reply", content })
    run.chunks.set(chunk, draft)
    expect(serialize("messages", [chunk, {}])?.data).toMatchObject([{ kwargs: { content } }, {}])
  }
  text("before ")
  push(draft, "", true)
  text("during ")
  expect(sent).toMatchObject([{ deferSubagents: true, data: [
    { kwargs: { id: "reply", tool_calls: [{ name: "task", id: "call", args: {} }] } },
    { langgraph_checkpoint_ns: "model:2" }
  ] }])
  for (const part of '{"description":"discard') push(draft, part)
  expect(sent).toHaveLength(1)
  run.discard({ draft })
  push(draft, '"}')
  const next = { discarded: false, deferTask: true }
  push(next, '{"description":', true)
  push(next, '"kept"}')
  push(next, "\n")
  expect(sent).toHaveLength(4)
  expect(sent[1]).toMatchObject({ type: "custom", data: { type: "stream_retry_reset" } })
  expect(sent[3]).toMatchObject({ data: [
    { kwargs: { id: "reply", tool_calls: [{ id: "call", args: { description: "kept" } }] } }, {}
  ] })
  push(next, '{"description":"second"}', true, 1)
  expect(sent[4]).toMatchObject({ data: [
    { kwargs: { tool_calls: [{ id: "other", args: { description: "second" } }] } }, {}
  ] })
  for (const part of [{ name: "task" }, { id: "  " }, { id: "late-id" }]) {
    const chunk = new AIMessageChunk({
      id: "reply", content: "", tool_call_chunks: [{ index: 2, ...part, args: "", type: "tool_call_chunk" }]
    })
    run.chunks.set(chunk, next)
    serialize("messages", [chunk, {}])
  }
  expect(sent).toHaveLength(6)
  expect(sent[5]).toMatchObject({ data: [
    { kwargs: { tool_calls: [{ id: "late-id", name: "task", args: {} }] } }, {}
  ] })
  const sibling = new AIMessageChunk({
    id: "reply", content: "", tool_call_chunks: [
      { index: 3, name: "read_file", id: "read", args: '{"file_path":"a"}', type: "tool_call_chunk" }
    ]
  })
  run.chunks.set(sibling, next)
  serialize("messages", [sibling, {}])
  expect(sent[6]).toMatchObject({ deferSubagents: true, data: [
    { kwargs: { tool_calls: [{ id: "read", name: "read_file", args: { file_path: "a" } }] } }, {}
  ] })
  run.discard({ draft: next })
})

it("accounts discarded usage once even when rollback fails or a continuation has no tracer", () => {
  const info = vi.spyOn(console, "info").mockImplementation(() => {})
  const recordModelCall = vi.fn()
  const usage = {
    prompt_tokens: 10, completion_tokens: 6, total_tokens: 16,
    prompt_tokens_details: { cached_tokens: 3 }
  }
  const totals = { inputTokens: 10, outputTokens: 6, totalTokens: 16, cacheReadTokens: 3 }
  try {
    for (const tracer of [{ recordModelCall }, undefined]) {
      const signal = new AbortController().signal
      const run = desktopRepetitionRun(
        new RepetitionTurn(repetitionChannels()!), fakeWindow([]), "agent", "thread", "run", signal, tracer
      )!
      run.hooks.active = () => true
      const chunk = {}
      const draft = { discarded: false, deferTask: false }
      run.beginStream(() => { throw new Error("rollback failed") })
      run.chunks.set(chunk, draft)
      run.skipFrame("messages", [chunk])
      expect(() => run.discard({ draft, usage })).toThrow(RepetitionRecoveryError)
    }
    expect(recordModelCall).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
      tokenUsage: expect.objectContaining(totals)
    }))
    expect(info).toHaveBeenCalledExactlyOnceWith(expect.any(String), expect.objectContaining(totals))
  } finally {
    info.mockRestore()
  }
})

it("enables goal activation by default and preserves the turn budget on resume", () => {
  const resume = (turn: RepetitionTurn, goalId?: string) => desktopRepetitionRun(
    turn, fakeWindow([]), "agent", "thread", "run", new AbortController().signal, undefined, goalId
  )
  const turn = new RepetitionTurn(repetitionChannels("1")!)
  turn.total = 8
  turn.step = 1
  try {
    vi.stubEnv("CMB_AGENT_REPETITION_GUARD", undefined)
    const ordinary = new RepetitionTurn(repetitionChannels()!)
    expect(resume(ordinary, "goal")?.turn).toBe(ordinary)
    vi.stubEnv("CMB_AGENT_REPETITION_GUARD", "1")
    expect(resume(ordinary, "goal")?.turn).toBe(ordinary)
    expect(resume(turn, "goal")?.turn).toMatchObject({ total: 8, step: 1 })
    vi.stubEnv("CMB_AGENT_REPETITION_GUARD", "text")
    expect(resume(turn, "goal")).toBeUndefined()
    expect(resume(new RepetitionTurn(new Set(["text"])))?.streaming).toBe(true)
  } finally {
    vi.unstubAllEnvs()
  }
})

it("keeps only an outstanding resend eligible for settlement on manual reconnect", () => {
  const turn = new RepetitionTurn(repetitionChannels("1")!)
  const resume = () => desktopRepetitionRun(turn, fakeWindow([]), "agent", "T", "run", new AbortController().signal)
  try {
    configureRepetitionGuard(false)
    expect(resume()).toBeUndefined()
    turn.retrying = true
    expect(resume()?.turn).toBe(turn)
    configureRepetitionGuard(true)
    expect(resume()?.turn.enabled).toBe(false)
    turn.retrying = false
    expect(resume()).toBeUndefined()
  } finally {
    configureRepetitionGuard(true)
  }
})

it.each(["T__wf_run_a1", "T__worker__B"])("settles a terminal image despite a separate approval for %s", async runtimeThreadId => {
  const approval = { runtimeThreadId, threadId: "T", resolve: vi.fn(), request: {} as never, targetWebContentsIds: [] }
  pendingApprovals.set("child", approval)
  const check = (next: string[], interrupts: unknown[] = []) =>
    graphStillHasImageWork("T", async () => ({ next, tasks: [{ interrupts }] }), next.length > 0)
  try {
    expect(await check([])).toBe(false)
    expect(await check(["model_request"])).toBe(false)
    expect(await check(["model_request"], [{}])).toBe(true)
    expect(await check(["model_request", "tools"])).toBe(true)
    expect(approval.resolve).not.toHaveBeenCalled()
    approval.runtimeThreadId = "T"
    expect(await check(["model_request"])).toBe(true)
  } finally {
    pendingApprovals.delete("child")
  }
})

it("observes independent reads, actual admission order and cancellation without leaking arguments", async () => {
  const events: unknown[] = []
  const hooks = buildDesktopRunHooks(fakeWindow(events), "phases", () => true, undefined, "normal")
  const middleware = createGradedToolConcurrencyMiddleware("phase-test", undefined, hooks)
  const wrap = middleware.wrapToolCall as unknown as (
    req: object, next: () => Promise<string>
  ) => Promise<string>
  const calls = ["read_file", "read_file", "execute", "grep", "isolated"].map((name, slot) => ({
    id: "id-" + slot, name, args: { secret: "private argument" }
  }))
  const parent = new AIMessage({ id: "a", content: "", tool_calls: calls })
  const cancel = new AbortController()
  const invoke = (slot: number, next: () => Promise<string>) => wrap({
    toolCall: { ...calls[slot] }, state: { messages: [parent] },
    runtime: { signal: slot === 3 ? cancel.signal : undefined, configurable: { checkpoint_ns: "tools:" + slot } },
    tool: slot === 4 ? registerToolConcurrency({ name: "isolated" }, "independent") : undefined
  }, next)
  let release!: () => void
  const held = new Promise<void>(resolve => { release = resolve })
  const slow = invoke(0, async () => { await held; return "slow" })
  const fast = invoke(1, async () => "fast")
  const writer = invoke(2, async () => "write")
  const blocked = vi.fn(async () => "unexpected")
  const queued = invoke(3, blocked)
  const phases = (slot: number) => events.flatMap(event => {
    const { data } = event as { data: { invocation: { slot: number }; toolPhase: string } }
    return data.invocation.slot === slot ? [data.toolPhase] : []
  })
  try {
    expect(await fast).toBe("fast")
    expect(await invoke(4, async () => "independent")).toBe("independent")
    expect(phases(0)).toEqual(["admitting", "running"])
    expect(phases(1)).toEqual(["admitting", "running"])
    expect(phases(2)).toEqual(["admitting"])
    expect(phases(4)).toEqual(["running"])
    cancel.abort()
    await expect(queued).rejects.toThrow()
    expect(phases(3)).toEqual(["admitting"])
    expect(blocked).not.toHaveBeenCalled()
  } finally {
    release()
    await Promise.all([slow, writer])
  }
  expect(phases(2)).toEqual(["admitting", "running"])
  expect(events[0]).toEqual({ type: "custom", data: {
    type: "tool_phase", invocation: { parentId: "a", callId: "id-0", slot: 0, checkpointNs: "tools:0" }, toolPhase: "admitting"
  } })
  expect(JSON.stringify(events)).not.toContain("private argument")
})

it("mirrors only Bot main tool phases and attributes early sibling results before the next values frame", async () => {
  const events: SchedulerRendererEvent[] = []
  const channel = "agent:stream:phase-bot"
  const { window, send, finish } = createManagedTransportAgentRunDelivery({
    mirror: (_, event) => events.push(event)
  })
  let live = true
  expect(buildDesktopRunHooks(window, channel, () => true, undefined, "normal").observeTool).toBeUndefined()
  expect(buildDesktopRunHooks(window, channel, () => true, "feature", "normal").observeTool).toBeUndefined()
  expect(buildDesktopRunHooks(fakeWindow([]), channel, () => true, undefined, "bot").observeTool).toBeUndefined()
  const hooks = buildDesktopRunHooks(window, channel, () => live, "phase-bot", "bot")
  const gate = createGradedToolConcurrencyMiddleware("phase-bot", undefined, hooks)
  const wrap = gate.wrapToolCall as unknown as (req: object, next: () => Promise<string>) => Promise<string>
  const calls = ["read_file", "execute", "task"].map((name, index) => ({
    id: "call-" + index, name, args: { command: "private-value" }
  }))
  const parent = new AIMessage({ id: "assistant", content: "", tool_calls: calls })
  const invoke = (index: number, next: () => Promise<string>) => wrap({
    state: { messages: [parent] }, toolCall: calls[index],
    runtime: { configurable: { checkpoint_ns: "tools:step" + index } }
  }, next)
  const release = Promise.withResolvers<string>()
  const running = invoke(0, () => release.promise)
  const queued = invoke(1, async () => "written")
  try {
    await invoke(2, async () => "child")
    await new Promise(resolve => setImmediate(resolve))
    expect(events[0].type).toBe("started")
    expect(events.filter(e => e.type === "custom").map(e => e.data.toolPhase))
      .toEqual(["admitting", "admitting", "running"])
    expect(JSON.stringify(events)).not.toContain("private-value")
    const receive = (ns: string, id: string, owner?: string, index = 0) => send(channel, {
      type: "stream", mode: "messages", data: [
        { id: ["ToolMessage"], kwargs: { id, name: calls[index].name, tool_call_id: calls[index].id, content: "private result" } },
        { langgraph_checkpoint_ns: ns, cmb_subagent_owner_tool_call_id: owner }
      ]
    })
    receive("tools:step0|tools:child", "nested")
    receive("tools:step0", "owned", "child")
    receive("tools:other", "unattributed")
    receive("tools:step0", "early")
    receive("tools:step0", "repeat")
    const returned = () => events.filter(e => e.type === "custom" && e.data.toolPhase === "returned")
    expect(returned()).toEqual([{ type: "custom", data: {
      type: "tool_phase", toolPhase: "returned",
      invocation: { parentId: "assistant", callId: "call-0", slot: 0, checkpointNs: "tools:step0" }
    } }])
    expect(JSON.stringify(events)).not.toContain("private result")
    send(channel, { type: "custom", data: { type: "stream_retry_reset" } })
    receive("tools:step1", "stale", undefined, 1)
    expect(returned()).toHaveLength(1)
    expect(events.some(event => event.type === "tool-message")).toBe(false)
  } finally {
    release.resolve("read")
    await Promise.all([running, queued])
  }
  const previous = hooks.observeTool!({ parentId: "assistant", callId: "old", slot: 1 })
  live = false
  finish?.("phase-bot")
  previous("resuming")
  expect(events.at(-1)?.type).toBe("done")
})

it("observes approval reacquisition only after a competing permit is released", async () => {
  const phases: string[] = []
  const gate = createGradedToolConcurrencyMiddleware("phase-approval", undefined, {
    observeTool: call => phase => {
      if (call.callId === "write") phases.push(phase)
      else throw new Error("closed window")
    }
  })
  const wrap = gate.wrapToolCall as unknown as (req: object, next: () => Promise<string>) => Promise<string>
  const write = { name: "execute", id: "write", args: { command: "npm run build" } }
  const read = { name: "read_file", id: "read", args: {} }
  const state = { messages: [new AIMessage({ id: "approval", content: "", tool_calls: [write, read] })] }
  let decide!: () => void
  const decision = new Promise<void>(resolve => { decide = resolve })
  const pending = wrap({ state, toolCall: write }, async () => {
    await waitForToolApproval({
      id: "approval", tool_call: { ...write, id: "broker-id" }, operation: "execute", cwd: process.cwd(),
      safety_level: "needs_approval", allowed_decisions: ["approve", "reject"],
      allowed_approval_types: ["approve", "reject"]
    }, () => decision)
    return "written"
  })
  await wrap({ state, toolCall: read }, async () => {
    decide()
    await vi.waitFor(() => expect(phases).toEqual(["admitting", "running", "awaiting_approval", "resuming"]))
    return "read"
  })
  expect(await pending).toBe("written")
  expect(phases).toEqual(["admitting", "running", "awaiting_approval", "resuming", "running"])
})

it("fences old tool callbacks on reconnect, candidate replacement and stop", () => {
  const sent: unknown[] = []
  const window = fakeWindow(sent)
  const channel = "tool-phase-retry"
  let active = true
  const create = () => buildDesktopRunHooks(window, channel, () => active, undefined, "normal")
  const call = { parentId: "a", callId: "id", slot: 0 }
  expect(buildDesktopRunHooks(window, channel, () => true, undefined, false).observeTool).toBeUndefined()
  expect(buildDesktopRunHooks(window, channel, () => true, "managed", "normal").observeTool).toBeUndefined()
  const first = create()
  const old = first.observeTool!(call)
  setCurrentRunMessageQueueOwner(channel, "owner")
  try {
    resetFailedStreamAttempt(window, channel, channel, "owner", [], new Set())
    sent.length = 0
    old("running")
    expect(sent).toHaveLength(0)
    const resumed = first.observeTool!(call)
    resumed("admitting")
    const next = create()
    resumed("running")
    next.observeTool!(call)("running")
    active = false
    next.observeTool!(call)("resuming")
    expect(sent).toHaveLength(2)
  } finally {
    clearCurrentRunMessageQueue(channel, "owner")
  }
})

it("ignores late retry events from a previous model candidate", () => {
  const sent: unknown[] = []
  const window = fakeWindow(sent)
  const channel = "agent:failover-isolation"
  const primary = buildModelRetryHooks(window, channel)
  const backup = buildModelRetryHooks(window, channel)
  primary.onRetrySuccess?.()
  expect(sent).toHaveLength(0)
  backup.onRetry?.({ attempt: 1, maxRetries: 2, reason: "network error", delayMs: 1000 })
  expect(sent).toHaveLength(1)
  const detail = emitErrorDetail(window, channel, new Error("socket hang up"))
  expect(detail).toMatchObject({ code: "network_error", reason: "socket hang up" })
  expect(detail.status).toBeUndefined()
  expect(detail.requestId).toBeUndefined()
  expect(detail.rawBody).toBeUndefined()
})

it("forwards queued completion retry notices from the active physical run", () => {
  const threadId = "completion-retry"
  const runToken = "run"
  const signal = new AbortController().signal
  const sent: unknown[] = []
  const window = fakeWindow(sent)
  const forward = (data: unknown) =>
    persistAndForwardPhysicalRunStreamChunk(
      window,
      "agent:test",
      threadId,
      runToken,
      signal,
      "custom",
      data
    )
  const notice = { type: "model_retry", retryKind: "completion_gate", attempt: 2, maxRetries: 2 }
  setCurrentRunMessageQueueOwner(threadId, runToken)
  try {
    expect(forward({ type: "other" })).toBeNull()
    expect(forward(notice)).toBeNull()
    expect(sent).toEqual([{ type: "custom", data: notice }])
  } finally {
    clearCurrentRunMessageQueue(threadId, runToken)
  }
})

it("replays completed work across hidden revisions only up to the next visible guide", () => {
  const replay = createRepetitionReplay({ protectsDraft: true })
  const committed = createSerializedValuesMessageAccumulator()
  const snapshot = (...messages: BaseMessage[]) =>
    committed.update(createStreamDataSerializer()("values", { messages }))
  const human = (id: string) => new HumanMessage({ id, content: id })
  const reply = (id: string) => new AIMessage({ id, content: id })
  const receipt = new ToolMessage({ id: "read", tool_call_id: "call", content: "result" })
  const initial = [human("user"), reply("call"), receipt, reply("answer")]
  const first = human("revision-1")
  const second = human("revision-2")
  replay.beginRevision(first, snapshot(...initial))
  const revised = [...initial, first, reply("revised")]
  replay.beginRevision(second, snapshot(...revised))
  expect(replay.replay(snapshot(...revised, second))).toMatchObject(
    ["call", "read", "answer", "revised"].map(id => ({ kwargs: { id } }))
  )
  const guided = snapshot(...revised, second, human("guide"), reply("guided"))
  expect(replay.replay(guided)).toMatchObject([{ kwargs: { id: "guided" } }])
})

it("delivers the same child row id from the first projected chunk and drops late chunks", () => {
  const run = new RepetitionRun(new RepetitionTurn(new Set(["text"])), {
    signal: new AbortController().signal, active: () => true, pendingInput: () => false,
    onRetry: vi.fn(), onChildDiscard: vi.fn()
  })
  const rollback = vi.fn()
  const serialize = createDesktopStreamSerializer(run, rollback)
  const child = run.child("b")
  const chunk = new AIMessage({ id: "shared", content: "text" })
  const draft = { discarded: false, deferTask: false, child: { owner: "b", row: "row-b" } }
  const frame = [chunk, { cmb_subagent_owner_tool_call_id: "b" }]
  child.chunks.set(chunk, draft)
  expect(serialize("messages", frame)?.data).toMatchObject([{}, { cmb_subagent_draft_id: "row-b" }])
  child.discard({ draft })
  expect(run.hooks.onChildDiscard).toHaveBeenCalledExactlyOnceWith("b", "row-b", "repetition")
  expect(serialize("messages", frame)).toBeUndefined()
  expect(rollback).not.toHaveBeenCalled()
})

it("forgets draft prefixes on ID reuse without resending a hidden revision's committed receipts", () => {
  const run = new RepetitionRun(new RepetitionTurn(new Set(["text"])), {
    signal: new AbortController().signal,
    active: () => true,
    pendingInput: () => false,
    onRetry: vi.fn()
  })
  const rollback = vi.fn()
  const serialize = createDesktopStreamSerializer(run, rollback)
  const messages = [
    new HumanMessage({ id: "user", content: "question" }),
    new HumanMessage({ id: "revision", content: "revise" }),
    new AIMessage({ id: "call", content: "", tool_calls: [{ id: "read", name: "read_file", args: {} }] }),
    new ToolMessage({ id: "receipt", tool_call_id: "read", content: "result" })
  ]
  serialize("values", { messages })
  run.commitValues({ messages })
  const snapshot = (type: "AIMessageChunk" | "AIMessage", suffix: string) => ({
    id: ["langchain_core", "messages", type],
    kwargs: {
      id: "same",
      content: "prefix" + suffix,
      additional_kwargs: { reasoning: "thinking" + suffix },
      tool_call_chunks: [
        { id: "lookup", index: 0, args: '{"query":"' + suffix, [STREAM_TOOL_CALL_ARGS_MODE_KEY]: "snapshot" }
      ]
    }
  })
  const draft = { discarded: false, deferTask: false }
  const first = snapshot("AIMessageChunk", "")
  run.chunks.set(first, draft)
  serialize("messages", [first, {
    [STREAM_MESSAGE_CONTENT_MODE_KEY]: "snapshot",
    [STREAM_MESSAGE_REASONING_MODE_KEY]: "snapshot"
  }])
  run.discard({ draft })
  expect(rollback).toHaveBeenCalledOnce()
  expect(serialize("messages", [first, {}])).toBeUndefined()
  const retry = snapshot("AIMessage", " again")
  expect(serialize("messages", [retry, {}])?.data).toMatchObject([retry, {}])
  const answer = new AIMessage({ id: "same", content: "prefix again" })
  expect(serialize("values", { messages: [...messages, answer] })).toMatchObject({
    valuesSnapshotKind: "append",
    valuesMessageIndexOffset: messages.length,
    data: { messages: [{ kwargs: { id: "same" } }] }
  })
})

it("rolls back provisional rows and partially persisted values before replaying a prior checkpoint", async () => {
  const directory = mkdtempSync(join(tmpdir(), "cmb-failed-values-"))
  storage.dbPath = join(directory, "threads.sqlite")
  await db.initializeDatabase()
  const threadId = "values-retry"
  const runToken = "run"
  const channel = "agent:test"
  const sent: unknown[] = []
  const window = fakeWindow(sent)
  const signal = new AbortController().signal
  const inFlight = new Set<string>()
  const serialize = createStreamDataSerializer()
  const provisionalValues = createSerializedValuesMessageAccumulator()
  const committedValues = createSerializedValuesMessageAccumulator()
  const originalUpsert = db.upsertThreadMessages
  const upsert = vi.spyOn(db, "upsertThreadMessages")
  const user = new HumanMessage({ id: "user", content: "question" })
  const call = new AIMessage({
    id: "call",
    content: "",
    tool_calls: [{ id: "command", name: "echo", args: {} }]
  })
  const tool = new ToolMessage({ id: "tool", tool_call_id: "command", content: "result" })

  try {
    db.createThread(threadId)
    db.upsertThreadMessages(threadId, [
      { id: "user", role: "user", content: "question", created_at: new Date(1) }
    ])
    setCurrentRunMessageQueueOwner(threadId, runToken)
    const forwardValues = (messages: unknown[]) => {
      const frame = serialize("values", { messages })
      const candidate = provisionalValues.update(frame)
      persistAndForwardPhysicalRunStreamChunk(
        window,
        channel,
        threadId,
        runToken,
        signal,
        "values",
        frame.data,
        frame.valuesMessageIndexOffset,
        frame.valuesSnapshotKind,
        candidate.messages
      )
      return committedValues.update(frame)
    }
    const stable = forwardValues([user, call, tool])
    const stableRows = db.getThreadMessages(threadId)

    const draft = serialize("messages", [
      new AIMessageChunk({ id: "draft", content: "partial" }),
      {}
    ])
    const draftId = persistAndForwardPhysicalRunStreamChunk(
      window,
      channel,
      threadId,
      runToken,
      signal,
      "messages",
      draft.data
    )
    if (draftId) inFlight.add(draftId)

    const valuesOnly = new AIMessage({ id: "values-only", content: "failed checkpoint write" })
    upsert.mockImplementation((id, messages, options) => {
      const count = originalUpsert(id, messages, options)
      // SQLite committed these rows, but the persistence caller detects a short batch.
      return messages.some((message) => message.id === "values-only") ? count - 1 : count
    })
    expect(() => forwardValues([user, call, tool, valuesOnly])).toThrow(/Expected to persist/)
    expect(db.getThreadMessages(threadId).map((message) => message.id)).toEqual([
      "user",
      "call",
      "tool",
      "draft",
      "values-only"
    ])

    const replay = sanitizeStreamDataForRenderer(
      "values",
      { messages: stable.messages },
      stable.valuesMessageIndexOffset
    ) as { messages: unknown[] }
    const streamError = new Error("model stream disconnected")
    db.getDb().run(`
      CREATE TEMP TRIGGER block_draft_rollback BEFORE DELETE ON thread_messages
      WHEN OLD.message_id = 'draft'
      BEGIN
        SELECT RAISE(ABORT, 'injected rollback failure');
      END
    `)
    try {
      let rollbackFailure: unknown
      try {
        resetFailedStreamAttempt(
          window, channel, threadId, runToken, replay.messages, inFlight, { streamError }
        )
      } catch (error) {
        rollbackFailure = error
      }
      expect(rollbackFailure).toBeInstanceOf(AggregateError)
      expect(rollbackFailure).toMatchObject({
        cause: streamError,
        errors: [streamError, expect.objectContaining({ message: "injected rollback failure" })]
      })
      expect(db.getThreadMessages(threadId).map(({ id }) => id)).toContain("draft")
      const resume = vi.fn()
      await expect(
        retryStreamAfterDisconnect(
          rollbackFailure, 0, window, channel, signal, "test", "test", resume
        )
      ).rejects.toBe(rollbackFailure)
      expect(resume).not.toHaveBeenCalled()
    } finally {
      db.getDb().run("DROP TRIGGER block_draft_rollback")
    }

    resetFailedStreamAttempt(window, channel, threadId, runToken, replay.messages, inFlight)
    expect(db.getThreadMessages(threadId)).toEqual(stableRows)
    expect(db.getThreadMessageCount(threadId)).toBe(stableRows.length)
    expect(sent.at(-1)).toMatchObject({
      type: "custom",
      data: {
        type: "stream_retry_reset",
        discardedPersistedMessageIds: ["draft", "values-only"],
        messages: [{ kwargs: { id: "call" } }, { kwargs: { id: "tool" } }]
      }
    })
  } finally {
    upsert.mockRestore()
    clearCurrentRunMessageQueue(threadId, runToken)
    await db.closeDatabase()
    rmSync(directory, { recursive: true, force: true })
  }
})

it("keeps an acknowledged steer and its renamed reply when the next attempt fails", async () => {
  const directory = mkdtempSync(join(tmpdir(), "cmb-steered-values-"))
  storage.dbPath = join(directory, "threads.sqlite")
  await db.initializeDatabase()
  const threadId = "steered-retry"
  const runToken = "run"
  const channel = "agent:test"
  const sent: unknown[] = []
  const window = fakeWindow(sent)
  const signal = new AbortController().signal

  try {
    db.createThread(threadId)
    db.upsertThreadMessages(threadId, [
      { id: "user", role: "user", content: "/goal evidence", created_at: new Date(1) }
    ])
    db.reserveThreadGraphTranscriptBoundary(threadId, "hidden")
    db.upsertThreadMessages(threadId, [
      {
        id: "reply",
        role: "assistant",
        content: "provisional",
        provider_source_id: "reply",
        provider_occurrence: 1,
        created_at: new Date(2)
      }
    ])
    setCurrentRunMessageQueueOwner(threadId, runToken)
    const reply = new AIMessage({ id: "reply", content: "completed reply" })
    const frame = createStreamDataSerializer()("messages", [reply, {}])
    persistAndForwardPhysicalRunStreamChunk(
      window,
      channel,
      threadId,
      runToken,
      signal,
      "messages",
      frame.data
    )
    expect(
      queueCurrentRunMessage(threadId, { id: "steer", content: "continue" }, runToken)
    ).toBe(true)

    const { afterModel } = createCurrentRunMessageQueueMiddleware(runToken)
    const hook = (typeof afterModel === "function" ? afterModel : afterModel?.hook) as (
      state: { messages: BaseMessage[] },
      runtime: { configurable: { thread_id: string } }
    ) => Promise<unknown>
    await hook(
      { messages: [new HumanMessage({ id: "hidden", content: "[Continuing active goal]" }), reply] },
      { configurable: { thread_id: threadId } }
    )
    const acknowledged = db.getThreadMessages(threadId)
    expect(acknowledged.map(({ role, content }) => [role, content])).toEqual([
      ["user", "/goal evidence"],
      ["assistant", "completed reply"],
      ["user", "continue"]
    ])
    expect(acknowledged[1].id).not.toBe("reply")

    resetFailedStreamAttempt(window, channel, threadId, runToken, [], new Set(["reply"]))
    expect(db.getThreadMessages(threadId)).toEqual(acknowledged)
    expect(sent.at(-1)).toMatchObject({
      type: "custom",
      data: { discardedPersistedMessageIds: [], restoredMessages: [] }
    })
  } finally {
    clearCurrentRunMessageQueue(threadId, runToken)
    await db.closeDatabase()
    rmSync(directory, { recursive: true, force: true })
  }
})

it.each([
  { flushed: false, file: false },
  { flushed: true, file: false },
  { flushed: true, file: "cutoff" },
  { flushed: true, file: "early" }
])(
  "recovers only the current model draft across the desktop graph and SQLite (flushed=$flushed, file=$file)",
  async ({ flushed, file }) => {
    const directory = mkdtempSync(join(tmpdir(), "cmb-loop-"))
    storage.dbPath = join(directory, "threads.sqlite")
    const threadId = "repetition-" + flushed + "-" + file
    const runToken = "run"
    const channel = "agent:test"
    const sent: unknown[] = []
    const window = fakeWindow(sent)
    const signal = AbortSignal.timeout(12_000)
    const turn = new RepetitionTurn(repetitionChannels()!)
    const run = new RepetitionRun(turn, {
      signal,
      active: () => true,
      pendingInput: () => false,
      onRetry: vi.fn()
    })
    const requests: string[] = []
    const event = (delta: object, finish: string | null = null) =>
      "data: " +
      JSON.stringify({
        id: "same",
        model: "test-model",
        created: 1,
        object: "chat.completion.chunk",
        choices: [{ index: 0, delta, finish_reason: finish }]
      }) +
      "\n\n"
    let source: ReadableStreamDefaultController<Uint8Array> | undefined
    const send = (s: string) => source!.enqueue(new TextEncoder().encode(s))
    await db.initializeDatabase()
    const fetch = vi.spyOn(globalThis, "fetch").mockImplementation(async (_url, init) => {
      requests.push(String(init?.body))
      const body =
        requests.length === 1
          ? new ReadableStream<Uint8Array>({
              start(controller) {
                source = controller
                send(event({ content: "bad draft" }))
              }
            })
          : event({ content: "good answer" }) + event({}, "stop") + "data: [DONE]\n\n"
      return new Response(body, { headers: { "content-type": "text/event-stream" } })
    })
    try {
      db.createThread(threadId)
      const prompt = new HumanMessage({ id: "user", content: "question" })
      db.upsertThreadMessages(threadId, [
        { id: "user", role: "user", content: "question", created_at: new Date(1) }
      ])
      setCurrentRunMessageQueueOwner(threadId, runToken)
      const model = getModelInstance(
        {
          id: "test",
          model: "test-model",
          baseUrl: "https://example.test/v1",
          apiKey: "test"
        },
        undefined,
        1
      )
      const agent = createDeepAgent({
        threadId,
        model,
        currentRunMessageQueueOwnerToken: runToken,
        repetitionRun: run,
        backend: new LocalSandbox({ rootDir: directory, runId: threadId, windowsSandbox: "none" }),
        checkpointer: new MemorySaver()
      })
      const config = { configurable: { thread_id: threadId }, signal }
      const stream = await agent.stream(
        { messages: [prompt] },
        { ...config, streamMode: ["messages", "values", "custom"] }
      )
      const inFlight = new Set<string>()
      const snapshots = createSerializedValuesMessageAccumulator()
      let stable: unknown[] = []
      const serialize = createDesktopStreamSerializer(run, () => {
        resetFailedStreamAttempt(window, channel, threadId, runToken, stable, inFlight)
      })
      let triggered = false
      for await (const [mode, data] of stream) {
        const frame = serialize(mode, data)
        if (!frame) continue
        if (mode === "values") stable = snapshots.update(frame).messages
        const id = persistAndForwardPhysicalRunStreamChunk(
          window,
          channel,
          threadId,
          runToken,
          signal,
          mode,
          frame.data,
          frame.valuesMessageIndexOffset,
          frame.valuesSnapshotKind,
          stable
        )
        if (mode === "values") {
          inFlight.clear()
          run.commitValues(data)
        }
        if (id) inFlight.add(id)
        if (mode === "messages" && !triggered) {
          triggered = true
          if (flushed)
            await vi.waitFor(() =>
              expect(
                db.getThreadMessages(threadId).some((row) => row.content === "bad draft")
              ).toBe(true)
            )
          if (file) {
            const args = '{"file_path":"not-written.txt","content":"' + "Go. Emit. Now. ".repeat(300)
            send(event({ tool_calls: [
              { index: 0, id: "file", type: "function", function: { name: "write_file", arguments: args } }
            ] }))
            if (file === "early") {
              send(event({ tool_calls: [{ index: 0, function: { arguments: "Go. Emit. Now. ".repeat(30) } }] }))
            } else {
              send(event({}, "length") + "data: [DONE]\n\n")
              source!.close()
            }
          } else {
            // Keep repeating without an EOF.
            send(event({ content: "Go. Emit. Now. ".repeat(270) }))
            send(event({ content: "Go. Emit. Now. ".repeat(30) }))
          }
        }
      }
      expect(turn.total).toBe(1)
      expect(requests).toHaveLength(2)
      const original = JSON.parse(requests[0])
      if (file === "cutoff") {
        original.messages.push(
          expect.objectContaining({
            role: "assistant",
            tool_calls: [{ id: "file", type: "function", function: { name: "write_file", arguments: "{}" } }]
          }),
          expect.objectContaining({
            role: "tool", tool_call_id: "file", content: expect.stringContaining("TRUNCATED")
          })
        )
        expect(requests[1]).not.toContain("bad draft")
      }
      expect(JSON.parse(requests[1])).toEqual(original)
      expect(db.getThreadMessages(threadId).map((row) => row.content)).toEqual([
        "question",
        "good answer"
      ])
      const state: { values: { messages: BaseMessage[] } } = await agent.getState(config)
      expect(state.values.messages.map((m: BaseMessage) => m.content)).toEqual([
        "question",
        "good answer"
      ])
      const reset = sent.findIndex((e) => JSON.stringify(e).includes("stream_retry_reset"))
      expect(reset).toBeGreaterThan(0)
      expect(sent[reset]).not.toHaveProperty("data.fileInterrupted")
      if (file) expect(JSON.stringify(sent[reset])).not.toContain("not-written.txt")
      expect(JSON.stringify(sent.slice(reset + 1))).not.toContain("bad draft")
    } finally {
      fetch.mockRestore()
      clearCurrentRunMessageQueue(threadId, runToken)
      clearTurnCompletionGateState(threadId, runToken)
      await db.closeDatabase()
      rmSync(directory, { recursive: true, force: true })
    }
  },
  18_000
)

describe("retryStreamAfterDisconnect", () => {
  it.each(["test", "gpt-5-codex"])("uses decoded output beyond the diagnostic limit for %s", async modelName => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] })
    let source!: ReadableStreamDefaultController<Uint8Array>
    const cancel = vi.fn()
    const body = new ReadableStream<Uint8Array>({ start(controller) { source = controller }, cancel })
    const fetch = vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(new Response(body, {
      headers: { "content-type": "text/event-stream" }
    })).mockRejectedValue(new Error("unexpected model request"))
    try {
      const model = getModelInstance({ id: "test", model: modelName, baseUrl: "https://example.test/v1", apiKey: "test" })
      const output = "x".repeat(100_000)
      const chunks: string[] = []
      const result = model.stream([new HumanMessage("test")]).then(async stream => {
        for await (const chunk of stream) chunks.push(chunk.text)
      }).catch((error: unknown) => error)
      await vi.waitFor(() => expect(fetch).toHaveBeenCalledOnce())
      await vi.advanceTimersByTimeAsync(59_000)
      const delta = modelName === "test"
        ? { id: "chat", choices: [{ index: 0, delta: { role: "assistant", content: output } }] }
        : { type: "response.output_text.delta", item_id: "a", content_index: 0, output_index: 0, sequence_number: 1, delta: output }
      const data = "data: " + JSON.stringify(delta) + "\n\n"
      source.enqueue(new TextEncoder().encode(data.slice(0, 70_000)))
      source.enqueue(new TextEncoder().encode(data.slice(70_000)))
      await vi.advanceTimersByTimeAsync(1_001)
      expect(chunks.join("").length).toBe(output.length)
      expect(cancel).not.toHaveBeenCalled()
      await vi.advanceTimersByTimeAsync(59_000)
      expect(cancel).toHaveBeenCalledOnce()
      expect(extractErrorDetail(await result)).toMatchObject({ statusLabel: "模型响应超时" })
    } finally {
      fetch.mockRestore()
      vi.useRealTimers()
    }
  })

  it.each([
    new AIMessageChunk("answer"),
    new AIMessageChunk({ content: "", additional_kwargs: { reasoning_content: "thinking" } }),
    new AIMessageChunk({ content: "", tool_call_chunks: [{ name: "lookup", args: "{", index: 0 }] })
  ])("leaves retry visible until a meaningful model message (%#)", async output => {
    vi.useFakeTimers()
    const sent: unknown[] = []
    const retry = retryStreamAfterDisconnect(
      Object.assign(new Error("模型响应超时"), { code: "MODEL_STREAM_IDLE_TIMEOUT" }),
      0, fakeWindow(sent), "agent:test", new AbortController().signal, "Mid-stream", "test",
      async () => (async function* () {
        yield ["values", { messages: [new AIMessage("replayed")] }]
        yield ["messages", [new ToolMessage({ content: "tool result", tool_call_id: "prior" }), {}]]
        yield ["messages", [new AIMessageChunk(""), {}]]
        yield ["messages", [new AIMessageChunk({ content: "", usage_metadata: {
          input_tokens: 1, output_tokens: 0, total_tokens: 1
        } }), {}]]
        yield ["messages", [output, {}]]
      })()
    )
    await vi.runAllTimersAsync()
    const { stream } = await retry
    let count = 0
    for await (const _frame of stream!) {
      count++
      expect(sent.at(-1)).toMatchObject({ data: { type: count === 5 ? "model_retry_clear" : "model_retry" } })
    }
    expect(count).toBe(5)
  })

  it.each(["heartbeat", "partial tool"])("resumes a stalled model after a browser result without replaying the tool (%s)", async (idle) => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] })
    const event = (id: string, delta: object, finish: string | null = null) =>
      "data: " + JSON.stringify({
        id, model: "test", object: "chat.completion.chunk",
        choices: [{ index: 0, delta, finish_reason: finish }]
      }) + "\n\n"
    const call = (id: string, args: string) => event(id, {
      role: "assistant",
      tool_calls: [{ id, index: 0, type: "function", function: { name: "bot_browser", arguments: args } }]
    })
    const headers = { "content-type": "text/event-stream" }
    const cancel = vi.fn()
    const stalled = new ReadableStream<Uint8Array>({
      start(controller) {
        const chunk = idle === "heartbeat" ? ": keepalive\n\n" : call("partial", '{"page":')
        controller.enqueue(new TextEncoder().encode(chunk))
      },
      cancel
    })
    const fetch = vi.spyOn(globalThis, "fetch")
      .mockResolvedValueOnce(new Response(
        call("browser", "{}") + event("browser", {}, "tool_calls") + "data: [DONE]\n\n", { headers }
      ))
      .mockResolvedValueOnce(new Response(stalled, { headers }))
      .mockResolvedValueOnce(new Response(
        event("reply", { role: "assistant", content: "finished" }) + event("reply", {}, "stop") + "data: [DONE]\n\n", { headers }
      ))
      .mockRejectedValue(new Error("unexpected model request"))
    try {
      const browser = vi.fn(async () => "browser result")
      const model = getModelInstance({ id: "test", model: "test", baseUrl: "https://example.test/v1", apiKey: "test" })
      const agent = createAgent({
        model, checkpointer: new MemorySaver(),
        tools: [tool(browser, { name: "bot_browser", description: "test browser", schema: z.object({}) })]
      })
      const signal = new AbortController().signal
      const config = {
        configurable: { thread_id: "idle-stream" }, signal,
        streamMode: ["messages", "values", "custom"] as Array<"messages" | "values" | "custom">
      }
      const completedTools: string[] = []
      const failed = agent.stream({ messages: [new HumanMessage("test")] }, config)
        .then(async (stream) => {
          for await (const [mode, data] of stream) {
            if (mode === "messages" && data[0] instanceof ToolMessage) {
              completedTools.push(data[0].tool_call_id)
            }
          }
        })
        .catch((error: unknown) => error)
      await vi.waitFor(() => expect(fetch).toHaveBeenCalledTimes(2))
      await vi.advanceTimersByTimeAsync(60_000)
      const error = await failed
      expect(completedTools).toEqual(["browser"])
      expect(extractErrorDetail(error)).toMatchObject({ code: "network_error", statusLabel: "模型响应超时" })
      expect(cancel).toHaveBeenCalledOnce()
      expect(signal.aborted).toBe(false)
      const sent: unknown[] = []
      const retry = retryStreamAfterDisconnect(
        error, 0, fakeWindow(sent), "agent:test", signal, "Mid-stream", "test", () => agent.stream(null, config)
      )
      await vi.advanceTimersByTimeAsync(500)
      const { stream } = await retry
      expect(stream).toBeDefined()
      expect(sent.at(-1)).toMatchObject({
        data: { type: "model_retry", phase: "requesting", reason: "模型响应超时" }
      })
      for await (const [mode] of stream!) {
        if (mode === "messages") expect(sent.at(-1)).toMatchObject({ data: { type: "model_retry_clear" } })
      }
      expect(sent.at(-1)).toMatchObject({ data: { type: "model_retry_clear" } })
      expect(fetch).toHaveBeenCalledTimes(3)
      expect(browser).toHaveBeenCalledOnce()
      expect(await agent.getState(config)).toMatchObject({
        values: {
          messages: [
            { content: "test" },
            { tool_calls: [{ name: "bot_browser", id: "browser" }] },
            { content: "browser result", tool_call_id: "browser" },
            { content: "finished" }
          ]
        }
      })
    } finally {
      fetch.mockRestore()
    }
  })

  it("does not classify a wrapped repetition failure as a network failure", async () => {
    const resume = vi.fn()
    const wrapped = new Error("connection closed", { cause: new RepetitionRecoveryError("复读") })
    await expect(
      retryStreamAfterDisconnect(
        wrapped,
        0,
        fakeWindow([]),
        "test",
        new AbortController().signal,
        "test",
        "test",
        resume
      )
    ).rejects.toBe(wrapped)
    expect(resume).not.toHaveBeenCalled()
  })
  afterEach(() => {
    vi.useRealTimers()
  })

  it("retries the current model twice before returning its resumed stream", async () => {
    vi.useFakeTimers()
    const sent: unknown[] = []
    let resumeCalls = 0
    const resumedStream = async function* (): AsyncIterable<string> {
      yield "completed"
    }

    const resultPromise = retryStreamAfterDisconnect(
      new TypeError("terminated"),
      0,
      fakeWindow(sent),
      "agent:test",
      new AbortController().signal,
      "Mid-stream",
      "pinned-model",
      async () => {
        resumeCalls += 1
        if (resumeCalls === 1) throw new TypeError("terminated")
        return resumedStream()
      }
    )

    await vi.runAllTimersAsync()
    const result = await resultPromise
    const chunks: string[] = []
    for await (const chunk of result.stream ?? []) chunks.push(chunk)

    expect(resumeCalls).toBe(2)
    expect(result.retries).toBe(2)
    expect(chunks).toEqual(["completed"])
    expect(sent).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          type: "custom",
          data: expect.objectContaining({ type: "model_retry", attempt: 1 })
        }),
        expect.objectContaining({
          type: "custom",
          data: expect.objectContaining({ type: "model_retry", attempt: 2 })
        }),
        expect.objectContaining({
          type: "custom",
          data: { type: "model_retry_clear" }
        })
      ])
    )
  })

  it("resumes from the checkpoint when the model returned an empty response", async () => {
    vi.useFakeTimers()
    const sent: unknown[] = []
    let resumeCalls = 0
    const resumedStream = async function* (): AsyncIterable<string> {
      yield "completed"
    }

    const resultPromise = retryStreamAfterDisconnect(
      new Error("Received empty response from chat model call."),
      0,
      fakeWindow(sent),
      "agent:test",
      new AbortController().signal,
      "Mid-stream",
      "pinned-model",
      async () => {
        resumeCalls += 1
        return resumedStream()
      }
    )

    await vi.runAllTimersAsync()
    const result = await resultPromise
    const chunks: string[] = []
    for await (const chunk of result.stream ?? []) chunks.push(chunk)

    // One resume, not a replay of the user's turn.
    expect(resumeCalls).toBe(1)
    expect(chunks).toEqual(["completed"])
    expect(sent).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          type: "custom",
          data: expect.objectContaining({
            type: "model_retry",
            attempt: 1,
            reason: "模型返回空响应",
            phase: "waiting"
          })
        }),
        expect.objectContaining({
          type: "custom",
          data: expect.objectContaining({
            type: "model_retry",
            attempt: 1,
            phase: "requesting",
            delayMs: 0
          })
        })
      ])
    )
  })

  it("gives up after the retry budget so the caller can fail over to another model", async () => {
    vi.useFakeTimers()
    const sent: unknown[] = []
    let resumeCalls = 0
    const empty = new Error("Received empty response from chat model call.")

    const resultPromise = retryStreamAfterDisconnect(
      empty,
      0,
      fakeWindow(sent),
      "agent:test",
      new AbortController().signal,
      "Mid-stream",
      "pinned-model",
      async () => {
        resumeCalls += 1
        throw empty
      }
    )

    await vi.runAllTimersAsync()
    const result = await resultPromise

    expect(resumeCalls).toBe(2)
    expect(result.retries).toBe(2)
    expect(result.stream).toBeUndefined()
    // The error is handed back rather than thrown, which is what lets the
    // caller's `isRetryableApiError(error)` branch switch models.
    expect(result.error).toBe(empty)
    expect(isRetryableApiError(result.error)).toBe(true)
  })

  it("does not retry a cancelled turn", async () => {
    const sent: unknown[] = []
    let resumeCalls = 0
    const cancelled = Object.assign(new Error("aborted"), { name: "AbortError" })

    const result = await retryStreamAfterDisconnect(
      cancelled,
      0,
      fakeWindow(sent),
      "agent:test",
      new AbortController().signal,
      "Mid-stream",
      "pinned-model",
      async () => {
        resumeCalls += 1
        throw cancelled
      }
    )

    expect(resumeCalls).toBe(0)
    expect(result.retries).toBe(0)
    expect(sent).toEqual([])
  })
})

it("keeps nested status opt-in and isolates the task owner from main results", async () => {
  const events: unknown[] = []
  const hooks = buildDesktopRunHooks(fakeWindow(events), "nested", () => true, undefined, "normal")
  const gate = createGradedToolConcurrencyMiddleware("nested-phases", undefined, {
    observeChildTool: hooks.observeChildTool
  })
  const wrap = gate.wrapToolCall as unknown as (req: object, next: () => Promise<string>) => Promise<string>
  const toolCall = { name: "read_file", id: "inner", args: { file_path: "private" } }
  const state = { messages: [new AIMessage({ id: "child", content: "", tool_calls: [toolCall] })] }
  expect(await wrap({ state, toolCall }, async () => "no-owner")).toBe("no-owner")
  expect(events).toHaveLength(0)
  const runtime = { configurable: { cmb_subagent_owner_tool_call_id: "task" } }
  expect(await wrap({ state, toolCall, runtime }, async () => {
    expect(events).toHaveLength(2)
    return "private"
  })).toBe("private")
  expect(events).toEqual(["admitting", "running", "settled"].map(toolPhase => ({
    type: "custom", data: { type: "child_tool_phase", owner: "task", toolPhase,
      invocation: { parentId: "child", callId: "inner", slot: 0 } }
  })))
  for (const managedThread of ["thread", undefined]) {
    const excluded = buildDesktopRunHooks(
      fakeWindow([]), "excluded", () => true, managedThread, managedThread ? "workflow" : false
    )
    expect(Object.keys(excluded)).toEqual(["retryHooks"])
  }
})

it("observes direct tasks in workflow mode without enabling main graph or worker updates", () => {
  const events: unknown[] = []
  const hooks = buildDesktopRunHooks(fakeWindow(events), "workflow-task", () => true, undefined, "workflow")
  expect(hooks.observeTool).toBeUndefined()
  expect(hooks.openWorkerPhases).toBeUndefined()
  expect(hooks.desktopAgentPhases).toBe(true)
  const invocation = { parentId: "message", slot: 0, callId: "tool" }
  hooks.observeChildTool?.("task", invocation)?.("running")
  expect(events).toEqual([{
    type: "custom", data: { type: "child_tool_phase", owner: "task", invocation, toolPhase: "running" }
  }])
  const worker = buildDesktopRunHooks(fakeWindow([]), "worker", () => true, undefined, "coordinator")
  expect(worker.observeTool).toBeUndefined()
  expect(worker.observeChildTool).toBeUndefined()
  expect(worker.openWorkerPhases).toBeTypeOf("function")
})

it("does not replace a refusal or failed handler with an execution-ended phase", async () => {
  const phases: string[] = []
  const gate = createGradedToolConcurrencyMiddleware("nested-refusal", undefined, {
    observeAgentTool: () => phase => { phases.push(phase) }
  })
  const wrap = gate.wrapToolCall as unknown as (req: object, next: () => Promise<string>) => Promise<string>
  const toolCall = { name: "execute", id: "write", args: { command: "echo test" } }
  const state = { messages: [new AIMessage({ id: "approval", content: "", tool_calls: [toolCall] })] }
  await wrap({ state, toolCall }, async () => {
    await waitForToolApproval({
      id: "approval", tool_call: toolCall, operation: "execute", cwd: process.cwd(),
      safety_level: "needs_approval", allowed_decisions: ["approve", "reject"],
      allowed_approval_types: ["approve", "reject"]
    }, async () => ({ type: "reject" }))
    return "rejected"
  })
  expect(phases).toEqual(["admitting", "running", "awaiting_approval", "declined"])
  phases.length = 0
  await expect(wrap({ state, toolCall }, async () => { throw new Error("failed") })).rejects.toThrow("failed")
  expect(phases).toEqual(["admitting", "running"])
})

it("marks admission expiry without starting the queued child or claiming completion", async () => {
  vi.useFakeTimers()
  const phases: string[] = []
  const gate = createGradedToolConcurrencyMiddleware("child-timeout", undefined, {
    observeAgentTool: call => phase => { if (call.callId === "read") phases.push(phase) }
  })
  const wrap = gate.wrapToolCall as unknown as (req: object, next: () => Promise<string>) => Promise<unknown>
  const calls = [{ name: "execute", id: "hold", args: {} }, { name: "read_file", id: "read", args: {} }]
  const state = { messages: [new AIMessage({ id: "parent", content: "", tool_calls: calls })] }
  const held = Promise.withResolvers<string>()
  const slow = wrap({ state, toolCall: calls[0] }, () => held.promise)
  try {
    await vi.advanceTimersByTimeAsync(1)
    const next = vi.fn(async () => "unexpected")
    const queued = wrap({ state, toolCall: calls[1] }, next)
    await vi.advanceTimersByTimeAsync(91000)
    expect(await queued).toMatchObject({ status: "error" })
    expect(next).not.toHaveBeenCalled()
    expect(phases).toEqual(["admitting", "not_started"])
  } finally {
    held.resolve("ok")
    vi.useRealTimers()
    await slow
  }
})
