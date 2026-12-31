import { describe, expect, it, vi } from "vitest"
import { BotUndoFiles } from "./bot-undo-files"

describe("deleted Bot attachments", () => {
  it("distinguishes a restored preview from expired, evicted and cleared grants", () => {
    vi.useFakeTimers()
    try {
      const cache = new BotUndoFiles<string>()
      const finished = vi.fn()
      cache.remember("a", "first", 1, finished)
      expect(cache.take("a")).toBe("first")
      expect(finished).toHaveBeenCalledWith(true)
      cache.remember("b", "removed", 1, finished)
      vi.advanceTimersByTime(120000)
      cache.remember("c", "evicted", 1, finished)
      cache.remember("d", "cleared", 100 * 1024 * 1024, finished)
      cache.clear()
      expect(finished.mock.calls).toEqual([[true], [false], [false], [false]])
    } finally { vi.useRealTimers() }
  })

  it("releases payloads on restore, eviction, timeout and accepted drafts", () => {
    vi.useFakeTimers()
    try {
      const cache = new BotUndoFiles<object>()
      const item = { original: true }
      for (let i = 0; i < 33; i++) cache.remember(String(i), item, 1)
      expect(cache.take("0")).toBeUndefined()
      expect(cache.take("1")).toBe(item)
      expect(cache.take("1")).toBeUndefined()
      cache.remember("large", item, 50 * 1024 * 1024)
      cache.remember("second", item, 50 * 1024 * 1024)
      expect(cache.take("second")).toBe(item)
      expect(cache.take("32")).toBeUndefined()
      vi.advanceTimersByTime(120000)
      expect(cache.take("large")).toBeUndefined()
      cache.remember("accepted", item, 1)
      cache.clear()
      expect(cache.take("accepted")).toBeUndefined()
      expect(vi.getTimerCount()).toBe(0)
    } finally { vi.useRealTimers() }
  })
})
