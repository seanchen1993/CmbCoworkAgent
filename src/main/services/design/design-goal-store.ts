import { getDb, saveToDisk } from "../../db"
import { runSchemaMigration } from "../../db/schema-migration"
import type {
  DesignGoalBaseline,
  DesignGoalCheckpoint,
  DesignGoalEvent,
  DesignGoalEventKind,
  DesignGoalState
} from "../../../shared/design-goal"

interface GoalRow {
  design_session_id: string
  goal_id: string
  active_window_id: string
  objective: string
  completion_condition: string
  status: string
  mode: string
  turns_used: number
  max_turns: number
  last_verdict: string | null
  last_reason: string | null
  paused_reason: string | null
  consecutive_parse_failures: number
  ledger_json: string
  baseline_json: string
  current_stage: string | null
  model_id: string | null
  created_at: number
  updated_at: number
}

const clone = <T>(value: T): T => structuredClone(value)

function ensureSchema(database = getDb()): void {
  const db = database
  runSchemaMigration(db, "design-goals-v1", () => {
    db.run(`
      CREATE TABLE IF NOT EXISTS design_session_goals (
        design_session_id TEXT PRIMARY KEY,
        goal_id TEXT NOT NULL,
        active_window_id TEXT NOT NULL,
        objective TEXT NOT NULL,
        completion_condition TEXT NOT NULL,
        status TEXT NOT NULL CHECK (status IN ('active','paused','complete')),
        mode TEXT NOT NULL CHECK (mode IN ('html','vector')),
        turns_used INTEGER NOT NULL DEFAULT 0,
        max_turns INTEGER NOT NULL DEFAULT 15,
        last_verdict TEXT,
        last_reason TEXT,
        paused_reason TEXT,
        consecutive_parse_failures INTEGER NOT NULL DEFAULT 0,
        ledger_json TEXT NOT NULL,
        baseline_json TEXT NOT NULL,
        current_stage TEXT,
        model_id TEXT,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS design_session_goal_events (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        design_session_id TEXT NOT NULL,
        goal_id TEXT,
        active_window_id TEXT,
        kind TEXT NOT NULL,
        message TEXT NOT NULL,
        stage TEXT,
        baseline_json TEXT,
        checkpoint_json TEXT,
        run_id TEXT,
        created_at INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS design_session_goal_events_order
        ON design_session_goal_events(design_session_id, id DESC);
    `)
  })
}

function parseJson<T>(value: unknown, fallback: T): T {
  if (typeof value !== "string" || !value) return fallback
  try {
    return JSON.parse(value) as T
  } catch {
    return fallback
  }
}

function normalizeBaseline(value: unknown): DesignGoalBaseline {
  const record = value && typeof value === "object" ? (value as Record<string, unknown>) : {}
  return {
    artifactRevision: Number.isFinite(Number(record.artifactRevision)) ? Number(record.artifactRevision) : 0,
    tweakRevision: Number.isFinite(Number(record.tweakRevision)) ? Number(record.tweakRevision) : 0,
    canvasRevision: Number.isFinite(Number(record.canvasRevision)) ? Number(record.canvasRevision) : 0
  }
}

function rowToGoal(row: GoalRow): DesignGoalState {
  return {
    designSessionId: String(row.design_session_id),
    goalId: String(row.goal_id),
    activeWindowId: String(row.active_window_id),
    objective: String(row.objective),
    completionCondition: String(row.completion_condition || row.objective),
    status: row.status === "complete" || row.status === "active" ? row.status : "paused",
    mode: row.mode === "vector" ? "vector" : "html",
    turnsUsed: Number(row.turns_used || 0),
    maxTurns: Number(row.max_turns || 15),
    lastVerdict:
      row.last_verdict === "complete" || row.last_verdict === "continue" || row.last_verdict === "blocked"
        ? row.last_verdict
        : null,
    lastReason: row.last_reason == null ? null : String(row.last_reason),
    pausedReason: row.paused_reason == null ? null : String(row.paused_reason),
    consecutiveParseFailures: Number(row.consecutive_parse_failures || 0),
    ledger: parseJson(row.ledger_json, { progress: [], evidence: [], blockers: [] }),
    baseline: normalizeBaseline(parseJson(row.baseline_json, {})),
    currentStage:
      row.current_stage === "brief" || row.current_stage === "structure" || row.current_stage === "visual" ||
      row.current_stage === "content" || row.current_stage === "validation" || row.current_stage === "audit"
        ? row.current_stage
        : null,
    modelId: row.model_id == null ? null : String(row.model_id),
    createdAt: Number(row.created_at || Date.now()),
    updatedAt: Number(row.updated_at || Date.now())
  }
}

