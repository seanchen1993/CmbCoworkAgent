import type { DatabaseSync } from "node:sqlite"

interface WorkspaceReferences {
  hasOldRoot(text: string): boolean
  path(value: string, key: string): string
}

export function migrateImEventTargets(db: DatabaseSync, refs: WorkspaceReferences): void {
  if (
    !db
      .prepare("PRAGMA table_info(im_events)")
      .all()
      .some((c) => c.name === "target_snapshot_json")
  )
    return

  // Redelivery and queued runs use the original event snapshot, even if its conversation
  // has since switched targets. Preserve its grant, identity, and user-visible text.
  const events = db.prepare(
    "SELECT event_id, target_snapshot_json FROM im_events WHERE target_snapshot_json IS NOT NULL"
  )
  const update = db.prepare("UPDATE im_events SET target_snapshot_json = ? WHERE event_id = ?")
  for (const event of events.iterate()) {
    const raw = String(event.target_snapshot_json)
    if (!refs.hasOldRoot(raw)) continue
    const snapshot = JSON.parse(raw)
    if (
      !snapshot ||
      !["inbox", "feature", "thread"].includes(snapshot.kind) ||
      typeof snapshot.workspacePath !== "string"
    ) {
      throw new Error("IM 事件快照包含无法验证的旧数据目录")
    }
    const path = refs.path(snapshot.workspacePath, "workspacePath")
    if (path !== snapshot.workspacePath) {
      update.run(JSON.stringify({ ...snapshot, workspacePath: path }), event.event_id)
    }
  }
}
