import { createHash } from "node:crypto"
import { BotError } from "../../shared/bots/contracts"
import type { NativeSqliteAdapter } from "../db/native-sqlite-adapter"

export interface FeatureScope {
  botId: string
  audience: string
}
export const WORK_FEATURE_OWNER_PREFIX = "work:"
export function workFeatureOwnerId(workId: string): string {
  return `${WORK_FEATURE_OWNER_PREFIX}${workId}`
}
export function parseWorkFeatureOwnerId(id: string): string | null {
  return id.startsWith(WORK_FEATURE_OWNER_PREFIX) ? id.slice(WORK_FEATURE_OWNER_PREFIX.length) || null : null
}
export function isActiveFeatureConstraint(error: unknown): boolean {
  return error instanceof Error && error.message.includes(
    "UNIQUE constraint failed: bot_work_items.entity_type, bot_work_items.entity_id, bot_work_items.feature_slug")
}
export interface FeatureOwner extends FeatureScope {
  id: string
  workId: string
  spaceId: string | null
  projectId: string
  slug: string
  projectName: string
  title: string
}
export type FeatureOperation = "session" | "continue" | "manage" | "stop" | "interrupt" | "schedule" | "cancel_schedule"
export interface FeatureReceipt {
  id: string
  followId: string
  taskId: string
  action: FeatureOperation
  state: "starting" | "active" | "finished" | "failed"
  terminalPhase?: "stopped" | null
  threadId?: string
  runId?: string
  error?: string
  decisionId?: string
}
type Rows = (sql: string, args?: readonly unknown[]) => Record<string, unknown>[]
interface SessionClaim {
  followId: string
  incarnation: string
  nodeId?: string
}
const operationColumns =
  "id, follow_id AS followId, task_id AS taskId, action, state, thread_id AS threadId, run_id AS runId, error, terminal_phase AS terminalPhase, decision_id AS decisionId"

