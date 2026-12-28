/** Transient desktop observation only. Never a receipt, permission or checkpoint. */
export type ToolPhase = "admitting" | "running" | "resuming" | "awaiting_approval" | "declined"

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
