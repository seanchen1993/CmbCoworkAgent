/**
 * Translate the agent's raw internal stream into an OpenAI-compatible
 * `chat.completion.chunk` SSE stream.
 *
 * The raw stream (what the renderer's useStream consumes) is verbose: it repeats
 * full graph-state snapshots (`mode:"values"` — todos/files/skills/messages) and
 * carries langgraph internals. External HTTP clients want the same thing the
 * OpenAI streaming API gives: assistant text deltas, tool calls, and (since we
 * execute tools server-side) tool results. Optional fields carry public reasoning
 * summaries, tool state and scoped child output without forwarding graph state.
 *
 * Emitted frames (one per SSE `data:` line):
 *   { object:"chat.completion.chunk", choices:[{ delta:{ role:"assistant" } }] }
 *   { ... choices:[{ delta:{ content:"你好" } }] }                 // text delta
 *   { ... choices:[{ delta:{ tool_calls:[{ index, id, function:{name,arguments} }] } }] }
 *   { ... choices:[{ delta:{ role:"tool", tool_call_id, name, content } }] } // tool result
 *   { ... choices:[{ delta:{}, finish_reason:"stop" }] }
 *   [DONE]
 */

import { getSerializedMessageRole } from "../ipc/stream-transcript-payload"
import { readStreamTranscriptReasoning } from "../ipc/stream-transcript-flush"
import {
  readStreamMessageWireMode,
  STREAM_MESSAGE_CONTENT_MODE_KEY,
  STREAM_TOOL_CALL_ARGS_MODE_KEY
} from "../../shared/stream-message-wire-mode"
import { resultStatus } from "./execution-status"

function extractText(content: unknown): string {
  if (typeof content === "string") return content
  if (Array.isArray(content)) {
    return content
      .filter(
        (b): b is { type: string; text: string } =>
          !!b && typeof b === "object" && (b as { type?: unknown }).type === "text"
      )
      .map((b) => b.text)
      .join("")
  }
  return ""
}

/** Stamp each JSON event at emission without mutating the renderer's shared payload. */
export function encodeSseData(payload: unknown): string {
  const data =
    payload && typeof payload === "object" && !Array.isArray(payload)
      ? { ...payload, created_at: new Date().toISOString() }
      : payload
  return `data: ${JSON.stringify(data)}\n\n`
}

export interface OpenAiStreamEncoder {
  /** Encode one raw payload to SSE text, or "" when it carries nothing useful. */
  encode(payload: unknown): string
  /** Terminal frames for a normal finish. */
  finish(): string
  /** Terminal frames for an error. */
  error(message: string): string
}

