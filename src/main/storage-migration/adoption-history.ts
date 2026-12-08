import type { DatabaseSync } from "node:sqlite"
import { adoptionRootKey, commitJobKey } from "../services/adoption-path-identity"

const columns = {
  gen_events: ["file_path"],
  pending_gen_repos: ["file_path"],
  adopt_line_details: ["file_path", "common_dir", "source_root"],
  commit_jobs: ["repo_path"]
}

export function isAdoptionHistoryColumn(table: string, column: string): boolean {
  return Object.hasOwn(columns, table) && columns[table as keyof typeof columns].includes(column)
}

function migrateCommitJobs(db: DatabaseSync, historyPath: (path: string) => string): void {
  const rows = db.prepare(
    "SELECT rowid, job_id, repo_path, commit_sha FROM commit_jobs NOT INDEXED ORDER BY rowid"
  )
  const collision = db.prepare(
    "SELECT 1 FROM commit_jobs WHERE rowid<>? AND (job_id=? OR (repo_path=? AND commit_sha=?)) LIMIT 1"
  )
  const update = db.prepare("UPDATE commit_jobs SET repo_path=?, job_id=? WHERE rowid=?")
  for (const row of rows.iterate()) {
    if (typeof row.repo_path !== "string") continue
    const next = historyPath(row.repo_path)
    if (next === row.repo_path) continue
    if (
      typeof row.commit_sha !== "string" ||
      row.job_id !== commitJobKey(row.repo_path, row.commit_sha)
    )
      throw new Error("无法核验采纳测量任务的仓库与提交身份")
    const id = commitJobKey(next, row.commit_sha)
    if (collision.get(row.rowid, id, next, row.commit_sha))
      throw new Error("采纳测量任务迁移产生重复的仓库或任务键")
    update.run(next, id, row.rowid)
  }
}

/** The caller owns the enclosing SQLite transaction, including on backup candidates.
 * Outbox payloads and deferred generation envelopes are original event evidence. On
 * promotion the consumer explicitly takes file_path from the pending row. */
export function migrateAdoptionHistory(
  db: DatabaseSync,
  historyPath: (path: string) => string
): void {
  for (const [table, fields] of Object.entries(columns)) {
    const supported = new Set(
      db
        .prepare(`PRAGMA table_info(${table})`)
        .all()
        .map((row) => row.name)
    )
    if (table === "commit_jobs") {
      if (supported.has("repo_path")) migrateCommitJobs(db, historyPath)
      continue
    }
    for (const field of fields) {
      if (!supported.has(field)) continue
      const rows = db.prepare(
        `SELECT rowid, ${field} AS path FROM ${table} NOT INDEXED ORDER BY rowid`
      )
      const update = db.prepare(`UPDATE ${table} SET ${field}=? WHERE rowid=?`)
      for (const row of rows.iterate()) {
        if (typeof row.path !== "string") continue
        const next = historyPath(row.path)
        if (next !== row.path)
          update.run(field === "file_path" ? next : adoptionRootKey(next), row.rowid)
      }
    }
  }
}
