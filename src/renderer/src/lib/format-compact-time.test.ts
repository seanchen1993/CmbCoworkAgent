import { afterEach, describe, expect, it, vi } from "vitest"
import { formatCompactTime } from "./format-compact-time"

describe("formatCompactTime", () => {
  const now = new Date(2026, 11, 23, 12).getTime()
  afterEach(() => {
    vi.useRealTimers()
  })

  it("uses elapsed minutes, hours and days before switching to the calendar date", () => {
    vi.useFakeTimers({ now })
    expect(formatCompactTime(now - 59_999)).toBe("刚刚")
    expect(formatCompactTime(now - 60_000)).toBe("1分钟")
    expect(formatCompactTime(now - 3_600_000)).toBe("1小时")
    expect(formatCompactTime(now - 86_400_000)).toBe("1天")
    expect(formatCompactTime(now - 7 * 86_400_000)).toBe("12/16")
  })

  it("keeps Date, ISO string and numeric timestamps consistent across years", () => {
    vi.useFakeTimers({ now })
    const previous = new Date(2025, 9, 2, 12)
    for (const value of [previous, previous.toISOString(), previous.getTime()]) {
      expect(formatCompactTime(value)).toBe("25/10/2")
    }
  })
})
