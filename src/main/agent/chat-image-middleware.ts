import { getMessageProviderSourceId, getMessageProviderTupleFromMetadata } from "../../shared/message-role-collision"
import { HumanMessage, type BaseMessage } from "@langchain/core/messages"
import { convertToOpenAITool } from "@langchain/core/utils/function_calling"
import { countTokensApproximately, createMiddleware, SystemMessage } from "langchain"
import type { ProviderInputProjection } from "../bots/provider-input-projection"
import { BOT_ATTACHMENT_INPUT_KEY, BOT_PREPARED_USER_REQUEST_KEY, botAttachmentOrigin } from "./agent-run-service"
import { chatImageMarker } from "../../shared/attachment-message-parts"
import type { SubmittedChatImage } from "../../shared/file-attachment"
import { resolveImageInputLimits, type ImageInputLimits } from "../../shared/chat-image-budget"
import { boundChatImageReceipt, getChatImageSize, getUnconfirmedDesktopAttachmentMessageIds, readChatImage } from "../chat-images"
import {
  chatImageLabel,
  chatImageLabelTokens,
  isDesktopChatImageScope,
  planChatImages,
  type ChatImageMessageScope
} from "./chat-image-plan"

export { isDesktopChatImageScope, type ChatImageMessageScope } from "./chat-image-plan"

export interface ChatImageBudgetOptions {
  /** A new explicit selection invalidates the provenance of all earlier material. */
  selectedTurnId?: string
  textOnly?: boolean
  historyOnly?: boolean
  hasPendingImage?: (messages: BaseMessage[]) => boolean
  desktopHistory?: { currentId?: string }
  botHistory?: {
    currentId?: string
    projections: ProviderInputProjection
  }
  inputBudgetTokens?: number
  limits?: ImageInputLimits
}

export interface ChatImageRequestContext {
  systemMessage?: unknown
  tools?: unknown[]
  omitHistoryImages?: boolean
}

/** Transient request metadata, never stored in checkpoint messages or receipts. */
export const CHAT_IMAGE_REQUEST_CONTEXT = Symbol("chatImageRequestContext")

function requestPlan(
  threadId: string,
  messages: BaseMessage[],
  scope: ChatImageMessageScope | undefined,
  options: ChatImageBudgetOptions,
  context: ChatImageRequestContext,
  strict: boolean
) {
  if (!scope || (!isDesktopChatImageScope(scope) && !scope.messageId)) return { messages, plan: [] }
  // Only the current run's host-verified selection can supply these refs. Project
  // after history filtering, before both token accounting and materialization.
  let images: SubmittedChatImage[] | undefined
  if (!isDesktopChatImageScope(scope) && scope.viewer && scope.messageId) {
    const extra = scope.viewer.requestedImages()
    if (!extra.length && !scope.submitted) return { messages, plan: [] }
    if (extra.length) {
      const current = scope.submitted ? boundChatImageReceipt(threadId, scope.messageId) : undefined
      if (scope.submitted && (!current?.images.length || current.source !== "bot"))
        throw new Error("原 Bot 图片授权不可用，请重新添加")
      images = [...(current?.images ?? []), ...extra]
      const index = messages.findLastIndex(message => HumanMessage.isInstance(message) && message.id === scope.messageId)
      if (index < 0) return { messages, plan: [] }
      const message = messages[index]
      const text = typeof message.content === "string" ? message.content : message.text
      const markers = extra.map(chatImageMarker)
      if (markers.some(marker => text.includes(marker))) throw new Error("图片标记不唯一，请重新添加")
      messages = messages.slice()
      messages[index] = new HumanMessage({ ...message.toDict().data, id: message.id,
        content: [text, ...markers].join("\n\n") })
    }
  }
  const counted = SystemMessage.isInstance(context.systemMessage)
    ? [context.systemMessage, ...messages]
    : messages
  const tools = context.tools?.length ? (context.tools as Record<string, unknown>[]) : null
  const sizes = new Map<string, number | undefined>()
  const plan = planChatImages(messages, scope, (id) => images
    ? { source: "bot", images } : boundChatImageReceipt(threadId, id), {
    ...options,
    strict,
    omitHistoryImages: context.omitHistoryImages || options.hasPendingImage?.(messages),
    textTokens: countTokensApproximately(counted, tools),
    // Message dictionaries include tool calls and text escaping. Reserve framing and
    // provider fields as well; the fetch guard verifies the final serialized body.
    requestBytes:
      Buffer.byteLength(
        JSON.stringify({
          messages: counted.map((message) => message.toDict()),
          tools: tools?.map((tool) => convertToOpenAITool(tool))
        })
      ) + 4096,
    imageSize: (ref) => {
      if (!sizes.has(ref.id)) sizes.set(ref.id, getChatImageSize(threadId, ref.id))
      return sizes.get(ref.id)
    }
  })
  return { messages, plan }
}

