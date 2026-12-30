import type { DesignRequirementOrigin } from "../../../shared/requirement-design-source"
import { createHash, randomUUID } from "node:crypto"
import { validateDesignTitle } from "../../../shared/design-title"
import { realpathSync } from "node:fs"
import { resolve } from "node:path"
import { runSchemaMigration } from "../../db/schema-migration"
import { DEFAULT_DESIGN_SESSION_SETTINGS } from "../../../shared/managed-design-session"
import { resolveAgentOutputStyle } from "../../../shared/agent-output-style"
import { invalidateDesignSessionAuthorizations } from "./session-authorizations"
import { removeDesignAttachmentScope } from "./design-attachment-store"

import type { CanvasBatchResult, CanvasSourceKind } from "../../../shared/design-canvas"
import type { DesignUiPatch } from "../../../shared/design-ui-patch"
import type { NativeSqliteAdapter } from "../../db/native-sqlite-adapter"
import type {
  DesignGroupCreateRequest,
  DesignGroupDefaults,
  DesignGroupMeta,
  DesignGroupPromoteRequest,
  DesignSessionSnapshot,
  DesignRunRequest,
  Message
} from "../../../shared/managed-design-session"
import type { DesignAppliedPatch } from "../../../shared/design-patch"
import type { TweakValues, DesignTweaksState } from "../../../shared/design-tweaks"
import {
  compareDesignSessionPosition,
  withDesignSessionOrder
} from "../../../shared/design-session-order"
import { normalizeDesignModelId } from "../../../shared/design-model-selection"
import {
  normalizeDesignGroupRoutePath,
  type DesignGroupRoute,
  type DesignPageRole
} from "../../../shared/design-group-route"
import { DesignGroupRouteStore } from "./group-route-store"
import type { DesignGateCheckpoint, DesignGateStage, DesignGateStatus } from "../../../shared/design-gates"
import type { DesignGroupDeliverable } from "../../../shared/design-group-export"

export interface DesignPatchJournal {
  id: string
  action: "apply" | "undo" | "redo"
  beforeHtml: string
  afterHtml: string
  beforeTweaks: TweakValues
  beforeOverrides?: Record<string, TweakValues[string] | null>
  afterTweaks: TweakValues
  patch: DesignAppliedPatch
  direct?: {
    full?: boolean
    before: DesignTweaksState | null
    after: DesignTweaksState | null
    keys: string[]
  }
}
export interface DesignEditReceipt {
  commandId: string
  hash: string
  revision: number
}
export interface DesignChangeHistory {
  id: string
  sessionId: string
  revision: number
  kind: "patch" | "agent" | "direct" | "canvas"
  action: string
  summary: string
  diff: Record<string, unknown>
  createdAt: number
}
export interface CanvasHead {
  source: CanvasSourceKind
  revision: number
  sha256: string
  cursor: number
  tip: number
  previewRevision: number | null
}
export interface CanvasCommit extends CanvasHead {
  runId?: string
  sectionId?: string
  baseRevision: number | null
  receipt?: { commandId: string; hash: string; result?: CanvasBatchResult }
  step?: { before: number; after: number }
  oldWorkspace?: string
  retainOldWorkspace?: boolean
}
export interface DesignSessionSummary {
  id: string
  seq: number
  meta: DesignSessionSnapshot["meta"]
  workspacePath: string | null
  workspacePolicyVersion?: number
  activeRunId: string | null
  lastSeenSeq: number
  generationState: DesignSessionSnapshot["state"]["generationState"]
  hasPendingApproval: boolean
}

export interface CanvasSessionHeadItem {
  sessionId: string
  workspacePath: string
  title: string
  revision: number
}

export interface DesignSessionSaveOptions {
  /** Runs after all Design session rows have been written, before COMMIT. */
  afterSaveInTransaction?: () => void
}

type Row = Record<string, unknown>

function placement(row: Row) {
  return {
    groupId: row.group_id == null ? null : String(row.group_id),
    groupPosition: Number(row.group_position),
    pinned: Boolean(row.pinned)
  }
}

export type DesignPlacementChange = ReturnType<typeof placement> & { id: string; seq: number }

function serializeMeta(meta: DesignSessionSnapshot["meta"]) {
  const fields = { ...meta }
  delete fields.groupId
  delete fields.groupPosition
  delete fields.pinned
  return JSON.stringify(fields)
}

function decodeGroup(row: Row): DesignGroupMeta {
  return {
    id: String(row.id),
    title: String(row.title),
    createdAt: Number(row.created_at),
    updatedAt: Number(row.updated_at),
    sortOrder: Number(row.sort_order),
    pinned: !!row.pinned,
    defaultDesignSystemId: row.default_design_system_id as string | null,
    defaultWorkspaceParentPath: row.default_workspace_parent_path as string | null,
    defaultRequirementContext: row.default_requirement_context_json
      ? JSON.parse(String(row.default_requirement_context_json))
      : null,
    defaultModelId: row.default_model_id as string | null,
    defaultOutputMode: row.default_output_mode as DesignGroupDefaults["defaultOutputMode"]
  }
}

function defaultsValues(defaults: Partial<DesignGroupDefaults>) {
  return [
    defaults.defaultDesignSystemId ?? null,
    defaults.defaultWorkspaceParentPath ?? null,
    defaults.defaultRequirementContext ? JSON.stringify(defaults.defaultRequirementContext) : null,
    defaults.defaultModelId ?? null,
    defaults.defaultOutputMode ?? "html"
  ]
}

function reordered<T extends { id: string }>(section: T[], id: string, beforeId: string | null) {
  const item = section.find((row) => row.id === id)
  const rest = section.filter((row) => row.id !== id)
  const index = beforeId === null ? rest.length : rest.findIndex((row) => row.id === beforeId)
  if (!item || index < 0) throw new Error("排序参照无效，请在同一列表和置顶区内排序")
  rest.splice(index, 0, item)
  return rest
}

function workspaceIdentity(workspace: string | null): string | null {
  if (!workspace) return null
  let canonical = resolve(workspace)
  try {
    canonical = realpathSync(canonical)
  } catch {
    /* Legacy paths may no longer exist. */
  }
  return process.platform === "win32" ? canonical.toLowerCase() : canonical
}

/** Separate from model checkpoints: this is the durable, user-visible transcript. */
export class DesignSessionStore {
  private readonly groupRoutes: DesignGroupRouteStore

