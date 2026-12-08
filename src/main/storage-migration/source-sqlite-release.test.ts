import { createHash } from "node:crypto"
import { mkdtemp, mkdir, readFile, realpath, rename, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, beforeEach, describe, expect, it } from "vitest"
import { exists, hashStableFile, type FileEntry } from "./filesystem"
import { releaseSourceSqliteFamily } from "./source-sqlite-release"
import { WindowsStorageInspection } from "./windows-stream-inspection"

describe("interrupted SQLite family release", () => {
  const name = "thread.sqlite"
  const transaction = "test-transaction"
  let root: string
  let pending: string
  let files: FileEntry[]
  let inspection: WindowsStorageInspection

  beforeEach(async () => {
    inspection = new WindowsStorageInspection()
    root = await realpath(await mkdtemp(join(tmpdir(), "sqlite-release-")))
    const token = createHash("sha256").update(name).digest("hex").slice(0, 24)
    pending = join(root, ".cmb-sqlite-release-" + transaction + "-" + token)
    files = []
    for (const file of [name, name + ".bak"]) {
      await writeFile(join(root, file), file)
      files.push(await hashStableFile(root, file))
    }
  })
  afterEach(async () => {
    inspection.close()
    await rm(root, { recursive: true, force: true })
  })

  it("returns a partially staged main to a late WAL and can retry after it is gone", async () => {
    await mkdir(pending)
    await rename(join(root, name), join(pending, name))
    const wal = join(root, name + "-wal")
    await writeFile(wal, "late")
    const release = () =>
      releaseSourceSqliteFamily(root, transaction, name, files, true, inspection)
    expect(await release()).toEqual({ removed: 0, kept: 2, retryable: 0 })
    expect(await readFile(join(root, name), "utf8")).toBe(name)
    expect(await readFile(wal, "utf8")).toBe("late")
    await rm(wal)
    expect(await release()).toEqual({ removed: 2, kept: 0, retryable: 0 })
    expect(await exists(join(root, name))).toBe(false)
  })

  it("keeps an incompletely purged group separate from a newly created family", async () => {
    const ready = pending + ".ready"
    await mkdir(ready)
    for (const file of files) await rename(join(root, file.name), join(ready, file.name))
    await rm(join(ready, name))
    await writeFile(join(root, name), "different generation")
    const release = () =>
      releaseSourceSqliteFamily(root, transaction, name, files, true, inspection)
    expect(await release()).toMatchObject({ removed: 0 })
    expect(await exists(join(root, name + ".bak"))).toBe(false)
    expect(await readFile(join(ready, name + ".bak"), "utf8")).toBe(name + ".bak")
    expect(await readFile(join(root, name), "utf8")).toBe("different generation")
    await rm(join(root, name))
    expect(await release()).toEqual({ removed: 1, kept: 0, retryable: 0 })
    expect(await exists(ready)).toBe(false)
  })
})
