import { beforeEach, describe, expect, it } from "vitest"
import type { Message } from "@/types"
import { createChatMessageProjector } from "./chat-message-projection"
import { filterCoordinatorNoiseMessages } from "./message-display-helpers"
import { matchesToolBatch, recordToolPhase, toolPhaseLabel } from "./live-tool-phases"
import { areToolRenderInputsForKeyEqual } from "./message-render-stability"
import { compactToolTailIndex } from "./tool-call-display-state"
import { publishMessageDiscard } from "./message-discard-events"
import { getWorkerToolUiKey } from "./worker-tool-result-key"
import { MAX_COMPACT_READING_CHOICES } from "./compact-tool-reading"
import {
  CHAT_THREAD_PROJECTION_CACHE_LIMIT,
  clearAllChatThreadProjectionRuntimesForTests,
  clearChatThreadProjectionRuntime,
  getChatThreadProjectionRuntime
} from "./chat-thread-projection-cache"

function message(id: string, role: Message["role"]): Message {
  const createdAt = new Date(1_700_000_000_000)
  return {
    id,
    role,
    content: id,
    created_at: createdAt,
    start_at: createdAt,
    end_at: createdAt
  }
}

describe("chat thread projection cache", () => {
  beforeEach(() => {
    clearAllChatThreadProjectionRuntimesForTests()
  })

  it("reuses one projection runtime across remounts of the same thread", () => {
    const first = getChatThreadProjectionRuntime("thread-a")
    const second = getChatThreadProjectionRuntime("thread-a")
    const other = getChatThreadProjectionRuntime("thread-b")

    expect(second).toBe(first)
    expect(other).not.toBe(first)
    expect(second.projectLiveDisplayMessages).toBe(first.projectLiveDisplayMessages)
    expect(second.projectToolDerivationMessages).toBe(first.projectToolDerivationMessages)
  })

  it("never assigns a receipt across a released page, including when a later turn reuses the ID", () => {
    const runtime = getChatThreadProjectionRuntime("two-segments")
    const call = (id: string) => ({ id, name: "execute", args: {} })
    const old = { ...message("old", "assistant"), tool_calls: [call("A"), call("B")] }
    const latest = { ...message("new", "assistant"), tool_calls: [call("B")] }
    const success = { ...message("success", "tool"), tool_call_id: "A" }
    const other = { ...message("other", "tool"), tool_call_id: "B", is_error: true }
    const tailReceipt = { ...message("latest-success", "tool"), tool_call_id: "B" }
    const window = [old, success, other, latest, tailReceipt]
    const oldB = getWorkerToolUiKey("old", "B", 1)
    // The owner of "other" and the real old B receipt both fall inside the gap.
    const split = runtime.projectToolResults(window, 1, 2)
    expect(split.has(oldB)).toBe(false)
    expect(split.get(getWorkerToolUiKey("old", "A", 0))?.content).toBe("success")
    expect(split.get(getWorkerToolUiKey("new", "B", 0))?.content).toBe("latest-success")
    expect(runtime.projectToolResults(window, 1, 2)).toBe(split)
    // Identical rows with contiguous ownership (e.g. switching presentation).
    expect(runtime.projectToolResults(window, 1).get(oldB)?.is_error).toBe(true)
    expect(runtime.projectToolResults(window, 1, 2).has(oldB)).toBe(false)
    const original = { ...message("original", "tool"), tool_call_id: "B" }
    const hiddenOwner = { ...message("hidden", "assistant"), tool_calls: [call("B")] }
    const restored = runtime.projectToolResults([old, success, original, hiddenOwner, other, latest, tailReceipt], 2)
    expect(restored.get(oldB)?.content).toBe("original")
    expect(restored.get(getWorkerToolUiKey("hidden", "B", 0))?.is_error).toBe(true)
  })

  it("recovers a saved result on the older page without borrowing a result across the gap", () => {
    const oldCall = { ...message("old-call", "assistant"), tool_calls: [{ id: "X", name: "execute", args: {} }] }
    const oldResult = { ...message("saved", "tool"), tool_call_id: "X" }
    const recentCall = { ...oldCall, id: "recent-call" }
    const gapResult = { ...message("from-gap", "tool"), tool_call_id: "X", is_error: true }
    const recentResult = { ...message("recent-out", "tool"), tool_call_id: "X" }
    const raw = [message("old-user", "user"), oldResult, oldCall, gapResult, recentCall, recentResult]
    const hints = [oldCall, oldResult, gapResult, recentCall, recentResult]
    const rows = createChatMessageProjector()(raw, [], hints, 0, undefined, 0, 3)
    const results = getChatThreadProjectionRuntime("old-page").projectToolResults(rows.messages, 1, 3)
    expect(results.get(getWorkerToolUiKey(oldCall.id, "X", 0))?.content).toBe("saved")
    expect(results.get(getWorkerToolUiKey(recentCall.id, "X", 0))?.content).toBe("recent-out")
  })

  it.each(["same page", "other page", "unloaded"])("only skips polling rows hidden on the same page (%s)", location => {
    const call = { id: "X", name: "execute", args: {} }
    const a = { ...message("A", "assistant"), tool_calls: [call] }
    const b = { ...a, id: "B" }
    const ok = { ...message("success", "tool"), tool_call_id: call.id }
    const fail = { ...message("failure", "tool"), tool_call_id: call.id, is_error: true }
    const poll = { ...message("poll", "assistant"), content: "",
      tool_calls: [{ id: "P", name: "read_worker_state", args: {} }] }
    const pollResult = { ...message("poll-result", "tool"), tool_call_id: "P", name: "read_worker_state" }
    const prefix = [message("old", "user"), ...(location === "other page" ? [poll, pollResult] : [])]
    const raw = [...prefix, a, ...(location === "same page" ? [poll, pollResult] : []), b, fail, ok]
    const hints = [a, ok, poll, pollResult, b, fail]
    const visible = filterCoordinatorNoiseMessages(raw)
    const rows = createChatMessageProjector()(visible, [], hints, 0, undefined, 0, 1, { messages: raw, tailStart: prefix.length })
    const results = getChatThreadProjectionRuntime("hidden-poll").projectToolResults(rows.messages, 1, 1)
    expect(results.get(getWorkerToolUiKey(a.id, call.id, 0))?.content).toBe(location === "same page" ? "success" : "failure")
    expect(results.get(getWorkerToolUiKey(b.id, call.id, 0))?.content).toBe(location === "same page" ? "failure" : "success")
  })

  it("leaves a retry pending when both the old page and the snapshot place the orphan before it", () => {
    const retry = { ...message("retry", "assistant"), tool_calls: [{ id: "X", name: "execute", args: {} }] }
    const orphan = { ...message("old-failure", "tool"), tool_call_id: "X", is_error: true }
    const raw = [orphan, retry, message("tail", "user")]
    const rows = createChatMessageProjector()(raw, [], [orphan, retry], 0, undefined, 0, 2)
    expect(rows.messages).toEqual(raw)
  })

  it("keeps older calls in order when their results arrive after another user message", () => {
    const a = { ...message("A", "assistant"), tool_calls: [{ id: "X", name: "execute", args: {} }] }
    const b = { ...a, id: "B" }
    const ok = { ...message("success", "tool"), tool_call_id: "X" }
    const fail = { ...ok, id: "failure", is_error: true }
    const raw = [a, b, message("next", "user"), ok, fail, message("new-page", "user")]
    const rows = createChatMessageProjector()(raw, [], [b, a], 0, undefined, 0, 5)
    expect(rows.messages).toEqual(raw)
  })

  it("updates poll ownership when the raw gap moves over a hidden row", () => {
    const a = { ...message("A", "assistant"), tool_calls: [{ id: "X", name: "execute", args: {} }] }
    const b = { ...a, id: "B" }
    const poll = { ...message("poll", "tool"), name: "read_worker_state", tool_call_id: "P" }
    const ok = { ...message("ok", "tool"), tool_call_id: "X" }
    const fail = { ...ok, id: "fail", is_error: true }
    const raw = [message("old", "user"), poll, a, b, fail, ok]
    const visible = filterCoordinatorNoiseMessages(raw)
    const project = createChatMessageProjector()
    const show = (tailStart: number) => project(visible, [], [a, ok, poll, b, fail], 0, undefined, 0, 1,
      { messages: raw, tailStart }).messages
    expect(show(1)).toEqual([visible[0], a, ok, b, fail])
    expect(show(2)).toEqual(visible)
  })

  it("recovers an independently proven older result up to an unknown hint", () => {
    const x = { ...message("X", "assistant"), tool_calls: [{ id: "X", name: "execute", args: {} }] }
    const y = { ...message("Y", "assistant"), tool_calls: [{ id: "Y", name: "execute", args: {} }] }
    const rx = { ...message("rx", "tool"), tool_call_id: "X" }
    const ry = { ...message("ry", "tool"), tool_call_id: "Y" }
    const tail = message("tail", "user")
    const rows = createChatMessageProjector()([rx, x, y, ry, tail], [], [x, rx, { id: "unknown" }, y, ry],
      0, undefined, 0, 4)
    expect(rows.messages).toEqual([x, rx, y, ry, tail])
  })

  it("keeps a late receipt without blocking a separate proven exchange", () => {
    const head = (id: string, callId: string) => ({ ...message(id, "assistant"),
      tool_calls: [{ id: callId, name: "execute", args: {} }] })
    const z = head("Z", "Z"), a = head("A", "X"), b = head("B", "X")
    const ok = { ...message("ok", "tool"), tool_call_id: "X" }
    const fail = { ...ok, id: "fail", is_error: true }
    const late = { ...ok, id: "late", tool_call_id: "Z" }
    const next = message("next", "user")
    const rows = createChatMessageProjector()([z, a, b, fail, ok, next, late], [], [z, a, ok, b, fail],
      0, undefined, 0, 0)
    expect(rows.messages).toEqual([z, a, ok, b, fail, next, late])
  })

  it("isolates retained pages before applying live order hints to reused IDs", () => {
    const call = (id: string) => ({ id, name: "execute", args: {} })
    const older = { ...message("older", "assistant"), tool_calls: [call("B")] }
    const orphan = { ...message("orphan-B", "tool"), tool_call_id: "B" }
    const orphanX = { ...message("orphan-X", "tool"), tool_call_id: "X" }
    const tailText = message("tail-text", "assistant")
    const live = { ...message("pending", "assistant"), tool_calls: [call("X")] }
    const raw = [older, tailText, orphan, orphanX]
    const project = createChatMessageProjector()
    const hints = [live, tailText, orphan]
    const runtime = getChatThreadProjectionRuntime("gapped-order")
    const display = project(raw, [live], hints, 0, undefined, 0, 1)
    expect(display.messages[0].id).toBe(older.id)
    expect(display.indexById.get(orphanX.id)!).toBeLessThan(display.indexById.get(live.id)!)
    const tools = runtime.projectToolDerivationMessages(display.messages, display.changedMessages, display.structureVersion)
    const split = compactToolTailIndex(tools.messages, display.indexById, 1)
    const receipts = runtime.projectToolResults(tools.messages, tools.version, split)
    expect(receipts.has(getWorkerToolUiKey(older.id, "B", 0))).toBe(false)
    expect(receipts.has(getWorkerToolUiKey(live.id, "X", 0))).toBe(false)
    expect(tools.messages.slice(split).filter(row => row.tool_calls?.length).map(row => row.id)).toEqual([live.id])
    // Loading the gap must invalidate the cached ordering even with identical arrays and hints.
    expect(project(raw, [live], hints).structureVersion).toBeGreaterThan(display.structureVersion)
  })

  it("keeps the recorded order of repeated calls surrounding an orphan receipt within a partial turn", () => {
    const call = { id: "X", name: "execute", args: {} }
    const first = { ...message("first", "assistant"), tool_calls: [call] }
    const second = { ...first, id: "second" }
    const orphan = { ...message("orphan", "tool"), tool_call_id: "Z" }
    const firstReceipt = { ...message("first-out", "tool"), tool_call_id: "X" }
    const secondReceipt = { ...message("second-out", "tool"), tool_call_id: "X" }
    const baseline = [message("old", "user"), first, orphan, firstReceipt, second, secondReceipt]
    const rows = createChatMessageProjector()(baseline, [], [secondReceipt, firstReceipt], 0, undefined, 0, 1)
    const results = getChatThreadProjectionRuntime("partial-turn").projectToolResults(rows.messages, 1, 1)
    expect(results.get(getWorkerToolUiKey(first.id, "X", 0))?.content).toBe("first-out")
    expect(results.get(getWorkerToolUiKey(second.id, "X", 0))?.content).toBe("second-out")
  })

  it("honors a snapshot proving reordered results within one retained page", () => {
    const first = { ...message("first", "assistant"), tool_calls: [{ id: "X", name: "execute", args: {} }] }
    const second = { ...first, id: "second" }
    const success = { ...message("success", "tool"), tool_call_id: "X" }
    const failure = { ...message("failure", "tool"), tool_call_id: "X", is_error: true }
    const old = message("old", "user")
    const project = createChatMessageProjector()
    const hinted = [first, success, second, failure]
    const rows = project([old, first, second, failure, success], [], hinted, 0, undefined, 0, 1)
    const runtime = getChatThreadProjectionRuntime("snapshot-order")
    const results = runtime.projectToolResults(rows.messages, 1, 1)
    expect(results.get(getWorkerToolUiKey(first.id, "X", 0))?.content).toBe("success")
    expect(results.get(getWorkerToolUiKey(second.id, "X", 0))?.is_error).toBe(true)
    const pending = project([old, first, second, failure], [], [second, failure, first], 0, undefined, 0, 1)
    const partial = runtime.projectToolResults(pending.messages, pending.structureVersion, 1)
    expect(partial.has(getWorkerToolUiKey(first.id, "X", 0))).toBe(false)
    expect(partial.get(getWorkerToolUiKey(second.id, "X", 0))?.is_error).toBe(true)
    const final = message("final", "assistant")
    const late = project([old, final, success, first], [], [first, success, final], 0, undefined, 0, 1)
    expect(late.messages.map(row => row.id)).toEqual(["old", "first", "success", "final"])
    const afterUser = [first, message("next", "user"), failure, second, success]
    const orphan = project(afterUser, [], afterUser, 0, undefined, 0, 1)
    expect(runtime.projectToolResults(orphan.messages, 2, 1).get(getWorkerToolUiKey(second.id, "X", 0))?.content)
      .toBe("success")
  })

  it.each([true, false])("isolates an unowned receipt from independently proven calls (new turn: %s)", newTurn => {
    const owner = (id: string, callId: string) => ({
      ...message(id, "assistant"), tool_calls: [{ id: callId, name: "execute", args: {} }]
    })
    const receipt = (id: string, callId: string) => ({ ...message(id, "tool"), tool_call_id: callId })
    const orphan = receipt("old-output", "Y")
    const retry = owner("retry", "Y")
    const first = owner("first", "X"), second = owner("second", "X")
    const success = receipt("success", "X"), failure = receipt("failure", "X")
    const baseline = [message("old", "user"), orphan, retry, receipt("retry-out", "Y"),
      ...(newTurn ? [message("new", "user")] : []), first, second, failure, success]
    const rows = createChatMessageProjector()(baseline, [], [first, success, second, failure], 0, undefined, 0, 1)
    const results = getChatThreadProjectionRuntime("independent-order").projectToolResults(rows.messages, 1, 1)
    expect(results.get(getWorkerToolUiKey(retry.id, "Y", 0))?.content).toBe("retry-out")
    expect(results.get(getWorkerToolUiKey(first.id, "X", 0))?.content).toBe("success")
    expect(results.get(getWorkerToolUiKey(second.id, "X", 0))?.content).toBe("failure")
  })

  it("keeps every slot of a parallel batch with its proven output near an orphan receipt", () => {
    const call = (id: string) => ({ id, name: "execute", args: {} })
    const receipt = (id: string, callId: string) => ({ ...message(id, "tool"), tool_call_id: callId })
    const batch = { ...message("batch", "assistant"), tool_calls: [call("Y"), call("X")] }
    const pending = { ...message("pending", "assistant"), tool_calls: [call("X")] }
    const finished = { ...pending, id: "finished" }
    const y = receipt("batch-y", "Y"), x = receipt("batch-x", "X"), done = receipt("finished-x", "X")
    const baseline = [message("old", "user"), receipt("orphan", "Y"), pending, batch, y, finished, x, done]
    const rows = createChatMessageProjector()(baseline, [], [batch, y, x, finished, done, pending], 0, undefined, 0, 1)
    const results = getChatThreadProjectionRuntime("parallel").projectToolResults(rows.messages, 1, 1)
    expect(results.get(getWorkerToolUiKey(batch.id, "Y", 0))?.content).toBe(y.id)
    expect(results.get(getWorkerToolUiKey(batch.id, "X", 1))?.content).toBe(x.id)
    expect(results.get(getWorkerToolUiKey(finished.id, "X", 0))?.content).toBe(done.id)
    expect(results.has(getWorkerToolUiKey(pending.id, "X", 0))).toBe(false)
  })

  it("keeps the sibling output of a parallel call when only its receipt and prose are hinted", () => {
    const call = (id: string) => ({ id, name: "execute", args: {} })
    const receipt = (id: string, callId: string) => ({ ...message(id, "tool"), tool_call_id: callId })
    const batch = { ...message("batch", "assistant"), tool_calls: [call("Z"), call("X")] }
    const other = { ...message("second", "assistant"), tool_calls: [call("Z")] }
    const final = message("final", "assistant")
    const z = receipt("Z1", "Z"), x = receipt("RX", "X"), z2 = receipt("Z2", "Z")
    const rows = createChatMessageProjector()([message("old", "user"), final, batch, z, x, other, z2],
      [], [z, final], 0, undefined, 0, 1)
    const results = getChatThreadProjectionRuntime("sibling").projectToolResults(rows.messages, 1, 1)
    expect(results.get(getWorkerToolUiKey(batch.id, "Z", 0))?.content).toBe("Z1")
    expect(results.get(getWorkerToolUiKey(batch.id, "X", 1))?.content).toBe("RX")
    expect(results.get(getWorkerToolUiKey(other.id, "Z", 0))?.content).toBe("Z2")
  })

  it.each(["same", "previous"])("uses the snapshot after a completed call reused the ID in the %s turn", turn => {
    const call = (id: string) => ({ ...message(id, "assistant"), tool_calls: [{ id: "X", name: "execute", args: {} }] })
    const result = (id: string, is_error = false) => ({ ...message(id, "tool"), tool_call_id: "X", is_error })
    const previous = call("previous"), first = call("first"), second = call("second")
    const success = result("success"), failure = result("failure", true)
    const baseline = [message("old", "user"), previous, result("previous-out"),
      ...(turn === "previous" ? [message("next", "user")] : []), first, second, failure, success]
    const rows = createChatMessageProjector()(baseline, [], [first, success, second, failure], 0, undefined, 0, 1)
    const results = getChatThreadProjectionRuntime("cross-turn").projectToolResults(rows.messages, 1, 1)
    expect(results.get(getWorkerToolUiKey(previous.id, "X", 0))?.content).toBe("previous-out")
    expect(results.get(getWorkerToolUiKey(first.id, "X", 0))?.content).toBe("success")
    expect(results.get(getWorkerToolUiKey(second.id, "X", 0))?.is_error).toBe(true)
  })

  it("keeps a pending same-ID call before the snapshot in the ownership check", () => {
    const call = (id: string) => ({ ...message(id, "assistant"), tool_calls: [{ id: "X", name: "execute", args: {} }] })
    const receipt = (id: string) => ({ ...message(id, "tool"), tool_call_id: "X" })
    const pending = call("worker-turn-w-1::outside")
    const b = call("worker-turn-w-2::B"), a = call("A")
    const first = receipt("first"), second = receipt("worker-turn-w-2::second")
    const raw = [pending, b, a, first, second]
    const rows = createChatMessageProjector()(raw, [], [a, b, first, second], 0, undefined, 0, 0)
    const results = getChatThreadProjectionRuntime("pending-before-snapshot").projectToolResults(rows.messages, 1, 0)
    expect(results.has(getWorkerToolUiKey(pending.id, "X", 0))).toBe(false)
    expect(results.get(getWorkerToolUiKey(b.id, "X", 0))?.content).toBe(first.id)
    expect(results.get(getWorkerToolUiKey(a.id, "X", 0))?.content).toBe(second.id)
  })

  it("keeps a late result on the previous turn when the new turn reuses the ID", () => {
    const previous = { ...message("previous", "assistant"), tool_calls: [{ id: "X", name: "execute", args: {} }] }
    const current = { ...previous, id: "current" }
    const late = { ...message("late", "tool"), tool_call_id: "X" }
    const rows = createChatMessageProjector()([message("old", "user"), previous, message("next", "user"), late, current],
      [], [current, late], 0, undefined, 0, 1)
    const results = getChatThreadProjectionRuntime("late-result").projectToolResults(rows.messages, 1, 1)
    expect(results.get(getWorkerToolUiKey(previous.id, "X", 0))?.content).toBe("late")
    expect(results.has(getWorkerToolUiKey(current.id, "X", 0))).toBe(false)
  })

  it.each([false, true])("retains a saved result hinted before its only call (earlier unowned receipt: %s)", orphan => {
    const owner = { ...message("owner", "assistant"), tool_calls: [{ id: "X", name: "execute", args: {} }] }
    const result = { ...message("saved", "tool"), tool_call_id: "X" }
    const priorReceipts = orphan ? [{ ...result, id: "unowned", content: "unrelated" }] : []
    const rows = createChatMessageProjector()([message("old", "user"), ...priorReceipts, owner, result],
      [], [result, owner], 0, undefined, 0, 1)
    const results = getChatThreadProjectionRuntime("receipt-first").projectToolResults(rows.messages, 1, 1)
    expect(results.get(getWorkerToolUiKey(owner.id, "X", 0))?.content).toBe("saved")
  })

  it("keeps a saved result when the snapshot moves an unowned receipt after the call", () => {
    const head = { ...message("head", "assistant"), tool_calls: [{ id: "X", name: "execute", args: {} }] }
    const orphan = { ...message("orphan", "tool"), tool_call_id: "X" }
    const saved = { ...message("saved", "tool"), tool_call_id: "X" }
    const rows = createChatMessageProjector()([message("old", "user"), orphan, head, saved],
      [], [head, orphan, saved], 0, undefined, 0, 1)
    const results = getChatThreadProjectionRuntime("hinted-orphan").projectToolResults(rows.messages, 1, 1)
    expect(results.get(getWorkerToolUiKey(head.id, "X", 0))?.content).toBe("saved")
  })

  it("keeps an omitted receipt with its original call when a partial snapshot reverses two heads", () => {
    const first = { ...message("first", "assistant"), tool_calls: [{ id: "X", name: "execute", args: {} }] }
    const second = { ...first, id: "second" }
    const success = { ...message("success", "tool"), tool_call_id: "X" }
    const failure = { ...message("failure", "tool"), tool_call_id: "X", is_error: true }
    const rows = createChatMessageProjector()([message("old", "user"), first, second, success, failure],
      [], [second, first], 0, undefined, 0, 1)
    const results = getChatThreadProjectionRuntime("partial-heads").projectToolResults(rows.messages, 1, 1)
    expect(results.get(getWorkerToolUiKey(first.id, "X", 0))?.content).toBe("success")
    expect(results.get(getWorkerToolUiKey(second.id, "X", 0))?.is_error).toBe(true)
  })

  it("does not deduplicate a complete exchange against an incomplete one across a gap", () => {
    const first = { ...message("first", "assistant"), tool_calls: [{ id: "X", name: "execute", args: {} }] }
    const receipt = { ...message("a45d9be4-3ca7-4e24-ad61-9e0a55b0e465", "tool"), tool_call_id: "X" }
    const copy = { ...first, id: first.id + "::cmb-same-role-duplicate:assistant:2" }
    const copiedReceipt = { ...receipt, id: receipt.id + "::cmb-same-role-duplicate:tool:2" }
    const display = createChatMessageProjector()([first, receipt, copy, copiedReceipt], [], undefined)
    const runtime = getChatThreadProjectionRuntime("gapped-replay")
    expect(runtime.projectReplayAliases(display).aliases.get(copy.id)).toBe(first.id)
    expect(runtime.projectReplayAliases(display, 1).aliases.has(copy.id)).toBe(false)
    expect(runtime.projectReplayAliases(display).aliases.get(copy.id)).toBe(first.id)
  })

  it("recomputes tool call display state when the history gap boundary changes", () => {
    const runtime = getChatThreadProjectionRuntime("gap-cache")
    let calls = 0
    const input = {
      messages: [message("a", "assistant")],
      projectionVersion: 1,
      toolResults: new Map(),
      toolCallStates: {},
      pendingApproval: null,
      compactEnabled: true,
      isLoading: false,
      compute: () => ({ count: ++calls })
    }
    const first = runtime.projectToolCallDisplayState({ ...input, historyGapIndex: 1, toolTailStart: 1 })
    expect(runtime.projectToolCallDisplayState({ ...input, historyGapIndex: 1, toolTailStart: 1 })).toBe(first)
    expect(runtime.projectToolCallDisplayState({ ...input })).not.toBe(first)
    expect(calls).toBe(2)
  })

  it("scopes early phases by assistant, occurrence and slot without mutating cached rows", () => {
    const call = { parentId: "A", callId: "read", slot: 1 }
    const queued = recordToolPhase(undefined, call, "admitting")
    const running = recordToolPhase(queued, call, "running")
    const next = recordToolPhase(running, {
      parentId: "B", slot: 0, callId: "read", provider_source_id: "A", provider_occurrence: 2
    }, "resuming")
    expect(queued.slots.get(1)?.phase).toBe("admitting")
    expect(running.slots.get(1)?.phase).toBe("running")
    expect(next.slots.has(1)).toBe(false)
    expect(matchesToolBatch(queued, message("A", "assistant"))).toBe(true)
    expect(matchesToolBatch(queued, message("A", "user"))).toBe(false)
    expect(matchesToolBatch(next, message("A", "assistant"))).toBe(false)
    const alias = { ...message("alias", "assistant"), provider_source_id: "A", provider_occurrence: 2 }
    expect(matchesToolBatch(next, alias)).toBe(true)
    expect(matchesToolBatch(next, { ...alias, worker_provider_identity: true })).toBe(false)
    const state = { id: "read", status: "queued" as const, updatedAt: new Date() }
    expect(areToolRenderInputsForKeyEqual("key",
      { toolCallStates: new Map([["key", { ...state, phase: "admitting" }]]) },
      { toolCallStates: new Map([["key", { ...state, phase: "resuming" }]]) }
    )).toBe(false)
    expect(toolPhaseLabel(state)).toBeUndefined()
    expect(toolPhaseLabel({ ...state, phase: "declined" })).toBe("已拒绝，正在收尾")
    expect(toolPhaseLabel({ ...state, phase: "resuming" })).toBe("等待恢复")
    expect(toolPhaseLabel({ ...state, phase: "running", status: "awaiting_approval" })).toBe("等待确认")
  })

  it("invalidates tool display on admission and on subsequent phase changes", () => {
    const runtime = getChatThreadProjectionRuntime("phase-cache")
    const input = {
      messages: [message("A", "assistant")], projectionVersion: 1, toolResults: new Map(),
      toolCallStates: {}, pendingApproval: null, isLoading: true, compute: () => ({})
    }
    const old = runtime.projectToolCallDisplayState(input)
    const observed = { ...input, liveToolPhases: {} }
    const first = runtime.projectToolCallDisplayState(observed)
    expect(first).not.toBe(old)
    expect(runtime.projectToolCallDisplayState(observed)).toBe(first)
    expect(runtime.projectToolCallDisplayState({ ...observed, liveToolPhases: {} })).not.toBe(first)
  })

  it("ignores duplicated and empty IDs in order hints instead of reversing order or erasing boundaries", () => {
    const a = { ...message("a", "assistant"), tool_calls: [{ id: "A", name: "execute", args: {} }] }
    const ra = { ...message("ra", "tool"), tool_call_id: "A" }
    const b = { ...message("b", "assistant"), tool_calls: [{ id: "B", name: "execute", args: {} }] }
    const rb = { ...message("rb", "tool"), tool_call_id: "B" }
    const u = message("u", "user")
    const replayed = createChatMessageProjector()([u, a, ra, b, rb], [], [a, ra, b, rb, a, ra], 0, undefined, 0, 1)
    expect(replayed.messages.map(row => row.id)).toEqual(["u", "a", "ra", "b", "rb"])

    const unknownGap = createChatMessageProjector()(
      [u, b, a], [], [a, { id: "unknown-gap-row" }, { id: "" }, a, b], 0, undefined, 0, 1
    )
    expect(unknownGap.messages.map(row => row.id)).toEqual(["u", "b", "a"])
    expect(createChatMessageProjector()([u, b, a], [], [a, { id: "" }, b], 0, undefined, 0, 1).messages.map(row => row.id))
      .toEqual(["u", "b", "a"])
    expect(createChatMessageProjector()([u, b, a], [], [a, {}, b], 0, undefined, 0, 1).messages.map(row => row.id))
      .toEqual(["u", "b", "a"])

    const poll = { ...message("poll", "tool"), name: "read_worker_state", tool_call_id: "P" }
    const rawWithPoll = [u, b, a, poll]
    const visibleWithPoll = filterCoordinatorNoiseMessages(rawWithPoll)
    expect(createChatMessageProjector()(
      visibleWithPoll, [], [a, poll, b, poll], 0, undefined, 0, 1, { messages: rawWithPoll, tailStart: 1 }
    ).messages.map(row => row.id)).toEqual(["u", "b", "a"])
  })

  it("keeps stable history indexes off the remount hot path", () => {
    const runtime = getChatThreadProjectionRuntime("large-thread")
    const source = Array.from({ length: 20_000 }, (_, index) =>
      message(`message-${index}`, index % 5 === 0 ? "user" : "assistant")
    )
    let poisonStablePrefix = false
    const baseline = new Proxy(source, {
      get(target, property, receiver) {
        if (poisonStablePrefix && property === Symbol.iterator) {
          throw new Error("stable transcript was enumerated after remount")
        }
        return Reflect.get(target, property, receiver)
      }
    })
    const indexById = new Map(source.map((item, index) => [item.id, index]))
    const hookLogBucketByTurnId = new Map()

    const first = runtime.projectStableMessageIndexes({
      baseline,
      indexById,
      structureVersion: 1,
      hookLogBucketByTurnId,
      hookLogEnabled: false
    })
    poisonStablePrefix = true
    const remountedRuntime = getChatThreadProjectionRuntime("large-thread")
    const second = remountedRuntime.projectStableMessageIndexes({
      baseline,
      indexById,
      structureVersion: 1,
      hookLogBucketByTurnId,
      hookLogEnabled: false
    })

    expect(second).toBe(first)
    expect(second.visibleIndexes).toHaveLength(source.length)
    expect(second.lastUserIndex).toBe(19_995)
  })

  it("bounds retained runtimes with the same limit as idle thread holders", () => {
    const oldest = getChatThreadProjectionRuntime("thread-0")
    for (let index = 1; index <= CHAT_THREAD_PROJECTION_CACHE_LIMIT; index += 1) {
      getChatThreadProjectionRuntime(`thread-${index}`)
    }

    expect(getChatThreadProjectionRuntime("thread-0")).not.toBe(oldest)
  })

  it("reuses full timestamp labels without rescanning unchanged history", () => {
    const runtime = getChatThreadProjectionRuntime("timestamp-history")
    let forbidReads = false
    const messages = new Proxy(
      Array.from({ length: 20_000 }, (_, index) =>
        message(`message-${index}`, index % 5 === 0 ? "user" : "assistant")
      ),
      {
        get(target, property, receiver) {
          if (forbidReads) throw new Error("unchanged history was read to format timestamps")
          return Reflect.get(target, property, receiver)
        }
      }
    )
    const first = runtime.projectTimingMeta(messages, 1)
    expect(first.userSendTimeLabelById.size).toBe(4_000)
    forbidReads = true
    expect(runtime.projectTimingMeta(messages, 1)).toBe(first)
    expect(getChatThreadProjectionRuntime("timestamp-history").projectTimingMeta(messages, 1)).toBe(
      first
    )
  })

  it("drops message-bearing projections immediately when a thread is deleted", () => {
    const deleted = getChatThreadProjectionRuntime("deleted-thread")
    clearChatThreadProjectionRuntime("deleted-thread")
    expect(getChatThreadProjectionRuntime("deleted-thread")).not.toBe(deleted)
  })

  it("retains a reader's choices per thread and invalidates discarded attempts while away", () => {
    const historyKey = "history:question"
    const key = getWorkerToolUiKey("historic", "reused", 0)
    const child = getWorkerToolUiKey("attempt", "reused", 0)
    const reading = getChatThreadProjectionRuntime("a").getCompactReading()
    reading.setHistoryOpen(historyKey, true, "historic")
    reading.setGroupOpen(key, key, true, new Set([child]))
    const scroll = reading.readGroups().get(key)!.scroll
    scroll.anchor = { key: child, offset: -12 }
    reading.setGroupOpen(key, key, false, new Set([child]))
    expect(reading.readGroups().get(key)?.scroll).toBe(scroll)
    for (let index = 0; index < CHAT_THREAD_PROJECTION_CACHE_LIMIT; index++) {
      expect(getChatThreadProjectionRuntime(`other-${index}`).getCompactReading().readGroups().size).toBe(0)
    }
    publishMessageDiscard("a", new Set(["attempt"]), 1)
    const reopened = getChatThreadProjectionRuntime("a").getCompactReading()
    expect(reopened.readHistories()?.has(historyKey)).toBe(true)
    expect(reopened.readGroups().get(key)?.openDetails.size).toBe(0)
    expect(reopened.readGroups().get(key)?.scroll.anchor).toBeUndefined()
    expect(reopened.readGroups().get(key)?.scroll).not.toBe(scroll)
    clearChatThreadProjectionRuntime("a")
    expect(getChatThreadProjectionRuntime("a").getCompactReading().readGroups().size).toBe(0)
  })

  it("releases cold reading state and its discard listener after the reading window is full", () => {
    const first = getChatThreadProjectionRuntime("old").getCompactReading()
    first.setHistoryOpen("history:q", true, "q")
    for (let index = 0; index < 48; index++) getChatThreadProjectionRuntime(`new-${index}`).getCompactReading()
    publishMessageDiscard("old", new Set(["q"]), 1)
    expect(first.readHistories()?.has("history:q")).toBe(true)
    expect(getChatThreadProjectionRuntime("old").getCompactReading().readHistories()).toBeUndefined()
  })

  it("restores an expanded reply after projection eviction and forgets revised or discarded blocks", () => {
    const before = getChatThreadProjectionRuntime("expanded-reply")
    const text = "long reply\n\n".repeat(7_000)
    before.getCompactReading().setMarkdownExpanded("reply", 1, text, true)
    for (let index = 0; index < CHAT_THREAD_PROJECTION_CACHE_LIMIT; index++) {
      getChatThreadProjectionRuntime(`other-${index}`)
    }

    const reopened = getChatThreadProjectionRuntime("expanded-reply")
    expect(reopened).not.toBe(before)
    const reading = reopened.getCompactReading()
    expect(reading.isMarkdownExpanded("reply", 1, text)).toBe(true)
    expect(reading.isMarkdownExpanded("reply", 0, text)).toBe(false)
    expect(reading.isMarkdownExpanded("reply", 1, text.replace("long", "edit"))).toBe(false)

    reading.setMarkdownExpanded("reply", 1, text, false)
    expect(reading.isMarkdownExpanded("reply", 1, text)).toBe(false)
    reading.setMarkdownExpanded("reply", 1, text, true)
    publishMessageDiscard("expanded-reply", new Set(["reply"]), 1)
    expect(reading.isMarkdownExpanded("reply", 1, text)).toBe(false)
  })

  it("bounds retained group and history choices and drops their identities when evicted", () => {
    const reading = getChatThreadProjectionRuntime("many-choices").getCompactReading()
    for (let index = 0; index <= MAX_COMPACT_READING_CHOICES; index += 1) {
      reading.setHistoryOpen(`history:${index}`, true, `message-${index}`)
      reading.setGroupOpen(`group-${index}`, `item-${index}`, true, new Set())
    }
    expect(reading.readHistories()?.size).toBe(MAX_COMPACT_READING_CHOICES)
    expect(reading.readGroups().size).toBe(MAX_COMPACT_READING_CHOICES)
    expect(reading.historyKeyFor("message-0")).toBeUndefined()
    expect(reading.groupKeyFor("item-0")).toBeUndefined()
  })
})
