import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { choiceAnswer, mockDecisionTurn } from "../decision/test-fixtures"
import { recentDecisions } from "../decision/policy"
import { decideForTurn, requestReview, resetReviewCooldown } from "../decision/client"
import { GarbledDetector } from "./garbled-detector"
import { StreamHealthGuard } from "./stream-health-guard"
import { StreamHealthLog } from "./stream-health-log"
import { ModelRepetitionStream } from "./model-repetition-stream"
import { configureGarbledGuard, configureRepetitionGuard } from "../../shared/agent-runtime-limits"
import type { StreamHealthCounts } from "../../shared/stream-health-metrics"
import { captureStreamChecks, repetitionChannels, RepetitionTurn } from "./repetition-recovery"

const channels = new Set(["text", "reasoning", "tool_input"])
const yes = () => true
const sql = "INSERT INTO table1 (field1) VALUES ('a');\n".repeat(100).slice(0, 4000)
const broken = (n: number) => "�".repeat(n).padEnd(192, "x")
const verdict = (choice: string, confidence = 0.95) =>
  Response.json({
    model: "flash",
    answers: [
      choiceAnswer("health", choice, confidence, [
        "degraded_repetition",
        "garbled_output",
        "valid_repetitive_content"
      ])
    ]
  })

function fixture(
  mode: "active" | "shadow" | "off" = "active",
  onSummary?: (counts: StreamHealthCounts) => void
) {
  const decision = mockDecisionTurn(mode)
  const parent = new AbortController()
  const repetition = new AbortController()
  const garbled = new AbortController()
  const config = new AbortController()
  decision.reviewSignal = config.signal
  const log = new StreamHealthLog({ threadId: "thread", runId: "run" }, mode, undefined, onSummary)
  decision.trace = log.ids
  const checks = { repetition: repetition.signal, garbled: garbled.signal, decision, log }
  const confirm = vi.fn()
  const guard = new StreamHealthGuard(checks, channels, parent.signal, confirm)
  return { guard, confirm, checks, decision, parent, repetition, garbled, config }
}

beforeEach(() => {
  vi.spyOn(console, "info").mockImplementation(() => undefined)
})
afterEach(() => {
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
  vi.useRealTimers()
})

