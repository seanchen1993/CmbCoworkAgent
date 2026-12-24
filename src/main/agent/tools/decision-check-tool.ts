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
      description: [
        "Use a decision model to evaluate supplied content against explicit criteria.",
        "Prefer a plain string for input. Wrap even one user message in an array.",
        "Use predicate for yes/no probability, choice to select an option, or score to rate against ordered levels.",
        "Check ok before reading answers in question order. On failure, check reason.",
        'Example: {"input":"The order was cancelled.","questions":[{"type":"predicate","instructions":"Was the order cancelled?"}]}'
      ].join("\n"),
      schema: decisionCheckSchema
    }
  )
}
