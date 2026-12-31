import { z } from "zod"
import { DECISION_REVIEW_TIMEOUT_MAX } from "../../shared/decision-model"
import type { DecisionConnection, DecisionTurn } from "./config"
import type { DecisionInput, Questions } from "./questions"

const probability = z.number().min(0).max(1)
const name = z.string().nullable()
const value = z.union([z.string(), z.boolean()])
const answer = z.discriminatedUnion("type", [
  z.object({ name, type: z.literal("refusal") }),
  z.object({ name, type: z.literal("predicate"), probability }),
  z.object({
    name,
    type: z.literal("choice"),
    choice: value,
    confidence: probability,
    probabilities: z.array(z.object({ value, probability }))
  }),
  z.object({
    name,
    type: z.literal("score"),
    score: z.number().nonnegative(),
    confidence: probability,
    probabilities: z.array(z.object({ value: z.number().int(), label: z.string(), probability }))
  })
])
const responseSchema = z.object({
  model: z.string(),
  answers: z.array(answer),
  usage: z.record(z.string(), z.unknown()).optional()
})
export type Answer = z.infer<typeof answer>

function matches(a: Answer, q: Questions[number]): boolean {
  if (a.name !== (q.name ?? null)) return false
  if (a.type === "refusal") return true
  if (a.type === "choice" && q.type === "choice") {
    return (
      q.choices.some((c) => c.value === a.choice) &&
      a.probabilities.length === q.choices.length &&
      a.probabilities.every((p, i) => p.value === q.choices[i].value)
    )
  }
  if (a.type === "score" && q.type === "score") {
    return (
      a.score <= q.levels.length - 1 &&
      a.probabilities.length === q.levels.length &&
      a.probabilities.every((p, i) => p.value === i && p.label === q.levels[i].label)
    )
  }
  return a.type === "predicate" && q.type === "predicate"
}

export async function requestDecision(
  connection: DecisionConnection,
  input: DecisionInput,
  questions: Questions,
  parent?: AbortSignal
) {
  const start = Date.now()
  const fail = (reason: string) => ({ ok: false as const, reason, latencyMs: Date.now() - start })
  const controller = new AbortController()
  const signal = parent ? AbortSignal.any([parent, controller.signal]) : controller.signal
  const timer = setTimeout(() => controller.abort(), connection.timeoutMs)
  try {
    signal.throwIfAborted()
    const body = JSON.stringify({ model: connection.model, input, questions })
    if (
      Buffer.byteLength(body) > 1024 * 1024 ||
      Array.from(JSON.stringify(questions)).length > 128000
    )
      return fail("input_too_large")
    const response = await fetch(connection.baseUrl.replace(/\/+$/, "") + "/decisions", {
      method: "POST",
      headers: { Authorization: "Bearer " + connection.apiKey, "Content-Type": "application/json" },
      body,
      signal,
      redirect: "error"
    })
    signal.throwIfAborted()
    if (!response.ok) return fail("http_" + response.status)
    const parsed = responseSchema.safeParse(await response.json())
    signal.throwIfAborted()
    if (
      !parsed.success ||
      parsed.data.answers.length !== questions.length ||
      !parsed.data.answers.every((item, i) => matches(item, questions[i]))
    )
      return fail("invalid_response")
    return { ok: true as const, ...parsed.data, latencyMs: Date.now() - start }
  } catch (error) {
    if (signal.aborted) return fail(parent?.aborted ? "cancelled" : "timeout")
    return fail(error instanceof SyntaxError ? "invalid_response" : "network_error")
  } finally {
    clearTimeout(timer)
  }
}

// Only one model is active at a time. Do not keep credentials or turns in the cooldown.
let cooldown: { endpoint: string; until: number; signal?: AbortSignal } | undefined
let reviews = 0

function endpoint(connection: DecisionConnection): string {
  return JSON.stringify([connection.baseUrl, connection.model])
}

export function resetReviewCooldown(connection: DecisionConnection): void {
  if (cooldown?.endpoint === endpoint(connection)) cooldown = undefined
}

export function reviewUnavailable(turn: DecisionTurn): string | undefined {
  if (turn.reviewSignal?.aborted) return "expired"
  if (
    cooldown &&
    cooldown.signal === turn.reviewSignal &&
    Date.now() < cooldown.until &&
    cooldown.endpoint === endpoint(turn.connection)
  )
    return "cooldown"
  if (reviews >= 4) return "busy"
  return undefined
}

// Automatic checks share capacity and outages across workers and turns.
// Explicit tool and hook requests retain their own timeout and failure state.
export async function requestReview(
  turn: DecisionTurn,
  input: DecisionInput,
  questions: Questions,
  signal?: AbortSignal
) {
  const reason = reviewUnavailable(turn)
  if (reason) return { ok: false as const, reason, skipped: true, latencyMs: 0 }
  const { connection, reviewSignal } = turn
  reviews++
  try {
    const result = await requestDecision(
      { ...connection, timeoutMs: Math.min(DECISION_REVIEW_TIMEOUT_MAX, connection.timeoutMs) },
      input,
      questions,
      reviewSignal && signal ? AbortSignal.any([signal, reviewSignal]) : reviewSignal ?? signal
    )
    if (
      !result.ok &&
      !reviewSignal?.aborted &&
      result.reason !== "cancelled" &&
      result.reason !== "input_too_large"
    ) {
      cooldown = { endpoint: endpoint(connection), until: Date.now() + 30_000, signal: reviewSignal }
    }
    return result
  } finally {
    reviews--
  }
}

export async function decideForTurn(
  turn: DecisionTurn,
  input: DecisionInput,
  questions: Questions,
  signal?: AbortSignal
) {
  if (turn.failure) return { ok: false as const, reason: turn.failure, skipped: true, latencyMs: 0 }
  const result = await requestDecision(turn.connection, input, questions, signal)
  if (
    !result.ok &&
    /^(http_(401|403|404|429|5\d\d)|timeout|network_error|invalid_response)$/.test(result.reason)
  )
    turn.failure ??= result.reason
  return result
}
