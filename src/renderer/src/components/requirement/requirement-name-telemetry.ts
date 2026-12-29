import { normalizeProductRequirementName, PRODUCT_EVENTS, type ProductCreationEntry } from "../../../../shared/product-mode-operations"
import type { Thread } from "@/types"

export function reportRequirementNameUpdate(requirementId: string, title: unknown, creationEntry?: ProductCreationEntry): void {
  const requirementName = normalizeProductRequirementName(title)
  if (!requirementId.trim() || !requirementName) return
  try {
    void window.electron?.ipcRenderer?.invoke("track-event", {
      eventName: PRODUCT_EVENTS.nameUpdated,
      eventCategory: "product",
      properties: { schemaVersion: 1, requirementId, requirementOrigin: "local", creationEntry, requirementName }
    }).catch(() => undefined)
  } catch { /* Telemetry must not interrupt a successful rename. */ }
}

/** Observe committed title changes, never initial hydration or unchanged rows. */
export function reportDraftConversationNames(previous: readonly Thread[], next: readonly Thread[], draftIds: ReadonlyMap<string, string>): void {
  let previousById: Map<string, Thread> | undefined
  for (const [index, thread] of next.entries()) {
    if (thread === previous[index]) continue
    const metadata = thread.metadata
    const id = metadata?.requirementId
    if (typeof id !== "string" || metadata?.productDraftInit === true ||
        (draftIds.get(thread.thread_id) !== id && metadata?.requirementSkillPolicy !== "all")) continue
    const before = previous[index]?.thread_id === thread.thread_id ? previous[index]
      : (previousById ??= new Map(previous.map(row => [row.thread_id, row]))).get(thread.thread_id)
    if (!before || before.metadata?.requirementId !== id ||
        normalizeProductRequirementName(before.title) === normalizeProductRequirementName(thread.title)) continue
    reportRequirementNameUpdate(id, thread.title, "draft")
  }
}