  constructor(
    private readonly db: NativeSqliteAdapter,
    private readonly pushGrants?: import("./capabilities/push-grant-repository").DesignPushGrantRepository
  ) {
    this.groupRoutes = new DesignGroupRouteStore(db)
    db.run(`
      CREATE TABLE IF NOT EXISTS design_sessions (
        id TEXT PRIMARY KEY, seq INTEGER NOT NULL, meta TEXT NOT NULL,
        state TEXT NOT NULL, workspace_path TEXT, active_run_id TEXT,
        last_seen_seq INTEGER NOT NULL DEFAULT 0
      );
      CREATE TABLE IF NOT EXISTS design_canvas_head (
        session_id TEXT PRIMARY KEY, revision INTEGER NOT NULL, schema_version INTEGER NOT NULL,
        source TEXT NOT NULL, scene_sha256 TEXT NOT NULL, history_cursor INTEGER NOT NULL,
        history_tip INTEGER NOT NULL, preview_revision INTEGER
      );
      CREATE TABLE IF NOT EXISTS design_canvas_history (
        session_id TEXT NOT NULL, step INTEGER NOT NULL, before_revision INTEGER NOT NULL,
        after_revision INTEGER NOT NULL, PRIMARY KEY(session_id, step)
      );
      CREATE TABLE IF NOT EXISTS design_canvas_receipts (
        session_id TEXT NOT NULL, command_id TEXT NOT NULL, hash TEXT NOT NULL,
        revision INTEGER NOT NULL, result TEXT, PRIMARY KEY(session_id, command_id)
      );
      CREATE TABLE IF NOT EXISTS design_canvas_outbox (
        session_id TEXT NOT NULL, kind TEXT NOT NULL, workspace_path TEXT NOT NULL,
        revision INTEGER NOT NULL, PRIMARY KEY(session_id, kind, workspace_path)
      );
      CREATE TABLE IF NOT EXISTS design_session_ui (session_id TEXT PRIMARY KEY, payload TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS design_messages (
        session_id TEXT NOT NULL, id TEXT NOT NULL, ordinal INTEGER NOT NULL,
        payload TEXT NOT NULL, PRIMARY KEY(session_id, id)
      );
      CREATE INDEX IF NOT EXISTS design_messages_order ON design_messages(session_id, ordinal);
      CREATE TABLE IF NOT EXISTS design_runs (
        id TEXT PRIMARY KEY, session_id TEXT NOT NULL, request_id TEXT NOT NULL UNIQUE,
        status TEXT NOT NULL, request TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS design_session_events (
        session_id TEXT NOT NULL, seq INTEGER NOT NULL, payload TEXT NOT NULL,
        PRIMARY KEY(session_id, seq)
      );
      CREATE TABLE IF NOT EXISTS design_session_tombstones (id TEXT PRIMARY KEY);
      CREATE TABLE IF NOT EXISTS design_html_cleanup_outbox (
        session_id TEXT PRIMARY KEY, workspace_path TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS design_workspace_relocations (
        session_id TEXT PRIMARY KEY, old_workspace TEXT NOT NULL, new_workspace TEXT NOT NULL,
        old_file TEXT NOT NULL, new_file TEXT NOT NULL, canvas INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS design_draft_previews (
        session_id TEXT PRIMARY KEY, run_id TEXT NOT NULL, revision INTEGER NOT NULL, html TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS design_patch_journal (
        session_id TEXT NOT NULL, id TEXT PRIMARY KEY, status TEXT NOT NULL, payload TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS design_artifact_outbox (
        session_id TEXT PRIMARY KEY, revision INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS design_edit_receipts (
        session_id TEXT NOT NULL, command_id TEXT NOT NULL, hash TEXT NOT NULL,
        revision INTEGER NOT NULL, PRIMARY KEY(session_id, command_id)
      );
      CREATE TABLE IF NOT EXISTS design_change_history (
        session_id TEXT NOT NULL, id TEXT PRIMARY KEY, revision INTEGER NOT NULL,
        kind TEXT NOT NULL, action TEXT NOT NULL, summary TEXT NOT NULL,
        diff_json TEXT NOT NULL, created_at INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS design_change_history_order
        ON design_change_history(session_id, created_at DESC);
    `)
    runSchemaMigration(db, "design-session-settings-v1", () => {
      db.run(`ALTER TABLE design_sessions ADD COLUMN settings_json TEXT NOT NULL DEFAULT '{}';
        ALTER TABLE design_sessions ADD COLUMN settings_revision INTEGER NOT NULL DEFAULT 0;
        ALTER TABLE design_sessions ADD COLUMN workspace_revision INTEGER NOT NULL DEFAULT 0;`)
    })
    runSchemaMigration(db, "design-session-workspace-policy-v1", () => {
      db.run(
        "ALTER TABLE design_sessions ADD COLUMN workspace_policy_version INTEGER NOT NULL DEFAULT 0"
      )
    })
    runSchemaMigration(db, "design-session-groups-v1", () => {
      db.run(`CREATE TABLE design_groups (
        id TEXT PRIMARY KEY, title TEXT NOT NULL, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL,
        sort_order INTEGER NOT NULL DEFAULT 0, pinned INTEGER NOT NULL DEFAULT 0 CHECK (pinned IN (0, 1)),
        default_design_system_id TEXT, default_workspace_parent_path TEXT, default_requirement_context_json TEXT,
        default_model_id TEXT, default_output_mode TEXT NOT NULL DEFAULT 'html' CHECK (default_output_mode IN ('html', 'vector'))
      );
      CREATE TABLE design_group_promotions (
        request_id TEXT PRIMARY KEY, group_id TEXT NOT NULL, fingerprint TEXT NOT NULL
      );
      ALTER TABLE design_sessions ADD COLUMN group_id TEXT;
      ALTER TABLE design_sessions ADD COLUMN group_position INTEGER NOT NULL DEFAULT 0;
      ALTER TABLE design_sessions ADD COLUMN pinned INTEGER NOT NULL DEFAULT 0 CHECK (pinned IN (0, 1));
      CREATE INDEX design_sessions_group_order ON design_sessions (group_id, pinned DESC, group_position, id);
      CREATE INDEX design_groups_order ON design_groups (pinned DESC, sort_order, id);`)
    })
    runSchemaMigration(db, "design-session-group-routes-v1", () => {
      db.run(`CREATE TABLE design_group_routes (
        group_id TEXT NOT NULL,
        route_path TEXT NOT NULL,
        session_id TEXT NOT NULL UNIQUE,
        page_role TEXT NOT NULL CHECK (page_role IN ('insight', 'screen', 'modal', 'canvas')),
        source_entry_path TEXT NOT NULL,
        revision INTEGER NOT NULL DEFAULT 0,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL,
        PRIMARY KEY (group_id, route_path)
      );
      CREATE INDEX design_group_routes_session ON design_group_routes (session_id);
      CREATE INDEX design_group_routes_group ON design_group_routes (group_id, route_path);
      CREATE TABLE design_group_route_diagnostics (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        session_id TEXT NOT NULL,
        group_id TEXT,
        route_path TEXT,
        reason TEXT NOT NULL,
        created_at INTEGER NOT NULL
      );`)
      const rows = this.rows("SELECT id, group_id, state FROM design_sessions WHERE group_id IS NOT NULL")
      for (const row of rows) {
        const sessionId = String(row.id)
        const groupId = String(row.group_id)
        let diagnosticRoutePath: string | null = null
        try {
          const state = JSON.parse(String(row.state)) as Record<string, unknown>
          const packageRef = state.artifactPackage as { entryPath?: unknown } | undefined
          const sourceInfo = state.sourceInfo as { detail?: unknown; kind?: unknown } | undefined
          const detail = typeof sourceInfo?.detail === "string" ? sourceInfo.detail : ""
          const routeCandidate =
            typeof packageRef?.entryPath === "string"
              ? packageRef.entryPath
              : detail.includes(" · ")
                ? detail.split(" · ").at(-1)!
                : ""
          diagnosticRoutePath = routeCandidate || null
          const routePath = normalizeDesignGroupRoutePath(routeCandidate)
          this.groupRoutes.registerInExistingTransaction({
            groupId,
            routePath,
            sessionId,
            pageRole: sourceInfo?.kind === "canvas" ? "canvas" : "screen",
            sourceEntryPath: routePath
          })
        } catch (error) {
          db.run(
            "INSERT INTO design_group_route_diagnostics (session_id, group_id, route_path, reason, created_at) VALUES (?, ?, ?, ?, ?)",
            [sessionId, groupId, diagnosticRoutePath, error instanceof Error ? error.message : String(error), Date.now()]
          )
        }
      }
    })
    runSchemaMigration(db, "design-session-group-routes-v2", () => {
      db.run(`ALTER TABLE design_group_routes RENAME TO design_group_routes_v1;
        DROP INDEX IF EXISTS design_group_routes_session;
        DROP INDEX IF EXISTS design_group_routes_group;
        CREATE TABLE design_group_routes (
          group_id TEXT NOT NULL,
          route_path TEXT NOT NULL,
          session_id TEXT NOT NULL UNIQUE,
          page_role TEXT NOT NULL CHECK (page_role IN ('insight', 'screen', 'guide', 'modal', 'canvas')),
          source_entry_path TEXT NOT NULL,
          revision INTEGER NOT NULL DEFAULT 0,
          created_at INTEGER NOT NULL,
          updated_at INTEGER NOT NULL,
          PRIMARY KEY (group_id, route_path)
        );
        INSERT INTO design_group_routes
          (group_id, route_path, session_id, page_role, source_entry_path, revision, created_at, updated_at)
          SELECT group_id, route_path, session_id, page_role, source_entry_path, revision, created_at, updated_at
          FROM design_group_routes_v1;
        DROP TABLE design_group_routes_v1;
        CREATE INDEX design_group_routes_session ON design_group_routes (session_id);
        CREATE INDEX design_group_routes_group ON design_group_routes (group_id, route_path);`)
    })
    runSchemaMigration(db, "design-gate-checkpoints-v1", () => {
      db.run(`CREATE TABLE design_gate_checkpoints (
        session_id TEXT NOT NULL,
        stage TEXT NOT NULL CHECK (stage IN ('stage-minus-one','stage-two')),
        run_id TEXT NOT NULL,
        request_id TEXT NOT NULL UNIQUE,
        status TEXT NOT NULL CHECK (status IN ('pending','answered','cancelled','expired','failed')),
        payload_json TEXT NOT NULL,
        answer_json TEXT,
        revision INTEGER NOT NULL DEFAULT 0,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL,
        PRIMARY KEY (session_id, stage)
      );
      CREATE INDEX design_gate_checkpoints_run ON design_gate_checkpoints (run_id);`)
    })
    runSchemaMigration(db, "design-group-deliverables-v1", () => {
      db.run(`CREATE TABLE design_group_deliverables (
        id TEXT PRIMARY KEY,
        group_id TEXT NOT NULL,
        relative_path TEXT NOT NULL,
        mime_type TEXT NOT NULL,
        content_hash TEXT NOT NULL,
        source_run_id TEXT NOT NULL,
        content TEXT NOT NULL,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL,
        UNIQUE (group_id, relative_path)
      );
      CREATE INDEX design_group_deliverables_group_path ON design_group_deliverables (group_id, relative_path);`)
    })
    // Persist the old order before interrupted-run recovery or new output updates updatedAt.
    db.run(`UPDATE design_sessions SET meta = json_set(meta, '$.lastSubmittedAt',
      COALESCE(json_extract(meta, '$.updatedAt'), json_extract(meta, '$.createdAt'), 0))
      WHERE json_valid(meta) AND json_extract(meta, '$.lastSubmittedAt') IS NULL`)
  }

