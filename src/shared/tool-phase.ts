/** Transient desktop observation only. Never a receipt, permission or checkpoint. */
export type ToolPhase = "admitting" | "running" | "resuming" | "awaiting_approval" | "declined"
  | "settled" | "not_started"

export interface ToolInvocation {
  parentId: string
  callId: string
  slot: number
  /** Main graph tools node, used only to route its live ToolMessage. */
  checkpointNs?: string
  provider_source_id?: string
  provider_occurrence?: number
}

/** A late subscriber can know a call returned before its full result is loaded.
 * These display hints never stand in for the result or authorize an action. */
export type ToolDisplayPhase = ToolPhase | "returned" | "failed"

type Batch = Pick<ToolInvocation, "parentId" | "provider_source_id" | "provider_occurrence">

export function sameToolBatch(previous: Batch | undefined, next: Batch): boolean {
  return previous?.parentId === next.parentId &&
    previous.provider_source_id === next.provider_source_id &&
    previous.provider_occurrence === next.provider_occurrence
}

export type ObserveTool = (call: ToolInvocation) => (phase: ToolPhase) => void

/** Only the active tool batch. Plain data for the context bridge, no arguments or results. */
export interface AgentToolBatch {
  parentId: string
  provider_source_id?: string
  provider_occurrence?: number
  slots: Array<{ slot: number; callId: string; phase: ToolPhase }>
}

export type ObserveChildTool = (owner: string, call: ToolInvocation) => (phase: ToolPhase) => void
