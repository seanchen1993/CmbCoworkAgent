import { v4 as uuid } from "uuid"
import { displayGoalPausedReason, GOAL_WAITING_FOR_USER_INPUT_REASON_PREFIX } from "../../../shared/goal-paused-reason"
import { createNewGoal, normalizeGoalLedger } from "./goal-store"
import type { GoalContext, GoalJudgeDecision, GoalLedger, GoalTurnOutcome, ThreadGoal } from "./types"

const MAX_CONSECUTIVE_PARSE_FAILURES = 3
const MAX_LEDGER_ITEMS = 30
const MAX_EVALUATOR_REASON_CHARS = 1_200

export interface GoalStateMachineOptions {
  now?: number
}

export type GoalDecisionState =
  | { kind: "complete"; goal: ThreadGoal; reason: string }
  | { kind: "blocked"; goal: ThreadGoal; reason: string; needsUserInput: boolean }
  | { kind: "continue"; goal: ThreadGoal; reason: string }

export function truncateGoalText(text: string, maxChars: number): string {
  if (text.length <= maxChars) return text
  const headChars = Math.floor(maxChars * 0.65)
  const tailChars = Math.floor(maxChars * 0.25)
  return `${text.slice(0, headChars)}...(truncated ${text.length - headChars - tailChars} chars)...${text.slice(-tailChars)}`
}

export function sanitizeGoalReason(reason: string | undefined, fallback: string): string {
  const trimmed = (reason || "").trim()
  return truncateGoalText(trimmed || fallback, MAX_EVALUATOR_REASON_CHARS)
}

export function sanitizeGoalJudgeReason(decision: GoalJudgeDecision): string {
  if (decision.parseFailed) return "评估器输出格式无效，本轮按未完成继续处理。"
  return sanitizeGoalReason(decision.reason, "No evaluator reason provided.")
}

export function appendGoalLedgerItems(existing: string[], incoming: string[] | undefined): string[] {
  if (!incoming || incoming.length === 0) return existing
  const seen = new Set(existing.map((item) => item.trim()).filter(Boolean))
  const next = [...existing]
  for (const item of incoming) {
    const trimmed = String(item).trim()
    if (!trimmed || seen.has(trimmed)) continue
    seen.add(trimmed)
    next.push(trimmed)
  }
  return next.slice(-MAX_LEDGER_ITEMS)
}

export function mergeGoalLedger(
  ledger: GoalLedger,
  patch: Partial<GoalLedger> | undefined,
  options: { preserveBlockers?: boolean } = {}
): GoalLedger {
  const normalized = normalizeGoalLedger(ledger)
  return {
    progress: appendGoalLedgerItems(normalized.progress, patch?.progress),
    evidence: appendGoalLedgerItems(normalized.evidence, patch?.evidence),
    blockers: appendGoalLedgerItems(
      options.preserveBlockers === true ? normalized.blockers : [],
      patch?.blockers
    )
  }
}

export function createGoalState(
  threadId: string,
  text: string,
  maxTurns: number,
  context?: GoalContext,
  now?: number
): ThreadGoal {
  return createNewGoal({ threadId, text, maxTurns, context, now })
}

export function pauseGoalState(
  goal: ThreadGoal | null,
  reason = "paused",
  now = Date.now()
): ThreadGoal | null {
  if (!goal || goal.status !== "active") return goal
  return { ...goal, status: "paused", pausedReason: reason, updatedAt: now }
}

export function resumeGoalState(
  goal: ThreadGoal | null,
  options: { resetActiveWindow?: boolean } = {},
  now = Date.now()
): ThreadGoal | null {
  if (!goal || goal.status === "complete") return goal
  if (goal.status === "active" && !options.resetActiveWindow) return goal
  return {
    ...goal,
    status: "active",
    turnsUsed: 0,
    pausedReason: null,
    lastReason: null,
    consecutiveParseFailures: 0,
    ledger: { ...goal.ledger, blockers: [] },
    activeWindowId: uuid(),
    createdAt: now,
    updatedAt: now
  }
}

export function recordGoalDecisionState(
  current: ThreadGoal | null,
  decision: GoalJudgeDecision,
  options: { expectedGoalId?: string; expectedActiveWindowId?: string } = {},
  now = Date.now()
): GoalDecisionState | null {
  if (!current || current.status !== "active") return null
  if (options.expectedGoalId && current.goalId !== options.expectedGoalId) return null
  if (options.expectedActiveWindowId && current.activeWindowId !== options.expectedActiveWindowId)
    return null

  const turnsUsed = current.turnsUsed + 1
  const reason = sanitizeGoalJudgeReason(decision)
  const parseFailures = decision.parseFailed ? current.consecutiveParseFailures + 1 : 0
  const base: ThreadGoal = {
    ...current,
    turnsUsed,
    lastVerdict: decision.verdict,
    lastReason: reason,
    consecutiveParseFailures: parseFailures,
    ledger: mergeGoalLedger(current.ledger, decision.ledgerPatch, {
      preserveBlockers: decision.verdict === "blocked"
    }),
    updatedAt: now
  }

  if (decision.verdict === "complete") {
    return { kind: "complete", goal: { ...base, status: "complete", pausedReason: null }, reason }
  }

  if (decision.verdict === "blocked") {
    const needsUserInput = decision.blockerType === "needs_user_input"
    return {
      kind: "blocked",
      goal: {
        ...base,
        status: "paused",
        pausedReason: needsUserInput
          ? `${GOAL_WAITING_FOR_USER_INPUT_REASON_PREFIX}${reason}`
          : reason
      },
      reason,
      needsUserInput
    }
  }

  if (parseFailures >= MAX_CONSECUTIVE_PARSE_FAILURES) {
    const pausedReason = `Evaluator returned invalid JSON ${parseFailures} turns in a row.`
    return {
      kind: "blocked",
      goal: { ...base, status: "paused", pausedReason },
      reason: displayGoalPausedReason(pausedReason) || pausedReason,
      needsUserInput: false
    }
  }

  if (turnsUsed >= current.maxTurns) {
    const pausedReason = `Turn budget exhausted (${turnsUsed}/${current.maxTurns}).`
    return {
      kind: "blocked",
      goal: { ...base, status: "paused", pausedReason },
      reason: displayGoalPausedReason(pausedReason) || pausedReason,
      needsUserInput: false
    }
  }

  return { kind: "continue", goal: base, reason }
}

export function goalDecisionStateToOutcome(
  result: GoalDecisionState,
  continuationPrompt?: string,
  elapsedSeconds = 0
): GoalTurnOutcome {
  if (result.kind === "complete") {
    return {
      goal: result.goal,
      shouldContinue: false,
      notice: `✓ Goal 已完成 (${elapsedSeconds}s · ${result.goal.turnsUsed} 轮)：${result.reason}`
    }
  }
  if (result.kind === "blocked") {
    return {
      goal: result.goal,
      shouldContinue: false,
      notice: result.needsUserInput
        ? `Goal 等待补充信息：${result.reason}。补充信息后请发送 /goal resume；停止请发送 /goal clear。`
        : `Goal 已暂停：${displayGoalPausedReason(result.goal.pausedReason) || result.reason}`
    }
  }
  return {
    goal: result.goal,
    shouldContinue: true,
    continuationPrompt,
    notice: `继续 Goal (${result.goal.turnsUsed}/${result.goal.maxTurns})：${result.reason}`
  }
}
