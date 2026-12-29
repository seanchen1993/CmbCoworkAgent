import { DatabaseSync } from "node:sqlite"
import { describe, expect, it } from "vitest"
import { NativeSqliteAdapter } from "../../db/native-sqlite-adapter"
import { DesignGoalStore } from "./design-goal-store"
import type { DesignGoalCheckpoint, DesignGoalState } from "../../../shared/design-goal"
import { createDesignState, type DesignSessionSnapshot } from "../../../shared/managed-design-session"
import { DesignSessionStore } from "./session-store"

function goal(): DesignGoalState {
  return {
    designSessionId: "ds_goal_store",
    goalId: "goal-1",
    activeWindowId: "window-1",
    objective: "完成一个登录页面",
    completionCondition: "页面可验证并保存",
    status: "active",
    mode: "html",
    turnsUsed: 0,
    maxTurns: 3,
    lastVerdict: null,
    lastReason: null,
    pausedReason: null,
    consecutiveParseFailures: 0,
    ledger: { progress: [], evidence: [], blockers: [] },
    baseline: { artifactRevision: 1, tweakRevision: 0, canvasRevision: 0 },
    currentStage: "structure",
    modelId: "design-model",
    createdAt: 1,
    updatedAt: 1
  }
}

describe("DesignGoalStore", () => {
  it("creates the schema, round-trips state, checkpoints, and runtime restore pause", () => {
    const db = new NativeSqliteAdapter(new DatabaseSync(":memory:"))
    try {
      const store = new DesignGoalStore(db)
      const saved = store.upsert(goal(), false)
      expect(saved).toMatchObject({ designSessionId: "ds_goal_store", status: "active" })
      const checkpoint: DesignGoalCheckpoint = {
        id: "checkpoint-1",
        designSessionId: saved.designSessionId,
        goalId: saved.goalId,
        activeWindowId: saved.activeWindowId,
        runId: "run-1",
        turn: 1,
        stage: "structure",
        artifactRevision: 2,
        tweakRevision: 1,
        canvasRevision: 0,
        layoutCheck: "passed",
        diffSummary: "新增登录表单",
        evidence: ["artifactRevision=2"],
        previewRef: "/tmp/preview.png#sha256=hash",
        createdAt: 2
      }
      store.appendEvent({
        designSessionId: saved.designSessionId,
        goalId: saved.goalId,
        activeWindowId: saved.activeWindowId,
        kind: "checkpoint",
        message: "checkpoint",
        checkpointId: checkpoint.id,
        baseline: checkpoint,
        createdAt: 2
      }, checkpoint, false)
      expect(store.latestCheckpoint(saved.designSessionId)).toMatchObject({ id: checkpoint.id })
      expect(store.getEvents(saved.designSessionId)).toHaveLength(1)
      expect(store.getEvents(saved.designSessionId)[0].message).toBe("checkpoint")
      expect(JSON.stringify(store.latestCheckpoint(saved.designSessionId))).not.toContain("data:image")
      expect(store.pauseActiveGoalsForRuntimeRestore("应用恢复", 3)).toBe(1)
      expect(store.get(saved.designSessionId)).toMatchObject({ status: "paused", pausedReason: "应用恢复" })
    } finally {
      db.close()
    }
  })

  it("rolls back the coupled session and goal writes when the transaction hook fails", () => {
    const db = new NativeSqliteAdapter(new DatabaseSync(":memory:"))
    try {
      const sessionStore = new DesignSessionStore(db)
      const goalStore = new DesignGoalStore(db)
      const snapshot: DesignSessionSnapshot = {
        id: "ds_atomic",
        seq: 0,
        meta: { id: "ds_atomic", title: "原始", createdAt: 1, updatedAt: 1 },
        state: { ...createDesignState(), html: "<html><body>原始</body></html>" },
        workspacePath: "/workspace",
        activeRunId: null,
        lastSeenSeq: 0
      }
      sessionStore.save(snapshot, [{ type: "created" }])
      const savedGoal = goalStore.upsert(goal(), false)
      const next = { ...snapshot, seq: 1, state: { ...snapshot.state, inputValue: "应回滚" } }
      expect(() => sessionStore.save(next, [{ type: "edited" }], undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined, {
        afterSaveInTransaction: () => {
          goalStore.saveTransitionInTransaction({ ...savedGoal, status: "paused", pausedReason: "应回滚", updatedAt: 2 })
          throw new Error("coupled failure")
        }
      })).toThrow("coupled failure")
      expect(sessionStore.get("ds_atomic")?.state.inputValue).toBe("")
      expect(goalStore.get(savedGoal.designSessionId)?.status).toBe("active")
    } finally {
      db.close()
    }
  })
})
