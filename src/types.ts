import type { UseStreamTransport } from "@langchain/langgraph-sdk/react"

export type StreamPayload = Parameters<UseStreamTransport["stream"]>[0]

export type StreamEvent = {
  id?: string
  event: string
  data: unknown
}

// Types for the IPC events from main process
export interface IPCMessage {
  id: string
  type: "human" | "ai" | "tool" | "system"
  content: string
  reasoning?: string
  tool_calls?: { id: string; name: string; args: Record<string, unknown> }[]
}

export interface IPCValuesEvent {
  type: "values"
  data: {
    messages?: IPCMessage[]
    todos?: { id?: string; content?: string; status?: string }[]
    files?: Record<string, unknown> | Array<{ path: string; is_dir?: boolean; size?: number }>
    workspacePath?: string
    subagents?: Array<{
      id?: string
      name?: string
      description?: string
      status?: string
      startedAt?: Date | string
      completedAt?: Date | string
    }>
    interrupt?: { id?: string; tool_call?: unknown }
  }
}

export interface IPCTokenEvent {
  type: "token"
  messageId: string
  token: string
}

export interface IPCToolCallEvent {
  type: "tool_call"
  messageId: string | null
  tool_calls: Array<{ id?: string; name?: string; args?: string }>
}

// Raw stream event - forwards LangGraph stream chunks directly
export interface WorkerToolPhaseEvent {
  type: "worker_tool_phases"
  workerThreadId: string
  workerTurn: number
  focusToken: string
  phases: import("./shared/tool-phase").AgentToolBatch | null
}

export type WorkerFocusEvent = IPCStreamEvent | WorkerToolPhaseEvent

export interface IPCStreamEvent {
  type: "stream"
  mode: "messages" | "values"
  data: unknown
  workerTurn?: number
  /** Replace the failed segment of this worker's live view with its committed snapshot. */
  resetWorkerDraft?: { workerThreadId: string; keepThroughId?: string; continuationId?: string }
  valuesSnapshotKind?: "full" | "append" | "tail"
  /** Main owns the decision to retain or retract this stream's open draft. */
  protectDraft?: boolean
  /** Desktop Multi registers children on actual chain start, never from a proposal. */
  deferSubagents?: boolean
}

export interface IPCDoneEvent {
  type: "done"
}

export interface IPCErrorEvent {
  type: "error"
  error: string
  message?: string
}

export interface IPCCustomEvent {
  type: "custom"
  data: Record<string, unknown>
}

export type IPCEvent =
  | IPCValuesEvent
  | IPCTokenEvent
  | IPCToolCallEvent
  | IPCStreamEvent
  | IPCDoneEvent
  | IPCErrorEvent
  | IPCCustomEvent
