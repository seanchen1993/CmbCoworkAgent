import { createMiddleware } from "langchain"
import { ToolMessage } from "@langchain/core/messages"
import { BOT_CONTINUATION_KIND } from "../../shared/bots/turn-feedback"
import { isBotCoordinationTool } from "./bot-tool-admission"
import { acceptedBotDispatch } from "./bot-dispatch-feedback"

/** Per physical main-chat turn. Never inherited by a worker or persisted as a user preference. */
export interface ForegroundWorkBudget {
  beforeTool(name: string, args: unknown): string | undefined
  afterTool(name: string, result: unknown, args?: unknown): void
  checkFinal(): string | undefined
  yieldCommand(): void
}

const NOTICE =
  "Foreground execution budget reached. This tool has NOT run. Call bot_work_create or continue the existing task/Feature now. Pass its goal, constraints, workspace and any already verified findings and command receipts. Do not repeat completed actions or restart an accepted command. Call without accompanying text. The host acknowledges the accepted task and ends the turn."

export function createForegroundWorkBudget(options: {
  yieldCommand(): void
  now?: () => number
  maxOperations?: number
  maxDurationMs?: number
}): ForegroundWorkBudget {
  const now = options.now ?? Date.now
  let started: number | undefined
  let operations = 0
  let handoffRequired = false
  let handedOff = false
  return {
    beforeTool(name, args) {
      if (
        name === "request_user_input" || name === "write_todos" ||
        isBotCoordinationTool(name) ||
        name.startsWith("bot_schedule_") ||
        (name === "bot_browser" && (args as { action?: string } | null)?.action === "request_help")
      )
        return
      // A synchronous child/workflow blocks the caller for its entire lifetime.
      // Persistent work is the asynchronous executor available to a main Bot.
      const exhausted =
        name === "task" ||
        name === "workflow" ||
        operations >= (options.maxOperations ?? 4) ||
        (started !== undefined && now() - started >= (options.maxDurationMs ?? 30_000))
      if (handoffRequired || exhausted) {
        if (!handoffRequired) handedOff = false
        handoffRequired = true
        return NOTICE
      }
      started ??= now()
      operations++
      return undefined
    },
    afterTool(name, result, args) {
      if (handoffRequired && acceptedBotDispatch(name, args, result)) handedOff = true
    },
    checkFinal: () => (handoffRequired && !handedOff ? NOTICE : undefined),
    yieldCommand: options.yieldCommand
  }
}

/** Runs before workspace locks and hooks. Rejected operations have no side effects. */
export function createForegroundWorkBudgetMiddleware(budget: ForegroundWorkBudget) {
  return createMiddleware({
    name: "foregroundWorkBudget",
    wrapToolCall: async (request, handler) => {
      const call = request.toolCall
      const notice = budget.beforeTool(call.name, call.args)
      if (notice)
        return new ToolMessage({
          name: call.name,
          tool_call_id: call.id!,
          status: "success",
          content: JSON.stringify({
            kind: BOT_CONTINUATION_KIND, version: 1, reason: "foreground_budget",
            executed: false, instruction: notice
          })
        })
      // Transfer the very same process through the sandbox's durable command
      // lifecycle. This neither kills it nor launches a replacement command.
      const timer =
        call.name === "execute" ? setInterval(() => budget.yieldCommand(), 10_000) : undefined
      try {
        const result = await handler(request)
        budget.afterTool(call.name, result, call.args)
        return result
      } finally {
        clearInterval(timer)
      }
    }
  })
}
