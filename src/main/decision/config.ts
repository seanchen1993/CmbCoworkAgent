import type { AnomalyMode, DecisionFeatures } from "../../shared/agent-runtime-limits"
import type { DecisionModel } from "../../shared/decision-model"
import { currentDecisionTurn } from "../agent/agent-run-service"
import { getCurrentHookAgentId } from "../hooks/execution-context"
import { inSubagentSession } from "../services/subagent-session-capture"

export type DecisionConnection = Pick<DecisionModel, "baseUrl" | "model" | "timeoutMs"> & {
  apiKey: string
}

export interface DecisionTurn {
  features: DecisionFeatures
  connection: DecisionConnection
  trace?: { threadId: string; runId: string }
  shadow?: boolean
  featureSignals?: { streamReview?: AbortSignal; turnCompletion?: AbortSignal }
  reviewSignal?: AbortSignal
  failure?: string
}

export function reviewExpired(
  turn: DecisionTurn | undefined,
  feature: "streamReview" | "turnCompletion"
): boolean {
  return !!(turn?.reviewSignal?.aborted || turn?.featureSignals?.[feature]?.aborted)
}

export function reviewMode(
  turn: DecisionTurn | undefined,
  feature: "streamReview" | "turnCompletion"
): AnomalyMode {
  if (!turn?.features[feature]) return "off"
  return turn.shadow ? "shadow" : "active"
}

export function getDecisionTurn(threadId?: string): DecisionTurn | undefined {
  if (getCurrentHookAgentId() || inSubagentSession()) return undefined
  return currentDecisionTurn(threadId)
}
