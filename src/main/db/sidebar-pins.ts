import {
  changePinOrder,
  type SidebarChange,
  type SidebarIdentity,
  type SidebarSort
} from "../../shared/chat-sidebar"
import type { NativeSqliteAdapter } from "./native-sqlite-adapter"

export function initializeSidebar(db: NativeSqliteAdapter) {
  db.run(`
    CREATE INDEX IF NOT EXISTS idx_threads_created_id ON threads(created_at, thread_id);
    CREATE INDEX IF NOT EXISTS idx_threads_updated_id ON threads(updated_at, thread_id);
    CREATE TABLE IF NOT EXISTS sidebar_preferences (
      scope TEXT PRIMARY KEY, revision INTEGER NOT NULL, sort TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS sidebar_pins (
      scope TEXT NOT NULL, thread_id TEXT NOT NULL, token TEXT, created_at INTEGER NOT NULL,
      position INTEGER NOT NULL, PRIMARY KEY(scope, thread_id)
    );
    CREATE INDEX IF NOT EXISTS idx_sidebar_pins_thread ON sidebar_pins(thread_id);
    CREATE TABLE IF NOT EXISTS sidebar_last_chat (
      scope TEXT PRIMARY KEY, thread_id TEXT NOT NULL, token TEXT, created_at INTEGER NOT NULL
    );
  `)
}

// Called inside the original thread transaction. Even the last removal advances the version.
export function forgetThreadPins(db: NativeSqliteAdapter, id: string) {
  db.run(
    `UPDATE sidebar_preferences SET revision=revision+1 WHERE scope IN
    (SELECT scope FROM sidebar_pins WHERE thread_id=?)`,
    [id]
  )
  db.run("DELETE FROM sidebar_pins WHERE thread_id=?", [id])
  db.run("DELETE FROM sidebar_last_chat WHERE thread_id=?", [id])
}

// Selection is local to this account and independent of the pin/sort revision.
export function readLastChat(db: NativeSqliteAdapter, scope: string): SidebarIdentity | undefined {
  const row = db.exec("SELECT thread_id, token, created_at FROM sidebar_last_chat WHERE scope=?", [
    scope
  ])[0]?.values[0]
  if (!row) return
  const [id, token, createdAt] = row
  if (
    typeof id !== "string" ||
    (token !== null && typeof token !== "string") ||
    typeof createdAt !== "number" ||
    !Number.isSafeInteger(createdAt)
  )
    return
  return { id, incarnation: { token, legacyCreatedAt: createdAt } }
}

export function saveLastChat(db: NativeSqliteAdapter, scope: string, target: SidebarIdentity) {
  db.run(
    "INSERT OR REPLACE INTO sidebar_last_chat(scope,thread_id,token,created_at) VALUES (?,?,?,?)",
    [scope, target.id, target.incarnation.token, target.incarnation.legacyCreatedAt]
  )
}

export interface PinState {
  revision: number
  sort: SidebarSort
  pins: SidebarIdentity[]
}

export function readPins(db: NativeSqliteAdapter, scope: string): PinState {
  const rows =
    db.exec(
      `SELECT p.revision,p.sort,t.thread_id,t.token,t.created_at
    FROM sidebar_preferences p LEFT JOIN sidebar_pins t USING(scope)
    WHERE p.scope=? ORDER BY t.position`,
      [scope]
    )[0]?.values ?? []
  return {
    revision: Number(rows[0]?.[0] ?? 0),
    sort: rows[0]?.[1] === "updated" ? "updated" : "created",
    pins: rows.flatMap(([, , id, token, createdAt]) =>
      typeof id === "string"
        ? [
            {
              id,
              incarnation: {
                token: typeof token === "string" ? token : null,
                legacyCreatedAt: Number(createdAt)
              }
            }
          ]
        : []
    )
  }
}

export function applyPinChange(state: PinState, revision: number, change: SidebarChange): PinState {
  if (state.revision !== revision) throw new Error("会话列表设置已变化，请刷新后重试")
  const sort = change.action === "sort" ? change.sort : state.sort
  const pins = change.action === "sort" ? state.pins : changePinOrder(state.pins, change)
  return pins === state.pins && sort === state.sort ? state : { revision: revision + 1, sort, pins }
}

export function savePinChange(
  db: NativeSqliteAdapter,
  scope: string,
  revision: number,
  change: SidebarChange,
  validate: () => void
) {
  return db.withImmediateWriteTransaction(() => {
    validate()
    const current = readPins(db, scope)
    const next = applyPinChange(current, revision, change)
    if (next === current) return current
    db.run("INSERT OR REPLACE INTO sidebar_preferences(scope,revision,sort) VALUES (?,?,?)", [
      scope,
      next.revision,
      next.sort
    ])
    if (next.pins !== current.pins) {
      db.run("DELETE FROM sidebar_pins WHERE scope=?", [scope])
      next.pins.forEach(({ id, incarnation }, position) => {
        db.run(
          "INSERT INTO sidebar_pins(scope,thread_id,token,created_at,position) VALUES (?,?,?,?,?)",
          [scope, id, incarnation.token, incarnation.legacyCreatedAt, position]
        )
      })
    }
    return next
  })
}
