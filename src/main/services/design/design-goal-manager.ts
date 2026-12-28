import { v4 as uuid } from "uuid"
import { displayGoalPausedReason } from "../../../shared/goal-paused-reason"
import {
  deriveDesignGoalCompletionCondition,
  emptyDesignGoalProjection,
  type DesignGoalBaseline,
  type DesignGoalCheckpoint,
  type DesignGoalEvent,
  type DesignGoalProjection,
  type DesignGoalStage,
  type DesignGoalState
} from "../../../shared/design-goal"
import type { DesignRunRequest, DesignSessionSnapshot } from "../../../shared/managed-design-session"
import type { GoalJudgeDecision, GoalTurnOutcome, ThreadGoal } from "../../agent/goals/types"
import { recordGoalDecisionState, sanitizeGoalReason } from "../../agent/goals/goal-state-machine"
import { buildGoalContinuationPrompt, validateGoalText } from "../../agent/goals/goal-manager"
import { DesignGoalStore } from "./design-goal-store"
import { designModeTelemetry } from "./design-mode-telemetry"

const DEFAULT_MAX_TURNS = 15

const clone = <T>(value: T): T => structuredClone(value)

export function designGoalBaseline(snapshot: DesignSessionSnapshot): DesignGoalBaseline {
  return {
    artifactRevision: snapshot.state.artifactRevision ?? 0,
    tweakRevision: snapshot.state.tweaks?.revision ?? 0,
    canvasRevision: snapshot.state.canvas?.revision ?? 0
  }
}

export function designGoalToThreadGoal(goal: DesignGoalState): ThreadGoal {
  return {
    threadId: goal.designSessionId,
    goalId: goal.goalId,
    activeWindowId: goal.activeWindowId,
    objective: goal.objective,
    completionCondition: goal.completionCondition,
    context: {},
    status: goal.status,
    turnsUsed: goal.turnsUsed,
    maxTurns: goal.maxTurns,
    lastVerdict: goal.lastVerdict,
    lastReason: goal.lastReason,
    pausedReason: goal.pausedReason,
    consecutiveParseFailures: goal.consecutiveParseFailures,
    ledger: clone(goal.ledger),
    createdAt: goal.createdAt,
    updatedAt: goal.updatedAt
  }
}

function fromThreadGoal(goal: ThreadGoal, current: DesignGoalState): DesignGoalState {
  return {
    ...current,
    goalId: goal.goalId,
    activeWindowId: goal.activeWindowId,
    objective: goal.objective,
    completionCondition: goal.completionCondition,
    status: goal.status,
    turnsUsed: goal.turnsUsed,
    maxTurns: goal.maxTurns,
    lastVerdict:
      goal.lastVerdict === "complete" || goal.lastVerdict === "continue" || goal.lastVerdict === "blocked"
        ? goal.lastVerdict
        : null,
    lastReason: goal.lastReason,
    pausedReason: goal.pausedReason,
    consecutiveParseFailures: goal.consecutiveParseFailures,
    ledger: clone(goal.ledger),
    createdAt: goal.createdAt,
    updatedAt: goal.updatedAt
  }
}

export class DesignGoalManager {
  private onChange?: (designSessionId: string) => void

  constructor(
    private readonly store: DesignGoalStore = new DesignGoalStore(),
    onChange?: (designSessionId: string) => void
  ) {
    this.onChange = onChange
  }

  setOnChange(onChange?: (designSessionId: string) => void): void {
    this.onChange = onChange
  }

  private notify(designSessionId: string): void {
    this.onChange?.(designSessionId)
  }

  get(designSessionId: string): DesignGoalState | null {
    return this.store.get(designSessionId)
  }

  getActive(designSessionId: string): DesignGoalState | null {
    const goal = this.get(designSessionId)
    return goal?.status === "active" ? goal : null
  }

  projection(designSessionId: string): DesignGoalProjection {
    return {
      state: this.get(designSessionId),
      events: this.store.getEvents(designSessionId),
      latestCheckpoint: this.store.latestCheckpoint(designSessionId)
    }
  }

