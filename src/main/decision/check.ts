import { z } from "zod"
import { askJev } from "./client"
import { getJevConnection, isJevConfigured } from "./config"
import { recordDecision } from "./policy"
import { questionsSchema } from "./questions"

export const decisionCheckSchema = z.strictObject({
  state: z.union([z.string().min(1), z.record(z.string(), z.unknown())]),
  questions: questionsSchema,
  timeoutMs: z.number().int().min(200).max(10000).optional()
})

// Explicit calls return all answers. Only host policies apply the anomaly detection mode.
export async function checkDecision(
  { state, questions, timeoutMs }: z.infer<typeof decisionCheckSchema>,
  policyId: string,
  signal?: AbortSignal
) {
  const connection = getJevConnection()
  const configured = isJevConfigured(connection)
  const result = configured
    ? await askJev(connection, state, questions, { timeoutMs, signal })
    : { ok: false as const, reason: "unconfigured", latencyMs: 0 }
  recordDecision(
    {
      mode: "explicit",
      policyId,
      chars: typeof state === "string" ? state.length : JSON.stringify(state).length,
      questionCount: Object.keys(questions).length
    },
    !configured ? "skipped" : result.ok ? "jev" : "fallback",
    {
      verdict: result.ok ? "answered" : "unknown",
      action: "review",
      confidence: null,
      reason: result.ok ? "answered" : result.reason
    },
    result.latencyMs
  )
  return result.ok ? { ok: true, answers: result.answers, latencyMs: result.latencyMs } : result
}
