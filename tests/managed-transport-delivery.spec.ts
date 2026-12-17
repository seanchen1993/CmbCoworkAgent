/**
 * Delivery contract for runs no desktop window owns.
 *
 * Two things are load-bearing here. The window shim, because agent.ts reaches
 * into `delivery.window` and the cast silences the compiler. And the channel
 * translation: the run body publishes raw LangGraph frames on
 * `agent:stream:<threadId>`, which only a renderer that invoked the run
 * subscribes to, while the standing subscription for background runs is
 * `scheduler:stream:<threadId>` and expects converted events. Without the
 * translation an IM turn reaches Feishu and the database but never repaints an
 * open desktop session.
 *
 * Run:
 *   npx tsx tests/managed-transport-delivery.spec.ts
 */

import assert from "node:assert/strict"
import { AIMessage, AIMessageChunk, HumanMessage, ToolMessage } from "@langchain/core/messages"
import { resolveDiscardedLiveMessageIds } from "../src/renderer/src/lib/message-discard-identities"
import type { LiveStreamMessage } from "../src/renderer/src/lib/live-stream-messages"
import {
  announceManagedTurnUserMessage,
  createManagedTransportAgentRunDelivery,
  MANAGED_TRANSPORT_WINDOW_ID
} from "../src/main/agent/managed-transport-delivery"
import type { SchedulerRendererEvent } from "../src/main/agent/stream-converter"
import { ImGoalRunBridge } from "../src/main/services/im/goal-runner"
import { registerAgentRunImplementation, startAgentRun, sendCurrentAgentRunStreamEvent } from "../src/main/agent/agent-run-service"

interface Mirrored {
  threadId: string
  event: SchedulerRendererEvent
}
interface Broadcast {
  channel: string
  payload: unknown
}

function recorder(): {
  mirrored: Mirrored[]
  broadcasts: Broadcast[]
  deps: Parameters<typeof createManagedTransportAgentRunDelivery>[0]
} {
  const mirrored: Mirrored[] = []
  const broadcasts: Broadcast[] = []
  return {
    mirrored,
    broadcasts,
    deps: {
      mirror: (threadId, event) => mirrored.push({ threadId, event }),
      broadcast: (channel, payload) => broadcasts.push({ channel, payload })
    }
  }
}

function testRunIsNeverGatedOnAWindow(): void {
  const delivery = createManagedTransportAgentRunDelivery(recorder().deps)
  assert.equal(
    delivery.isAvailable(),
    true,
    "a managed run must proceed whether or not anyone is watching"
  )
}

function testStreamFramesReachTheChannelTheRendererListensOn(): void {
  const { mirrored, broadcasts, deps } = recorder()
  const delivery = createManagedTransportAgentRunDelivery(deps)

  delivery.send("agent:stream:t1", { type: "done" })

  assert.equal(broadcasts.length, 0, "a thread stream must not go out on the raw agent channel")
  assert.deepEqual(
    mirrored.map((entry) => ({ threadId: entry.threadId, type: entry.event.type })),
    [
      { threadId: "t1", type: "started" },
      { threadId: "t1", type: "done" }
    ],
    "the first frame opens the renderer's loading state, as the transport used to do itself"
  )
}

function testLifecycleAndCustomEventsSurviveTranslation(): void {
  const { mirrored, deps } = recorder()
  const delivery = createManagedTransportAgentRunDelivery(deps)

  delivery.send("agent:stream:t1", { type: "custom", data: { type: "token_usage", total: 12 } })
  delivery.send("agent:stream:t1", { type: "error", error: "boom" })

  const events = mirrored.map((entry) => entry.event)
  assert.deepEqual(events[1], { type: "custom", data: { type: "token_usage", total: 12 } })
  assert.deepEqual(events[2], { type: "error", error: "boom" })
}

