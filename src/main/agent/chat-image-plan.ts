import { HumanMessage, type BaseMessage } from "@langchain/core/messages"
import { chatImageMarker } from "../../shared/attachment-message-parts"
import type { AttachmentDeliveryScope } from "../../shared/attachment-delivery"
import {
  MAX_MODEL_REQUEST_IMAGE_BYTES,
  resolveImageInputLimits,
  type ImageInputLimits
} from "../../shared/chat-image-budget"
import type { SubmittedChatImage } from "../../shared/file-attachment"

type DesktopChatImageScope = "desktop" | { source: "desktop"; messageId?: string }
export type ChatImageMessageScope =
  | DesktopChatImageScope
  | { source?: "bot"; messageId?: string; validateAccess?: () => void
      viewer?: import("../bots/view-image").BotImageViewer
      submitted?: boolean }

export function isDesktopChatImageScope(
  scope: ChatImageMessageScope | undefined
): scope is DesktopChatImageScope {
  return scope === "desktop" || scope?.source === "desktop"
}

/** A current text attachment grants no pixels. Only desktop turns can reuse earlier receipts. */
export function attachmentRequestImageMode(
  scope: ChatImageMessageScope | undefined,
  delivery?: AttachmentDeliveryScope
) {
  if (delivery?.mode === "text" && delivery.capability === "vision" &&
      delivery.omittedImages === 0 && isDesktopChatImageScope(scope)) return "history"
  return delivery?.mode
}

/** V2 markers are opaque. Only the approved receipt supplies a model-facing label.
 * Older Bot figure labels include an internal input selector after the original ordinal. */
export function chatImageLabel(ref: SubmittedChatImage, desktop: boolean) {
  if (ref.layoutVersion !== 2) return ref.filename
  const botFigure = !desktop && /^(.* · 图 [0-9]+)（[^（）]+）$/s.exec(ref.filename)
  const kind = ref.group || botFigure ? "文档内嵌图" : "独立图片"
  const name = botFigure ? botFigure[1] : ref.filename
  return `\n【直发图片 ${ref.slot + 1} · ${kind} ${JSON.stringify(name)}】\n`
}

// The opaque marker is already in the text estimate. Reserve only extra label characters.
export function chatImageLabelTokens(ref: SubmittedChatImage, desktop: boolean) {
  const extra = chatImageLabel(ref, desktop).length - chatImageMarker(ref).length
  return Math.max(0, Math.ceil(extra / 4))
}

type ImageReceipt = { source?: "bot"; images: SubmittedChatImage[] }

export interface ChatImagePlanEntry {
  index: number
  refs: SubmittedChatImage[]
  required: boolean
  action: "send" | "omit" | "unavailable"
}

export interface ChatImagePlanBudget {
  historyOnly?: boolean
  limits?: ImageInputLimits
  inputBudgetTokens?: number
  textTokens?: number
  requestBytes?: number
  imageSize?: (ref: SubmittedChatImage) => number | undefined
  omitHistoryImages?: boolean
  /** Counting must retain the current group so compaction can reclaim text first. */
  strict?: boolean
}

