import type { NativeSqliteAdapter } from "../../db/native-sqlite-adapter"

export function invalidateDesignSessionAuthorizations(
  db: NativeSqliteAdapter,
  subject: { kind: "design"; id: string },
  reason: "workspace-moved" | "session-deleted"
): void {
  // Standalone design stores can run without the desktop authorization schema.
  if (
    db.exec("SELECT 1 FROM db_schema_migrations WHERE migration_id = ?", [
      "task-commit-design-subject-v1"
    ])[0]?.values.length
  ) {
    for (const table of ["task_commit_bindings", "task_commit_receipts", "task_commit_edits"]) {
      db.run(`DELETE FROM ${table} WHERE subject_kind = 'design' AND thread_id = ?`, [subject.id])
    }
  }
  if (
    !db.exec("SELECT 1 FROM db_schema_migrations WHERE migration_id = ?", [
      "im-design-targets-v1"
    ])[0]?.values.length
  )
    return
  const now = Date.now()
  const state = reason === "session-deleted" ? "revoked" : "suspended"
  db.run(
    `UPDATE im_thread_grants SET state = ?, grant_version = grant_version + 1,
    suspend_reason = ?, updated_at = ?, revoked_at = ?
    WHERE subject_kind = 'design' AND thread_id = ? AND state <> 'revoked'`,
    [state, reason, now, state === "revoked" ? now : null, subject.id]
  )
  db.run(
    `UPDATE im_targets SET state = ?, suspend_reason = ?, updated_at = ?
    WHERE subject_kind = 'design' AND thread_id = ? AND state <> 'revoked'`,
    [state, reason, now, subject.id]
  )
  db.run(
    `UPDATE im_conversations SET active_target_id = (
      SELECT target_id FROM im_targets WHERE conversation_key = im_conversations.conversation_key
      AND kind = 'inbox' AND state = 'active' ORDER BY created_at, target_id LIMIT 1
    ), updated_at = ? WHERE active_target_id IN (
      SELECT target_id FROM im_targets WHERE subject_kind = 'design' AND thread_id = ?
    )`,
    [now, subject.id]
  )
  db.run(
    `UPDATE im_session_links SET invalidated_at = ?
    WHERE subject_kind = 'design' AND thread_id = ? AND invalidated_at IS NULL`,
    [now, subject.id]
  )
  db.run(
    `UPDATE im_session_switch_cards SET state = CASE WHEN state = 'pending' THEN 'skipped' ELSE state END,
    update_pending = 0 WHERE code IN (
      SELECT code FROM im_session_links WHERE subject_kind = 'design' AND thread_id = ?
    )`,
    [subject.id]
  )
}