function testErrorDetailsBelongToTheirOwnManagedRun(): void {
  const { mirrored, deps } = recorder()
  const delivery = createManagedTransportAgentRunDelivery(deps)
  const detail = { status: 485, reason: "provider failure", coordinatorNotificationRunId: "A" }
  delivery.send("agent:stream:t1", { type: "custom", data: { type: "error_detail", detail } })
  delivery.send("agent:stream:t1", { type: "error", error: "485" })
  assert.deepEqual(mirrored.at(-1)?.event, { type: "error", error: "485", errorDetail: detail })
  delivery.send("agent:stream:t1", { type: "error", error: "new unrelated error" })
  assert.deepEqual(mirrored.at(-1)?.event, { type: "error", error: "new unrelated error" })
  delivery.send("agent:stream:t1", { type: "custom", data: { type: "error_detail", detail } })
  delivery.send("agent:stream:t1", { type: "done" })
  delivery.send("agent:stream:t1", { type: "error", error: "later error" })
  assert.deepEqual(mirrored.at(-1)?.event, { type: "error", error: "later error" })
}

function testRetryResetNormalizesCheckpointAndClearsFailedToolArguments(): void {
  const { mirrored, deps } = recorder()
  const delivery = createManagedTransportAgentRunDelivery(deps)
  const send = (payload: unknown) => delivery.send("agent:stream:t1", payload)
  const chunk = (args: string) =>
    send({
      type: "stream",
      mode: "messages",
      data: [
        new AIMessageChunk({
          id: "failed",
          content: "",
          tool_call_chunks: [{ id: "retry-call", index: 0, name: "execute", args }]
        }).toJSON(),
        {}
      ]
    })
  chunk('{"bad":')
  send({
    type: "custom",
    data: {
      type: "stream_retry_reset",
      discardedMessageIds: ["failed"],
      messages: [
        new HumanMessage({ id: "u", content: "question" }).toJSON(),
        new AIMessage({
          id: "complete",
          content: "run",
          tool_calls: [{ id: "c", name: "execute", args: {} }]
        }).toJSON(),
        new ToolMessage({
          id: "tool",
          content: "done",
          tool_call_id: "c",
          status: "error"
        }).toJSON()
      ]
    }
  })
  const reset = mirrored.at(-1)!.event
  assert.equal(reset.type, "custom")
  if (reset.type !== "custom") throw new Error("Missing reset")
  const messages = reset.data.messages as LiveStreamMessage[]
  assert.deepEqual(
    messages.map((message) => [message.id, message.type]),
    [
      ["u", "human"],
      ["complete", "ai"],
      ["tool", "tool"]
    ]
  )
  assert.deepEqual(
    resolveDiscardedLiveMessageIds(
      new Set(["failed"]),
      [{ id: "failed", type: "ai", content: "partial" }],
      messages
    ),
    new Set(["failed"])
  )
  assert.equal((messages[2] as unknown as { is_error: boolean }).is_error, true)
  chunk('{"good":true}')
  const resumed = mirrored.at(-1)!.event
  assert.equal(resumed.type, "message-delta")
  if (resumed.type === "message-delta") {
    assert.deepEqual(resumed.toolCalls, [
      { id: "retry-call", name: "execute", args: { good: true } }
    ])
  }
}

function testOnlyTheThreadWideChannelIsTranslated(): void {
  const { mirrored, broadcasts, deps } = recorder()
  const delivery = createManagedTransportAgentRunDelivery(deps)

  // A request-scoped sub-channel belongs to a listener the renderer opened for
  // its own invoke; rewriting it onto the thread stream would deliver one run's
  // frames to every listener of that thread.
  delivery.send("agent:stream:t1:request:req-7", { type: "done" })
  delivery.send("threads:changed", undefined)

  assert.equal(mirrored.length, 0, "sub-channels must not be rewritten onto the thread stream")
  assert.deepEqual(
    broadcasts.map((entry) => entry.channel),
    ["agent:stream:t1:request:req-7", "threads:changed"],
    "everything else is forwarded untouched"
  )
}

