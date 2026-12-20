import { afterEach, describe, expect, it, vi } from "vitest"
import { configureJevDecisionMode } from "../../shared/agent-runtime-limits"
import { askJev, jevEndpoint, type Questions } from "./client"
import { getJevConfig, type JevConfig } from "./config"
import { observeDecisions, recentDecisions, runDecisionPolicy } from "./policy"

const config: JevConfig = {
  mode: "active",
  baseUrl: "https://test.invalid",
  apiKey: "private-key",
  model: "jev"
}
const questions = {
  intent: { type: "choice", instructions: "intent?", criteria: { stop: "stop", go: "continue" } },
  promise: { type: "noul", instructions: "promise?", criteria: { true: "yes", false: "no" } },
  scale: { type: "score", instructions: "score?", criteria: ["bad", "good"] }
} as const satisfies Questions
const answers = {
  intent: { choice: "go", confidence: 0.94, probabilities: { go: 0.99, stop: 0.01 } },
  promise: { noul: 0.8 },
  scale: { score: 0.75, confidence: 0.95, legend: { "0": "bad", "1": "good" } }
}

afterEach(() => {
  vi.unstubAllEnvs()
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
  vi.useRealTimers()
  configureJevDecisionMode(undefined)
})

describe("System One", () => {
  it("resolves runtime overrides and ignores invalid modes", () => {
    vi.stubEnv("MAIN_VITE_JEV_BASE_URL", "https://main")
    vi.stubEnv("CMB_JEV_BASE_URL", "https://runtime")
    vi.stubEnv("CMB_JEV_MODE", "invalid")
    vi.stubEnv("CMB_JEV_API_KEY", "key")
    vi.stubEnv("MAIN_VITE_JEV_MODEL", "main")
    vi.stubEnv("CMB_JEV_MODEL", "runtime")
    configureJevDecisionMode("shadow")
    expect(getJevConfig()).toEqual({
      mode: "shadow",
      apiKey: "key",
      model: "runtime",
      baseUrl: "https://runtime"
    })
    vi.stubEnv("CMB_JEV_MODE", "off")
    expect(getJevConfig().mode).toBe("off")
  })

  it.each(["", "/", "/v1///", "/v1/systemone/"])("normalizes %s", (suffix) => {
    expect(jevEndpoint(config.baseUrl + suffix)).toBe(config.baseUrl + "/v1/systemone")
    expect(jevEndpoint(config.baseUrl + "/systemone/")).toBe(config.baseUrl + "/systemone")
  })

  it("bounds state and preserves all typed answers", async () => {
    const send = vi
      .fn()
      .mockResolvedValue(Response.json({ answers, model: "jev", usage: { input_tokens: 7 } }))
    vi.stubGlobal("fetch", send)
    const result = await askJev(
      config,
      { text: "x".repeat(100000), more: { nested: "y" } },
      questions
    )
    expect(result).toMatchObject({ ok: true, model: "jev", answers, usage: { input_tokens: 7 } })
    const [, init] = send.mock.calls[0]
    expect(init).toMatchObject({
      method: "POST",
      headers: {
        Authorization: "Bearer private-key",
        "Content-Type": "application/json"
      }
    })
    expect(JSON.parse(init.body)).toEqual({
      model: "jev",
      questions,
      state: { text: "x".repeat(11996) }
    })
  })

  it("accepts a string score legend but rejects non-string labels", async () => {
    const response = (legend: unknown) =>
      Response.json({ answers: { scale: { ...answers.scale, legend } } })
    vi.stubGlobal(
      "fetch",
      vi
        .fn()
        .mockResolvedValueOnce(response("good"))
        .mockResolvedValueOnce(response({ "0": 1 }))
    )
    const score = { scale: questions.scale }
    expect(await askJev(config, {}, score)).toMatchObject({
      ok: true,
      answers: { scale: { legend: "good" } }
    })
    expect(await askJev(config, {}, score)).toMatchObject({ ok: false, reason: "invalid_answer" })
  })

  it("falls back on HTTP, network, JSON and schema failures", async () => {
    vi.stubGlobal(
      "fetch",
      vi
        .fn()
        .mockResolvedValueOnce(new Response("", { status: 503 }))
        .mockRejectedValueOnce(new Error("private-key"))
        .mockResolvedValueOnce(new Response("{"))
        .mockResolvedValueOnce(Response.json({ answers: {} }))
        .mockResolvedValueOnce(
          Response.json({ answers: { ...answers, intent: { choice: "bogus", confidence: 1 } } })
        )
    )
    for (const reason of [
      "http_503",
      "network_error",
      "invalid_json",
      "invalid_answer",
      "invalid_answer"
    ]) {
      expect(await askJev(config, {}, questions)).toMatchObject({ ok: false, reason })
    }
  })

  it("times out during a request and respects caller cancellation", async () => {
    vi.useFakeTimers()
    vi.stubGlobal(
      "fetch",
      (_: string, { signal }: RequestInit) =>
        new Promise((_, reject) => signal?.addEventListener("abort", reject))
    )
    const result = askJev(config, {}, questions, { timeoutMs: 40 })
    await vi.advanceTimersByTimeAsync(40)
    expect(await result).toMatchObject({ ok: false, reason: "timeout", latencyMs: 40 })
    const controller = new AbortController()
    const pending = askJev(config, {}, questions, { signal: controller.signal })
    controller.abort()
    expect(await pending).toMatchObject({ ok: false, reason: "cancelled" })
  })

  it("skips the network without both credentials and endpoint", async () => {
    const send = vi.fn()
    vi.stubGlobal("fetch", send)
    for (const missing of [{ apiKey: "" }, { baseUrl: "" }]) {
      expect(await askJev({ ...config, ...missing }, {}, questions)).toMatchObject({
        ok: false,
        reason: "disabled"
      })
    }
    expect(send).not.toHaveBeenCalled()
  })

  it("enforces only in active mode and never records raw input or credentials", async () => {
    const log = vi.spyOn(console, "info").mockImplementation(() => undefined)
    const send = vi.fn(async () => Response.json({ answers }))
    vi.stubGlobal("fetch", send)
    const listener = vi.fn()
    const unsubscribe = observeDecisions(listener)
    try {
      for (const mode of ["off", "shadow", "active"] as const) {
        const event = await runDecisionPolicy(
          { ...config, mode },
          { policyId: "test", chars: 7 },
          { token: "secret-token", body: "user-text" },
          questions,
          ({ intent }) => ({
            verdict: intent.choice,
            confidence: intent.confidence,
            action: "continue",
            reason: "threshold"
          })
        )
        expect(event.enforced).toBe(mode === "active")
        expect(recentDecisions().at(-1)).toEqual(event)
      }
      expect(send).toHaveBeenCalledTimes(2)
      expect(listener).toHaveBeenCalledTimes(3)
      expect(JSON.stringify(log.mock.calls)).not.toMatch(/secret-token|user-text|private-key/)
    } finally {
      unsubscribe()
    }
  })
})
