/** Application request limits, independent of per-message attachment admission. */
export const MAX_MODEL_REQUEST_IMAGES = 3
export const MAX_MODEL_REQUEST_IMAGE_BYTES = 6 * 1024 * 1024
export const MAX_MODEL_REQUEST_BYTES = 12 * 1024 * 1024

/** A bounded local estimate for normalized pixels, not a provider token formula. */
export const ESTIMATED_TOKENS_PER_CHAT_IMAGE = 4096
