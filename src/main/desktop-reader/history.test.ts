import { DatabaseSync } from "node:sqlite"
import { afterEach, beforeEach, describe, expect, it } from "vitest"
import { NativeSqliteAdapter } from "../db/native-sqlite-adapter"
import { DESKTOP_PROJECTION_VERSION } from "./index-projection"
import { QaHistory, initializeQaHistory, revokeQaHistory } from "./history"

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
  it("enforces aggregate storage before writing bytes", async () => {
    await save()
    db.run("UPDATE attachment_qa SET size=536870912")
    await expect(save()).rejects.toThrow("已满")
    expect(count("_chunks")).toBe(2)
  })
})
