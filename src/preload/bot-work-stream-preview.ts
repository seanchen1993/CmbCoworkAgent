import type { IpcRenderer, IpcRendererEvent } from "electron"
import { sameToolBatch, type ToolDisplayPhase, type ToolInvocation } from "../shared/tool-phase"
import type { SchedulerRendererEvent } from "../main/agent/stream-converter"

type Delta = Extract<SchedulerRendererEvent, { type: "message-delta" }>
const MAX_PREVIEWS = 64
const MAX_TEXT = 32 * 1024

type Activity = { threadId: string; type: string; botPreview?: "reply" | "tools" }

/** Retain the current batch's display metadata until a thread is opened.
 * Only original work previews also keep text. Never buffer tool arguments or results. */
export function createBotWorkStreamPreview(ipc: IpcRenderer) {
  const pending = new Map<string, { read(): SchedulerRendererEvent[]; stop(): void }>()
  ipc.on("scheduler:thread-activity", (_event, activity: Activity) => {
    const { threadId, type } = activity
    if (type === "done" || type === "error") {
      pending.get(threadId)?.stop()
      return
    }
    if (type !== "started") return
    pending.get(threadId)?.stop()
    if (!activity.botPreview) return
    const channel = `scheduler:stream:${threadId}`
    if (ipc.listenerCount(channel)) return
    // Only preview memory is bounded. The Host continues to run every task.
    if (pending.size >= MAX_PREVIEWS) pending.values().next().value?.stop()
    let latest: Delta | undefined
    let batch: ToolInvocation | undefined
    const calls = new Map<string, { invocation: ToolInvocation; toolPhase: ToolDisplayPhase }>()
    const receive = (_: IpcRendererEvent, event: SchedulerRendererEvent) => {
      if (event.type === "custom" && event.data.type === "tool_phase") {
        const { invocation, toolPhase } = event.data as { invocation: ToolInvocation; toolPhase: ToolDisplayPhase }
        if (!invocation?.callId || !invocation.parentId || !toolPhase) return
        if (!sameToolBatch(batch, invocation)) calls.clear()
        batch = invocation
        calls.set(invocation.callId, { invocation, toolPhase })
      } else if (event.type === "tool-message" && !event.subagentId) {
        const call = calls.get(event.toolCallId)
        if (call) call.toolPhase = event.isError ? "failed" : "returned"
      } else if (event.type === "custom" && event.data.type === "stream_retry_reset") {
        calls.clear()
        latest = undefined
      } else if (event.type === "message-delta" && !event.subagentId && activity.botPreview === "reply") {
        if (!event.content) return
        const prior = latest?.id === event.id && latest.provider_occurrence === event.provider_occurrence ? latest.content : ""
        const content = event.contentMode === "snapshot" ? event.content : prior + event.content
        if (content.length > MAX_TEXT) { stop(); return }
        latest = { type: "message-delta", id: event.id, content, contentMode: "snapshot",
          provider_source_id: event.provider_source_id, provider_occurrence: event.provider_occurrence }
      } else if ((event.type === "full-messages" || event.type === "turn-messages") &&
          latest && event.messages.some(message => message.id === latest?.id)) {
        latest = undefined
      } else if (event.type === "custom" &&
          (event.data.type === "message_id_alias" || event.data.type === "current_run_user_injected")) {
        latest = undefined
      }
    }
    const stop = () => {
      ipc.removeListener(channel, receive)
      pending.delete(threadId)
    }
    pending.set(threadId, {
      read: () => [
        ...(latest ? [latest] : []),
        ...Array.from(calls.values(), call => ({
          type: "custom" as const, data: { type: "tool_phase", ...call }
        }))
      ],
      stop
    })
    ipc.on(channel, receive)
  })
  return (threadId: string) => {
    const entry = pending.get(threadId)
    entry?.stop()
    return entry?.read() ?? []
  }
}
