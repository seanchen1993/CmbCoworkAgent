import { describe, expect, it, vi } from "vitest"
import type { Message } from "@langchain/langgraph-sdk"
import type { UseStreamTransport } from "@langchain/langgraph-sdk/react"
import { createElectronStream } from "./electron-stream"
import { ElectronIPCTransport } from "./electron-transport"
import { createCompactToolProjector, type CompactTurnOutcome } from "./compact-tool-projection"
import type { Message as ChatMessage } from "../types"
import { createStreamDataSerializer } from "../../../main/ipc/stream-data-serialization"
import recordedProviderStream from "../../../../tests/fixtures/reused-provider-live-stream.json"
import {
  createLiveStreamCumulativeFrameProjector,
  createLiveStreamMessageIdNormalizer,
  createLiveStreamMessageMerger,
  applyLiveStreamMessageIdAliases,
  type LiveStreamMessage
} from "./live-stream-messages"

type Event = { event: string; data: unknown }
type StreamMessage = Message & Pick<LiveStreamMessage, "reasoning">
const ai = (id: string, content: string): Extract<Message, { type: "ai" }> => ({
  id,
  type: "ai",
  content
})
const tool = (id: string): Message => ({
  id,
  type: "tool",
  content: id,
  tool_call_id: `call-${id}`
})
const chunk = (message: StreamMessage): Event => ({ event: "messages", data: [message, {}] })
const values = (messages: StreamMessage[]): Event => ({ event: "values", data: { messages } })

async function run(events: Event[]) {
  const frames: Message[][] = []
  const errors: unknown[] = []
  const transport: UseStreamTransport = {
    async stream() {
      return (async function* () {
        for (const event of events) yield event
      })()
    }
  }
  const stream = createElectronStream({
    transport,
    threadId: "test",
    onError: (e) => errors.push(e)
  })
  stream.subscribe(() => frames.push(stream.messages))
  await stream.submit(null)
  expect(errors).toEqual([])
  for (const frame of frames) {
    expect(Array.from(frame).every((message) => message && typeof message.id === "string")).toBe(
      true
    )
    expect(new Set(frame.map((message) => message.id)).size).toBe(frame.length)
  }
  return { stream, frames }
}

