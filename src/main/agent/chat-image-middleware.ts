import { HumanMessage, type BaseMessage } from "@langchain/core/messages"
import { createMiddleware } from "langchain"
import { chatImageMarker } from "../../shared/attachment-message-parts"
import { ESTIMATED_TOKENS_PER_CHAT_IMAGE } from "../../shared/chat-image-budget"
import { boundChatImageReceipt, readChatImage } from "../chat-images"
import {
  isDesktopChatImageScope,
  planChatImages,
  type ChatImageMessageScope
} from "./chat-image-plan"

export { isDesktopChatImageScope, type ChatImageMessageScope } from "./chat-image-plan"

export function estimateChatImageTokens(
  threadId: string,
  messages: BaseMessage[],
  scope?: ChatImageMessageScope
): number[] {
  const estimates = messages.map(() => 0)
  const plan = planChatImages(messages, scope, (id) => boundChatImageReceipt(threadId, id))
  for (const entry of plan) {
    if (entry.action !== "send") continue
    const message = messages[entry.index]
    const text = typeof message.content === "string" ? message.content : message.text
    estimates[entry.index] =
      entry.refs.filter((ref) => text.includes(chatImageMarker(ref))).length *
      ESTIMATED_TOKENS_PER_CHAT_IMAGE
  }
  return estimates
}

function unavailableHistory(text: string) {
  const replacement = text.replace(
    /<attachment filename="([^"]*)" media="image" slot="\d+" \/>/g,
    (_marker, filename: string) => filename + "（历史图片不可用）"
  )
  return replacement === text ? text + "\n（历史图片不可用）" : replacement
}

export async function materializeChatImages(
  threadId: string,
  original: BaseMessage[],
  scope?: ChatImageMessageScope
) {
  if (!scope) return original
  const desktop = isDesktopChatImageScope(scope)
  if (!desktop && !scope.messageId) return original
  const messages = [...original]
  const plan = planChatImages(original, scope, (id) => boundChatImageReceipt(threadId, id))
  for (const { index, refs, required, action } of plan) {
    const message = messages[index]
    let text = typeof message.content === "string" ? message.content : message.text
    if (action === "unavailable") {
      messages[index] = new HumanMessage({
        id: message.id,
        content: unavailableHistory(text),
        name: message.name
      })
      continue
    }
    if (!desktop) scope.validateAccess?.()
    if (action === "omit") {
      // Keep the document text and labels when older pixels no longer fit this request.
      for (const ref of refs)
        text = text.replace(
          chatImageMarker(ref),
          () => ref.filename + "（历史图片未随本次请求发送）"
        )
      messages[index] = new HumanMessage({ id: message.id, content: text, name: message.name })
      continue
    }
    const parts: Array<string | Awaited<ReturnType<typeof readChatImage>>> = []
    let imageCount = 0
    const ordered = refs
      .map((ref) => ({ ref, marker: chatImageMarker(ref) }))
      .sort((a, b) => text.indexOf(a.marker) - text.indexOf(b.marker))
    for (const { ref, marker } of ordered) {
      const position = text.indexOf(marker)
      if (position < 0) {
        if (required) throw new Error("图片消息已改变，请重新添加图片")
        parts.push("\n" + ref.filename + "（历史图片标记不可用）\n")
        continue
      }
      const title = text.slice(0, position) + ref.filename
      try {
        const image = await readChatImage(threadId, ref.id)
        parts.push(title, image)
        imageCount++
      } catch (error) {
        if (required) throw new Error("本会话无法读取该图片，请重新添加", { cause: error })
        parts.push(title + "（历史图片不可用）")
      }
      text = text.slice(position + marker.length)
    }
    if (text) parts.push(text)
    if (!desktop) scope.validateAccess?.()
    const content = imageCount
      ? parts.map((part) =>
          typeof part === "string" ? { type: "text" as const, text: part } : part
        )
      : parts.join("")
    messages[index] = new HumanMessage({ id: message.id, content, name: message.name })
  }
  return messages
}

export function createChatImageMiddleware(threadId: string, scope?: ChatImageMessageScope) {
  return createMiddleware({
    name: "chatImageInput",
    wrapModelCall: async (request, handler) =>
      handler({
        ...request,
        messages: await materializeChatImages(threadId, request.messages, scope)
      })
  })
}
