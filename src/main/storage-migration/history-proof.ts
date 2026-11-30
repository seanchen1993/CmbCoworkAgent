import { openSqliteFile } from "../db/sqlite-file"
import { utimes } from "node:fs/promises"
import { join, relative } from "node:path"
import { findReadableMainDatabase } from "../db/native-sqlite-adapter"
import type { TreeManifest } from "./filesystem"

const main = "cmbcoworkagent.sqlite"

function selectedMain(root: string, transaction?: string): string {
  try {
    return findReadableMainDatabase(join(root, main), transaction)
  } catch {
    throw new Error("无法验证活动主数据库或恢复候选的完整性及数据集身份，已保留旧副本")
  }
}

// A valid but newly created replacement database must not authorize source deletion. This
// witness lives only in the verified target and is copied forward by subsequent migrations.
export async function markPublishedHistory(
  root: string,
  transaction: string,
  manifest: TreeManifest,
  previousTransaction?: string
): Promise<void> {
  const selected = selectedMain(root, previousTransaction)
  const db = openSqliteFile(selected)
  try {
    db.exec("PRAGMA trusted_schema=OFF")
    db.exec(
      "CREATE TABLE IF NOT EXISTS storage_migration_proofs_v1 (transaction_id TEXT PRIMARY KEY, first_thread TEXT)"
    )
    if (
      !db
        .prepare("PRAGMA table_info(storage_migration_proofs_v1)")
        .all()
        .some((row) => row.name === "thread_sample")
    ) {
      db.exec("ALTER TABLE storage_migration_proofs_v1 ADD COLUMN thread_sample TEXT")
    }
    const sample = db
      .prepare(
        `SELECT min(thread_id) AS id FROM
      (SELECT thread_id, ntile(32) OVER (ORDER BY thread_id) AS bucket FROM threads)
      GROUP BY bucket ORDER BY bucket`
      )
      .all()
      .map((row) => row.id)
    db.prepare(
      "INSERT INTO storage_migration_proofs_v1(transaction_id,first_thread,thread_sample) VALUES(?,?,?)"
    ).run(transaction, sample[0] ?? null, JSON.stringify(sample))
  } finally {
    db.close()
  }
  const file = manifest.files.find((item) => item.name === relative(root, selected))
  if (file) await utimes(selected, file.modified, file.modified)
  if (selectedMain(root, transaction) !== selected) throw new Error("迁移凭据改变了数据库恢复来源")
}

export function verifyPublishedHistory(
  root: string,
  transaction: string,
  activeTransaction: string
): boolean {
  const selected = selectedMain(root, activeTransaction)
  const db = openSqliteFile(selected, { readOnly: true })
  try {
    db.exec("BEGIN")
    if (
      !db
        .prepare("SELECT 1 FROM storage_migration_proofs_v1 WHERE transaction_id=?")
        .get(activeTransaction)
    )
      throw new Error()
    const proof = db
      .prepare("SELECT * FROM storage_migration_proofs_v1 WHERE transaction_id=?")
      .get(transaction)
    if (!proof) throw new Error()
    const samples: unknown =
      typeof proof.thread_sample === "string"
        ? JSON.parse(proof.thread_sample)
        : proof.first_thread === null
          ? []
          : [proof.first_thread]
    if (
      !Array.isArray(samples) ||
      samples.length > 32 ||
      !samples.every((id) => typeof id === "string")
    )
      throw new Error()
    // A normal thread deletion can retire every sampled ID. The transaction witnesses
    // still identify this dataset. Only the original main DB needs the stronger witness.
    return (
      samples.length === 0 ||
      Boolean(
        db
          .prepare(
            "SELECT 1 FROM threads WHERE thread_id IN (SELECT value FROM json_each(?)) LIMIT 1"
          )
          .get(JSON.stringify(samples))
      )
    )
  } catch {
    throw new Error("活动主数据库缺少有效的迁移凭据，已保留旧副本")
  } finally {
    db.close()
  }
}