function testTheCoordinatorInternalChannelReachesTheThreadStream(): void {
  const { mirrored, broadcasts, deps } = recorder()
  const delivery = createManagedTransportAgentRunDelivery(deps)

  // This assertion used to say the opposite, and was right at the time: the
  // page submitted its own coordinator summary and opened a listener for this
  // sub-channel. It no longer submits — the main-process scheduler owns that
  // decision — so a summary published here reached nobody: no content, no
  // error, not even the `done` that closes the page's loading state. The turn
  // ran and cost tokens, and appeared only on the next history reload.
  delivery.send("agent:stream:t1:coordinator-internal", {
    type: "custom",
    data: { type: "token_usage", total: 12 }
  })
  delivery.finish("t1")

  assert.equal(broadcasts.length, 0, "the ambient summary channel has no renderer subscriber")
  assert.deepEqual(
    mirrored.map((entry) => entry.event),
    [
      { type: "started", internalNotificationTurn: true },
      { type: "custom", data: { type: "token_usage", total: 12 } },
      { type: "done" }
    ],
    "a coordinator summary reaches the thread's standing background stream"
  )
  assert.ok(
    mirrored.every((entry) => entry.threadId === "t1"),
    "and lands on the thread it belongs to"
  )
}

function testWindowShimRoutesThroughTheSameTranslation(): void {
  const { mirrored, deps } = recorder()
  // The run body sends through safeSendToWindow(window, ...), i.e. the shim's
  // webContents — not delivery.send. Both must land in the same place.
  const shim = createManagedTransportAgentRunDelivery(deps).window as unknown as {
    id: number
    isDestroyed(): boolean
    webContents: { send(channel: string, payload: unknown): void; isDestroyed(): boolean }
  }

  assert.equal(shim.isDestroyed(), false)
  assert.equal(shim.webContents.isDestroyed(), false)
  shim.webContents.send("agent:stream:t1", { type: "done" })
  assert.deepEqual(
    mirrored.map((entry) => entry.event.type),
    ["started", "done"]
  )
}

function testSyntheticIdCannotCollideWithARealWindow(): void {
  // agent.ts keys coordinator-worker maps by window.id; Electron allocates
  // positive ids, so a colliding id would let a managed run read or clobber a
  // real window's worker state.
  assert.ok(
    MANAGED_TRANSPORT_WINDOW_ID < 0,
    `managed window id must be negative, got ${MANAGED_TRANSPORT_WINDOW_ID}`
  )
  const shim = createManagedTransportAgentRunDelivery(recorder().deps).window as unknown as {
    id: number
  }
  assert.equal(shim.id, MANAGED_TRANSPORT_WINDOW_ID)
}

function testAnUnsupportedWindowMemberExplainsItself(): void {
  // The source guard reads agent.ts for `window.<member>`, so an aliased access
  // slips past it. This is what the run would hit instead of a bare
  // "x is not a function" with nothing pointing at why this window differs.
  const shim = createManagedTransportAgentRunDelivery(recorder().deps).window as unknown as Record<
    string,
    unknown
  >
  assert.throws(
    () => shim.focus,
    /BrowserWindow\.focus.*does not implement.*managed-transport-delivery\.ts/s,
    "an unsupported member must name itself and say where to fix it"
  )
  assert.throws(
    () => (shim.webContents as Record<string, unknown>).executeJavaScript,
    /executeJavaScript/
  )
}

function testProbingTheShimStaysSafe(): void {
  // Node inspects objects while logging and awaiting; throwing on those probes
  // would break diagnostics instead of revealing a real mistake.
  const delivery = createManagedTransportAgentRunDelivery(recorder().deps)
  const shim = delivery.window as unknown as Record<string | symbol, unknown>
  assert.doesNotThrow(() => shim.then, "a thenable probe must not throw when awaited")
  assert.doesNotThrow(() => shim[Symbol.toPrimitive])
  assert.doesNotThrow(() => JSON.stringify({ id: (shim as { id: number }).id }))
  assert.doesNotThrow(() => String(delivery.isAvailable()))
}

