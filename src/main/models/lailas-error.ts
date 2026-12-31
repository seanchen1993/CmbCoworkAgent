export const LAILAS_INPUT_ERROR_RETURN_CODE = "LAILAS1485"

interface LailasError {
  returnCode?: unknown
  errorMsg?: unknown
  error?: { code?: unknown; param?: unknown; message?: unknown }
}

/** LAILAS can embed the provider error as JSON after a human-readable prefix. */
export function parseLailasErrorDetail(message: string): LailasError | undefined {
  const start = message.indexOf("{")
  return start >= 0 ? JSON.parse(message.slice(start)) : undefined
}

/** Retry and presentation must agree on which 485 envelopes indicate throttling. */
export function readLailasFailure(rawBody: string | undefined) {
  if (!rawBody) return undefined
  try {
    const body = rawBody.trimStart()
    let detail: LailasError | undefined
    if (body.startsWith("输入参数异常.")) {
      detail = parseLailasErrorDetail(body)
    } else {
      const envelope: LailasError = JSON.parse(body)
      detail =
        envelope?.returnCode === LAILAS_INPUT_ERROR_RETURN_CODE &&
        typeof envelope.errorMsg === "string"
          ? parseLailasErrorDetail(envelope.errorMsg)
          : envelope
    }
    if (!detail) return undefined
    return {
      rateLimited: detail.returnCode === "LAILGW0429",
      errorMsg: typeof detail.errorMsg === "string" ? detail.errorMsg.trim() : undefined
    }
  } catch {
    return undefined
  }
}
