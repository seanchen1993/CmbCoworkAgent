import { tool } from "langchain"
import { checkDecision, decisionCheckSchema } from "../../decision/check"

export function createDecisionCheckTool() {
  return tool(
    async (input, options) =>
      JSON.stringify(await checkDecision(input, "decision_check", options.signal)),
    {
      name: "decision_check",
      description:
        "Evaluate text or an object with 1–12 named questions. Use noul for yes/no probability, choice for named options, or score for a scale. Returns answers or an unavailable reason.",
      schema: decisionCheckSchema
    }
  )
}
