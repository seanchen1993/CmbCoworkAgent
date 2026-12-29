import { createHash } from "node:crypto"
import { MAX_ATTACHMENT_PICKER_FILES } from "../../shared/file-attachment"
import type { FileJobScope, FileJobTicket } from "../../shared/file-jobs"
import { threadIncarnationKey, type ThreadIncarnationSnapshot } from "../../shared/thread-incarnation"
import { normalizeGitWorkspacePathKey } from "../../shared/workspace-path"
import type { NativeSqliteAdapter } from "./native-sqlite-adapter"

export interface FileJobReceiptOwner {
  threadId: string
  workspacePath: string | null
  incarnation: ThreadIncarnationSnapshot
  kind?: "thread" | "bot" | "design" | "design-draft"
  designSessionId?: string
  draftId?: string
}

export interface PendingFileJob {
  token: string
  scope: FileJobScope
  owner: FileJobReceiptOwner
}

export function fileJobReceiptScope(scope: FileJobScope, owner: FileJobReceiptOwner) {
  return createHash("sha256").update(JSON.stringify([
    owner.threadId, threadIncarnationKey(owner.incarnation), normalizeGitWorkspacePathKey(owner.workspacePath ?? ""),
    ...(scope.kind === "bot" ? ["bot", scope.botId, scope.groupId ?? null, scope.workId ?? null] :
      scope.kind === "design" ? ["design", scope.designSessionId] :
        scope.kind === "design-draft" ? ["design-draft", scope.draftId] : ["thread"])
  ])).digest("hex")
}

export function initializeFileJobReceipts(db: NativeSqliteAdapter) {
  db.run(`CREATE TABLE IF NOT EXISTS file_job_pending (
    token TEXT PRIMARY KEY NOT NULL, scope_json TEXT NOT NULL, owner_json TEXT NOT NULL,
    assets TEXT NOT NULL DEFAULT '[]', bot_preparation TEXT
  )`)
  db.run(`CREATE TABLE IF NOT EXISTS file_job_handoffs (
    token TEXT PRIMARY KEY NOT NULL, thread_id TEXT NOT NULL, scope TEXT NOT NULL, attachment_id TEXT NOT NULL,
    attempt INTEGER NOT NULL, accepted_at INTEGER NOT NULL
  )`)
  db.run("CREATE INDEX IF NOT EXISTS file_job_handoffs_thread ON file_job_handoffs(thread_id)")
  // Host-only original locations. Neither transcript reads nor model inputs include this table.
  db.run(`CREATE TABLE IF NOT EXISTS file_job_origins (
    id TEXT PRIMARY KEY NOT NULL, thread_id TEXT NOT NULL, card TEXT NOT NULL UNIQUE,
    job TEXT NOT NULL, source TEXT NOT NULL
  )`)
  db.run("CREATE INDEX IF NOT EXISTS file_job_origins_thread ON file_job_origins(thread_id)")
  // Older databases have only JSON ownership. Additive columns keep those rows readable
  // while allowing new Design scopes to be indexed without rewriting existing receipts.
  const columns = new Set((db.exec("PRAGMA table_info(file_job_pending)")[0]?.values ?? []).map(row => String(row[1])))
  if (!columns.has("owner_kind")) db.run("ALTER TABLE file_job_pending ADD COLUMN owner_kind TEXT NOT NULL DEFAULT 'thread'")
  const handoffColumns = new Set((db.exec("PRAGMA table_info(file_job_handoffs)")[0]?.values ?? []).map(row => String(row[1])))
  if (!handoffColumns.has("owner_kind")) db.run("ALTER TABLE file_job_handoffs ADD COLUMN owner_kind TEXT NOT NULL DEFAULT 'thread'")
}

const retainedLimit = 32_768

