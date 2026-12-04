import { BotError, isSpaceGroupRequest, type BotTask } from "../../shared/bots/contracts"
import { verifiedBotMessageReply } from "../../shared/bots/message-reply"
import { boundChatImageReceipt } from "../chat-images"
import type { LocalBotHost } from "./host"
import { botBoundImageIds } from "./input-images"
import { skipsImageInput, workRoutingMessage } from "./work-input"

// Wording can request a lookup, but only the original scoped receipts can grant pixels.
const previousImage = /(?:刚才|之前|前面|前一|上[一面次]|先前|刚发|这张|那张|刚上传)[^，。；！？,;!?\n]{0,12}(?:图|照片|相片)|\b(?:this|that|previous|last|earlier|above|attached)\s+(?:\w+\s+){0,2}(?:images?|screenshots?|photos?|diagrams?|pictures?)\b/iu
const visualDetail = /(?:图|图片|图像|照片)[中上里]|[左右][上下]角.{0,10}(?:什么颜色|什么字|写[的了]|是什么|呢[？?]?)|\b(?:what (?:colou?r|text)|what(?:'s| is))\b.{0,35}\b(?:top|bottom)[ -](?:left|right)\b/iu

export function workImageReference(task: BotTask, body: string) {
  const origin = task.origin
  if (!task.workId || task.mockSource || task.threadContext?.groupScopeId || isSpaceGroupRequest(task) ||
      !(origin.kind === "user" || (origin.kind === "work" && origin.dispatch === "follow_up")) ||
      origin.inputFileIds?.length || (origin.kind === "work" && origin.resumedUserInput)) return
  if (origin.kind === "user" && origin.replyTo?.sourceThreadId) return
  const quote = origin.kind === "user" && verifiedBotMessageReply(body, origin.replyTo)
  const text = quote ? quote.message : origin.kind === "work" ? workRoutingMessage(body, origin.sourceContext?.routingNoteLength) : body
  if (skipsImageInput(text)) return
  const explicit = previousImage.test(text)
  if (quote && quote.reply.role === "user") return { requestId: quote.reply.id, explicit }
  return explicit || visualDetail.test(text) ? { requestId: undefined, explicit } : undefined
}

export function readWorkImageReference(host: LocalBotHost, task: BotTask, requestId?: string) {
  const source = host.previousWorkImageInput(task.id, requestId)
  if (!source) return
  const receipt = boundChatImageReceipt(task.threadId, source.requestId)
  if (!receipt?.images.length || receipt.source !== "bot") return
  const allowed = botBoundImageIds(source, source.files)
  if (receipt.images.some(image => !allowed.has(image.id)))
    throw new BotError("CONFLICT", "原图的授权已变化，请在这项任务里重新添加图片。")
  return { requestId: source.requestId, images: receipt.images }
}
