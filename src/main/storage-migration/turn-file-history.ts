import type { DatabaseSync } from "node:sqlite"

/** Rewind guards bind the device and inode of the checkout, its parent and the file.
 * A verified byte-for-byte copy still has different identities. Keep the saved diff
 * and counts, but leave rewind to edits recorded in the new checkout.
 */
export function migrateTurnFileHistory(
  db: DatabaseSync,
  relocate: (value: string, key: string) => string
): void {
  const roots = db.prepare("SELECT DISTINCT root FROM turn_file_changes").all()
  const interrupted = db.prepare(
    "SELECT 1 FROM turn_file_changes WHERE root=? AND state='applying' LIMIT 1"
  )
  // A readable backup may predate the schema upgrades applied to the live database.
  const columns = new Set(
    db
      .prepare("PRAGMA table_info(turn_file_changes)")
      .all()
      .map((row) => row.name)
  )
  const recovery = columns.has("recovery_path")
    ? {
        rows: db.prepare(
          "SELECT id,recovery_path FROM turn_file_changes WHERE root=? AND recovery_path IS NOT NULL"
        ),
        update: db.prepare("UPDATE turn_file_changes SET recovery_path=? WHERE id=?")
      }
    : undefined
  const reset = columns.has("predecessor") ? ",predecessor=NULL" : ""
  const moveHistory = db.prepare(
    `UPDATE turn_file_changes SET root=?,guard=NULL${reset} WHERE root=?`
  )
  for (const { root } of roots) {
    if (typeof root !== "string" || !root) continue
    const next = relocate(root, "workspacePath")
    if (next === root) continue
    if (interrupted.get(root)) {
      throw new Error("托管工作区有未完成的文件撤销，请先在原位置核对恢复文件后再迁移。")
    }
    if (recovery) {
      for (const { id, recovery_path: backup } of recovery.rows.all(root)) {
        if (typeof backup === "string") recovery.update.run(relocate(backup, "filePath"), id)
      }
    }
    moveHistory.run(next, root)
  }
}
