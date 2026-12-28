import type { ToolInvocation, ToolPhase } from "../../../shared/tool-phase"
import {
  getMessageProviderOccurrence,
  getMessageProviderSourceId
} from "../../../shared/message-role-collision"
import type { Message, ToolCallState } from "../types"

// Only the currently dispatched batch can be live. Keep early notifications
// independent of snapshots and of the legacy state indexed by raw call ID.
export interface LiveToolPhases {
  parentId: string
  provider_source_id?: string
  provider_occurrence?: number
  slots: ReadonlyMap<number, { id: string; phase: ToolPhase }>
}

export function recordToolPhase(
  previous: LiveToolPhases | undefined,
  call: ToolInvocation,
  phase: ToolPhase
): LiveToolPhases {
  const { parentId, provider_source_id, provider_occurrence } = call
  const same = previous?.parentId === parentId &&
    previous.provider_source_id === provider_source_id &&
    previous.provider_occurrence === provider_occurrence
  const slots = new Map(same ? previous.slots : undefined)
  slots.set(call.slot, { id: call.callId, phase })
  return { parentId, provider_source_id, provider_occurrence, slots }
}

export function matchesToolBatch(batch: LiveToolPhases, message: Message): boolean {
  if (message.role !== "assistant" || message.worker_provider_identity) return false
  if (batch.provider_occurrence !== undefined) {
    return batch.provider_occurrence === getMessageProviderOccurrence(message) &&
      batch.provider_source_id === getMessageProviderSourceId(message)
  }
  return batch.parentId === message.id || batch.parentId === getMessageProviderSourceId(message)
}

// A standalone card can close a group before its siblings finish. Group position
// therefore says nothing about whether its tools are still active.
export function compactPhaseSummary(
  items: readonly { key: string; slot: number }[],
  states?: ReadonlyMap<string, ToolCallState>,
  results?: ReadonlyMap<string, unknown>
): string | undefined {
  if (items.length < 2 || !states) return
  const counts = new Map<string, number>()
  let received = 0
  for (const item of items) {
    if (item.slot < 0) continue
    if (results?.has(item.key)) {
      received++
      continue
    }
    const label = toolPhaseLabel(states.get(item.key))
    if (label) counts.set(label, (counts.get(label) ?? 0) + 1)
  }
  if (!counts.size) return
  if (received) counts.set("已返回", received)
  return [...counts].map(([label, count]) => count + " 项" + label).join(" · ")
}

export function toolPhaseLabel(state: ToolCallState | undefined): string | undefined {
  if (!state?.phase) return
  if (state.status === "awaiting_approval") return "等待确认"
  if (state.phase === "admitting") return "等待准入"
  if (state.phase === "declined") return "已拒绝，正在收尾"
  if (state.phase === "resuming") return "等待恢复"
  return "处理中"
}
