import {
  copyFile,
  cp,
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  realpath,
  rm,
  writeFile
} from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { DatabaseSync } from "node:sqlite"
import { afterEach, beforeEach, describe, expect, it } from "vitest"
import { scanStorageTree } from "./filesystem"
import { collectPreflightFiles } from "./preflight-files"
import { preflightStorageRecords } from "./validation-runner"
import { performStorageValidation, validateDataFiles } from "./validate"

describe("thread metadata compatibility before the data copy", () => {
  const main = "cmbcoworkagent.sqlite"
  let fixture: string, source: string, dbFile: string
  const ordinary = { mustPreserve: async () => false }
  const check = () => preflightStorageRecords(source, ordinary)
  const inspect = async () => {
    const { files } = await collectPreflightFiles(source, ordinary)
    return { action: "preflightRecords", source, files } as const
  }
  beforeEach(async () => {
    fixture = await realpath(await mkdtemp(join(tmpdir(), "thread-preflight-")))
    source = join(fixture, "source")
    dbFile = join(source, main)
    await mkdir(source)
  })
  afterEach(async () => {
    await rm(fixture, { recursive: true, force: true })
  })

  function seed(rows: object[]) {
    const db = new DatabaseSync(dbFile)
    try {
      db.exec(
        "PRAGMA journal_mode=WAL; CREATE TABLE threads(thread_id TEXT PRIMARY KEY,metadata TEXT)"
      )
      const insert = db.prepare("INSERT INTO threads VALUES(?,?)")
      rows.forEach((row, i) => insert.run(String(i), JSON.stringify(row)))
    } finally {
      db.close()
    }
  }

  it("lists distinct unknown fields across rows without logging values or touching the source family", async () => {
    const value = join(source, "private-note.txt")
    seed([
      { alpha: [value], beta: value },
      { beta: { nested: value }, other: value, title: value }
    ])
    const tree = await scanStorageTree(source)
    expect(await readdir(source)).toEqual([main])
    const bytes = await readFile(dbFile)
    const error = "会话元数据含尚未识别的托管路径字段：alpha、beta、other"
    await expect(check()).rejects.toThrow(error)
    expect(await readdir(source)).toEqual([main])
    expect(await readFile(dbFile)).toEqual(bytes)
    const payload = join(fixture, "stage")
    await cp(source, payload, { recursive: true })
    await expect(validateDataFiles(source, payload, join(fixture, "target"), tree)).rejects.toThrow(
      error
    )
  })

  it("leaves paths inside known prose and special fields to the final schema converter", async () => {
    const value = join(source, "historical.txt")
    seed([{ title: value, llmFileHistory: { "x.ts": [{ content: value }] } }])
    await expect(check()).resolves.toEqual([])
    expect(await readdir(source)).toEqual([main])
  })

  it.each(["-wal", "-journal", "-shm"])(
    "defers when %s appears before or after scanning",
    async (suffix) => {
      seed([{ futureField: source }])
      const snapshot = await inspect()
      const bytes = Buffer.from("fixture sidecar")
      await writeFile(dbFile + suffix, bytes)
      await expect(performStorageValidation(snapshot)).resolves.toEqual([main])
      await expect(check()).resolves.toEqual([main])
      expect(await readFile(dbFile + suffix)).toEqual(bytes)
    }
  )

  it("defers to the final validator if the database changed since the scan", async () => {
    seed([{ unknown: source }])
    const snapshot = await inspect()
    await writeFile(dbFile, "changed source bytes")
    await expect(performStorageValidation(snapshot)).resolves.toEqual([main])
    await expect(check()).resolves.toEqual([main])
  })

  it("defers a readable but unhealthy database to the recovery election", async () => {
    seed([{ futureField: source }])
    const db = new DatabaseSync(dbFile)
    let page: number
    let pageSize: number
    try {
      db.exec("CREATE TABLE unrelated(value TEXT)")
      page = Number(
        db.prepare("SELECT rootpage FROM sqlite_schema WHERE name='unrelated'").get()?.rootpage
      )
      pageSize = Number(db.prepare("PRAGMA page_size").get()?.page_size)
    } finally {
      db.close()
    }
    const bytes = await readFile(dbFile)
    bytes[(page - 1) * pageSize] = 255
    await writeFile(dbFile, bytes)
    await expect(check()).resolves.toEqual([main])
  })

  it("limits diagnostics containing many fields or an unsafe property name", async () => {
    seed([
      Object.fromEntries(Array.from({ length: 25 }, (_, i) => ["key" + i, source])),
      { ["line\n" + source]: source }
    ])
    const error = await check().catch((cause: Error) => cause.message)
    expect(error).toContain("其他字段（已省略）")
    expect(error).not.toContain(source)
    expect(error).not.toContain("key24")
  })

  it("collects distinct structural and unknown-field findings across fields and rows", async () => {
    const path = join(source, "private-document")
    const hookScope = { persistentHookKeys: [{ action: path }] }
    seed([
      { futureLocation: path, hookScope, llmModifiedFiles: [{ open: path }] },
      { hookScope, llmFileHistory: { "a.ts": [{ unsupported: path }] } },
      ...Array.from({ length: 18 }, (_, i) => ({
        coordinatorSelectedSkill: { skillName: "s", skillPath: "relative", ["extra" + i]: path }
      }))
    ])
    const before = await readFile(dbFile)
    const error = await check().then(() => "", (cause: Error) => cause.message)
    for (const field of ["futureLocation", "hookScope", "llmModifiedFiles", "llmFileHistory"])
      expect(error.split(field)).toHaveLength(2)
    expect(error).toContain("extra0")
    expect(error).toContain("其他诊断（已省略）")
    expect(error).not.toContain("extra17")
    expect(error).not.toContain(source)
    expect(await readFile(dbFile)).toEqual(before)
  })

  it("checks every readable main recovery candidate even when the live copy is clean", async () => {
    seed([{ newManagedOption: source }])
    const suffixes = [".bak", ".bak.tmp", ".flush.tmp", ".tmp"]
    for (const suffix of suffixes) await copyFile(dbFile, dbFile + suffix)
    const live = new DatabaseSync(dbFile)
    try {
      live.exec("UPDATE threads SET metadata='{}'")
    } finally {
      live.close()
    }
    const message = await check().catch((error: Error) => error.message)
    for (const suffix of suffixes) expect(message).toContain(main + suffix + "：")
    expect(message).not.toContain(main + "：")
  })

  it("does not interpret checkpointed rows as current when newer commits are in WAL", async () => {
    seed([{ obsoleteField: source }])
    const live = new DatabaseSync(dbFile)
    try {
      live.exec("PRAGMA wal_autocheckpoint=0; UPDATE threads SET metadata='{}'")
      const before = await readFile(dbFile + "-wal")
      await expect(check()).resolves.toEqual([main])
      expect(await readFile(dbFile + "-wal")).toEqual(before)
    } finally {
      live.close()
    }
    await expect(check()).resolves.toEqual([])
  })

  it("defers a Bot directory with unsupported attributes without opening its data", async () => {
    seed([])
    const bots = join(source, "bots")
    await mkdir(bots)
    await writeFile(join(bots, "control.sqlite"), "unreadable")
    const inspected: string[] = []
    await expect(
      preflightStorageRecords(source, {
        mustPreserve: async (path) => {
          inspected.push(path)
          return path === bots
        }
      })
    ).resolves.toEqual(["bots"])
    expect(inspected).not.toContain(join(bots, "control.sqlite"))
  })

  it("reports unrecognized operational fields in both a non-elected Bot backup and project registry", async () => {
    seed([])
    const name = join("bots", "control.sqlite")
    await mkdir(join(source, "bots"))
    const path = join(source, name)
    const db = new DatabaseSync(path)
    try {
      db.exec("CREATE TABLE bot_schedules(id TEXT PRIMARY KEY, payload TEXT)")
    } finally {
      db.close()
    }
    await copyFile(path, path + ".bak")
    const backup = new DatabaseSync(path + ".bak")
    try {
      backup.prepare("INSERT INTO bot_schedules VALUES(?,?)").run(
        "s1",
        JSON.stringify({
          id: "s1",
          name: "nightly",
          enabled: false,
          message: "review",
          futureFile: source
        })
      )
    } finally {
      backup.close()
    }
    const config = "harness-board-projects.json"
    const bytes = JSON.stringify({
      version: 1,
      projects: [
        {
          workspacePath: join(fixture, "external"),
          name: "Demo",
          futureFile: source
        }
      ]
    })
    await writeFile(join(source, config), bytes)
    const message = await check().catch((error: Error) => error.message)
    expect(message).toContain(name + ".bak：")
    expect(message).toContain(config + "：")
    expect(message).not.toContain(source)
    expect(await readFile(join(source, config), "utf8")).toBe(bytes)
  })

  it("shares the final configuration rules and leaves the source bytes intact", async () => {
    seed([])
    const name = "scheduled-tasks.json"
    const path = join(source, name)
    const literal = "Review " + join(source, "past-example.txt")
    const prose = JSON.stringify([{ name: literal, prompt: literal }], null, 2)
    const stage = join(fixture, "stage")
    const target = join(fixture, "target")
    await writeFile(path, prose)
    await expect(check()).resolves.toEqual([])
    await cp(source, stage, { recursive: true })
    await validateDataFiles(source, stage, target, await scanStorageTree(source))
    expect(await readFile(path, "utf8")).toBe(prose)
    expect(await readFile(join(stage, name), "utf8")).toBe(prose)

    const unsafe = JSON.stringify([{ name: literal, futureFile: join(source, "unclassified") }])
    await writeFile(path, unsafe)
    await cp(source, stage, { recursive: true })
    await expect(check()).rejects.toThrow(name)
    await expect(
      validateDataFiles(source, stage, target, await scanStorageTree(source))
    ).rejects.toThrow(name)
    expect(await readFile(path, "utf8")).toBe(unsafe)
  })

  it.skipIf(process.platform !== "win32")(
    "defers mixed-case names that differ from manifest routing",
    async () => {
      seed([])
      await writeFile(join(source, "Settings.json"), JSON.stringify({ futureFile: source }))
      await mkdir(join(source, "Bots"))
      await writeFile(join(source, "Bots", "control.sqlite"), "unreadable")
      const deferred = await check()
      expect(deferred).toEqual(expect.arrayContaining(["settings.json", "bots"]))
      const stage = join(fixture, "stage")
      await cp(source, stage, { recursive: true })
      await validateDataFiles(source, stage, join(fixture, "target"), await scanStorageTree(source))
    }
  )
})