async function testGoalRunSurvivesWithNoDesktopWindow(): Promise<void> {
  // The regression this delivery fixes: ImGoalRunBridge.requireDelivery() threw
  // "主窗口尚未就绪" whenever mainWindow was null, so an IM Goal turn failed
  // outright if nobody had the desktop open.
  let started = false
  const announced: Array<{ threadId: string; id: string }> = []
  const bridge = new ImGoalRunBridge({
    getDelivery: () => createManagedTransportAgentRunDelivery(recorder().deps),
    hasActiveGoal: () => false,
    // The real one reaches BrowserWindow, which no spec has.
    announceUserMessage: (threadId, message) => announced.push({ threadId, id: message.id }),
    startRun: async (request, delivery, context) => {
      started = true
      assert.equal(delivery.isAvailable(), true)
      assert.equal(context.source, "im")
      return {
        threadId: request.threadId,
        completion: (async () => {
          await context.onFinalAssistant?.({ messageId: "m1", finalText: "done" })
        })()
      }
    }
  })

  const reply = await bridge.run({
    threadId: "t1",
    userMessageId: "u1",
    runId: "run-1",
    agentMode: "normal",
    signal: new AbortController().signal,
    prepared: { visibleText: "跑一下目标" }
  } as Parameters<ImGoalRunBridge["run"]>[0])

  assert.equal(started, true, "the goal run must reach startAgentRun without a window")
  assert.equal(reply, "done")
  assert.deepEqual(
    announced,
    [{ threadId: "t1", id: "u1" }],
    "a Goal turn from IM must also show what the user asked before answering it"
  )
}

function testAManagedTurnCanShowItsUserMessageImmediately(): void {
  // Without this the bubble only appears when the turn ends and the renderer
  // reloads history, so a desktop viewer sees the assistant answer a question
  // that is not on screen. threads:changed does not help — it reloads the
  // sidebar list, not an open Thread's messages.
  const mirrored: Array<[string, unknown]> = []
  announceManagedTurnUserMessage(
    "t1",
    { id: "im:42:user", content: "  重建索引要改应用代码吗  " },
    (threadId, event) => mirrored.push([threadId, event])
  )
  assert.deepEqual(mirrored, [
    [
      "t1",
      {
        type: "turn-messages",
        userPreview: true,
        messages: [{ id: "im:42:user", role: "user", content: "  重建索引要改应用代码吗  " }]
      }
    ]
  ])

  // turn-messages, never full-messages: a projected turn snapshot must merge
  // into durable history rather than replace it.
  const [, event] = mirrored[0] as [string, { type: string }]
  assert.equal(event.type, "turn-messages")
}

function testAnEmptyUserMessageIsNotAnnounced(): void {
  // Mirrors persistVisibleUserTranscriptMessage, which treats blank content as
  // nothing to record. An empty bubble is worse than no bubble.
  const mirrored: unknown[] = []
  announceManagedTurnUserMessage("t1", { id: "m1", content: "   \n  " }, (_thread, event) =>
    mirrored.push(event)
  )
  assert.deepEqual(mirrored, [])
}

async function main(): Promise<void> {
  for (const test of [
    testRunIsNeverGatedOnAWindow,
    testStreamFramesReachTheChannelTheRendererListensOn,
    testLifecycleAndCustomEventsSurviveTranslation,
    testErrorDetailsBelongToTheirOwnManagedRun,
    testRetryResetNormalizesCheckpointAndClearsFailedToolArguments,
    testOnlyTheThreadWideChannelIsTranslated,
    testTheCoordinatorInternalChannelReachesTheThreadStream,
    testWindowShimRoutesThroughTheSameTranslation,
    testSyntheticIdCannotCollideWithARealWindow,
    testAnUnsupportedWindowMemberExplainsItself,
    testProbingTheShimStaysSafe,
    testAManagedTurnCanShowItsUserMessageImmediately,
    testAnEmptyUserMessageIsNotAnnounced
  ]) {
    test()
    console.log(`PASS ${test.name}`)
  }
  await testGoalRunSurvivesWithNoDesktopWindow()
  await testEverySettledRunClosesItsRendererStream()
  await testRuntimeSteerEventsFollowTheirOwnRunDelivery()
  console.log("PASS testGoalRunSurvivesWithNoDesktopWindow")
  console.log("managed-transport-delivery.spec.ts passed")
}