describe("stream checks", () => {
  it("keeps independent garbled windows, counts control characters and clips context", () => {
    const detector = new GarbledDetector(channels)
    for (let i = 0; i < 191; i++) {
      expect(detector.observe({ text: "�", reasoning: "\u0001" })).toBeUndefined()
    }
    expect(detector.observe({ reasoning: "x" })).toMatchObject({ lane: "reasoning", local: true })
    expect(detector.observe({ text: "x" })).toMatchObject({ lane: "text", local: true })
    expect(detector.observe({ text: "\n\r\t".repeat(64) + broken(7) })).toBeUndefined()
    expect(detector.observe({ text: broken(8) })).toMatchObject({ local: false })
    expect(detector.observe({ text: "a".repeat(192 * 15) + broken(32) })?.tail).toHaveLength(2048)
    expect(detector.observe({ tool_calls: [{ function: { arguments: broken(31) } }] }))
      .toMatchObject({ lane: "tool_input", local: false })
  })

  it.each(["off", "active", "shadow"] as const)("keeps both switches independent in %s mode", mode => {
    const decision = mockDecisionTurn(mode)
    try {
      for (const loop of [false, true]) {
        for (const garbled of [false, true]) {
          configureRepetitionGuard(loop)
          configureGarbledGuard(garbled)
          const checks = captureStreamChecks(decision)
          const selected = repetitionChannels("1", checks)
          expect(!!selected).toBe(loop || garbled)
          expect(!!checks.decision).toBe(mode !== "off")
          if (!selected) continue
          const turn = new RepetitionTurn(selected, checks)
          expect(!!turn.results).toBe(loop)
          expect(selected.has("batch")).toBe(loop)
          configureRepetitionGuard(false)
          configureRepetitionGuard(true)
          expect(turn.loopEnabled).toBe(false)
          expect(turn.enabled).toBe(garbled)
          configureGarbledGuard(false)
          configureGarbledGuard(true)
          expect(turn.enabled).toBe(false)
        }
      }
    } finally {
      configureRepetitionGuard(true)
      configureGarbledGuard(false)
    }
  })

  it("reviews both detectors independently of turn completion and preserves local checks", async () => {
    const send = vi.fn(async () => verdict("valid_repetitive_content"))
    vi.stubGlobal("fetch", send)
    for (const text of [sql, broken(32)]) {
      const { decision, guard } = fixture()
      decision.features.turnCompletion = false
      expect(await guard.observe({ text }, yes)).toBeUndefined()
      await new Promise((resolve) => setImmediate(resolve))
      const local = fixture()
      local.decision.features.streamReview = false
      expect(await local.guard.observe({ text }, yes)).toBe(text === sql ? "repetition" : "garbled")
    }
    expect(send).toHaveBeenCalledTimes(2)
  })

  it.each([
    ["active", 0.85, true], ["active", 0.84, false], ["shadow", 1, false]
  ] as const)("respects %s and confidence %s", async (mode, confidence, enforced) => {
    const { guard, confirm } = fixture(mode)
    vi.stubGlobal("fetch", async () => verdict("garbled_output", confidence))
    expect(guard.observe({ text: broken(8) }, yes)).toBeUndefined()
    await vi.waitFor(() => expect(recentDecisions().at(-1)?.confidence).toBe(confidence))
    expect(!!confirm.mock.calls.length).toBe(enforced)
  })

  it.each(["same frame", "different lanes", "shadow"] as const)(
    "does not bypass a pending review on a different hit (%s)",
    async (scenario) => {
      const shadow = scenario === "shadow"
      const { guard, confirm } = fixture(shadow ? "shadow" : "active")
      let release!: (response: Response) => void
      const first = new Promise<Response>((resolve) => {
        release = resolve
      })
      const send = vi
        .fn<typeof fetch>()
        .mockReturnValueOnce(first)
        .mockResolvedValueOnce(verdict("degraded_repetition"))
      vi.stubGlobal("fetch", send)
      if (scenario === "different lanes") await guard.observe({ reasoning: sql }, yes)
      const text = scenario === "different lanes" ? sql : broken(8) + sql
      const result = await guard.observe({ text }, yes)
      release(verdict("valid_repetitive_content"))
      await new Promise((resolve) => setImmediate(resolve))
      expect(result).toBe(shadow ? "repetition" : undefined)
      expect(send).toHaveBeenCalledOnce()
      expect(confirm).not.toHaveBeenCalled()
      if (!shadow) {
        await guard.observe({ text: "a".repeat(256) }, yes)
        await vi.waitFor(() => expect(confirm).toHaveBeenCalledExactlyOnceWith("repetition", "model"))
        expect(send).toHaveBeenCalledTimes(2)
      }
    }
  )

  it("skips only released checkpoints when a delta crosses the cooldown boundary", async () => {
    const check = vi.spyOn(await import("./repetition-detector"), "isCompressible")
    const { guard } = fixture()
    vi.stubGlobal("fetch", async () => verdict("valid_repetitive_content"))
    await guard.observe({ text: sql }, yes)
    await new Promise((resolve) => setImmediate(resolve))
    check.mockClear()
    await guard.observe({ text: "a".repeat(1100) }, yes)
    await new Promise((resolve) => setImmediate(resolve))
    expect(check).toHaveBeenCalledOnce()
    expect(check.mock.calls[0][0]).toBe(sql.slice(1024) + "a".repeat(1024))
  })

  it.each(["shadow", "disabled", "other lane"] as const)(
    "keeps local checks outside the active lane cooldown (%s)",
    async (scenario) => {
      const { guard, config } = fixture(scenario === "shadow" ? "shadow" : "active")
      const send = vi.fn(async () => verdict("valid_repetitive_content"))
      vi.stubGlobal("fetch", send)
      await guard.observe({ text: sql }, yes)
      await new Promise((resolve) => setImmediate(resolve))
      if (scenario === "disabled") config.abort()
      if (scenario === "other lane") {
        await guard.observe({ text: "a".repeat(256), reasoning: sql }, yes)
        await new Promise((resolve) => setImmediate(resolve))
        expect(send).toHaveBeenCalledTimes(2)
      } else {
        expect(await guard.observe({ text: "a".repeat(256) }, yes)).toBe("repetition")
        expect(send).toHaveBeenCalledOnce()
      }
    }
  )

  it("rechecks a released lane after 1024, 2048 and 4000 new characters", async () => {
    const { guard, confirm } = fixture()
    const check = vi.spyOn(await import("./repetition-detector"), "isCompressible")
    const send = vi.fn(async () => verdict("valid_repetitive_content"))
    vi.stubGlobal("fetch", send)
    await guard.observe({ text: sql }, yes)
    for (const [i, length] of [1024, 2048, 4096].entries()) {
      await new Promise(resolve => setImmediate(resolve))
      expect(guard.observe({ text: "a".repeat(length - 256) }, yes)).toBeUndefined()
      expect(check).toHaveBeenCalledTimes(i + 1)
      expect(send).toHaveBeenCalledTimes(i + 1)
      if (i === 2) send.mockImplementationOnce(async () => verdict("degraded_repetition"))
      await guard.observe({ text: "a".repeat(256) }, yes)
    }
    await vi.waitFor(() => expect(confirm).toHaveBeenCalledExactlyOnceWith("repetition", "model"))
    expect(send).toHaveBeenCalledTimes(4)
    expect(JSON.stringify(recentDecisions())).not.toContain("INSERT INTO")
  })

  it.each([
    ["active", "valid_repetitive_content", 0.85, undefined],
    ["active", "valid_repetitive_content", 0.84, "repetition"],
    ["active", "degraded_repetition", 0.84, "repetition"],
    ["shadow", "valid_repetitive_content", 1, "repetition"]
  ] as const)(
    "only defers a busy recheck after an explicit approval (%s, %s, %s)",
    async (mode, choice, confidence, expected) => {
      const { guard, decision, confirm } = fixture(mode)
      const busy = Promise.withResolvers<void>()
      const send = vi
        .fn<typeof fetch>(async () => {
          await busy.promise
          return Response.json({ model: "flash", answers: [] })
        })
        .mockResolvedValueOnce(verdict(choice, confidence))
      vi.stubGlobal("fetch", send)
      await guard.observe({ text: sql }, yes)
      await new Promise((resolve) => setImmediate(resolve))
      const slots = Array.from({ length: 4 }, () => requestReview(decision, "input", []))
      try {
        expect(await guard.observe({ text: sql.slice(0, 1024) }, yes)).toBe(expected)
        expect(await guard.observe({ reasoning: sql }, yes)).toBe("repetition")
        expect(guard.observe({ text: broken(32) }, yes)).toBe("garbled")
        expect(send).toHaveBeenCalledTimes(5)
      } finally {
        busy.resolve()
        await Promise.all(slots)
      }
      if (!expected) {
        send.mockResolvedValueOnce(verdict("degraded_repetition"))
        await guard.observe({ text: sql.slice(0, 256) }, yes)
        await vi.waitFor(() => expect(confirm).toHaveBeenCalledExactlyOnceWith("repetition", "model"))
      }
    }
  )

  it("rechecks uncertain repetition after 1024 characters even after several normal SQL windows", async () => {
    const { guard, confirm } = fixture()
    const send = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(verdict("valid_repetitive_content"))
      .mockResolvedValueOnce(verdict("valid_repetitive_content"))
      .mockResolvedValueOnce(verdict("degraded_repetition", 0.7746))
      .mockResolvedValueOnce(verdict("degraded_repetition", 0.8995))
    vi.stubGlobal("fetch", send)
    for (const length of [4000, 1024, 2048]) {
      await guard.observe({ text: sql.slice(0, length) }, yes)
      await new Promise((resolve) => setImmediate(resolve))
    }
    await guard.observe({ text: sql.slice(0, 768) }, yes)
    expect(send).toHaveBeenCalledTimes(3)
    expect(confirm).not.toHaveBeenCalled()
    await guard.observe({ text: sql.slice(0, 256) }, yes)
    await vi.waitFor(() => expect(confirm).toHaveBeenCalledExactlyOnceWith("repetition", "model"))
  })

  it("rechecks uncertain garbling every two windows and restarts normal backoff", async () => {
    const { guard, confirm } = fixture()
    const send = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(verdict("garbled_output", 0.822))
      .mockResolvedValueOnce(verdict("garbled_output", 0.839))
      .mockImplementation(async () => verdict("valid_repetitive_content"))
    vi.stubGlobal("fetch", send)
    const sample = broken(16)
    for (let i = 1; i <= 11; i++) {
      await guard.observe({ text: sample }, yes)
      await new Promise((resolve) => setImmediate(resolve))
      expect(send).toHaveBeenCalledTimes([1, 3, 5, 11].filter((n) => n <= i).length)
    }
    expect(confirm).not.toHaveBeenCalled()
  })

  it("immediately reviews severe corruption after a mild window, only once per escalation", async () => {
    const { guard, confirm } = fixture()
    const send = vi.fn<typeof fetch>(async () => verdict("valid_repetitive_content"))
    vi.stubGlobal("fetch", send)
    for (const count of [8, 31, 32, 187]) {
      await guard.observe({ text: broken(count) }, yes)
      await new Promise((resolve) => setImmediate(resolve))
    }
    expect(send).toHaveBeenCalledTimes(2)
    const body = JSON.parse(String(send.mock.calls[1][1]?.body))
    expect(body.input[0].content[0].data.tail).toBe(broken(8) + broken(31) + broken(32))
    expect(body.questions[0].instructions).toContain("编码示例")
    expect(confirm).not.toHaveBeenCalled()
  })

  it("does not let a mild approval suppress local fallback on severe corruption", async () => {
    const { guard, confirm } = fixture()
    const send = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(verdict("valid_repetitive_content"))
      .mockResolvedValueOnce(new Response("", { status: 429 }))
    vi.stubGlobal("fetch", send)
    await guard.observe({ text: broken(8) }, yes)
    await new Promise((resolve) => setImmediate(resolve))
    await guard.observe({ text: broken(187) }, yes)
    await vi.waitFor(() => expect(confirm).toHaveBeenCalledExactlyOnceWith("garbled", "local_rule"))
    expect(send).toHaveBeenCalledTimes(2)
  })

  it("prioritizes service failure over busy slots after an approval", async () => {
    const { guard, decision } = fixture()
    const busy = Promise.withResolvers<void>()
    const send = vi
      .fn<typeof fetch>(async () => {
        await busy.promise
        return Response.json({ model: "flash", answers: [] })
      })
      .mockResolvedValueOnce(verdict("valid_repetitive_content"))
      .mockResolvedValueOnce(new Response("", { status: 503 }))
    vi.stubGlobal("fetch", send)
    await guard.observe({ text: sql }, yes)
    await new Promise((resolve) => setImmediate(resolve))
    await requestReview(decision, "input", [])
    const other = { ...decision, reviewSignal: new AbortController().signal }
    const slots = Array.from({ length: 4 }, () => requestReview(other, "input", []))
    try {
      expect(send).toHaveBeenCalledTimes(6)
      expect(await guard.observe({ text: sql.slice(0, 1024) }, yes)).toBe("repetition")
    } finally {
      busy.resolve()
      await Promise.all(slots)
    }
    expect(await guard.observe({ text: sql.slice(0, 256) }, yes)).toBe("repetition")
  })

  it.each(["normal", "stop", "disabled", "mode"] as const)(
    "keeps shadow logging independent of stream completion (%s)",
    async (action) => {
      const { guard, confirm, parent, garbled, config } = fixture("shadow")
      const pending = Promise.withResolvers<Response>()
      const send = vi.fn<typeof fetch>(() => pending.promise)
      vi.stubGlobal("fetch", send)
      expect(guard.observe({ text: broken(8) }, yes)).toBeUndefined()
      guard.close()
      if (action === "stop") parent.abort()
      if (action === "disabled") garbled.abort()
      if (action === "mode") config.abort()
      const aborted = send.mock.calls[0][1]?.signal?.aborted
      pending.resolve(verdict("garbled_output"))
      await new Promise((done) => setImmediate(done))
      expect(aborted).toBe(action !== "normal")
      expect(confirm).not.toHaveBeenCalled()
      expect(recentDecisions().at(-1)).toMatchObject({
        mode: "shadow",
        source: action === "normal" ? "model" : "skipped",
        enforced: false
      })
    }
  )

  it.each(["normal", "stop", "disabled", "mode", "shadow"] as const)(
    "handles pending checks on %s", async action => {
      const { guard, confirm, parent, garbled, config } = fixture(action === "shadow" ? "shadow" : "active")
      let resolve!: (response: Response) => void
      const send = vi.fn<typeof fetch>(() => new Promise<Response>(done => { resolve = done }))
      vi.stubGlobal("fetch", send)
      expect(guard.observe({ text: broken(32) }, yes)).toBe(action === "shadow" ? "garbled" : undefined)
      if (action === "stop") parent.abort()
      else if (action === "disabled") garbled.abort()
      else if (action === "mode") config.abort()
      else guard.close()
      expect(send.mock.calls[0][1]?.signal?.aborted).toBe(action !== "shadow")
      resolve(verdict("garbled_output"))
      await new Promise(done => setImmediate(done))
      expect(confirm).toHaveBeenCalledTimes(action === "mode" ? 1 : 0)
      if (action === "shadow") expect(recentDecisions().at(-1)?.source).toBe("model")
    }
  )

  it("releases the review slot when just one detector is disabled", async () => {
    const { guard, garbled, confirm } = fixture()
    const send = vi.fn<typeof fetch>()
      .mockImplementationOnce((_, init) => new Promise<Response>((_, reject) => {
        init?.signal?.addEventListener("abort", () => reject(new Error("cancelled")))
      }))
      .mockResolvedValueOnce(verdict("degraded_repetition"))
    vi.stubGlobal("fetch", send)
    guard.observe({ text: broken(32) }, yes)
    garbled.abort()
    await guard.observe({ reasoning: sql }, yes)
    await vi.waitFor(() => expect(confirm).toHaveBeenCalledExactlyOnceWith("repetition", "model"))
    expect(send).toHaveBeenCalledTimes(2)
  })

  it("keeps late shadow results in their own turn and never logs normal chunks", async () => {
    const onSummary = vi.fn()
    const { guard, checks } = fixture("shadow", onSummary)
    const { promise, resolve } = Promise.withResolvers<Response>()
    vi.stubGlobal("fetch", () => promise)
    const info = vi.mocked(console.info)
    guard.observe({ text: "x".repeat(192) }, yes)
    expect(info).not.toHaveBeenCalled()
    guard.observe({ text: broken(32) }, yes)
    guard.close()
    checks.log.finish("cancelled")
    const other = new StreamHealthLog({ threadId: "other", runId: "next" }, "off")
    other.finish()
    expect(info.mock.calls.map(([, e]) => e.event)).toEqual(["local_hit", "review_started"])
    expect(onSummary).not.toHaveBeenCalled()
    resolve(verdict("garbled_output"))
    await new Promise((done) => setImmediate(done))
    checks.log.finish()
    const events = info.mock.calls.map(([, e]) => e)
    expect(events.map((e) => e.event)).toEqual([
      "local_hit",
      "review_started",
      "review_result",
      "turn_summary"
    ])
    expect(events[0]).toMatchObject({
      brokenChars: 32,
      localWouldAbort: true,
      windowChars: 192,
      observedChars: 384
    })
    expect(events[2]).toMatchObject({ enforced: false, action: "abort" })
    expect(events[3]).toMatchObject({
      ...checks.log.ids,
      outcome: "cancelled",
      garbledHits: 1,
      discards: 0,
      modelAborts: 1
    })
    expect(JSON.stringify(events)).not.toMatch(/�|private/)
    await new Promise((done) => setImmediate(done))
    expect(onSummary).toHaveBeenCalledExactlyOnceWith({
      garbledHits: 1,
      repetitionHits: 0,
      garbledRetries: 0,
      repetitionRetries: 0,
      modelAllows: 0,
      modelAborts: 1
    })
  })

  it("publishes retries by detector after the turn and isolates reporting failures", async () => {
    const onSummary = vi.fn(() => {
      throw new Error("reporter unavailable")
    })
    const log = new StreamHealthLog({ threadId: "thread", runId: "run" }, "off", undefined, onSummary)
    const clean = new StreamHealthLog({ threadId: "other", runId: "next" }, "off", undefined, onSummary)
    clean.finish()
    log.record("retry", { detector: "garbled" })
    log.record("retry", { detector: "repetition" })
    log.record("retry_exhausted", { detector: "repetition" })
    log.finish()
    log.finish()
    expect(onSummary).not.toHaveBeenCalled()
    await new Promise((done) => setImmediate(done))
    expect(onSummary).toHaveBeenCalledExactlyOnceWith({
      garbledHits: 0,
      repetitionHits: 0,
      garbledRetries: 1,
      repetitionRetries: 1,
      modelAllows: 0,
      modelAborts: 0
    })
  })

  it("falls back to each local threshold across turns without disabling explicit calls", async () => {
    const { decision, checks, guard, confirm, parent } = fixture()
    const send = vi.fn(async () => new Response("", { status: 429 }))
    vi.stubGlobal("fetch", send)
    guard.observe({ text: broken(8) }, yes)
    await new Promise(resolve => setImmediate(resolve))
    expect(confirm).not.toHaveBeenCalled()
    expect(decision.failure).toBeUndefined()
    const next = new StreamHealthGuard({ ...checks, decision: { ...decision } }, channels, parent.signal, confirm)
    expect(next.observe({ text: broken(8) }, yes)).toBeUndefined()
    expect(next.observe({ text: broken(32) }, yes)).toBe("garbled")
    expect(await next.observe({ reasoning: sql }, yes)).toBe("repetition")
    const events = vi.mocked(console.info).mock.calls.map(([, e]) => e)
    const fallbacks = events.filter((e) => e.event === "fallback")
    expect(fallbacks.map((e) => [e.reason, e.action])).toEqual([
      ["http_429", "allow"],
      ["cooldown", "allow"],
      ["cooldown", "abort"],
      ["cooldown", "abort"]
    ])
    const hits = events.filter((e) => e.event === "local_hit")
    expect(hits.map((e) => e.hitCount)).toEqual([1, 2, 3, 4])
    expect(send).toHaveBeenCalledOnce()
    send.mockImplementationOnce(async () => Response.json({ model: "flash", answers: [] }))
    await expect(decideForTurn(decision, "test", [])).resolves.toMatchObject({ ok: true })
    expect(send).toHaveBeenCalledTimes(2)
  })

  it.each([
    [10000, 5000],
    [1500, 1500]
  ])("applies a %i ms timeout as %i ms for automatic checks", async (timeoutMs, expectedMs) => {
    vi.useFakeTimers()
    const { decision, guard, confirm } = fixture()
    decision.connection.timeoutMs = timeoutMs
    const send = vi.fn<typeof fetch>((_, init) => new Promise<Response>((_, reject) =>
      init?.signal?.addEventListener("abort", () => reject(new Error("cancelled")))))
    vi.stubGlobal("fetch", send)
    guard.observe({ text: broken(32) }, yes)
    const ask = () => requestReview({ ...decision }, "input", [])
    const pending = [ask(), ask(), ask()]
    await expect(ask()).resolves.toMatchObject({ reason: "busy" })
    await vi.advanceTimersByTimeAsync(expectedMs - 1)
    expect(confirm).not.toHaveBeenCalled()
    await vi.advanceTimersByTimeAsync(1)
    expect(console.info).toHaveBeenCalledWith(
      "[Decision]",
      expect.objectContaining({
        event: "fallback",
        reason: "timeout",
        action: "abort",
        actionSource: "local_rule"
      })
    )
    await Promise.all(pending)
    expect(confirm).toHaveBeenCalledWith("garbled", "local_rule")
    await expect(ask()).resolves.toMatchObject({ reason: "cooldown" })
    expect(send).toHaveBeenCalledTimes(4)
    resetReviewCooldown(decision.connection)
    send.mockResolvedValueOnce(Response.json({ model: "flash", answers: [] }))
    await expect(ask()).resolves.toMatchObject({ ok: true })
  })

  it.each([
    [{ index: 1 }], [{ index: 0, id: "B" }], [{ index: 0 }, { index: 1 }]
  ])("cancels live checks on a second tool %j", async (...calls) => {
    const { checks, parent } = fixture()
    const send = vi.fn<typeof fetch>(async () => verdict("garbled_output"))
    vi.stubGlobal("fetch", send)
    const attempt = new ModelRepetitionStream({
      channels, checks, signal: parent.signal, active: yes, discard: yes, batch: false, retry: false
    })
    attempt.observeResponse()
    async function* source() {
      for (const delta of [{ tool_calls: [{ index: 0, id: "A" }] }, { tool_calls: calls }, { content: broken(32) }]) {
        const chunk = { choices: [{ delta }] } as never
        attempt.networkEvent(chunk)
        yield chunk
      }
    }
    for await (const chunk of attempt.monitor(source(), () => "")) expect(chunk).toBeDefined()
    expect(send).not.toHaveBeenCalled()
  })
})