export function createOpenAiStreamEncoder(
  threadId: string,
  createdSec: number
): OpenAiStreamEncoder {
  const id = "chatcmpl-" + threadId.replace(/[^a-zA-Z0-9]/g, "").slice(0, 24)
  let model = "unknown"
  let roleSent = false
  const pending = new Map<string, { id: string; owner?: string; name?: string }>()
  const key = (owner: string | undefined, id: string) => JSON.stringify([owner, id])

  const frame = (delta: Record<string, unknown>, finishReason: string | null): string =>
    encodeSseData({
      id,
      object: "chat.completion.chunk",
      created: createdSec,
      model,
      choices: [{ index: 0, delta, finish_reason: finishReason }]
    })

  // Child deltas never enter the main assistant text or its tool index space.
  function scopedFrame(owner: string | undefined, delta: Record<string, unknown>) {
    return frame(
      owner ? { subagent: { tool_call_id: owner, status: "running", delta } } : delta,
      null
    )
  }

  function closePending() {
    const unfinished = [...pending.values()]
    pending.clear()
    return unfinished.length
      ? frame(
          {
            unfinished_tool_calls: unfinished.map(({ id, name, owner }) => ({
              id,
              name,
              subagent_id: owner,
              status: "interrupted"
            }))
          },
          null
        )
      : ""
  }

  const completedMain = new Map<string, string | undefined>()

  function toolResult(kw: Record<string, unknown>, resultId: string, owner?: string) {
    const prior = pending.get(key(owner, resultId))
    const message_id = typeof kw.id === "string" ? kw.id : undefined
    if (!owner && resultId) {
      if (
        completedMain.has(resultId) &&
        (!prior || (message_id && completedMain.get(resultId) === message_id))
      )
        return ""
      completedMain.set(resultId, message_id)
    }
    pending.delete(key(owner, resultId))
    const name = kw.name ?? prior?.name
    const status = resultStatus({
      status: kw.status,
      is_error:
        kw.is_error === true || (kw.additional_kwargs as { is_error?: boolean })?.is_error === true
    })
    return scopedFrame(owner, {
      role: "tool",
      message_id,
      tool_call_id: resultId,
      name,
      content: extractText(kw.content),
      tool_status: status,
      ...(name === "task" && { subagent: { tool_call_id: resultId, status } })
    })
  }

  // Command-returning tools (including task) can publish only a root state update.
  // Read just the pending results, never replay assistant text or other graph state.
  function snapshotResults(data: unknown) {
    const messages = (data as { messages?: unknown })?.messages
    if (!pending.size || !Array.isArray(messages)) return ""
    const results = new Map<string, Record<string, unknown>>()
    for (const msg of messages) {
      const role = getSerializedMessageRole(msg)
      if (!role) continue
      const kw = msg.kwargs ?? msg
      if (role === "user") results.clear()
      if (role === "assistant" && Array.isArray(kw.tool_calls)) {
        // A later invocation may reuse an earlier call ID in the same snapshot.
        for (const call of kw.tool_calls) results.delete(call?.id)
      }
      if (
        role !== "tool" ||
        kw.cmb_subagent_owner_tool_call_id ||
        kw.additional_kwargs?.cmb_subagent_owner_tool_call_id
      )
        continue
      const id = kw.tool_call_id
      if (typeof id !== "string") continue
      const prior = pending.get(key(undefined, id))
      if (!prior || (kw.name && prior.name && kw.name !== prior.name)) continue
      results.set(id, kw)
    }
    return Array.from(results, ([id, kw]) => toolResult(kw, id)).join("")
  }

  return {
    encode(payload: unknown): string {
      const p = payload as { type?: string; mode?: string; data?: unknown } | null
      if (!p || p.type !== "stream") return ""
      if (p.mode === "values") return snapshotResults(p.data)
      if (p.mode !== "messages") return ""
      const arr = p.data
      if (!Array.isArray(arr) || !arr[0] || typeof arr[0] !== "object") return ""
      const msg = arr[0] as { id?: unknown; kwargs?: Record<string, unknown> }
      const meta = (arr[1] ?? {}) as Record<string, unknown>

      const cls = Array.isArray(msg.id) ? String(msg.id[msg.id.length - 1]) : ""
      const kw = msg.kwargs ?? {}

      const tool = cls.startsWith("ToolMessage") || kw.type === "tool"
      if (!tool && !cls.startsWith("AIMessage") && kw.type !== "ai") return ""
      const owner =
        typeof meta.cmb_subagent_owner_tool_call_id === "string"
          ? meta.cmb_subagent_owner_tool_call_id || undefined
          : undefined
      const ns = String(meta.langgraph_checkpoint_ns || meta.checkpoint_ns || "")
      const resultId = typeof kw.tool_call_id === "string" ? kw.tool_call_id : ""
      const prior = tool ? pending.get(key(owner, resultId)) : undefined
      // Never guess an owner from the order in which concurrent tasks started.
      // Root tools also use tools:<node>. Nested paths contain a pipe.
      const rootResult =
        /^tools:[^|]+$/.test(ns) && prior && (!kw.name || !prior.name || prior.name === kw.name)
      if (ns.includes("__worker__") || (!owner && ns.includes("tools:") && !rootResult)) {
        return ""
      }
      if (!owner) {
        if (typeof meta.ls_model_name === "string") model = meta.ls_model_name
        else if (typeof meta.model === "string") model = meta.model
      }
      const message_id = typeof kw.id === "string" ? kw.id : undefined
      if (tool) return toolResult(kw, resultId, owner)

      // Assistant text and/or tool-call deltas.
      const delta: Record<string, unknown> = {}
      if (!owner && !roleSent) {
        delta.role = "assistant"
        roleSent = true
      }
      const text = extractText(kw.content)
      const mode =
        readStreamMessageWireMode(meta[STREAM_MESSAGE_CONTENT_MODE_KEY]) ??
        (cls === "AIMessage" ? "snapshot" : "delta")
      if (text || (mode === "snapshot" && kw.content === "")) {
        delta.content = text
        delta.content_mode = mode
      }
      const reasoning = readStreamTranscriptReasoning(arr, mode)
      if (reasoning.reasoning !== undefined) {
        delta.reasoning_content = reasoning.reasoning
        delta.reasoning_mode = reasoning.reasoning_mode
      }
      const chunks = Array.isArray(kw.tool_call_chunks) ? kw.tool_call_chunks : []
      const calls = chunks.length ? chunks : Array.isArray(kw.tool_calls) ? kw.tool_calls : []
      if (calls.length) {
        delta.tool_calls = calls.flatMap((value, index) => {
          if (!value || typeof value !== "object") return []
          const call = value as Record<string, unknown>
          const id = typeof call.id === "string" ? call.id : undefined
          const name = typeof call.name === "string" ? call.name : undefined
          if (id)
            pending.set(key(owner, id), {
              id,
              name: name || pending.get(key(owner, id))?.name,
              owner
            })
          return [
            {
              index: typeof call.index === "number" ? call.index : index,
              id,
              type: "function",
              status: "running",
              arguments_mode:
                readStreamMessageWireMode(call[STREAM_TOOL_CALL_ARGS_MODE_KEY]) ??
                (chunks.length ? "delta" : "snapshot"),
              function: {
                name,
                arguments:
                  typeof call.args === "string"
                    ? call.args
                    : chunks.length
                      ? ""
                      : JSON.stringify(call.args ?? {})
              }
            }
          ]
        })
      }
      if (!Object.keys(delta).length) return ""
      return scopedFrame(owner, { ...delta, message_id })
    },
    finish(): string {
      return closePending() + frame({}, "stop") + "data: [DONE]\n\n"
    },
    error(message: string): string {
      const delta = roleSent
        ? { content: `\n[error] ${message}` }
        : { role: "assistant", content: `\n[error] ${message}` }
      return closePending() + frame(delta, "stop") + "data: [DONE]\n\n"
    }
  }
}