async function testRuntimeSteerEventsFollowTheirOwnRunDelivery(): Promise<void> {
  const first = recorder(), second = recorder()
  let resume!: () => void
  const barrier = new Promise<void>(resolve => { resume = resolve })
  registerAgentRunImplementation(async request => {
    await barrier
    assert.equal(sendCurrentAgentRunStreamEvent("unrelated", {}), false)
    sendCurrentAgentRunStreamEvent(request.threadId, { type: "custom", data: {
      type: "message_id_alias", fromId: "raw", toId: `stable-${request.threadId}`,
      role: "assistant", currentRunCompleted: true, providerSourceId: "raw", providerOccurrence: 1
    } })
    sendCurrentAgentRunStreamEvent(request.threadId, { type: "custom", data: {
      type: "current_run_user_injected", completedAssistantId: `stable-${request.threadId}`,
      completedAssistantContent: "finished", providerSourceId: "raw", providerOccurrence: 1,
      messages: [{ id: `user-${request.threadId}`, content: "补充" }]
    } })
  })
  const handles = await Promise.all([
    startAgentRun({ threadId: "first", message: "start" }, createManagedTransportAgentRunDelivery(first.deps)),
    startAgentRun({ threadId: "second", message: "start", streamRequestId: "foreground-request" }, {
      window: {} as any, isAvailable: () => true,
      send: (channel, payload) => second.broadcasts.push({ channel, payload })
    })
  ])
  resume()
  await Promise.all(handles.map(handle => handle.completion))
  assert.equal(sendCurrentAgentRunStreamEvent("first", {}), false, "delivery is run scoped")
  assert.equal(first.broadcasts.length, 0, "background events must reach scheduler subscribers")
  assert.ok(first.mirrored.every(entry => entry.threadId === "first"))
  assert.deepEqual(first.mirrored.map(entry => {
    const event = entry.event
    return event.type === "custom" ? event.data.type : event.type
  }), ["started", "message_id_alias", "coordinator_ai_snapshot_message", "turn-messages", "done"])
  assert.deepEqual(first.mirrored[3].event, { type: "turn-messages", messages: [
    { id: "user-first", role: "user", content: "补充" }
  ] })
  assert.ok(second.broadcasts.every(event => event.channel === "agent:stream:second:request:foreground-request"))
  assert.equal(second.broadcasts.length, 2)
  console.log("PASS testRuntimeSteerEventsFollowTheirOwnRunDelivery")
}

async function testEverySettledRunClosesItsRendererStream(): Promise<void> {
  for (const outcome of ["abort", "error", "early-return", "success"] as const) {
    const recording = recorder()
    const delivery = createManagedTransportAgentRunDelivery(recording.deps)
    let releaseCleanup!: () => void
    const cleanup = new Promise<void>((resolve) => {
      releaseCleanup = resolve
    })
    registerAgentRunImplementation(async (_request, runDelivery) => {
      runDelivery.send("agent:stream:t1", { type: "custom", data: { type: "hook_notice" } })
      if (outcome === "success") runDelivery.send("agent:stream:t1", { type: "done" })
      await cleanup
      // Cleanup can publish after an earlier terminal, reopening loading.
      runDelivery.send("agent:stream:t1", { type: "custom", data: { type: "hook_notice" } })
      if (outcome === "abort") throw new DOMException("stopped", "AbortError")
      if (outcome === "error") throw new Error("failed")
    })
    const handle = await startAgentRun({ threadId: "t1", message: "hello" }, delivery, {
      source: "im"
    })
    if (outcome !== "success") assert.notEqual(recording.mirrored.at(-1)?.event.type, "done")
    releaseCleanup()
    if (outcome === "abort" || outcome === "error") {
      await assert.rejects(handle.completion)
    } else {
      await handle.completion
    }
    assert.equal(recording.mirrored.at(-1)?.event.type, "done", outcome)
    assert.equal(recording.mirrored.at(-1)?.threadId, "t1")
  }
  console.log("PASS testEverySettledRunClosesItsRendererStream")
}

void main().catch((error) => {
  console.error(error)
  process.exit(1)
})
