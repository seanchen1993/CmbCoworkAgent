import type { Message, ToolCall, ToolResult } from "@/types"
import type { BotExchange } from "../../../shared/bots/contracts"

/** Display only. Never infer a sender or a clickable exchange from transcript text. */
export function pendingExchangeLabel({ id, content }: Pick<Message, "id" | "content">): string | undefined {
  if (!/^(?:delegate-(?:routine-)?[a-f0-9-]{36}-[a-f0-9]{24}|(?:reply|peer-repair)-[a-f0-9-]{36})$/.test(id)) return
  const text = typeof content === "string" ? content : content.find(part => part.type === "text")?.text
  if (!text?.startsWith("来自 ")) return
  const header = text.split("\n\n", 1)[0]
  if (header.endsWith(" 的协作消息：")) return "收到协作消息"
  return header.endsWith(" 的协作结果：") ? "收到协作回复" : undefined
}

export function exchangeMessages(exchanges: BotExchange[]) {
  return exchanges
    .flatMap(({ taskId, sender, recipient, message, createdAt, reply }) => [
      {
        id: `${taskId}:0`,
        author: sender,
        message,
        at: createdAt
      },
      ...(reply
        ? [
            {
              id: `${taskId}:1`,
              author: recipient,
              message: reply.message,
              fileNames: reply.fileNames?.filter(name => !reply.message.includes(name)),
              at: reply.createdAt
            }
          ]
        : [])
    ])
    .sort((a, b) => a.at - b.at || a.id.localeCompare(b.id))
}

/** The dispatch ID comes from a successful host result, never from model tool arguments. */
export function delegatedTaskReceipt(
  tool: ToolCall,
  result: Pick<ToolResult, "content" | "is_error">
): { taskId: string; botId?: string; botName?: string } | null {
  if (tool.name !== "bot_delegate" || result.is_error) return null
  try {
    let value = result.content
    if (Array.isArray(value)) {
      value = value
        .filter((part) => part?.type === "text" && typeof part.text === "string")
        .map((part) => part.text)
        .join("")
    }
    if (typeof value === "string") value = JSON.parse(value)
    if (!value || typeof value !== "object" || !("taskId" in value)) return null
    const id = value.taskId
    if (typeof id !== "string" || !/^[A-Za-z0-9_-]{1,128}$/.test(id)) return null
    const receipt = value as Record<string, unknown>
    if (receipt.ok === false) return null
    return {
      taskId: id,
      ...(typeof receipt.botId === "string" ? { botId: receipt.botId } : {}),
      ...(typeof receipt.botName === "string" ? { botName: receipt.botName } : {})
    }
  } catch {
    return null
  }
}
