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
}

export function fileJobReceiptScope(scope: FileJobScope, owner: FileJobReceiptOwner) {
  return createHash("sha256").update(JSON.stringify([
    owner.threadId, threadIncarnationKey(owner.incarnation), normalizeGitWorkspacePathKey(owner.workspacePath ?? ""),
    ...(scope.kind === "bot" ? ["bot", scope.botId, scope.groupId ?? null, scope.workId ?? null] : ["thread"])
  ])).digest("hex")
}

export function initializeFileJobReceipts(db: NativeSqliteAdapter) {
  db.run(`CREATE TABLE IF NOT EXISTS file_job_handoffs (
    token TEXT PRIMARY KEY NOT NULL, thread_id TEXT NOT NULL, scope TEXT NOT NULL, attachment_id TEXT NOT NULL,
    attempt INTEGER NOT NULL, accepted_at INTEGER NOT NULL
  )`)
  db.run("CREATE INDEX IF NOT EXISTS file_job_handoffs_thread ON file_job_handoffs(thread_id)")
}

const retainedLimit = 32_768

/** A token proves only completion of this handoff. Neither file data nor authority is stored here. */
export function recordFileJobHandoffs(db: NativeSqliteAdapter, threadId: string, scope: string, tickets: FileJobTicket[]) {
  const now = Date.now()
  db.withImmediateWriteTransaction(() => {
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