export function estimateChatImageTokens(
  threadId: string,
  messages: BaseMessage[],
  scope?: ChatImageMessageScope,
  options: ChatImageBudgetOptions = {},
  context: ChatImageRequestContext = {}
): number[] {
  const estimates = messages.map(() => 0)
  if (!scope || options.textOnly) return estimates
  const visible = providerAttachmentHistory(threadId, messages, options)
  const visibleSet = visible === messages ? undefined : new Set(visible)
  const originalIndices = visibleSet && messages.flatMap((message, index) => visibleSet.has(message) ? [index] : [])
  const { messages: projected, plan } = requestPlan(threadId, visible, scope, options, context, false)
  for (const entry of plan) {
    if (entry.action !== "send") continue
    const message = projected[entry.index]
    const text = typeof message.content === "string" ? message.content : message.text
    estimates[originalIndices?.[entry.index] ?? entry.index] =
      entry.refs.filter((ref) => text.includes(chatImageMarker(ref))).reduce(
        (sum, ref) => sum + resolveImageInputLimits(options.limits).estimatedTokensPerImage +
          chatImageLabelTokens(ref, isDesktopChatImageScope(scope)), 0
      )
  }
  return estimates
}

function projectRecordedMarkers(text: string, refs: unknown, notice: string, firstNotice = notice) {
  if (!Array.isArray(refs)) return text
  for (const ref of refs) {
    if (typeof ref?.filename !== "string" || !Number.isSafeInteger(ref.slot)) continue
    text = text.replace(chatImageMarker(ref), () => {
      const label = ref.filename + firstNotice
      firstNotice = notice
      return label
    })
  }
  return text
}

const anchorKeys = ["cmb_visible_user_message", BOT_PREPARED_USER_REQUEST_KEY]

function hasInternalImageMarker(message: BaseMessage) {
  if (!HumanMessage.isInstance(message)) return false
  const text = typeof message.content === "string" ? message.content : message.text
  return text.includes("\uFFF9image:") || anchorKeys.some(key => {
    const anchor = message.additional_kwargs[key]
    return typeof anchor === "string" && anchor.includes("\uFFF9image:")
  })
}

