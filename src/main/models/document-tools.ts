import type { DocumentTools } from "../../shared/model-catalog"
import { effectiveDocumentTools, isModelAvailable } from "../../shared/model-catalog"
import { runtimeAvailable } from "../file-runtime/availability"
import { getModelConfigByRef } from "./registry"

/** No network probes. A direct image modality alone cannot authorize tool pixels. */
export function documentToolsFor(modelId: string | undefined): DocumentTools {
  if (!modelId) return "none"
  const model = getModelConfigByRef(modelId)
  if (!model || model.ref !== modelId || !isModelAvailable(model)) return "none"
  const tools = effectiveDocumentTools(model)
  // Without a runner, a text-only tool directory has no way to access the
  // original. Image-capable readers can still use their independent viewer.
  return tools === "text" && !runtimeAvailable() ? "none" : tools
}
