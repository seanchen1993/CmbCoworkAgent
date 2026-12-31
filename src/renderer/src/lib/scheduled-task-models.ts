import type { ModelConfig, ScheduledTask } from "@/types"
import { IDLE_ULTRA_MODEL_ID, IDLE_ULTRA_MODEL_NAME } from "../../../shared/model-catalog"

const ultraId = `builtin:${IDLE_ULTRA_MODEL_ID}`
type TaskModel = Pick<ScheduledTask, "modelId" | "modelSource" | "imDeliveryContext">
type CatalogModel = Pick<ModelConfig, "id" | "name" | "selectable" | "available">
type ModelChoice = {
  value: string
  label: string
  modelId: string
  modelSource?: ScheduledTask["modelSource"]
}

export function scheduledTaskModelLabel(task: TaskModel, name?: string): string {
  if (!task.modelId) return "-"
  if (task.imDeliveryContext || task.modelId !== ultraId) return name ?? task.modelId
  return task.modelSource === "user"
    ? `固定使用${IDLE_ULTRA_MODEL_NAME}`
    : "跟随全局路由（关闭智能路由时用 Ultra）"
}

export function scheduledTaskModelSelection(
  configs: CatalogModel[],
  defaultId: string,
  savedId?: string | null
) {
  // A task can be scheduled before the selected model's service window opens.
  const models = configs.filter((model) => model.selectable ?? model.available)
  // Only creation can choose a default. An edit must never silently replace a missing model.
  const modelId =
    savedId === undefined
      ? (models.find((model) => model.id === defaultId)?.id ?? models[0]?.id ?? "")
      : (models.find((model) => model.id === savedId)?.id ?? "")
  return { models, modelId }
}

export function scheduledTaskModelChoices(
  configs: CatalogModel[],
  defaultId: string,
  task?: TaskModel | null
) {
  const { models, modelId } = scheduledTaskModelSelection(
    configs,
    defaultId,
    task ? (task.modelId ?? null) : undefined
  )
  const imDeliveryContext = task?.imDeliveryContext ?? null
  const options: ModelChoice[] = models.map(({ id, name }) => {
    const modelSource =
      task?.modelId === id && (id !== ultraId || imDeliveryContext) ? task.modelSource : "user"
    const label = scheduledTaskModelLabel({ modelId: id, modelSource, imDeliveryContext }, name)
    return { value: id, label, modelId: id, modelSource }
  })
  // A saved route can be preserved even when it no longer has a selectable catalog entry.
  const followsRouting =
    task?.modelId === ultraId && task.modelSource !== "user" && !imDeliveryContext
  if (task?.modelId?.trim() && (followsRouting || !modelId)) {
    const name = configs.find((model) => model.id === task.modelId)?.name
    const saved = {
      value: "saved",
      label: followsRouting
        ? scheduledTaskModelLabel(task)
        : `保留原模型（当前不可用）${name ?? task.modelId}`,
      modelId: task.modelId,
      modelSource: task.modelSource
    }
    return { options: [saved, ...options], selected: saved }
  }
  return { options, selected: options.find((option) => option.modelId === modelId) }
}
