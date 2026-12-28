/**
 * LangGraph graph-step budget for every explicitly streamed Cmb agent runtime.
 *
 * This is a graph-step limit, not a tool-call limit: one model/tool cycle can
 * consume multiple steps. Keep it centralized so every Cmb agent runtime uses
 * the same product-level budget.
 */
export const AGENT_GRAPH_RECURSION_LIMIT_DEFAULT = 4_000
export const AGENT_GRAPH_RECURSION_LIMIT_MIN = 25
export const AGENT_GRAPH_RECURSION_LIMIT_MAX = 100_000

export const WORKFLOW_WORKTREE_TIMEOUT_MINUTES_DEFAULT = 3
export const WORKFLOW_WORKTREE_TIMEOUT_MINUTES_MIN = 1
export const WORKFLOW_WORKTREE_TIMEOUT_MINUTES_MAX = 120
export const WORKFLOW_WORKTREE_REMOVE_TIMEOUT_MINUTES_DEFAULT = 1
export const WORKFLOW_WORKTREE_REMOVE_TIMEOUT_MINUTES_MIN = 1
export const WORKFLOW_WORKTREE_REMOVE_TIMEOUT_MINUTES_MAX = 10

export type AnomalyMode = "off" | "shadow" | "active"
export interface DecisionFeatures {
  streamReview: boolean
  turnCompletion: boolean
  tool: boolean
  hooks: boolean
}
export const DECISION_FEATURES_DEFAULT: DecisionFeatures = {
  streamReview: false,
  turnCompletion: false,
  tool: false,
  hooks: false
}

export type AgentToolStrategy = "standard" | "shell-first" | "shell-first-relaxed"
export const AGENT_TOOL_STRATEGY_DEFAULT: AgentToolStrategy = "standard"

// Each run captures these signals once. Re-enabling never revives a cancelled check.
function detectorSwitch(initial: boolean) {
  let controller = initial ? new AbortController() : undefined
  return {
    get: () => controller?.signal,
    configure(enabled: boolean): boolean {
      if (enabled) controller ??= new AbortController()
      else {
        controller?.abort()
        controller = undefined
      }
      return enabled
    }
  }
}

export const { get: getRepetitionGuard, configure: configureRepetitionGuard } = detectorSwitch(true)
export const { get: getGarbledGuard, configure: configureGarbledGuard } = detectorSwitch(false)

// Disabling one automatic check must leave the other check's in-flight request alone.
const streamReview = detectorSwitch(false)
const turnCompletion = detectorSwitch(false)

export function getReviewFeatureSignals() {
  return { streamReview: streamReview.get(), turnCompletion: turnCompletion.get() }
}

let automaticReview = new AbortController()

export function getAutomaticReviewSignal(): AbortSignal {
  return automaticReview.signal
}

export function invalidateAutomaticReviews(): void {
  automaticReview.abort()
  automaticReview = new AbortController()
}

export interface AgentRuntimeSettings {
  repetitionGuardEnabled?: boolean
  garbledGuardEnabled?: boolean
  toolStrategy: AgentToolStrategy
  decisionFeatures: DecisionFeatures
  recursionLimit: number
  workflowWorktreeTimeoutMinutes: number
  workflowWorktreeRemoveTimeoutMinutes: number
}

let configuredAgentGraphRecursionLimit = AGENT_GRAPH_RECURSION_LIMIT_DEFAULT
let configuredAgentToolStrategy: AgentToolStrategy = AGENT_TOOL_STRATEGY_DEFAULT
let configuredDecisionFeatures: DecisionFeatures = DECISION_FEATURES_DEFAULT
let configuredWorkflowWorktreeTimeoutMinutes = WORKFLOW_WORKTREE_TIMEOUT_MINUTES_DEFAULT
let configuredWorkflowWorktreeRemoveTimeoutMinutes =
  WORKFLOW_WORKTREE_REMOVE_TIMEOUT_MINUTES_DEFAULT

export function isAgentToolStrategy(value: unknown): value is AgentToolStrategy {
  return value === "standard" || value === "shell-first" || value === "shell-first-relaxed"
}

export function normalizeAgentToolStrategy(value: unknown): AgentToolStrategy {
  return isAgentToolStrategy(value) ? value : AGENT_TOOL_STRATEGY_DEFAULT
}

export function configureAgentToolStrategy(value: unknown): AgentToolStrategy {
  configuredAgentToolStrategy = normalizeAgentToolStrategy(value)
  return configuredAgentToolStrategy
}