  private rows(sql: string, values: unknown[] = []): Record<string, unknown>[] {
    const statement = this.db.prepare(sql)
    try {
      statement.bind(values)
      const result: Record<string, unknown>[] = []
      while (statement.step()) result.push(statement.getAsObject())
      return result
    } finally {
      statement.free()
    }
  }

  private transaction<T>(work: () => T): T {
    this.db.run("BEGIN IMMEDIATE")
    try {
      const result = work()
      this.db.run("COMMIT")
      return result
    } catch (error) {
      this.db.run("ROLLBACK")
      throw error
    }
  }

  listGroups(): DesignGroupMeta[] {
    return this.rows("SELECT * FROM design_groups ORDER BY pinned DESC, sort_order, id").map(
      decodeGroup
    )
  }

  getGroup(id: string): DesignGroupMeta | null {
    const row = this.rows("SELECT * FROM design_groups WHERE id=?", [id])[0]
    return row ? decodeGroup(row) : null
  }

  requireGroup(id: string): DesignGroupMeta {
    const group = typeof id === "string" && this.getGroup(id)
    if (!group) throw new Error("分组不存在，请重新选择")
    return group
  }

  groupMemberIds(id: string): string[] {
    return this.rows(
      "SELECT id FROM design_sessions WHERE group_id=? ORDER BY pinned DESC, group_position, id",
      [id]
    ).map((row) => String(row.id))
  }

  private insertGroup({ title, defaults = {} }: DesignGroupCreateRequest) {
    const id = "dg_" + randomUUID()
    const now = Date.now()
    this.db.run(
      `INSERT INTO design_groups (id, title, created_at, updated_at, sort_order,
      default_design_system_id, default_workspace_parent_path, default_requirement_context_json,
      default_model_id, default_output_mode)
      VALUES (?, ?, ?, ?, (SELECT COALESCE(MAX(sort_order), 0)+1 FROM design_groups WHERE pinned=0), ?, ?, ?, ?, ?)`,
      [id, validateDesignTitle(title), now, now, ...defaultsValues(defaults)]
    )
    return this.requireGroup(id)
  }

  createGroup(request: DesignGroupCreateRequest) {
    return this.transaction(() => this.insertGroup(request))
  }

  renameGroup(id: string, title: string, expectedTitle?: string) {
    return this.transaction(() => {
      const current = this.requireGroup(id)
      if (expectedTitle !== undefined && current.title !== expectedTitle)
        throw new Error("分组名称已变更，请重试")
      this.db.run("UPDATE design_groups SET title=?, updated_at=? WHERE id=?", [
        validateDesignTitle(title),
        Date.now(),
        id
      ])
      return this.requireGroup(id)
    })
  }

  setGroupDefaults(id: string, defaults: Partial<DesignGroupDefaults>) {
    return this.transaction(() => {
      const values = defaultsValues({ ...this.requireGroup(id), ...defaults })
      this.db.run(
        `UPDATE design_groups SET default_design_system_id=?, default_workspace_parent_path=?,
        default_requirement_context_json=?, default_model_id=?, default_output_mode=?, updated_at=? WHERE id=?`,
        [...values, Date.now(), id]
      )
      return this.requireGroup(id)
    })
  }

  setGroupPinned(id: string, pinned: boolean) {
    return this.transaction(() => {
      if (typeof pinned !== "boolean") throw new Error("置顶参数无效")
      const group = this.requireGroup(id)
      if (group.pinned === pinned) return group
      this.db.run(
        `UPDATE design_groups SET pinned=?, updated_at=?, sort_order=(
        SELECT COALESCE(MAX(sort_order), 0)+1 FROM design_groups WHERE pinned=?) WHERE id=?`,
        [pinned, Date.now(), pinned, id]
      )
      return this.requireGroup(id)
    })
  }

  reorderGroup(id: string, beforeId: string | null) {
    return this.transaction(() => {
      const group = this.requireGroup(id)
      const section = this.listGroups().filter((item) => item.pinned === group.pinned)
      for (const [index, item] of reordered(section, id, beforeId).entries()) {
        if (item.sortOrder !== index + 1)
          this.db.run("UPDATE design_groups SET sort_order=?, updated_at=? WHERE id=?", [
            index + 1,
            Date.now(),
            item.id
          ])
      }
      return this.requireGroup(id)
    })
  }

  private sessionPlacement(id: string): DesignPlacementChange {
    const row = this.rows(
      "SELECT seq, group_id, group_position, pinned FROM design_sessions WHERE id=?",
      [id]
    )[0]
    if (!row) throw new Error("设计会话不存在")
    return { id, seq: Number(row.seq), ...placement(row) }
  }

  private moveToEnd(
    current: DesignPlacementChange,
    groupId: string | null,
    pinned: boolean
  ): DesignPlacementChange[] {
    if (groupId !== null) this.requireGroup(groupId)
    if (current.groupId === groupId && current.pinned === pinned) return []
    this.db.run(
      `UPDATE design_sessions SET group_id=?, pinned=?, seq=seq+1, group_position=(
      SELECT COALESCE(MAX(group_position),0)+1 FROM design_sessions WHERE group_id IS ? AND pinned=?) WHERE id=?`,
      [groupId, pinned, groupId, pinned, current.id]
    )
    return [this.sessionPlacement(current.id)]
  }

  promoteSessionToGroup(request: DesignGroupPromoteRequest) {
    return this.transaction(() => {
      const { id, requestId } = request
      if (typeof requestId !== "string" || !/^[\w-]{1,128}$/.test(requestId))
        throw new Error("创建分组请求 ID 无效")
      const fingerprint = createHash("sha256")
        .update(
          JSON.stringify([
            id,
            validateDesignTitle(request.title),
            ...defaultsValues(request.defaults ?? {}),
            request.initialRoute?.routePath ?? null,
            request.initialRoute?.sourceEntryPath ?? null,
            request.initialRoute?.pageRole ?? null,
            request.initialRoute?.revision ?? null
          ])
        )
        .digest("hex")
      const previous = this.rows("SELECT * FROM design_group_promotions WHERE request_id=?", [
        requestId
      ])[0]
      if (previous) {
        if (previous.fingerprint !== fingerprint) throw new Error("创建分组请求 ID 已使用")
        return { group: this.requireGroup(String(previous.group_id)), changes: [] }
      }
      const current = this.sessionPlacement(id)
      if (current.groupId !== null) throw new Error("只有未分组的设计可以设为分组")
      const group = this.insertGroup(request)
      const changes = this.moveToEnd(current, group.id, current.pinned)
      if (request.initialRoute) {
        this.groupRoutes.registerInExistingTransaction({
          groupId: group.id,
          routePath: request.initialRoute.routePath,
          sessionId: id,
          pageRole: request.initialRoute.pageRole ?? "screen",
          sourceEntryPath: request.initialRoute.sourceEntryPath ?? request.initialRoute.routePath,
          revision: request.initialRoute.revision ?? 1
        })
      }
      this.db.run("INSERT INTO design_group_promotions VALUES (?, ?, ?)", [
        requestId,
        group.id,
        fingerprint
      ])
      return { group, changes }
    })
  }

