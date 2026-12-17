import type { AttachmentEndpoint } from "../../shared/attachment-delivery"
import { resolveImageInputLimits } from "../../shared/chat-image-budget"
import { DEFAULT_ATTACHMENT_TOTAL_CHARS, MAX_ATTACHMENT_TOTAL_CHARS } from "../../shared/file-attachment"
import { calculateContextCompactionBudget } from "../../shared/model-token-budget"
import { getModelConfigByRef } from "./registry"

/**
 * Size a new excerpt, never an already frozen prompt. One UTF-16 unit per token
 * is a local estimate. Reserve at least 20% for history, tools and instructions.
 * Final admission still uses the runtime's model, history and serialized request.
 */
export function modelAttachmentTextBudget(
  endpoint: AttachmentEndpoint,
  images: number,
  userTextChars = 0,
  usedInputTokens = 0,
  contextBudgetTokens?: number
): number {
  if (!endpoint.modelId || endpoint.capability === "catalog-unavailable") return DEFAULT_ATTACHMENT_TOTAL_CHARS
  try {
    const model = getModelConfigByRef(endpoint.modelId)
    if (!model?.maxTokens || !model.maxOutputTokens) return DEFAULT_ATTACHMENT_TOTAL_CHARS
    const { inputBudgetTokens } = calculateContextCompactionBudget(
      model.maxTokens, model.maxOutputTokens, contextBudgetTokens
    )
    const pixels = endpoint.capability === "vision"
      ? images * resolveImageInputLimits(model.imageInputLimits).estimatedTokensPerImage : 0
    const reserve = Math.max(Math.ceil(inputBudgetTokens / 5), usedInputTokens)
    // A visual estimate must not erase the entire text fallback for mixed recipients.
    // Keep up to the legacy excerpt within the text-only budget; pixel admission is separate.
    const textOnly = inputBudgetTokens - reserve - Math.max(2048, userTextChars)
    const available = Math.max(textOnly - pixels, Math.min(textOnly, DEFAULT_ATTACHMENT_TOTAL_CHARS))
    return Math.max(0, Math.min(MAX_ATTACHMENT_TOTAL_CHARS, available))
  } catch {
    // Missing or temporarily unreadable model metadata must not break local import.
    return DEFAULT_ATTACHMENT_TOTAL_CHARS
  }
}
