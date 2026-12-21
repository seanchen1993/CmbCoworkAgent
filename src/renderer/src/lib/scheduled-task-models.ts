import type { ModelConfig } from "@/types"

export function scheduledTaskModelSelection(
  configs: Pick<ModelConfig, "id" | "name" | "selectable" | "available">[],
  defaultId: string,
  savedId?: string | null
) {
  // A task can be scheduled before the selected model's service window opens.
  const models = configs.filter((model) => model.selectable ?? model.available)
  const modelId =
    models.find((model) => model.id === savedId)?.id ??
    models.find((model) => model.id === defaultId)?.id ??
    models[0]?.id ??
    ""
  return { models, modelId }
}
