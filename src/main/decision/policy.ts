import { decideForTurn, requestReview, type Answer } from "./client"
import type { Questions } from "./questions"
import type { DecisionTurn } from "./config"

interface Verdict {
  verdict: string
  confidence: number | null
  action: "allow" | "review" | "abort" | "retry" | "stop" | "continue"
  reason: string
}

export interface DecisionObservation extends Verdict {
  timestamp: number
  policyId: string
  mode: DecisionTurn["features"]["mode"] | "explicit"
  source: "local_rule" | "model" | "fallback" | "skipped"
  enforced: boolean
  latencyMs: number
  inputSummary: string
}

const recent: DecisionObservation[] = []
const listeners = new Set<(event: DecisionObservation) => void>()

export function recentDecisions(): readonly DecisionObservation[] {
  return recent.slice()
}

export function observeDecisions(listener: (event: DecisionObservation) => void): () => void {
  listeners.add(listener)
  return () => listeners.delete(listener)
}

// Never log state, credentials, provider errors, tool arguments or assistant text.
interface Context {
  policyId: string
  trace?: DecisionTurn["trace"]
  mode: DecisionTurn["features"]["mode"] | "explicit"
  chars: number
  questionCount?: number
  streamId?: string
  lane?: "text" | "reasoning" | "tool_input"
  detector?: string
}

export function recordDecision(
  context: Context,
  source: DecisionObservation["source"],
  decision: Verdict,
  latencyMs = 0
): DecisionObservation {
  const { policyId, mode, chars, questionCount, streamId, lane, detector } = context
  const event: DecisionObservation = Object.freeze({
    timestamp: Date.now(),
    policyId,
    mode,
    source,
    ...decision,
    latencyMs,
    enforced: mode === "active" && !["allow", "review"].includes(decision.action),
    inputSummary: JSON.stringify({ chars, questionCount, streamId, lane, detector }).slice(0, 160)
  })
  if (recent.length === 200) recent.shift()
  recent.push(event)
  console.info("[Decision]", {
    ...event,
    ...context.trace,
    ...(streamId && { streamId, lane, detector }),
    ...(context.mode !== "explicit" && { event: "review_result" })
  })
  for (const listener of listeners) {
    try {
      listener(event)
    } catch {
      // Observers cannot interrupt a model call.
    }
  }
  return event
}

export async function runDecisionPolicy(
  turn: DecisionTurn,
  input: Omit<Context, "mode">,
  state: Record<string, unknown>,
  questions: Questions,
  decide: (answers: Answer[]) => Verdict | undefined,
  signal?: AbortSignal
): Promise<DecisionObservation> {
  const mode = turn.features.mode
  const context = { trace: turn.trace, ...input, mode }
  const allow = { verdict: "unknown", confidence: null, action: "allow" as const }
  if (mode === "off") return recordDecision(context, "skipped", { ...allow, reason: "off" })
  const request = input.policyId === "stream_health" || input.policyId === "turn_completion"
    ? requestReview
    : decideForTurn
  const result = await request(
    turn,
    [{ role: "user", content: [{ type: "input_json", data: state }] }],
    questions,
    signal
  )
  if (signal?.aborted || turn.reviewSignal?.aborted) {
    return recordDecision(context, "skipped", { ...allow, reason: "expired" }, result.latencyMs)
  }
  if (!result.ok) {
    return recordDecision(
      context,
      "skipped" in result ? "skipped" : "fallback",
      { ...allow, reason: result.reason },
      result.latencyMs
    )
  }
  const verdict = decide(result.answers) ?? { ...allow, reason: "refusal" }
  return recordDecision(context, "model", verdict, result.latencyMs)
}
