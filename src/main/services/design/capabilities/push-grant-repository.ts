import { z } from "zod"
import {
  designSessionSourceSchema,
  designPushSnapshotSchema
} from "../../../../shared/design-capability"
import type { Source, CodegenScope } from "../../../../shared/design-codegen"
import {
  threadIncarnationKey,
  type ThreadIncarnationSnapshot
} from "../../../../shared/thread-incarnation"
import type { NativeSqliteAdapter } from "../../../db/native-sqlite-adapter"
import { designPinKey } from "./snapshot-store"

export const DESIGN_PUSH_GRANTS_SCHEMA = `
  CREATE TABLE IF NOT EXISTS design_push_grants (
    snapshot_id TEXT PRIMARY KEY,
    thread_id TEXT NOT NULL,
    incarnation_key TEXT NOT NULL,
    target_workspace TEXT NOT NULL,
    source_workspace TEXT NOT NULL,
    session_id TEXT NOT NULL,
    source TEXT NOT NULL,
    scope TEXT NOT NULL,
    created_at INTEGER NOT NULL,
    expires_at INTEGER NOT NULL,
    version INTEGER NOT NULL,
    revoked_at INTEGER,
    revocation_reason TEXT CHECK(revocation_reason IN ('workspace-revoked','canvas-moved','canvas-deleted','revoked'))
  );
  CREATE INDEX IF NOT EXISTS design_push_owner ON design_push_grants(thread_id, incarnation_key);
  CREATE INDEX IF NOT EXISTS design_push_source ON design_push_grants(session_id);
  CREATE INDEX IF NOT EXISTS design_push_expiry ON design_push_grants(expires_at);
`

const revocationSchema = z.enum(["workspace-revoked", "canvas-moved", "canvas-deleted", "revoked"])
export type PushRevocation = z.infer<typeof revocationSchema>

export interface PushGrantRecord {
  id: string
  threadId: string
  incarnationKey: string
  workspacePath: string
  sourceWorkspace: string
  source: Source
  scope: CodegenScope
  createdAt: number
  expiresAt: number
  version: number
  revokedAt: number | null
  reason: PushRevocation | null
}

const rowSchema = z.object({
  snapshot_id: z.uuid(),
  thread_id: z.string().min(1),
  incarnation_key: z.string().min(1),
  target_workspace: z.string().min(1),
  source_workspace: z.string().min(1),
  session_id: z.string().min(1),
  source: z.string(),
  scope: z.string(),
  created_at: z.number().int(),
  expires_at: z.number().int(),
  version: z.number().int().positive(),
  revoked_at: z.number().int().nullable(),
  revocation_reason: revocationSchema.nullable()
})

export class DesignPushGrantRepository {
  constructor(private readonly db: NativeSqliteAdapter) {}

  transaction<T>(operation: () => T): T {
    return this.db.withImmediateWriteTransaction(operation)
  }

  private read(sql: string, args: (number | string)[] = []): PushGrantRecord[] {
    const statement = this.db.prepare(sql)
    try {
      statement.bind(args)
      const records: PushGrantRecord[] = []
      while (statement.step()) {
        const row = rowSchema.safeParse(statement.getAsObject())
        if (!row.success) continue
        const value = row.data
        try {
          const source = designSessionSourceSchema.parse(JSON.parse(value.source))
          const scope = designPushSnapshotSchema.shape.scope.parse(JSON.parse(value.scope))
          if (source.sessionId !== value.session_id) continue
          records.push({
            id: value.snapshot_id,
            threadId: value.thread_id,
            incarnationKey: value.incarnation_key,
            workspacePath: value.target_workspace,
            sourceWorkspace: value.source_workspace,
            source,
            scope,
            createdAt: value.created_at,
            expiresAt: value.expires_at,
            version: value.version,
            revokedAt: value.revoked_at,
            reason: value.revocation_reason
          })
        } catch {
          // Invalid durable records never grant access.
        }
      }
      return records
    } finally {
      statement.free()
    }
  }

  forOwner(threadId: string, incarnation: ThreadIncarnationSnapshot) {
    return this.read(
      "SELECT * FROM design_push_grants WHERE thread_id=? AND incarnation_key=? ORDER BY created_at, snapshot_id",
      [threadId, threadIncarnationKey(incarnation)]
    )
  }

  active() {
    return this.read("SELECT * FROM design_push_grants WHERE revoked_at IS NULL AND expires_at>?", [
      Date.now()
    ])
  }

  protectedKeys() {
    return new Set(
      this.active().map(({ source, scope, sourceWorkspace }) =>
        designPinKey({ workspace: sourceWorkspace, source, scope })
      )
    )
  }

  insert(record: PushGrantRecord) {
    this.db.run(
      `INSERT INTO design_push_grants
      (snapshot_id, thread_id, incarnation_key, target_workspace, source_workspace, session_id,
       source, scope, created_at, expires_at, version) VALUES (?,?,?,?,?,?,?,?,?,?,?)`,
      [
        record.id,
        record.threadId,
        record.incarnationKey,
        record.workspacePath,
        record.sourceWorkspace,
        record.source.sessionId,
        JSON.stringify(record.source),
        JSON.stringify(record.scope),
        record.createdAt,
        record.expiresAt,
        record.version
      ]
    )
    const cutoff = Date.now() - 30 * 24 * 60 * 60 * 1000
    this.db.run("DELETE FROM design_push_grants WHERE COALESCE(revoked_at, expires_at) < ?", [
      cutoff
    ])
  }

  update(record: PushGrantRecord) {
    this.db.run(
      `UPDATE design_push_grants SET target_workspace=?, expires_at=?, version=version+1,
      revoked_at=?, revocation_reason=? WHERE snapshot_id=? AND version=?`,
      [
        record.workspacePath,
        record.expiresAt,
        record.revokedAt,
        record.reason,
        record.id,
        record.version
      ]
    )
    if (this.db.getRowsModified() !== 1) throw new Error("设计附件已变更，请重试")
  }

  revokeThread(threadId: string) {
    this.db.run(
      `UPDATE design_push_grants SET revoked_at=?, revocation_reason='revoked', version=version+1
      WHERE thread_id=? AND revocation_reason IS NULL`,
      [Date.now(), threadId]
    )
  }

  revokeCanvas(sessionId: string, reason: "canvas-moved" | "canvas-deleted") {
    this.db.run(
      `UPDATE design_push_grants SET revoked_at=?, revocation_reason=?, version=version+1
      WHERE session_id=? AND (revocation_reason IS NULL OR revocation_reason='workspace-revoked'
      OR (revocation_reason='canvas-moved' AND ?='canvas-deleted'))`,
      [Date.now(), reason, sessionId, reason]
    )
  }

  affectedCanvasThreads(sessionId: string): string[] {
    const result = this.db.exec(
      "SELECT DISTINCT thread_id FROM design_push_grants WHERE session_id=?",
      [sessionId]
    )
    return (result[0]?.values ?? []).map(([id]) => String(id))
  }
}
