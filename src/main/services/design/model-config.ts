import { normalizeDesignModelId } from "../../../shared/design-model-selection"
import { isModelAvailable, isModelSelectable } from "../../../shared/model-catalog"
import {
  getAvailableModelConfigOrDefault,
  getModelConfigByRef,
  toModelRef,
  type ResolvedModelConfig
} from "../../models/registry"

/** Resolve the selected source exactly; use the default only for an empty selection. */
export function getDesignModelConfig(
  modelId?: string | null
): (ResolvedModelConfig & { apiKey: string }) | null {
  const ref = normalizeDesignModelId(modelId)
  const config = ref ? getModelConfigByRef(ref) : getAvailableModelConfigOrDefault()
  return config?.apiKey && isModelSelectable(config) ? { ...config, apiKey: config.apiKey } : null
}

export function resolveCanvasDefaultModel(preferred?: string): string | null {
  const candidate = getModelConfigByRef(normalizeDesignModelId(preferred))
  const model = isModelAvailable(candidate) ? candidate : getAvailableModelConfigOrDefault()
  return model ? toModelRef(model) : null
}

/** Resolve the explicitly selected model configured for canvas design runs. */
export function getCanvasDesignModelConfig(
  modelId?: string | null
): ResolvedModelConfig & { apiKey: string } {
  if (!normalizeDesignModelId(modelId)) throw new Error("请先选择已配置的模型")
  const config = getDesignModelConfig(modelId)
  if (!config) throw new Error("所选画布模型不可用，请在设置中检查配置")
  return config
}
