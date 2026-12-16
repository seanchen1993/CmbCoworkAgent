import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterAll, beforeAll, expect, it, vi } from "vitest"
import * as db from "../db"
import { compactSubagentTranscriptManifests } from "../services/subagent-transcript-content-store"
import { readSubagentHistory } from "./subagent-history"

const storage = vi.hoisted(() => ({ root: "" }))
vi.mock("../storage", () => ({
  getDbPath: () => join(storage.root, "threads.sqlite"),
  getSubagentTranscriptContentDir: () => join(storage.root, "content"),
  getMemorySessionOptInMigrationState: () => ({
    migrated: true,
    legacyMemoryEnabled: false,
    legacyDreamEnabled: false
  }),
  markMemorySessionOptInMigrated: vi.fn()
}))

beforeAll(async () => {
  storage.root = mkdtempSync(join(tmpdir(), "cmb-api-history-"))
  await db.initializeDatabase()
})

afterAll(async () => {
  try {
    await db.closeDatabase()
  } finally {
    if (storage.root) rmSync(storage.root, { recursive: true, force: true })
  }
})

it("hydrates child outputs and paginates on storage ordinals within one thread", async () => {
  db.createThread("first")
  db.createThread("other")
  const content = "long answer ".repeat(500)
  const reasoning = "visible summary ".repeat(100)
  const args = { query: "x".repeat(2000) }
  const { manifests } = await compactSubagentTranscriptManifests({
    child: [
      ...Array.from({ length: 50 }, (_, i) => ({
        id: "m" + i,
        role: "assistant",
        content: String(i)
      })),
      {
        id: "reply",
        role: "assistant",
        content,
        reasoning,
        tool_calls: [{ id: "tool", name: "search", args }]
      },
      { id: "result", role: "tool", tool_call_id: "tool", content: "ok" }
    ]
  })
  const rows = manifests.child as Record<string, unknown>[]
  expect(rows[50].content_ref).toBeDefined()
  db.upsertThreadSubagentManifestMessages("first", "child", rows)
  const tasks = new Map([["child", "completed"]])
  const { subagents } = await readSubagentHistory("first", tasks, {})
  expect(subagents[0].messages.slice(-2)).toMatchObject([
    { content, reasoning_content: reasoning, tool_calls: [{ args, status: "completed" }] },
    { tool_status: "completed" }
  ])
  expect(JSON.stringify(subagents)).not.toContain("_ref")
  expect(subagents[0].next_before).toBeDefined()
  const page = { id: "child", before: subagents[0].next_before }
  const earlier = await readSubagentHistory("first", tasks, page)
  expect(earlier.subagents[0].messages.map((m) => m.id)).toEqual(["m0", "m1"])
  expect((await readSubagentHistory("other", tasks, page)).subagents).toEqual([])
})
