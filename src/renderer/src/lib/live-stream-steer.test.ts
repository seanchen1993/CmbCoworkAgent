import { describe, expect, it } from "vitest"
import { findMessagesAfterCheckpointVisibleIds } from "../../../shared/checkpoint-transcript"
import {
  createLiveStreamCumulativeFrameProjector,
  createLiveStreamMessageIdNormalizer,
  createLiveStreamMessageMerger,
  mergeLiveStreamCommitMessagesDetailed,
  normalizeAppendedLiveStreamMessageIds,
  normalizeLiveStreamMessageEntries,
  type LiveStreamMessage
} from "./live-stream-messages"
import { liveStreamMessageToStoreMessage } from "./live-stream-transcript"

const user = (id: string) => ({ id, type: "human", content: id })
const exchange = (id: string, call = id) => [
  {
    id: "assistant-" + id,
    type: "ai",
    content: "reading",
    tool_calls: [{ id: call, name: "read_file", args: { file_path: "same.txt" } }]
  },
  { id: "result-" + id, type: "tool", tool_call_id: call, name: "read_file", content: "same" }
]
const question = user("question")
const guide = user("guide")
const answer = { id: "final", type: "ai", content: "done" }

describe("cumulative frames spanning a current-run guide", () => {
  it.each([
    { batched: false, reuse: false },
    { batched: true, reuse: false },
    { batched: false, reuse: true }
  ])("keeps every read once (batched=$batched, reused call ID=$reuse)", ({ batched, reuse }) => {
    const normalize = createLiveStreamMessageIdNormalizer()
    const project = createLiveStreamCumulativeFrameProjector()
    const merge = createLiveStreamMessageMerger()
    const frame: Array<LiveStreamMessage & { id: string }> = []
    let live: LiveStreamMessage[] = []
    const publish = () => {
      const input = structuredClone(frame)
      const update = project(input, () => normalize([question, ...live], input, question), question)
      live = merge(live, update.completeReconcile ? update.messages : update.changedMessages)
      expect(live.map((m) => m.id)).toEqual(frame.map((m) => m.id))
    }
    for (const message of [
      ...(reuse ? exchange("before", "one") : []),
      ...exchange("one"),
      guide,
      ...exchange("two", reuse ? "one" : "two"),
      user("again"),
      ...exchange("three", reuse ? "one" : "three"),
      answer
    ]) {
      frame.push(message)
      if (!batched || message.type === "human" || message === answer) publish()
    }
    publish()
    const writes = normalizeLiveStreamMessageEntries([question], live).map(({ message }) =>
      liveStreamMessageToStoreMessage(message)
    )
    const commit = mergeLiveStreamCommitMessagesDetailed(
      [liveStreamMessageToStoreMessage(question)],
      writes
    )
    expect(commit.resolvedIncoming.map((m) => m.id)).toEqual(frame.map((m) => m.id))
    const nativeRows = [question, ...frame].map((m) => liveStreamMessageToStoreMessage(m))
    const checkpoint = nativeRows.map((m) => m.id)
    const persisted = new Map(nativeRows.map((m) => [m.id, m]))
    for (const row of commit.resolvedIncoming) persisted.set(row.id, row)
    expect(findMessagesAfterCheckpointVisibleIds([...persisted.values()], checkpoint)).toEqual([])
  })

  it("requires the next request after a replayed receipt when a call ID is reused", () => {
    const [first, receipt] = exchange("one")
    const [next, result] = exchange("two", "one")
    const baseline = [question, first, receipt, next]
    for (const sparse of [[receipt], [next, receipt]]) {
      const replay = normalizeAppendedLiveStreamMessageIds(baseline, sparse)
      expect(replay.at(-1)?.provider_occurrence).toBe(2)
    }
    const suffix = [receipt, next, result]
    expect(normalizeAppendedLiveStreamMessageIds(baseline, suffix)).toEqual(suffix)
  })

  it("replays a shortened guide suffix without taking the earlier or later turn's slots", () => {
    const pair = exchange("reused")
    const second = user("second")
    const frame = [...pair, guide, ...pair, second, ...pair]
    const previous = [user("history"), ...pair, question]
    const live = normalizeAppendedLiveStreamMessageIds(previous, frame)
    expect(live.filter((m) => m.type === "tool").map((m) => m.provider_occurrence)).toEqual([
      2, 3, 4
    ])
    const baseline = [...previous, ...live]
    for (const [start, end] of [
      [3, 6],
      [4, 6],
      [2, 6],
      [0, 8]
    ]) {
      const replay = normalizeAppendedLiveStreamMessageIds(baseline, frame.slice(start, end))
      expect(replay.map((m) => m.id)).toEqual(live.slice(start, end).map((m) => m.id))
    }
  })

  it("keeps the slot before consecutive guides through a replacement snapshot", () => {
    const [request, receipt] = exchange("one")
    const baseline = [question, request, receipt, guide, user("next"), answer]
    const input = [request, { ...receipt, content: "updated" }, guide, user("next")]
    const normalized = normalizeAppendedLiveStreamMessageIds(baseline, input)
    expect(normalized).toEqual(input)
  })

  it("keeps independent identical calls on each side, including a new guide in a sparse frame", () => {
    const pair = exchange("reused")
    const before = [question, ...pair]
    const next = normalizeAppendedLiveStreamMessageIds(before, [guide, ...pair])
    expect(next.map((m) => m.provider_occurrence)).toEqual([undefined, 2, 2])
    const baseline = [...before, ...next]
    for (const frame of [
      [...pair, guide, ...pair],
      [pair[1], guide],
      [guide, ...pair]
    ]) {
      const replay = normalizeAppendedLiveStreamMessageIds(baseline, frame)
      const start = frame[0] === guide ? 3 : frame[0] === pair[1] ? 2 : 1
      expect(replay.map((m) => m.id)).toEqual(
        baseline.slice(start, start + frame.length).map((m) => m.id)
      )
    }
  })

  it("does not borrow older history or a later segment for an omitted call", () => {
    const old = exchange("old")
    const fresh = exchange("fresh")
    const later = exchange("later")
    const baseline = [user("old-question"), ...old, question, ...fresh, guide, ...later]
    const replay = normalizeAppendedLiveStreamMessageIds(baseline, [
      ...old,
      ...fresh,
      ...later,
      guide,
      ...later
    ])
    expect(replay.map((m) => m.provider_occurrence ?? 1)).toEqual([2, 2, 1, 1, 2, 2, 1, 1, 1])
  })

  it("keeps explicit bindings and does not match a different tool call to the old result", () => {
    const pair = exchange("x")
    const baseline = [question, ...pair, guide, answer]
    const replay = normalizeAppendedLiveStreamMessageIds(baseline, [
      { ...pair[1], tool_call_id: "different" },
      guide,
      { ...pair[1], provider_occurrence: 1 }
    ])
    expect(replay[0].provider_occurrence).toBe(2)
    expect(replay[2].id).toBe(pair[1].id)
  })

  it.each([false, true])("bounds replay scans for 500 reads (reused call ID=%s)", (reuse) => {
    let reads = 0
    const prefix = Array.from({ length: 500 }, (_, i) =>
      exchange(String(i), reuse ? "same-call" : String(i))
    ).flat()
    const observed = prefix.map((row) => ({
      ...row,
      get type() {
        reads++
        return row.type
      }
    }))
    const replay = normalizeAppendedLiveStreamMessageIds(
      [question, ...observed, guide, answer],
      [...prefix, guide, answer]
    )
    expect(replay.map((m) => m.id)).toEqual([...prefix, guide, answer].map((m) => m.id))
    expect(reads).toBeLessThan(prefix.length * 50)
  })
})