/** Only a recorded sidecar identifies a generated marker. Other XML is ordinary user content. */
export function textOnlyHistory(threadId: string, original: BaseMessage[], canViewImages = false) {
  return original.map(message => {
    const parts = message.content
    const isPixel = (part: unknown) => typeof part === "object" && part !== null && "type" in part &&
      ["image_url", "input_image", "image"].includes(String(part.type))
    const hasPixels = Array.isArray(parts) && parts.some(isPixel)
    if (!HumanMessage.isInstance(message)) {
      if (!hasPixels || !Array.isArray(parts)) return message
      // Tool results may contain MCP image blocks. Preserve the role and tool_call_id for replay.
      const fields = { ...message.toDict().data,
        content: parts.map(part => isPixel(part) ? { type: "text" as const, text: "（历史图片未随本次请求发送）" } : part) }
      const MessageClass = message.constructor as new (input: typeof fields) => BaseMessage
      return new MessageClass(fields)
    }
    const declared = message.additional_kwargs.cmb_chat_images
    const text = typeof parts === "string" ? parts : message.text
    const hasAnchorMarker = anchorKeys.some(key => {
      const anchor = message.additional_kwargs[key]
      return typeof anchor === "string" && (anchor.includes('media="image"') || anchor.includes("\uFFF9image:"))
    })
    if (!hasPixels && !Array.isArray(declared) && !text.includes('media="image"') && !text.includes("\uFFF9image:") && !hasAnchorMarker) return message
    const receipt = message.id ? boundChatImageReceipt(threadId, message.id) : undefined
    // Old checkpoints may retain only a declaration after the original was removed.
    const refs = receipt?.images ?? (Array.isArray(declared) ? declared : [])
    const notice = receipt ? "（历史图片未随本次请求发送）" : "（历史图片不可用）"
    const firstNotice = canViewImages && receipt?.source === "bot"
      ? '（聊天附件，未附原图。需要查看最近一组图片时调用 view_image(source="previous")，文件名不是本地路径。）'
      : notice
    const projected = projectRecordedMarkers(text, refs, notice, firstNotice)
    const additional = { ...message.additional_kwargs }
    let anchorChanged = false
    for (const key of anchorKeys) {
      const anchor = additional[key]
      if (typeof anchor !== "string") continue
      const value = projectRecordedMarkers(anchor, refs, notice)
      if (value !== anchor) {
        additional[key] = value
        anchorChanged = true
      }
    }
    if (!hasPixels && projected === text && !Array.isArray(declared) && !anchorChanged) return message
    delete additional.cmb_chat_images
    if (additional.cmb_chat_images_source === "bot") additional[BOT_ATTACHMENT_INPUT_KEY] = true
    delete additional.cmb_chat_images_source
    return new HumanMessage({ content: projected, id: message.id, name: message.name, additional_kwargs: additional })
  })
}

/** A rejected attempt may already be checkpointed under its physical task ID. */
export function providerAttachmentHistory(threadId: string, messages: BaseMessage[], options?: ChatImageBudgetOptions) {
  if (options?.selectedTurnId) {
    const start = messages.findIndex(message =>
      HumanMessage.isInstance(message) && message.id === options.selectedTurnId)
    // Summarization may ask about a prefix without the selected message. Never
    // admit that prefix, even if it contains a previous model's paraphrase.
    if (start < 0) return []
    messages = messages.slice(start)
  }
  if (!options?.desktopHistory && !options?.botHistory) return messages
  const inputs = messages.flatMap(message => {
    if (!HumanMessage.isInstance(message) || !message.id) return []
    const sourceId = getMessageProviderSourceId({ role: "user", id: message.id,
      ...getMessageProviderTupleFromMetadata(message.additional_kwargs) })
    return [{ message, id: message.id, sourceId }]
  })
  if (!inputs.length) return messages
  const ids = [...new Set(inputs.flatMap(input => [input.id, input.sourceId]))]
  const desktop = options.desktopHistory &&
    getUnconfirmedDesktopAttachmentMessageIds(threadId, ids, options.desktopHistory.currentId)
  const bot = options.botHistory
  const history = bot ? inputs.filter(input => input.id !== bot.currentId) : []
  const botIds = [...new Set(history.flatMap(input => [input.id, input.sourceId]))]
  const known: string[] = [], ambiguous: string[] = []
  for (const input of history) {
    const origin = botAttachmentOrigin(input.message.additional_kwargs)
    if (origin) (origin === "attachment" ? known : ambiguous).push(input.id, input.sourceId)
  }
  const decisions = botIds.length ? bot?.projections(botIds, known, ambiguous) : undefined
  const blocked = new Set<BaseMessage>()
  for (const { message, id, sourceId } of inputs) {
    if (desktop?.has(id) || desktop?.has(sourceId) ||
        (id !== bot?.currentId && (decisions?.get(id) === null || decisions?.get(sourceId) === null))) blocked.add(message)
  }
  return blocked.size ? messages.filter(message => !blocked.has(message)) : messages
}

