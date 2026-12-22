import { describe, expect, it } from "vitest"

import {
  CONTEXT_COMPACTION_MODEL_TAG,
  compactDraftText,
  compactionAnchors,
  isContextCompactionStreamPayload,
  parseContextCompactionLifecycleEvent
} from "./context-compaction-events"

describe("context compaction events", () => {
  it("keeps command arguments editable without committing a partial slash query", () => {
    expect(compactDraftText("/compact")).toBeNull()
    expect(compactDraftText("/compact ")).toBe("")
    expect(compactDraftText("/COMPACT  保留\n 时间 ")).toBe(" 保留\n 时间 ")
    for (const other of ["/compactly ", "/compact/logs", "说明 /compact 的用法"]) {
      expect(compactDraftText(other)).toBeNull()
    }
  })

  it("deduplicates and bounds display anchors across history refreshes", () => {
    expect(compactionAnchors(undefined)).toEqual([])
    expect(compactionAnchors(["a", null, "", "b", "x\0", "x".repeat(513)], "b", "c")).toEqual(["a", "b", "c"])
    const ids = Array.from({ length: 130 }, (_, i) => `message-${i}`)
    expect(compactionAnchors(ids)).toEqual(ids.slice(-128))
  })

  it("parses lifecycle events and rejects incomplete terminal events", () => {
    expect(
      parseContextCompactionLifecycleEvent({
        id: " run-1 ",
        phase: "completed",
        startedAt: 100,
        finishedAt: 250
      })
    ).toEqual({ id: "run-1", phase: "completed", startedAt: 100, finishedAt: 250 })

    expect(
      parseContextCompactionLifecycleEvent({
        id: "run-1",
        phase: "failed",
        startedAt: 100
      })
    ).toBeNull()
    expect(parseContextCompactionLifecycleEvent({ phase: "started", startedAt: 100 })).toBeNull()
  })

  it("recognizes only explicitly tagged compaction message chunks", () => {
    expect(
      isContextCompactionStreamPayload("messages", [
        { kwargs: { content: "private summary" } },
        { tags: [CONTEXT_COMPACTION_MODEL_TAG] }
      ])
    ).toBe(true)
    expect(
      isContextCompactionStreamPayload("messages", [
        { kwargs: { content: "ordinary response" } },
        { tags: [] }
      ])
    ).toBe(false)
    expect(isContextCompactionStreamPayload("values", { messages: [] })).toBe(false)
  })
})