export class DesignGoalStore {
  constructor(private readonly db = getDb()) {
    ensureSchema(this.db)
  }

  get(designSessionId: string): DesignGoalState | null {
    ensureSchema(this.db)
    const statement = this.db.prepare(`SELECT design_session_id, goal_id, active_window_id,
      objective, completion_condition, status, mode, turns_used, max_turns,
      last_verdict, last_reason, paused_reason, consecutive_parse_failures,
      ledger_json, baseline_json, current_stage, model_id, created_at, updated_at
      FROM design_session_goals WHERE design_session_id = ?`)
    statement.bind([designSessionId])
    try {
      return statement.step() ? rowToGoal(statement.getAsObject() as unknown as GoalRow) : null
    } finally {
      statement.free()
    }
  }

  upsert(goal: DesignGoalState, persist = true): DesignGoalState {
    ensureSchema(this.db)
    this.db.run(
      `INSERT INTO design_session_goals (
        design_session_id, goal_id, active_window_id, objective, completion_condition, status, mode,
        turns_used, max_turns, last_verdict, last_reason, paused_reason, consecutive_parse_failures,
        ledger_json, baseline_json, current_stage, model_id, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(design_session_id) DO UPDATE SET
        goal_id=excluded.goal_id, active_window_id=excluded.active_window_id,
        objective=excluded.objective, completion_condition=excluded.completion_condition,
        status=excluded.status, mode=excluded.mode, turns_used=excluded.turns_used,
        max_turns=excluded.max_turns, last_verdict=excluded.last_verdict,
        last_reason=excluded.last_reason, paused_reason=excluded.paused_reason,
        consecutive_parse_failures=excluded.consecutive_parse_failures,
        ledger_json=excluded.ledger_json, baseline_json=excluded.baseline_json,
        current_stage=excluded.current_stage, model_id=excluded.model_id,
        created_at=excluded.created_at, updated_at=excluded.updated_at`,
      [
        goal.designSessionId,
        goal.goalId,
        goal.activeWindowId,
        goal.objective,
        goal.completionCondition,
        goal.status,
        goal.mode,
        goal.turnsUsed,
        goal.maxTurns,
        goal.lastVerdict,
        goal.lastReason,
        goal.pausedReason,
        goal.consecutiveParseFailures,
        JSON.stringify(goal.ledger),
        JSON.stringify(goal.baseline),
        goal.currentStage,
        goal.modelId,
        goal.createdAt,
        goal.updatedAt
      ]
    )
    if (persist) saveToDisk()
    return clone(this.get(goal.designSessionId) ?? goal)
  }

  delete(designSessionId: string): void {
    ensureSchema(this.db)
    this.db.run("DELETE FROM design_session_goals WHERE design_session_id = ?", [designSessionId])
    this.db.run("DELETE FROM design_session_goal_events WHERE design_session_id = ?", [designSessionId])
    saveToDisk()
  }

