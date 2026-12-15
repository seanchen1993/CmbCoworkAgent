import { mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import { DatabaseSync } from "node:sqlite"
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest"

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

import * as threadDb from "../db"
import { resolveExternalFileReadGrant } from "./external-file-read-tokens"
import {
  authorizeTrustedToolFilePreview,
  clearTrustedToolFilePreviewSourcesForThread,
  clearTrustedToolFilePreviewMemoryForTests,
  clearTrustedToolFilePreviewSourcesForTests,
  issueTrustedToolFilePreviewGrant,
  recordTrustedToolFilePreviewSource,
  resolveTrustedToolFilePreviewSource,
  runWithTrustedToolFilePreviewContext
} from "./trusted-tool-file-preview"

let temporaryDirectory = ""

beforeAll(async () => {
  temporaryDirectory = mkdtempSync(path.join(tmpdir(), "cmb-tool-preview-durable-"))
  storageState.databasePath = path.join(temporaryDirectory, "threads.sqlite")
  await threadDb.initializeDatabase()
})

beforeEach(() => {
  threadDb.createThread("thread-1")
})

afterEach(() => {
  clearTrustedToolFilePreviewSourcesForTests()
  if (threadDb.threadExists("thread-1")) threadDb.deleteThread("thread-1")
  if (threadDb.threadExists("thread-delete")) threadDb.deleteThread("thread-delete")
})

afterAll(async () => {
  await threadDb.closeDatabase()
  rmSync(temporaryDirectory, { recursive: true, force: true })
})

describe("durable trusted tool file preview sources", () => {
  it("restores a source after the database and in-memory registry restart", async () => {
    const filePath = path.join(temporaryDirectory, "report.md")
    runWithTrustedToolFilePreviewContext(
      { threadId: "thread-1", toolCallId: "call-1", toolName: "write_file" },
      () => recordTrustedToolFilePreviewSource(filePath, "write")
    )
    clearTrustedToolFilePreviewMemoryForTests()
    await threadDb.closeDatabase()
    await threadDb.initializeDatabase()

    expect(resolveTrustedToolFilePreviewSource("thread-1", "call-1")).toMatchObject({
      filePath,
      operation: "write"
    })
  })

  it("keeps an ambiguous persisted tool-call id fail-closed", () => {
    runWithTrustedToolFilePreviewContext(
      { threadId: "thread-1", toolCallId: "call-1", toolName: "read_file" },
      () => {
        recordTrustedToolFilePreviewSource(path.join(temporaryDirectory, "one.md"), "read")
        recordTrustedToolFilePreviewSource(path.join(temporaryDirectory, "two.md"), "read")
      }
    )
    clearTrustedToolFilePreviewMemoryForTests()

    expect(resolveTrustedToolFilePreviewSource("thread-1", "call-1")).toBeNull()
  })

  it("checks history receipts against due retention while a different connection holds the writer", async () => {
    const now = Date.now()
    const cutoff = now - 24 * 60 * 60 * 1000
    const database = threadDb.getDb()
    const addSource = (call: string, filePath: string, updatedAt = cutoff) => database.run(
      `INSERT INTO trusted_tool_file_preview_sources VALUES ('thread-1', ?, ?, ?, 'write_file', 'write', ?, ?)`,
      [call, filePath, path.basename(filePath), filePath, updatedAt]
    )
    const eligible = path.join(temporaryDirectory, "eligible.txt")
    addSource("expired", path.join(temporaryDirectory, "expired.txt"), cutoff - 1)
    addSource("evicted", path.join(temporaryDirectory, "evicted.txt"))
    addSource("eligible", eligible)
    addSource("ambiguous", path.join(temporaryDirectory, "first.txt"))
    addSource("ambiguous", path.join(temporaryDirectory, "second.txt"))
    database.run(`WITH RECURSIVE n(i) AS (VALUES (1) UNION ALL SELECT i+1 FROM n WHERE i<4997)
      INSERT INTO trusted_tool_file_preview_sources
      SELECT 'thread-1', 'filler-' || i, 'filler-' || i, 'filler-' || i, 'write_file', 'write', 'filler-' || i, ? FROM n`,
      [cutoff]
    )

    const writer = new DatabaseSync(storageState.databasePath)
    const clock = vi.spyOn(Date, "now").mockReturnValue(now)
    const count = () => database.exec("SELECT count(*) FROM trusted_tool_file_preview_sources")[0].values[0][0]
    const read = (call: string) => resolveTrustedToolFilePreviewSource("thread-1", call, { cache: false })
    try {
      writer.exec("BEGIN IMMEDIATE")
      expect(read("eligible")).toMatchObject({ filePath: eligible })
      expect(authorizeTrustedToolFilePreview("thread-1", "eligible", 7, temporaryDirectory)).toEqual({
        success: true, filePath: eligible, external: false
      })
      const grant = authorizeTrustedToolFilePreview("thread-1", "eligible", 7, null)
      expect(grant).toMatchObject({
        success: true, filePath: eligible, external: true
      })
      expect(read("expired")).toBeNull()
      expect(read("evicted")).toBeNull()
      expect(read("ambiguous")).toBeNull()
      expect(count()).toBe(5002)
      writer.exec("ROLLBACK")

      runWithTrustedToolFilePreviewContext(
        { threadId: "thread-1", toolCallId: "recent", toolName: "write_file" },
        () => recordTrustedToolFilePreviewSource(path.join(temporaryDirectory, "recent.txt"), "write")
      )
      expect(count()).toBe(5000)
      expect(database.exec("SELECT 1 FROM trusted_tool_file_preview_sources WHERE tool_call_id='eligible'")[0]?.values).toHaveLength(0)
      // The issued grant outlives its receipt. Teardown must still find it.
      clearTrustedToolFilePreviewMemoryForTests()
      clearTrustedToolFilePreviewSourcesForThread("thread-1")
      if (!grant.success || !grant.external) throw new Error("Expected an external grant")
      await expect(resolveExternalFileReadGrant(grant.grant, 7, eligible)).resolves.toEqual({ error: "Invalid or expired grant" })
    } finally {
      writer.close()
      clock.mockRestore()
    }
  }, 10000)

  it("removes durable sources when a thread is deleted", () => {
    threadDb.createThread("thread-delete")
    runWithTrustedToolFilePreviewContext(
      { threadId: "thread-delete", toolCallId: "call-1", toolName: "write_file" },
      () =>
        recordTrustedToolFilePreviewSource(
          path.join(temporaryDirectory, "deleted.md"),
          "write"
        )
    )

    threadDb.deleteThread("thread-delete")
    runWithTrustedToolFilePreviewContext(
      { threadId: "thread-delete", toolCallId: "call-late", toolName: "write_file" },
      () =>
        recordTrustedToolFilePreviewSource(
          path.join(temporaryDirectory, "late-after-delete.md"),
          "write"
        )
    )

    expect(resolveTrustedToolFilePreviewSource("thread-delete", "call-1")).toBeNull()
    expect(resolveTrustedToolFilePreviewSource("thread-delete", "call-late")).toBeNull()
  })

  it("revokes a grant after its source was evicted from memory before thread deletion", async () => {
    const filePath = path.join(temporaryDirectory, "evicted.md")
    writeFileSync(filePath, "evicted", "utf8")
    runWithTrustedToolFilePreviewContext(
      { threadId: "thread-1", toolCallId: "call-evicted", toolName: "read_file" },
      () => recordTrustedToolFilePreviewSource(filePath, "read")
    )
    const issued = issueTrustedToolFilePreviewGrant("thread-1", "call-evicted", 7)
    expect(issued.success).toBe(true)
    if (!issued.success) return
    clearTrustedToolFilePreviewMemoryForTests()

    threadDb.deleteThread("thread-1")
    clearTrustedToolFilePreviewSourcesForThread("thread-1")

    await expect(resolveExternalFileReadGrant(issued.grant, 7, filePath)).resolves.toEqual({
      error: "Invalid or expired grant"
    })
  })
})
