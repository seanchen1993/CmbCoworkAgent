/**
 * Display-only bounding of a workflow subagent's "values" snapshot before it crosses IPC
 * or is written to its sidecar. Pure (no electron) so it is unit-testable.
 *
 * Design — three independent bounds so no input shape can spike the main process or
 * produce an unbounded payload:
 *  - We do NOT `JSON.stringify` the whole messages array and then trim. We tail-slice to
 *    the last N messages FIRST, then walk each message truncating over-long strings AS WE
 *    READ THEM — a multi-MB tool arg is sliced in place; a giant intermediate string is
 *    never materialized.
 *  - Truncation applies to strings ANYWHERE — message content, tool-call args,
 *    tool_call_chunks, additional_kwargs, … — so the biggest fields can't bypass the cap.
 *  - A hard TOTAL char budget caps the whole payload regardless of shape (e.g. an object with
 *    millions of tiny fields, or a tree of empty arrays/objects — every container also costs
 *    budget, not just leaf chars). The walk keeps the NEWEST messages and stops once the budget
 *    is spent, so the recent activity the user is looking at always survives.
 */

import { createHash } from "node:crypto"
import { commandExitStatus } from "../../../shared/command-result"
import { MESSAGE_PROVIDER_SOURCE_ID_METADATA_KEY } from "../../../shared/message-role-collision"
import {
  WORKFLOW_AGENT_SNAPSHOT_CONTENT_CAP,
  WORKFLOW_PRECEDING_PROMPT_INDEX_KEY
} from "../../../shared/workflow-agent-snapshot"

export { WORKFLOW_AGENT_SNAPSHOT_CONTENT_CAP }
export const WORKFLOW_AGENT_SNAPSHOT_MAX_MESSAGES = 400
export const WORKFLOW_AGENT_SNAPSHOT_TOTAL_CAP = 1_000_000
const WORKFLOW_AGENT_SNAPSHOT_MAX_DEPTH = 12
const WORKFLOW_AGENT_SNAPSHOT_MAX_ARRAY = 2_000
const WORKFLOW_IDENTITY_PREFIX = "cmb-workflow-id:sha256:"

type SnapshotField = "message" | "metadata" | "tool-calls" | "tool-call" | "identity"

interface SnapshotBudget {
  left: number
}

export interface WorkflowAgentDisplaySnapshot {
  messages: readonly unknown[]
  retryPromptIndex?: number
}

function truncateString(value: string): string {
  return value.length > WORKFLOW_AGENT_SNAPSHOT_CONTENT_CAP
    ? `${value.slice(0, WORKFLOW_AGENT_SNAPSHOT_CONTENT_CAP)}\n…[truncated ${
        value.length - WORKFLOW_AGENT_SNAPSHOT_CONTENT_CAP
      } chars]`
    : value
}

// Keep a verified command footer in the display snapshot. Never copy extra stdout
// from the tail, or exceed the original cap when this snapshot is serialized again.
function boundCommandContent(value: string): string {
  const tail = value.slice(-256)
  const start = tail.lastIndexOf("\n[Command ")
  if (start < 0 || !commandExitStatus(tail)) return value
  const footer = tail.slice(start)
  const keep = WORKFLOW_AGENT_SNAPSHOT_CONTENT_CAP - footer.length - 32 // truncation notice
  const omitted = value.length - footer.length - keep
  return `${value.slice(0, keep)}\n…[truncated ${omitted} chars]${footer}`
}

function snapshotField(parent: SnapshotField | undefined, key: string): SnapshotField | undefined {
  if (parent === "message") {
    if (key === "kwargs") return "message"
    if (key === "additional_kwargs") return "metadata"
    if (key === "tool_call_id" || key === "id") return "identity"
  }
  if (parent === "message" || parent === "metadata") {
    if (key === "tool_calls" || key === "tool_call_chunks") return "tool-calls"
  }
  if (parent === "metadata" && key === MESSAGE_PROVIDER_SOURCE_ID_METADATA_KEY) return "identity"
  if (parent === "tool-call" && key === "id") return "identity"
  return undefined
}