  events(designSessionId: string, limit = 200): DesignGoalEvent[] {
    return this.store.getEvents(designSessionId, limit)
  }

  set(
    snapshot: DesignSessionSnapshot,
    text: string,
    options: { maxTurns?: number; now?: number } = {}
  ): DesignGoalState {
    const objective = validateGoalText(text)
    const now = options.now ?? Date.now()
    const state: DesignGoalState = {
      designSessionId: snapshot.id,
      goalId: uuid(),
      activeWindowId: uuid(),
      objective,
      completionCondition: deriveDesignGoalCompletionCondition(objective),
      status: "active",
      mode: snapshot.state.canvas || snapshot.state.outputMode === "vector" ? "vector" : "html",
      turnsUsed: 0,
      maxTurns: Math.max(1, Math.floor(options.maxTurns ?? DEFAULT_MAX_TURNS)),
      lastVerdict: null,
      lastReason: null,
      pausedReason: null,
      consecutiveParseFailures: 0,
      ledger: { progress: [], evidence: [], blockers: [] },
      baseline: designGoalBaseline(snapshot),
      currentStage: snapshot.state.canvas || snapshot.state.html ? "structure" : "brief",
      modelId: snapshot.state.selectedModelId ?? null,
      createdAt: now,
      updatedAt: now
    }
    const saved = this.store.saveTransition(state, {
      designSessionId: snapshot.id,
      goalId: state.goalId,
      activeWindowId: state.activeWindowId,
      kind: "started",
      message: "Design Goal 已启动。",
      stage: state.currentStage ?? undefined,
      baseline: state.baseline,
      createdAt: now
    })
    designModeTelemetry.goalStarted({ designSessionId: saved.designSessionId, goalId: saved.goalId, mode: saved.mode, stage: saved.currentStage ?? "brief", turnsUsed: saved.turnsUsed })
    this.notify(saved.designSessionId)
    return saved
  }

  pause(designSessionId: string, reason: string, snapshot?: DesignSessionSnapshot): DesignGoalState | null {
    const current = this.getActive(designSessionId)
    if (!current) return this.get(designSessionId)
    const now = Date.now()
    const paused = { ...current, status: "paused" as const, pausedReason: reason, updatedAt: now,
      ...(snapshot ? { baseline: designGoalBaseline(snapshot) } : {}) }
    const saved = this.store.saveTransition(paused, {
      designSessionId,
      goalId: paused.goalId,
      activeWindowId: paused.activeWindowId,
      kind: "paused",
      message: `Design Goal 已暂停：${displayGoalPausedReason(reason) || reason}`,
      stage: paused.currentStage ?? undefined,
      baseline: paused.baseline,
      createdAt: now
    })
    designModeTelemetry.goalPaused({ designSessionId: saved.designSessionId, goalId: saved.goalId, mode: saved.mode, stage: saved.currentStage ?? "brief", turnsUsed: saved.turnsUsed, revision: Math.max(saved.baseline.artifactRevision, saved.baseline.tweakRevision, saved.baseline.canvasRevision) })
    this.notify(saved.designSessionId)
    return saved
  }

  resume(designSessionId: string, snapshot: DesignSessionSnapshot): DesignGoalState | null {
    const current = this.get(designSessionId)
    if (!current || current.status === "complete") return current
    const now = Date.now()
    const resumed: DesignGoalState = {
      ...current,
      status: "active",
      turnsUsed: 0,
      pausedReason: null,
      lastReason: null,
      consecutiveParseFailures: 0,
      ledger: { ...current.ledger, blockers: [] },
      activeWindowId: uuid(),
      baseline: designGoalBaseline(snapshot),
      modelId: snapshot.state.selectedModelId ?? current.modelId,
      createdAt: now,
      updatedAt: now
    }
    const saved = this.store.saveTransition(resumed, {
      designSessionId,
      goalId: resumed.goalId,
      activeWindowId: resumed.activeWindowId,
      kind: "resumed",
      message: "Design Goal 已恢复，基线已按最新设计版本重建。",
      stage: resumed.currentStage ?? undefined,
      baseline: resumed.baseline,
      createdAt: now
    })
    designModeTelemetry.goalResumed({ designSessionId: saved.designSessionId, goalId: saved.goalId, mode: saved.mode, stage: saved.currentStage ?? "brief", turnsUsed: saved.turnsUsed })
    this.notify(saved.designSessionId)
    return saved
  }

