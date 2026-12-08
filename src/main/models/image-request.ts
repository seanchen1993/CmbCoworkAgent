import {
  MAX_MODEL_REQUEST_IMAGES,
  MAX_MODEL_REQUEST_IMAGE_BYTES,
  MAX_MODEL_REQUEST_BYTES
} from "../../shared/chat-image-budget"

export const MODEL_IMAGE_REQUEST_FAILED_CODE = "image_request_failed"

export function createModelImageBlock(url: string) {
  return { type: "image_url" as const, image_url: { url } }
}

/** Enforce the final payload limit after history, tools and retries have shaped it. */
export function inspectImageRequest(body: BodyInit | null | undefined, allowed: boolean) {
  if (typeof body !== "string" || !body.includes('"image_url"')) return
  const payload = JSON.parse(body)
  const images = (Array.isArray(payload.messages) ? payload.messages : []).flatMap(
    (message: { content?: unknown }) =>
      Array.isArray(message?.content)
        ? message.content.filter((block) => block?.type === "image_url")
        : []
  )
  if (!images.length) return
  const imageBytes = images.reduce((sum: number, block: { image_url?: { url?: unknown } }) => {
    const url = block.image_url?.url
    if (typeof url !== "string" || !url.startsWith("data:image/")) return sum
    const comma = url.indexOf(",")
    return sum + Buffer.byteLength(url.slice(comma + 1), "base64")
  }, 0)
  const tooLarge =
    images.length > MAX_MODEL_REQUEST_IMAGES ||
    imageBytes > MAX_MODEL_REQUEST_IMAGE_BYTES ||
    Buffer.byteLength(body) > MAX_MODEL_REQUEST_BYTES
  if (allowed && !tooLarge) return { rejection: undefined }
  const message = allowed ? "本次请求的图片或总大小超限" : "当前模型不支持图片输入，请切换视觉模型"
  const rejection = Response.json(
    { error: { message, type: "invalid_request_error" } },
    { status: 400 }
  )
  return { rejection }
}
