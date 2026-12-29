import { z } from "zod"
import { decideForTurn } from "./client"
import type { DecisionTurn } from "./config"
import { recordDecision } from "./policy"
import { inputSchema, questionsSchema } from "./questions"

export const decisionCheckSchema = z.strictObject({
  input: inputSchema,
  questions: questionsSchema
})

export async function checkDecision(
  turn: DecisionTurn | undefined,
  { input, questions }: z.infer<typeof decisionCheckSchema>,
  policyId: string,
  signal?: AbortSignal
) {
  const enabled = policyId === "decision_check" ? turn?.features.tool : turn?.features.hooks
  const result =
    turn && enabled
      ? await decideForTurn(turn, input, questions, signal)
      : {
          ok: false as const,
          reason: turn ? "disabled" : "unconfigured",
          skipped: true,
          latencyMs: 0
        }
  recordDecision(
    {
      mode: "explicit",
      policyId,
      chars: typeof input === "string" ? input.length : JSON.stringify(input).length,
      questionCount: questions.length
    },
    "skipped" in result ? "skipped" : result.ok ? "model" : "fallback",
    {
      verdict: result.ok ? "answered" : "unknown",
      action: "review",
      confidence: null,
      reason: result.ok ? "answered" : result.reason
    },
    result.latencyMs
  )
  return result
}
