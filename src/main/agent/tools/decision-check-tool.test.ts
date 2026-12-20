import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { recentDecisions } from "../../decision/policy"
import { decisionCheckSchema } from "../../decision/check"
import { isJevConfigured } from "../../decision/config"
import { createDecisionCheckTool } from "./decision-check-tool"

const questions = {
  check: { type: "noul", instructions: "Valid?" },
  category: { type: "choice", instructions: "Classify", criteria: { a: "A", b: "B" } },
  quality: { type: "score", instructions: "Rate", criteria: ["poor", "good"] }
} as const
const input = { state: { text: "secret body" }, questions }
const send = vi.fn()

beforeEach(() => {
  vi.stubEnv("CMB_JEV_MODE", "active")
  vi.stubEnv("CMB_JEV_BASE_URL", "https://test.invalid")
  vi.stubEnv("CMB_JEV_API_KEY", "secret key")
  vi.stubGlobal("fetch", send.mockReset())
})

afterEach(() => {
  vi.unstubAllEnvs()
  vi.unstubAllGlobals()
})

describe("decision_check", () => {
  it("only accepts 1–12 named, typed questions, text/object state and bounded timeout", () => {
    const valid = (fields: object) => decisionCheckSchema.safeParse({ ...input, ...fields }).success
    expect(valid({ state: "text", timeoutMs: 200 })).toBe(true)
    expect(valid({ timeoutMs: 10000 })).toBe(true)
    const many = Object.fromEntries(Array.from({ length: 13 }, (_, i) => [i, questions.check]))
    for (const fields of [
      { state: [] },
      { state: false },
      { questions: {} },
      { questions: many },
      { questions: { a: { type: "choice", instructions: "x", criteria: {} } } },
      { questions: { a: { type: "score", instructions: "x", criteria: [] } } },
      { questions: { a: { type: "noul", instructions: " " } } },
      { questions: { a: { ...questions.check, extra: 1 } } },
      { timeoutMs: 199 },
      { timeoutMs: 10001 },
      { timeoutMs: 201.5 },
      { extra: 1 }
    ])
      expect(valid(fields)).toBe(false)
  })

  it.each(["active", "shadow", "off"])(
    "returns structured answers and safe telemetry in %s",
    async (mode) => {
      vi.stubEnv("CMB_JEV_MODE", mode)
      const answers = {
        check: { noul: 0.9 },
        category: { choice: "a", confidence: 0.8 },
        quality: { score: 1, confidence: 0.9 }
      }
      send.mockResolvedValue(Response.json({ answers }))
      const tool = createDecisionCheckTool()
      expect(tool.name).toBe("decision_check")
      expect(JSON.parse(await tool.invoke(decisionCheckSchema.parse(input)))).toEqual({
        ok: true,
        answers,
        latencyMs: expect.any(Number)
      })
      expect(JSON.parse(send.mock.calls[0][1].body)).toMatchObject(input)
      const event = recentDecisions().at(-1)
      expect(event).toMatchObject({ policyId: "decision_check", source: "jev", mode: "explicit" })
      expect(JSON.stringify(event)).not.toContain("secret")
    }
  )

  it.each(["unconfigured", "timeout"])("degrades on %s", async (reason) => {
    if (reason === "unconfigured") {
      vi.stubEnv("CMB_JEV_API_KEY", "")
      vi.stubEnv("MAIN_VITE_JEV_API_KEY", "")
    }
    send.mockImplementation(
      (_, { signal }) =>
        new Promise((_, reject) => {
          signal.addEventListener("abort", () => reject(signal.reason))
        })
    )
    expect(isJevConfigured()).toBe(reason !== "unconfigured")
    const result = await createDecisionCheckTool().invoke(
      decisionCheckSchema.parse({ ...input, timeoutMs: 200 })
    )
    expect(JSON.parse(result)).toMatchObject({ ok: false, reason })
    expect(send).toHaveBeenCalledTimes(reason === "timeout" ? 1 : 0)
    expect(recentDecisions().at(-1)).toMatchObject({
      reason,
      source: reason === "timeout" ? "fallback" : "skipped"
    })
  })
})
