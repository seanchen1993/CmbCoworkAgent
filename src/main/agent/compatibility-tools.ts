import { createMiddleware } from "langchain"
import { AIMessage, HumanMessage, ToolMessage, type BaseMessage } from "@langchain/core/messages"
import { COMPATIBILITY_TOOL_METADATA_KEY } from "./runtime-tool-catalog"

const legacyUpdates = new Set(["bot_work_report_outcome", "bot_work_comment_add"])

/** Project only complete, successful old batches before the current user turn.
 * Leave mixed batches, errors, interrupted calls and the stored graph intact. */
export function projectLegacyWorkUpdates(messages: BaseMessage[]): BaseMessage[] {
  const boundary = messages.findLastIndex(message => HumanMessage.isInstance(message))
  if (boundary < 2) return messages
  let result: BaseMessage[] | undefined
  let start = 0
  for (let i = 0; i < boundary; i++) {
    const msg = messages[i]
    if (!AIMessage.isInstance(msg) || !msg.tool_calls?.length || msg.invalid_tool_calls?.length ||
        (typeof msg.content !== "string" && msg.content.length)) continue
    const calls = msg.tool_calls
    if (i + calls.length >= boundary || !calls.every(c => c.id && legacyUpdates.has(c.name))) continue
    const remaining = new Map(calls.map(c => [c.id, c.name]))
    if (remaining.size !== calls.length) continue
    for (const reply of messages.slice(i + 1, i + 1 + calls.length)) {
      if (!ToolMessage.isInstance(reply) || reply.status === "error" || typeof reply.content !== "string") break
      const name = remaining.get(reply.tool_call_id)
      if (!name || (reply.name && reply.name !== name)) break
      try {
        const receipt = JSON.parse(reply.content)
        if (receipt?.kind !== "bot-work-receipt" || receipt.operation !== name || receipt.receipt?.recorded !== true) break
      } catch { break }
      remaining.delete(reply.tool_call_id)
    }
    if (remaining.size) continue
    result ??= []
    const history = calls.map(({ args }) => ({
      summary: args.summary ?? args.body, requestedStatus: args.status, waitingOn: args.waitingOn,
      evidence: args.evidence, blockedReason: args.blockedReason, actionHint: args.actionHint
    }))
    result.push(...messages.slice(start, i), new AIMessage({
      id: msg.id, content: [msg.content, "Prior task update (history only): " + JSON.stringify(history)].filter(Boolean).join("\n")
    }))
    i += calls.length
    start = i + 1
  }
  return result ? result.concat(messages.slice(start)) : messages
}

/** Called after tool policy filtering. The agent registry still verifies and
 * executes old calls, including their original call IDs and receipt format. */
export function compatibilityToolMiddleware(tools: readonly unknown[]) {
  const hidden = new Set<string>()
  for (const entry of tools) {
    const tool = entry as { name?: string; metadata?: Record<string, unknown> }
    if (tool?.name && tool.metadata?.[COMPATIBILITY_TOOL_METADATA_KEY] === true) hidden.add(tool.name)
  }
  if (!hidden.size) return []
  const projectUpdates = [...legacyUpdates].every(name => hidden.has(name))
  return [createMiddleware({
    name: "compatibilityTools",
    wrapModelCall: (request, handler) => handler({
      ...request,
      messages: projectUpdates ? projectLegacyWorkUpdates(request.messages) : request.messages,
      tools: request.tools.filter(tool => !("name" in tool && typeof tool.name === "string" && hidden.has(tool.name)))
    })
  })]
}
