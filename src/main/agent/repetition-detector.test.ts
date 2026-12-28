import { describe, expect, it, vi } from "vitest"
import { isCompressible, RepetitionDetector, repeatsIncompleteFile } from "./repetition-detector"

const all = new Set(["text", "reasoning", "tool_input"])
const yes = () => true
const args = (str: string, index = 0, id = "A") => ({
  tool_calls: [{ index, id, function: { arguments: str } }]
})
const loop = "Go. Emit. Now. ".repeat(267)

describe("request-local repetition checkpoints", () => {
  it.each(["text", "reasoning"] as const)(
    "fires on the first %s hit, without extra observation",
    async (kind) => {
      for (const unit of [
        "0",
        "label\\n",
        "我需要先更新 checkpoint，然后继续。",
        "SELECT * FROM tbl; ",
        "[]"
      ]) {
        const sample = unit.repeat(4000).slice(0, 4000)
        const check = vi.fn(isCompressible)
        const detector = new RepetitionDetector(all, check)
        expect(detector.observe({ [kind]: sample.slice(0, -1) }, yes)).toBeUndefined()
        expect(check).not.toHaveBeenCalled()
        expect(await detector.observe({ [kind]: sample.slice(-1) }, yes)).toMatchObject({ lane: kind, local: true, tail: sample })
        expect(check).toHaveBeenCalledOnce()
      }
    }
  )

  it.each(["old_string", "new_string", "content", "description", "command"])(
    "uses raw tool input, including %s",
    async (field) => {
      const detector = new RepetitionDetector(all)
      const raw = JSON.stringify({ [field]: loop })
      expect(await detector.observe(args(raw.slice(0, 4000)), yes)).toMatchObject({ lane: "tool_input", local: true })
    }
  )

  it("checks independent lanes, all strides, bounded trimming and one window in flight", async () => {
    let busy = false
    const check = vi.fn(async (window: string) => {
      expect(busy).toBe(false)
      busy = true
      expect(window).toHaveLength(4000)
      await Promise.resolve()
      busy = false
      return false
    })
    const detector = new RepetitionDetector(all, check)
    const stream = "0123456789".repeat(2500)
    for (let i = 0; i < stream.length; i += 1000)
      await detector.observe({ text: stream.slice(i, i + 1000), reasoning: "x" }, yes)
    expect(check).toHaveBeenCalledTimes(1 + Math.floor((stream.length - 4000) / 256))
    check.mock.calls.forEach(([window], i) =>
      expect(window).toBe(stream.slice(i * 256, i * 256 + 4000))
    )
  })

  it("reports the original checkpoint after trimming and ignores trailing data in the delta", async () => {
    const detector = new RepetitionDetector(all, async () => true)
    await detector.observe({ text: "a".repeat(16000) }, yes)
    const hit = await detector.observe({ text: "b".repeat(500) }, yes)
    expect(hit?.observedChars).toBe(4000 + 47 * 256)
  })

  it("honors cancellation and keeps normal data", async () => {
    const signal = AbortSignal.abort()
    expect(await repeatsIncompleteFile(loop, signal)).toBe(false)
    const text = Array.from({ length: 1500 }, (_, i) => String(i * i)).join(",")
    expect(await new RepetitionDetector(all).observe({ text }, yes)).toBeUndefined()
    const check = vi.fn(isCompressible)
    expect(
      new RepetitionDetector(new Set(["text"]), check).observe(args(loop), yes)
    ).toBeUndefined()
    expect(check).not.toHaveBeenCalled()
  })
})
