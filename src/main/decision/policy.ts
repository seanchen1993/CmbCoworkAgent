import { askJev, type Answers, type Questions } from "./client"
import type { JevConfig } from "./config"

interface Verdict {
  verdict: string
  confidence: number | null
  action: "allow" | "review" | "abort" | "retry" | "stop" | "continue"
  reason: string
}

export interface DecisionObservation extends Verdict {
  timestamp: number
  policyId: string
  mode: JevConfig["mode"] | "explicit"
  source: "local_rule" | "jev" | "fallback" | "skipped"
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
  mode: JevConfig["mode"] | "explicit"
  chars: number
  questionCount?: number
  streamId?: string
  lane?: "text" | "reasoning" | "toolArgs"
}

export function recordDecision(
  context: Context,
  source: DecisionObservation["source"],
  decision: Verdict,
  latencyMs = 0
): DecisionObservation {
  const { policyId, mode, chars, questionCount, streamId, lane } = context
  const event: DecisionObservation = Object.freeze({
    timestamp: Date.now(),
    policyId,
    mode,
    source,
    ...decision,
    latencyMs,
    enforced: mode === "active" && !["allow", "review"].includes(decision.action),
    inputSummary: JSON.stringify({ chars, questionCount, streamId, lane }).slice(0, 160)
  })
  if (recent.length === 200) recent.shift()
  recent.push(event)
  console.info("[Decision]", event)
  for (const listener of listeners) {
    try {
      listener(event)
    } catch {
      // Observers cannot interrupt a model call.
    }
  }
  return event
}

export async function runDecisionPolicy<Q extends Questions>(
  config: JevConfig,
  input: Omit<Context, "mode">,
  state: unknown,
  questions: Q,
  decide: (answers: Answers<Q>) => Verdict,
  signal?: AbortSignal
): Promise<DecisionObservation> {
  const context = { ...input, mode: config.mode }
  const allow = { verdict: "unknown", confidence: null, action: "allow" as const }
  if (config.mode === "off" || !config.baseUrl || !config.apiKey) {
    return recordDecision(context, "skipped", {
      ...allow,
      reason: config.mode === "off" ? "off" : "unconfigured"
    })
  }
  const result = await askJev(config, state, questions, { signal })
  if (signal?.aborted) {
    return recordDecision(context, "skipped", { ...allow, reason: "expired" }, result.latencyMs)
  }
  if (!result.ok) {
    return recordDecision(
      context,
      "fallback",
      { ...allow, reason: result.reason },
      result.latencyMs
    )
  }
  return recordDecision(context, "jev", decide(result.answers), result.latencyMs)
}