/** A readable archive can outlive the active request. Only confirmed deliveries can enter it. */
export function attachmentArchiveHistory(threadId: string, messages: BaseMessage[],
  botProjections?: NonNullable<ChatImageBudgetOptions["botHistory"]>["projections"], activeBotAttachmentId?: string) {
  const archived = activeBotAttachmentId
    ? messages.filter(message => !HumanMessage.isInstance(message) || message.id !== activeBotAttachmentId) : messages
  return textOnlyHistory(threadId, providerAttachmentHistory(threadId, archived, {
    desktopHistory: {}, botHistory: botProjections ? { projections: botProjections } : undefined
  }))
}

export async function materializeChatImages(
  threadId: string,
  original: BaseMessage[],
  scope?: ChatImageMessageScope,
  options: ChatImageBudgetOptions = {},
  context: ChatImageRequestContext = {}
) {
  original = providerAttachmentHistory(threadId, original, options)
  if (options.selectedTurnId && !original.length)
    throw new Error("无法核验本次附件选段，请在新会话中重新选择")
  if (options.textOnly) return textOnlyHistory(threadId, original)
  const desktop = isDesktopChatImageScope(scope)
  const { messages: projected, plan } = requestPlan(threadId, original, scope, options, context, true)
  const messages = [...projected]
  for (const { index, refs, required, action } of plan) {
    const message = messages[index]
    let text = typeof message.content === "string" ? message.content : message.text
    if (action === "unavailable") {
      // A receipt owned by another source can label a marker, but cannot grant pixels.
      if (!refs.length && hasInternalImageMarker(message)) continue
      messages[index] = new HumanMessage({
        id: message.id,
        content: projectRecordedMarkers(text, refs.length ? refs : message.additional_kwargs.cmb_chat_images, "（历史图片不可用）"),
        name: message.name
      })
      continue
    }
    if (!desktop) scope?.validateAccess?.()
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
      const title = text.slice(0, position)
      try {
        const image = await readChatImage(threadId, ref.id)
        parts.push(title + chatImageLabel(ref, desktop))
        parts.push(image)
        imageCount++
      } catch (error) {
        if (required) throw new Error("本会话无法读取该图片，请重新添加", { cause: error })
        parts.push(title + ref.filename + "（历史图片不可用）")
      }
      text = text.slice(position + marker.length)
    }
    if (text) parts.push(text)
    if (!desktop) scope?.validateAccess?.()
    const content = imageCount
      ? parts.map((part) =>
          typeof part === "string" ? { type: "text" as const, text: part } : part
        )
      : parts.join("")
    messages[index] = new HumanMessage({ id: message.id, content, name: message.name })
  }
  // Label only recorded attachments in the provider projection. Legacy messages
  // retain their original layout in the checkpoint, including on a later retry.
  const canViewImages = !desktop && !!scope?.viewer?.requestPrevious
  for (const [index, message] of messages.entries()) {
    if (message !== original[index]) continue
    const botImage = canViewImages && HumanMessage.isInstance(message) &&
      message.additional_kwargs.cmb_chat_images_source === "bot" && Array.isArray(message.additional_kwargs.cmb_chat_images)
    if (botImage || hasInternalImageMarker(message))
      messages[index] = textOnlyHistory(threadId, [message], canViewImages)[0]
  }
  return messages
}

export function createChatImageMiddleware(
  threadId: string,
  scope?: ChatImageMessageScope,
  options: ChatImageBudgetOptions = {}
) {
  return createMiddleware({
    name: "chatImageInput",
    wrapModelCall: async (request, handler) =>
      handler({
        ...request,
        messages: await materializeChatImages(threadId, request.messages, scope, options, {
          ...(request as { [CHAT_IMAGE_REQUEST_CONTEXT]?: ChatImageRequestContext })[
            CHAT_IMAGE_REQUEST_CONTEXT
          ],
          systemMessage: request.systemMessage,
          tools: request.tools
        })
      })
  })
}