function boundIdentity(value: string): string {
  if (
    value.length <= WORKFLOW_AGENT_SNAPSHOT_CONTENT_CAP &&
    !value.startsWith(WORKFLOW_IDENTITY_PREFIX)
  ) {
    return value
  }
  // Hash UTF-16 code units in bounded chunks, including lone surrogates.
  const hash = createHash("sha256")
  for (let start = 0; start < value.length; start += 4096) {
    hash.update(value.slice(start, start + 4096), "utf16le")
  }
  return WORKFLOW_IDENTITY_PREFIX + hash.digest("hex")
}

/** Recursively copy a serialized message value, truncating over-long strings in place,
 * capping array length + nesting depth, and decrementing a shared TOTAL char budget so
 * the whole payload is bounded regardless of breadth. Honors `toJSON` (LangChain
 * serializables) so instances serialize the same shape `JSON.stringify` would — but
 * truncated as we go, so we never build a giant intermediate string. */
export function boundedCloneSnapshotValue(
  value: unknown,
  depth: number,
  budget: SnapshotBudget,
  field?: SnapshotField
): unknown {
  if (budget.left <= 0) return undefined
  if (typeof value === "string") {
    const capped = field === "identity" ? boundIdentity(value) : truncateString(value)
    budget.left -= capped.length
    return capped
  }
  if (value === null || typeof value !== "object") {
    budget.left -= 8
    return value
  }
  if (depth >= WORKFLOW_AGENT_SNAPSHOT_MAX_DEPTH) return undefined
  const serializable = value as { toJSON?: unknown }
  if (typeof serializable.toJSON === "function") {
    return boundedCloneSnapshotValue(
      (serializable.toJSON as () => unknown)(),
      depth + 1,
      budget,
      field
    )
  }
  if (Array.isArray(value)) {
    // The container itself costs budget: a tree of empty arrays has no leaf chars and would
    // otherwise bypass the total cap, so without this the budget bounds leaf CONTENT but not node
    // COUNT (a tool can return a huge nested-empty structure). Charging per container makes the
    // "caps the whole payload regardless of shape" invariant actually hold.
    budget.left -= 2
    const capped =
      value.length > WORKFLOW_AGENT_SNAPSHOT_MAX_ARRAY
        ? value.slice(value.length - WORKFLOW_AGENT_SNAPSHOT_MAX_ARRAY)
        : value
    const out: unknown[] = []
    for (const item of capped) {
      if (budget.left <= 0) break
      out.push(
        boundedCloneSnapshotValue(
          item,
          depth + 1,
          budget,
          field === "tool-calls" ? "tool-call" : undefined
        )
      )
    }
    return out
  }
  const out: Record<string, unknown> = {}
  budget.left -= 2 // the container itself costs budget too (empty objects deduct nothing per-key) — see the array branch
  // for...in iterates keys lazily — unlike Object.keys() it does NOT materialize the full
  // key array up front, so a pathologically wide object can't spike before the per-key
  // budget loop stops it.
  const record = value as Record<string, unknown>
  for (const key in record) {
    if (!Object.prototype.hasOwnProperty.call(record, key)) continue
    if (budget.left <= 0) break
    budget.left -= key.length
    let child = record[key]
    if (
      field === "message" &&
      key === "content" &&
      typeof child === "string" &&
      child.length > WORKFLOW_AGENT_SNAPSHOT_CONTENT_CAP &&
      record.name === "execute" &&
      typeof record.tool_call_id === "string" &&
      record.tool_call_id
    ) {
      child = boundCommandContent(child)
    }
    out[key] = boundedCloneSnapshotValue(child, depth + 1, budget, snapshotField(field, key))
  }
  return out
}