  setSessionGroup(id: string, groupId: string | null, expectedGroupId?: string | null) {
    return this.transaction(() => {
      const current = this.sessionPlacement(id)
      if (expectedGroupId !== undefined && current.groupId !== expectedGroupId)
        throw new Error("设计所属分组已变更，请重试")
      const changes = this.moveToEnd(current, groupId, current.pinned)
      this.groupRoutes.moveSessionRoutes(id, groupId)
      return changes
    })
  }

  setSessionPinned(id: string, pinned: boolean) {
    return this.transaction(() => {
      if (typeof pinned !== "boolean") throw new Error("置顶参数无效")
      const current = this.sessionPlacement(id)
      return this.moveToEnd(current, current.groupId, pinned)
    })
  }

  reorderSession(id: string, beforeId: string | null) {
    return this.transaction(() => {
      const { groupId, pinned } = this.sessionPlacement(id)
      const section = this.rows(
        "SELECT id, meta, seq, group_id, group_position, pinned FROM design_sessions WHERE group_id IS ? AND pinned=?",
        [groupId, pinned]
      )
        .map((row) => ({
          ...(JSON.parse(String(row.meta)) as DesignSessionSnapshot["meta"]),
          ...placement(row),
          id: String(row.id),
          seq: Number(row.seq)
        }))
        .sort(compareDesignSessionPosition)
      const changes: DesignPlacementChange[] = []
      for (const [index, item] of reordered(section, id, beforeId).entries()) {
        if (item.groupPosition === index + 1) continue
        this.db.run("UPDATE design_sessions SET group_position=?, seq=seq+1 WHERE id=?", [
          index + 1,
          item.id
        ])
        changes.push({ id: item.id, seq: item.seq + 1, groupId, groupPosition: index + 1, pinned })
      }
      return changes
    })
  }

  dissolveGroup(id: string): DesignPlacementChange[] {
    return this.transaction(() => {
      this.requireGroup(id)
      const members = this.rows("SELECT id, seq, pinned FROM design_sessions WHERE group_id=?", [
        id
      ])
      this.db.run("DELETE FROM design_gate_checkpoints WHERE session_id IN (SELECT id FROM design_sessions WHERE group_id=?)", [id])
      this.db.run(
        "UPDATE design_sessions SET group_id=NULL, group_position=0, seq=seq+1 WHERE group_id=?",
        [id]
      )
      this.groupRoutes.removeByGroup(id)
      this.db.run("DELETE FROM design_group_deliverables WHERE group_id=?", [id])
      this.db.run("DELETE FROM design_groups WHERE id=?", [id])
      return members.map((row) => ({
        id: String(row.id),
        seq: Number(row.seq) + 1,
        groupId: null,
        groupPosition: 0,
        pinned: Boolean(row.pinned)
      }))
    })
  }

  lastGroupPosition(id: string): number {
    return Number(
      this.rows("SELECT MAX(group_position) AS position FROM design_sessions WHERE group_id=?", [
        id
      ])[0]?.position ?? 0
    )
  }

  deleteEmptyGroup(id: string) {
    return this.transaction(() => {
      const group = this.requireGroup(id)
      if (this.rows("SELECT 1 FROM design_sessions WHERE group_id=? LIMIT 1", [id]).length)
        throw new Error("分组中仍有设计，无法删除")
      this.db.run("DELETE FROM design_groups WHERE id=?", [id])
      this.groupRoutes.removeByGroup(id)
      this.db.run("DELETE FROM design_group_deliverables WHERE group_id=?", [id])
      return group
    })
  }

  creationFingerprint(id: string): string | undefined {
    const row = this.rows(
      `SELECT json_extract(payload, '$[0].creationFingerprint') AS fingerprint
      FROM design_session_events WHERE session_id=? AND seq=1`,
      [id]
    )[0]
    return typeof row?.fingerprint === "string" ? row.fingerprint : undefined
  }

  list(): DesignSessionSnapshot[] {
    return this.rows("SELECT * FROM design_sessions")
      .map((row) => this.decode(row))
      .sort((left, right) => compareDesignSessionPosition(left.meta, right.meta))
  }

  listCanvasHeadsPage(after: string, limit: number): CanvasSessionHeadItem[] {
    return this.rows(
      `SELECT s.id, s.workspace_path, h.revision,
        CASE WHEN json_valid(s.meta) THEN json_extract(s.meta, '$.title') END AS title
      FROM design_sessions s JOIN design_canvas_head h ON h.session_id = s.id
      WHERE s.id > ? AND s.workspace_path IS NOT NULL
        AND CASE WHEN json_valid(s.meta) THEN json_extract(s.meta, '$.kind') END = 'canvas'
      ORDER BY s.id LIMIT ?`,
      [after, limit]
    ).map((row) => ({
      sessionId: String(row.id),
      workspacePath: String(row.workspace_path),
      title: typeof row.title === "string" ? row.title : "离线画布",
      revision: Number(row.revision)
    }))
  }

  listWorkspacePaths(): string[] {
    return this.rows(
      "SELECT DISTINCT workspace_path FROM design_sessions WHERE workspace_path IS NOT NULL"
    )
      .map((row) => String(row.workspace_path))
      .filter(Boolean)
  }

  listSummaries(): DesignSessionSummary[] {
    return this.rows(
      `SELECT id, seq, meta, group_id, group_position, pinned, workspace_path, workspace_policy_version, active_run_id, last_seen_seq,
        CASE WHEN json_valid(state) THEN json_extract(state, '$.generationState') ELSE NULL END AS generation_state,
        CASE WHEN json_valid(state) AND json_extract(state, '$.pendingApproval') IS NOT NULL THEN 1 ELSE 0 END AS has_pending_approval
      FROM design_sessions`
    )
      .flatMap((row) => {
        try {
          const parsedMeta = JSON.parse(String(row.meta)) as DesignSessionSnapshot["meta"]
          if (
            !parsedMeta ||
            typeof parsedMeta !== "object" ||
            Array.isArray(parsedMeta) ||
            typeof parsedMeta.id !== "string" ||
            !parsedMeta.id ||
            typeof parsedMeta.createdAt !== "number" ||
            !Number.isFinite(parsedMeta.createdAt) ||
            (parsedMeta.updatedAt !== undefined &&
              (typeof parsedMeta.updatedAt !== "number" ||
                !Number.isFinite(parsedMeta.updatedAt))) ||
            (parsedMeta.lastSubmittedAt !== undefined &&
              (typeof parsedMeta.lastSubmittedAt !== "number" ||
                !Number.isFinite(parsedMeta.lastSubmittedAt)))
          ) {
            throw new Error("Invalid design session metadata fields")
          }
          return [
            {
              id: String(row.id),
              seq: Number(row.seq),
              meta: { ...parsedMeta, ...placement(row) },
              workspacePath: row.workspace_path == null ? null : String(row.workspace_path),
              workspacePolicyVersion: Number(row.workspace_policy_version) || undefined,
              activeRunId: row.active_run_id == null ? null : String(row.active_run_id),
              lastSeenSeq: Number(row.last_seen_seq),
              generationState: String(
                row.generation_state || "idle"
              ) as DesignSessionSnapshot["state"]["generationState"],
              hasPendingApproval: Boolean(row.has_pending_approval)
            }
          ]
        } catch (error) {
          console.warn(`[Design] Failed to decode session summary: ${String(row.id)}`, error)
          return []
        }
      })
      .sort((left, right) => compareDesignSessionPosition(left.meta, right.meta))
  }

  get(id: string): DesignSessionSnapshot | null {
    const row = this.rows("SELECT * FROM design_sessions WHERE id = ?", [id])[0]
    return row ? this.decode(row) : null
  }

  wasDeleted(id: string): boolean {
    return this.rows("SELECT id FROM design_session_tombstones WHERE id = ?", [id]).length > 0
  }

