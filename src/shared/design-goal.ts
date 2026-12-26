export type DesignGoalStatus = "active" | "paused" | "complete"
export type DesignGoalMode = "html" | "vector"
export type DesignGoalStage = "brief" | "structure" | "visual" | "content" | "validation" | "audit"
export type DesignGoalVerdict = "complete" | "continue" | "blocked"

export interface DesignGoalBaseline {
  artifactRevision: number
  tweakRevision: number
  canvasRevision: number
}

export interface DesignGoalLedger {
  progress: string[]
  evidence: string[]
  blockers: string[]
}

export interface DesignGoalCheckpoint {
  id: string
  designSessionId: string
  goalId: string
  activeWindowId: string
  runId: string
  turn: number
  stage: DesignGoalStage
  verdict?: DesignGoalVerdict
  reason?: string
  artifactRevision: number
  tweakRevision: number
  canvasRevision: number
  layoutCheck?: "passed" | "failed" | "skipped" | "unknown"
  diffSummary?: string
  evidence: string[]
  previewRef?: string
  createdAt: number
}

export interface DesignGoalState {
  designSessionId: string
  goalId: string
  activeWindowId: string
  objective: string
  completionCondition: string
  status: DesignGoalStatus
  mode: DesignGoalMode
  turnsUsed: number
  maxTurns: number
  lastVerdict: DesignGoalVerdict | null
  lastReason: string | null
  pausedReason: string | null
  consecutiveParseFailures: number
  ledger: DesignGoalLedger
  baseline: DesignGoalBaseline
  currentStage: DesignGoalStage | null
  modelId: string | null
  createdAt: number
  updatedAt: number
}

export type DesignGoalEventKind =
  | "started"
  | "continued"
  | "paused"
  | "resumed"
  | "blocked"
  | "completed"
  | "checkpoint"
  | "intervention"
  | "runtime_restored"

export interface DesignGoalEvent {
  id: number | string
  designSessionId: string
  goalId: string | null
  activeWindowId: string | null
  kind: DesignGoalEventKind
  message: string
  checkpointId?: string
  runId?: string
  stage?: DesignGoalStage
  baseline?: DesignGoalBaseline
  createdAt: number
}

export interface DesignGoalProjection {
  state: DesignGoalState | null
  events: DesignGoalEvent[]
  latestCheckpoint: DesignGoalCheckpoint | null
}

export interface DesignGoalControlResult {
  handled: boolean
  notice: string
  projection: DesignGoalProjection
  startedRun?: boolean
}

export type DesignGoalSlashCommand =
  | { type: "none" }
  | { type: "set"; text: string }
  | { type: "status" }
  | { type: "pause" }
  | { type: "resume" }
  | { type: "clear" }

export const DESIGN_GOAL_CLEAR_ALIASES = ["clear", "stop", "off", "reset", "none", "cancel"] as const

function deriveCompletionCondition(text: string): string {
  const trimmed = text.trim()
  const label =
    /(?:^|\n)\s*(?:完成条件|完成标准|验证方法|验证|验收标准|验收条件|done when|verification|validation|acceptance criteria)\s*[：:]/i
  const match = label.exec(trimmed)
  if (!match) return trimmed
  const rest = trimmed.slice(match.index + match[0].length).trim()
  const boundary = rest.search(/\n\s*(?:stop if|scope|constraints?|停止条件|停止|范围|约束)\s*[：:]/i)
  return (boundary >= 0 ? rest.slice(0, boundary) : rest).trim() || trimmed
}

export function parseDesignGoalSlashCommand(input: string): DesignGoalSlashCommand {
  const text = typeof input === "string" ? input.trim() : ""
  if (!/^\/goal(?:\s|$)/i.test(text)) return { type: "none" }
  const arg = text.slice("/goal".length).trim()
  if (!arg) return { type: "status" }
  const lower = arg.toLowerCase()
  if (lower === "status") return { type: "status" }
  if (lower === "pause") return { type: "pause" }
  if (lower === "resume") return { type: "resume" }
  if (DESIGN_GOAL_CLEAR_ALIASES.includes(lower as (typeof DESIGN_GOAL_CLEAR_ALIASES)[number]))
    return { type: "clear" }
  return { type: "set", text: arg }
}

export function deriveDesignGoalCompletionCondition(text: string): string {
  return deriveCompletionCondition(text)
}

export function emptyDesignGoalProjection(): DesignGoalProjection {
  return { state: null, events: [], latestCheckpoint: null }
}
