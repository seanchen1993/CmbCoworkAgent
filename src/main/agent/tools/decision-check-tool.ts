import { tool } from "langchain"
import { getDecisionTurn } from "../../decision/config"
import { checkDecision, decisionCheckSchema } from "../../decision/check"

export function createDecisionCheckTool() {
  return tool(
    async (input, options) =>
      JSON.stringify(
        await checkDecision(getDecisionTurn(), input, "decision_check", options.signal)
      ),
    {
      name: "decision_check",
      description:
        "Evaluate input with 1–400 questions. Use predicate for yes/no probability, choice with choices, or score with ordered levels. Returns answers in order or a failure reason.",
      schema: decisionCheckSchema
    }
  )
}
