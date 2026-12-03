import type { BaseMessage } from "@langchain/core/messages"

/** The native project transcript is shared in App. A group sees only its own turns. */
export function selectSpaceGroupHistory(
  messages: BaseMessage[], allowedRequests: (ids: string[]) => ReadonlySet<string>
): BaseMessage[] {
  const allowed = allowedRequests(messages.flatMap(message =>
    message.getType() === "human" && message.id ? [message.id] : []))
  let inGroupTurn = false
  return messages.filter(message => {
    if (message.getType() === "human") inGroupTurn = !!message.id && allowed.has(message.id)
    return inGroupTurn && message.getType() !== "system"
  })
}
