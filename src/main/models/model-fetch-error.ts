/** Only constructed locally with safe descriptions, never upstream response text. */
export class FileModelError extends Error {}
// Distinguish a stalled HTTP 200 stream from user cancellation and pre-header timeouts.
export const MODEL_STREAM_IDLE_TIMEOUT = "MODEL_STREAM_IDLE_TIMEOUT"

/** Raw error response captured at the fetch layer, before the SDK parses it. */
export interface FetchErrorInfo {
  /** HTTP status of the failing response (485, 432, …). */
  status: number
  /** Upstream request id (x-request-id), when present. */
  requestId?: string
  fileRequest?: boolean
  /** Raw response body text — the only schema-independent source of the real
   *  reason. Surfaced even when the SDK drops a non-OpenAI error envelope. */
  rawBody?: string
}

// The SDK carries the failing Response's headers on APIError, including when a
// higher layer wraps that error in a cause. Header identity is request-local.
const details = new WeakMap<object, FetchErrorInfo>()

export function recordModelFetchError(response: Response, detail: FetchErrorInfo): Response {
  details.set(response.headers, detail)
  return response
}

export function inheritModelFetchError(original: Response, replacement: Response): Response {
  const detail = details.get(original.headers)
  if (detail) recordModelFetchError(replacement, detail)
  return replacement
}

export function getModelFetchError(error: unknown): FetchErrorInfo | undefined {
  const seen = new Set<object>()
  while (error && typeof error === "object" && !seen.has(error)) {
    seen.add(error)
    const { headers, cause } = error as { headers?: object; cause?: unknown }
    const detail = headers && details.get(headers)
    if (detail) return detail
    error = cause
  }
  return undefined
}
