import { tool } from "langchain"
import { getDecisionTurn } from "../../decision/config"
import { checkDecision } from "../../decision/check"
import { decisionToolSchema } from "../../decision/questions"

export function createDecisionCheckTool() {
  return tool(
    async (input, options) => {
      const result = await checkDecision(getDecisionTurn(), input, "decision_check", options.signal)
      if (result.ok) return JSON.stringify({ ok: true, answers: result.answers })
      return JSON.stringify({
        ok: false,
        reason: result.reason,
        skipped: "skipped" in result ? result.skipped : undefined
      })
    },
    {
      name: "decision_check",
      description: [
        "Use a decision model to evaluate supplied content against explicit criteria.",
        "Prefer a plain string for input. Wrap even one user message in an array.",
        "predicate returns the probability that a statement is true.",
        "choice selects one category. score rates ordered levels using the probability-weighted mean of zero-based level indices.",
        "Both choice and score include confidence and the full probability distribution.",
        "Check ok, then read answers in question order. An answer may be a refusal. On failure, check reason.",
        "Requests over 1 MiB or questions over 128000 serialized characters return input_too_large without truncation.",
        'Example: {"input":"The order was cancelled.","questions":[{"type":"predicate","instructions":"Was the order cancelled?"}]}'
      ].join("\n"),
      schema: decisionToolSchema
    }
  )
}
