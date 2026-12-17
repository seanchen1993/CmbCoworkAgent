import type { ImageInputLimits } from "../../../shared/chat-image-budget"

export const IMAGE_INPUT_LIMIT_FIELDS = [
  { key: "maxImages", label: "每次请求最多图片数", placeholder: "未声明数量（应用最多 256 张）" },
  {
    key: "maxImageBytes",
    label: "每张图片最大字节数（bytes）",
    placeholder: "默认 2097152（2 MiB）"
  },
  {
    key: "maxRequestBytes",
    label: "完整请求最大字节数（bytes）",
    placeholder: "默认 33554432（32 MiB）"
  },
  { key: "estimatedTokensPerImage", label: "每张图片估算 Tokens", placeholder: "默认 4096" }
] as const

export type ImageInputLimitsForm = Record<keyof ImageInputLimits, string>

export function imageInputLimitsToForm(limits?: ImageInputLimits): ImageInputLimitsForm {
  return {
    maxImages: limits?.maxImages === undefined ? "" : String(limits.maxImages),
    maxImageBytes: limits?.maxImageBytes === undefined ? "" : String(limits.maxImageBytes),
    maxRequestBytes: limits?.maxRequestBytes === undefined ? "" : String(limits.maxRequestBytes),
    estimatedTokensPerImage:
      limits?.estimatedTokensPerImage === undefined ? "" : String(limits.estimatedTokensPerImage)
  }
}

export function parseImageInputLimitsForm(form: ImageInputLimitsForm): {
  limits?: ImageInputLimits
  error?: string
} {
  const limits: ImageInputLimits = {}
  for (const { key, label } of IMAGE_INPUT_LIMIT_FIELDS) {
    const value = form[key].trim()
    if (!value) continue
    const parsed = Number(value)
    if (!/^\d+$/.test(value) || !Number.isSafeInteger(parsed) || parsed <= 0) {
      return { error: `${label}必须为正安全整数，或留空使用默认保护` }
    }
    limits[key] = parsed
  }
  return { limits: Object.keys(limits).length ? limits : undefined }
}
