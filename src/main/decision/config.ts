import type { DecisionFeatures } from "../../shared/agent-runtime-limits"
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
  reviewSignal?: AbortSignal
  failure?: string
}

export function getDecisionTurn(threadId?: string): DecisionTurn | undefined {
  if (getCurrentHookAgentId() || inSubagentSession()) return undefined
  return currentDecisionTurn(threadId)
}
