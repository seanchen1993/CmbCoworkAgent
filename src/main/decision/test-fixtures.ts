import { vi } from "vitest"
import * as runs from "../agent/agent-run-service"
import type { DecisionTurn } from "./config"
import type { AnomalyMode } from "../../shared/agent-runtime-limits"

export function mockDecisionTurn(mode: AnomalyMode = "active"): DecisionTurn {
  const turn = {
    features: {
      streamReview: mode !== "off",
      turnCompletion: mode !== "off",
      tool: true,
      hooks: true
    },
    shadow: mode === "shadow",
    connection: {
      baseUrl: "https://test.invalid/v1",
      apiKey: "private",
      model: "flash",
      timeoutMs: 5000
    }
  }
  vi.spyOn(runs, "currentDecisionTurn").mockReturnValue(turn)
  return turn
}

export function choiceAnswer(name: string, choice: string, confidence: number, values: string[]) {
  return {
    name,
    type: "choice",
    choice,
    confidence,
    probabilities: values.map((value) => ({ value, probability: value === choice ? 1 : 0 }))
  }
}