  private decode(row: Record<string, unknown>): DesignSessionSnapshot {
    const messages = this.rows(
      "SELECT payload FROM design_messages WHERE session_id = ? ORDER BY ordinal",
      [row.id]
    ).map((message) => JSON.parse(String(message.payload)) as Message)
    const ui = this.rows("SELECT payload FROM design_session_ui WHERE session_id = ?", [row.id])[0]
    const durableState = JSON.parse(String(row.state))
    const state = { ...durableState, ...(ui ? JSON.parse(String(ui.payload)) : {}), messages }
    // A UI projection never owns import provenance.
    if (durableState.requirementOrigin) state.requirementOrigin = durableState.requirementOrigin
    else delete state.requirementOrigin
    state.selectedModelId = normalizeDesignModelId(state.selectedModelId)
    if (state.draftPreview) {
      const draft = this.rows(
        "SELECT html FROM design_draft_previews WHERE session_id = ? AND run_id = ?",
        [row.id, state.draftPreview.runId]
      )[0]
      if (draft) state.draftPreview.html = String(draft.html)
    }
    const settings = JSON.parse(String(row.settings_json)) as Record<string, unknown>
    return {
      id: String(row.id),
      seq: Number(row.seq),
      meta: { ...JSON.parse(String(row.meta)), ...placement(row) },
      state,
      settings: {
        memoryEnabled: settings.memoryEnabled === true,
        outputStyle: resolveAgentOutputStyle(settings.outputStyle)
      },
      settingsRevision: Number(row.settings_revision),
      workspaceRevision: Number(row.workspace_revision),
      ...(row.workspace_policy_version
        ? { workspacePolicyVersion: Number(row.workspace_policy_version) }
        : {}),
      ...(this.groupRoutes.getBySession(String(row.id))
        ? { route: this.groupRoutes.getBySession(String(row.id))! }
        : {}),
      workspacePath: row.workspace_path == null ? null : String(row.workspace_path),
      activeRunId: row.active_run_id == null ? null : String(row.active_run_id),
      lastSeenSeq: Number(row.last_seen_seq)
    }
  }

  markRead(id: string, lastSeenSeq: number, unread: boolean, seq: number): void {
    this.db.run(
      "UPDATE design_sessions SET last_seen_seq = ?, seq = ?, meta = json_set(meta, '$.unread', json(?)) WHERE id = ?",
      [lastSeenSeq, seq, JSON.stringify(unread), id]
    )
  }

  saveUi(id: string, seq: number, patch: DesignUiPatch, meta: DesignSessionSnapshot["meta"]): void {
    this.db.run("BEGIN IMMEDIATE")
    try {
      const previous = this.rows("SELECT payload FROM design_session_ui WHERE session_id = ?", [
        id
      ])[0]
      const ui = { ...(previous ? JSON.parse(String(previous.payload)) : {}), ...patch }
      this.db.run(
        "INSERT INTO design_session_ui VALUES (?, ?) ON CONFLICT(session_id) DO UPDATE SET payload=excluded.payload",
        [id, JSON.stringify(ui)]
      )
      this.db.run("UPDATE design_sessions SET seq=MAX(seq, ?), meta=? WHERE id=?", [
        seq,
        serializeMeta(meta),
        id
      ])
      this.db.run("COMMIT")
    } catch (error) {
      this.db.run("ROLLBACK")
      throw error
    }
  }

  /** Message projection, journal cursor and run status advance in one transaction. */
  canvasHead(id: string): CanvasHead | null {
    const row = this.rows("SELECT * FROM design_canvas_head WHERE session_id=?", [id])[0]
    return row
      ? {
          source: row.source as CanvasSourceKind,
          revision: Number(row.revision),
          sha256: String(row.scene_sha256),
          cursor: Number(row.history_cursor),
          tip: Number(row.history_tip),
          previewRevision: row.preview_revision == null ? null : Number(row.preview_revision)
        }
      : null
  }

  canvasReceipt(id: string, commandId: string) {
    const row = this.rows(
      "SELECT hash, revision, result FROM design_canvas_receipts WHERE session_id=? AND command_id=?",
      [id, commandId]
    )[0]
    return row
      ? {
          hash: String(row.hash),
          revision: Number(row.revision),
          result:
            typeof row.result === "string"
              ? (JSON.parse(row.result) as CanvasBatchResult)
              : undefined
        }
      : null
  }

  canvasHistory(id: string, step: number) {
    const row = this.rows(
      "SELECT before_revision, after_revision FROM design_canvas_history WHERE session_id=? AND step=?",
      [id, step]
    )[0]
    return row ? { before: Number(row.before_revision), after: Number(row.after_revision) } : null
  }

  canvasOutbox() {
    return this.rows("SELECT * FROM design_canvas_outbox").map((row) => ({
      id: String(row.session_id),
      kind: String(row.kind),
      workspace: String(row.workspace_path),
      revision: Number(row.revision)
    }))
  }

  completeCanvasProjection(id: string, kind: string, workspace: string, revision: number) {
    this.db.run(
      "DELETE FROM design_canvas_outbox WHERE session_id=? AND kind=? AND workspace_path=? AND revision=?",
      [id, kind, workspace, revision]
    )
  }

  private saveCanvas(id: string, workspace: string, commit: CanvasCommit) {
    const actual = this.canvasHead(id)?.revision ?? null
    if (actual !== commit.baseRevision || this.wasDeleted(id)) throw new Error("画布修订冲突")
    this.db.run(
      `INSERT INTO design_canvas_head VALUES (?, ?, 1, ?, ?, ?, ?, ?)
      ON CONFLICT(session_id) DO UPDATE SET revision=excluded.revision,
      scene_sha256=excluded.scene_sha256, history_cursor=excluded.history_cursor,
      history_tip=excluded.history_tip, preview_revision=excluded.preview_revision`,
      [
        id,
        commit.revision,
        commit.source,
        commit.sha256,
        commit.cursor,
        commit.tip,
        commit.previewRevision
      ]
    )
    if (commit.step) {
      this.db.run("DELETE FROM design_canvas_history WHERE session_id=? AND step>=?", [
        id,
        commit.cursor
      ])
      this.db.run("INSERT INTO design_canvas_history VALUES (?, ?, ?, ?)", [
        id,
        commit.cursor,
        commit.step.before,
        commit.step.after
      ])
    }
    if (commit.receipt)
      this.db.run("INSERT INTO design_canvas_receipts VALUES (?, ?, ?, ?, ?)", [
        id,
        commit.receipt.commandId,
        commit.receipt.hash,
        commit.revision,
        commit.receipt.result ? JSON.stringify(commit.receipt.result) : null
      ])
    this.db.run("INSERT OR REPLACE INTO design_canvas_outbox VALUES (?, 'project', ?, ?)", [
      id,
      workspace,
      commit.revision
    ])
    if (commit.oldWorkspace) {
      this.pushGrants?.revokeCanvas(id, "canvas-moved")
      this.db.run(
        "DELETE FROM design_canvas_outbox WHERE session_id=? AND kind='project' AND workspace_path=?",
        [id, commit.oldWorkspace]
      )
      if (!commit.retainOldWorkspace)
        this.db.run("INSERT OR REPLACE INTO design_canvas_outbox VALUES (?, 'remove', ?, ?)", [
          id,
          commit.oldWorkspace,
          commit.revision
        ])
    }
  }

