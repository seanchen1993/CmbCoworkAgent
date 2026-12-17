import { MAX_CHAT_IMAGE_REFERENCES } from "./file-attachment"

/** Application request limits, independent of per-message attachment admission. */
export const MAX_MODEL_REQUEST_IMAGE_BYTES = 24 * 1024 * 1024
export const MAX_MODEL_REQUEST_BYTES = 32 * 1024 * 1024

/** A bounded local estimate for normalized pixels, not a provider token formula. */
export const ESTIMATED_TOKENS_PER_CHAT_IMAGE = 4096

/** Optional endpoint declarations. Missing fields do not declare a model limit. */
export interface ImageInputLimits {
  maxImages?: number
  maxImageBytes?: number
  maxRequestBytes?: number
  estimatedTokensPerImage?: number
}

/** Discard invalid fields independently; never coerce strings or fractional limits. */
export function normalizeImageInputLimits(value: unknown): ImageInputLimits | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) return undefined
  const record = value as Record<string, unknown>
  const result: ImageInputLimits = {}
  for (const key of [
    "maxImages",
    "maxImageBytes",
    "maxRequestBytes",
    "estimatedTokensPerImage"
  ] as const) {
    const limit = record[key]
    if (typeof limit === "number" && Number.isSafeInteger(limit) && limit > 0) {
      result[key] = limit
    }
  }
  return Object.keys(result).length ? result : undefined
}

/** Apply application protection even when an endpoint declares no limits. */
export function resolveImageInputLimits(value: unknown): Required<ImageInputLimits> {
  const limits = normalizeImageInputLimits(value)
  return {
    maxImages: Math.min(limits?.maxImages ?? MAX_CHAT_IMAGE_REFERENCES, MAX_CHAT_IMAGE_REFERENCES),
    maxImageBytes: Math.min(limits?.maxImageBytes ?? 2 * 1024 * 1024, 2 * 1024 * 1024),
    maxRequestBytes: Math.min(
      limits?.maxRequestBytes ?? MAX_MODEL_REQUEST_BYTES,
      MAX_MODEL_REQUEST_BYTES
    ),
    estimatedTokensPerImage: limits?.estimatedTokensPerImage ?? ESTIMATED_TOKENS_PER_CHAT_IMAGE
  }
}
