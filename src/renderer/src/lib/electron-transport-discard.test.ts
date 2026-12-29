import { describe, expect, it, vi } from "vitest"
import type { IPCEvent, StreamEvent } from "../../../types"
import { buildMessageSameRoleDuplicateId } from "../../../shared/message-role-collision"
import { getCollapsedToolCallSummary } from "../../../shared/tool-call-summary"
import type { Message } from "../types"
import { ElectronIPCTransport } from "./electron-transport"
import { mergeTranscriptMessage, upsertTranscriptMessages } from "./subagent-transcripts"

it("passes the original legacy turn ID and model without adding a new attachment scope", async () => {
  const images = [{ id: "preview", filename: "photo.png", slot: 0 }]
  const streamAgent = vi.fn((...args: unknown[]) => {
    ;(args[3] as (event: unknown) => void)({ type: "done", data: {} })
    return () => {}
  })
  vi.stubGlobal("window", { api: { agent: { streamAgent } } })
  try {
    const output = await new ElectronIPCTransport().stream({
      input: { messages: [{ type: "human", content: "original" }] },
      config: { configurable: { thread_id: "thread", model_id: "old-A", hook_turn_id: "original-ID",
        chat_images: images, legacy_frozen_image_replay: true } }, context: undefined, command: undefined,
      signal: new AbortController().signal
    })
    for await (const event of output) if (event.event === "done") break
    expect(streamAgent.mock.calls[0][4]).toBe("old-A")
    expect(streamAgent.mock.calls[0].slice(7)).toEqual(["original-ID", images, undefined, undefined, true])
  } finally { vi.unstubAllGlobals() }
})

it.each([false, true])("sends the preview manifest and zero-image scope with design references %s", async design => {
  const ids = design ? ["da802b90-28e1-4450-9f97-79451405f563"] : undefined
  const scope = { version: 1, modelId: "text", capability: "text", mode: "text", omittedImages: 1 }
  const images = [{ id: "preview", filename: "photo.png", slot: 0 }]
  const inputs = { files: [], userText: "review", allowTextOnly: true }
  const streamAgent = vi.fn((...args: unknown[]) => {
    ;(args[3] as (event: unknown) => void)({ type: "done", data: {} })
    return () => {}
  })
  vi.stubGlobal("window", { api: { agent: { streamAgent } } })
  try {
    const transport = new ElectronIPCTransport()
    const result = await transport.stream({
      input: { messages: [{ type: "human", content: "review" }] },
      config: { configurable: { thread_id: "thread", model_id: "text", hook_turn_id: "submission",
        chat_images: images, attachment_delivery: scope, attachment_inputs: inputs,
        referenced_design_snapshot_ids: ids } },
      context: undefined, command: undefined, signal: new AbortController().signal
    })
    for await (const event of result) {
      if (event.event === "done") break
    }
    expect(streamAgent.mock.calls[0].slice(7)).toEqual([
      "submission", images, scope, inputs, ...(ids ? [undefined, ids] : [])
    ])
  } finally { vi.unstubAllGlobals() }
})

function createTransport(transport = new ElectronIPCTransport()) {
  const convert = (event: IPCEvent): StreamEvent[] =>
    (
      transport as unknown as {
        convertToSDKEvents(event: IPCEvent, threadId: string): StreamEvent[]
      }
    ).convertToSDKEvents(event, "discard-test")
  return convert
}

function serialized(type: string, id: string, content = "history") {
  return { id: ["langchain_core", "messages", type], kwargs: { id, content } }
}

