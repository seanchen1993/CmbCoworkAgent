import { tool } from "langchain"
import { z } from "zod"
import { askJev } from "../../decision/client"
import { getJevConfig } from "../../decision/config"
import { recordDecision } from "../../decision/policy"
import { questionsSchema } from "../../decision/questions"

export const decisionCheckSchema = z.strictObject({
  state: z.union([z.string().min(1), z.record(z.string(), z.unknown())]),
  questions: questionsSchema,
  timeoutMs: z.number().int().min(200).max(10000).optional()
})

export function createDecisionCheckTool() {
  return tool(
    async ({ state, questions, timeoutMs }, options) => {
      const config = getJevConfig()
      const { mode } = config
      const disabled = mode === "off" || !config.baseUrl || !config.apiKey
      const result = disabled
        ? { ok: false as const, reason: mode === "off" ? "off" : "unconfigured", latencyMs: 0 }
        : await askJev(config, state, questions, { timeoutMs, signal: options.signal })
      recordDecision(
        { mode, policyId: "decision_check", chars: typeof state === "string" ? state.length : 0 },
        disabled ? "skipped" : result.ok ? "jev" : "fallback",
        {
          verdict: result.ok ? "answered" : "unknown",
          action: "review",
          confidence: null,
          reason: result.ok ? "answered" : result.reason
        },
        result.latencyMs
      )
      return JSON.stringify({
        ok: result.ok,
        mode,
        ...(result.ok ? { answers: result.answers } : { reason: result.reason }),
        latencyMs: result.latencyMs
      })
    },
    {
      name: "decision_check",
      description:
        "Evaluate text or an object with 1–12 named questions. Use noul for yes/no probability, choice for named options, or score for a scale. Returns answers or an unavailable reason.",
      schema: decisionCheckSchema
    }
  )
}
