import { cp, mkdir, mkdtemp, readFile, readdir, realpath, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { DatabaseSync } from "node:sqlite"
import { afterEach, beforeEach, describe, expect, it } from "vitest"
import { scanStorageTree } from "./filesystem"
import { preflightThreadMetadata } from "./validation-runner"
import { validateDataFiles } from "./validate"

describe("thread metadata compatibility before the data copy", () => {
  const main = "cmbcoworkagent.sqlite"
  let fixture: string, source: string, dbFile: string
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
    await expect(preflightThreadMetadata(source, tree)).rejects.toThrow(error)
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
    await expect(
      preflightThreadMetadata(source, await scanStorageTree(source))
    ).resolves.toBeUndefined()
    expect(await readdir(source)).toEqual([main])
  })

  it.each(["-wal", "-journal", "-shm"])(
    "defers when %s appears before or after scanning",
    async (suffix) => {
      seed([{ futureField: source }])
      const snapshot = await scanStorageTree(source)
      const bytes = Buffer.from("fixture sidecar")
      await writeFile(dbFile + suffix, bytes)
      await expect(preflightThreadMetadata(source, snapshot)).resolves.toBeUndefined()
      const withSidecar = await scanStorageTree(source)
      await expect(preflightThreadMetadata(source, withSidecar)).resolves.toBeUndefined()
      expect(await readFile(dbFile + suffix)).toEqual(bytes)
    }
  )

  it("defers to the final validator if the database changed since the scan", async () => {
    seed([{ unknown: source }])
    const tree = await scanStorageTree(source)
    await writeFile(dbFile, "changed source bytes")
    await expect(preflightThreadMetadata(source, tree)).resolves.toBeUndefined()
    await expect(
      preflightThreadMetadata(source, await scanStorageTree(source))
    ).resolves.toBeUndefined()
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
    await expect(
      preflightThreadMetadata(source, await scanStorageTree(source))
    ).resolves.toBeUndefined()
  })

  it("limits diagnostics containing many fields or an unsafe property name", async () => {
    seed([
      Object.fromEntries(Array.from({ length: 25 }, (_, i) => ["key" + i, source])),
      { ["line\n" + source]: source }
    ])
    const tree = await scanStorageTree(source)
    const error = await preflightThreadMetadata(source, tree).catch((cause: Error) => cause.message)
    expect(error).toContain("其他字段（已省略）")
    expect(error).not.toContain(source)
    expect(error).not.toContain("key24")
  })
})
