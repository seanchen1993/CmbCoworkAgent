import type { AgentToolBatch, ObserveTool } from "../../shared/tool-phase"

/** One per live agent. Retire old reporters on batch/attempt changes, even when IDs repeat. */
export function createAgentToolPhases(send: (batch: AgentToolBatch | null) => void) {
  let active: AgentToolBatch | undefined
  function emit(batch: AgentToolBatch | null) {
    try { send(batch) } catch { /* UI delivery never affects execution. */ }
  }
  const observe: ObserveTool = ({ parentId, provider_source_id, provider_occurrence, slot, callId }) => {
    if (slot >= 128 || [parentId, provider_source_id, callId].some(id =>
      id && (id.length > 512 || id.startsWith("cmb-workflow-id:sha256:")))) return () => {}
    if (!active || active.parentId !== parentId || active.provider_source_id !== provider_source_id ||
        active.provider_occurrence !== provider_occurrence) {
      active = { parentId, provider_source_id, provider_occurrence, slots: [] }
    }
    const batch = active
    return phase => {
      if (active !== batch) return
      const index = batch.slots.findIndex(item => item.slot === slot)
      if (index >= 0 && batch.slots[index].phase === phase && batch.slots[index].callId === callId) return
      const item = { slot, callId, phase }
      if (index < 0) batch.slots.push(item)
      else batch.slots[index] = item
      emit({ ...batch, slots: batch.slots.slice() })
    }
  }
  function reset() {
    active = undefined
    emit(null)
  }
  return { observe, reset }
}

export interface WorkerToolView {
  parentThreadId: string
  workerThreadId: string
  workerTurn: number
  abortSignal: AbortSignal
}

/** Bound to the worker, not the coordinator turn. No progress events, activity
 * timestamps or serialized worker records are used for display. */
export function createWorkerToolViews(
  publish: (view: WorkerToolView, batch: AgentToolBatch | null) => void
) {
  const live = new Map<string, { view: WorkerToolView; batch: AgentToolBatch | null }>()
  function open(view: WorkerToolView) {
    const { workerThreadId, abortSignal } = view
    if (abortSignal.aborted) return
    const entry = { view, batch: null as AgentToolBatch | null }
    live.set(workerThreadId, entry)
    const feed = createAgentToolPhases(batch => {
      if (live.get(workerThreadId) !== entry) return
      entry.batch = batch
      publish(view, batch)
    })
    function close() {
      abortSignal.removeEventListener("abort", close)
      if (live.get(workerThreadId) !== entry) return
      feed.reset()
      live.delete(workerThreadId)
    }
    abortSignal.addEventListener("abort", close, { once: true })
    return { ...feed, close }
  }
  return { open, current: (id: string) => live.get(id) }
}