it("routes only the exact main tools node past a running sibling task", () => {
  const convert = createTransport()
  const calls = [
    { id: "read", name: "read_file", args: { file_path: "b" } },
    { id: "child", name: "task", args: { subagent_type: "general-purpose", description: "review" } }
  ]
  const parent = serialized("AIMessage", "parent", "")
  convert({ type: "stream", mode: "values", data: {
    messages: [{ ...parent, kwargs: { ...parent.kwargs, tool_calls: calls } }]
  } })
  const begin = () => convert({ type: "custom", data: {
    type: "tool_phase", toolPhase: "running",
    invocation: { parentId: "parent", slot: 0, callId: "read", checkpointNs: "tools:main" }
  } })
  const receive = (ns: string, id: string, owner?: string) => convert({
    type: "stream", mode: "messages", data: [
      { id: ["ToolMessage"], kwargs: { id, name: "read_file", tool_call_id: "read", content: id } },
      { langgraph_checkpoint_ns: ns, cmb_subagent_owner_tool_call_id: owner }
    ]
  })
  begin()
  const nested = receive("tools:child|tools:inner", "nested", "child")
  expect(nested.some(e => e.event === "messages")).toBe(false)
  expect(nested.some(e => (e.data as { type?: string }).type === "subagent_transcript_message")).toBe(true)
  expect(messageId(receive("tools:main", "early"))).toBe("early")
  // The matching proof is one-shot. A repeated ID alone must not bypass routing.
  expect(receive("tools:main", "later").some(e => e.event === "messages")).toBe(false)
  begin()
  reset(convert, [])
  expect(receive("tools:main", "after-reset", "child").some(e => e.event === "messages")).toBe(false)
})

it("keeps usage events from chunks and snapshots without logging token metadata", () => {
  const log = vi.spyOn(console, "log").mockImplementation(() => undefined)
  try {
    const convert = createTransport()
    const message = serialized("AIMessageChunk", "usage")
    const usage = { input_tokens: 10, output_tokens: 3, total_tokens: 13 }
    const chunk = (usage_metadata: object) =>
      convert({
        type: "stream",
        mode: "messages",
        data: [
          { ...message, kwargs: { ...message.kwargs, usage_metadata } },
          { langgraph_node: "agent" }
        ]
      })
    const tokenEvent = expect.objectContaining({
      event: "custom",
      data: expect.objectContaining({
        type: "token_usage",
        usage: expect.objectContaining({ totalTokens: 13 })
      })
    })
    expect(chunk({})).not.toContainEqual(tokenEvent)
    expect(chunk(usage)).toContainEqual(tokenEvent)
    const final = serialized("AIMessage", "usage")
    const snapshot = convert({
      type: "stream",
      mode: "values",
      data: { messages: [{ ...final, kwargs: { ...final.kwargs, usage_metadata: usage } }] }
    })
    expect(snapshot).toContainEqual(tokenEvent)
    const printed = log.mock.calls.some(([text]) => String(text).includes("Found usage_metadata"))
    expect(printed).toBe(false)
  } finally {
    log.mockRestore()
  }
})

function reasoning(id?: string, occurrence?: number): Extract<IPCEvent, { type: "stream" }> {
  return {
    type: "stream",
    mode: "messages",
    data: [
      {
        id: ["langchain_core", "messages", "AIMessageChunk"],
        kwargs: {
          ...(id ? { id } : {}),
          content: "",
          additional_kwargs: {
            reasoning_content: "thinking",
            ...(occurrence
              ? {
                  cmb_internal_provider_source_id: id,
                  cmb_internal_provider_occurrence: occurrence
                }
              : {})
          }
        }
      },
      { langgraph_node: "agent" }
    ]
  }
}

function messageId(events: StreamEvent[]): string {
  const event = events.find((event) => event.event === "messages")
  expect(event).toBeDefined()
  return (event!.data as [{ id: string }])[0].id
}

function reset(
  convert: ReturnType<typeof createTransport>,
  ids: string[],
  messages: ReturnType<typeof serialized>[] = []
): string[] {
  const events = convert({
    type: "custom",
    data: { type: "stream_retry_reset", discardedMessageIds: ids, messages }
  })
  const event = events.find((event) => event.event === "custom")
  return (event!.data as { discardedMessageIds: string[] }).discardedMessageIds
}

