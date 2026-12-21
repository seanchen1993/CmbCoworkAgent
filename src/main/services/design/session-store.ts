import type { DesignRequirementOrigin } from "../../../shared/requirement-design-source"
import { realpathSync } from "node:fs"
import { resolve } from "node:path"
import { runSchemaMigration } from "../../db/schema-migration"
import { DEFAULT_DESIGN_SESSION_SETTINGS } from "../../../shared/managed-design-session"
import { resolveAgentOutputStyle } from "../../../shared/agent-output-style"
import { invalidateDesignSessionAuthorizations } from "./session-authorizations"

import type { CanvasBatchResult, CanvasSourceKind } from "../../../shared/design-canvas"
import type { DesignUiPatch } from "../../../shared/design-ui-patch"
import type { NativeSqliteAdapter } from "../../db/native-sqlite-adapter"
import type {
  DesignSessionSnapshot,
  DesignRunRequest,
  Message
} from "../../../shared/managed-design-session"
import type { DesignAppliedPatch } from "../../../shared/design-patch"
import type { TweakValues, DesignTweaksState } from "../../../shared/design-tweaks"
import { compareDesignSessionOrder, withDesignSessionOrder } from "../../../shared/design-session-order"
import { normalizeDesignModelId } from "../../../shared/design-model-selection"