/** Plan from trusted receipts only; never read pixels or change checkpoint messages. */
export function planChatImages(
  messages: BaseMessage[],
  scope: ChatImageMessageScope | undefined,
  receiptForMessage: (messageId: string) => ImageReceipt | undefined,
  budget: ChatImagePlanBudget = {}
): ChatImagePlanEntry[] {
  if (!scope) return []
  const desktop = isDesktopChatImageScope(scope)
  if (!desktop && !scope.messageId) return []
  const expectedSource = desktop ? undefined : "bot"
  const currentId = scope === "desktop" ? undefined : scope.messageId
  const latestHumanIndex = messages.findLastIndex((message) => HumanMessage.isInstance(message))
  const candidates: Array<ChatImagePlanEntry & { exact: boolean }> = []
  for (let index = messages.length - 1; index >= 0; index--) {
    const message = messages[index]
    if (!HumanMessage.isInstance(message)) continue
    if (desktop && message.additional_kwargs.cmb_chat_images_source === "bot") continue
    if (!desktop && message.id !== currentId) continue
    const exact = Boolean(currentId && message.id === currentId)
    if (exact && budget.historyOnly) continue
    const declared = message.additional_kwargs.cmb_chat_images
    const hasDeclaration = Array.isArray(declared) && declared.length > 0
    const text = typeof message.content === "string" ? message.content : message.text
    const hasMarker = text.includes('media="image"') || text.includes("\uFFF9image:")
    if (!exact && !hasDeclaration && !hasMarker) continue
    const receipt = message.id ? receiptForMessage(message.id) : undefined
    const refs = receipt?.source === expectedSource ? [...(receipt?.images ?? [])] : []
    const required = !desktop || exact || (scope === "desktop" && index === latestHumanIndex)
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
  const limits = resolveImageInputLimits(budget.limits)
  let count = 0
  let imageBytes = 0
  let requestBytes = budget.requestBytes ?? 0
  let tokens = budget.textTokens ?? 0
  let historyFull = budget.omitHistoryImages === true
  for (const entry of candidates) {
    if (entry.action !== "send") continue
    const message = messages[entry.index]
    const text = typeof message.content === "string" ? message.content : message.text
    if (entry.required && entry.refs.some(ref => {
      const marker = chatImageMarker(ref)
      const first = text.indexOf(marker)
      return first < 0 || (ref.layoutVersion === 2 && text.indexOf(marker, first + marker.length) >= 0)
    }))
      throw new Error("图片消息已改变，请重新添加图片")
    // A historical marker removed by a hook cannot consume a pixel budget.
    const selectedRefs = entry.refs.filter((ref) => text.includes(chatImageMarker(ref)))
    const sizes = selectedRefs.map((ref) => budget.imageSize?.(ref))
    const missingSize = budget.imageSize !== undefined && sizes.some((size) => size === undefined)
    if (missingSize) {
      if (entry.required) throw new Error("本会话无法读取该图片，请重新添加")
      entry.action = "unavailable"
      continue
    }
    const bytes = sizes.reduce<number>((sum, size) => sum + (size ?? 0), 0)
    // Includes data URL/block wrappers and base64 expansion, without loading pixels.
    const encodedBytes = sizes.reduce<number>(
      (sum, size, index) => {
        const ref = selectedRefs[index]
        const labelBytes = ref.layoutVersion === 2
          ? Buffer.byteLength(JSON.stringify(chatImageLabel(ref, desktop))) : 0
        return sum + 4 * Math.ceil((size ?? 0) / 3) + 256 + labelBytes
      },
      0
    )
    const imageTokens = selectedRefs.reduce(
      (sum, ref) => sum + limits.estimatedTokensPerImage + chatImageLabelTokens(ref, desktop), 0
    )
    const exceedsCount = count + selectedRefs.length > limits.maxImages
    const exceedsBytes =
      sizes.some((size) => (size ?? 0) > limits.maxImageBytes) ||
      imageBytes + bytes > MAX_MODEL_REQUEST_IMAGE_BYTES ||
      requestBytes + encodedBytes > limits.maxRequestBytes
    const exceedsTokens = tokens + imageTokens > (budget.inputBudgetTokens ?? Infinity)
    if (!entry.required && (historyFull || exceedsCount || exceedsBytes || exceedsTokens)) {
      entry.action = "omit"
      // Keep a contiguous newest history window instead of cherry-picking older groups.
      historyFull = true
      continue
    }
    if (entry.required && budget.strict) {
      if (exceedsCount) throw new Error("当前图片数量超出模型或应用上限，请减少图片后重试")
      if (exceedsBytes) throw new Error("当前图片或请求大小超出模型或应用上限，请减少图片后重试")
      if (exceedsTokens) throw new Error("当前图片轮次超出模型上下文，请减少图片后重试")
    }
    count += selectedRefs.length
    imageBytes += bytes
    requestBytes += encodedBytes
    tokens += imageTokens
  }
  return candidates.map(({ index, refs, required, action }) => ({ index, refs, required, action }))
}