export function beginPendingFileJob(db: NativeSqliteAdapter, job: PendingFileJob) {
  // Persist only the validated scope fields. An IPC caller may have sent additional properties.
  const { scope } = job
  const saved: FileJobScope = scope.kind === "bot"
    ? { kind: "bot", botId: scope.botId, groupId: scope.groupId, workId: scope.workId, threadId: scope.threadId }
    : scope.kind === "thread"
      ? { kind: "thread", threadId: scope.threadId, workspacePath: scope.workspacePath }
      : scope.kind === "design"
        ? { kind: "design", designSessionId: scope.designSessionId, workspacePath: scope.workspacePath }
        : { kind: "design-draft", draftId: scope.draftId, workspacePath: scope.workspacePath }
  db.run("INSERT INTO file_job_pending(token,scope_json,owner_json) VALUES(?,?,?)",
    [job.token, JSON.stringify(saved), JSON.stringify(job.owner)])
  db.run("UPDATE file_job_pending SET owner_kind=? WHERE token=?", [job.owner.kind ?? scope.kind, job.token])
}

export function hasPendingFileJob(db: NativeSqliteAdapter, token: string) {
  return Boolean(db.exec("SELECT 1 FROM file_job_pending WHERE token=?", [token])[0]?.values.length)
}

export function registerPendingChatAsset(db: NativeSqliteAdapter, token: string, assetId: string) {
  db.run("UPDATE file_job_pending SET assets=json_insert(assets,'$[#]',?) WHERE token=?", [assetId, token])
  if (db.getRowsModified() !== 1) throw new Error("附件作业已失效，请重新选择")
}

/** Design attachments use the same crash-safe receipt list, with a scope-specific cleanup owner. */
export const registerPendingDesignAsset = registerPendingChatAsset

/** Both legacy and durable handoffs consume rollback ownership in the acknowledgement transaction. */
export function recordFileJobHandoffs(db: NativeSqliteAdapter, threadId: string, scope: string, tickets: FileJobTicket[], durable: boolean) {
  const now = Date.now()
  db.withImmediateWriteTransaction(() => {
    db.run("DELETE FROM file_job_pending WHERE token IN (SELECT json_extract(value,'$.token') FROM json_each(?))",
      [JSON.stringify(tickets)])
    if (db.getRowsModified() !== tickets.length) throw new Error("附件接管状态已变化")
    if (!durable) return
    const pending = Number(db.exec("SELECT count(*) FROM file_job_handoffs")[0].values[0][0])
    if (pending + tickets.length > retainedLimit)
      throw new Error("未核对的附件接管记录已满，请清理或打开原草稿后重试。")
    db.run(`INSERT INTO file_job_handoffs(token,thread_id,scope,attachment_id,attempt,accepted_at)
      SELECT json_extract(value,'$.token'), ?, ?, json_extract(value,'$.attachmentId'),
        json_extract(value,'$.attempt'), ? FROM json_each(?)`, [threadId, scope, now, JSON.stringify(tickets)])
  })
}

export function matchFileJobHandoffs(db: NativeSqliteAdapter, scope: string, tickets: FileJobTicket[], forget: boolean) {
  if (!Array.isArray(tickets) || tickets.length > MAX_ATTACHMENT_PICKER_FILES ||
      new Set(tickets.map(t => t?.attachmentId)).size !== tickets.length ||
      Array.from(tickets).some(t => !t || typeof t.token !== "string" ||
        !/^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/i.test(t.token) ||
        typeof t.attachmentId !== "string" || !t.attachmentId || t.attachmentId.length > 256 ||
        !Number.isSafeInteger(t.attempt) || t.attempt < 1))
    throw new Error("无效的附件接管凭据")
  const matched = `SELECT h.token FROM json_each(?) t JOIN file_job_handoffs h ON h.token=json_extract(t.value,'$.token')
    WHERE h.scope=? AND h.attachment_id=json_extract(t.value,'$.attachmentId')
      AND h.attempt=json_extract(t.value,'$.attempt')`
  const args = [JSON.stringify(tickets.map(({ token, attempt, attachmentId }) => ({ token, attempt, attachmentId }))), scope]
  if (forget) {
    db.run(`DELETE FROM file_job_handoffs WHERE token IN (${matched})`, args)
    return []
  }
  const rows = db.exec(`SELECT attachment_id FROM file_job_handoffs WHERE token IN (${matched})`, args)[0]?.values ?? []
  return rows.map(([id]) => String(id))
}
