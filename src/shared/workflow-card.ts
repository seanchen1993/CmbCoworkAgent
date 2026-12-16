// Keep the same number of recent compact cards across live display and cold history.
export const WORKFLOW_CARD_LIMIT = 8

// Structured result previews are JSON-encoded and may be truncated at the end.
export function workflowResultIsString(agent: { resultPreview?: string; resultIsString?: boolean }): boolean {
  return agent.resultIsString ?? (typeof agent.resultPreview === "string" && agent.resultPreview.startsWith('"'))
}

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
    resultIsString?: boolean
    error?: string
  }>
  error?: string
  warning?: string
  worktreeCount?: number
}