describe("Electron stream snapshot regression", () => {
  it("resets the last error before a new submission, including an immediate failure", async () => {
    const events: string[] = []
    let fail = true
    const stream = createElectronStream({
      threadId: "test",
      onTurnStart: () => events.push("start"),
      onCustomEvent: data => events.push((data as { type: string }).type),
      onError: () => events.push("error"),
      transport: {
        async stream() {
          return (async function* () {
            if (fail) {
              yield { event: "custom", data: { type: "error_detail", detail: { status: 485 } } }
              yield { event: "error", data: { error: "485" } }
            } else {
              yield chunk(ai("reply", "正常回复"))
            }
          })()
        }
      }
    })
    await stream.submit(null)
    expect(events).toEqual(["start", "error_detail", "error"])
    fail = false
    await stream.submit({ messages: [{ type: "human", content: "继续" }] })
    expect(events).toEqual(["start", "error_detail", "error", "start"])
  })

  it.each([
    { protectedDraft: true, discard: true },
    { protectedDraft: true, discard: false },
    { protectedDraft: false, discard: false }
  ])(
    "stops before the next submit (protected=$protectedDraft, discard=$discard)",
    async ({ protectedDraft, discard }) => {
      const transport = new ElectronIPCTransport()
      const onError = vi.fn()
      let deliver!: (event: unknown) => void
      const cleanup = vi.fn()
      const agent = {
        streamAgent: vi.fn((_id, _message, _cmd, callback) => {
          deliver = callback
          return cleanup
        })
      }
      vi.stubGlobal("window", { api: { agent } })
      try {
        const stream = createElectronStream({ transport, threadId: "test", onError })
        let firstFinal: Message[] = []
        const submit = (id: string) =>
          stream.submit(
            { messages: [{ id, type: "human", content: id }] },
            {
              config: { configurable: { hook_turn_id: id } },
              onCompactWorkFinished: () => {
                if (id === "first") firstFinal = [...stream.messages]
              }
            }
          )
        const first = submit("first")
        await vi.waitFor(() => expect(agent.streamAgent).toHaveBeenCalledOnce())
        const serialize = createStreamDataSerializer({ projectMessageChunks: true })
        const prompt = {
          id: ["langchain_core", "messages", "HumanMessage"],
          kwargs: { id: "first", content: "first" }
        }
        const draft = {
          id: ["langchain_core", "messages", "AIMessageChunk"],
          kwargs: { id: "draft", content: "partial" }
        }
        deliver({
          type: "stream",
          mode: "values",
          ...serialize("values", { messages: [prompt] }),
          protectDraft: protectedDraft
        })
        deliver({
          type: "stream",
          mode: "messages",
          ...serialize("messages", [draft, { langgraph_node: "agent" }])
        })
        await vi.waitFor(() => expect(stream.messages.at(-1)?.content).toBe("partial"))
        const acknowledgement = Promise.withResolvers<void>()
        const cancel = vi.fn(() => acknowledgement.promise)
        const stop = stream.stopWithOutcome(undefined, cancel)
        expect(cancel).toHaveBeenCalledTimes(protectedDraft ? 1 : 0)
        const second = submit("second")
        if (protectedDraft) expect(cleanup).not.toHaveBeenCalled()
        if (discard)
          deliver({
            type: "custom",
            data: {
              type: "stream_retry_reset",
              messages: [prompt],
              discardedMessageIds: ["draft"]
            }
          })
        acknowledgement.resolve()
        await Promise.all([stop, first])
        expect(firstFinal.some((m) => m.content === "partial")).toBe(!discard)
        await vi.waitFor(() => expect(agent.streamAgent).toHaveBeenCalledTimes(2))
        expect(stream.messages.some((m) => m.content === "partial")).toBe(false)
        deliver({ type: "done" })
        await second
        expect(onError).not.toHaveBeenCalled()
        expect(cleanup).toHaveBeenCalledTimes(2)
      } finally {
        vi.unstubAllGlobals()
      }
    }
  )

  it.each([false, true])("only acknowledges admitted user prompts (accepted=%s)", async accepted => {
    const receipt = vi.fn()
    const stream = createElectronStream({
      threadId: "test",
      transport: {
        async stream() {
          return (async function* () {
            if (accepted) yield { event: "custom", data: { type: "user_prompt_accepted", workspacePath: "/project" } }
            else yield { event: "error", data: { error: "WORKSPACE_REQUIRED" } }
          })()
        }
      }
    })
    await stream.submit(null, { onPromptAccepted: receipt })
    expect(receipt).toHaveBeenCalledTimes(accepted ? 1 : 0)
    if (accepted) expect(receipt).toHaveBeenCalledWith("/project")
  })

  it("lets a submission reconcile its own stream error before reporting it globally", async () => {
    const onError = vi.fn()
    const onSubmitError = vi.fn()
    const stream = createElectronStream({
      threadId: "test",
      onError,
      transport: {
        async stream() {
          return (async function* () {
            yield { event: "error", data: { error: "connection closed" } }
          })()
        }
      }
    })
    await stream.submit(null, { onSubmitError })
    expect(onSubmitError).toHaveBeenCalledOnce()
    expect(onError).not.toHaveBeenCalled()
    await stream.submit(null)
    expect(onError).toHaveBeenCalledOnce()
  })

  it("identifies the active desktop prompt for Stop and scopes failures to their own prompt", async () => {
    const onError = vi.fn()
    const stream = createElectronStream({
      threadId: "test",
      onError,
      transport: {
        async stream({ config, signal }) {
          return (async function* () {
            if (config?.configurable?.hook_turn_id === "first") {
              yield chunk(ai("partial", "部分回复"))
              if (!signal?.aborted) {
                await new Promise<void>((resolve) => {
                  signal?.addEventListener("abort", () => resolve(), { once: true })
                })
              }
            } else {
              yield { event: "error", data: { error: "connection closed" } }
            }
          })()
        }
      }
    })
    const first = stream.submit(null, { trackCompactOutcome: true, config: { configurable: { hook_turn_id: "first" } } })
    await vi.waitFor(() => expect(stream.messages[0]?.id).toBe("partial"))
    const followUp = stream.submit(null, { trackCompactOutcome: true, config: { configurable: { hook_turn_id: "follow-up" } } })
    expect(stream.getActiveUserMessageId()).toBe("first")
    await stream.stop()
    await first
    await followUp
    expect(onError).toHaveBeenCalledOnce()
    expect(onError).toHaveBeenCalledWith(expect.anything(), "follow-up")
    expect(stream.getActiveUserMessageId()).toBeUndefined()
  })

  it.each(["interrupted", "failed"] as const)(
    "keeps the visible Goal resume prompt for a %s run without modifying its transport config",
    async (outcome) => {
      const onError = vi.fn()
      let finishRun!: () => void
      const waitForFailure = new Promise<void>((resolve) => { finishRun = resolve })
      const transport = vi.fn<UseStreamTransport["stream"]>(async ({ signal }) =>
        (async function* () {
          yield chunk(ai("partial", "Goal 继续后的部分回复"))
          if (outcome === "failed") {
            await waitForFailure
            yield { event: "error", data: { error: "connection closed" } }
          } else if (!signal?.aborted) {
            await new Promise<void>((resolve) => {
              signal?.addEventListener("abort", () => resolve(), { once: true })
            })
          }
        })()
      )
      const stream = createElectronStream({ threadId: "test", onError, transport: { stream: transport } })
      const submission = stream.submit(
        { messages: [{ type: "human", content: "/goal resume" }] },
        {
          trackCompactOutcome: true,
          visibleUserMessageId: "goal-resume-prompt",
          config: { configurable: { model_id: "test-model" } }
        }
      )
      await vi.waitFor(() => expect(stream.messages[0]?.id).toBe("partial"))
      const [request] = transport.mock.calls[0]
      expect(request.config?.configurable).toEqual({ thread_id: "test", model_id: "test-model" })
      expect(request).not.toHaveProperty("visibleUserMessageId")
      expect(stream.getActiveUserMessageId()).toBe("goal-resume-prompt")
      if (outcome === "interrupted") {
        await stream.stop()
        expect(onError).not.toHaveBeenCalled()
      } else finishRun()
      await submission
      if (outcome === "failed") {
        expect(onError).toHaveBeenCalledExactlyOnceWith(expect.anything(), "goal-resume-prompt")
      }
      expect(stream.getActiveUserMessageId()).toBeUndefined()
    }
  )

  it.each([
    { initial: "prompt", guide: false },
    { initial: "prompt", guide: true },
    { initial: "resume", guide: false },
    { initial: "resume", guide: true },
    { initial: undefined, guide: false },
    { initial: undefined, guide: true }
  ])(
    "keeps reset ownership across consecutive retries (initial=$initial, guide=$guide)",
    async ({ initial, guide }) => {
      const ipc = new ElectronIPCTransport() as unknown as {
        convertToSDKEvents(event: unknown, threadId: string, agentMode: string): Event[]
      }
      const send = (data: unknown) => ipc.convertToSDKEvents({ type: "custom", data }, "test", "normal")
      const onCustomEvent = vi.fn()
      async function* events() {
        if (guide) {
          yield chunk(ai("earlier", "previous work"))
          yield* send({ type: "current_run_user_injected", messages: [{ id: "guide", content: "edit" }] })
        }
        yield* send({ type: "stream_retry_reset", discardedMessageIds: ["first-draft"] })
        yield* send({ type: "stream_retry_reset", discardedMessageIds: ["draft"] })
        yield chunk(ai("draft", "new answer"))
      }
      const stream = createElectronStream({
        threadId: "test", onCustomEvent, transport: { stream: async () => events() }
      })
      await stream.submit(
        null,
        initial === "prompt"
          ? { config: { configurable: { hook_turn_id: initial } } }
          : { command: { resume: { approved: true } }, visibleUserMessageId: initial }
      )
      const resets = onCustomEvent.mock.calls
        .map(([data]) => data)
        .filter((data) => data.type === "stream_retry_reset")
      const owner = guide ? "guide" : initial
      expect(resets.map((data) => data.workUserMessageId)).toEqual([owner, owner])
      expect(resets.map((data) => data.discardedMessageIds)).toEqual([["first-draft"], ["draft"]])
      expect(stream.messages.map(message => message.content)).toEqual(["new answer"])
    }
  )

  it("keeps a discarded repetition failure on the latest guide after earlier work finished", async () => {
    const ipc = new ElectronIPCTransport() as unknown as {
      convertToSDKEvents(event: unknown, threadId: string, agentMode: string): Event[]
    }
    const send = (data: unknown) => ipc.convertToSDKEvents({ type: "custom", data }, "test", "normal")
    const onCustomEvent = vi.fn()
    async function* events() {
      yield* send({ type: "current_run_user_injected", messages: [{ id: "first", content: "read" }] })
      yield chunk(ai("answer", "finished"))
      yield* send({ type: "current_run_user_injected", messages: [{ id: "second", content: "write" }] })
      yield chunk(ai("draft", "repeated"))
      yield* send({ type: "stream_retry_reset", discardedMessageIds: ["draft"] })
      yield* send({ type: "repetition_failed", userMessageId: "prompt", reason: "repeated" })
    }
    const stream = createElectronStream({
      threadId: "test", onCustomEvent, transport: { stream: async () => events() }
    })
    await stream.submit(null, { config: { configurable: { hook_turn_id: "prompt" } } })
    const failure = onCustomEvent.mock.calls.find(([event]) => event.type === "repetition_failed")?.[0]
    expect(failure).toMatchObject({ userMessageId: "prompt", workUserMessageId: "second" })
  })

  it.each(["interrupted", "failed", "repetition"] as const)("scopes a %s desktop run to its last committed steer", async (outcome) => {
    const transport = new ElectronIPCTransport() as unknown as {
      convertToSDKEvents(event: unknown, threadId: string, agentMode: string): Event[]
    }
    const steer = (messages: unknown[]) => transport.convertToSDKEvents({
      type: "custom", data: { type: "current_run_user_injected", messages }
    }, "test", "normal")
    let admitSteer!: () => void
    const waitForSteer = new Promise<void>(resolve => { admitSteer = resolve })
    let failRun!: () => void
    const waitForFailure = new Promise<void>(resolve => { failRun = resolve })
    const onError = vi.fn()
    const onCustomEvent = vi.fn()
    const stream = createElectronStream({
      threadId: "test",
      onError,
      onCustomEvent,
      transport: {
        async stream({ config, signal }) {
          expect(config?.configurable?.hook_turn_id).toBe("prompt")
          return (async function* () {
            yield* steer([{ id: "not-injected", content: null }])
            yield chunk(ai("before", "before steer"))
            await waitForSteer
            yield { event: "custom", data: { type: "user_prompt_accepted" } }
            yield* steer([
              { id: "guide-one", content: "first correction" },
              { id: "guide-two", content: "second correction" },
              { id: "invalid-tail" }
            ])
            yield chunk(ai("after", "after steer"))
            if (outcome === "repetition") {
              await waitForFailure
              yield { event: "custom", data: { type: "repetition_failed", userMessageId: "prompt", reason: "repeated" } }
            } else if (outcome === "failed") {
              await waitForFailure
              yield { event: "error", data: { error: "connection closed" } }
            } else if (!signal?.aborted) {
              await new Promise<void>(resolve => signal?.addEventListener("abort", () => resolve(), { once: true }))
            }
          })()
        }
      }
    })
    const submission = stream.submit(null, { trackCompactOutcome: true, config: { configurable: { hook_turn_id: "prompt" } } })
    await vi.waitFor(() => expect(stream.messages.at(-1)?.id).toBe("before"))
    expect(stream.getActiveUserMessageId()).toBe("prompt")
    expect(stream.getActiveWorkUserMessageIds()).toBeUndefined()
    const guidesVisibleInFrames: string[][] = []
    const unsubscribe = stream.subscribe(() => {
      if (stream.messages.some(message => message.id === "guide-one")) {
        guidesVisibleInFrames.push([...(stream.getActiveWorkUserMessageIds() ?? [])])
      }
    })
    admitSteer()
    await vi.waitFor(() => expect(stream.messages.at(-1)?.id).toBe("after"))
    unsubscribe()
    expect(guidesVisibleInFrames.length).toBeGreaterThan(0)
    expect(guidesVisibleInFrames.every(ids => ids.includes("prompt"))).toBe(true)
    expect([...stream.getActiveWorkUserMessageIds()!]).toEqual(["prompt", "guide-one", "guide-two"])
    const stoppedId = stream.getActiveUserMessageId()
    expect(stoppedId).toBe("guide-two")
    if (outcome === "interrupted") await expect(stream.stopWithOutcome()).resolves.toBe("guide-two")
    else failRun()
    await submission
    expect(stream.getActiveWorkUserMessageIds()).toBeUndefined()
    if (outcome === "failed") expect(onError).toHaveBeenCalledExactlyOnceWith(expect.anything(), "guide-two")
    else expect(onError).not.toHaveBeenCalled()

    const user = (id: string): ChatMessage => ({ id, role: "user", content: id, created_at: new Date(0) })
    const work = (id: string): ChatMessage => ({
      id, role: "assistant", content: "", tool_calls: [{ id, name: "execute", args: {} }], created_at: new Date(0)
    })
    const answer = (id: string): ChatMessage => ({ id, role: "assistant", content: id, created_at: new Date(0) })
    const messages = [user("prompt"), work("work-before"), answer("before"), user("guide-one"),
      user("guide-two"), work("work-after"), answer("after")]
    const failure = onCustomEvent.mock.calls.find(([event]) => event.type === "repetition_failed")?.[0]
    if (outcome === "repetition") {
      expect(failure).toMatchObject({ userMessageId: "prompt", workUserMessageId: "guide-two" })
    }
    const terminalId = outcome === "failed" ? onError.mock.calls[0][1] : failure?.workUserMessageId ?? stoppedId
    const turnOutcomes = new Map<string, CompactTurnOutcome>([[terminalId, outcome === "repetition" ? "failed" : outcome]])
    const projection = createCompactToolProjector()({
      enabled: true, threadId: "test", messages, visibleMessageIndexes: messages.map((_, index) => index),
      changedMessages: [], structureVersion: 1, isLoading: false, turnOutcomes
    })!
    expect(projection.rows.get(1)?.history).toMatchObject({ open: false, interrupted: false })
    expect(projection.rows.get(5)?.history).toMatchObject({ open: true, interrupted: outcome === "interrupted" })
  })

  it.each([
    { earlierOwner: "prompt", handleLocally: false },
    { earlierOwner: "guide-one", handleLocally: true }
  ])("keeps failed work visible when the newest guide has no reply ($earlierOwner)", async ({
    earlierOwner, handleLocally
  }) => {
    const transport = new ElectronIPCTransport() as unknown as {
      convertToSDKEvents(event: unknown, threadId: string, agentMode: string): Event[]
    }
    const guide = (id: string) => transport.convertToSDKEvents({
      type: "custom", data: { type: "current_run_user_injected", messages: [{ id, content: id }] }
    }, "test", "normal")
    const request = { ...ai("read", ""), tool_calls: [{ id: "read", name: "read_file", args: { path: "a.txt" } }] }
    const onError = vi.fn()
    const onSubmitError = vi.fn()
    const onPromptAccepted = vi.fn()
    const stream = createElectronStream({
      threadId: "test",
      onError,
      transport: {
        async stream() {
          return (async function* () {
            yield { event: "custom", data: { type: "user_prompt_accepted", workspacePath: "/project" } }
            if (earlierOwner === "guide-one") yield* guide("guide-one")
            yield chunk(request)
            yield chunk(ai("progress", "Work in progress"))
            if (earlierOwner === "prompt") yield* guide("guide-one")
            yield* guide("guide-two")
            yield { event: "error", data: { error: "connection closed" } }
          })()
        }
      }
    })
    await stream.submit(null, {
      trackCompactOutcome: true,
      config: { configurable: { hook_turn_id: "prompt" } },
      onPromptAccepted,
      onSubmitError: handleLocally ? onSubmitError : undefined
    })
    expect(onPromptAccepted).toHaveBeenCalledExactlyOnceWith("/project")
    const callback = handleLocally ? onSubmitError : onError
    expect(callback).toHaveBeenCalledExactlyOnceWith(expect.anything(), earlierOwner)
    expect(handleLocally ? onError : onSubmitError).not.toHaveBeenCalled()

    const prompt: ChatMessage = { id: "prompt", role: "user", content: "prompt", created_at: new Date(0) }
    const messages: ChatMessage[] = [prompt, ...stream.messages.map((message): ChatMessage => ({
      id: message.id!,
      role: message.type === "human" ? "user" : "assistant",
      content: String(message.content),
      tool_calls: message.type === "ai" && message.id === request.id ? request.tool_calls : undefined,
      created_at: new Date(0)
    }))]
    const failedUserId = callback.mock.calls[0][1]
    const projection = createCompactToolProjector()({
      enabled: true, threadId: "test", messages, visibleMessageIndexes: messages.map((_, index) => index),
      changedMessages: [], structureVersion: 1, isLoading: false, failed: true,
      turnOutcomes: new Map([[failedUserId, "failed"]])
    })!
    expect(projection.rows.get(messages.findIndex(message => message.id === "read"))?.history)
      .toMatchObject({ open: true, collapsible: false })
  })

  it("drains buffered receipts before returning the stopped submission's last committed guide", async () => {
    const onPromptAccepted = vi.fn()
    const stream = createElectronStream({
      threadId: "test",
      transport: {
        async stream({ signal, config }) {
          return (async function* () {
            if (config?.configurable?.hook_turn_id !== "prompt") {
              yield chunk(ai("followup-answer", "normal followup"))
              return
            }
            yield chunk(ai("partial", "before guide"))
            if (!signal.aborted) {
              await new Promise<void>(resolve => signal.addEventListener("abort", () => resolve(), { once: true }))
            }
            yield { event: "custom", data: { type: "user_prompt_accepted" } }
            yield {
              event: "custom",
              data: { type: "current_run_user_injected", messages: [{ id: "guide", content: "guide" }] }
            }
          })()
        }
      }
    })
    const running = stream.submit(null, {
      trackCompactOutcome: true,
      onPromptAccepted,
      config: { configurable: { hook_turn_id: "prompt" } }
    })
    await vi.waitFor(() => expect(stream.messages[0]?.id).toBe("partial"))
    const followup = stream.submit(null, { config: { configurable: { hook_turn_id: "followup" } } })
    const stopping = stream.stopWithOutcome()
    await expect(stopping).resolves.toBe("guide")
    expect(onPromptAccepted).toHaveBeenCalledOnce()
    await Promise.all([running, followup])
    expect(stream.messages[0]?.id).toBe("followup-answer")
  })

  it.each([
    { earlierWork: "prompt", latestWork: "none", buffered: true, stoppedId: "prompt" },
    { earlierWork: "guide-one", latestWork: "none", buffered: true, stoppedId: "guide-one" },
    { earlierWork: "guide-one", latestWork: "text", buffered: false, stoppedId: "guide-two" },
    { earlierWork: "prompt", latestWork: "text", buffered: false, stoppedId: "guide-two" },
    { earlierWork: "prompt", latestWork: "reasoning", buffered: false, stoppedId: "guide-two" },
    { earlierWork: "prompt", latestWork: "tool", buffered: false, stoppedId: "guide-two" },
    { earlierWork: "none", latestWork: "none", buffered: true, stoppedId: "guide-two" }
  ])("resolves Stop from this run's visible work: $earlierWork / $latestWork / buffered=$buffered", async ({
    earlierWork, latestWork, buffered, stoppedId
  }) => {
    const transport = new ElectronIPCTransport() as unknown as {
      convertToSDKEvents(event: unknown, threadId: string, agentMode: string): Event[]
    }
    const convert = (event: unknown) => transport.convertToSDKEvents(event, "test", "normal")
    const guide = (id: string) => convert({
      type: "custom", data: { type: "current_run_user_injected", messages: [{ id, content: id }] }
    })
    const stream = createElectronStream({
      threadId: "test",
      transport: {
        async stream({ signal }) {
          return (async function* () {
            yield* convert({ type: "stream", mode: "values", data: { messages: [
              { kwargs: { type: "human", id: "old-prompt", content: "older question" } },
              { kwargs: { type: "ai", id: "old-history", content: "not from this run" } },
              { kwargs: { type: "human", id: "prompt", content: "current question" } }
            ] } })
            if (earlierWork === "prompt") yield chunk(ai("before-first-guide", "work already shown"))
            yield* guide("guide-one")
            if (earlierWork === "guide-one") yield chunk(ai("after-first-guide", "work already shown"))
            const pendingStop = signal.aborted
              ? Promise.resolve()
              : new Promise<void>(resolve => signal.addEventListener("abort", () => resolve(), { once: true }))
            if (buffered) await pendingStop
            yield* guide("guide-two")
            if (latestWork === "text") yield chunk(ai("after-last-guide", "partial"))
            if (latestWork === "reasoning") {
              yield* convert({
                type: "custom",
                data: {
                  type: "coordinator_ai_snapshot_message",
                  assistantMessage: { ...ai("after-last-guide", ""), reasoning: "still reviewing" }
                }
              })
            }
            if (latestWork === "tool") yield chunk(tool("after-last-guide"))
            if (!buffered) await pendingStop
          })()
        }
      }
    })
    const running = stream.submit(null, { trackCompactOutcome: true, config: { configurable: { hook_turn_id: "prompt" } } })
    const beforeBufferedGuide = earlierWork === "guide-one" ? "after-first-guide" : "guide-one"
    const frameMarker = buffered ? beforeBufferedGuide : "after-last-guide"
    await vi.waitFor(() => expect(stream.messages.at(-1)?.id).toBe(frameMarker))
    expect(stream.messages.some(message => message.id === "prompt")).toBe(false)
    const stoppedBeforeGuideReply = vi.fn()
    await expect(stream.stopWithOutcome(stoppedBeforeGuideReply)).resolves.toBe(stoppedId)
    if (stoppedId !== "guide-two") expect(stoppedBeforeGuideReply).toHaveBeenCalledExactlyOnceWith(stoppedId, "prompt")
    else expect(stoppedBeforeGuideReply).not.toHaveBeenCalled()
    await running
  })

  it.each([
    { terminal: "stop", snapshot: "full" },
    { terminal: "switch-then-stop", snapshot: "append" },
    { terminal: "error", snapshot: "full" },
    { terminal: "stop", snapshot: "append" },
    { terminal: "error", snapshot: "append" },
    { terminal: "classic-error", snapshot: "full" }
  ])("keeps the earlier guide's work across $snapshot values and $terminal", async ({ terminal, snapshot }) => {
    const transport = new ElectronIPCTransport() as unknown as {
      convertToSDKEvents(event: unknown, threadId: string, agentMode: string): Event[]
    }
    const convert = (event: unknown) => transport.convertToSDKEvents(event, "test", "normal")
    const guide = (id: string) => convert({
      type: "custom", data: { type: "current_run_user_injected", messages: [{ id, content: id }] }
    })
    const onError = vi.fn()
    const stopping = terminal === "stop" || terminal === "switch-then-stop"
    let compact = terminal !== "classic-error" && terminal !== "switch-then-stop"
    let lastGuideDelivered = false
    const stream = createElectronStream({
      threadId: "test",
      compactOutcomeEnabled: () => compact,
      onError,
      transport: {
        async stream({ signal }) {
          return (async function* () {
            yield chunk(ai("original-work", "original work"))
            yield* guide("guide-one")
            yield chunk({ ...ai("guided-work", "work for the first guide"), tool_calls: [
              { id: "read-file", name: "read_file", args: { path: "guide.txt" } }
            ] })
            const result = { kwargs: { type: "tool", id: "read-result", tool_call_id: "read-file", content: "tool output" } }
            yield* convert({
              type: "stream", mode: "values", valuesSnapshotKind: snapshot,
              data: { messages: snapshot === "full" ? [
                { kwargs: { type: "human", id: "prompt", content: "initial prompt" } },
                { kwargs: { type: "ai", id: "original-work", content: "original work" } },
                { kwargs: { type: "human", id: "guide-one", content: "prepared model input" } },
                { kwargs: { type: "ai", id: "guided-work", content: "work for the first guide" } },
                result
              ] : [result] }
            })
            expect(stream.messages.find(message => message.id === "guide-one")?.content)
              .toBe(snapshot === "full" ? "guide-one" : undefined)
            yield* guide("guide-two")
            lastGuideDelivered = true
            if (!stopping) {
              yield { event: "error", data: { error: "connection closed" } }
            } else if (!signal.aborted) {
              await new Promise<void>(resolve => signal.addEventListener("abort", () => resolve(), { once: true }))
            }
          })()
        }
      }
    })
    const running = stream.submit(null, { trackCompactOutcome: compact, config: { configurable: { hook_turn_id: "prompt" } } })
    if (stopping) {
      if (!compact) {
        await vi.waitFor(() => expect(lastGuideDelivered).toBe(true))
        expect(stream.getActiveUserMessageId()).toBeUndefined()
        compact = true
        expect([...stream.getActiveWorkUserMessageIds() ?? []]).toEqual(["prompt", "guide-one", "guide-two"])
      }
      await vi.waitFor(() => expect(stream.getActiveUserMessageId()).toBe("guide-two"))
      const remember = vi.fn()
      await expect(stream.stopWithOutcome(remember)).resolves.toBe("guide-one")
      expect(remember).toHaveBeenCalledExactlyOnceWith("guide-one", "prompt")
      await running
    } else if (terminal === "error") {
      await running
      expect(onError).toHaveBeenCalledExactlyOnceWith(expect.anything(), "guide-one")
    } else {
      await running
      expect(onError).toHaveBeenCalledExactlyOnceWith(expect.anything())
      expect(stream.messages.filter(message => message.type === "human").map(message => message.id))
        .toEqual(["guide-one", "guide-two"])
    }
  })

  it.each([
    { originalWork: "completed", guideSnapshot: false },
    { originalWork: "completed", guideSnapshot: true },
    { originalWork: "not started", guideSnapshot: false },
    { originalWork: "discarded", guideSnapshot: false }
  ])("attributes a stop before the first guide reply ($originalWork, guide snapshot=$guideSnapshot)",
    async ({ originalWork, guideSnapshot }) => {
      const transport = new ElectronIPCTransport() as unknown as {
        convertToSDKEvents(event: unknown, threadId: string, agentMode: string): Event[]
      }
      const convert = (event: unknown) => transport.convertToSDKEvents(event, "test", "normal")
      const serializer = createStreamDataSerializer()
      const initial = { kwargs: { type: "human", id: "prompt", content: "Check the readme" } }
      const request = { kwargs: {
        type: "ai", id: "read-request", content: "",
        tool_calls: [{ id: "read-call", name: "read_file", args: { path: "README.md" } }]
      } }
      const result = { kwargs: {
        type: "tool", id: "read-result", tool_call_id: "read-call", content: "README text"
      } }
      const stream = createElectronStream({
        threadId: "test",
        transport: {
          async stream({ config, signal }) {
            return (async function* () {
              const original = config?.configurable?.hook_turn_id === "prompt"
              yield { event: "custom", data: { type: "user_prompt_accepted" } }
              if (original && originalWork !== "not started") {
                yield* convert({ type: "stream", mode: "values", ...serializer("values", { messages: [initial, request] }) })
                const appended = serializer("values", { messages: [initial, request, result] })
                expect(appended.valuesSnapshotKind).toBe("append")
                yield* convert({ type: "stream", mode: "values", ...appended })
                expect(stream.messages.map(message => message.id)).toEqual(["read-result"])
                if (originalWork === "discarded") {
                  yield* convert({ type: "custom", data: {
                    type: "stream_retry_reset", messages: [initial], discardedMessageIds: ["read-request", "read-result"]
                  } })
                }
              }
              const guideId = original ? "guide" : "followup-guide"
              yield* convert({ type: "custom", data: {
                type: "current_run_user_injected", messages: [{ id: guideId, content: "Reply in Chinese" }]
              } })
              if (original && guideSnapshot) {
                const guide = { kwargs: { type: "human", id: guideId, content: "Reply in Chinese" } }
                const projected = serializer("values", { messages: [initial, request, result, guide] })
                expect(projected.valuesSnapshotKind).toBe("full")
                yield* convert({ type: "stream", mode: "values", ...projected })
                expect(stream.messages.map(message => message.id)).toEqual([guideId])
              }
              if (!signal.aborted) {
                await new Promise<void>(resolve => signal.addEventListener("abort", () => resolve(), { once: true }))
              }
            })()
          }
        }
      })
      const running = stream.submit(null, { trackCompactOutcome: true, config: { configurable: { hook_turn_id: "prompt" } } })
      await vi.waitFor(() => expect(stream.getActiveUserMessageId()).toBe("guide"))
      const persist = vi.fn()
      await expect(stream.stopWithOutcome(persist)).resolves.toBe(originalWork === "completed" ? "prompt" : "guide")
      if (originalWork === "completed") expect(persist).toHaveBeenCalledExactlyOnceWith("prompt", "prompt")
      else expect(persist).not.toHaveBeenCalled()
      await running

      const followup = stream.submit(null, { trackCompactOutcome: true, config: { configurable: { hook_turn_id: "followup" } } })
      await vi.waitFor(() => expect(stream.getActiveUserMessageId()).toBe("followup-guide"))
      await expect(stream.stopWithOutcome()).resolves.toBe("followup-guide")
      await followup
    }
  )

  it("revises authoritative interior order while leaving token deltas at the same order revision", async () => {
    const revisions: number[] = []
    const first = [ai("start", ""), ai("a", "A"), ai("b", "B"), ai("end", "")]
    const second = [first[0], first[2], first[1], first[3]]
    const transport: UseStreamTransport = {
      async stream() {
        return (async function* () {
          yield values(first)
          revisions.push(stream.messageOrderRevision)
          yield chunk(ai("end", "more"))
          revisions.push(stream.messageOrderRevision)
          yield values(second)
          revisions.push(stream.messageOrderRevision)
          yield values(second.map((message) => ({ ...message })))
          revisions.push(stream.messageOrderRevision)
        })()
      }
    }
    const stream = createElectronStream({ transport, threadId: "order" })
    await stream.submit(null)
    expect(revisions).toEqual([2, 2, 3, 3])
    expect(stream.messages.map(({ id }) => id)).toEqual(["start", "b", "a", "end"])
  })

  it.each(["values", "messages", "authoritative snapshot"] as const)(
    "clears the completion retry on the first visible reply delivered as %s",
    async (mode) => {
      const previous = ai("draft", "Visible text from before the retry")
      const answer = ai("recovered", "OK")
      const retry = {
        type: "model_retry",
        retryKind: "completion_gate",
        attempt: 2,
        maxRetries: 2
      }
      const response =
        mode === "values"
          ? values([answer])
          : mode === "messages"
            ? chunk(answer)
            : {
                event: "custom",
                data: { type: "coordinator_ai_snapshot_message", assistantMessage: answer }
              }
      const transport: UseStreamTransport = {
        async stream() {
          return (async function* () {
            yield values([previous])
            yield { event: "custom", data: retry }
            yield values([previous])
            yield {
              event: "custom",
              data: {
                type: "message_id_alias",
                fromId: previous.id,
                toId: "stable-draft",
                role: "assistant"
              }
            }
            yield values([{ ...previous, id: "stable-draft" }])
            yield chunk(tool("tool-progress"))
            yield response
          })()
        }
      }
      const onRetryEvent = vi.fn()
      const stream = createElectronStream({
        transport,
        threadId: "test",
        onCustomEvent: (data) => {
          const type = (data as { type?: unknown })?.type
          if (type === "model_retry" || type === "model_retry_clear") {
            const visibleAnswer = stream.messages.find((message) => message.id === answer.id)
            onRetryEvent(data, stream.isLoading, visibleAnswer?.content)
          }
        }
      })
      await stream.submit(null)
      expect(onRetryEvent.mock.calls).toEqual([
        [retry, true, undefined],
        [{ type: "model_retry_clear" }, true, answer.content]
      ])
    }
  )

  it.each(["reasoning", "reasoning snapshot", "tool", "tool chunk", "repetition"] as const)("clears the completion notice on new %s before any answer text", async kind => {
    const previous = { ...ai("draft", ""), reasoning: "Thinking", tool_calls: [{ id: "old", name: "read", args: {} }] }
    const recovered = kind === "reasoning"
      ? { ...previous, reasoning: "Thinking again" }
      : { ...previous, tool_calls: [{ id: "new", name: "read", args: {} }] }
    const events: string[] = []
    const onError = vi.fn()
    const stream = createElectronStream({
      threadId: "retry",
      onError,
      transport: { async stream() {
        return (async function* () {
          yield values([previous])
          yield { event: "custom", data: { type: "model_retry", retryKind: kind === "repetition" ? "repetition" : "completion_gate", attempt: 1, maxRetries: 2 } }
          const partial = { ...previous, reasoning: "Think" }
          yield values([partial])
          yield values([previous])
          expect(events).toEqual(["model_retry"])
          if (kind === "reasoning snapshot") {
            yield { event: "custom", data: { type: "coordinator_ai_snapshot_message",
              assistantMessage: { type: "ai", id: previous.id, reasoning: "Thinking again" } } }
          } else if (kind === "tool chunk") {
            yield { event: "custom", data: { type: "tool_call", messageId: previous.id, tool_calls: [{ id: "new", name: "read" }] } }
          } else {
            yield chunk(recovered)
          }
          expect(events).toEqual(["model_retry", "model_retry_clear"])
        })()
      } },
      onCustomEvent: data => {
        const { type } = data as { type: string }
        if (type.startsWith("model_retry")) events.push(type)
      }
    })
    await stream.submit(null)
    expect(onError).not.toHaveBeenCalled()
    expect(events).toEqual(["model_retry", "model_retry_clear"])
  })

  it("renames an already streaming reply before publishing the steer boundary", async () => {
    const { frames, stream } = await run([
      chunk(ai("provider", "before")),
      { event: "custom", data: { type: "message_id_alias", fromId: "provider", toId: "stable-first",
        role: "assistant", currentRunCompleted: true, providerSourceId: "provider", providerOccurrence: 1 } },
      { event: "custom", data: { type: "coordinator_ai_snapshot_message", assistantMessage: {
        ...ai("stable-first", "before"), provider_source_id: "provider", provider_occurrence: 1
      } } },
      chunk({ id: "correction", type: "human", content: "change the plan" }),
      chunk(ai("provider::cmb-same-role-duplicate:assistant:2", "after"))
    ])
    for (const frame of frames) {
      expect(frame.filter(message => message.type === "ai" && message.content === "before").length).toBeLessThanOrEqual(1)
    }
    expect(stream.messages.map(message => message.content)).toEqual(["before", "change the plan", "after"])
  })

  it("keeps chunk buffers and distinct equal-text replies when rekeying a completed reply", async () => {
    const { stream } = await run([
      chunk(tool("tool-progress")),
      chunk(ai("provider", "same reply")),
      { event: "custom", data: { type: "message_id_alias", fromId: "provider", toId: "stable-first",
        role: "assistant", currentRunCompleted: true, providerSourceId: "provider", providerOccurrence: 1 } },
      chunk(ai("stable-first", ", done")),
      chunk({ id: "correction", type: "human", content: "repeat it" }),
      chunk(ai("provider::cmb-same-role-duplicate:assistant:2", "same reply, done")),
      chunk({ ...tool("tool-progress"), content: " done" })
    ])
    expect(stream.messages.map(message => [message.id, message.content])).toEqual([
      ["tool-progress", "tool-progress done"],
      ["stable-first", "same reply, done"],
      ["correction", "repeat it"],
      ["provider::cmb-same-role-duplicate:assistant:2", "same reply, done"]
    ])
  })

  it.each(["source", "target"])("does not rekey an assistant alias over another role's %s tuple", async collision => {
    const { stream } = await run([
      chunk(collision === "source" ? tool("provider") : ai("provider", "before")),
      chunk(collision === "target" ? tool("stable") : ai("stable", "other reply")),
      { event: "custom", data: { type: "message_id_alias", fromId: "provider", toId: "stable", role: "assistant" } }
    ])
    expect(stream.messages.map(message => message.id)).toEqual(["provider", "stable"])
    expect(stream.messages.find(message => message.type === "tool")?.id).toBe(collision === "source" ? "provider" : "stable")
  })

  it("coalesces an already received stable snapshot and resets the renamed tuple before retry", async () => {
    const { stream } = await run([
      chunk(ai("provider", "draft")),
      { event: "custom", data: { type: "coordinator_ai_snapshot_message", assistantMessage: ai("stable", "final") } },
      { event: "custom", data: { type: "message_id_alias", fromId: "provider", toId: "stable", role: "assistant" } },
      chunk(ai("stable", " reply"))
    ])
    expect(stream.messages.map(message => [message.id, message.content])).toEqual([["stable", "final reply"]])
    // A new run may legitimately reuse the raw provider ID.
    const retried = await run([
      chunk(ai("provider", "discard")),
      { event: "custom", data: { type: "message_id_alias", fromId: "provider", toId: "stable", role: "assistant" } },
      { event: "custom", data: { type: "stream_retry_reset" } },
      values([]),
      chunk(ai("provider", "retry"))
    ])
    expect(retried.stream.messages.map(message => [message.id, message.content])).toEqual([["provider", "retry"]])
  })

  it.each(["normal", "coordinator", "workflow"])(
    "publishes the completed assistant before two corrections even before provider chunks in %s",
    async (mode) => {
      const transport = new ElectronIPCTransport() as unknown as {
        convertToSDKEvents(event: unknown, threadId: string, agentMode: string): Event[]
      }
      const convert = (data: unknown) => transport.convertToSDKEvents({ type: "custom", data }, "test", mode)
      const events = [
        ...convert({ type: "message_id_alias", fromId: "provider", toId: "stable-first",
          role: "assistant", currentRunCompleted: true, providerSourceId: "provider", providerOccurrence: 1 }),
        ...convert({ type: "current_run_user_injected", completedAssistantId: "stable-first",
          completedAssistantContent: "before", completedAssistantProviderIdless: false,
          messages: [{ id: "u1", content: "first correction" }, { id: "u2", content: "second correction" }] }),
        ...convert({ type: "coordinator_ai_snapshot_message", assistantMessage: {
          id: "stable-first", type: "ai", content: "before", provider_source_id: "provider", provider_occurrence: 1
        } }),
        ...convert({ type: "coordinator_ai_snapshot_message", assistantMessage: {
          id: "provider::cmb-same-role-duplicate:assistant:2", type: "ai", content: "after",
          provider_source_id: "provider", provider_occurrence: 2
        } })
      ]
      expect(events.slice(0, 5)).toMatchObject([
        { event: "custom", data: { type: "message_id_alias", toId: "stable-first" } },
        {
          event: "custom",
          data: { type: "coordinator_ai_snapshot_message", assistantMessage: { id: "stable-first" } }
        },
        {
          event: "custom",
          data: { type: "current_run_user_injected", messages: [{ id: "u1" }, { id: "u2" }] }
        },
        { event: "messages", data: [{ type: "human", id: "u1" }, {}] },
        { event: "messages", data: [{ type: "human", id: "u2" }, {}] }
      ])
      const { stream, frames } = await run(events)
      expect(stream.messages.map(message => message.content)).toEqual([
        "before", "first correction", "second correction", "after"
      ])
      for (const frame of frames) {
        const firstUser = frame.findIndex(message => message.id === "u1")
        if (firstUser >= 0) expect(frame[0].content).toBe("before")
      }
    }
  )
  it.each(["normal", "coordinator"])(
    "keeps mixed plain values identities in %s mode",
    async (mode) => {
      const transport = new ElectronIPCTransport() as unknown as {
        convertToSDKEvents(event: unknown, threadId: string, agentMode: string): Event[]
      }
      const plain = (type: string, id: string, content: string, extra = {}) => ({
        kwargs: {
          type,
          id,
          content,
          ...extra,
          additional_kwargs: {
            cmb_internal_provider_source_id: id,
            cmb_internal_provider_occurrence: 1
          }
        }
      })
      const messages = [
        plain("system", "system", "instructions"),
        plain("human", "user", "request"),
        plain("ai", "first", "First"),
        plain("tool", "tool", "result", { tool_call_id: "call", name: "read_file" }),
        plain("ai", "second", "Second")
      ]
      const events = transport.convertToSDKEvents(
        { type: "stream", mode: "values", data: { messages } },
        "test",
        mode
      )
      const { stream } = await run(events)
      expect(
        stream.messages
          .filter((message) => message.type === "ai")
          .map((message) => [message.id, message.content])
      ).toEqual([
        ["first", "First"],
        ["second", "Second"]
      ])
      expect(stream.messages.find((message) => message.id === "tool")?.type).toBe("tool")
    }
  )

  it.each(["normal", "coordinator"])(
    "keeps each actual runtime provider-ID cycle live before done in %s mode",
    async (mode) => {
      const transport = new ElectronIPCTransport() as unknown as {
        convertToSDKEvents(event: unknown, threadId: string, agentMode: string): Event[]
      }
      const events: Event[] = []
      for (const packet of recordedProviderStream)
        events.push(...transport.convertToSDKEvents(packet, "test", mode))
      const { frames } = await run(events)
      const merger = createLiveStreamMessageMerger()
      const live = frames.reduce((messages, frame) => {
        const next = merger(messages, frame as LiveStreamMessage[])
        const assistants = next.filter((message) => message.type === "ai")
        const stage = assistants.some((message) => message.content === "hahaha done")
          ? 3
          : assistants.some((message) => message.content === "checking-2")
            ? 2
            : 1
        if (stage >= 2) {
          expect(assistants.slice(0, stage - 1).map((message) => message.content)).toEqual(
            ["checking-1", "checking-2"].slice(0, stage - 1)
          )
          for (const [index, assistant] of assistants.slice(0, stage - 1).entries()) {
            expect(assistant.tool_calls?.map((call) => call.id)).toEqual([
              `call-local-741-${index + 1}`
            ])
            expect(assistant.tool_calls?.[0].args).toEqual({ file_path: "/workspace/evidence.txt" })
          }
        }
        return next
      }, [] as LiveStreamMessage[])
      const assistants = live.filter((message) => message.type === "ai")
      expect(assistants.map((message) => message.content)).toEqual([
        "checking-1",
        "checking-2",
        "hahaha done"
      ])
      for (const [index, assistant] of assistants.entries()) {
        expect(assistant.tool_calls?.map((call) => call.id) ?? []).toEqual(
          index < 2 ? [`call-local-741-${index + 1}`] : []
        )
        if (index < 2)
          expect(assistant.tool_calls?.[0].args).toEqual({ file_path: "/workspace/evidence.txt" })
      }
    }
  )
  it("prefers explicit occurrences over execution scopes and resets scope state on retry", async () => {
    const transport = new ElectronIPCTransport() as unknown as {
      convertToSDKEvents(event: unknown, threadId: string, agentMode: string): Event[]
      resetMainStreamAttempt(ids: string[]): void
    }
    const packet = recordedProviderStream.find((packet) => packet.mode === "messages")!
    const emit = (content: string, scope: string, occurrence?: number) => {
      const input = structuredClone(packet) as unknown as {
        data: [
          {
            kwargs: {
              content: string
              tool_calls: unknown[]
              tool_call_chunks: unknown[]
              additional_kwargs: Record<string, unknown>
            }
          },
          { langgraph_checkpoint_ns: string }
        ]
      }
      input.data[0].kwargs.content = content
      input.data[0].kwargs.tool_calls = []
      input.data[0].kwargs.tool_call_chunks = []
      input.data[0].kwargs.additional_kwargs = occurrence
        ? {
            cmb_internal_provider_source_id: "provider-reused-741",
            cmb_internal_provider_occurrence: occurrence
          }
        : {}
      input.data[1].langgraph_checkpoint_ns = scope
      return transport.convertToSDKEvents(input, "test", "normal")
    }
    const { stream } = await run([
      ...emit("one", "model_request:first", 1),
      ...emit(" two", "model_request:first", 2),
      ...emit(" tail", "model_request:second", 2)
    ])
    expect(stream.messages.map((message) => message.content)).toEqual(["one", " two tail"])
    transport.resetMainStreamAttempt(stream.messages.map((message) => message.id!))
    const retried = await run(emit("retry", "model_request:first"))
    expect(retried.stream.messages).toHaveLength(1)
    expect(retried.stream.messages[0].content).toBe("retry")
  })
  it("normalizes a real transport rewrite before replacing a colliding tool tuple", async () => {
    const serialize = createStreamDataSerializer()
    const transport = new ElectronIPCTransport() as unknown as {
      convertToSDKEvents(event: unknown, threadId: string, agentMode: string): Event[]
    }
    const events: Event[] = []
    for (const [type, content] of [
      ["ToolMessage", "result"],
      ["AIMessageChunk", "draft"],
      ["AIMessage", "rewrite"],
      ["AIMessageChunk", " tail"],
      ["ToolMessage", "updated result"]
    ]) {
      const serialized = serialize("messages", [
        {
          id: ["langchain_core", "messages", type],
          kwargs: {
            id: "shared",
            content,
            ...(type === "ToolMessage" ? { tool_call_id: "call" } : {})
          }
        },
        { langgraph_node: "agent" }
      ])
      events.push(
        ...transport.convertToSDKEvents(
          { type: "stream", mode: "messages", data: serialized.data },
          "test",
          "normal"
        )
      )
    }
    const { stream } = await run(events)
    expect(stream.messages).toHaveLength(2)
    expect(stream.messages[0]).toMatchObject({ id: "shared", type: "tool", tool_call_id: "call" })
    expect(stream.messages[1]).toMatchObject({ type: "ai", content: "rewrite tail" })
  })

  it.each([false, true])(
    "does not replace another role's tuple in a partial frame: %s",
    async (partial) => {
      const { stream } = await run([
        chunk(tool("shared")),
        ...(partial ? [values([])] : []),
        {
          event: "custom",
          data: {
            type: "coordinator_ai_snapshot_message",
            assistantMessage: ai("shared", "malformed rewrite")
          }
        },
        chunk(tool("shared"))
      ])
      expect(stream.messages).toHaveLength(1)
      expect(stream.messages[0]).toMatchObject({ type: "tool", tool_call_id: "call-shared" })
    }
  )

  it("completes real transport tool arguments across a text rewrite with empty tool_calls", async () => {
    const serialize = createStreamDataSerializer()
    const transport = new ElectronIPCTransport() as unknown as {
      convertToSDKEvents(event: unknown, threadId: string, agentMode: string): Event[]
    }
    const events: Event[] = []
    for (const [type, kwargs] of [
      [
        "AIMessageChunk",
        {
          id: "a",
          content: "draft",
          tool_call_chunks: [{ id: "call", name: "echo", index: 0, args: '{"value":"' }]
        }
      ],
      ["AIMessage", { id: "a", content: "rewrite" }],
      [
        "AIMessageChunk",
        {
          id: "a",
          content: " tail",
          tool_call_chunks: [{ index: 0, args: 'haha"}' }]
        }
      ],
      ["ToolMessage", { id: "result", tool_call_id: "call", content: "done" }]
    ]) {
      const serialized = serialize("messages", [
        { id: ["langchain_core", "messages", type], kwargs },
        { langgraph_node: "agent" }
      ])
      events.push(
        ...transport.convertToSDKEvents(
          { type: "stream", mode: "messages", data: serialized.data },
          "test",
          "normal"
        )
      )
    }
    expect(events).toContainEqual({
      event: "custom",
      data: {
        type: "coordinator_ai_snapshot_message",
        assistantMessage: { id: "a", type: "ai", content: "rewrite", tool_calls: [] }
      }
    })
    const { stream } = await run(events)
    expect(stream.messages[0]).toMatchObject({
      content: "rewrite tail",
      tool_calls: [{ id: "call", name: "echo", args: { value: "haha" } }]
    })
    expect(stream.messages[1]).toMatchObject({
      type: "tool",
      tool_call_id: "call",
      content: "done"
    })
  })

  it("replaces the SDK chunk seed after an authoritative rewrite and keeps later deltas", async () => {
    const { stream, frames } = await run([
      chunk(tool("stable")),
      chunk(ai("a", "old draft")),
      {
        event: "custom",
        data: { type: "coordinator_ai_snapshot_message", assistantMessage: ai("a", "corrected") }
      },
      chunk(ai("a", " tail"))
    ])
    expect(frames.some((frame) => frame[1]?.content === "corrected")).toBe(true)
    expect(stream.messages.map((message) => message.content)).toEqual(["stable", "corrected tail"])
    expect(stream.messages[1]).toMatchObject({ content_priority: 1 })
  })

  it("clears an authoritative draft without clearing another message or tool-call state", async () => {
    const { stream } = await run([
      chunk({
        ...ai("a", "old"),
        tool_calls: [{ id: "call", name: "echo", args: { value: "haha" } }]
      }),
      chunk(ai("b", "B")),
      {
        event: "custom",
        data: { type: "coordinator_ai_snapshot_message", assistantMessage: ai("a", "") }
      },
      {
        event: "custom",
        data: {
          type: "coordinator_ai_snapshot_message",
          assistantMessage: { id: "a", type: "ai", reasoning: "reason only" }
        }
      },
      chunk(ai("a", "new")),
      chunk(ai("b", "!"))
    ])
    expect(stream.messages.map((message) => message.content)).toEqual(["new", "B!"])
    expect(stream.messages[0]).toMatchObject({
      tool_calls: [{ id: "call", name: "echo", args: { value: "haha" } }]
    })
  })

  it("applies a reasoning-only snapshot while preserving the existing body", async () => {
    const { stream } = await run([
      chunk({ ...ai("a", "独立正文旧草稿"), reasoning: "独立思考旧草稿" } as Message),
      {
        event: "custom",
        data: {
          type: "coordinator_ai_snapshot_message",
          assistantMessage: { id: "a", type: "ai", reasoning: "独立思考更正" }
        }
      }
    ])

    expect(stream.messages).toHaveLength(1)
    expect(stream.messages[0]).toMatchObject({
      content: "独立正文旧草稿",
      reasoning: "独立思考更正"
    })
    expect((stream.messages[0] as Message & { reasoning?: string }).reasoning).not.toContain(
      "独立思考旧草稿"
    )
  })

  it("preserves body and reasoning through serialized independent message snapshots", async () => {
    const serializer = createStreamDataSerializer()
    const transport = new ElectronIPCTransport()
    const serialized = (kind: string, kwargs: Record<string, unknown>) => ({
      lc: 1,
      type: "constructor",
      id: ["langchain_core", "messages", kind],
      kwargs
    })
    const events: Event[] = []
    const convertToSDKEvents = (
      kind: string,
      fields: Record<string, unknown>
    ): void => {
      const frame = serializer("messages", [
        serialized(kind, { id: "independent-fields", ...fields }),
        { langgraph_node: "agent" }
      ])
      events.push(
        ...(transport as unknown as {
          convertToSDKEvents: (event: unknown, threadId: string, mode: string) => Event[]
        }).convertToSDKEvents(
          { type: "stream", mode: "messages", ...frame },
          "test",
          "normal"
        )
      )
    }

    convertToSDKEvents("AIMessageChunk", {
      content: "独立正文旧草稿",
      additional_kwargs: { reasoning_content: "独立思考旧草稿" }
    })
    convertToSDKEvents("AIMessage", {
      additional_kwargs: { reasoning_content: "独立思考更正" }
    })
    const afterReasoning = await run([...events])
    expect(afterReasoning.stream.messages[0]).toMatchObject({
      content: "独立正文旧草稿",
      reasoning: "独立思考更正"
    })
    expect((afterReasoning.stream.messages[0] as Message & { reasoning?: string }).reasoning).not.toContain(
      "独立思考旧草稿"
    )

    convertToSDKEvents("AIMessage", { content: "" })
    const afterEmptyBody = await run([...events])
    expect(afterEmptyBody.stream.messages[0]).toMatchObject({
      content: "",
      reasoning: "独立思考更正"
    })

    convertToSDKEvents("AIMessage", {
      content: "独立正文恢复",
      additional_kwargs: { reasoning_content: "" }
    })
    const afterRestore = await run([...events])
    expect(afterRestore.stream.messages[0]).toMatchObject({
      content: "独立正文恢复",
      reasoning: ""
    })
    expect((afterRestore.stream.messages[0] as Message & { reasoning?: string }).reasoning).not.toContain(
      "独立思考更正"
    )
  })

  it("replaces a degenerate stream with a clean reply even when the provider reuses the id", async () => {
    const stable = ai("previous", "已完成")
    const draft = {
      ...ai("a", "坏草稿"),
      tool_call_chunks: [
        { id: "call", name: "write", index: 0, args: "{", type: "tool_call_chunk" }
      ]
    }
    const { stream } = await run([
      values([stable]),
      chunk(draft),
      { event: "custom", data: { type: "model_retry", attempt: 1, maxRetries: 1 } },
      values([stable]),
      { event: "custom", data: { type: "stream_retry_reset", discardedMessageIds: ["a"] } },
      chunk(ai("a", "干净结果"))
    ])
    expect(stream.messages.map((message) => message.content)).toEqual(["已完成", "干净结果"])
    expect(JSON.stringify(stream.messages)).not.toContain("write")
  })

  it("can seed a missing snapshot and resets its authority before a retry with the same ID", async () => {
    const { stream } = await run([
      {
        event: "custom",
        data: { type: "coordinator_ai_snapshot_message", assistantMessage: ai("a", "snapshot") }
      },
      chunk(ai("a", " tail")),
      { event: "custom", data: { type: "stream_retry_reset", discardedMessageIds: ["a"] } },
      values([]),
      chunk(ai("a", "retry"))
    ])
    expect(stream.messages[0]).toMatchObject({ id: "a", content: "retry" })
    expect(stream.messages[0]).not.toHaveProperty("content_priority")
  })

  it("preserves pending tool argument chunks when a replacement follows a partial values frame", async () => {
    const first = {
      ...ai("a", "draft"),
      tool_call_chunks: [
        { id: "call", name: "echo", index: 0, args: '{"value":"', type: "tool_call_chunk" }
      ]
    }
    const last = {
      ...ai("a", " tail"),
      tool_call_chunks: [{ index: 0, args: 'haha"}', type: "tool_call_chunk" }]
    }
    const { stream } = await run([
      chunk(first),
      values([tool("partial")]),
      {
        event: "custom",
        data: { type: "coordinator_ai_snapshot_message", assistantMessage: ai("a", "corrected") }
      },
      chunk(last)
    ])
    expect(stream.messages[1]).toMatchObject({
      content: "corrected tail",
      tool_calls: [{ id: "call", name: "echo", args: { value: "haha" } }]
    })
  })

  it("filters malformed snapshot entries without changing valid message references", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined)
    try {
      const first = tool("t1")
      const messages = [first] as Message[]
      messages.length = 2
      messages.push(...([null, undefined, { content: "no ID" }, ai("a", "A")] as Message[]))
      const { stream } = await run([values(messages), chunk(ai("b", "B"))])
      expect(stream.messages.map((m) => m.id)).toEqual(["t1", "a", "b"])
      expect(stream.messages[0]).toBe(first)
      expect(warn).toHaveBeenCalledOnce()
    } finally {
      warn.mockRestore()
    }
  })

  it("forwards resume/config/context and custom events while cancelling its consumer", async () => {
    const custom = vi.fn()
    let received: Parameters<UseStreamTransport["stream"]>[0] | undefined
    const transport: UseStreamTransport = {
      async stream(payload) {
        received = payload
        return (async function* () {
          yield chunk(ai("a", "before cancel"))
          yield { event: "custom", data: { type: "tool_update", id: "call" } }
          await new Promise<void>((resolve) =>
            payload.signal.addEventListener("abort", () => resolve(), { once: true })
          )
        })()
      }
    }
    const stream = createElectronStream({ transport, threadId: "resume", onCustomEvent: custom })
    const running = stream.submit(null, {
      command: { resume: { approved: true } },
      context: { mode: "test" },
      config: { configurable: { model_id: "fixture" } }
    })
    await vi.waitFor(() => expect(custom).toHaveBeenCalledOnce())
    expect(received).toMatchObject({
      input: null,
      command: { resume: { approved: true } },
      context: { mode: "test" },
      config: { configurable: { thread_id: "resume", model_id: "fixture" } }
    })
    await stream.stop()
    await running
    expect(received!.signal.aborted).toBe(true)
    expect(stream.isLoading).toBe(false)
    expect(stream.messages[0].content).toBe("before cancel")
  })

  it("reports transport errors and settles loading", async () => {
    const error = new Error("fixture transport error")
    const onError = vi.fn()
    const log = vi.spyOn(console, "error").mockImplementation(() => undefined)
    try {
      const stream = createElectronStream({
        threadId: "error",
        onError,
        transport: {
          async stream() {
            throw error
          }
        }
      })
      await stream.submit(null)
      expect(onError).toHaveBeenCalledWith(error)
      expect(stream.error).toBe(error)
      expect(stream.isLoading).toBe(false)
    } finally {
      log.mockRestore()
    }
  })

  it("appends a continuing message after a shorter snapshot without holes or lost chunks", async () => {
    const { stream } = await run([
      chunk(tool("t1")),
      chunk(tool("t2")),
      chunk(ai("a", "first")),
      values([tool("t1")]),
      chunk(ai("a", " second"))
    ])
    expect(stream.messages.map((m) => m.id)).toEqual(["t1", "a"])
    expect(stream.messages[1].content).toBe("first second")
  })

  it("does not overwrite another message after an equal-length reorder", async () => {
    const { stream } = await run([
      chunk(ai("a", "A")),
      chunk(ai("b", "B")),
      values([ai("b", "B"), ai("a", "A")]),
      chunk(ai("a", "!")),
      chunk(ai("b", "?"))
    ])
    expect(stream.messages.map((m) => [m.id, m.content])).toEqual([
      ["b", "B?"],
      ["a", "A!"]
    ])
  })

  it("keeps messages for metadata-only values and can continue after an empty snapshot", async () => {
    const { stream, frames } = await run([
      chunk(ai("a", "A")),
      { event: "values", data: { todos: [] } },
      chunk(ai("a", "B")),
      values([]),
      chunk(ai("a", "C"))
    ])
    expect(frames.some((frame) => frame[0]?.content === "AB")).toBe(true)
    expect(stream.messages.map((m) => [m.id, m.content])).toEqual([["a", "ABC"]])
    expect(stream.values.todos).toEqual([])
  })

  it("drops discarded chunk buffers at retry reset even when the provider reuses an ID", async () => {
    const { stream } = await run([
      chunk(ai("a", "discarded")),
      values([tool("checkpoint")]),
      { event: "custom", data: { type: "stream_retry_reset", discardedMessageIds: ["a"] } },
      chunk(ai("a", "retry"))
    ])
    expect(stream.messages.map((m) => [m.id, m.content])).toEqual([
      ["checkpoint", "checkpoint"],
      ["a", "retry"]
    ])
  })

  it("reindexes after remove and clears indexes between runs", async () => {
    const { stream } = await run([
      chunk(ai("a", "A")),
      chunk(ai("b", "B")),
      chunk({ type: "remove", id: "a", content: "" }),
      chunk(ai("b", "!"))
    ])
    expect(stream.messages.map((m) => [m.id, m.content])).toEqual([["b", "B!"]])
    await stream.submit(null)
    expect(stream.messages.map((m) => [m.id, m.content])).toEqual([["b", "B!"]])
  })

  it("preserves stable prefix references during content-only updates", async () => {
    const prefix = Array.from({ length: 2_000 }, (_, index) => tool(`t${index}`))
    const { frames } = await run([
      values(prefix),
      chunk(ai("tail", "a")),
      ...Array.from({ length: 100 }, () => chunk(ai("tail", "b")))
    ])
    for (const frame of frames.filter((frame) => frame.length > prefix.length)) {
      expect(frame[0]).toBe(prefix[0])
      expect(frame[1_999]).toBe(prefix[1_999])
    }
  })

  it("merges tool argument chunks across snapshots without changing the tool result's slot", async () => {
    const callChunk = (args: string, first = false) =>
      chunk({
        id: "parent",
        type: "ai",
        content: "",
        tool_call_chunks: [{ index: 0, args, ...(first ? { id: "call", name: "read_file" } : {}) }]
      } as Message)
    const { stream } = await run([
      chunk(tool("t1")),
      callChunk('{"path":"', true),
      values([tool("t1")]),
      callChunk('README.md"}'),
      chunk({ id: "result", type: "tool", tool_call_id: "call", content: "file contents" })
    ])
    expect(stream.messages.map((m) => m.id)).toEqual(["t1", "parent", "result"])
    expect(stream.messages[1]).toMatchObject({
      tool_calls: [{ id: "call", name: "read_file", args: { path: "README.md" } }]
    })
  })

  it("does not rescan a 10,000-message prefix for 1,000 tail chunks", async () => {
    let prefixReads = 0
    let armed = false
    const prefix = Array.from({ length: 10_000 }, (_, n) => ({
      type: "tool",
      content: "prefix",
      tool_call_id: `call${n}`,
      get id() {
        if (armed) prefixReads += 1
        return `prefix${n}`
      }
    })) as Message[]
    const stream = createElectronStream({
      threadId: "perf",
      transport: {
        async stream() {
          return (async function* () {
            yield values(prefix)
            yield chunk(ai("tail", "start"))
            armed = true
            for (let n = 0; n < 1_000; n += 1) yield chunk(ai("tail", "."))
          })()
        }
      }
    })
    const started = performance.now()
    await stream.submit(null)
    const elapsedMs = performance.now() - started
    expect(stream.error).toBeUndefined()
    expect(prefixReads).toBe(0)
    expect(stream.messages[10_000].content).toBe("start" + ".".repeat(1_000))
    console.log(JSON.stringify({ scenario: "10000 prefix + 1000 chunks", prefixReads, elapsedMs }))
  })
})

describe("live normalization runtime boundary", () => {
  it.each(["hole", "undefined", "null"])("rejects %s entries before caching identities", (kind) => {
    const normalize = createLiveStreamMessageIdNormalizer()
    const project = createLiveStreamCumulativeFrameProjector()
    const frame: LiveStreamMessage[] = [ai("a", "A") as LiveStreamMessage]
    frame.length = 3
    if (kind !== "hole")
      frame[1] = (kind === "null" ? null : undefined) as unknown as LiveStreamMessage
    frame[2] = ai("b", "B") as LiveStreamMessage
    expect(
      applyLiveStreamMessageIdAliases(frame, [{ fromId: "b", toId: "canonical" }]).map((m) => m.id)
    ).toEqual(["a", "canonical"])
    for (let count = 0; count < 2; count += 1) {
      const result = project(frame, () => normalize([], frame, "baseline"), "baseline")
      expect(result.messages.map((m) => m.id)).toEqual(["a", "b"])
    }
    const dense = [ai("a", "AA"), ai("b", "BB")] as LiveStreamMessage[]
    expect(
      project(dense, () => normalize([], dense, "baseline"), "baseline").messages.map(
        (m) => m.content
      )
    ).toEqual(["AA", "BB"])
  })
})
