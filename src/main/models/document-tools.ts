import type { DocumentTools } from "../../shared/model-catalog"
import { automaticDocumentTools, isModelAvailable } from "../../shared/model-catalog"
import { getModelConfigByRef } from "./registry"

/** No network probes. A direct image modality alone cannot authorize tool pixels. */
export function documentToolsFor(modelId: string | undefined): DocumentTools {
  if (!modelId) return "none"
  const model = getModelConfigByRef(modelId)
  if (!model || model.ref !== modelId || !isModelAvailable(model)) return "none"
  const tools = model.documentTools ?? (model.source === "custom" && !model.transport
    ? automaticDocumentTools(model.baseUrl, model.model) : "none")
  if (tools === "image")
    return model.inputModalities?.includes("image") ? "image" : "text"
  return tools === "text" ? "text" : "none"
}
