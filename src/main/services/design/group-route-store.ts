import type { NativeSqliteAdapter } from "../../db/native-sqlite-adapter"
import {
  normalizeDesignGroupRoutePath,
  type DesignGroupRoute,
  type DesignPageRole
} from "../../../shared/design-group-route"

type Row = Record<string, unknown>

function decode(row: Row): DesignGroupRoute {
  return {
    groupId: String(row.group_id),
    routePath: String(row.route_path),
    sessionId: String(row.session_id),
    pageRole: String(row.page_role) as DesignPageRole,
    sourceEntryPath: String(row.source_entry_path),
    revision: Number(row.revision),
    createdAt: Number(row.created_at),
    updatedAt: Number(row.updated_at)
  }
}

export class DesignGroupRouteStore {
  constructor(private readonly db: NativeSqliteAdapter) {}

  private rows(sql: string, values: unknown[] = []): Row[] {
    const statement = this.db.prepare(sql)
    try {
      statement.bind(values)
      const result: Row[] = []
      while (statement.step()) result.push(statement.getAsObject())
      return result
    } finally {
      statement.free()
    }
  }

  private transaction<T>(work: () => T): T {
    this.db.run("BEGIN IMMEDIATE")
    try {
      const result = work()
      this.db.run("COMMIT")
      return result
    } catch (error) {
      this.db.run("ROLLBACK")
      throw error
    }
  }

  private assertRole(role: DesignPageRole): void {
    if (!(["insight", "screen", "modal", "canvas"] as string[]).includes(role))
      throw new Error("页面角色无效")
  }

  private registerInTransaction(input: {
    groupId: string
    routePath: string
    sessionId: string
    pageRole: DesignPageRole
    sourceEntryPath: string
    revision?: number
  }): DesignGroupRoute {
    const routePath = normalizeDesignGroupRoutePath(input.routePath)
    const sourceEntryPath = normalizeDesignGroupRoutePath(input.sourceEntryPath)
    this.assertRole(input.pageRole)
    const now = Date.now()
    const existingForSession = this.rows(
      "SELECT * FROM design_group_routes WHERE session_id=?",
      [input.sessionId]
    )[0]
    const existingForRoute = this.rows(
      "SELECT * FROM design_group_routes WHERE group_id=? AND route_path=?",
      [input.groupId, routePath]
    )[0]
    if (existingForRoute && String(existingForRoute.session_id) !== input.sessionId)
      throw new Error(`分组路由已存在：${routePath}`)
    if (existingForSession && String(existingForSession.group_id) !== input.groupId)
      throw new Error("设计会话已属于其他分组路由")
    if (existingForSession) {
      this.db.run("DELETE FROM design_group_routes WHERE session_id=?", [input.sessionId])
    }
    this.db.run(
      `INSERT INTO design_group_routes
       (group_id, route_path, session_id, page_role, source_entry_path, revision, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        input.groupId,
        routePath,
        input.sessionId,
        input.pageRole,
        sourceEntryPath,
        input.revision ?? 0,
        existingForSession ? Number(existingForSession.created_at) : now,
        now
      ]
    )
    return this.getBySession(input.sessionId)!
  }

  register(input: {
    groupId: string
    routePath: string
    sessionId: string
    pageRole: DesignPageRole
    sourceEntryPath: string
    revision?: number
  }): DesignGroupRoute {
    return this.transaction(() => this.registerInTransaction(input))
  }

  replaceBatch(groupId: string, routes: Array<{
    routePath: string
    sessionId: string
    pageRole: DesignPageRole
    sourceEntryPath: string
    revision?: number
  }>): DesignGroupRoute[] {
    return this.transaction(() => this.replaceBatchInExistingTransaction(groupId, routes))
  }

  replaceBatchInExistingTransaction(groupId: string, routes: Array<{
    routePath: string
    sessionId: string
    pageRole: DesignPageRole
    sourceEntryPath: string
    revision?: number
  }>): DesignGroupRoute[] {
      const normalized = routes.map((route) => ({
        ...route,
        routePath: normalizeDesignGroupRoutePath(route.routePath)
      }))
      const seen = new Set<string>()
      for (const route of normalized) {
        if (seen.has(route.routePath)) throw new Error(`批次内路由重复：${route.routePath}`)
        seen.add(route.routePath)
      }
      if (normalized.length) {
        const placeholders = normalized.map(() => "?").join(",")
        this.db.run(
          `DELETE FROM design_group_routes WHERE group_id=? AND session_id NOT IN (${placeholders})`,
          [groupId, ...normalized.map((route) => route.sessionId)]
        )
      } else {
        this.db.run("DELETE FROM design_group_routes WHERE group_id=?", [groupId])
      }
      const result = normalized.map((route) => this.registerInTransaction({ groupId, ...route }))
      return result
  
  }

  getByRoute(groupId: string, routePath: string): DesignGroupRoute | null {
    const normalized = normalizeDesignGroupRoutePath(routePath)
    const row = this.rows(
      "SELECT * FROM design_group_routes WHERE group_id=? AND route_path=?",
      [groupId, normalized]
    )[0]
    return row ? decode(row) : null
  }

  getBySession(sessionId: string): DesignGroupRoute | null {
    const row = this.rows("SELECT * FROM design_group_routes WHERE session_id=?", [sessionId])[0]
    return row ? decode(row) : null
  }

  listByGroup(groupId: string): DesignGroupRoute[] {
    return this.rows(
      "SELECT * FROM design_group_routes WHERE group_id=? ORDER BY route_path",
      [groupId]
    ).map(decode)
  }

  removeBySession(sessionId: string): void {
    this.db.run("DELETE FROM design_group_routes WHERE session_id=?", [sessionId])
  }

  removeByGroup(groupId: string): void {
    this.db.run("DELETE FROM design_group_routes WHERE group_id=?", [groupId])
  }

  moveSessionRoutes(sessionId: string, groupId: string | null): void {
    const current = this.getBySession(sessionId)
    if (!current) return
    if (groupId === null) {
      this.removeBySession(sessionId)
      return
    }
    const collision = this.getByRoute(groupId, current.routePath)
    if (collision && collision.sessionId !== sessionId)
      throw new Error(`目标分组已有同名路由：${current.routePath}`)
    this.db.run(
      "UPDATE design_group_routes SET group_id=?, revision=revision+1, updated_at=? WHERE session_id=?",
      [groupId, Date.now(), sessionId]
    )
  }

  registerInExistingTransaction(input: {
    groupId: string
    routePath: string
    sessionId: string
    pageRole: DesignPageRole
    sourceEntryPath: string
    revision?: number
  }): DesignGroupRoute {
    return this.registerInTransaction(input)
  }
}