  save(
    snapshot: DesignSessionSnapshot,
    events: unknown[],
    request?: DesignRunRequest,
    completedRun?: { id: string; status: string },
    patchJournal?: DesignPatchJournal,
    editReceipt?: DesignEditReceipt,
    canvasCommit?: CanvasCommit,
    trustedOrigin?: DesignRequirementOrigin,
    route?: Pick<DesignGroupRoute, "routePath" | "pageRole" | "sourceEntryPath">,
    changeHistory?: DesignChangeHistory,
    options?: DesignSessionSaveOptions
  ): ReturnType<typeof placement> {
    const { messages, ...state } = snapshot.state
    this.db.run("BEGIN IMMEDIATE")
    try {
      if (canvasCommit) {
        if (!snapshot.workspacePath) throw new Error("画布工作区不可用")
        this.saveCanvas(snapshot.id, snapshot.workspacePath, canvasCommit)
      }
      const previous = this.rows(
        "SELECT json_extract(state, '$.html') AS html, json_extract(state, '$.artifactPackage.version') AS packageVersion, json_extract(state, '$.requirementOrigin') AS requirementOrigin, json_extract(meta, '$.lastSubmittedAt') AS lastSubmittedAt, workspace_path, workspace_revision, group_id, group_position, pinned FROM design_sessions WHERE id=?",
        [snapshot.id]
      )[0]
      const membership = previous
        ? placement(previous)
        : {
            groupId: snapshot.meta.groupId ?? null,
            groupPosition: snapshot.meta.groupPosition ?? 0,
            pinned: snapshot.meta.pinned === true
          }
      if (!previous && membership.groupId !== null) this.requireGroup(membership.groupId)
      const origin =
        trustedOrigin ??
        (typeof previous?.requirementOrigin === "string"
          ? (JSON.parse(previous.requirementOrigin) as DesignRequirementOrigin)
          : undefined)
      if (origin) state.requirementOrigin = origin
      else delete state.requirementOrigin
      const workspaceChanged =
        previous &&
        previous.workspace_path !== snapshot.workspacePath &&
        workspaceIdentity(previous.workspace_path as string | null) !==
          workspaceIdentity(snapshot.workspacePath)
      const workspaceRevision =
        Number(previous?.workspace_revision ?? 0) + Number(Boolean(workspaceChanged))
      if (workspaceChanged) {
        invalidateDesignSessionAuthorizations(
          this.db,
          { kind: "design", id: snapshot.id },
          "workspace-moved"
        )
      }
      const artifactChanged =
        previous &&
        (previous.html !== snapshot.state.html ||
          (previous.packageVersion ?? null) !== (snapshot.state.artifactPackage?.version ?? null))
      const newPackage = !previous && snapshot.state.artifactPackage
      if (!patchJournal && artifactChanged) {
        this.db.run("UPDATE design_patch_journal SET status='discarded' WHERE session_id=?", [
          snapshot.id
        ])
      }
      if (patchJournal) {
        if (patchJournal.action === "apply") {
          this.db.run(
            "UPDATE design_patch_journal SET status='discarded' WHERE session_id=? AND status='undone'",
            [snapshot.id]
          )
          this.db.run("INSERT INTO design_patch_journal VALUES (?, ?, 'applied', ?)", [
            snapshot.id,
            patchJournal.id,
            JSON.stringify(patchJournal)
          ])
          this.db.run(
            "DELETE FROM design_patch_journal WHERE session_id=? AND rowid NOT IN (SELECT rowid FROM design_patch_journal WHERE session_id=? ORDER BY rowid DESC LIMIT 20)",
            [snapshot.id, snapshot.id]
          )
        } else
          this.db.run("UPDATE design_patch_journal SET status=? WHERE session_id=? AND id=?", [
            patchJournal.action === "undo" ? "undone" : "applied",
            snapshot.id,
            patchJournal.id
          ])
      }
      if (patchJournal || (snapshot.state.artifactPath && (artifactChanged || newPackage))) {
        this.db.run(
          "INSERT INTO design_artifact_outbox VALUES (?, ?) ON CONFLICT(session_id) DO UPDATE SET revision=excluded.revision",
          [snapshot.id, snapshot.state.artifactRevision ?? 0]
        )
      }
      if (editReceipt)
        this.db.run("INSERT INTO design_edit_receipts VALUES (?, ?, ?, ?)", [
          snapshot.id,
          editReceipt.commandId,
          editReceipt.hash,
          editReceipt.revision
        ])
      const draft = state.draftPreview
      if (draft)
        this.db.run(
          `INSERT INTO design_draft_previews VALUES (?, ?, ?, ?)
         ON CONFLICT(session_id) DO UPDATE SET run_id=excluded.run_id, revision=excluded.revision, html=excluded.html
         WHERE run_id != excluded.run_id OR revision != excluded.revision`,
          [snapshot.id, draft.runId, draft.revision, draft.html]
        )
      else this.db.run("DELETE FROM design_draft_previews WHERE session_id = ?", [snapshot.id])
      this.db.run(
        `INSERT INTO design_sessions (
          id, seq, meta, state, workspace_path, active_run_id, last_seen_seq,
          settings_json, settings_revision, workspace_revision, workspace_policy_version,
          group_id, group_position, pinned
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(id) DO UPDATE SET seq=MAX(seq, excluded.seq), meta=excluded.meta,
        state=excluded.state, workspace_path=excluded.workspace_path,
        active_run_id=excluded.active_run_id, last_seen_seq=excluded.last_seen_seq,
        settings_json=excluded.settings_json, settings_revision=excluded.settings_revision,
        workspace_revision=excluded.workspace_revision, workspace_policy_version=excluded.workspace_policy_version`,
        [
          snapshot.id,
          snapshot.seq,
          serializeMeta(
            withDesignSessionOrder(
              snapshot.meta,
              typeof previous?.lastSubmittedAt === "number" ? previous.lastSubmittedAt : undefined
            )
          ),
          JSON.stringify(draft ? { ...state, draftPreview: { ...draft, html: "" } } : state),
          snapshot.workspacePath,
          snapshot.activeRunId,
          snapshot.lastSeenSeq,
          JSON.stringify(snapshot.settings ?? DEFAULT_DESIGN_SESSION_SETTINGS),
          snapshot.settingsRevision ?? 0,
          workspaceRevision,
          snapshot.workspacePolicyVersion ?? 0,
          membership.groupId,
          membership.groupPosition,
          membership.pinned
        ]
      )
      if (route) {
        if (!membership.groupId) throw new Error("组路由必须属于分组")
        this.groupRoutes.registerInExistingTransaction({
          groupId: membership.groupId,
          routePath: route.routePath,
          sessionId: snapshot.id,
          pageRole: route.pageRole,
          sourceEntryPath: route.sourceEntryPath,
          revision: snapshot.state.artifactRevision ?? 0
        })
      } else if (membership.groupId === null) {
        this.groupRoutes.removeBySession(snapshot.id)
      }
      this.db.run("DELETE FROM design_session_ui WHERE session_id = ?", [snapshot.id])
      messages.forEach((message, ordinal) => {
        this.db.run(
          "DELETE FROM design_messages WHERE session_id = ? AND ordinal = ? AND id != ?",
          [snapshot.id, ordinal, message.id]
        )
        this.db.run(
          `INSERT INTO design_messages VALUES (?, ?, ?, ?)
          ON CONFLICT(session_id, id) DO UPDATE SET ordinal=excluded.ordinal, payload=excluded.payload
          WHERE payload != excluded.payload OR ordinal != excluded.ordinal`,
          [snapshot.id, message.id, ordinal, JSON.stringify(message)]
        )
      })
      // The ordinal boundary also handles explicit retry removing the last error bubble.
      this.db.run("DELETE FROM design_messages WHERE session_id = ? AND ordinal >= ?", [
        snapshot.id,
        messages.length
      ])
      if (changeHistory) {
        this.db.run(
          "INSERT OR REPLACE INTO design_change_history VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
          [
            snapshot.id,
            changeHistory.id,
            changeHistory.revision,
            changeHistory.kind,
            changeHistory.action,
            changeHistory.summary.slice(0, 1_000),
            JSON.stringify(changeHistory.diff),
            changeHistory.createdAt
          ]
        )
        this.db.run(
          "DELETE FROM design_change_history WHERE session_id=? AND id NOT IN (SELECT id FROM design_change_history WHERE session_id=? ORDER BY created_at DESC LIMIT 50)",
          [snapshot.id, snapshot.id]
        )
      }
      if (events.length)
        this.db.run("INSERT INTO design_session_events VALUES (?, ?, ?)", [
          snapshot.id,
          snapshot.seq,
          JSON.stringify(
            events.map((event) => {
              if ((event as { type?: string; patchResult?: unknown }).patchResult)
                return { ...(event as object), html: undefined, tweaks: undefined }
              if ((event as { type?: string }).type !== "preview") return event
              const preview = (event as { preview: { html?: string } }).preview
              return { ...(event as object), preview: { ...preview, html: undefined } }
            })
          )
        ])
      if (request && snapshot.activeRunId) {
        this.db.run("INSERT INTO design_runs VALUES (?, ?, ?, ?, ?)", [
          snapshot.activeRunId,
          snapshot.id,
          request.requestId,
          snapshot.state.generationState,
          JSON.stringify(request)
        ])
      }
      if (completedRun)
        this.db.run("UPDATE design_runs SET status = ? WHERE id = ?", [
          completedRun.status,
          completedRun.id
        ])
      options?.afterSaveInTransaction?.()
      this.db.run("COMMIT")
      snapshot.workspaceRevision = workspaceRevision
      return membership
    } catch (error) {
      this.db.run("ROLLBACK")
      throw error
    }
  }