  appendEvent(input: Omit<DesignGoalEvent, "id">, checkpoint?: DesignGoalCheckpoint, persist = true): DesignGoalEvent {
    ensureSchema(this.db)
    const baseline = input.baseline ? JSON.stringify(input.baseline) : null
    const checkpointJson = checkpoint ? JSON.stringify(checkpoint) : null
    this.db.run(
      `INSERT INTO design_session_goal_events (
        design_session_id, goal_id, active_window_id, kind, message, stage,
        baseline_json, checkpoint_json, run_id, created_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        input.designSessionId,
        input.goalId,
        input.activeWindowId,
        input.kind,
        input.message.slice(0, 2_000),
        input.stage ?? null,
        baseline,
        checkpointJson,
        input.runId ?? null,
        input.createdAt
      ]
    )
    const row = this.db.exec("SELECT last_insert_rowid() AS id")[0]?.values[0]?.[0]
    if (persist) saveToDisk()
    return { ...clone(input), id: Number(row ?? Date.now()) }
  }

  /** Persists a goal transition and its event in one SQLite write transaction. */
  saveTransition(
    goal: DesignGoalState,
    event?: Omit<DesignGoalEvent, "id">,
    checkpoint?: DesignGoalCheckpoint
  ): DesignGoalState {
    const saved = this.db.withImmediateWriteTransaction(() => this.saveTransitionInTransaction(goal, event, checkpoint))
    saveToDisk()
    return saved
  }

  /**
   * Persists a goal transition while the caller already owns the SQLite write
   * transaction. This is intentionally separate from saveTransition so a
   * DesignSessionStore.save() hook can commit the session and goal together.
   */
  saveTransitionInTransaction(
    goal: DesignGoalState,
    event?: Omit<DesignGoalEvent, "id">,
    checkpoint?: DesignGoalCheckpoint
  ): DesignGoalState {
    const next = this.upsert(goal, false)
    if (event) this.appendEvent(event, checkpoint, false)
    return next
  }

  getEvents(designSessionId: string, limit = 200): DesignGoalEvent[] {
    ensureSchema(this.db)
    const rows = this.db.exec(
      `SELECT id, design_session_id, goal_id, active_window_id, kind, message, stage,
              baseline_json, checkpoint_json, run_id, created_at
         FROM design_session_goal_events
        WHERE design_session_id = ?
        ORDER BY id DESC LIMIT ?`,
      [designSessionId, Math.max(1, Math.min(200, Math.floor(limit)))]
    )[0]?.values ?? []
    return rows.reverse().map((row) => {
      const values = row as unknown[]
      return {
        id: Number(values[0]),
        designSessionId: String(values[1]),
        goalId: values[2] == null ? null : String(values[2]),
        activeWindowId: values[3] == null ? null : String(values[3]),
        kind: String(values[4]) as DesignGoalEventKind,
        message: String(values[5]),
        stage: values[6] == null ? undefined : String(values[6]) as DesignGoalEvent["stage"],
        baseline: values[7] == null ? undefined : normalizeBaseline(parseJson(values[7], {})),
        checkpointId: values[8] == null ? undefined : parseJson<Partial<DesignGoalCheckpoint>>(values[8], { id: "" }).id,
        runId: values[9] == null ? undefined : String(values[9]),
        createdAt: Number(values[10] || Date.now())
      }
    })
  }

  latestCheckpoint(designSessionId: string): DesignGoalCheckpoint | null {
    ensureSchema(this.db)
    const row = this.db.exec(
      "SELECT checkpoint_json FROM design_session_goal_events WHERE design_session_id = ? AND checkpoint_json IS NOT NULL ORDER BY id DESC LIMIT 1",
      [designSessionId]
    )[0]?.values[0]?.[0]
    return row == null ? null : parseJson<DesignGoalCheckpoint | null>(row, null)
  }

  listActive(): DesignGoalState[] {
    ensureSchema(this.db)
    const rows = this.db.exec(`SELECT design_session_id, goal_id, active_window_id,
      objective, completion_condition, status, mode, turns_used, max_turns,
      last_verdict, last_reason, paused_reason, consecutive_parse_failures,
      ledger_json, baseline_json, current_stage, model_id, created_at, updated_at
      FROM design_session_goals WHERE status = 'active'`)[0]?.values ?? []
    return rows.map((row) => rowToGoal(Object.fromEntries([
      "design_session_id", "goal_id", "active_window_id", "objective", "completion_condition", "status", "mode",
      "turns_used", "max_turns", "last_verdict", "last_reason", "paused_reason", "consecutive_parse_failures",
      "ledger_json", "baseline_json", "current_stage", "model_id", "created_at", "updated_at"
    ].map((key, index) => [key, (row as unknown[])[index]])) as unknown as GoalRow))
  }

  pauseActiveGoalsForRuntimeRestore(reason = "runtime restored active design goal", now = Date.now()): number {
    ensureSchema(this.db)
    const statement = this.db.prepare(`SELECT design_session_id, goal_id, active_window_id,
      objective, completion_condition, status, mode, turns_used, max_turns,
      last_verdict, last_reason, paused_reason, consecutive_parse_failures,
      ledger_json, baseline_json, current_stage, model_id, created_at, updated_at
      FROM design_session_goals WHERE status = 'active'`)
    let count = 0
    try {
      while (statement.step()) {
        const goal = rowToGoal(statement.getAsObject() as unknown as GoalRow)
      const paused = { ...goal, status: "paused" as const, pausedReason: reason, updatedAt: now }
      this.upsert(paused, false)
      this.appendEvent(
        {
          designSessionId: goal.designSessionId,
          goalId: goal.goalId,
          activeWindowId: goal.activeWindowId,
          kind: "runtime_restored",
          message: "Design Goal 已暂停，原因是应用恢复运行。",
          baseline: goal.baseline,
          createdAt: now
        },
        undefined,
        false
      )
      count += 1
      }
    } finally {
      statement.free()
    }
    if (count) saveToDisk()
    return count
  }
}

