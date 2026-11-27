import { DatabaseSync } from "node:sqlite"
import { utimes } from "node:fs/promises"
import { join, relative } from "node:path"
import { findNativeSqliteRecoverySource } from "../db/native-sqlite-adapter"
import type { TreeManifest } from "./filesystem"

const main = "cmbcoworkagent.sqlite"

function selectedMain(root: string): string {
  const selected = findNativeSqliteRecoverySource(join(root, main), Number.MAX_SAFE_INTEGER)
  if (!selected) throw new Error("活动主数据库及恢复候选均不可读，已保留旧副本")
  return selected
}

// A valid but newly created replacement database must not authorize source deletion. This
// witness lives only in the verified target and is copied forward by subsequent migrations.
export async function markPublishedHistory(root: string, transaction: string, manifest: TreeManifest): Promise<void> {
  const selected = selectedMain(root)
  const db = new DatabaseSync(selected)
  try {
    db.exec("PRAGMA trusted_schema=OFF")
    db.exec("CREATE TABLE IF NOT EXISTS storage_migration_proofs_v1 (transaction_id TEXT PRIMARY KEY, first_thread TEXT)")
    const first = db.prepare("SELECT thread_id FROM threads ORDER BY thread_id LIMIT 1").get()?.thread_id
    db.prepare("INSERT INTO storage_migration_proofs_v1 VALUES(?,?)").run(transaction, first ?? null)
  } finally { db.close() }
  const file = manifest.files.find(item => item.name === relative(root, selected))
  if (file) await utimes(selected, file.modified, file.modified)
  if (selectedMain(root) !== selected) throw new Error("迁移凭据改变了数据库恢复来源")
}

export function assertPublishedHistory(root: string, transaction: string): void {
  const selected = selectedMain(root)
  const db = new DatabaseSync(selected, { readOnly: true })
  try {
    const proof = db.prepare("SELECT first_thread FROM storage_migration_proofs_v1 WHERE transaction_id=?").get(transaction)
    if (!proof || proof.first_thread !== null &&
        !db.prepare("SELECT 1 FROM threads WHERE thread_id=?").get(proof.first_thread)) throw new Error()
    db.prepare("SELECT thread_id FROM threads LIMIT 1").get()
  } catch {
    throw new Error("活动主数据库缺少已迁移会话或数据集凭据，已保留旧副本")
  } finally { db.close() }
}