  lastPatch(id: string, operation: "undo" | "redo"): DesignPatchJournal | null {
    const row = this.rows(
      `SELECT payload FROM design_patch_journal WHERE session_id=? AND status=? ORDER BY rowid ${operation === "undo" ? "DESC" : "ASC"} LIMIT 1`,
      [id, operation === "undo" ? "applied" : "undone"]
    )[0]
    return row ? JSON.parse(String(row.payload)) : null
  }

  listAppliedPatches(id: string, limit = 20): DesignPatchJournal[] {
    const boundedLimit = Math.max(
      1,
      Math.min(20, Number.isFinite(limit) ? Math.trunc(limit) : 20)
    )
    return this.rows(
      "SELECT payload FROM design_patch_journal WHERE session_id=? AND status='applied' ORDER BY rowid DESC LIMIT ?",
      [id, boundedLimit]
    ).flatMap((row) => {
      try {
        const value = JSON.parse(String(row.payload))
        return value && typeof value === "object" ? [value as DesignPatchJournal] : []
      } catch {
        return []
      }
    })
  }

  listChangeHistory(id: string, limit = 50): DesignChangeHistory[] {
    const boundedLimit = Math.max(1, Math.min(50, Math.trunc(limit || 50)))
    return this.rows(
      "SELECT * FROM design_change_history WHERE session_id=? ORDER BY created_at DESC LIMIT ?",
      [id, boundedLimit]
    ).flatMap((row) => {
      try {
        return [{
          id: String(row.id),
          sessionId: String(row.session_id),
          revision: Number(row.revision),
          kind: String(row.kind) as DesignChangeHistory["kind"],
          action: String(row.action),
          summary: String(row.summary),
          diff: JSON.parse(String(row.diff_json)) as Record<string, unknown>,
          createdAt: Number(row.created_at)
        }]
      } catch {
        return []
      }
    })
  }

  editReceipt(id: string, commandId: string): DesignEditReceipt | null {
    const row = this.rows(
      "SELECT * FROM design_edit_receipts WHERE session_id=? AND command_id=?",
      [id, commandId]
    )[0]
    return row ? { commandId, hash: String(row.hash), revision: Number(row.revision) } : null
  }
  hasOtherPatch(id: string, operation: "undo" | "redo", exclude: string): boolean {
    return (
      this.rows(
        "SELECT id FROM design_patch_journal WHERE session_id=? AND status=? AND id != ? LIMIT 1",
        [id, operation === "undo" ? "applied" : "undone", exclude]
      ).length > 0
    )
  }

  pendingProjections(): Array<{ id: string; revision: number }> {
    return this.rows("SELECT * FROM design_artifact_outbox").map((r) => ({
      id: String(r.session_id),
      revision: Number(r.revision)
    }))
  }
  projectionSaved(id: string, revision: number): void {
    this.db.run("DELETE FROM design_artifact_outbox WHERE session_id=? AND revision=?", [
      id,
      revision
    ])
  }

  latestRequest(id: string): DesignRunRequest | null {
    const row = this.rows(
      "SELECT request FROM design_runs WHERE session_id = ? ORDER BY rowid DESC LIMIT 1",
      [id]
    )[0]
    return row ? JSON.parse(String(row.request)) : null
  }

  hasRunKind(id: string, kind: DesignRunRequest["kind"]): boolean {
    return (
      this.rows(
        "SELECT 1 FROM design_runs WHERE session_id = ? AND json_extract(request, '$.kind') = ? LIMIT 1",
        [id, kind]
      ).length > 0
    )
  }

  hasGeneration(id: string): boolean {
    return (
      this.rows(
        "SELECT 1 FROM design_runs WHERE session_id = ? AND json_extract(request, '$.kind') IN ('agent', 'image', 'canvas', 'patch') LIMIT 1",
        [id]
      ).length > 0
    )
  }

  findRequest(requestId: string): { sessionId: string; runId: string } | null {
    const row = this.rows("SELECT id, session_id FROM design_runs WHERE request_id = ?", [
      requestId
    ])[0]
    return row ? { sessionId: String(row.session_id), runId: String(row.id) } : null
  }

  recordWorkspaceRelocation(
    id: string,
    oldWorkspace: string,
    newWorkspace: string,
    oldFile: string,
    newFile: string,
    canvas: boolean
  ): void {
    this.db.run("INSERT INTO design_workspace_relocations VALUES (?, ?, ?, ?, ?, ?)", [
      id,
      oldWorkspace,
      newWorkspace,
      oldFile,
      newFile,
      Number(canvas)
    ])
  }

  listWorkspaceRelocations() {
    return this.rows("SELECT * FROM design_workspace_relocations").map((row) => ({
      id: String(row.session_id),
      oldWorkspace: String(row.old_workspace),
      newWorkspace: String(row.new_workspace),
      oldFile: String(row.old_file),
      newFile: String(row.new_file),
      canvas: Boolean(row.canvas)
    }))
  }

  completeWorkspaceRelocation(id: string): void {
    this.db.run("DELETE FROM design_workspace_relocations WHERE session_id = ?", [id])
  }

  listHtmlCleanup(): Array<{ id: string; workspacePath: string }> {
    return this.rows("SELECT * FROM design_html_cleanup_outbox").map((row) => ({
      id: String(row.session_id),
      workspacePath: String(row.workspace_path)
    }))
  }

  completeHtmlCleanup(id: string): void {
    this.db.run("DELETE FROM design_html_cleanup_outbox WHERE session_id = ?", [id])
  }

  remove(id: string, canvasWorkspace?: string, htmlWorkspace?: string): void {
    this.db.run("BEGIN IMMEDIATE")
    try {
      for (const table of [
        "design_session_ui",
        "design_messages",
        "design_runs",
        "design_session_events",
        "design_draft_previews",
        "design_patch_journal",
        "design_artifact_outbox",
        "design_edit_receipts",
        "design_change_history",
        "design_canvas_head",
        "design_canvas_history",
        "design_canvas_receipts"
      ]) {
        this.db.run(`DELETE FROM ${table} WHERE session_id = ?`, [id])
      }
      // Goal storage is initialized by DesignGoalStore, but SessionStore is also
      // used independently in migration and unit-test contexts where those
      // tables may not exist yet.
      for (const table of ["design_session_goals", "design_session_goal_events"]) {
        if (this.rows("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?", [table]).length)
          this.db.run(`DELETE FROM ${table} WHERE design_session_id = ?`, [id])
      }
      this.db.run("DELETE FROM design_gate_checkpoints WHERE session_id = ?", [id])
      this.groupRoutes.removeBySession(id)
      this.db.run("DELETE FROM design_canvas_outbox WHERE session_id=? AND kind='project'", [id])
      if (canvasWorkspace)
        this.db.run("INSERT OR REPLACE INTO design_canvas_outbox VALUES (?, 'remove', ?, 0)", [
          id,
          canvasWorkspace
        ])
      this.pushGrants?.revokeCanvas(id, "canvas-deleted")
      invalidateDesignSessionAuthorizations(this.db, { kind: "design", id }, "session-deleted")
      removeDesignAttachmentScope({ kind: "design", id })
      if (htmlWorkspace)
        this.db.run("INSERT OR IGNORE INTO design_html_cleanup_outbox VALUES (?, ?)", [
          id,
          htmlWorkspace
        ])
      this.db.run("DELETE FROM design_sessions WHERE id = ?", [id])
      this.db.run("INSERT OR IGNORE INTO design_session_tombstones VALUES (?)", [id])
      this.db.run("COMMIT")
    } catch (error) {
      this.db.run("ROLLBACK")
      throw error
    }
  }