describe("retry discard IDs delivered through the IPC converter", () => {
  it("keeps previews provisional and registers only the child whose chain actually started", () => {
    const convert = createTransport()
    const tasks = ["a", "b", "c", "d", "e"].map(id => ({
      id, name: "task", args: { subagent_type: "general-purpose", description: "review " + id }
    }))
    const preview = (args: Record<string, unknown>) => convert({
      type: "stream", mode: "messages", deferSubagents: true,
      data: [{ id: ["AIMessageChunk"], kwargs: {
        id: "reply", content: "", tool_calls: [{ ...tasks[0], args }]
      } }, {}]
    })
    const start = (owner: string) => convert({ type: "custom", data: { type: "subagent_started", owner } })
    const returned = (owner: string) => convert({ type: "custom", data: { type: "subagent_returned", owner } })
    expect(getCollapsedToolCallSummary(tasks[0])).toBe("子任务执行")
    convert({ type: "stream", mode: "messages", data: [
      { id: ["AIMessageChunk"], kwargs: {
        id: "old", content: "", tool_call_chunks: [{ id: "a", name: "execute", index: 0, args: '{"command":"ls"}' }]
      } }, {}
    ] })
    const receipt = { id: ["ToolMessage"], kwargs: { id: "result", tool_call_id: "a", name: "execute", content: "ok" } }
    convert({ type: "stream", mode: "messages", data: [receipt, { langgraph_node: "tools" }] })
    convert({ type: "stream", mode: "values", data: { messages: [
      { id: ["AIMessage"], kwargs: {
        id: "old", content: "", tool_calls: [{ id: "a", name: "execute", args: { command: "ls" } }]
      } },
      receipt
    ] } })
    for (const args of [{}, tasks[0].args]) {
      const updates = preview(args)
      expect(updates).toMatchObject([{ event: "custom", data: {
        type: "coordinator_ai_snapshot_message",
        assistantMessage: { id: "reply", tool_calls: [{ id: "a", args, taskParentId: null }] }
      } }])
      const { assistantMessage } = updates[0].data as { assistantMessage: { tool_calls: typeof tasks } }
      expect(getCollapsedToolCallSummary(assistantMessage.tool_calls[0])).toBe(
        args === tasks[0].args ? "子任务执行: review a" : "子任务执行"
      )
      expect(assistantMessage.tool_calls[0].args).toEqual(args)
    }
    expect(reset(convert, [])).toContain("reply")
    expect(start("a")).toEqual([])

    const snapshot = (deferSubagents: boolean): IPCEvent => ({
      type: "stream", mode: "values", deferSubagents, data: {
        messages: [{ id: ["AIMessage"], kwargs: { id: "accepted", content: "", tool_calls: tasks } }]
      }
    })
    const cards = (events: StreamEvent[]) => events.flatMap(e => {
      const data = e.data as { type?: string; subagents: { id: string }[] }
      return data.type === "subagents" ? data.subagents.map(child => child.id) : []
    })
    expect(cards(convert(snapshot(true)))).toEqual([])
    const started = start("c")
    expect(cards(started)).toEqual(["c"])
    expect(started).toContainEqual(expect.objectContaining({
      data: expect.objectContaining({ startedTask: { id: "c", parent: "accepted" } })
    }))
    expect(started).toContainEqual(expect.objectContaining({
      data: expect.objectContaining({ subagentMessage: expect.objectContaining({ content: "review c" }) })
    }))
    expect(start("c")).toEqual([])
    expect(cards(start("b"))).toEqual(["c", "b"])
    expect(cards(start("a"))).toEqual(["c", "b", "a"])
    expect(returned("d")).toEqual([])
    expect(returned("c")).toEqual([{ event: "custom", data: { type: "subagent_returned", subagentId: "c" } }])
    const reconnect = (deferSubagents: boolean) => convert({ type: "custom", data: {
      type: "stream_retry_reset", deferSubagents, discardedMessageIds: [],
      messages: [{ id: ["AIMessage"], kwargs: { id: "accepted", content: "", tool_calls: tasks } }]
    } })
    expect(reconnect(true)[0].data).toMatchObject({ messages: [{
      tool_calls: tasks.map(call => ({ ...call, taskParentId: "accepted" }))
    }] })
    const original = reconnect(false)[0].data as { messages: { tool_calls: unknown[] }[] }
    expect(original.messages[0].tool_calls).toEqual(tasks)
    const after = start("e")
    expect(after).toContainEqual(expect.objectContaining({ data: expect.objectContaining({
      subagents: expect.arrayContaining([expect.objectContaining({ id: "c", status: "running" })])
    }) }))
    const failed = convert({ type: "stream", mode: "messages", data: [
      { id: ["ToolMessage"], kwargs: {
        id: "failed", name: "task", tool_call_id: "c", status: "error", content: "failed"
      } }, { langgraph_checkpoint_ns: "tools:parent", langgraph_node: "tools" }
    ] })
    expect(failed).toContainEqual(expect.objectContaining({ data: expect.objectContaining({
      subagents: expect.arrayContaining([expect.objectContaining({ id: "c", status: "failed" })])
    }) }))
    expect(returned("c")).toEqual([])
    expect(cards(convert(snapshot(true)))).not.toContain("d")
    const rejected = convert({ type: "stream", mode: "messages", data: [
      { id: ["ToolMessage"], kwargs: {
        id: "denied", name: "task", tool_call_id: "d", status: "error", content: "denied"
      } }, { langgraph_checkpoint_ns: "tools:parent", langgraph_node: "tools" }
    ] })
    expect(rejected).toMatchObject([{ event: "messages", data: [{ tool_call_id: "d" }, {}] }])
    const denied = convert({ type: "stream", mode: "values", deferSubagents: true,
      data: { messages: [{ id: ["ToolMessage"], kwargs: {
        id: "denied", name: "task", tool_call_id: "d", status: "error", content: "denied"
      } }] } })
    expect(cards(denied)).not.toContain("d")
    expect(start("d")).toEqual([])
    expect(cards(createTransport()(snapshot(false)))).toEqual(["a", "b", "c", "d", "e"])
  })

  it.each([false, true])("keeps repeated task IDs and descriptions apart after reload (deferred=%s)", deferred => {
    const snapshot = (parentId: string, deferSubagents = false): IPCEvent => {
      const parent = serialized("AIMessage", parentId, "")
      const task = {
        id: "call", name: "task", args: { subagent_type: "general-purpose", description: "review" }
      }
      const messages = [{ ...parent, kwargs: { ...parent.kwargs, tool_calls: [task] } }]
      return { type: "stream", mode: "values", deferSubagents, data: { messages } }
    }
    const first = createTransport()(snapshot("first")).find(event =>
      (event.data as { subagentMessage?: Message })?.subagentMessage?.role === "user"
    )
    const { subagentMessage } = first!.data as { subagentMessage: Message }
    const restoredIds = (prompt: Message, parentId: string) => {
      const transport = new ElectronIPCTransport()
      transport.seedSubagentTranscriptBaseline("discard-test", { call: [prompt] })
      const convert = createTransport(transport)
      const events = convert(snapshot(parentId, deferred))
      if (deferred) {
        expect(events.some(event => (event.data as { type?: string })?.type === "subagents")).toBe(false)
        events.push(...convert({ type: "custom", data: { type: "subagent_started", owner: "call" } }))
      }
      const event = events.find(event =>
        (event.data as { type?: string })?.type === "subagents"
      )
      return (event!.data as { subagents: { id: string }[] }).subagents.map(child => child.id)
    }
    expect(restoredIds(subagentMessage, "first")).toEqual(["call"])
    expect(restoredIds(subagentMessage, "second")).toEqual([
      expect.stringMatching(/^call::invocation-/)
    ])
    const legacy = { ...subagentMessage, subagent_invocation_scope: "legacy" }
    expect(restoredIds(legacy, "first")).toEqual(["call"])
    for (const prompt of [subagentMessage, legacy]) {
      const transport = new ElectronIPCTransport()
      transport.seedSubagentTranscriptBaseline("discard-test", { call: [prompt] })
      const convert = createTransport(transport)
      convert(snapshot("first", deferred))
      const events = convert({ type: "stream", mode: "values", deferSubagents: deferred,
        data: { messages: [{ id: ["ToolMessage"], kwargs: {
          id: "result", name: "task", tool_call_id: "call", content: "done", status: "success"
        } }] } })
      expect(events).toContainEqual(expect.objectContaining({
        data: expect.objectContaining({ subagents: [expect.objectContaining({ id: "call", status: "completed" })] })
      }))
    }
  })

  it("seals only the discarded child row even with shared provider ids and late snapshots", () => {
    const convert = createTransport()
    const parent = serialized("AIMessage", "parent", "")
    convert({ type: "stream", mode: "messages", data: [
      { ...parent, kwargs: { ...parent.kwargs, tool_calls: ["a", "b"].map(id => ({
        id, name: "task", args: { subagent_type: "general-purpose", description: id }
      })) } }, { langgraph_node: "agent" }
    ] })
    const child = (owner: string, row: string, text: string, tool = false) => {
      const chunk = serialized("AIMessageChunk", "shared", text)
      return convert({ type: "stream", mode: "messages", data: [
        { ...chunk, kwargs: { ...chunk.kwargs, ...(tool && {
          tool_call_chunks: [{ name: "read_file", id: "lookup", index: 0, args: '{"file":"' }]
        }) } },
        { cmb_subagent_owner_tool_call_id: owner, cmb_subagent_draft_id: row }
      ] })
    }
    const draft = "subagent-assistant-b-1"
    child("a", "subagent-assistant-a-1", "keep")
    expect(JSON.stringify(child("b", draft, "stale", true))).toContain(draft)
    const message = { id: draft, role: "assistant" as const, content: "中断", repetition_interrupted: true,
      created_at: new Date() }
    const discard: IPCEvent = { type: "custom", data: { type: "subagent_draft_discard", owner: "b", message } }
    const removed = convert(discard)
    expect(removed).toContainEqual(expect.objectContaining({
      data: expect.objectContaining({ subagentId: "b", discardedLogIds: [draft, expect.any(String)] })
    }))
    const retry = JSON.stringify(child("b", "subagent-assistant-b-2", "next"))
    expect(retry).toContain("next")
    expect(retry).not.toMatch(/stale|lookup/)
    expect(convert(discard)).toEqual([])
    expect(JSON.stringify(child("a", "subagent-assistant-a-1", "-going", true))).toContain("keep-going")
    const stale = { ...message, content: "stale", reasoning: "old", repetition_interrupted: false }
    expect(mergeTranscriptMessage(mergeTranscriptMessage(stale, message), stale)).toEqual(message)
    const final = {
      id: "subagent-final-b", role: "assistant" as const, created_at: new Date(),
      content: "new", content_priority: 1, replaces_message_id_prefix: "subagent-assistant-b-"
    }
    const rows = upsertTranscriptMessages([message], [final], { completeSnapshot: true })
    expect(rows.map(row => row.content)).toEqual(["中断", "new"])
  })
  it.each(["answer", "draft"])(
    "restores the completed reply's provider after a discarded continuation retries as %s",
    (retryId) => {
      const convert = createTransport()
      const send = (id: string, scope: string) =>
        convert({
          type: "stream",
          mode: "messages",
          data: [
            serialized("AIMessageChunk", id, id),
            { langgraph_node: "agent", checkpoint_ns: scope }
          ]
        })
      const history = [serialized("AIMessage", "completed", "completed")]
      send("completed", "model:first")
      convert({ type: "stream", mode: "values", data: { messages: history } })
      // A hidden completion prompt has no visible user boundary.
      send("draft", "model:continuation")
      expect(reset(convert, ["draft"], history)).toEqual(["draft"])
      expect(messageId(send(retryId, "model:continuation"))).toBe(retryId)
      const events = convert({
        type: "stream",
        mode: "values",
        data: { messages: [...history, serialized("AIMessage", retryId, retryId)] }
      })
      expect(events.find((event) => event.event === "values")?.data).toMatchObject({
        messages: [
          { id: "completed", provider_source_id: "completed", provider_occurrence: 1 },
          { id: retryId, provider_source_id: retryId, provider_occurrence: 1 }
        ]
      })
    }
  )

  it.each([false, true])(
    "retains completed provider occurrences on resume (alias: %s)",
    (alias) => {
      const convert = createTransport()
      const history = [
        {
          ...serialized("AIMessage", "provider", "calling tool"),
          kwargs: {
            id: "provider",
            content: "calling tool",
            tool_calls: [{ id: "c", name: "execute", args: {} }]
          }
        },
        {
          ...serialized("ToolMessage", "tool", "done"),
          kwargs: { id: "tool", content: "done", tool_call_id: "c" }
        }
      ]
      const values: IPCEvent = { type: "stream", mode: "values", data: { messages: history } }
      const scoped = (scope: string): IPCEvent => {
        const event = reasoning("provider")
        ;(event.data as unknown[])[1] = { langgraph_node: "agent", checkpoint_ns: scope }
        return event
      }
      convert(scoped("model:first"))
      if (alias)
        convert({
          type: "custom",
          data: {
            type: "message_id_alias",
            fromId: "provider",
            toId: "completed-canonical",
            role: "assistant",
            currentRunCompleted: true,
            providerSourceId: "provider",
            providerOccurrence: 1
          }
        })
      convert(values)
      const failedId = messageId(convert(scoped("model:retry")))
      expect(failedId).not.toBe("provider")
      reset(convert, ["provider", failedId], history)
      convert(values)
      expect(messageId(convert(scoped("model:retry")))).toBe(failedId)
    }
  )
  it("includes renderer fallback IDs absent from the main-process reset", () => {
    const convert = createTransport()
    const firstId = messageId(convert(reasoning()))
    expect(firstId).toMatch(/^values:/)
    expect(reset(convert, [])).toEqual([firstId])
    expect(messageId(convert(reasoning()))).toBe(firstId)
  })

  for (const useCanonicalId of [false, true]) {
    it(`resolves ${useCanonicalId ? "canonical" : "raw"} IDs without discarding same-name history`, () => {
      const convert = createTransport()
      const history = [serialized("HumanMessage", "shared")]
      convert({
        type: "custom",
        data: {
          type: "current_run_user_injected",
          messages: [{ id: "shared", content: "history" }]
        }
      })
      const liveId = messageId(convert(reasoning("shared")))
      expect(liveId).not.toBe("shared")
      expect(reset(convert, [useCanonicalId ? liveId : "shared"], history)).toEqual([liveId])
    })
  }

  it("discards only the current occurrence when the provider ID is reused", () => {
    const convert = createTransport()
    const history = [
      serialized("AIMessage", "provider"),
      serialized("AIMessage", buildMessageSameRoleDuplicateId("provider", "assistant", 2))
    ]
    reset(convert, [], history)
    const liveId = messageId(convert(reasoning("provider", 3)))
    expect(liveId).toBe(buildMessageSameRoleDuplicateId("provider", "assistant", 3))
    expect(reset(convert, ["provider"], history)).toEqual([liveId])
  })

  it("preserves a checkpointed system message sharing the failed assistant source ID", () => {
    const convert = createTransport()
    const history = [serialized("SystemMessage", "shared")]
    reset(convert, [], history)
    const liveId = messageId(convert(reasoning("shared")))
    expect(liveId).not.toBe("shared")
    expect(reset(convert, ["shared"], history)).toEqual([liveId])
  })

  it("retains a failed assistant ID when same-name system history was never streamed", () => {
    const convert = createTransport()
    const liveId = messageId(convert(reasoning("shared")))
    expect(liveId).toBe("shared")
    expect(reset(convert, [liveId], [serialized("SystemMessage", "shared")])).toEqual([liveId])
  })

  for (const type of ["SystemMessage", "ToolMessage"]) {
    it(`retains a failed ${type} ID when same-name assistant history was never streamed`, () => {
      const convert = createTransport()
      const liveId = messageId(
        convert({
          type: "stream",
          mode: "messages",
          data: [
            {
              ...serialized(type, "shared", "failed output"),
              kwargs: {
                id: "shared",
                content: "failed output",
                ...(type === "ToolMessage" ? { tool_call_id: "call", name: "read_file" } : {})
              }
            },
            { langgraph_node: "agent" }
          ]
        })
      )
      expect(liveId).toBe("shared")
      expect(reset(convert, [liveId], [serialized("AIMessage", "shared")])).toEqual([liveId])
    })
  }

  it("includes both alias identities while preserving earlier provider occurrences", () => {
    const convert = createTransport()
    const history = [serialized("AIMessage", "provider")]
    reset(convert, [], history)
    const liveId = messageId(convert(reasoning("provider", 2)))
    const stableId = "current-run-assistant:retry"
    convert({
      type: "custom",
      data: {
        type: "message_id_alias",
        fromId: liveId,
        toId: stableId,
        role: "assistant",
        currentRunCompleted: true,
        providerSourceId: "provider",
        providerOccurrence: 2
      }
    })
    const discarded = reset(convert, [stableId], history)
    expect(new Set(discarded)).toEqual(new Set([liveId, stableId]))
    expect(discarded).not.toContain("provider")
  })

  for (const resetId of ["live", "canonical"]) {
    it(`expands a values-adopted alias when reset names its ${resetId} identity`, () => {
      const convert = createTransport()
      const liveId = messageId(convert(reasoning("live")))
      const events = convert({
        type: "stream",
        mode: "values",
        data: { messages: [serialized("AIMessage", "canonical", "final answer")] }
      })
      expect(
        events.some(
          (event) =>
            event.event === "custom" &&
            (event.data as { type?: string }).type === "message_id_alias"
        )
      ).toBe(true)
      expect(new Set(reset(convert, [resetId]))).toEqual(new Set([liveId, "canonical"]))
    })
  }
})

