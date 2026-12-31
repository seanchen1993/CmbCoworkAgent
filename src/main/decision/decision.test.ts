import { afterEach, describe, expect, it, vi } from "vitest"
import { decideForTurn, requestDecision } from "./client"
import { checkDecision } from "./check"
import type { DecisionInput, Questions } from "./questions"
import { recentDecisions, runDecisionPolicy } from "./policy"
import { mockDecisionTurn } from "./test-fixtures"

const connection = {
  baseUrl: "https://test.invalid/llm/flash/v1/",
  apiKey: "private",
  model: "flash",
  timeoutMs: 5000
}
const questions: Questions = [{ name: "promise", type: "predicate", instructions: "promise?" }]
const answers = [{ name: "promise", type: "predicate", probability: 0.8 }]
const usage = { input_tokens: 7, output_tokens: 0, total_tokens: 7 }
const success = () => Response.json({ model: "flash", answers, usage })

afterEach(() => {
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
  vi.useRealTimers()
})

describe("Decisions API", () => {
  it("passes JSON without clipping, uses the supplied route and preserves usage", async () => {
    const send = vi.fn(async () => success())
    vi.stubGlobal("fetch", send)
    const input: DecisionInput = [
      { role: "user", content: [{ type: "input_json", data: { text: "x".repeat(30000) } }] }
    ]
    const result = await requestDecision(connection, input, questions)
    expect(send).toHaveBeenCalledWith(
      "https://test.invalid/llm/flash/v1/decisions",
      expect.objectContaining({
        method: "POST",
        headers: { Authorization: "Bearer private", "Content-Type": "application/json" },
        body: JSON.stringify({ model: "flash", input, questions })
      })
    )
    expect(result).toMatchObject({ ok: true, model: "flash", answers, usage })
  })

  it("rejects missing, mismatched or malformed answers and handles refusal", async () => {
    const send = vi.fn()
    vi.stubGlobal("fetch", send)
    for (const invalid of [
      [],
      {},
      [...answers, ...answers],
      [{ ...answers[0], probability: 2 }],
      [{ ...answers[0], name: "different" }],
      [{ ...answers[0], type: "choice" }]
    ]) {
      send.mockResolvedValueOnce(Response.json({ model: "flash", answers: invalid }))
      expect(await requestDecision(connection, "x", questions)).toMatchObject({
        ok: false,
        reason: "invalid_response"
      })
    }
    const refusal = [{ type: "refusal", name: "promise" }]
    send.mockResolvedValueOnce(Response.json({ model: "flash", answers: refusal }))
    expect(await requestDecision(connection, "x", questions)).toMatchObject({
      ok: true,
      answers: refusal
    })
  })

  it.each([401, 403, 404, 429, 503])("shares a %i failure for this turn only", async (status) => {
    const send = vi
      .fn()
      .mockResolvedValueOnce(new Response("", { status }))
      .mockResolvedValueOnce(success())
    vi.stubGlobal("fetch", send)
    const turn = mockDecisionTurn()
    const request = { input: "x", questions }
    expect(await checkDecision(turn, request, "hook.Stop")).toMatchObject({
      reason: "http_" + status
    })
    expect(await checkDecision(turn, request, "decision_check")).toMatchObject({
      skipped: true,
      reason: "http_" + status,
      latencyMs: 0
    })
    expect(
      await runDecisionPolicy(turn, { policyId: "host", chars: 0 }, {}, questions, vi.fn())
    ).toMatchObject({ source: "skipped" })
    expect(send).toHaveBeenCalledOnce()
    expect(await decideForTurn(mockDecisionTurn(), "x", questions)).toMatchObject({ ok: true })
  })

  it("does not suppress the turn after a 400, oversized input or cancellation", async () => {
    const send = vi
      .fn()
      .mockResolvedValueOnce(new Response("", { status: 400 }))
      .mockResolvedValueOnce(success())
    vi.stubGlobal("fetch", send)
    const turn = mockDecisionTurn()
    expect(await decideForTurn(turn, "x", questions)).toMatchObject({ reason: "http_400" })
    expect(await decideForTurn(turn, "x".repeat(1048576), questions)).toMatchObject({
      reason: "input_too_large"
    })
    expect(await decideForTurn(turn, "x", questions, AbortSignal.abort())).toMatchObject({
      reason: "cancelled"
    })
    expect(await decideForTurn(turn, "x", questions)).toMatchObject({ ok: true })
    expect(send).toHaveBeenCalledTimes(2)
  })

  it("uses the model timeout and suppresses subsequent calls", async () => {
    vi.useFakeTimers()
    vi.stubGlobal(
      "fetch",
      (_: string, { signal }: RequestInit) =>
        new Promise((_, reject) => signal?.addEventListener("abort", reject))
    )
    const turn = mockDecisionTurn()
    const result = decideForTurn(turn, "x", questions)
    await vi.advanceTimersByTimeAsync(5000)
    expect(await result).toMatchObject({ reason: "timeout", latencyMs: 5000 })
    expect(turn.failure).toBe("timeout")
  })

  it.each(["streamReview", "turnCompletion"] as const)(
    "cancels only the in-flight %s request",
    async (feature) => {
      const turn = mockDecisionTurn()
      const stop = new AbortController()
      turn.featureSignals = { [feature]: stop.signal }
      const pending = Promise.withResolvers<void>()
      const send = vi.fn<typeof fetch>(async () => {
        await pending.promise
        return success()
      })
      vi.stubGlobal("fetch", send)
      const review = (policyId: string) =>
        runDecisionPolicy(turn, { policyId, chars: 1 }, {}, questions, () => ({
          verdict: "test",
          confidence: 1,
          action: "abort",
          reason: "test"
        }))
      const stream = review("stream_health")
      const completion = review("turn_completion")
      stop.abort()
      pending.resolve()
      const results = await Promise.all([stream, completion])
      const index = feature === "streamReview" ? 0 : 1
      expect(send.mock.calls[index][1]?.signal?.aborted).toBe(true)
      expect(send.mock.calls[1 - index][1]?.signal?.aborted).toBe(false)
      expect(results[index]).toMatchObject({ reason: "expired", enforced: false })
      expect(results[1 - index]).toMatchObject({ source: "model", enforced: true })
    }
  )

  it("never logs user input or credentials and only enforces active policies", async () => {
    const log = vi.spyOn(console, "info").mockImplementation(() => undefined)
    const send = vi.fn(async () => success())
    vi.stubGlobal("fetch", send)
    for (const mode of ["off", "shadow", "active"] as const) {
      const event = await runDecisionPolicy(
        mockDecisionTurn(mode),
        { policyId: "test", chars: 7 },
        { body: "user-text" },
        questions,
        () => ({ verdict: "yes", confidence: 0.8, action: "continue", reason: "threshold" })
      )
      expect(event.enforced).toBe(mode === "active")
      expect(recentDecisions().at(-1)).toEqual(event)
    }
    expect(send).toHaveBeenCalledTimes(2)
    expect(JSON.stringify(log.mock.calls)).not.toMatch(/user-text|private/)
  })
})
