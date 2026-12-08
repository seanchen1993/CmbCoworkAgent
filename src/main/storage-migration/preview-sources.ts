import type { DatabaseSync } from "node:sqlite"
import { normalizeNativePathKey } from "../utils/native-path-key"

export function migratePreviewSources(
  db: DatabaseSync,
  relocate: (path: string) => string | null
): void {
  const rows = db
    .prepare(
      "SELECT rowid AS id, thread_id, tool_call_id, file_path, file_path_key FROM trusted_tool_file_preview_sources"
    )
    .all()
  const revoke = db.prepare(
    "DELETE FROM trusted_tool_file_preview_sources WHERE thread_id=? AND tool_call_id=?"
  )
  const update = db.prepare(
    "UPDATE trusted_tool_file_preview_sources SET file_path=?, file_path_key=? WHERE rowid=?"
  )
  const calls = new Map<string, typeof rows>()
  for (const row of rows) {
    const id = JSON.stringify([row.thread_id, row.tool_call_id])
    const group = calls.get(id)
    if (group) group.push(row)
    else calls.set(id, [row])
  }
  for (const group of calls.values()) {
    const records = group.map((row) => {
      const original = String(row.file_path)
      const path = relocate(original)
      return { row, original, path, key: path === null ? null : normalizeNativePathKey(path) }
    })
    if (!records.some(({ original, path }) => path !== original)) continue
    const keys = new Set(records.map(({ key }) => key))
    // The reader rejects calls with ambiguous sources. Dropping only a missing row
    // would turn an ambiguous call into a valid file-read capability.
    if (
      keys.has(null) ||
      keys.size !== records.length ||
      records.some(({ row, original }) => row.file_path_key !== normalizeNativePathKey(original))
    ) {
      revoke.run(group[0].thread_id, group[0].tool_call_id)
      continue
    }
    for (const { row, original, path, key } of records) {
      if (path !== original) update.run(path, key, row.id)
    }
  }
}
