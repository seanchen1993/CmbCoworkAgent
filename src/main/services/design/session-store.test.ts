import { DatabaseSync } from "node:sqlite"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { describe, expect, it } from "vitest"
import { NativeSqliteAdapter } from "../../db/native-sqlite-adapter"
import {
  createDesignState,
  type DesignSessionSnapshot
} from "../../../shared/managed-design-session"
import { DesignSessionStore } from "./session-store"

function seed(): DesignSessionSnapshot {
  return {
    id: "ds_disk",
    seq: 1,
    meta: { groupId: null, groupPosition: 0, pinned: false, id: "ds_disk", title: "持久化", createdAt: 1, updatedAt: 1, lastSubmittedAt: 1 },
    state: {
      ...createDesignState(),
      messages: [
        { id: "user", role: "user", content: "我的需求" },
        {
          id: "assistant",
          role: "assistant",
          content: "",
          isStreaming: true,
          executionEvents: [{ id: "tool", kind: "tool_call", name: "write_file", timestamp: 1 }]
        }
      ]
    },
    workspacePath: "/workspace",
    activeRunId: "run",
    lastSeenSeq: 0,
    settings: { memoryEnabled: false, outputStyle: "default" },
    settingsRevision: 0,
    workspaceRevision: 0
  }
}

