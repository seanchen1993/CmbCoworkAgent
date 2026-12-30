import { DatabaseSync } from "node:sqlite"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { NativeSqliteAdapter } from "../db/native-sqlite-adapter"
import { DESKTOP_PROJECTION_VERSION } from "./index-projection"
import { QaHistory, checksum, initializeQaHistory, revokeQaHistory } from "./history"

let db: NativeSqliteAdapter
let store: QaHistory
let now: number
const owner = {
  domain: "domain",
  thread: "thread",
  bot: "a",
  recipient: "b",
  group: "g",
  work: "w"
}
const seal = { route: "r", version: "v", projection: "p" }
const files = ["one", "two"].map((text) => ({ name: "same.txt", bytes: Buffer.from(text) }))
const details = { model: "model", images: false, recipient: "B" }
const check = () => {}
const save = () => store.create(files, details, seal, "question", check)
const count = (name: string) => db.exec("SELECT count(*) FROM attachment_qa" + name)[0].values[0][0]

beforeEach(() => {
  now = Date.now()
  db = new NativeSqliteAdapter(new DatabaseSync(":memory:", { enableForeignKeyConstraints: false }))
  db.run("CREATE TABLE threads(thread_id TEXT PRIMARY KEY); INSERT INTO threads VALUES ('thread');")
  initializeQaHistory(db)
  store = new QaHistory(db, owner, () => now)
})
afterEach(() => db.close())