  clear(designSessionId: string): void {
    const current = this.get(designSessionId)
    if (current) {
      this.store.appendEvent({
        designSessionId,
        goalId: current.goalId,
        activeWindowId: current.activeWindowId,
        kind: "paused",
        message: "Design Goal 已清除。",
        createdAt: Date.now()
      })
    }
    this.store.delete(designSessionId)
    this.notify(designSessionId)
  }

  updateStage(designSessionId: string, stage: DesignGoalStage, snapshot?: DesignSessionSnapshot): DesignGoalState | null {
    const current = this.get(designSessionId)
    if (!current) return null
    const next = this.store.upsert({
      ...current,
      currentStage: stage,
      ...(snapshot ? { baseline: designGoalBaseline(snapshot) } : {}),
      updatedAt: Date.now()
    })
    if (current.currentStage !== stage)
      this.store.appendEvent({
        designSessionId,
        goalId: next.goalId,
        activeWindowId: next.activeWindowId,
        kind: "continued",
        message: `Design Goal 进入阶段：${stage}`,
        stage,
        baseline: next.baseline,
        createdAt: Date.now()
      })
    if (current.currentStage !== stage)
      designModeTelemetry.goalStageCompleted({ designSessionId: next.designSessionId, goalId: next.goalId, mode: next.mode, stage, turnsUsed: next.turnsUsed })
    this.notify(next.designSessionId)
    return next
  }

  recordDecision(
    designSessionId: string,
    decision: GoalJudgeDecision,
    options: { expectedGoalId?: string; expectedActiveWindowId?: string; snapshot?: DesignSessionSnapshot } = {}
  ): GoalTurnOutcome | null {
    const current = this.get(designSessionId)
    const state = recordGoalDecisionState(
      current ? designGoalToThreadGoal(current) : null,
      decision,
      options
    )
    if (!state || !current) return null
    const next = fromThreadGoal(state.goal, current)
    if (options.snapshot) next.baseline = designGoalBaseline(options.snapshot)
    const kind = state.kind === "complete" ? "completed" : state.kind === "blocked" ? "blocked" : "continued"
    const saved = this.store.saveTransition(next, {
      designSessionId,
      goalId: next.goalId,
      activeWindowId: next.activeWindowId,
      kind,
      message: sanitizeGoalReason(state.reason, "Design Goal 状态已更新。"),
      stage: next.currentStage ?? undefined,
      baseline: next.baseline,
      createdAt: Date.now()
    })
    const telemetryInput = { designSessionId, goalId: saved.goalId, mode: saved.mode, stage: saved.currentStage ?? "brief", turnsUsed: saved.turnsUsed, verdict: decision.verdict, revision: Math.max(saved.baseline.artifactRevision, saved.baseline.tweakRevision, saved.baseline.canvasRevision) } as const
    if (state.kind === "complete") designModeTelemetry.goalCompleted(telemetryInput)
    else if (state.kind === "blocked") designModeTelemetry.goalBlocked(telemetryInput)
    const outcome: GoalTurnOutcome = {
      goal: designGoalToThreadGoal(saved),
      shouldContinue: state.kind === "continue",
      continuationPrompt:
        state.kind === "continue"
          ? buildGoalContinuationPrompt(designGoalToThreadGoal(saved), decision)
          : undefined,
      notice:
        state.kind === "complete"
          ? `✓ Goal 已完成：${state.reason}`
          : state.kind === "blocked"
            ? state.needsUserInput
              ? `Goal 等待补充信息：${state.reason}。补充信息后请发送 /goal resume。`
              : `Goal 已暂停：${displayGoalPausedReason(saved.pausedReason) || state.reason}`
            : `继续 Goal (${saved.turnsUsed}/${saved.maxTurns})：${state.reason}`
    }
    this.notify(saved.designSessionId)
    return outcome
  }