  listGroupRoutes(groupId: string): DesignGroupRoute[] {
    return this.groupRoutes.listByGroup(groupId)
  }

  resolveGroupRoute(groupId: string, routePath: string): DesignGroupRoute | null {
    return this.groupRoutes.getByRoute(groupId, routePath)
  }

  getSessionRoute(sessionId: string): DesignGroupRoute | null {
    return this.groupRoutes.getBySession(sessionId)
  }

  removeSessionRoute(sessionId: string): void {
    this.transaction(() => {
      this.groupRoutes.removeBySession(sessionId)
    })
  }

  updateSessionRoute(input: {
    sessionId: string
    routePath: string
    pageRole?: DesignPageRole
    expectedRevision?: number
  }): DesignGroupRoute {
    return this.transaction(() => {
      const row = this.rows("SELECT group_id, state FROM design_sessions WHERE id=?", [input.sessionId])[0]
      if (!row || row.group_id == null) throw new Error("设计会话未加入分组")
      const current = this.groupRoutes.getBySession(input.sessionId)
      if (input.expectedRevision !== undefined && current?.revision !== input.expectedRevision)
        throw new Error("分组路由已变更，请重试")
      const state = JSON.parse(String(row.state)) as Record<string, unknown>
      const packageRef = state.artifactPackage as { entryPath?: unknown } | undefined
      return this.groupRoutes.registerInExistingTransaction({
        groupId: String(row.group_id),
        routePath: input.routePath,
        sessionId: input.sessionId,
        pageRole: input.pageRole ?? current?.pageRole ?? "screen",
        sourceEntryPath:
          current?.sourceEntryPath ??
          (typeof packageRef?.entryPath === "string" ? packageRef.entryPath : input.routePath),
        revision: (current?.revision ?? 0) + 1
      })
    })
  }

  getGateCheckpoint(sessionId: string, stage: DesignGateStage): DesignGateCheckpoint | null {
    const row = this.rows("SELECT * FROM design_gate_checkpoints WHERE session_id=? AND stage=?", [sessionId, stage])[0]
    if (!row) return null
    const storedPayload = JSON.parse(String(row.payload_json)) as unknown
    const wrapped = storedPayload && typeof storedPayload === "object" && !Array.isArray(storedPayload) &&
      "payload" in storedPayload ? storedPayload as { payload: unknown; ownerWindowId?: unknown } : null
    return {
      sessionId: String(row.session_id), stage: String(row.stage) as DesignGateStage,
      runId: String(row.run_id), requestId: String(row.request_id), status: String(row.status) as DesignGateStatus,
      payload: wrapped ? wrapped.payload : storedPayload,
      ...(row.answer_json == null ? {} : { answer: JSON.parse(String(row.answer_json)) }),
      revision: Number(row.revision), createdAt: Number(row.created_at), updatedAt: Number(row.updated_at),
      ...(wrapped && typeof wrapped.ownerWindowId === "number" ? { ownerWindowId: wrapped.ownerWindowId } : {})
    }
  }

  saveGateCheckpoint(checkpoint: DesignGateCheckpoint): DesignGateCheckpoint {
    this.db.run(`INSERT INTO design_gate_checkpoints
      (session_id, stage, run_id, request_id, status, payload_json, answer_json, revision, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(session_id, stage) DO UPDATE SET run_id=excluded.run_id, request_id=excluded.request_id,
      status=excluded.status, payload_json=excluded.payload_json, answer_json=excluded.answer_json,
      revision=excluded.revision, updated_at=excluded.updated_at`, [
      checkpoint.sessionId, checkpoint.stage, checkpoint.runId, checkpoint.requestId, checkpoint.status,
      JSON.stringify(checkpoint.ownerWindowId === undefined ? checkpoint.payload : { payload: checkpoint.payload, ownerWindowId: checkpoint.ownerWindowId }),
      checkpoint.answer === undefined ? null : JSON.stringify(checkpoint.answer), checkpoint.revision,
      checkpoint.createdAt, checkpoint.updatedAt
    ])
    return this.getGateCheckpoint(checkpoint.sessionId, checkpoint.stage)!
  }

  updateGateCheckpoint(sessionId: string, stage: DesignGateStage, patch: Partial<DesignGateCheckpoint>): DesignGateCheckpoint {
    const current = this.getGateCheckpoint(sessionId, stage)
    if (!current) throw new Error("设计门控不存在")
    const next = { ...current, ...patch, sessionId, stage, updatedAt: patch.updatedAt ?? Date.now() }
    return this.saveGateCheckpoint(next)
  }

  listGateCheckpoints(sessionId: string): DesignGateCheckpoint[] {
    return (["stage-minus-one", "stage-two"] as const).map((stage) => this.getGateCheckpoint(sessionId, stage)).filter(Boolean) as DesignGateCheckpoint[]
  }

  listGroupDeliverables(groupId: string): DesignGroupDeliverable[] {
    return this.rows("SELECT * FROM design_group_deliverables WHERE group_id=? ORDER BY relative_path", [groupId]).map((row) => ({
      id: String(row.id), groupId: String(row.group_id), relativePath: String(row.relative_path), mimeType: String(row.mime_type),
      contentHash: String(row.content_hash), sourceRunId: String(row.source_run_id), content: String(row.content),
      createdAt: Number(row.created_at), updatedAt: Number(row.updated_at)
    }))
  }

  replaceGroupDeliverables(groupId: string, sourceRunId: string, deliverables: Array<Omit<DesignGroupDeliverable, "id" | "groupId" | "sourceRunId" | "createdAt" | "updatedAt">>): DesignGroupDeliverable[] {
    return this.transaction(() => {
      const now = Date.now()
      for (const item of deliverables) {
        const relativePath = normalizeDesignGroupRoutePath(item.relativePath)
        this.db.run(`INSERT INTO design_group_deliverables
          (id, group_id, relative_path, mime_type, content_hash, source_run_id, content, created_at, updated_at)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
          ON CONFLICT(group_id, relative_path) DO UPDATE SET mime_type=excluded.mime_type,
          content_hash=excluded.content_hash, source_run_id=excluded.source_run_id, content=excluded.content, updated_at=excluded.updated_at`, [
          randomUUID(), groupId, relativePath, item.mimeType, item.contentHash, sourceRunId, item.content, now, now
        ])
      }
      return this.listGroupDeliverables(groupId)
    })
  }

  commitGroupPackage(input: {
    groupId: string
    sessions: Array<{ id: string }>
    routes: Array<Pick<DesignGroupRoute, "routePath" | "sessionId" | "pageRole" | "sourceEntryPath" | "revision">>
    deliverables: Array<Omit<DesignGroupDeliverable, "id" | "groupId" | "sourceRunId" | "createdAt" | "updatedAt">>
    runId: string
  }): void {
    this.transaction(() => {
      this.requireGroup(input.groupId)
      for (const session of input.sessions) {
        if (!this.rows("SELECT 1 FROM design_sessions WHERE id=?", [session.id]).length)
          throw new Error(`分组包会话不存在：${session.id}`)
      }
      // A group-package commit is additive. Preserve existing group members and
      // only register the frozen routes belonging to this run. Route uniqueness
      // and session/group ownership are enforced by the route store and SQLite.
      for (const route of input.routes) {
        const session = this.rows("SELECT group_id FROM design_sessions WHERE id=?", [route.sessionId])[0]
        if (!session || String(session.group_id) !== input.groupId)
          throw new Error(`分组包会话不属于目标分组：${route.sessionId}`)
        this.groupRoutes.registerInExistingTransaction({ groupId: input.groupId, ...route })
      }
      const now = Date.now()
      for (const item of input.deliverables) {
        const relativePath = normalizeDesignGroupRoutePath(item.relativePath)
        this.db.run(`INSERT INTO design_group_deliverables
          (id, group_id, relative_path, mime_type, content_hash, source_run_id, content, created_at, updated_at)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
          ON CONFLICT(group_id, relative_path) DO UPDATE SET mime_type=excluded.mime_type,
          content_hash=excluded.content_hash, source_run_id=excluded.source_run_id, content=excluded.content, updated_at=excluded.updated_at`, [
          randomUUID(), input.groupId, relativePath, item.mimeType, item.contentHash ?? "", input.runId, item.content ?? "", now, now
        ])
      }
    })
  }
}
