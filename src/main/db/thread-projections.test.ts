import { mkdtempSync, rmSync } from "fs"
import { execFileSync } from "node:child_process"
import { tmpdir } from "os"
import { join } from "path"
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest"

const storageState = vi.hoisted(() => ({ databasePath: "" }))

vi.mock("../storage", () => ({
  getDbPath: () => storageState.databasePath,
  getMemorySessionOptInMigrationState: () => ({
    migrated: true,
    legacyMemoryEnabled: false,
    legacyDreamEnabled: false
  }),
  markMemorySessionOptInMigrated: vi.fn()
}))

import * as threadDb from "./index"

const THREAD_COUNT = 20_000
const TARGET_THREAD_ID = `poison-thread-${String(THREAD_COUNT - 1).padStart(5, "0")}`
const LARGE_THREAD_VALUES = JSON.stringify({ poison: "x".repeat(2 * 1024 * 1024) })

let temporaryDirectory = ""

beforeAll(async () => {
  temporaryDirectory = mkdtempSync(join(tmpdir(), "cmb-thread-projections-"))
  storageState.databasePath = join(temporaryDirectory, "threads.sqlite")
  await threadDb.initializeDatabase()

  threadDb.getDb().run(
    `WITH RECURSIVE ids(value) AS (
       SELECT 0
       UNION ALL
       SELECT value + 1 FROM ids WHERE value + 1 < ?
     )
     INSERT INTO threads (
       thread_id, created_at, updated_at, metadata, status, thread_values, title
     )
     SELECT
       printf('poison-thread-%05d', value),
       value,
       value,
       '{"ordinal":' || value || '}',
       'idle',
       CASE WHEN value = ? THEN ? ELSE 'POISON:' || value END,
       'Thread ' || value
     FROM ids`,
    [THREAD_COUNT, THREAD_COUNT - 1, LARGE_THREAD_VALUES]
  )
})

afterAll(async () => {
  await threadDb.closeDatabase()
  rmSync(temporaryDirectory, { recursive: true, force: true })
})

