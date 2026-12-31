import { ToolMessage } from "@langchain/core/messages"
import type { ExecuteResponse } from "deepagents"
import { rejectedCommandReceipt } from "../../shared/command-result"

// PostToolUse spreads the response when it adds feedback. This marker survives that
// copy without becoming part of the output, hook JSON or a command's own stdout.
const approvalRejected = Symbol("approvalRejected")

export function rejectedCommand() {
  return {
    output: "Command rejected by user.",
    exitCode: 1,
    truncated: false,
    [approvalRejected]: true
  }
}

export function formatExecuteResponse(
  result: ExecuteResponse,
  agentCallId?: string
): string | ToolMessage {
  const parts = [result.output]
  if (result.exitCode !== null) {
    const status = result.exitCode === 0 ? "succeeded" : "failed"
    parts.push("\n[Command " + status + " with exit code " + result.exitCode + "]")
  }
  if (result.truncated) parts.push("\n[Output was truncated due to size limits]")
  const content = parts.join("")
  if (!agentCallId) return content

  const rejected = approvalRejected in result
  if (!rejected && !rejectedCommandReceipt.test(content)) return content

  // Match the normal LangChain wrapper. The SDK call itself succeeded in returning
  // a receipt. Only annotate genuine denials and failures indistinguishable from one.
  return new ToolMessage({
    name: "execute",
    tool_call_id: agentCallId,
    content,
    status: "success",
    additional_kwargs: { cmb_command_outcome: rejected ? "rejected" : "failed" }
  })
}
