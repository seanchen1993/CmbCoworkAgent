import { DatabaseSync } from "node:sqlite"
import { describe, expect, it } from "vitest"
import { readThreadSummaryPage } from "./reader"

describe("product-scoped bounded sidebar summaries", () => {
  it("returns only requested product rows and their true titles and metadata", () => {
    const database = new DatabaseSync(":memory:")
    try {
      database.exec("CREATE TABLE threads (thread_id TEXT PRIMARY KEY, created_at INTEGER, updated_at INTEGER, metadata TEXT, status TEXT, thread_values TEXT, title TEXT)")
      const insert = database.prepare("INSERT INTO threads VALUES (?, 1, 1, ?, 'idle', '{}', ?)")
      insert.run("draft", JSON.stringify({ requirementId: "req", workspacePath: "/fixture/draft", chatProject: { name: "project" }, cmb_thread_incarnation: "token" }), "Renamed draft")
      insert.run("pending", JSON.stringify({ requirementId: "req", productDraftInit: true }), "Hidden provisional")
      insert.run("ordinary", "{}", "Ordinary")
      insert.run("dev", JSON.stringify({ requirementId: "req", harnessProjectSession: { projectId: "p", kind: "chat" } }), "Development")
      const base = { type: "read-list-page" as const, requestId: 1, databasePath: ":memory:", cancellationBuffer: new SharedArrayBuffer(4), limit: 128, byteBudget: 512 * 1024 }
      const ids = ["draft", "pending", "ordinary", "dev"]
      const ordinary = readThreadSummaryPage(database, { ...base, sidebar: { sort: "created", ids } })
      expect(ordinary.threads.map(row => row.thread_id)).toEqual(["ordinary"])
      const product = readThreadSummaryPage(database, { ...base, sidebar: { sort: "created", ids, mode: "product" } })
      expect(product.threads).toHaveLength(1)
      expect(product.threads[0]).toMatchObject({
        thread_id: "draft", title: "Renamed draft", metadata: {
          requirementId: "req", workspacePath: "/fixture/draft", chatProject: { name: "project" }, cmb_thread_incarnation: "token"
        }
      })
      expect(() => readThreadSummaryPage(database, { ...base, sidebar: { sort: "created", mode: "product" } })).toThrow("须指定 ID")
    } finally {
      database.close()
    }
  })
})