describe("thread database narrow projections", () => {
  it("only skips startup Workers for a proven empty transcript at the current read", ({ onTestFinished }) => {
    const read = threadDb.getSubagentTranscriptStartupSource
    const db = threadDb.getDb()
    db.run("SAVEPOINT startup_source_probe")
    onTestFinished(() => {
      db.run("ROLLBACK TO startup_source_probe; RELEASE startup_source_probe")
    })
    const threadId = "startup-source-probe"
    expect(read(threadId)).toBe("missing")
    db.run("INSERT INTO threads (thread_id, created_at, updated_at, status) VALUES (?, 1, 1, 'idle')", [threadId])
    expect(read(threadId)).toBe("empty")
    const setValues = (value: string) =>
      db.run("UPDATE threads SET thread_values = ? WHERE thread_id = ?", [value, threadId])
    setValues('{"messageTimes":{"m":1}}')
    expect(read(threadId)).toBe("empty")
    db.run(
      "INSERT INTO thread_subagent_buckets (thread_id, subagent_id, updated_at) VALUES (?, 'worker', 1)",
      [threadId]
    )
    expect(read(threadId)).toBe("buckets") // even an empty bucket has a visible subagent ID
    for (const value of ['{"\\u0073ubagentTranscripts":null}', '{"subagentTranscripts":{}}', "{broken"]) {
      setValues(value)
      expect(read(threadId)).toBe("check-legacy")
    }
    setValues(LARGE_THREAD_VALUES)
    const parse = vi.spyOn(JSON, "parse")
    try {
      expect(read(threadId)).toBe("check-legacy")
      expect(parse).not.toHaveBeenCalled()
    } finally {
      parse.mockRestore()
    }
  })

  it("looks up a large legacy value without materializing it in SQLite", () => {
    const prepare = vi.spyOn(threadDb.getDb(), "prepare")
    let sql: string
    try {
      expect(threadDb.getSubagentTranscriptStartupSource(TARGET_THREAD_ID)).toBe("check-legacy")
      sql = prepare.mock.calls[0][0]
    } finally {
      prepare.mockRestore()
    }

    // SQLite's hard heap limit is process-wide. A separate reader can service
    // this query with a small page cache, but cannot allocate the 16 MiB TEXT.
    const probe = `
      const { DatabaseSync } = require("node:sqlite")
      const [file, sql] = process.argv.slice(1)
      const seed = new DatabaseSync(file)
      seed.exec("CREATE TABLE threads(thread_id TEXT PRIMARY KEY, thread_values TEXT);" +
        "CREATE TABLE thread_subagent_buckets(thread_id TEXT, subagent_id TEXT, PRIMARY KEY(thread_id,subagent_id));" +
        "INSERT INTO threads VALUES('large',cast(zeroblob(16777216) AS TEXT))")
      seed.close()
      const reader = new DatabaseSync(file, { readOnly: true })
      reader.exec("PRAGMA cache_size=-128; PRAGMA hard_heap_limit=2097152")
      require("node:assert/strict").equal(reader.prepare(sql).get("large").small_values, null)
      reader.close()
    `
    execFileSync(process.execPath, ["-e", probe, join(temporaryDirectory, "bounded.sqlite"), sql])
  })

  it("keeps 20k-thread list, core reads, and metadata updates away from thread_values", () => {
    const database = threadDb.getDb()
    const originalPrepare = database.prepare
    database.prepare = ((sql, bindings) => {
      const normalizedSql = sql.replace(/\s+/g, " ").trim().toLowerCase()
      const isThreadSelect = normalizedSql.startsWith("select") && normalizedSql.includes(" from threads")
      const selectsPoisonColumn =
        normalizedSql.includes("thread_values") || normalizedSql.startsWith("select *")
      if (isThreadSelect && selectsPoisonColumn) {
        throw new Error(`poison thread_values projection: ${normalizedSql}`)
      }
      return originalPrepare.call(database, sql, bindings)
    }) as typeof database.prepare

    try {
      const summaries = threadDb.getAllThreadSummaries()
      expect(summaries).toHaveLength(THREAD_COUNT)
      expect(summaries.every((row) => !("thread_values" in row))).toBe(true)

      expect(threadDb.getThreadMetadataRow(TARGET_THREAD_ID)).toEqual({ metadata: JSON.stringify({ ordinal: THREAD_COUNT - 1 }) })
      expect(threadDb.getThreadMetadataRow("missing")).toBeNull()

      const core = threadDb.getThreadCore(TARGET_THREAD_ID)
      expect(core?.title).toBe(`Thread ${THREAD_COUNT - 1}`)
      expect(core && !("thread_values" in core)).toBe(true)

      const updated = threadDb.updateThread(TARGET_THREAD_ID, {
        metadata: JSON.stringify({ workspacePath: "C:/workspace" }),
        status: "running",
        title: "Updated without values"
      })
      expect(updated).toMatchObject({
        thread_id: TARGET_THREAD_ID,
        status: "running",
        title: "Updated without values",
        thread_values: null
      })

      expect(() => threadDb.getAllThreads()).toThrow(/poison thread_values projection/)
      expect(() => threadDb.getThread(TARGET_THREAD_ID)).toThrow(/poison thread_values projection/)
    } finally {
      database.prepare = originalPrepare
    }

    expect(threadDb.getThreadValuesJson(TARGET_THREAD_ID)).toBe(LARGE_THREAD_VALUES)
  })

  it("preserves explicit thread_values update and merge return semantics", () => {
    const updated = threadDb.updateThread(TARGET_THREAD_ID, {
      thread_values: JSON.stringify({ existing: 1 })
    })
    expect(JSON.parse(updated?.thread_values ?? "{}")).toEqual({ existing: 1 })

    const merged = threadDb.mergeThreadValues(TARGET_THREAD_ID, { next: 2 })
    expect(JSON.parse(merged?.thread_values ?? "{}")).toEqual({ existing: 1, next: 2 })
    expect(threadDb.getThreadValuesJson(TARGET_THREAD_ID)).toBe(
      JSON.stringify({ existing: 1, next: 2 })
    )
  })

  it("keeps auxiliary conversations out of the recent sandbox prewarm window", () => {
    const parentId = "00000000-0000-4000-8000-000000000001"
    const recentTime = Date.now() + 1
    const rows = [
      ["outside-the-limit", recentTime, '{"workspacePath":"C:/older"}'],
      ["recent-other-workspace", recentTime + 1, '{"workspacePath":"C:/other"}'],
      ["recent-invalid-metadata", recentTime + 2, '{"workspacePath":'],
      [parentId, recentTime + 3, '{"workspacePath":"C:/parent"}'],
      ...Array.from({ length: 5 }, (_, i) => [
        `btw-${parentId}-00000000-0000-4000-8000-00000000000${i + 2}`,
        recentTime + 4 + i,
        '{"workspacePath":"C:/parent"}'
      ])
    ] as const
    const database = threadDb.getDb()
    try {
      for (const [id, updatedAt, metadata] of rows) {
        database.run(`INSERT INTO threads (thread_id, created_at, updated_at, metadata, status)
          VALUES (?, ?, ?, ?, 'idle')`, [id, updatedAt, updatedAt, metadata])
      }
      expect(threadDb.getRecentThreadWorkspacePathsForSandbox(3)).toEqual(["C:/parent", "C:/other"])
    } finally {
      for (const [id] of rows) database.run("DELETE FROM threads WHERE thread_id = ?", [id])
    }
  })

  it("projects away 20k legacy timing entries without mutating the thread", () => {
    const messageTimes: Record<string, { start_at: string; marker: string }> = {}
    const messageTimeOrder: Array<{ id: string; start_at: string; marker: string }> = []
    for (let index = 0; index < 20_000; index += 1) {
      const id = `legacy-time-${index}`
      const entry = {
        start_at: new Date(index).toISOString(),
        marker: `TIMING_MAP_POISON_${index}`
      }
      messageTimes[id] = entry
      messageTimeOrder.push({ id, ...entry })
    }
    const legacyValues = JSON.stringify({
      keep: { small: true },
      messageTimes,
      messageTimeOrder,
      internalGoalMessageTimes: messageTimes,
      internalGoalMessageTimeOrder: messageTimeOrder
    })
    threadDb.updateThread(TARGET_THREAD_ID, { thread_values: legacyValues })

    const originalJsonParse = JSON.parse
    JSON.parse = ((text, reviver) => {
      if (text.includes("TIMING_MAP_POISON")) {
        throw new Error("legacy timing maps crossed into JavaScript")
      }
      return originalJsonParse(text, reviver)
    }) as typeof JSON.parse
    let hydrationValues: string | null | undefined
    try {
      hydrationValues = threadDb.getThreadHydrationValuesJson(TARGET_THREAD_ID)
      expect(threadDb.getThreadHydrationValuesJson(TARGET_THREAD_ID)).toBe(hydrationValues)
    } finally {
      JSON.parse = originalJsonParse
    }

    expect(JSON.parse(hydrationValues ?? "{}")).toEqual({ keep: { small: true } })
    expect(threadDb.getThreadValuesJson(TARGET_THREAD_ID)).toBe(legacyValues)
  })

  it("projects a legacy subagent sidecar without copying adjacent timing maps", () => {
    const legacyValues = JSON.stringify({
      keep: "small",
      messageTimes: {
        poisoned: { marker: "ADJACENT_TIMING_MAP_POISON" }
      },
      internalGoalMessageTimeOrder: [
        { id: "poisoned", marker: "ADJACENT_TIMING_MAP_POISON" }
      ],
      subagentTranscripts: {
        worker: [{ id: "worker-message", role: "assistant", content: "finished" }]
      }
    })
    threadDb.updateThread(TARGET_THREAD_ID, { thread_values: legacyValues })

    const payload = threadDb.getLegacyThreadSubagentMigrationPayload(TARGET_THREAD_ID)
    expect(payload).toMatchObject({ hasLegacyValue: true })
    expect(payload?.legacyValueJson).not.toContain("ADJACENT_TIMING_MAP_POISON")
    const message = { id: "worker-message", role: "assistant", content: "finished" }
    expect(
      threadDb.insertLegacyThreadSubagentManifestBatch(TARGET_THREAD_ID, [
        {
          subagentId: "worker",
          messageId: message.id,
          storageMessageId: message.id,
          manifestJson: JSON.stringify(message),
          estimatedBytes: JSON.stringify(message).length
        }
      ])
    ).toMatchObject({ threadExists: true, insertedRows: 1 })
    expect(
      threadDb.finalizeLegacyThreadSubagentMigration(
        TARGET_THREAD_ID,
        payload?.legacyValueJson ?? "{}"
      )
    ).toBe("removed")

    expect(threadDb.getThreadValuesJson(TARGET_THREAD_ID)).toBe('{"keep":"small"}')
    expect(threadDb.getThreadSubagentManifestPage(TARGET_THREAD_ID, "worker").messages).toEqual([
      { id: "worker-message", role: "assistant", content: "finished" }
    ])
  })
})
