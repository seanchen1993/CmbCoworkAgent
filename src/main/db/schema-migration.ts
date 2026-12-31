import type { Database } from "sql.js"

export function runSchemaMigration(
  db: Pick<Database, "run" | "exec">,
  migrationId: string,
  migrate: () => void
): void {
  db.run(`CREATE TABLE IF NOT EXISTS db_schema_migrations (
    migration_id TEXT PRIMARY KEY, applied_at INTEGER NOT NULL
  )`)
  const applied = db.exec("SELECT 1 FROM db_schema_migrations WHERE migration_id = ?", [
    migrationId
  ])[0]?.values.length
  if (applied) return
  db.run("BEGIN IMMEDIATE")
  try {
    migrate()
    db.run("INSERT INTO db_schema_migrations (migration_id, applied_at) VALUES (?, ?)", [
      migrationId,
      Date.now()
    ])
    db.run("COMMIT")
  } catch (error) {
    try {
      db.run("ROLLBACK")
    } catch {
      /* Preserve the migration error. */
    }
    throw error
  }
}
