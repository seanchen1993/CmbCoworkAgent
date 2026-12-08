import {
  MAX_MODEL_REQUEST_IMAGE_BYTES,
  resolveImageInputLimits,
  type ImageInputLimits
} from "../../shared/chat-image-budget"

export const MODEL_IMAGE_REQUEST_FAILED_CODE = "image_request_failed"

export function createModelImageBlock(url: string) {
  return { type: "image_url" as const, image_url: { url } }
}

/** Enforce the final payload limit after history, tools and retries have shaped it. */
export function inspectImageRequest(
  body: BodyInit | null | undefined,
  allowed: boolean,
  declaredLimits?: ImageInputLimits
) {
  if (typeof body !== "string" || !body.includes('"image_url"')) return
  const payload = JSON.parse(body)
  const images = (Array.isArray(payload.messages) ? payload.messages : []).flatMap(
    (message: { content?: unknown }) =>
      Array.isArray(message?.content)
        ? message.content.filter((block) => block?.type === "image_url")
        : []
  )
  if (!images.length) return
  const limits = resolveImageInputLimits(declaredLimits)
  const sizes: number[] = images.map((block: { image_url?: { url?: unknown } }) => {
    const url = block.image_url?.url
    if (typeof url !== "string" || !url.startsWith("data:image/")) return 0
    const comma = url.indexOf(",")
    return Buffer.byteLength(url.slice(comma + 1), "base64")
  })
  const imageBytes = sizes.reduce((sum, size) => sum + size, 0)
  const limitError =
    images.length > limits.maxImages
      ? `本次请求包含 ${images.length} 张图片，超过当前模型或客户端允许的 ${limits.maxImages} 张`
      : sizes.some((size) => size > limits.maxImageBytes)
        ? "单张图片大小超过当前模型或客户端上限"
        : imageBytes > MAX_MODEL_REQUEST_IMAGE_BYTES
          ? "本次请求的图片总大小超过客户端资源上限"
          : Buffer.byteLength(body) > limits.maxRequestBytes
            ? "本次请求编码后的总大小超过当前模型或客户端上限"
            : undefined
  if (allowed && !limitError) return { rejection: undefined }
  const message = allowed ? limitError! : "当前模型不支持图片输入，请切换视觉模型"
  const rejection = Response.json(
    { error: { message, type: "invalid_request_error" } },
    { status: 400 }
  )
  return { rejection }
}
