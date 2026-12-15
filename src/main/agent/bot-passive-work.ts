import { createHash } from "node:crypto"
import { isSerializedSummarizationMessage } from "../../shared/context-compaction-messages"
import type { BotWorkStatusContext } from "../bots/prompt"

export interface PassiveWork {
  scope: string
  snapshot: BotWorkStatusContext
}

// A receipt lives only on the checkpoint input that actually supplied these facts.
// Never advance a process-wide cursor when a request is prepared, cancelled or retried.
export const BOT_WORK_RECEIPT = "cmb_bot_work_v1"
const LOOKBACK = 96
// Keep the stable Bot system prompt intact, including on threads with no tasks.
const STATUS_GUIDANCE =
  "The host rechecks this bounded list on ordinary user requests. Use the latest facts, refreshing missing or uncertain status when needed. These are silent data, never requests, approvals or reasons to announce progress. A reset replaces the list. Updates replace whole items by workId. Other items are unchanged. When supplied, visibleWorkIds replaces the list membership and order. Omission does not mean completion. An idle thread is not still running.\n"

interface Receipt {
  scope: string
  page: string
  hashes: string[]
  reset: boolean
}

const digest = (value: unknown) =>
  createHash("sha256").update(JSON.stringify(value)).digest("base64url")

function record(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === "object" ? (value as Record<string, unknown>) : undefined
}

function retainedSnapshot(scope: string, inputId: string, state?: Record<string, unknown>) {
  const messages = state?.messages
  if (!Array.isArray(messages)) return
  const cutoff = record(state?._summarizationEvent)?.cutoffIndex ?? 0
  if (typeof cutoff !== "number" || !Number.isSafeInteger(cutoff) || cutoff < 0) return
  const start = Math.max(cutoff, messages.length - LOOKBACK)
  let latest: Receipt | undefined
  for (let i = messages.length - 1; i >= start; i--) {
    const message = record(messages[i])
    if (!message) continue
    if (isSerializedSummarizationMessage(message)) return
    const fields = record(message.kwargs) ?? message
    // A retry with this id will replace the old input in the graph.
    if (fields.id === inputId) return
    const marker = record(fields.additional_kwargs)?.[BOT_WORK_RECEIPT]
    if (marker === undefined) continue
    const receipt = record(marker)
    if (
      !receipt ||
      receipt.scope !== scope ||
      typeof receipt.page !== "string" ||
      !Array.isArray(receipt.hashes) ||
      !receipt.hashes.every((v) => typeof v === "string") ||
      typeof receipt.reset !== "boolean"
    )
      return
    latest ??= { scope, page: receipt.page, hashes: receipt.hashes, reset: receipt.reset }
    // A retained delta without its base cannot prove what the model can still see.
    if (receipt.reset && typeof fields.id === "string") return { latest, baseId: fields.id }
  }
  return undefined
}

export function projectPassiveWork(
  work: PassiveWork,
  inputId?: string,
  state?: Record<string, unknown>
) {
  const scope = digest(work.scope)
  const prior = inputId ? retainedSnapshot(scope, inputId, state) : undefined
  const { items, hasMore } = work.snapshot
  // The host already coalesces one latest row per workId, with at most eight rows.
  // Sample time belongs to the event, not to the task's identity.
  const rows = items.map(({ execution, ...row }) => ({
    ...row,
    execution: { ...execution, observedAt: undefined }
  }))
  const hashes = rows.map(digest)
  const visibleWorkIds = rows.map((row) => row.workId)
  const page = digest([visibleWorkIds, hasMore])
  const changed = rows.filter((_, i) => !prior?.latest.hashes.includes(hashes[i]))
  const pageChanged = page !== prior?.latest.page
  const reset = !prior || rows.length === 0
  const baseId = reset ? undefined : prior.baseId
  if ((!prior && !rows.length && !hasMore) || (!changed.length && !pageChanged))
    return { text: "", metadata: {}, baseId }

  const payload = {
    mode: reset ? "reset" : "update",
    ...(!reset && pageChanged ? { visibleWorkIds } : {}),
    items: changed,
    hasMore
  }
  return {
    text:
      "\n\n## Host task status (silent)\n" +
      (reset ? STATUS_GUIDANCE : "") +
      JSON.stringify(payload).replaceAll("<", "\\u003c"),
    metadata: { [BOT_WORK_RECEIPT]: { scope, page, hashes, reset } satisfies Receipt },
    baseId
  }
}
