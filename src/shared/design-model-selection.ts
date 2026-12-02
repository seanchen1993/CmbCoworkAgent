export const DESIGN_IMAGE_MODEL_UNSUPPORTED_ERROR =
  "当前模型不支持图片输入，请切换支持图片的模型，或在模型设置中开启「此端点支持图片输入」"

/** Keep catalog refs intact and migrate IDs saved by older Design versions. */
export function normalizeDesignModelId(modelId: string | null | undefined): string | null {
  const trimmed = modelId?.trim()
  if (!trimmed) return null
  // Older versions incorrectly treated every non-custom ref as a custom ID.
  if (trimmed.startsWith("custom:builtin:")) return trimmed.slice("custom:".length)
  if (trimmed.startsWith("builtin:") || trimmed.startsWith("custom:")) return trimmed
  return `custom:${trimmed}`
}

export function findDesignCatalogModel<Model extends { id: string; model: string }>(
  models: Model[],
  modelId: string | null | undefined
): Model | undefined {
  const ref = normalizeDesignModelId(modelId)
  if (!ref) return undefined
  return models.find((model) => normalizeDesignModelId(model.id) === ref) ??
    (ref.startsWith("custom:")
      ? models.find((model) => normalizeDesignModelId(model.id)?.startsWith("custom:") &&
          model.model === ref.slice("custom:".length))
      : undefined)
}
