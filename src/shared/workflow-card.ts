// Keep the same number of recent compact cards across live display and cold history.
export const WORKFLOW_CARD_LIMIT = 8

export interface WorkflowCardAttempt {
  callOrdinal: number
  receiptOrdinal: number
  resumed: boolean
}

export interface ArchivedWorkflowCard {
  runId: string
  resumed?: boolean
  startedAtMs: number
  status: "completed" | "error" | "aborted"
  phases: string[]
  currentPhase: string | null
  agents: Array<{
    agentIndex: number
    label: string
    phase: string | null
    status: "running" | "completed" | "error" | "cached"
    outputTokens: number
    durationMs: number
    error?: string
  }>
  error?: string
  warning?: string
  worktreeCount?: number
}
