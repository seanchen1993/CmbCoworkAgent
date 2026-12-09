import type { Message } from "../types"
import { areMessageRenderFieldsEqual } from "./message-render-stability"

function sameWorkflowMessage(left: Message, right: Message): boolean {
  return (
    areMessageRenderFieldsEqual(left, right) &&
    left.provider_source_id === right.provider_source_id &&
    left.provider_occurrence === right.provider_occurrence &&
    left.tool_call_id === right.tool_call_id &&
    left.name === right.name &&
    left.status === right.status &&
    left.is_error === right.is_error
  )
}

/**
 * Workflow frames are complete, bounded snapshots (400 messages / 1M characters),
 * not token deltas with a proven unchanged prefix. Inspect every slot so an older
 * correction, replacement or reorder cannot leave stale text on screen.
 *
 * The workflow converter synthesizes created_at on each conversion. Ignore that
 * receipt time when reusing otherwise unchanged rows so identical frames and
 * unchanged history stop at the memo boundary. Scope reuse to the focused agent.
 */
export function createWorkflowAgentMessageProjector(): (
  incoming: readonly Message[],
  scope: string,
  detachedWindowEnd?: number | null
) => Message[] {
  let previousScope: string | undefined
  let previous: Message[] = []

  return (incoming, scope, detachedWindowEnd = null) => {
    if (scope !== previousScope) {
      previousScope = scope
      previous = incoming.slice()
      return previous
    }

    let next: Message[] | undefined
    for (let index = 0; index < incoming.length; index += 1) {
      const message = incoming[index]
      const existing = previous[index]
      // A detached page uses the offscreen tail only to associate tool receipts.
      // When the reader returns, the current snapshot supplies the latest reply.
      if (
        detachedWindowEnd !== null && index >= detachedWindowEnd && index === incoming.length - 1 &&
        existing?.role === "assistant" && message.role === "assistant" &&
        existing.id === message.id && !existing.tool_calls?.length && !message.tool_calls?.length
      ) continue
      if (existing && sameWorkflowMessage(existing, message)) continue
      next ??= previous.slice(0, incoming.length)
      next[index] = message
    }
    if (!next && incoming.length === previous.length) return previous

    // A shorter snapshot can consist entirely of unchanged rows. Preserve those
    // objects, but never mutate a previously published array during replacement.
    previous = next ?? previous.slice(0, incoming.length)
    return previous
  }
}

/** The bubble reads live text. The compact layout only needs its visibility and
 * reasoning/tool structure. Inline think blocks may change both as text arrives. */
export function workflowAgentLayoutMessages(
  previous: Message[] | undefined, incoming: Message[], isTailWindow: boolean
): Message[] {
  if (!previous || previous === incoming || previous.length !== incoming.length) return incoming
  const last = incoming.length - 1
  // On an older page every source row must still be identical.
  if (last < 0 || previous[last] === incoming[last] || !isTailWindow) {
    return incoming.every((row, index) => row === previous[index]) ? previous : incoming
  }
  const before = previous[last]
  const after = incoming[last]
  const hasOrdinaryBody = (row: Message) => row.role === "assistant" && !row.tool_calls?.length &&
    typeof row.content === "string" && /\S/.test(row.content) && !/<\/?think>/i.test(row.content)
  if (!hasOrdinaryBody(before) || !hasOrdinaryBody(after) || before.end_at !== after.end_at ||
      !sameWorkflowMessage(before, { ...after, content: before.content })) return incoming
  return incoming.every((row, index) => index === last || row === previous[index]) ? previous : incoming
}
