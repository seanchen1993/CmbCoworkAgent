export const MODEL_RETRY_SETTINGS_GET_CHANNEL = "app:get-model-retry-settings"
export const MODEL_RETRY_SETTINGS_SET_CHANNEL = "app:set-model-retry-settings"
export const MODEL_RETRY_UNLIMITED = -1
export const MODEL_RETRY_DEFAULT_COUNT = 10
export const MODEL_RETRY_EXPONENTIAL_COUNT = 6
export const MODEL_RETRY_FIXED_DELAY_MS = 60_000
// The SDK starts its timer before the first attempt. Reserve that attempt and
// leave the retry deadline in charge even at the largest supported duration.
export const MODEL_RETRY_SDK_TIMEOUT_MS = 2_147_483_647
export const MODEL_ATTEMPT_TIMEOUT_MS = 60_000
export const MODEL_STREAM_IDLE_TIMEOUT_MS = 60_000
export const MAX_MODEL_RETRY_TIMEOUT_MINUTES = Math.floor(
  (MODEL_RETRY_SDK_TIMEOUT_MS - MODEL_ATTEMPT_TIMEOUT_MS) / 60_000
)

export type ModelRetryStatusRule = number | { readonly timeoutMinutes: number }

export interface ModelRetrySettings {
  readonly maxRetries: number | null
  readonly statusOverrides: Readonly<Record<string, ModelRetryStatusRule>>
  readonly unlimitedTimeoutMinutes: number | null
}

export interface ModelRetryInfo {
  attempt: number
  maxRetries: number
  reason: string
  delayMs: number
  phase?: "waiting" | "requesting"
  retryAt?: number
  deadlineAt?: number
}

export const DEFAULT_MODEL_RETRY_SETTINGS: ModelRetrySettings = {
  maxRetries: null,
  statusOverrides: {},
  unlimitedTimeoutMinutes: null
}

export function isModelRetryCount(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= MODEL_RETRY_UNLIMITED
}

export function isModelRetryStatusKey(key: string): boolean {
  return /^[45][0-9]{2}$/.test(key)
}

export function isModelRetryTimeoutMinutes(value: unknown): value is number {
  return typeof value === "number" && Number.isInteger(value) &&
    value >= 1 && value <= MAX_MODEL_RETRY_TIMEOUT_MINUTES
}

export function readModelRetrySettings(value: unknown, source: "input" | "storage" = "input"): ModelRetrySettings | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null
  const { maxRetries, statusOverrides, unlimitedTimeoutMinutes: minutes } = value as Partial<ModelRetrySettings>
  // Older settings allowed the last minute reserved for the initial attempt.
  const unlimitedTimeoutMinutes = source === "storage" && minutes === Math.floor(MODEL_RETRY_SDK_TIMEOUT_MS / 60_000)
    ? MAX_MODEL_RETRY_TIMEOUT_MINUTES : minutes
  if ((maxRetries !== null && !isModelRetryCount(maxRetries)) ||
      !statusOverrides || typeof statusOverrides !== "object" || Array.isArray(statusOverrides) ||
      (unlimitedTimeoutMinutes != null && !isModelRetryTimeoutMinutes(unlimitedTimeoutMinutes))) {
    return null
  }
  const rules: Record<string, ModelRetryStatusRule> = {}
  for (const [status, rule] of Object.entries(statusOverrides)) {
    if (!isModelRetryStatusKey(status)) return null
    if (isModelRetryCount(rule)) {
      // Older versions stored one timeout for all unlimited rules.
      rules[status] = rule === MODEL_RETRY_UNLIMITED && unlimitedTimeoutMinutes != null
        ? { timeoutMinutes: unlimitedTimeoutMinutes } : rule
    } else if (rule && typeof rule === "object" && !Array.isArray(rule) && isModelRetryTimeoutMinutes(rule.timeoutMinutes)) {
      rules[status] = { timeoutMinutes: rule.timeoutMinutes }
    } else {
      return null
    }
  }
  return {
    maxRetries,
    statusOverrides: rules,
    unlimitedTimeoutMinutes: maxRetries === MODEL_RETRY_UNLIMITED ? unlimitedTimeoutMinutes ?? null : null
  }
}
