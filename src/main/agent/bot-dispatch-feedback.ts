import { AIMessage, ToolMessage, type BaseMessage } from "@langchain/core/messages"
import { createMiddleware } from "langchain"
import { randomUUID } from "node:crypto"
import type { BotDispatchFeedback } from "../../shared/bots/turn-feedback"
import { currentBotReplyState } from "./opening-reply-reminder"
import { BOT_SKILL_DISPATCH_TOOL } from "./bot-skill-dispatch"
import { isSavedBotSkillSchedule } from "../../shared/bots/skill-selection"

const record = (value: unknown): value is Record<string, unknown> =>
  !!value && typeof value === "object" && !Array.isArray(value)
const nonempty = (value: unknown): value is string => typeof value === "string" && !!value.trim()

function readDispatchReceipt(name: string, result: unknown): Record<string, unknown> | undefined {
  const message = record(result) ? result : undefined
  if (message?.status === "error" || message?.is_error) return
  const raw = typeof result === "string" ? result : message?.content
  if (typeof raw !== "string") return
  let content = raw
  const metadata = ToolMessage.isInstance(result) ? result.metadata : undefined
  const dispatch = metadata?.botDispatch
  if (record(dispatch)) {
    if (dispatch.name !== name || (message?.name && message.name !== name) ||
        dispatch.callId !== message?.tool_call_id ||
        !nonempty(dispatch.callId) || !nonempty(metadata?.hookFeedback)) return
    // Only remove the exact suffix attached by PostToolUse for this call. Never
    // treat a JSON prefix, a tool's own prose or the feedback itself as a receipt.
    const suffix = `\n\n${metadata.hookFeedback}`
    if (!content.endsWith(suffix)) return
    content = content.slice(0, -suffix.length)
  }
  try {
    const value = JSON.parse(content)
    if (value?.kind === "bot-work-receipt" && value.operation === name && record(value.receipt))
      return value.receipt
  } catch {
    /* Not a native successful receipt. */
  }
  return undefined
}

/** Invalid optional display text never invalidates an otherwise accepted task. */
function shortHandoffText(value: unknown, limit: number): string | undefined {
  if (typeof value !== "string") return
  const text = value.trim()
  if (text && text.length <= limit && !/[\r\n\u2028\u2029]|\b(?:finishTurn|remainingRequest|bot_[a-z]\w*)\b/iu.test(text)) return text
  return undefined
}

type HandoffKind = "new" | "continue" | "scheduled"

