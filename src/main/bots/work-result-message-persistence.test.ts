import { mkdtempSync, rmSync } from "node:fs"
import { join } from "node:path"
import { tmpdir } from "node:os"
import { beforeAll, afterAll, expect, it, vi } from "vitest"
import * as db from "../db"
import { completeBotResultMessage, restoreCombinedResultLinks } from "./work-result-publication"
import { workResultFooter, type BotWorkResultPublication } from "./work-result-settlement"

const storage = vi.hoisted(() => ({ path: "", root: "" }))
vi.mock("../storage", () => ({ getDbPath: () => storage.path,
  getMemorySessionOptInMigrationState: () => ({ migrated: true }), markMemorySessionOptInMigrated: vi.fn() }))
vi.mock("../agent/renderer-stream-mirror", () => ({ mirrorStandardTurnStreamToRenderer: vi.fn() }))
vi.mock("../app-attention-events", () => ({ emitAppAttention: vi.fn() }))
vi.mock("../services/notify", () => ({ notifyIfBackground: vi.fn() }))
beforeAll(async () => {
  storage.root = mkdtempSync(join(tmpdir(), "cmb-bot-result-persistence-"))
  storage.path = join(storage.root, "threads.sqlite")
  await db.initializeDatabase()
})
afterAll(async () => { await db.closeDatabase(); rmSync(storage.root, { recursive: true, force: true }) })

it("repairs only the original combined reply and preserves files, identity and time across retries", () => {
  const thread = "combined", id = "parent-reply"
  const lead = { workId: "a", workThreadId: "ta", requestTaskId: "ra", executionTaskId: "ea",
    incarnation: "ia", finalMessageId: "ma", title: "A [draft]" }
  const other = { workId: "b", workThreadId: "tb", requestTaskId: "rb", executionTaskId: "eb",
    incarnation: "ib", finalMessageId: "mb", title: "B" }
  const packet: BotWorkResultPublication = {
    ...lead, id: "publication", responseMessageId: id, botId: "bot", kind: "reported", summary: "Together", sourceCreatedAt: 1,
    sources: [lead, other], attachments: [{ sourceTaskId: "eb", callId: "file", fileIndex: 0,
      file: { name: "notes.txt", filePath: "/notes.txt", size: 1 }, assistantMessageId: "file-message",
      owner: { workId: "b", threadId: "tb", incarnation: "ib" } }]
  }
  db.createThread(thread)
  const original = "Together\n\n- [notes.txt](#bot-history/b/file-message/ib)\n\n[查看原任务结果](#bot-history/a/ma/ia)"
  db.upsertThreadMessages(thread, [
    { id, role: "assistant", content: original, created_at: new Date(12) },
    { id: "edited", role: "assistant", content: "Edited " + original, created_at: new Date(13) },
    { id: "user", role: "user", content: original, created_at: new Date(14) }
  ])
  const before = db.getThreadMessages(thread)
  for (const responseMessageId of ["edited", "user", "removed"])
    expect(restoreCombinedResultLinks(thread, { ...packet, responseMessageId })).toBe(false)
  expect(restoreCombinedResultLinks(thread, packet)).toBe(true)
  expect(restoreCombinedResultLinks(thread, packet)).toBe(true)
  const rows = db.getThreadMessages(thread)
  expect(rows.slice(1)).toEqual(before.slice(1))
  expect(rows[0]).toMatchObject({ id, created_at: before[0].created_at,
    content: "Together\n\n- [notes.txt](#bot-history/b/file-message/ib)\n\n- [A \\[draft\\]](#bot-history/a/ma/ia)\n- [B](#bot-history/b/mb/ib)" })
  expect(workResultFooter({ ...packet, sources: [lead, { ...other, finalMessageId: undefined }] })).toContain("[B](#bot-work/b)")
})

it.each([false, true])("retains links across echo, retry and reopen (blocks=%s)", async blocks => {
  const thread = `result-parent-${blocks}`, id = "normal-final", original = "  Report ready\n"
  const source = blocks ? [{ type: "text" as const, text: original }] : original
  const content = "Report ready\n\n[report.md](#bot-history/work/file/incarnation)"
  db.createThread(thread)
  db.upsertThreadMessages(thread, [{ id, role: "assistant", content: source,
    content_mode: "snapshot", content_priority: 3, created_at: new Date(1) }])
  completeBotResultMessage(thread, id, original.trim(), content)
  // A later unmarked checkpoint echo must not erase appended formal links.
  db.upsertThreadMessages(thread, [{ id, role: "assistant", content: source, created_at: new Date(1) }])
  completeBotResultMessage(thread, id, original.trim(), content)
  await db.closeDatabase()
  await db.initializeDatabase()
  const rows = db.getThreadMessages(thread)
  expect(rows).toHaveLength(1)
  expect(rows[0]).toMatchObject({ id, content, content_priority: 3 })
  expect(() => completeBotResultMessage(thread, "missing", "Other", "replacement")).toThrow()
  expect(db.getThreadMessages(thread)).toHaveLength(1)
})
