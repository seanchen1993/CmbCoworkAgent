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
    meta: { id: "ds_disk", title: "持久化", createdAt: 1, updatedAt: 1, lastSubmittedAt: 1 },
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
    db.run("INSERT INTO design_sessions VALUES (?, ?, ?, ?, ?, NULL, 0)",
      [legacy.id, legacy.seq, JSON.stringify(legacy.meta), JSON.stringify(legacy.state), legacy.workspacePath])
    const store = new DesignSessionStore(db)
    const snapshot = store.get(legacy.id)!
    expect(snapshot.settings).toEqual({ memoryEnabled: false, outputStyle: "default" })
    snapshot.settings = { memoryEnabled: true, outputStyle: "learning" }
    snapshot.settingsRevision = 1
    store.save(snapshot, [])
    expect(new DesignSessionStore(db).get(legacy.id)?.settings).toEqual(snapshot.settings)
  } finally {
    db.close()
  }
})