/** Presentation never chooses the actual destination, status or next run time. */
function acceptedConfirmation(
  call: NonNullable<AIMessage["tool_calls"]>[number],
  result: ToolMessage,
  english: boolean
): string {
  const receipt = readDispatchReceipt(call.name, result)!
  const schedule = isSavedBotSkillSchedule(receipt.schedule) ? receipt.schedule : undefined
  const origin = record(receipt.task) && record(receipt.task.origin) ? receipt.task.origin : undefined
  let kind: HandoffKind | undefined
  if (schedule) kind = "scheduled"
  else if (call.name === "bot_work_send" || origin?.dispatch === "follow_up" ||
      (call.name === "bot_feature_update" && (receipt.action === "send" || receipt.sessionMode === "existing"))) kind = "continue"
  else if (call.name === "bot_work_create" || origin?.dispatch === "create" ||
      (call.name === "bot_feature_update" && receipt.sessionMode === "new")) kind = "new"

  let next = schedule?.nextRunAt
  if (schedule) {
    try {
      next = new Date(schedule.nextRunAt).toLocaleString(english ? "en-US" : "zh-CN", {
        timeZone: schedule.timezone, month: "numeric", day: "numeric", hour: "2-digit", minute: "2-digit", hour12: false
      })
    } catch { /* Use the host's ISO time if the local runtime does not recognize its timezone. */ }
  }
  const draft = call.args.confirmation
  if (kind && record(draft) && draft.kind === kind) {
    const text = shortHandoffText(draft.text, 160)
    // A stale client or model can propose a receipt for a different operation, leak controls,
    // or claim a later lifecycle state. Fall back to the native facts for the whole sentence.
    if (text && !/[<>]|https?:\/\/|(?:前台预算|后台代理|执行预算|工具调用|已(?:经)?(?:完成|生成|发出|交付|发送|在运行|开始执行)|正在运行)|\b(?:foreground budget|tool call|already (?:running|finished|sent)|has (?:finished|completed)|I(?:'ve| have) (?:finished|sent|completed))\b/iu.test(text) &&
        !/[。！？!?]\s*\S/u.test(text) && !/\.\s+[\p{Lu}]/u.test(text) &&
        (next ? text.split("{nextRun}").length === 2 : !text.includes("{nextRun}"))) {
      return next ? text.replace("{nextRun}", next) : text
    }
  }
  if (schedule) return english ? `Scheduled “${schedule.name}”. Next run: ${next}.` :
    `已安排「${schedule.name}」，下次执行时间是 ${next}。`
  if (call.name === "bot_feature_update") {
    const feature = english ? `“${receipt.slug}”` : `「${receipt.slug}」`
    if (receipt.action === "send") return english ? `Passed the update to ${feature}.` : `已将补充要求交给${feature}的当前会话。`
    if (receipt.sessionMode === "existing") return english
      ? `Resumed management of ${feature} in the selected session.` : `已在所选会话中继续托管${feature}。`
    if (receipt.sessionMode === "new") return english
      ? `Started management of ${feature} in a new session.` : `已在新会话中开启${feature}的托管。`
    return english ? `Accepted the request to manage ${feature}.` : `已接受${feature}的托管请求。`
  }
  const subject = record(receipt.work) ? shortHandoffText(receipt.work.title, 64) : undefined
  if (kind === "continue") return english
    ? "I'll update the original task and send the result here."
    : subject ? `我会接着处理原任务「${subject}」，结果发回这里。` : "我会在原任务中继续处理，结果发回这里。"
  if (subject) return english ? `I'll take care of “${subject}” and send the result here.` : `我来处理「${subject}」，结果发回这里。`
  return english ? "I'll take care of this and send the result here." : "我来处理这件事，结果发回这里。"
}

/** Native receipts only. A reopened business task or a starting/failed Feature is not accepted execution. */
export function acceptedBotDispatch(name: string, args: unknown, result: unknown): boolean {
  const receipt = readDispatchReceipt(name, result)
  if (!receipt) return false
  try {
    const acceptedTask = (task: unknown) =>
      record(task) &&
      nonempty(task.id) &&
      nonempty(task.workId) &&
      nonempty(task.threadId) &&
      typeof task.state === "string" &&
      ["queued", "running", "waiting_user", "completed"].includes(task.state)
    if (name === BOT_SKILL_DISPATCH_TOOL && record(args) && args.schedule)
      return isSavedBotSkillSchedule(receipt.schedule, args.workId)
    if (name === "bot_work_create" || name === BOT_SKILL_DISPATCH_TOOL)
      return (
        acceptedTask(receipt.task) &&
        record(receipt.task) &&
        record(receipt.work) &&
        nonempty(receipt.work.id) &&
        !(name === BOT_SKILL_DISPATCH_TOOL && record(args) && args.workId && args.workId !== receipt.work.id) &&
        receipt.task.workId === receipt.work.id &&
        receipt.task.threadId === receipt.work.threadId &&
        receipt.task.botId === receipt.work.botId
      )
    if (name === "bot_work_send")
      return acceptedTask(receipt) && record(args) && receipt.workId === args.workId
    if (
      name === "bot_feature_update" &&
      record(args) &&
      receipt.action === args.action && receipt.accepted === true && !receipt.error
    ) {
      return args.action === "start" ||
        (args.action === "send" && ["queued", "injected"].includes(String(receipt.deliveryState)))
    }
  } catch {
    /* Not a native successful receipt. */
  }
  return false
}

/** The assigned reply already returns to its source. Only a distinct, user-authored
 * instruction can keep the foreground turn open after native acceptance. */
export function hasOutstandingBotRequest(args: Record<string, unknown>, userText: string): boolean {
  if (args.finishTurn === false) return true // Historical in-flight tool calls.
  // Feedback sees the original tool arguments, including the old string form.
  const remaining = args.remainingRequest
  if (record(remaining) && remaining.kind !== "answer" && remaining.kind !== "other_destination") return false
  const instruction = record(remaining) ? remaining.quote : remaining
  if (!nonempty(instruction)) return false
  const normalize = (text: string) => text.normalize("NFKC").replace(/\s+/gu, " ").trim().toLowerCase()
  const quote = normalize(instruction).replace(/^[“「"]|[”」"]$/gu, "")
  const source = normalize(userText)
  // The caller identifies what remains. A quotation only grounds it in the
  // current request and never grants an action or a destination.
  return quote.length > 0 && source !== quote && source.includes(quote)
}

/** Bounded by the latest visible request; a new steer or internal result always needs a fresh model turn. */
export function botDispatchFeedback(
  messages: readonly BaseMessage[]
): BotDispatchFeedback | undefined {
  let callIndex = messages.length - 1
  const results = new Map<string, ToolMessage>()
  while (callIndex >= 0 && ToolMessage.isInstance(messages[callIndex])) {
    const message = messages[callIndex] as ToolMessage
    const dispatch = message.metadata?.botDispatch
    if (record(dispatch) && dispatch.review === true) return
    if (results.has(message.tool_call_id)) return undefined
    results.set(message.tool_call_id, message)
    callIndex--
  }
  const assistant = messages[callIndex]
  if (!AIMessage.isInstance(assistant) || !assistant.tool_calls?.length) return
  const calls = assistant.tool_calls
  // A verified dispatch is terminal unless the caller still owes another step.
  if (results.size !== calls.length) return
  if (
    !calls.every(
      (call) => call.id && acceptedBotDispatch(call.name, call.args, results.get(call.id))
    )
  )
    return
  // Queued input can still be discarded. Let the model report that distinction.
  if (calls.some(call => call.name === "bot_feature_update" &&
    readDispatchReceipt(call.name, results.get(call.id!))?.deliveryState === "queued")) return
  const state = currentBotReplyState(messages)
  if (!state?.requestMessageId || state.internalInput) return undefined
  if (calls.some(call => hasOutstandingBotRequest(call.args, state.requestText))) return
  const first = calls[0]
  const english = first.args.confirmation?.language === "en"
  const acknowledgement = state.opening || (calls.length === 1
    ? acceptedConfirmation(first, results.get(first.id!)!, english)
    : english ? `I'll take care of these ${calls.length} items and send the results here.` : `这 ${calls.length} 项工作我接下了，结果会发到这里。`)
  const finding = state.hasEvidence ? calls.map(call => shortHandoffText(call.args.finding, 120)).find(Boolean) : undefined
  return {
    requestMessageId: state.requestMessageId,
    hadOpening: !!state.opening,
    ...(finding ? { followup: state.opening ? finding : `${finding} ${acknowledgement}` } : {}),
    acknowledgement
  }
}

/** A receipt ends the turn only when the host has no other reply to deliver. */
export type BotDispatchFeedbackHandler = (feedback: BotDispatchFeedback | undefined) => void | "continue" | "end"

/** After the steer queue, before the next model call. No synthetic hidden assistant turn. */
export function createBotDispatchFeedbackMiddleware(onFeedback: BotDispatchFeedbackHandler) {
  return createMiddleware({
    name: "botDispatchFeedback",
    beforeModel: {
      canJumpTo: ["end"],
      hook: (state) => {
        const feedback = botDispatchFeedback(state.messages)
        const action = onFeedback(feedback)
        // Local collaboration changes execution thread without publishing a second acceptance.
        if (action === "end") return { jumpTo: "end" as const }
        if (action === "continue" || !feedback) return undefined
        return {
          ...(!feedback.hadOpening || feedback.followup
            ? {
                messages: [
                  new AIMessage({
                    id: `bot-dispatch-${randomUUID()}`,
                    content: feedback.followup ?? feedback.acknowledgement,
                    response_metadata: { finish_reason: "stop" }
                  })
                ]
              }
            : {}),
          jumpTo: "end" as const
        }
      }
    }
  })
}