/** Bound a "values" snapshot's `messages` for the wire/sidecar (display-only; returns
 * undefined when there is nothing to show). Tail-slices to the last N messages, then
 * bound-clones from NEWEST to oldest under a shared total budget — so the cost and the
 * payload are both bounded, and if the budget runs out it's the oldest messages that drop
 * (the recent activity always survives). Never throws. */
export function serializeWorkflowAgentSnapshotMessages(snapshot: unknown): unknown[] | undefined {
  if (typeof snapshot !== "object" || snapshot === null) return undefined
  const { messages: raw, retryPromptIndex } = snapshot as Partial<WorkflowAgentDisplaySnapshot>
  if (!Array.isArray(raw) || raw.length === 0) return undefined
  const oldestIndex = Math.max(0, raw.length - WORKFLOW_AGENT_SNAPSHOT_MAX_MESSAGES)
  const budget: SnapshotBudget = { left: WORKFLOW_AGENT_SNAPSHOT_TOTAL_CAP }
  try {
    const keptNewestFirst: unknown[] = []
    for (let index = raw.length - 1; index >= oldestIndex; index -= 1) {
      if (budget.left <= 0) break
      const cloned = boundedCloneSnapshotValue(raw[index], 0, budget, "message")
      // The budget can cut through a message's role or provider tuple. Keep
      // the newest activity, but omit a partial older row from the window.
      if (budget.left <= 0 && keptNewestFirst.length > 0) break
      keptNewestFirst.push(cloned)
    }
    // Carry the prompt boundary even if the message-count or byte cap removed the prompt.
    const offset = raw.length - keptNewestFirst.length
    const precedingPromptIndex =
      typeof retryPromptIndex === "number" &&
      Number.isSafeInteger(retryPromptIndex) &&
      retryPromptIndex > 0 &&
      retryPromptIndex < offset
        ? retryPromptIndex
        : undefined
    return keptNewestFirst
      .reverse()
      .map((message, index) =>
        annotateSnapshotIndexForRenderer(
          message,
          offset + index,
          index === 0 ? precedingPromptIndex : undefined
        )
      )
  } catch {
    return undefined
  }
}

/** Renderer's stable fallback message-id key — MUST match electron-transport.ts's
 * WORKER_SNAPSHOT_INDEX_MESSAGE_KEY and the main chat's key in agent.ts, or the fallback id won't
 * line up and the renderer falls back to the (drifting) array index. */
const WORKER_SNAPSHOT_INDEX_MESSAGE_KEY = "cmb_worker_snapshot_index"

/** Stamp a CLONED snapshot message with its absolute pre-tail-slice index in
 * additional_kwargs.cmb_worker_snapshot_index. The arg is a fresh bounded-clone, so we build new
 * wrappers (no source mutation) and spend only a few extra chars per message (negligible vs the
 * display cap). Non-object clones (shouldn't happen for messages) pass through untouched. */
function annotateSnapshotIndexForRenderer(
  cloned: unknown,
  absoluteIndex: number,
  precedingPromptIndex: number | undefined
): unknown {
  if (!cloned || typeof cloned !== "object" || Array.isArray(cloned)) return cloned
  const record = cloned as Record<string, unknown>
  const kwargs =
    record.kwargs && typeof record.kwargs === "object" && !Array.isArray(record.kwargs)
      ? (record.kwargs as Record<string, unknown>)
      : {}
  const additionalKwargs =
    kwargs.additional_kwargs &&
    typeof kwargs.additional_kwargs === "object" &&
    !Array.isArray(kwargs.additional_kwargs)
      ? (kwargs.additional_kwargs as Record<string, unknown>)
      : {}
  return {
    ...record,
    kwargs: {
      ...kwargs,
      additional_kwargs: {
        ...additionalKwargs,
        [WORKER_SNAPSHOT_INDEX_MESSAGE_KEY]: absoluteIndex,
        ...(precedingPromptIndex !== undefined && {
          [WORKFLOW_PRECEDING_PROMPT_INDEX_KEY]: precedingPromptIndex
        })
      }
    }
  }
}
