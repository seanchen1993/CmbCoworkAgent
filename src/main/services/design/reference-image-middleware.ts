import { HumanMessage, type BaseMessage } from "@langchain/core/messages"
import { createMiddleware } from "langchain"
import { createModelImageBlock } from "../../models/image-request"

export const DESIGN_HISTORICAL_IMAGE_PLACEHOLDER = "[历史参考截图已省略]"

type ContentBlock = Exclude<HumanMessage["content"], string>[number]

function isImageUrlBlock(block: unknown): boolean {
  return Boolean(block && typeof block === "object" && (block as ContentBlock).type === "image_url")
}

function extractNonImageBlocks(content: HumanMessage["content"]): {
  hadImage: boolean
  blocks: ContentBlock[]
} {
  if (typeof content === "string") {
    return {
      hadImage: false,
      blocks: content ? [{ type: "text", text: content }] : []
    }
  }
  if (!Array.isArray(content)) {
    return { hadImage: false, blocks: [] }
  }
  let hadImage = false
  const blocks: ContentBlock[] = []
  for (const part of content) {
    if (isImageUrlBlock(part)) {
      hadImage = true
      continue
    }
    if (typeof part === "string") {
      if (part) blocks.push({ type: "text", text: part })
    } else if (part && typeof part === "object") {
      blocks.push(part)
    }
  }
  return { hadImage, blocks }
}

/**
 * Design-only outbound image projection.
 * Checkpoints stay text-only; on each model call we strip any legacy/historical
 * image blocks and attach at most the active run's reference screenshot to the
 * latest HumanMessage (when present).
 */
export function applyDesignReferenceImageToMessages(
  messages: BaseMessage[],
  currentImage?: { url: string }
): BaseMessage[] {
  return applyDesignReferenceImagesToMessages(messages, currentImage ? [currentImage] : [])
}

export function applyDesignReferenceImagesToMessages(
  messages: BaseMessage[],
  currentImages: readonly { url: string }[]
): BaseMessage[] {
  let lastHumanIndex = -1
  for (let i = messages.length - 1; i >= 0; i--) {
    if (HumanMessage.isInstance(messages[i])) {
      lastHumanIndex = i
      break
    }
  }
  if (lastHumanIndex < 0) return messages

  let changed = false
  const mapped = messages.map((message, index) => {
    if (!HumanMessage.isInstance(message)) return message
    const { hadImage, blocks } = extractNonImageBlocks(message.content)
    const attachCurrent = currentImages.length > 0 && index === lastHumanIndex

    if (!hadImage && !attachCurrent) return message
    changed = true

    if (attachCurrent) {
      const textBlocks: ContentBlock[] = blocks.length > 0 ? blocks : [{ type: "text", text: "参考截图" }]
      return new HumanMessage({
        id: message.id,
        name: message.name,
        additional_kwargs: { ...message.additional_kwargs },
        content: [...textBlocks, ...currentImages.map(image => createModelImageBlock(image.url))]
      })
    }

    const strippedContent =
      blocks.length > 0
        ? typeof message.content === "string"
          ? message.content
          : blocks.every((block) => block.type === "text" && typeof block.text === "string")
            ? blocks.map((block) => String(block.text)).join("\n")
            : blocks
        : DESIGN_HISTORICAL_IMAGE_PLACEHOLDER

    return new HumanMessage({
      id: message.id,
      name: message.name,
      additional_kwargs: { ...message.additional_kwargs },
      content: strippedContent
    })
  })

  return changed ? mapped : messages
}

export function createDesignReferenceImageMiddleware(currentImage?: { url: string } | readonly { url: string }[]) {
  const images = Array.isArray(currentImage) ? currentImage : currentImage ? [currentImage] : []
  return createMiddleware({
    name: "designReferenceImage",
    wrapModelCall: async (request, handler) =>
      handler({
        ...request,
        messages: applyDesignReferenceImagesToMessages(request.messages, images)
      })
  })
}
