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
        expect(await detector.observe({ [kind]: sample.slice(-1) }, yes)).toBe(kind)
        expect(check).toHaveBeenCalledOnce()
      }
    }
  )

  it.each(["old_string", "new_string", "content", "description", "command"])(
    "uses raw tool input, including %s",
    async (field) => {
      const detector = new RepetitionDetector(all)
      const raw = JSON.stringify({ [field]: loop })
      expect(await detector.observe(args(raw.slice(0, 4000)), yes)).toBe("tool_input")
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

  it("stops all compression at a second tool including a mixed delta", () => {
    for (const frame of [
      args(loop, 1),
      args(loop, 0, "B"),
      { tool_calls: [...args(loop).tool_calls, ...args(loop, 1).tool_calls] }
    ]) {
      const check = vi.fn(isCompressible)
      const detector = new RepetitionDetector(all, check)
      detector.observe(args("x"), yes)
      detector.observe(frame, yes)
      detector.observe({ text: loop }, yes)
      expect(check).not.toHaveBeenCalled()
      expect(detector.stopped).toBe(true)
    }
  })

  it("stops compressing after a hit while draining buffered events", async () => {
    const check = vi.fn(isCompressible)
    const detector = new RepetitionDetector(all, check)
    for (let i = 0; i < 512; i++) await detector.observe({ text: "x".repeat(256) }, yes)
    expect(check).toHaveBeenCalledOnce()
    detector.observe(args("x", 1), yes)
    expect(detector.stopped).toBe(true)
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
