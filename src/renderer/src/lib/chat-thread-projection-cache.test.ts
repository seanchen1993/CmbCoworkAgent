import { beforeEach, describe, expect, it } from "vitest"
import type { Message } from "@/types"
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