export interface DesignPatchJournal {
  id: string
  action: "apply" | "undo" | "redo"
  beforeHtml: string
  afterHtml: string
  beforeTweaks: TweakValues
  beforeOverrides?: Record<string, TweakValues[string] | null>
  afterTweaks: TweakValues
  patch: DesignAppliedPatch
  direct?: { full?: boolean; before: DesignTweaksState | null; after: DesignTweaksState | null; keys: string[] }
}
export interface DesignEditReceipt {
  commandId: string
  hash: string
  revision: number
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

function workspaceIdentity(workspace: string | null): string | null {
  if (!workspace) return null
  let canonical = resolve(workspace)
  try { canonical = realpathSync(canonical) } catch { /* Legacy paths may no longer exist. */ }
  return process.platform === "win32" ? canonical.toLowerCase() : canonical
}

/** Separate from model checkpoints: this is the durable, user-visible transcript. */
export class DesignSessionStore {
  constructor(
    private readonly db: NativeSqliteAdapter,
    private readonly pushGrants?: import("./capabilities/push-grant-repository").DesignPushGrantRepository
  ) {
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
    `)
    runSchemaMigration(db, "design-session-settings-v1", () => {
      db.run(`ALTER TABLE design_sessions ADD COLUMN settings_json TEXT NOT NULL DEFAULT '{}';
        ALTER TABLE design_sessions ADD COLUMN settings_revision INTEGER NOT NULL DEFAULT 0;
        ALTER TABLE design_sessions ADD COLUMN workspace_revision INTEGER NOT NULL DEFAULT 0;`)
    })
    runSchemaMigration(db, "design-session-workspace-policy-v1", () => {
      db.run("ALTER TABLE design_sessions ADD COLUMN workspace_policy_version INTEGER NOT NULL DEFAULT 0")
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

  list(): DesignSessionSnapshot[] {
    return this.rows("SELECT * FROM design_sessions")
      .map((row) => this.decode(row))
      .sort((left, right) => compareDesignSessionOrder(left.meta, right.meta))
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
    ).map(row => ({
      sessionId: String(row.id),
      workspacePath: String(row.workspace_path),
      title: typeof row.title === "string" ? row.title : "离线画布",
      revision: Number(row.revision)
    }))
  }

  listWorkspacePaths(): string[] {
    return this.rows("SELECT DISTINCT workspace_path FROM design_sessions WHERE workspace_path IS NOT NULL")
      .map((row) => String(row.workspace_path)).filter(Boolean)
  }

  listSummaries(): DesignSessionSummary[] {
    return this.rows(
      `SELECT id, seq, meta, workspace_path, workspace_policy_version, active_run_id, last_seen_seq,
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
              (typeof parsedMeta.updatedAt !== "number" || !Number.isFinite(parsedMeta.updatedAt))) ||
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
              meta: parsedMeta,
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
      .sort((left, right) => compareDesignSessionOrder(left.meta, right.meta))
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
      meta: JSON.parse(String(row.meta)),
      state,
      settings: {
        memoryEnabled: settings.memoryEnabled === true,
        outputStyle: resolveAgentOutputStyle(settings.outputStyle)
      },
      settingsRevision: Number(row.settings_revision),
      workspaceRevision: Number(row.workspace_revision),
      ...(row.workspace_policy_version ? { workspacePolicyVersion: Number(row.workspace_policy_version) } : {}),
      workspacePath: row.workspace_path == null ? null : String(row.workspace_path),
      activeRunId: row.active_run_id == null ? null : String(row.active_run_id),
      lastSeenSeq: Number(row.last_seen_seq)
    }
  }

  markRead(id: string, lastSeenSeq: number, unread: boolean): void {
    this.db.run(
      "UPDATE design_sessions SET last_seen_seq = ?, meta = json_set(meta, '$.unread', json(?)) WHERE id = ?",
      [lastSeenSeq, JSON.stringify(unread), id]
    )
  }

  saveUi(id: string, seq: number, patch: DesignUiPatch, meta: DesignSessionSnapshot["meta"]): void {
    this.db.run("BEGIN IMMEDIATE")
    try {
      const previous = this.rows("SELECT payload FROM design_session_ui WHERE session_id = ?", [id])[0]
      const ui = { ...(previous ? JSON.parse(String(previous.payload)) : {}), ...patch }
      this.db.run("INSERT INTO design_session_ui VALUES (?, ?) ON CONFLICT(session_id) DO UPDATE SET payload=excluded.payload", [id, JSON.stringify(ui)])
      this.db.run("UPDATE design_sessions SET seq=?, meta=? WHERE id=?", [seq, JSON.stringify(meta), id])
      this.db.run("COMMIT")
    } catch (error) { this.db.run("ROLLBACK"); throw error }
  }

  /** Message projection, journal cursor and run status advance in one transaction. */
  canvasHead(id: string): CanvasHead | null {
    const row = this.rows("SELECT * FROM design_canvas_head WHERE session_id=?", [id])[0]
    return row ? {
      source: row.source as CanvasSourceKind, revision: Number(row.revision),
      sha256: String(row.scene_sha256), cursor: Number(row.history_cursor),
      tip: Number(row.history_tip), previewRevision: row.preview_revision == null ? null : Number(row.preview_revision)
    } : null
  }

  canvasReceipt(id: string, commandId: string) {
    const row = this.rows("SELECT hash, revision, result FROM design_canvas_receipts WHERE session_id=? AND command_id=?", [id, commandId])[0]
    return row ? { hash: String(row.hash), revision: Number(row.revision),
      result: typeof row.result === "string" ? JSON.parse(row.result) as CanvasBatchResult : undefined } : null
  }

  canvasHistory(id: string, step: number) {
    const row = this.rows("SELECT before_revision, after_revision FROM design_canvas_history WHERE session_id=? AND step=?", [id, step])[0]
    return row ? { before: Number(row.before_revision), after: Number(row.after_revision) } : null
  }

  canvasOutbox() {
    return this.rows("SELECT * FROM design_canvas_outbox").map((row) => ({
      id: String(row.session_id), kind: String(row.kind), workspace: String(row.workspace_path), revision: Number(row.revision)
    }))
  }

  completeCanvasProjection(id: string, kind: string, workspace: string, revision: number) {
    this.db.run("DELETE FROM design_canvas_outbox WHERE session_id=? AND kind=? AND workspace_path=? AND revision=?", [id, kind, workspace, revision])
  }

  private saveCanvas(id: string, workspace: string, commit: CanvasCommit) {
    const actual = this.canvasHead(id)?.revision ?? null
    if (actual !== commit.baseRevision || this.wasDeleted(id)) throw new Error("画布修订冲突")
    this.db.run(`INSERT INTO design_canvas_head VALUES (?, ?, 1, ?, ?, ?, ?, ?)
      ON CONFLICT(session_id) DO UPDATE SET revision=excluded.revision,
      scene_sha256=excluded.scene_sha256, history_cursor=excluded.history_cursor,
      history_tip=excluded.history_tip, preview_revision=excluded.preview_revision`,
      [id, commit.revision, commit.source, commit.sha256, commit.cursor, commit.tip, commit.previewRevision])
    if (commit.step) {
      this.db.run("DELETE FROM design_canvas_history WHERE session_id=? AND step>=?", [id, commit.cursor])
      this.db.run("INSERT INTO design_canvas_history VALUES (?, ?, ?, ?)", [id, commit.cursor, commit.step.before, commit.step.after])
    }
    if (commit.receipt)
      this.db.run("INSERT INTO design_canvas_receipts VALUES (?, ?, ?, ?, ?)", [id, commit.receipt.commandId, commit.receipt.hash, commit.revision,
        commit.receipt.result ? JSON.stringify(commit.receipt.result) : null])
    this.db.run("INSERT OR REPLACE INTO design_canvas_outbox VALUES (?, 'project', ?, ?)", [id, workspace, commit.revision])
    if (commit.oldWorkspace) {
      this.pushGrants?.revokeCanvas(id, "canvas-moved")
      this.db.run("DELETE FROM design_canvas_outbox WHERE session_id=? AND kind='project' AND workspace_path=?", [id, commit.oldWorkspace])
      if (!commit.retainOldWorkspace) this.db.run("INSERT OR REPLACE INTO design_canvas_outbox VALUES (?, 'remove', ?, ?)", [id, commit.oldWorkspace, commit.revision])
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
    trustedOrigin?: DesignRequirementOrigin
  ): void {
    const { messages, ...state } = snapshot.state
    this.db.run("BEGIN IMMEDIATE")
    try {
      if (canvasCommit) {
        if (!snapshot.workspacePath) throw new Error("画布工作区不可用")
        this.saveCanvas(snapshot.id, snapshot.workspacePath, canvasCommit)
      }
      const previous = this.rows(
        "SELECT json_extract(state, '$.html') AS html, json_extract(state, '$.artifactPackage.version') AS packageVersion, json_extract(state, '$.requirementOrigin') AS requirementOrigin, json_extract(meta, '$.lastSubmittedAt') AS lastSubmittedAt, workspace_path, workspace_revision FROM design_sessions WHERE id=?",
        [snapshot.id]
      )[0]
      const origin = trustedOrigin ?? (typeof previous?.requirementOrigin === "string"
        ? JSON.parse(previous.requirementOrigin) as DesignRequirementOrigin
        : undefined)
      if (origin) state.requirementOrigin = origin
      else delete state.requirementOrigin
      const workspaceChanged = previous && previous.workspace_path !== snapshot.workspacePath && workspaceIdentity(previous.workspace_path as string | null) !== workspaceIdentity(snapshot.workspacePath)
      const workspaceRevision = Number(previous?.workspace_revision ?? 0) + Number(Boolean(workspaceChanged))
      if (workspaceChanged) {
        invalidateDesignSessionAuthorizations(this.db, { kind: "design", id: snapshot.id }, "workspace-moved")
      }
      const artifactChanged = previous && (
        previous.html !== snapshot.state.html ||
        (previous.packageVersion ?? null) !== (snapshot.state.artifactPackage?.version ?? null)
      )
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
          settings_json, settings_revision, workspace_revision, workspace_policy_version
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(id) DO UPDATE SET seq=excluded.seq, meta=excluded.meta,
        state=excluded.state, workspace_path=excluded.workspace_path,
        active_run_id=excluded.active_run_id, last_seen_seq=excluded.last_seen_seq,
        settings_json=excluded.settings_json, settings_revision=excluded.settings_revision,
        workspace_revision=excluded.workspace_revision, workspace_policy_version=excluded.workspace_policy_version`,
        [
          snapshot.id,
          snapshot.seq,
          JSON.stringify(withDesignSessionOrder(snapshot.meta,
            typeof previous?.lastSubmittedAt === "number" ? previous.lastSubmittedAt : undefined)),
          JSON.stringify(draft ? { ...state, draftPreview: { ...draft, html: "" } } : state),
          snapshot.workspacePath,
          snapshot.activeRunId,
          snapshot.lastSeenSeq,
          JSON.stringify(snapshot.settings ?? DEFAULT_DESIGN_SESSION_SETTINGS),
          snapshot.settingsRevision ?? 0,
          workspaceRevision,
          snapshot.workspacePolicyVersion ?? 0
        ]
      )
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
      this.db.run("COMMIT")
      snapshot.workspaceRevision = workspaceRevision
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

  recordWorkspaceRelocation(id: string, oldWorkspace: string, newWorkspace: string, oldFile: string, newFile: string, canvas: boolean): void {
    this.db.run("INSERT INTO design_workspace_relocations VALUES (?, ?, ?, ?, ?, ?)",
      [id, oldWorkspace, newWorkspace, oldFile, newFile, Number(canvas)])
  }

  listWorkspaceRelocations() {
    return this.rows("SELECT * FROM design_workspace_relocations").map((row) => ({
      id: String(row.session_id), oldWorkspace: String(row.old_workspace), newWorkspace: String(row.new_workspace),
      oldFile: String(row.old_file), newFile: String(row.new_file), canvas: Boolean(row.canvas)
    }))
  }

  completeWorkspaceRelocation(id: string): void {
    this.db.run("DELETE FROM design_workspace_relocations WHERE session_id = ?", [id])
  }

  listHtmlCleanup(): Array<{ id: string; workspacePath: string }> {
    return this.rows("SELECT * FROM design_html_cleanup_outbox").map((row) => ({
      id: String(row.session_id), workspacePath: String(row.workspace_path)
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
        "design_canvas_head",
        "design_canvas_history",
        "design_canvas_receipts"
      ]) {
        this.db.run(`DELETE FROM ${table} WHERE session_id = ?`, [id])
      }
      this.db.run("DELETE FROM design_canvas_outbox WHERE session_id=? AND kind='project'", [id])
      if (canvasWorkspace) this.db.run("INSERT OR REPLACE INTO design_canvas_outbox VALUES (?, 'remove', ?, 0)", [id, canvasWorkspace])
      this.pushGrants?.revokeCanvas(id, "canvas-deleted")
      invalidateDesignSessionAuthorizations(this.db, { kind: "design", id }, "session-deleted")
      if (htmlWorkspace) this.db.run("INSERT OR IGNORE INTO design_html_cleanup_outbox VALUES (?, ?)", [id, htmlWorkspace])
      this.db.run("DELETE FROM design_sessions WHERE id = ?", [id])
      this.db.run("INSERT OR IGNORE INTO design_session_tombstones VALUES (?)", [id])
      this.db.run("COMMIT")
    } catch (error) {
      this.db.run("ROLLBACK")
      throw error
    }
  }
}
