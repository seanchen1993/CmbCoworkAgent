import { randomUUID } from "node:crypto"
import { HumanMessage, ToolMessage, type BaseMessage } from "@langchain/core/messages"
import { createMiddleware } from "langchain"
import sharp from "sharp"
import { z } from "zod"
import { checkCanvasImagePixels } from "../../../../shared/design-canvas-image"
import { createModelImageBlock } from "../../../models/image-request"
import { DesignContextError } from "../context-meter"

export const SCREENSHOT_TOOL = "canvas_capture_screenshot"
export const REFERENCE_TOOL = "canvas_read_reference_image"
const PNG_MAGIC = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10])
const MAX_PNG = 2 * 1024 * 1024
const MAX_REFERENCE_RETURN_BYTES = 2 * 1024 * 1024
const MAX_REFERENCE_DIMENSION = 1536

export const canvasCropSchema = z
  .object({
    x: z.number().min(0).lt(1),
    y: z.number().min(0).lt(1),
    width: z.number().positive().max(1),
    height: z.number().positive().max(1)
  })
  .strict()

export type CanvasImageCrop = z.infer<typeof canvasCropSchema>
export type CanvasReferenceReader = (
  crop?: CanvasImageCrop
) => Promise<{ url: string; width: number; height: number }>

export function canvasPixelCrop(crop: CanvasImageCrop, width: number, height: number) {
  if (
    !canvasCropSchema.safeParse(crop).success ||
    crop.x + crop.width > 1 + 1e-9 ||
    crop.y + crop.height > 1 + 1e-9
  )
    throw new DesignContextError("tool_arguments", "裁剪区域必须位于参考图内")
  const x = Math.min(width - 1, Math.floor(crop.x * width))
  const y = Math.min(height - 1, Math.floor(crop.y * height))
  return {
    x,
    y,
    width: Math.max(1, Math.min(width, Math.ceil((crop.x + crop.width) * width)) - x),
    height: Math.max(1, Math.min(height, Math.ceil((crop.y + crop.height) * height)) - y)
  }
}

/** Read full or cropped reference pixels cleanly for high-fidelity replication. */
export function createCanvasReferenceReader(image: {
  base64: string
  mimeType: "image/webp"
}): CanvasReferenceReader {
  const sourceBytes = Buffer.from(image.base64, "base64")
  return async (crop?: CanvasImageCrop) => {
    if (sourceBytes.byteLength > 4 * 1024 * 1024)
      throw new DesignContextError("image_request", "参考图超过大小限制")
    checkCanvasImagePixels(sourceBytes)
    const base = sharp(sourceBytes, { limitInputPixels: 40_000_000 })
    const metadata = await base.metadata()
    const sourceWidth = metadata.width ?? 0
    const sourceHeight = metadata.height ?? 0
    if (metadata.format !== "webp" || sourceWidth < 1 || sourceHeight < 1) {
      throw new DesignContextError("image_request", "参考图尺寸无效")
    }
    if (!crop) {
      return {
        url: `data:${image.mimeType};base64,${image.base64}`,
        width: sourceWidth,
        height: sourceHeight
      }
    }
    const { x, y, width, height } = canvasPixelCrop(crop, sourceWidth, sourceHeight)
    const pipeline = base.extract({ left: x, top: y, width, height }).resize({
      width: MAX_REFERENCE_DIMENSION,
      height: MAX_REFERENCE_DIMENSION,
      fit: "inside",
      withoutEnlargement: true
    })
    for (const quality of [90, 75, 55]) {
      const { data, info } = await pipeline
        .clone()
        .webp({ quality })
        .toBuffer({ resolveWithObject: true })
      if (data.byteLength <= MAX_REFERENCE_RETURN_BYTES) {
        return {
          url: `data:image/webp;base64,${data.toString("base64")}`,
          width: info.width,
          height: info.height
        }
      }
    }
    throw new DesignContextError("image_request", "处理后的参考图超过大小限制")
  }
}

/** Pixel blocks are ephemeral. The graph only sees the image tool receipt. */
export function createCanvasVisionContext(
  initial?: string | readonly string[],
  reference?: CanvasReferenceReader,
  onInitialObserved?: () => void
) {
  const initialImages = typeof initial === "string" ? (initial ? [initial] : []) : [...(initial ?? [])]
  let firstPending = initialImages.length > 0
  const images = new Map<string, { text: string; url: string; initial?: boolean }>()
  const remember = (text: string, url: string) => {
    const id = randomUUID()
    images.set(id, { text, url })
    if (images.size > 4) images.delete(images.keys().next().value!)
    return id
  }
  const store = (revision: number, bytes: Uint8Array) => {
    const png = Buffer.from(bytes)
    if (png.length > MAX_PNG || png.length < 24 || !png.subarray(0, 8).equals(PNG_MAGIC))
      throw new Error("画布没有返回有效或有界的 PNG")
    return remember(
      "画布已提交修订 " + revision + " 的验证截图",
      "data:image/png;base64," + png.toString("base64")
    )
  }
  function current(messages: BaseMessage[]) {
    for (let i = messages.length - 1; i >= 0; i--) {
      const message = messages[i]
      if (!ToolMessage.isInstance(message)) break
      const id =
        message.name === SCREENSHOT_TOOL
          ? message.artifact?.canvasScreenshotId
          : message.name === REFERENCE_TOOL
            ? message.artifact?.canvasReferenceId
            : undefined
      if (typeof id === "string" && images.has(id)) return images.get(id)
    }
    return firstPending && initialImages.length
      ? {
          text: "本轮参考图。记录后续编辑所需的视觉要点，细节按需重新读取。",
          url: initialImages[0],
          initial: true
        }
      : undefined
  }
  const project = (messages: BaseMessage[]) => {
    const image = current(messages)
    return image
      ? [
          ...messages,
          new HumanMessage({
            content: [
              { type: "text", text: image.text },
              ...(image.initial && initialImages.length > 1
                ? initialImages.map(url => createModelImageBlock(url))
                : [createModelImageBlock(image.url)])
            ]
          })
        ]
      : messages
  }
  return {
    store,
    project,
    reference,
    storeReference: (url: string) => remember("用户参考图细节", url),
    imageTokens: (messages: BaseMessage[]) => (current(messages) ? 4096 * Math.max(1, initialImages.length) : 0),
    middleware: createMiddleware({
      name: "designCanvasVision",
      wrapModelCall: async (request, handler) => {
        const isInitial = current(request.messages)?.initial === true
        const result = await handler({ ...request, messages: project(request.messages) })
        if (isInitial && firstPending) {
          firstPending = false
          onInitialObserved?.()
        }
        return result
      }
    })
  }
}