export function getAgentToolStrategy(): AgentToolStrategy {
  return configuredAgentToolStrategy
}

export function isDecisionFeatures(value: unknown): value is DecisionFeatures {
  if (!value || typeof value !== "object") return false
  const { streamReview, turnCompletion, tool, hooks } = value as Partial<DecisionFeatures>
  return (
    typeof streamReview === "boolean" &&
    typeof turnCompletion === "boolean" &&
    typeof tool === "boolean" &&
    typeof hooks === "boolean"
  )
}

export function normalizeDecisionFeatures(value: unknown): DecisionFeatures {
  return isDecisionFeatures(value) ? value : DECISION_FEATURES_DEFAULT
}

export function configureDecisionFeatures(value: unknown): DecisionFeatures {
  const features = normalizeDecisionFeatures(value)
  streamReview.configure(features.streamReview)
  turnCompletion.configure(features.turnCompletion)
  configuredDecisionFeatures = features
  return configuredDecisionFeatures
}

export function getDecisionFeatures(): DecisionFeatures {
  return configuredDecisionFeatures
}

export function isAgentGraphRecursionLimit(value: unknown): value is number {
  return (
    typeof value === "number" &&
    Number.isSafeInteger(value) &&
    value >= AGENT_GRAPH_RECURSION_LIMIT_MIN &&
    value <= AGENT_GRAPH_RECURSION_LIMIT_MAX
  )
}

export function normalizeAgentGraphRecursionLimit(value: unknown): number {
  return isAgentGraphRecursionLimit(value) ? value : AGENT_GRAPH_RECURSION_LIMIT_DEFAULT
}

export function configureAgentGraphRecursionLimit(value: unknown): number {
  configuredAgentGraphRecursionLimit = normalizeAgentGraphRecursionLimit(value)
  return configuredAgentGraphRecursionLimit
}

export function getAgentGraphRecursionLimit(): number {
  return configuredAgentGraphRecursionLimit
}

export function isWorkflowWorktreeTimeoutMinutes(value: unknown): value is number {
  return (
    typeof value === "number" &&
    Number.isSafeInteger(value) &&
    value >= WORKFLOW_WORKTREE_TIMEOUT_MINUTES_MIN &&
    value <= WORKFLOW_WORKTREE_TIMEOUT_MINUTES_MAX
  )
}

export function normalizeWorkflowWorktreeTimeoutMinutes(value: unknown): number {
  return isWorkflowWorktreeTimeoutMinutes(value) ? value : WORKFLOW_WORKTREE_TIMEOUT_MINUTES_DEFAULT
}

export function configureWorkflowWorktreeTimeoutMinutes(value: unknown): number {
  configuredWorkflowWorktreeTimeoutMinutes = normalizeWorkflowWorktreeTimeoutMinutes(value)
  return configuredWorkflowWorktreeTimeoutMinutes
}

export function getWorkflowWorktreeTimeoutMinutes(): number {
  return configuredWorkflowWorktreeTimeoutMinutes
}

export function getWorkflowWorktreeTimeoutMs(): number {
  return configuredWorkflowWorktreeTimeoutMinutes * 60_000
}

export function isWorkflowWorktreeRemoveTimeoutMinutes(value: unknown): value is number {
  return (
    typeof value === "number" &&
    Number.isSafeInteger(value) &&
    value >= WORKFLOW_WORKTREE_REMOVE_TIMEOUT_MINUTES_MIN &&
    value <= WORKFLOW_WORKTREE_REMOVE_TIMEOUT_MINUTES_MAX
  )
}

export function normalizeWorkflowWorktreeRemoveTimeoutMinutes(value: unknown): number {
  return isWorkflowWorktreeRemoveTimeoutMinutes(value)
    ? value
    : WORKFLOW_WORKTREE_REMOVE_TIMEOUT_MINUTES_DEFAULT
}

export function configureWorkflowWorktreeRemoveTimeoutMinutes(value: unknown): number {
  configuredWorkflowWorktreeRemoveTimeoutMinutes =
    normalizeWorkflowWorktreeRemoveTimeoutMinutes(value)
  return configuredWorkflowWorktreeRemoveTimeoutMinutes
}

export function getWorkflowWorktreeRemoveTimeoutMinutes(): number {
  return configuredWorkflowWorktreeRemoveTimeoutMinutes
}

export function getWorkflowWorktreeRemoveTimeoutMs(): number {
  return configuredWorkflowWorktreeRemoveTimeoutMinutes * 60_000
}
