export type NewThreadModelPriority = "maodou" | "default"

export const DEFAULT_NEW_THREAD_MODEL_PRIORITY: NewThreadModelPriority = "maodou"
export const NEW_THREAD_MODEL_PRIORITY_GET_CHANNEL = "app:get-new-thread-model-priority"
export const NEW_THREAD_MODEL_PRIORITY_SET_CHANNEL = "app:set-new-thread-model-priority"

export function isNewThreadModelPriority(value: unknown): value is NewThreadModelPriority {
  return value === "maodou" || value === "default"
}