describe("durable design storage", () => {
  it("keeps bounded unified change history and removes it with the session", () => {
    const db = new NativeSqliteAdapter(new DatabaseSync(":memory:"))
    try {
      const store = new DesignSessionStore(db)
      const snapshot = seed()
      snapshot.activeRunId = null
      snapshot.state.html = "<html><body>history</body></html>"
      store.save(snapshot, [], undefined, undefined, undefined, undefined, undefined, undefined, undefined, {
        id: "change-1",
        sessionId: snapshot.id,
        revision: 1,
        kind: "agent",
        action: "commit",
        summary: "页面已更新",
        diff: { changedSections: ["body"] },
        createdAt: 1
      })
      expect(store.listChangeHistory(snapshot.id)).toMatchObject([
        { id: "change-1", summary: "页面已更新", diff: { changedSections: ["body"] } }
      ])
      store.remove(snapshot.id)
      expect(store.listChangeHistory(snapshot.id)).toEqual([])
    } finally {
      db.close()
    }
  })

  it("removes durable Design Goal state with its session", () => {
    const db = new NativeSqliteAdapter(new DatabaseSync(":memory:"))
    try {
      const store = new DesignSessionStore(db)
      db.run("CREATE TABLE design_session_goals (design_session_id TEXT PRIMARY KEY)")
      db.run("CREATE TABLE design_session_goal_events (design_session_id TEXT NOT NULL)")
      const snapshot = seed()
      snapshot.activeRunId = null
      store.save(snapshot, [])
      db.run("INSERT INTO design_session_goals VALUES (?)", [snapshot.id])
      db.run("INSERT INTO design_session_goal_events VALUES (?)", [snapshot.id])
      store.remove(snapshot.id)
      expect(db.exec("SELECT count(*) FROM design_session_goals")[0].values[0][0]).toBe(0)
      expect(db.exec("SELECT count(*) FROM design_session_goal_events")[0].values[0][0]).toBe(0)
    } finally {
      db.close()
    }
  })

  it("keeps a logical route across title/group changes and cleans it on dissolve/delete", () => {
    const db = new NativeSqliteAdapter(new DatabaseSync(":memory:"))
    try {
      const store = new DesignSessionStore(db)
      const snapshot = seed()
      snapshot.id = snapshot.meta.id = "ds_route"
      snapshot.meta.groupId = store.createGroup({ title: "原分组" }).id
      snapshot.meta.groupPosition = 1
      snapshot.state.html = "<html><body>route</body></html>"
      snapshot.state.artifactPath = "/workspace/.cmb-design/ds_route_design-main/index.html"
      store.save(snapshot, [], undefined, undefined, undefined, undefined, undefined, undefined, {
        routePath: "pages/list.html", pageRole: "screen", sourceEntryPath: "index.html"
      })
      const group = store.getGroup(snapshot.meta.groupId!)!
      store.renameGroup(group.id, "改名后的分组")
      expect(store.getSessionRoute(snapshot.id)?.routePath).toBe("pages/list.html")
      store.dissolveGroup(group.id)
      expect(store.getSessionRoute(snapshot.id)).toBeNull()
      expect(store.get(snapshot.id)?.meta.groupId).toBeNull()
      store.remove(snapshot.id)
      expect(store.getSessionRoute(snapshot.id)).toBeNull()
    } finally { db.close() }
  })

  it("reopens a historical prototype_zip session as its saved HTML package", () => {
    const dir = mkdtempSync(join(tmpdir(), "design-pixso-history-"))
    const path = join(dir, "design.sqlite")
    try {
      const db = new NativeSqliteAdapter(new DatabaseSync(path))
      const snapshot = seed()
      snapshot.meta.kind = "prototype_zip"
      snapshot.state.sourceInfo = { kind: "prototype_zip", label: "旧原型" }
      snapshot.state.html = '<img src="./screens/screen-001.png">'
      snapshot.state.artifactPackage = { version: "pkg_pixso", entryPath: "index.html",
        assetCount: 1, sourceKind: "prototype_zip" }
      new DesignSessionStore(db).save(snapshot, [])
      db.close()
      const reopenedDb = new NativeSqliteAdapter(new DatabaseSync(path))
      try {
        const reopened = new DesignSessionStore(reopenedDb)
        expect(reopened.get(snapshot.id)).toMatchObject({
          meta: { kind: "prototype_zip" },
          state: { html: snapshot.state.html, sourceInfo: snapshot.state.sourceInfo, artifactPackage: snapshot.state.artifactPackage }
        })
        expect(reopened.get(snapshot.id)?.state.canvas).toBeFalsy()
        expect(reopened.canvasHead(snapshot.id)).toBeNull()
      } finally { reopenedDb.close() }
    } finally { rmSync(dir, { recursive: true, force: true }) }
  })

  it("backfills legacy order once on disk and preserves it through updates and repeated reopen", () => {
    const dir = mkdtempSync(join(tmpdir(), "design-order-durable-"))
    const path = join(dir, "design.sqlite")
    try {
      let db = new NativeSqliteAdapter(new DatabaseSync(path))
      let store = new DesignSessionStore(db)
      for (const [id, updatedAt] of [["ds_a", 40], ["ds_b", 50]] as const) {
        const snapshot = seed()
        snapshot.id = snapshot.meta.id = id
        snapshot.meta.updatedAt = updatedAt
        delete snapshot.meta.lastSubmittedAt
        store.save(snapshot, [])
      }
      db.run("UPDATE design_sessions SET meta = json_remove(meta, '$.lastSubmittedAt')")
      db.close()
      db = new NativeSqliteAdapter(new DatabaseSync(path))
      try {
        store = new DesignSessionStore(db)
        expect(store.list().map((entry) => entry.id)).toEqual(["ds_b", "ds_a"])
        const updated = store.get("ds_a")!
        expect(updated.meta.lastSubmittedAt).toBe(40)
        updated.meta.updatedAt = 1000
        delete updated.meta.lastSubmittedAt // An older metadata writer must not reset order either.
        store.save(updated, [])
      } finally { db.close() }
      db = new NativeSqliteAdapter(new DatabaseSync(path))
      try {
        store = new DesignSessionStore(db)
        expect(store.list().map((entry) => entry.id)).toEqual(["ds_b", "ds_a"])
        expect(store.get("ds_a")!.meta).toMatchObject({ updatedAt: 1000, lastSubmittedAt: 40 })
      } finally { db.close() }
    } finally { rmSync(dir, { recursive: true, force: true }) }
  })

  it("stores draft content once outside message snapshots and restores it on reopen", () => {
    const dir = mkdtempSync(join(tmpdir(), "design-draft-durable-"))
    const path = join(dir, "design.sqlite")
    try {
      const db = new NativeSqliteAdapter(new DatabaseSync(path))
      const store = new DesignSessionStore(db)
      const snapshot = seed()
      snapshot.state.draftPreview = {
        runId: "run",
        revision: 1,
        html: "<html>durable-draft</html>",
        draftPath: "/draft.html",
        phase: "scaffold",
        status: "building",
        sections: [],
        completedSections: [],
        totalSections: 0,
        tweaks: null,
        createdAt: 1,
        updatedAt: 1
      }
      store.save(snapshot, [{ type: "preview", preview: snapshot.state.draftPreview }])
      expect(String(db.exec("SELECT state FROM design_sessions")[0].values[0][0])).not.toContain(
        "durable-draft"
      )
      expect(
        String(db.exec("SELECT payload FROM design_session_events")[0].values[0][0])
      ).not.toContain("durable-draft")
      db.close()
      const reopened = new NativeSqliteAdapter(new DatabaseSync(path))
      try {
        const recovered = new DesignSessionStore(reopened)
        expect(recovered.get("ds_disk")!.state.draftPreview!.html).toBe(
          "<html>durable-draft</html>"
        )
        recovered.remove("ds_disk")
        expect(reopened.exec("SELECT count(*) FROM design_draft_previews")[0].values[0][0]).toBe(0)
      } finally {
        reopened.close()
      }
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it("reopens the file with execution-only messages, run inputs and the same event cursor", () => {
    const dir = mkdtempSync(join(tmpdir(), "design-session-durable-"))
    const path = join(dir, "design.sqlite")
    try {
      const db = new NativeSqliteAdapter(new DatabaseSync(path))
      const store = new DesignSessionStore(db)
      store.save(seed(), [{ type: "start" }], {
        designSessionId: "ds_disk",
        requestId: "request",
        kind: "image",
        prompt: "截图",
        imageData: "base64",
        mimeType: "image/png"
      })
      db.close()
      const reopened = new NativeSqliteAdapter(new DatabaseSync(path))
      try {
        const recovered = new DesignSessionStore(reopened)
        expect(recovered.get("ds_disk")).toEqual(seed())
        expect(recovered.latestRequest("ds_disk")!.imageData).toBe("base64")
        expect(recovered.findRequest("request")).toEqual({ sessionId: "ds_disk", runId: "run" })
      } finally {
        reopened.close()
      }
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it("rolls back a failed journal commit along with message and snapshot mutations", () => {
    const db = new NativeSqliteAdapter(new DatabaseSync(":memory:"))
    try {
      const store = new DesignSessionStore(db)
      store.save(seed(), [{ type: "created" }])
      const changed = seed()
      changed.state.messages[0].content = "不应提交"
      changed.state.html = "不应提交"
      expect(() => store.save(changed, [{ type: "duplicate-cursor" }])).toThrow()
      expect(store.get("ds_disk")!.state.messages[0].content).toBe("我的需求")
      expect(store.get("ds_disk")!.state.html).toBe("")
    } finally {
      db.close()
    }
  })

  it("keeps deletion tombstones across reopen so legacy migration cannot resurrect records", () => {
    const db = new NativeSqliteAdapter(new DatabaseSync(":memory:"))
    try {
      const store = new DesignSessionStore(db)
      store.save(seed(), [{ type: "created" }])
      store.remove("ds_disk")
      const reopened = new DesignSessionStore(db)
      expect(reopened.wasDeleted("ds_disk")).toBe(true)
      expect(reopened.get("ds_disk")).toBeNull()
    } finally {
      db.close()
    }
  })
})


it("migrates settings from an existing design table and reopens the upgraded store", () => {
  const db = new NativeSqliteAdapter(new DatabaseSync(":memory:"))
  try {
    db.run(`CREATE TABLE design_sessions (
      id TEXT PRIMARY KEY, seq INTEGER, meta TEXT, state TEXT, workspace_path TEXT,
      active_run_id TEXT, last_seen_seq INTEGER
    )`)
    const legacy = seed()
    delete legacy.meta.groupId
    delete legacy.meta.groupPosition
    delete legacy.meta.pinned
    db.run("INSERT INTO design_sessions VALUES (?, ?, ?, ?, ?, NULL, 0)",
      [legacy.id, legacy.seq, JSON.stringify(legacy.meta), JSON.stringify(legacy.state), legacy.workspacePath])
    const store = new DesignSessionStore(db)
    const snapshot = store.get(legacy.id)!
    expect(snapshot.meta).toMatchObject({ groupId: null, groupPosition: 0, pinned: false })
    expect(snapshot.settings).toEqual({ memoryEnabled: false, outputStyle: "default" })
    snapshot.settings = { memoryEnabled: true, outputStyle: "learning" }
    snapshot.settingsRevision = 1
    store.save(snapshot, [])
    expect(new DesignSessionStore(db).get(legacy.id)?.settings).toEqual(snapshot.settings)
    expect(db.exec("SELECT count(*) FROM db_schema_migrations WHERE migration_id='design-session-groups-v1'")[0].values).toEqual([[1]])
    expect(db.exec("SELECT name FROM sqlite_master WHERE name IN ('design_sessions_group_order','design_groups_order')")[0].values).toHaveLength(2)
  } finally {
    db.close()
  }
})

describe("design groups", () => {
  it("persists empty groups, defaults, checked renames and separate pinned order", () => {
    const db = new NativeSqliteAdapter(new DatabaseSync(":memory:"))
    try {
      const store = new DesignSessionStore(db)
      const a = store.createGroup({ title: "  A " })
      const b = store.createGroup({ title: "B" })
      expect(a).toMatchObject({ title: "A", pinned: false, defaultOutputMode: "html" })
      expect(store.renameGroup(a.id, "renamed", "A").title).toBe("renamed")
      expect(() => store.renameGroup(a.id, "old", "A")).toThrow("已变更")
      store.setGroupDefaults(a.id, { defaultWorkspaceParentPath: "/work", defaultOutputMode: "vector",
        defaultRequirementContext: { requirementId: "r1", title: "工作台" } })
      store.setGroupDefaults(a.id, { defaultModelId: "m1", defaultDesignSystemId: "system" })
      store.reorderGroup(b.id, a.id)
      expect(store.listGroups().map(group => group.id)).toEqual([b.id, a.id])
      store.setGroupPinned(a.id, true)
      expect(() => store.reorderGroup(b.id, a.id)).toThrow("置顶区")
      const reopened = new DesignSessionStore(db)
      expect(reopened.listGroups()[0]).toMatchObject({
        id: a.id, pinned: true, title: "renamed", defaultModelId: "m1", defaultDesignSystemId: "system",
        defaultWorkspaceParentPath: "/work", defaultOutputMode: "vector",
        defaultRequirementContext: { requirementId: "r1", title: "工作台" }
      })
      reopened.deleteEmptyGroup(b.id)
      expect(reopened.getGroup(b.id)).toBeNull()
    } finally { db.close() }
  })

  it("never stores placement in JSON or lets stale full and UI saves roll it back", () => {
    const db = new NativeSqliteAdapter(new DatabaseSync(":memory:"))
    try {
      const store = new DesignSessionStore(db)
      const stale = seed()
      const group = store.createGroup({ title: "Group" })
      store.save(stale, [])
      store.setSessionGroup(stale.id, group.id, null)
      store.setSessionPinned(stale.id, true)
      const placement = { groupId: group.id, groupPosition: 1, pinned: true }
      const check = () => {
        expect(store.get(stale.id)).toMatchObject({ seq: 3, meta: placement })
        expect(store.listSummaries()[0].meta).toMatchObject(placement)
        const [json, id, position, pinned] = db.exec("SELECT meta, group_id, group_position, pinned FROM design_sessions")[0].values[0]
        expect([id, position, pinned]).toEqual([group.id, 1, 1])
        for (const field of Object.keys(placement)) expect(JSON.parse(String(json))).not.toHaveProperty(field)
      }
      store.save(stale, [])
      check()
      store.saveUi(stale.id, stale.seq, { zoom: 80 }, { ...stale.meta, groupId: "forged", groupPosition: 50 })
      check()
      expect(store.get(stale.id)?.state.zoom).toBe(80)
      expect(() => store.setSessionGroup(stale.id, null, null)).toThrow("已变更")
      expect(() => store.setSessionGroup(stale.id, "missing")).toThrow("不存在")
      expect(() => store.deleteEmptyGroup(group.id)).toThrow("分组中仍有设计")
      store.setSessionGroup(stale.id, null, group.id)
      expect(store.getGroup(group.id)).toBeTruthy()
      store.deleteEmptyGroup(group.id)
    } finally { db.close() }
  })

  it("reorders a complete section, rejects cross-list moves, and dissolves atomically", () => {
    const db = new NativeSqliteAdapter(new DatabaseSync(":memory:"))
    try {
      const store = new DesignSessionStore(db)
      const group = store.createGroup({ title: "Group" })
      const add = (id: string, groupId: string | null, lastSubmittedAt: number) => {
        const snapshot = seed()
        snapshot.id = snapshot.meta.id = id
        Object.assign(snapshot.meta, { groupId, lastSubmittedAt })
        store.save(snapshot, [])
      }
      expect(() => add("ds_missing", "missing", 1)).toThrow("不存在")
      expect(store.get("ds_missing")).toBeNull()
      add("ds_a", group.id, 10)
      add("ds_b", group.id, 30)
      add("ds_c", group.id, 20)
      add("ds_d", null, 50)
      const order = () => store.listSummaries().filter(item => item.meta.groupId === group.id).map(item => item.id)
      expect(order()).toEqual(["ds_b", "ds_c", "ds_a"])
      expect(() => store.reorderSession("ds_a", "ds_d")).toThrow("置顶区")
      expect(store.reorderSession("ds_a", "ds_c")).toHaveLength(3)
      expect(order()).toEqual(["ds_b", "ds_a", "ds_c"])
      expect(store.reorderSession("ds_a", "ds_c")).toEqual([])
      store.setSessionGroup("ds_d", group.id, null)
      expect(order()).toEqual(["ds_b", "ds_a", "ds_c", "ds_d"])
      store.setSessionPinned("ds_d", true)
      store.setSessionPinned("ds_b", true)
      expect(order()).toEqual(["ds_d", "ds_b", "ds_a", "ds_c"])
      expect(() => store.reorderSession("ds_b", "ds_c")).toThrow("置顶区")
      const before = store.get("ds_b")!
      expect(store.dissolveGroup(group.id)).toHaveLength(4)
      expect(store.getGroup(group.id)).toBeNull()
      expect(store.get("ds_b")).toEqual({ ...before, seq: before.seq + 1,
        meta: { ...before.meta, groupId: null, groupPosition: 0 } })
    } finally { db.close() }
  })

  it("promotes once across reopen and rolls back a failed promotion", () => {
    const db = new NativeSqliteAdapter(new DatabaseSync(":memory:"))
    try {
      const store = new DesignSessionStore(db)
      store.save(seed(), [])
      const request = { id: "ds_disk", requestId: "upgrade", title: "升级" }
      db.run("CREATE TRIGGER fail_move BEFORE UPDATE OF group_id ON design_sessions BEGIN SELECT RAISE(ABORT, 'move failed'); END")
      expect(() => store.promoteSessionToGroup(request)).toThrow("move failed")
      expect(store.listGroups()).toEqual([])
      db.run("DROP TRIGGER fail_move")
      const { group } = store.promoteSessionToGroup(request)
      expect(store.get(request.id)).toMatchObject({ seq: 2, meta: { groupId: group.id, groupPosition: 1 } })
      expect(new DesignSessionStore(db).promoteSessionToGroup(request)).toEqual({ group, changes: [] })
      expect(() => store.promoteSessionToGroup({ ...request, title: "不同" })).toThrow("已使用")
      expect(() => store.promoteSessionToGroup({ ...request, requestId: "again" })).toThrow("只有未分组的设计可以设为分组")
      expect(store.listGroups()).toHaveLength(1)
    } finally { db.close() }
  })
})