  recordCheckpoint(
    designSessionId: string,
    checkpoint: DesignGoalCheckpoint,
    message = "Design Goal checkpoint 已记录。"
  ): DesignGoalCheckpoint {
    const current = this.get(designSessionId)
    const event = {
      designSessionId,
      goalId: checkpoint.goalId,
      activeWindowId: checkpoint.activeWindowId,
      kind: "checkpoint" as const,
      message,
      checkpointId: checkpoint.id,
      runId: checkpoint.runId,
      stage: checkpoint.stage,
      baseline: {
        artifactRevision: checkpoint.artifactRevision,
        tweakRevision: checkpoint.tweakRevision,
        canvasRevision: checkpoint.canvasRevision
      },
      createdAt: checkpoint.createdAt
    }
    if (current) {
      this.store.saveTransition({
        ...current,
        currentStage: checkpoint.stage,
        baseline: {
          artifactRevision: checkpoint.artifactRevision,
          tweakRevision: checkpoint.tweakRevision,
          canvasRevision: checkpoint.canvasRevision
        },
        updatedAt: checkpoint.createdAt
      }, event, checkpoint)
    } else this.store.appendEvent(event, checkpoint)
    if (current)
      designModeTelemetry.goalCheckpointCreated({ designSessionId, goalId: checkpoint.goalId, mode: current.mode, stage: checkpoint.stage, turnsUsed: checkpoint.turn, revision: Math.max(checkpoint.artifactRevision, checkpoint.tweakRevision, checkpoint.canvasRevision) })
    this.notify(designSessionId)
    return checkpoint
  }

  /**
   * Write the durable run marker while DesignSessionStore.save() still owns
   * its BEGIN IMMEDIATE transaction. No notification or telemetry is emitted
   * here because the outer session commit may still roll back.
   */
  persistRunCommitInTransaction(snapshot: DesignSessionSnapshot, request?: DesignRunRequest): void {
    const goalTurn = request?.goalTurn
    if (!goalTurn) return
    const current = this.get(snapshot.id)
    if (
      !current ||
      current.status !== "active" ||
      current.goalId !== goalTurn.goalId ||
      current.activeWindowId !== goalTurn.activeWindowId
    ) return
    this.store.saveTransitionInTransaction(
      {
        ...current,
        baseline: designGoalBaseline(snapshot),
        updatedAt: Date.now()
      },
      {
        designSessionId: snapshot.id,
        goalId: current.goalId,
        activeWindowId: current.activeWindowId,
        kind: "continued",
        message: "Design Goal run 已与设计会话原子提交。",
        stage: current.currentStage ?? undefined,
        baseline: designGoalBaseline(snapshot),
        runId: snapshot.activeRunId ?? undefined,
        createdAt: Date.now()
      }
    )
  }

  pauseActiveGoalsForRuntimeRestore(reason = "runtime restored active design goal", now = Date.now()): number {
    const active = this.store.listActive()
    const count = this.store.pauseActiveGoalsForRuntimeRestore(reason, now)
    for (const goal of active) {
      const saved = this.store.get(goal.designSessionId)
      if (!saved || saved.status !== "paused") continue
      designModeTelemetry.goalPaused({
        designSessionId: saved.designSessionId,
        goalId: saved.goalId,
        mode: saved.mode,
        stage: saved.currentStage ?? "brief",
        turnsUsed: saved.turnsUsed,
        revision: Math.max(saved.baseline.artifactRevision, saved.baseline.tweakRevision, saved.baseline.canvasRevision),
        errorCode: "runtime_restore"
      })
      this.notify(saved.designSessionId)
    }
    return count
  }

  emptyProjection(): DesignGoalProjection {
    return emptyDesignGoalProjection()
  }
}

