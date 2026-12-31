import type { DocumentTools } from "../../shared/model-catalog"
import { effectiveDocumentTools, isModelAvailable } from "../../shared/model-catalog"
import { runtimeAvailable } from "../file-runtime/availability"
import { getModelConfigByRef } from "./registry"

/** No network probes. A direct image modality alone cannot authorize tool pixels. */
export function documentToolsFor(modelId: string | undefined, purpose: "viewer" | "program" = "viewer"): DocumentTools {
  if (!modelId) return "none"
  const model = getModelConfigByRef(modelId)
  if (!model || model.ref !== modelId || !isModelAvailable(model)) return "none"
  const tools = effectiveDocumentTools(model)
  // A viewer can reopen authorized images, but cannot read the body of a
  // newly uploaded document. Allocate direct text when the runner is absent.
  return (purpose === "program" || tools === "text") && !runtimeAvailable() ? "none" : tools
}
