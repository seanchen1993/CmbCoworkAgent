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

export type ObserveTool = (call: ToolInvocation) => (phase: ToolPhase) => void

/** Only the active tool batch. Plain data for the context bridge, no arguments or results. */
export interface AgentToolBatch {
  parentId: string
  provider_source_id?: string
  provider_occurrence?: number
  slots: Array<{ slot: number; callId: string; phase: ToolPhase }>
}

export type ObserveChildTool = (owner: string, call: ToolInvocation) => (phase: ToolPhase) => void