export class BotFeatureStore {
  constructor(
    private db: NativeSqliteAdapter,
    private rows: Rows,
    private changed: () => void,
    private now = Date.now
  ) {
    db.run(`CREATE TABLE IF NOT EXISTS bot_feature_follows (
      id TEXT PRIMARY KEY,bot_id TEXT NOT NULL,audience TEXT NOT NULL,project_id TEXT NOT NULL,
      slug TEXT NOT NULL,project_name TEXT NOT NULL,title TEXT NOT NULL,
      UNIQUE(bot_id,audience,project_id,slug));
      CREATE INDEX IF NOT EXISTS bot_feature_follows_project ON bot_feature_follows(project_id,slug);
      CREATE TABLE IF NOT EXISTS bot_feature_sessions (
      thread_id TEXT PRIMARY KEY,follow_id TEXT NOT NULL,incarnation TEXT NOT NULL,node_id TEXT);
      CREATE INDEX IF NOT EXISTS bot_feature_sessions_owner ON bot_feature_sessions(follow_id);
      CREATE TABLE IF NOT EXISTS bot_feature_ops (
      id TEXT PRIMARY KEY,follow_id TEXT NOT NULL,task_id TEXT NOT NULL,action TEXT NOT NULL,
      fingerprint TEXT NOT NULL,state TEXT NOT NULL,thread_id TEXT,run_id TEXT UNIQUE,error TEXT);
      CREATE INDEX IF NOT EXISTS bot_feature_ops_owner ON bot_feature_ops(follow_id);
      CREATE INDEX IF NOT EXISTS bot_feature_ops_retention ON bot_feature_ops(task_id,state);`)
    // Profiles from the first project-mode preview already contain these three tables.
    const extend = (table: string, columns: Record<string, string>) => {
      const existing = new Set(this.rows(`PRAGMA table_info(${table})`).map((r) => r.name))
      for (const [name, definition] of Object.entries(columns))
        if (!existing.has(name)) db.run(`ALTER TABLE ${table} ADD COLUMN ${name} ${definition}`)
    }
    extend("bot_feature_ops", {
      decision_id: "TEXT",
      decision_thread: "TEXT",
      terminal_phase: "TEXT"
    })
    db.run(`CREATE INDEX IF NOT EXISTS bot_feature_ops_history ON bot_feature_ops(follow_id) WHERE action IN ('manage','session','continue');
      CREATE INDEX IF NOT EXISTS bot_feature_ops_active ON bot_feature_ops(follow_id) WHERE action IN ('manage','session','continue') AND state IN ('starting','active');
      CREATE INDEX IF NOT EXISTS bot_feature_ops_decision ON bot_feature_ops(follow_id) WHERE action IN ('manage','session','continue') AND decision_id IS NOT NULL;
      CREATE INDEX IF NOT EXISTS bot_feature_ops_active_decision ON bot_feature_ops(follow_id) WHERE action IN ('manage','session','continue') AND decision_id IS NOT NULL AND state IN ('starting','active');`)
  }
  owner(id: string, scope?: FeatureScope): FeatureOwner {
    const workId = parseWorkFeatureOwnerId(id)
    const row = workId ? this.rows(`SELECT bot_id AS botId, audience_key AS audience, space_id AS spaceId,
      entity_id AS projectId, entity_id AS projectName, feature_slug AS slug, title
      FROM bot_work_items WHERE id=? AND detached=0 AND deleting=0
      AND entity_type='harness_project' AND entity_id IS NOT NULL AND feature_slug IS NOT NULL`, [workId])[0] : undefined
    if (!row || (scope && (row.botId !== scope.botId || row.audience !== scope.audience)))
      throw new BotError("NOT_FOUND", "当前任务未关联此 Feature")
    return { ...row, id, workId } as FeatureOwner
  }
  private touch(id: string) {
    this.db.run("UPDATE bot_work_items SET updated_at=? WHERE id=?", [this.now(), parseWorkFeatureOwnerId(id)])
    this.changed()
  }
  setDecision(op: FeatureReceipt, id: string, threadId: string, pending: boolean) {
    if (pending)
      this.db.run(
        "UPDATE bot_feature_ops SET decision_id=?,decision_thread=? WHERE id=? AND state='active'",
        [id, threadId, op.id]
      )
    else
      this.db.run(
        "UPDATE bot_feature_ops SET decision_id=NULL,decision_thread=NULL WHERE id=? AND decision_id=?",
        [op.id, id]
      )
    if (this.db.getRowsModified()) this.touch(op.followId)
  }
  private workCancelled(id: string) {
    const { workId } = this.owner(id)
    const status = this.rows("SELECT board_status FROM bot_work_items WHERE id=?", [workId])[0].board_status
    return status === "cancelled"
  }
  addSession(owner: FeatureOwner, threadId: string, incarnation: string, nodeId?: string) {
    if (this.workCancelled(owner.id))
      throw new Error("任务已取消，无法操控特性")
    this.db.run(
      `INSERT INTO bot_feature_sessions VALUES(?,?,?,?)
      ON CONFLICT(thread_id) DO UPDATE SET node_id=COALESCE(excluded.node_id,node_id)
      WHERE follow_id=excluded.follow_id AND incarnation=excluded.incarnation`,
      [threadId, owner.id, incarnation, nodeId ?? null]
    )
    if (!this.db.getRowsModified()) throw new Error("会话已属于其他对话或已被替换")
    this.touch(owner.id)
  }
  sessions(id: string) {
    return this.rows(
      "SELECT thread_id AS threadId,incarnation,node_id AS nodeId FROM bot_feature_sessions WHERE follow_id=? ORDER BY rowid DESC",
      [id]
    ) as unknown as { threadId: string; incarnation: string; nodeId?: string }[]
  }
  sessionClaims(threadIds: string[]) {
    const result = new Map<string, SessionClaim>()
    for (let i = 0; i < threadIds.length; i += 400) {
      const batch = threadIds.slice(i, i + 400)
      for (const row of this.rows(
        `SELECT thread_id,follow_id,incarnation,node_id FROM bot_feature_sessions
         WHERE thread_id IN (${batch.map(() => "?").join(",")})`,
        batch
      )) {
        result.set(String(row.thread_id), {
          followId: String(row.follow_id),
          incarnation: String(row.incarnation),
          nodeId: typeof row.node_id === "string" ? row.node_id : undefined
        })
      }
    }
    return result
  }
  requestId(taskId: string, key: string) {
    return createHash("sha256").update(JSON.stringify([taskId, key])).digest("hex")
  }
  begin(
    owner: FeatureOwner,
    taskId: string,
    key: string,
    action: FeatureOperation,
    input: unknown
  ) {
    const id = this.requestId(taskId, key)
    const hash = createHash("sha256")
      .update(JSON.stringify([owner.id, action, input]))
      .digest("hex")
    if (
      this.workCancelled(owner.id) &&
      action !== "stop" &&
      action !== "interrupt" &&
      !this.rows("SELECT 1 FROM bot_feature_ops WHERE id=?", [id]).length
    )
      throw new Error("任务已取消，无法操控特性")
    this.db.run(
      "INSERT OR IGNORE INTO bot_feature_ops(id,follow_id,task_id,action,fingerprint,state) VALUES(?,?,?,?,?,'starting')",
      [id, owner.id, taskId, action, hash]
    )
    const fresh = !!this.db.getRowsModified()
    const { fingerprint, ...record } = this.rows(
      `SELECT ${operationColumns},fingerprint FROM bot_feature_ops WHERE id=?`,
      [id]
    )[0]
    if (fingerprint !== hash) throw new Error("此请求标识已用于其他 Feature 操作")
    return { fresh, receipt: record as unknown as FeatureReceipt }
  }
  findReceipt(id: string): FeatureReceipt | undefined {
    return this.rows(`SELECT ${operationColumns} FROM bot_feature_ops WHERE id=?`, [
      id
    ])[0] as unknown as FeatureReceipt | undefined
  }
  receipt(id: string): FeatureReceipt {
    const row = this.findReceipt(id)
    if (!row) throw new Error("Feature 操作记录不存在")
    return row
  }
  active(id: string, threadId?: string, runId?: string) {
    this.db.run(
      "UPDATE bot_feature_ops SET state='active',thread_id=?,run_id=? WHERE id=? AND state='starting'",
      [threadId ?? null, runId ?? null, id]
    )
    if (!this.db.getRowsModified()) throw new Error("Feature 操作已结束")
    this.touch(this.receipt(id).followId)
  }
  // Preserve the initial session on retries even after management switches stages.
  recordStartSession(id: string, runId: string, threadId: string) {
    this.db.run(
      "UPDATE bot_feature_ops SET thread_id=? WHERE id=? AND run_id=? AND thread_id IS NULL",
      [threadId, id, runId]
    )
  }
  finish(id: string, error?: string, terminalPhase?: "stopped") {
    this.db.run(
      "UPDATE bot_feature_ops SET state=?,error=?,terminal_phase=?,decision_id=NULL,decision_thread=NULL WHERE id=? AND state IN ('starting','active')",
      [error ? "failed" : "finished", error?.slice(0, 500) ?? null, terminalPhase ?? null, id]
    )
    if (this.db.getRowsModified()) this.touch(this.receipt(id).followId)
  }
  latestRun(id: string) {
    const row = this.rows(
      "SELECT run_id FROM bot_feature_ops WHERE follow_id=? AND run_id IS NOT NULL ORDER BY rowid DESC LIMIT 1",
      [id]
    )[0]
    return row ? String(row.run_id) : undefined
  }
  operationForRun(runId: string) {
    const row = this.rows(`SELECT ${operationColumns} FROM bot_feature_ops WHERE run_id=?`, [
      runId
    ])[0]
    return row as unknown as FeatureReceipt | undefined
  }
  unfinished() {
    return this.rows(
      `SELECT ${operationColumns} FROM bot_feature_ops WHERE state IN ('starting','active')`
    ) as unknown as FeatureReceipt[]
  }
  activeFeatureProjects(): string[] {
    return this.rows(`SELECT DISTINCT entity_id FROM bot_work_items WHERE entity_type='harness_project'
      AND entity_id IS NOT NULL AND feature_slug IS NOT NULL AND detached=0 AND deleting=0
      AND board_status IN ('todo','in_progress','in_review','blocked')`).map(row => String(row.entity_id))
  }
  hasActiveFeatureOps(workId: string): boolean {
    return this.rows("SELECT 1 FROM bot_feature_ops WHERE follow_id=? AND state IN ('starting','active') LIMIT 1",
      [workFeatureOwnerId(workId)]).length > 0
  }
  deleteWorkFeatureData(workId: string) {
    const ownerId = workFeatureOwnerId(workId)
    this.db.run("DELETE FROM bot_feature_sessions WHERE follow_id=?", [ownerId])
    this.db.run("DELETE FROM bot_feature_ops WHERE follow_id=?", [ownerId])
  }
  deleteBotFeatureData(botId: string) {
    this.db.run("DELETE FROM bot_feature_sessions WHERE follow_id IN (SELECT 'work:'||id FROM bot_work_items WHERE bot_id=?)", [botId])
    this.db.run("DELETE FROM bot_feature_ops WHERE follow_id IN (SELECT 'work:'||id FROM bot_work_items WHERE bot_id=?)", [botId])
  }
}
