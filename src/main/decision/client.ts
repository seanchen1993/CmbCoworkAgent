import type { JevConfig } from "./config"

export type JevQuestion = { instructions: string } & (
  | { type: "noul"; criteria?: { true: string; false: string } }
  | { type: "choice"; criteria: Record<string, string> }
  | { type: "score"; criteria: string[] }
)
export type Questions = Record<string, JevQuestion>
type Answer<Q extends JevQuestion> = {
  probabilities?: Record<string, number>
  legend?: string | Record<string, string>
} & (Q extends { type: "choice" }
  ? { choice: keyof Q["criteria"] & string; confidence: number }
  : Q extends { type: "noul" }
    ? { noul: number; confidence?: number }
    : { score: number; confidence: number })

export type Answers<Q extends Questions> = { [K in keyof Q]: Answer<Q[K]> }

type Result<Q extends Questions> = { latencyMs: number } & (
  | { ok: true; answers: Answers<Q>; model?: string; usage?: Record<string, unknown> }
  | { ok: false; reason: string }
)

export function jevEndpoint(baseUrl: string): string {
  const url = baseUrl.trim().replace(/\/+$/, "")
  if (url.endsWith("/systemone")) return url
  return url + (url.endsWith("/v1") ? "/systemone" : "/v1/systemone")
}

// Bound traversal before serializing. Avoid walking entire prompt histories or cyclic objects.
function clipState(state: unknown): unknown {
  let remaining = 12000
  let nodes = 256
  function clip(value: unknown, depth: number): unknown {
    if (--nodes < 0 || remaining <= 0 || depth > 6) return null
    if (typeof value === "string") {
      const part = value.slice(0, remaining)
      remaining -= part.length
      return part
    }
    if (!value || typeof value !== "object") return value
    if (Array.isArray(value)) return value.slice(0, 64).map((item) => clip(item, depth + 1))
    const result: Record<string, unknown> = Object.create(null)
    for (const key in value) {
      if (nodes <= 0 || remaining <= 0) break
      if (!Object.hasOwn(value, key)) continue
      remaining -= key.length
      if (remaining > 0) result[key] = clip((value as Record<string, unknown>)[key], depth + 1)
    }
    return result
  }
  return clip(state, 0)
}

function record(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === "object" && !Array.isArray(value)
}

function probability(value: unknown): boolean {
  return typeof value === "number" && value >= 0 && value <= 1
}

function validAnswer(value: unknown, question: JevQuestion): boolean {
  if (!record(value) || (value.type !== undefined && value.type !== question.type)) return false
  if (
    value.probabilities !== undefined &&
    (!record(value.probabilities) || !Object.values(value.probabilities).every(probability))
  )
    return false
  if (
    value.legend !== undefined &&
    typeof value.legend !== "string" &&
    (!record(value.legend) ||
      !Object.values(value.legend).every((label) => typeof label === "string"))
  )
    return false
  if (question.type === "noul") {
    return (
      probability(value.noul) && (value.confidence === undefined || probability(value.confidence))
    )
  }
  if (!probability(value.confidence)) return false
  return question.type === "choice"
    ? typeof value.choice === "string" && Object.hasOwn(question.criteria, value.choice)
    : Number.isFinite(value.score)
}

export async function askJev<Q extends Questions>(
  config: JevConfig,
  state: unknown,
  questions: Q,
  options: { timeoutMs?: number; signal?: AbortSignal } = {}
): Promise<Result<Q>> {
  const start = Date.now()
  const fail = (reason: string) => ({ ok: false as const, reason, latencyMs: Date.now() - start })
  if (config.mode === "off" || !config.baseUrl || !config.apiKey) return fail("disabled")
  const controller = new AbortController()
  const signal = options.signal
    ? AbortSignal.any([options.signal, controller.signal])
    : controller.signal
  const timer = setTimeout(() => controller.abort(), options.timeoutMs ?? 1500)
  try {
    signal.throwIfAborted()
    const response = await fetch(jevEndpoint(config.baseUrl), {
      method: "POST",
      headers: { Authorization: "Bearer " + config.apiKey, "Content-Type": "application/json" },
      body: JSON.stringify({ model: config.model, state: clipState(state), questions }),
      signal,
      redirect: "error"
    })
    if (!response.ok) return fail("http_" + response.status)
    const body: unknown = await response.json()
    signal.throwIfAborted()
    if (!record(body) || !record(body.answers)) return fail("invalid_response")
    const answers = body.answers
    if (!Object.entries(questions).every(([key, q]) => validAnswer(answers[key], q))) {
      return fail("invalid_answer")
    }
    return {
      ok: true,
      latencyMs: Date.now() - start,
      answers: answers as Answers<Q>,
      model: typeof body.model === "string" ? body.model : undefined,
      usage: record(body.usage) ? body.usage : undefined
    }
  } catch (error) {
    if (signal.aborted) return fail(options.signal?.aborted ? "cancelled" : "timeout")
    return fail(error instanceof SyntaxError ? "invalid_json" : "network_error")
  } finally {
    clearTimeout(timer)
  }
}
