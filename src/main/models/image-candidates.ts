import { attachmentRouteFingerprint } from "./attachment-route"
import { declaredImageCapability, isModelAvailable } from "../../shared/model-catalog"
import type { AttachmentEndpoint } from "../../shared/attachment-delivery"
import { getModelConfigByRef, getModelConfigs, resolveModelConfigFromList, toModelRef } from "./registry"

/** Resolve one snapshot of the catalog, retrying read failure without treating it as text-only. */
export function resolveAttachmentEndpoint(
  requested: string | undefined, pinned: boolean, hasImages: boolean
): AttachmentEndpoint {
  function lookup(): AttachmentEndpoint {
    let catalog: ReturnType<typeof getModelConfigs>
    try { catalog = getModelConfigs(true) }
    catch { return { modelId: requested ?? "", capability: "catalog-unavailable" } }
    const available = catalog.filter(isModelAvailable)
    const preferred = requested ? resolveModelConfigFromList(catalog, requested) : available[0]
    const eligible = isModelAvailable(preferred) ? [preferred, ...available] : available
    const model = pinned ? preferred : hasImages
      ? eligible.find(candidate => declaredImageCapability(candidate) === "vision") ?? eligible[0]
      : eligible[0]
    if (!isModelAvailable(model)) throw new Error("所选模型不可用，请检查模型配置")
    return { modelId: toModelRef(model), capability: declaredImageCapability(model),
      routeFingerprint: attachmentRouteFingerprint(model) }
  }
  const first = lookup()
  return first.capability === "undeclared" || first.capability === "catalog-unavailable" ? lookup() : first
}

/** Same candidate order for group admission and the eventual task-model request. */
export function eligibleChatImageModels(requested: string | undefined, pinned: boolean) {
  const candidates = getModelConfigs().filter(isModelAvailable)
  const preferred = requested ? getModelConfigByRef(requested) : candidates[0]
  return (pinned ? [preferred] : [preferred, ...candidates]).filter(config =>
    isModelAvailable(config) && config.inputModalities?.includes("image"))
}