it("scopes early child phases and retains the sibling row after the first receipt", () => {
  const convert = createTransport()
  const parent = serialized("AIMessage", "parent", "")
  const task = (id: string) => ({ id, name: "task", args: { subagent_type: "general-purpose", description: id } })
  convert({ type: "stream", mode: "messages", data: [
    { ...parent, kwargs: { ...parent.kwargs, tool_calls: [task("a"), task("b")] } },
    { langgraph_node: "agent" }
  ] })
  const phase = (owner: string) => convert({ type: "custom", data: {
    type: "child_tool_phase", owner, invocation: { parentId: "same", callId: "slow", slot: 0 },
    toolPhase: "running"
  } })
  const child = (owner: string) => {
    const chunk = serialized("AIMessageChunk", "same", "processing")
    return convert({ type: "stream", mode: "messages", data: [
      { ...chunk, kwargs: { ...chunk.kwargs, tool_calls: ["slow", "fast"].map(id => ({
        id, name: "read_file", args: { path: id }
      })) } }, { cmb_subagent_owner_tool_call_id: owner, cmb_subagent_draft_id: "row-" + owner }
    ] })
  }
  expect(phase("a")).toEqual([])
  expect(JSON.stringify(child("b"))).not.toContain("child_tool_phase")
  expect(JSON.stringify(child("a"))).toContain("child_tool_phase")
  convert({ type: "stream", mode: "messages", data: [
    { id: ["ToolMessage"], kwargs: { id: "receipt", name: "read_file", tool_call_id: "fast", content: "done" } },
    { cmb_subagent_owner_tool_call_id: "a" }
  ] })
  for (const owner of ["a", "b"]) {
    expect(phase(owner)).toEqual([{ event: "custom", data: {
      type: "child_tool_phase", subagentId: owner, toolPhase: "running",
      invocation: { parentId: "row-" + owner, callId: "slow", slot: 0 }
    } }])
  }
  reset(convert, [])
  expect(phase("a")).toEqual([])
})
