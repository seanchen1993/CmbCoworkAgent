import { BotError, isSpaceGroupRequest, type BotTask } from "../../shared/bots/contracts"
import { verifiedBotMessageReply } from "../../shared/bots/message-reply"
import { boundChatImageReceipt } from "../chat-images"
import type { LocalBotHost } from "./host"
import { botBoundImageIds } from "./input-images"

export function isPrivateImageTurn(task: BotTask) {
  return !task.mockSource && !task.threadContext?.groupScopeId && !isSpaceGroupRequest(task) &&
    !task.origin.groupReplySource && !task.origin.appGroupBindingId &&
    (task.origin.kind === "user" || (task.origin.kind === "work" && !!task.workId))
}

function canReadPriorInput(task: BotTask) {
  const origin = task.origin
  return isPrivateImageTurn(task) &&
    (origin.kind === "user" || (origin.kind === "work" && origin.dispatch === "follow_up" && !origin.resumedUserInput)) &&
    !origin.inputFileIds?.length
}

/** Never substitute the latest image for a specific quote, even if that quote is unavailable. */
export function canRequestBotImages(task: BotTask): boolean {
  return canReadPriorInput(task) && !(task.origin.kind === "user" && task.origin.replyTo)
}

export function botImageReference(task: BotTask, body: string) {
  const origin = task.origin
  if (!canReadPriorInput(task) || origin.kind !== "user" || !origin.replyTo || origin.replyTo.sourceThreadId) return
  const quote = verifiedBotMessageReply(body, origin.replyTo)
  return quote?.reply.role === "user" ? { requestId: quote.reply.id } : undefined
}

export function readBotImageReference(host: LocalBotHost, task: BotTask, requestId?: string) {
  const source = host.previousBotImageInput(task.id, requestId)
  if (!source) return
  const receipt = boundChatImageReceipt(task.threadId, source.requestId)
  if (!receipt?.images.length || receipt.source !== "bot") return
  const allowed = botBoundImageIds(source, source.files)
  if (receipt.images.some(image => !allowed.has(image.id)))
    throw new BotError("CONFLICT", "原图的授权已变化，请在当前会话重新添加图片。")
  return { requestId: source.requestId, images: receipt.images }
}
