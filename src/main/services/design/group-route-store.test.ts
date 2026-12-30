import { DatabaseSync } from "node:sqlite"
import { describe, expect, it } from "vitest"
import { NativeSqliteAdapter } from "../../db/native-sqlite-adapter"
import { DesignSessionStore } from "./session-store"
import { DesignGroupRouteStore } from "./group-route-store"

function store() {
  const db = new NativeSqliteAdapter(new DatabaseSync(":memory:"))
  new DesignSessionStore(db)
  return { db, routes: new DesignGroupRouteStore(db) }
}

const route = (sessionId: string, routePath: string, groupId = "dg_test") => ({
  groupId, routePath, sessionId, pageRole: "screen" as const, sourceEntryPath: routePath
})

describe("DesignGroupRouteStore", () => {
  it("normalizes registrations and rejects duplicate route/session ownership", () => {
    const { db, routes } = store()
    try {
      expect(routes.register(route("ds_a", "pages/home.html"))).toMatchObject({
        groupId: "dg_test", routePath: "pages/home.html", sessionId: "ds_a"
      })
      expect(() => routes.register(route("ds_b", "pages/home.html"))).toThrow("已存在")
      expect(() => routes.register(route("ds_a", "other.html", "dg_other"))).toThrow("其他分组")
      expect(routes.getByRoute("dg_test", "pages/home.html")?.sessionId).toBe("ds_a")
      expect(routes.getBySession("ds_a")?.routePath).toBe("pages/home.html")
    } finally { db.close() }
  })

  it("moves and removes routes while preserving the logical path", () => {
    const { db, routes } = store()
    try {
      routes.register(route("ds_a", "insight/index.html"))
      const before = routes.getBySession("ds_a")!
      routes.moveSessionRoutes("ds_a", "dg_new")
      const after = routes.getBySession("ds_a")!
      expect(after).toMatchObject({ groupId: "dg_new", routePath: before.routePath })
      expect(after.revision).toBe(before.revision + 1)
      routes.removeByGroup("dg_new")
      expect(routes.getBySession("ds_a")).toBeNull()
    } finally { db.close() }
  })

  it("replaces routes atomically when two sessions exchange paths", () => {
    const { routes } = store()
    routes.register(route("ds_a", "a.html"))
    routes.register(route("ds_b", "b.html"))
    const replaced = routes.replaceBatch("dg_test", [route("ds_a", "b.html"), route("ds_b", "a.html")])
    expect(replaced.map((item) => [item.sessionId, item.routePath])).toEqual([
      ["ds_a", "b.html"],
      ["ds_b", "a.html"]
    ])
    expect(routes.getByRoute("dg_test", "a.html")?.sessionId).toBe("ds_b")
    expect(routes.getByRoute("dg_test", "b.html")?.sessionId).toBe("ds_a")
  })

  it("atomically rejects duplicate paths in a replacement batch", () => {
    const { db, routes } = store()
    try {
      expect(() => routes.replaceBatch("dg_test", [
        route("ds_a", "a.html"), route("ds_b", "a.html")
      ])).toThrow("批次内路由重复")
      expect(routes.listByGroup("dg_test")).toEqual([])
    } finally { db.close() }
  })

  it("persists the independent guide page role", () => {
    const { db, routes } = store()
    try {
      expect(routes.register({
        groupId: "dg_test",
        routePath: "guide/操作说明.html",
        sessionId: "ds_guide",
        pageRole: "guide",
        sourceEntryPath: "guide/操作说明.html"
      })).toMatchObject({ pageRole: "guide", routePath: "guide/操作说明.html" })
    } finally { db.close() }
  })
})