describe("scoped desktop records", () => {
  it("keeps prior desktop records visible but never reuses a legacy parser grant", async () => {
    const id = await store.create(files, details, { ...seal, version: "desktop-1" }, "question", check)
    expect(store.read(id).turns[0].question).toBe("question")
    expect(() => store.verify(id, { ...seal, version: DESKTOP_PROJECTION_VERSION })).toThrow()
  })

  it("restores the correct original after a restart, never replays a pending question", async () => {
    const id = await save()
    initializeQaHistory(db)
    expect(store.read(id).turns).toEqual([
      { question: "question", status: "unknown", evidence: [] }
    ])
    store.finish(id, 1, {
      question: "question",
      answer: "answer",
      status: "answered",
      evidence: ["#1"]
    })
    expect(store.begin(id, "follow")).toBe(2)
    expect(store.list()[0]).not.toHaveProperty("turns")
    expect((await store.restore(id, check)).map((f) => Buffer.from(f.bytes).toString())).toEqual([
      "one",
      "two"
    ])
    expect(store.read(id).turns.map((t) => t.status)).toEqual(["answered", "unknown"])
    const other = new QaHistory(db, { ...owner, domain: "other" })
    expect(other.list()).toEqual([])
    expect(() => other.read(id)).toThrow()
    await expect(other.restore(id, check)).rejects.toThrow()
    other.remove(id)
    expect(store.list()).toHaveLength(1)
    for (const key of ["route", "version", "projection"])
      expect(() => store.verify(id, { ...seal, [key]: "changed" })).toThrow()
    db.run("UPDATE attachment_qa_chunks SET data=? WHERE file_no=0", [Buffer.from("bad")])
    await expect(store.restore(id, check)).rejects.toThrow()
    expect(store.read(id).turns).toHaveLength(2)
  })

  it.each([{ bot: "a" }, { bot: "b" }, { group: "g" }, { work: "w" }, { bot: "b", group: "g" }])(
    "cleans up on %o",
    async (key) => {
      await save()
      revokeQaHistory(db, { bot: "a", group: "elsewhere" })
      expect(store.list()).toHaveLength(1)
      revokeQaHistory(db, key)
      for (const name of ["", "_turns", "_chunks"]) expect(count(name)).toBe(0)
    }
  )
  it("uses a transactional thread delete even without foreign keys", async () => {
    await save()
    db.run("BEGIN; DELETE FROM threads; ROLLBACK;")
    expect(count("_chunks")).toBe(2)
    db.run("DELETE FROM threads")
    for (const name of ["", "_turns", "_chunks"]) expect(count(name)).toBe(0)
  })
  it("uses fixed expiry and refuses expired material", async () => {
    const id = await save()
    now += 29 * 86400000
    store.begin(id, "follow")
    now += 86400000
    expect(() => store.read(id)).toThrow()
    expect(store.list()).toEqual([])
    expect(count("_chunks")).toBe(0)
  })
  it("does not publish staging bytes or resurrect revoked records", async () => {
    const pending = save()
    expect(store.list()).toHaveLength(0)
    db.run("DELETE FROM threads")
    await expect(pending).rejects.toThrow()
    expect(count("_chunks")).toBe(0)
    db.run(
      "CREATE TRIGGER fail_publish BEFORE INSERT ON attachment_qa_turns BEGIN SELECT raise(ABORT,'full'); END;"
    )
    await expect(save()).rejects.toThrow()
    expect(count("")).toBe(0)
    expect(count("_chunks")).toBe(0)
  })
  it("does not let a ninth original or 65th batch replace live records", async () => {
    await expect(store.create(Array(9).fill(files[0]), details, seal, null, check)).rejects.toThrow()
    expect(count("")).toBe(0)
    const first = await save()
    for (let i = 1; i < 64; i++) await save()
    await expect(save()).rejects.toThrow("64 批")
    expect(store.list()).toHaveLength(64)
    expect(Buffer.from((await store.restore(first, check, 0))[0].bytes)).toEqual(files[0].bytes)
    store.remove(first)
    await save()
    expect(count("")).toBe(64)
  })

  it("accounts for staging rows across all domains at the 512-record ceiling", async () => {
    const pending = save()
    db.run(`WITH RECURSIVE ids(n) AS (VALUES(1) UNION ALL SELECT n+1 FROM ids WHERE n<511)
      INSERT INTO attachment_qa
      SELECT 'test'||n, 'other'||n, thread, bot, target, group_id, work, expires,
      size, info, seal, manifest, published FROM attachment_qa CROSS JOIN ids`)
    await expect(save()).rejects.toThrow("512 批")
    const id = await pending
    expect(count("")).toBe(512)
    expect(store.list()).toMatchObject([{ id }])
    initializeQaHistory(db)
    expect(count("")).toBe(1)
  })

  it.each(["list", "create", "startup"])(
    "expires only unconfirmed on-demand thread originals at one hour via %s", async via => {
      db.run("CREATE TABLE chat_image_messages(thread_id TEXT, images_json TEXT)")
      const thread = new QaHistory(db, { thread: "thread", domain: "local" }, () => now)
      const saveSource = (messageId: string, archive = thread) => archive.create([files[0]], {
        ...details, inline: true, messageId, entries: [{
          name: files[0].name, position: 1, unscanned: true, size: files[0].bytes.length,
          sha256: checksum(files[0].bytes), imageCount: 0
        }]
      }, seal, null, check)
      const waiting = await saveSource("pending")
      const rejected = await saveSource("rejected")
      const missing = await saveSource("missing")
      const confirmed = await saveSource("confirmed")
      const old = await thread.create(files, { ...details, inline: true, messageId: "old" }, seal, null, check)
      const work = await saveSource("work", store)
      for (const status of ["pending", "rejected", "confirmed"]) {
        db.run("INSERT INTO chat_image_messages VALUES('thread', ?)", [
          JSON.stringify({ submissionId: status, deliveryStatus: status })
        ])
      }
      db.run("INSERT INTO chat_image_messages VALUES('elsewhere', ?)", [
        JSON.stringify({ submissionId: "pending", deliveryStatus: "confirmed" })
      ])
      now += 3_600_000 - 1
      expect(thread.list()).toHaveLength(5)
      now++
      if (via === "startup") {
        const clock = vi.spyOn(Date, "now").mockReturnValue(now)
        try {
          initializeQaHistory(db)
        } finally { clock.mockRestore() }
      } else if (via === "create") await save()
      else thread.list()
      for (const id of [waiting, rejected, missing]) {
        expect(() => thread.read(id)).toThrow()
        expect(db.exec("SELECT count(*) FROM attachment_qa_chunks WHERE id=?", [id])[0].values).toEqual([[0]])
      }
      expect(thread.read(confirmed).id).toBe(confirmed)
      expect(thread.read(old).id).toBe(old)
      expect(store.read(work).id).toBe(work)
    }
  )

  it("enforces aggregate storage before writing bytes", async () => {
    await save()
    db.run("UPDATE attachment_qa SET size=536870912")
    await save()
    db.run("UPDATE attachment_qa SET size=1073741824")
    await expect(save()).rejects.toThrow("2 GiB")
    expect(count("_chunks")).toBe(4)
  })
})
