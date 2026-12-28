import type { DocumentTools } from "../../shared/model-catalog"
import { effectiveDocumentTools, isModelAvailable } from "../../shared/model-catalog"
import { getModelConfigByRef } from "./registry"

/** No network probes. A direct image modality alone cannot authorize tool pixels. */
export function documentToolsFor(modelId: string | undefined): DocumentTools {
  if (!modelId) return "none"
  const model = getModelConfigByRef(modelId)
  if (!model || model.ref !== modelId || !isModelAvailable(model)) return "none"
  return effectiveDocumentTools(model)
}
