import { AIMessage, HumanMessage } from "@langchain/core/messages"
import { createMiddleware } from "langchain"
import { extractVisibleText } from "./turn-completion-integrity"
import { botToolControlMessage } from "../bots/tool-feedback"
import { BOT_WORK_RECEIPT, projectPassiveWork, type PassiveWork } from "./bot-passive-work"

/** Supplied only by the local Bot host, never inferred from user text or thread metadata. */
export interface BotTurnContext {
  event: "user_request" | "introduction" | "task_result" | "task_result_review" | "task_execution" | "collaboration"
  text: string
  /** A quoted task or report supplies its own snapshot. null invalidates preceding deltas. */
  passiveWork?: PassiveWork | null
}

const CONTEXT_END = "\n</bot_runtime_context>"

/** Attach once to this new input so checkpoints retain it without changing earlier messages. */
export function prepareBotTurnInput(
  message: HumanMessage | undefined,
  context: BotTurnContext | undefined,
  state?: Record<string, unknown>
) {
  if (!message || !context) return { message }
  const work = context.event === "user_request" ? context.passiveWork : undefined
  const update = work && projectPassiveWork(work, message.id, state)
  // The host's permission to inspect a result is separate from what the user asked for.
  const event = context.event === "task_result_review" ? "task_result" : context.event
  const contextText = `\n\n<bot_runtime_context event="${event}">\n${context.text}${update?.text ?? ""}${CONTEXT_END}`
  const augmented = new HumanMessage({
    ...message,
    content:
      typeof message.content === "string"
        ? message.content + contextText
        : [...message.content, { type: "text", text: contextText }],
    additional_kwargs: {
      ...message.additional_kwargs,
      ...(context.passiveWork === null ? { [BOT_WORK_RECEIPT]: null } : update?.metadata),
      // Existing transcript projection also used by skill and coordinator context.
      cmb_coordinator_augmented_user_message: true,
      cmb_visible_user_message:
        message.additional_kwargs.cmb_visible_user_message ?? message.content
    }
  })
  return {
    message: augmented,
    middleware:
      work && update?.baseId && message.id
        ? createWorkCompactionFallback(message.id, update.baseId, work, update.text)
        : undefined
  }
}

/** Summarization can also cut the base during this very call, after the input was saved.
 * Restore facts on the current model input only, preserving image blocks and the checkpoint. */
function createWorkCompactionFallback(
  id: string,
  baseId: string,
  work: PassiveWork,
  delta: string
) {
  return createMiddleware({
    name: "botWorkCompactionFallback",
    wrapModelCall: (request, handler) => {
      const messages = request.messages
      const index = messages.findLastIndex((m) => m.id === id && HumanMessage.isInstance(m))
      if (index < 0 || messages.findLastIndex((m) => m.id === baseId) >= 0) return handler(request)
      const current = messages[index] as HumanMessage
      const end = delta + CONTEXT_END
      const restore = (text: string) =>
        text.endsWith(end)
          ? text.slice(0, -end.length) + projectPassiveWork(work).text + CONTEXT_END
          : text
      const content =
        typeof current.content === "string"
          ? restore(current.content)
          : current.content.map((block, i, blocks) =>
              i === blocks.length - 1 && block.type === "text" && typeof block.text === "string"
                ? { ...block, text: restore(block.text) }
                : block
            )
      const projected = messages.slice()
      projected[index] = new HumanMessage({ ...current, content })
      return handler({ ...request, messages: projected })
    }
  })
}

export function appendBotTurnContext(
  message: HumanMessage | undefined,
  context: BotTurnContext | undefined
): HumanMessage | undefined {
  return prepareBotTurnInput(message, context).message
}

/** An assistant step is either a tool call or a public answer. Preserve separate reasoning and tool receipts. */
export function withoutBotToolNarration(message: AIMessage): AIMessage {
  if (!message.tool_calls?.length) return message
  const content = typeof message.content === "string" ? "" :
    message.content.filter(block => !extractVisibleText([block]))
  return new AIMessage({ ...message, content })
}

/** Keep schemas stable; automatic result events cannot execute even if a provider ignores none. */
export const BOT_REVIEW_TOOLS = new Set(["bot_work_result_read", "bot_work_result_select_files",
  "bot_work_result_keep_service", "bot_work_result_continue", "bot_work_complete"])

export function createBotResultReportMiddleware(review = false) {
  return createMiddleware({
    name: "botResultReport",
    wrapModelCall: async (request, handler) => {
      const result = await handler(review ? request : { ...request, toolChoice: "none" })
      return AIMessage.isInstance(result) ? withoutBotToolNarration(result) : result
    },
    wrapToolCall: (request, handler) =>
      review && BOT_REVIEW_TOOLS.has(request.toolCall.name) ? handler(request) :
        botToolControlMessage(review ? "result_review_scope" : "result_report_scope", request.toolCall)
  })
}
