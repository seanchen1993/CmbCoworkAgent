import { HumanMessage, type BaseMessage } from "@langchain/core/messages"
import { chatImageMarker } from "../../shared/attachment-message-parts"
import { MAX_MODEL_REQUEST_IMAGES } from "../../shared/chat-image-budget"
import type { SubmittedChatImage } from "../../shared/file-attachment"

type DesktopChatImageScope = "desktop" | { source: "desktop"; messageId?: string }
export type ChatImageMessageScope =
  | DesktopChatImageScope
  | { source?: "bot"; messageId?: string; validateAccess?: () => void }

export function isDesktopChatImageScope(
  scope: ChatImageMessageScope | undefined
): scope is DesktopChatImageScope {
  return scope === "desktop" || scope?.source === "desktop"
}

type ImageReceipt = { source?: "bot"; images: SubmittedChatImage[] }

export interface ChatImagePlanEntry {
  index: number
  refs: SubmittedChatImage[]
  required: boolean
  action: "send" | "omit" | "unavailable"
}

/** Plan from trusted receipts only; never read pixels or change checkpoint messages. */
export function planChatImages(
  messages: BaseMessage[],
  scope: ChatImageMessageScope | undefined,
  receiptForMessage: (messageId: string) => ImageReceipt | undefined
): ChatImagePlanEntry[] {
  if (!scope) return []
  const desktop = isDesktopChatImageScope(scope)
  if (!desktop && !scope.messageId) return []
  const expectedSource = desktop ? undefined : "bot"
  const currentId = scope === "desktop" ? undefined : scope.messageId
  const candidates: Array<ChatImagePlanEntry & { exact: boolean }> = []
  for (let index = messages.length - 1; index >= 0; index--) {
    const message = messages[index]
    if (!HumanMessage.isInstance(message)) continue
    if (desktop && message.additional_kwargs.cmb_chat_images_source === "bot") continue
    if (!desktop && message.id !== currentId) continue
    const exact = Boolean(currentId && message.id === currentId)
    const declared = message.additional_kwargs.cmb_chat_images
    const hasDeclaration = Array.isArray(declared) && declared.length > 0
    const text = typeof message.content === "string" ? message.content : message.text
    const hasMarker = text.includes('media="image"')
    if (!exact && !hasDeclaration && !hasMarker) continue
    const receipt = message.id ? receiptForMessage(message.id) : undefined
    const refs = receipt?.source === expectedSource ? [...(receipt?.images ?? [])] : []
    const required = !desktop || scope === "desktop" || exact
    if (!refs.length) {
      if (required && (exact || hasDeclaration)) throw new Error("本会话无法读取该图片，请重新添加")
      candidates.push({ index, refs, required, exact, action: "unavailable" })
      continue
    }
    candidates.push({ index, refs, required, exact, action: "send" })
  }

  // Reserve the explicitly submitted turn before selecting newest historical groups.
  candidates.sort(
    (left, right) => Number(right.exact) - Number(left.exact) || right.index - left.index
  )
  let count = 0
  for (const entry of candidates) {
    if (entry.action !== "send") continue
    if (count + entry.refs.length > MAX_MODEL_REQUEST_IMAGES) {
      if (entry.required && (scope !== "desktop" || entry.refs.length > MAX_MODEL_REQUEST_IMAGES))
        throw new Error("图片数量超限")
      entry.action = "omit"
      // Keep a contiguous newest history window instead of cherry-picking older groups.
      count = MAX_MODEL_REQUEST_IMAGES
      continue
    }
    const message = messages[entry.index]
    const text = typeof message.content === "string" ? message.content : message.text
    if (entry.required && entry.refs.some((ref) => !text.includes(chatImageMarker(ref))))
      throw new Error("图片消息已改变，请重新添加图片")
    count += entry.refs.length
  }
  return candidates.map(({ index, refs, required, action }) => ({ index, refs, required, action }))
}
