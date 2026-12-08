import { spawnSync } from "node:child_process"
import { DatabaseSync } from "node:sqlite"
import { randomUUID } from "node:crypto"
import {
  closeSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  openSync,
  renameSync,
  rmdirSync,
  utimesSync,
  writeSync,
  writeFileSync
} from "node:fs"
import {
  chmod,
  link,
  lstat,
  mkdir,
  mkdtemp,
  open,
  readFile,
  realpath,
  rename,
  rm,
  rmdir,
  symlink,
  utimes,
  writeFile
} from "node:fs/promises"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import { sqliteFamilyReleasePaths } from "../storage-migration/source-sqlite-release"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import {
  cancelPendingThreadTransfer,
  keepTransferredSourceCopies,
  cleanAbandonedThreadTransfer,
  listAbandonedThreadTransfers,
  listRetainedThreadCopies,
  hasPendingThreadTransfer,
  prepareThreadTransfer,
  previewThreadTransfer,
  runPendingThreadTransfer
} from "./transfer"

const io = vi.hoisted(() => ({
  hashes: [] as string[],
  failCopy: false,
  limitedPrimary: "", control: "",
  onExists: undefined as ((path: string) => void) | undefined,
  onRoot: undefined as ((path: string) => void) | undefined
}))
vi.mock("../storage-management/location", async importOriginal => ({
  ...await importOriginal<typeof import("../storage-management/location")>(),
  getStorageControlDir: () => io.control
}))
vi.mock("../storage-migration/filesystem", async (importOriginal) => {
  const fs = await importOriginal<typeof import("../storage-migration/filesystem")>()
  return {
    ...fs,
    reserveSpace(path: string, bytes: number, label?: string) {
      if (path === io.limitedPrimary && bytes > 150000) throw new Error(label + "剩余空间不足")
      return fs.reserveSpace(path,bytes,label)
    },
    exists(path: string) {
      io.onExists?.(path)
      return fs.exists(path)
    },
    hashStableFile(...args: Parameters<typeof fs.hashStableFile>) {
      io.hashes.push(join(args[0], args[1]))
      return fs.hashStableFile(...args)
    },
    copyManifest(...args: Parameters<typeof fs.copyManifest>) {
      if (io.failCopy) {
        io.failCopy = false
        throw new Error("copy interrupted")
      }
      return fs.copyManifest(...args)
    }
  }
})

vi.mock("./owners", () => ({ assertThreadTransferOwnership: vi.fn() }))

const registry = vi.hoisted(() => ({
  mappings: new Map<string, string>(),
  libraries: new Set<string>(),
  set: vi.fn((_primary: string, ids: string[], target: string) => {
    for (const id of ids) registry.mappings.set(id, target)
  })
}))
vi.mock("./routes", () => ({
  threadStorageOwnerId: (id: string) => id.split(/__worker__|__wf_/, 1)[0],
  threadStorageAssignedRoot: (primary: string, id: string) => registry.mappings.get(id) ?? primary,
  threadStorageRoot: (primary: string, id: string) => registry.mappings.get(id) ?? primary,
  validateThreadStorageRoot: (primary: string, path: string) => {
    io.onRoot?.(path)
    if (path !== primary && !registry.libraries.has(path)) throw new Error("目标库未登记")
  },
  setThreadStorageRoutes: (...args: [string, string[], string]) => registry.set(...args)
}))

let home: string, source: string, target: string
const owner = {
  id: "s-123",
  projectDirs: [join("projects", "C--work", "s-123")],
  imageDir: join("chat-images", "a".repeat(64))
}
const db = join("threads", owner.id + ".sqlite")
const history = join(owner.projectDirs[0], "sessions", "history.jsonl")
const attachment = join(owner.imageDir, "attachment.webp")
const names = [
  db,
  db + ".bak-wal",
  db + ".bak-journal",
  db + ".corrupt.35",
  join("threads", owner.id + "__worker__1.sqlite.tmp"),
  history,
  attachment
]
async function put(root: string, name: string, content: string) {
  await mkdir(dirname(join(root, name)), { recursive: true })
  await writeFile(join(root, name), content)
}
const get = (root: string, name: string) => readFile(join(root, name), "utf8")

async function leaveLateWal(path: string) {
  const writer = spawnSync(process.execPath, ["-e", `
    const db = new (require("node:sqlite").DatabaseSync)(process.argv[1])
    db.exec("PRAGMA wal_autocheckpoint=0; INSERT INTO messages VALUES(2)")
    process.kill(process.pid, "SIGKILL")
  `, path], { windowsHide: true, timeout: 10_000 })
  expect(writer.error).toBeUndefined()
  expect((await lstat(path + "-wal")).size).toBeGreaterThan(0)
}

beforeEach(async () => {
  home = await realpath(await mkdtemp(join(tmpdir(), "cmb-thread-transfer-")))
  io.control = home
  io.limitedPrimary = ""
  source = join(home, "source")
  target = join(home, "target")
  await Promise.all([mkdir(source), mkdir(target)])
  registry.libraries.add(target)
  registry.mappings.clear()
  registry.set.mockClear()
})
afterEach(async () => {
  io.onExists = undefined
  io.onRoot = undefined
  registry.libraries.clear()
  await rm(home, { recursive: true, force: true, maxRetries: 3 })
})

describe("selective thread transfer", () => {
  it("reuses verified source hashes after a copy interruption and rereads a changed file", async () => {
    await put(source, db, "stable")
    await put(source, history, "old")
    await prepareThreadTransfer(source, [owner], target)
    io.failCopy = true
    await expect(runPendingThreadTransfer(source)).rejects.toThrow("copy interrupted")
    io.hashes.length = 0
    await put(source, history, "edited")
    await runPendingThreadTransfer(source)
    // Source release independently reads the old file before unlinking it.
    expect(io.hashes.filter((path) => path === join(source, history)).length).toBe(
      io.hashes.filter((path) => path === join(source, db)).length + 1
    )
    expect(await get(target, history)).toBe("edited")
  }, 60_000)
  it("rejects an undersized source journal volume before preparing even with space at destination", async () => {
    for (let i = 0; i < 20; ++i) await put(source, join(owner.projectDirs[0], "fixture-" + i), "x")
    io.limitedPrimary = source
    await expect(previewThreadTransfer(source, [owner], target)).rejects.toThrow("凭据的数据盘")
    await expect(prepareThreadTransfer(source, [owner], target)).rejects.toThrow("凭据的数据盘")
    expect(hasPendingThreadTransfer(source)).toBe(false)
  })
  it("identifies shared hard links before preparing a move", async () => {
    await put(source, history, "shared")
    await link(join(source, history), join(source, owner.projectDirs[0], "also-shared"))
    await expect(previewThreadTransfer(source, [owner], target)).rejects.toThrow("硬链接")
    await expect(prepareThreadTransfer(source, [owner], target)).rejects.toThrow("硬链接")
    expect(hasPendingThreadTransfer(source)).toBe(false)
  })

  it("switches only the selected checkpoint family, history and attachments; it can move them home", async () => {
    for (const name of names) await put(source, name, name)
    await put(source, join("threads", "s-1234.sqlite"), "untouched")
    await chmod(join(source, attachment), 0o444)
    const preview = await previewThreadTransfer(source, [owner], target)
    expect(preview).toEqual({
      threads: 1,
      files: names.length,
      bytes: names.reduce((n, value) => n + Buffer.byteLength(value), 0),
      reclaimableBytes: preview.bytes
    })
    await prepareThreadTransfer(source, [owner], target)
    expect(hasPendingThreadTransfer(source)).toBe(true)
    await runPendingThreadTransfer(source)
    expect(registry.mappings.get(owner.id)).toBe(target)
    expect(hasPendingThreadTransfer(source)).toBe(false)
    for (const name of names) {
      expect(await get(target, name)).toBe(name)
      expect(existsSync(join(source, name))).toBe(false)
    }
    expect(await get(source, join("threads", "s-1234.sqlite"))).toBe("untouched")
    if (process.platform === "win32")
      expect((await lstat(join(target, attachment))).mode & 0o200).toBe(0)
    await put(target, db, "updated on other drive")
    await prepareThreadTransfer(source, [owner], source)
    await runPendingThreadTransfer(source)
    expect(await get(source, db)).toBe("updated on other drive")
    expect(await get(source, attachment)).toBe(attachment)
    expect(existsSync(join(target, db))).toBe(false)
  }, 60_000)

  it("recovers a published batch after a route write failure without exposing a partial mapping", async () => {
    await put(source, history, "bytes")
    await put(source, db, "checkpoint")
    await prepareThreadTransfer(source, [owner], target)
    registry.set.mockImplementationOnce(() => {
      throw new Error("simulated failure")
    })
    await expect(runPendingThreadTransfer(source)).rejects.toThrow("simulated")
    expect(await get(source, history)).toBe("bytes")
    expect(await get(target, history)).toBe("bytes")
    expect(registry.mappings.has(owner.id)).toBe(false)
    await runPendingThreadTransfer(source)
    expect(registry.mappings.get(owner.id)).toBe(target)
    expect(existsSync(join(source, history))).toBe(false)
  }, 60_000)

  it.runIf(process.platform === "win32").each([history, db + "-wal"])(
    "preserves an old source writer through committed cleanup and retry for %s",
    async (name) => {
      const names = name === history ? [history] : [db, name]
      for (const file of names) await put(source, file, "original")
      await prepareThreadTransfer(source, [owner], target)
      let writer: number | undefined
      try {
        await runPendingThreadTransfer(source, (message) => {
          if (message.includes("释放")) writer = openSync(join(source, name), "a")
        })
        expect(registry.mappings.get(owner.id)).toBe(target)
        const [receipt] = await listAbandonedThreadTransfers(source)
        expect(receipt?.kind).toBe("source")
        await expect(cleanAbandonedThreadTransfer(source, receipt.id)).rejects.toThrow()
        for (const file of names) expect(await get(source, file)).toBe("original")
        writeSync(writer!, " late write")
        expect(await get(source, name)).toBe("original late write")
        expect(await get(target, name)).toBe("original")
      } finally {
        if (writer !== undefined) closeSync(writer)
      }
    }, 60_000
  )

  it("keeps the old history when its committed target is truncated during release", async () => {
    await put(source, history, "original")
    await prepareThreadTransfer(source, [owner], target)
    await runPendingThreadTransfer(source, (message) => {
      if (!message.includes("释放")) return
      const first = io.hashes.length
      const published = join(target, history)
      io.onRoot = (path) => {
        if (path !== source || !io.hashes.slice(first).includes(published)) return
        io.onRoot = undefined
        writeFileSync(published, "")
      }
    })
    expect(registry.mappings.get(owner.id)).toBe(target)
    expect(await get(target, history)).toBe("")
    expect(await get(source, history)).toBe("original")
    const [receipt] = await listAbandonedThreadTransfers(source)
    expect(receipt.kind).toBe("source")
    await expect(cleanAbandonedThreadTransfer(source, receipt.id)).rejects.toThrow()
    await put(target, history, "original")
    await cleanAbandonedThreadTransfer(source, receipt.id)
    expect(await listAbandonedThreadTransfers(source)).toEqual([])
    expect(existsSync(join(source, history))).toBe(false)
  }, 60_000)

  it.each([
    ["source", db],
    ["target", db],
    ["source", history],
    ["target", history]
  ])(
    "keeps the old route after a same-size edit to %s %s during ownership verification",
    async (side, name) => {
      const { assertThreadTransferOwnership } = await import("./owners")
      await put(source, name, "before")
      await prepareThreadTransfer(source, [owner], target)
      await expect(
        runPendingThreadTransfer(source, (message) => {
          if (message.includes("切换")) {
            vi.mocked(assertThreadTransferOwnership).mockImplementationOnce(async () => {
              await put(side === "source" ? source : target, name, "edited")
            })
          }
        })
      ).rejects.toThrow("改变")
      expect(registry.mappings.has(owner.id)).toBe(false)
      expect(await get(source, name)).toBe(side === "source" ? "edited" : "before")
      expect(await get(target, name)).toBe(side === "target" ? "edited" : "before")
    },
    60_000
  )

  it.each(["source", "target"])(
    "detects a late edit to an already checked %s history",
    async (side) => {
      await put(source, history, "before")
      await prepareThreadTransfer(source, [owner], target)
      const { assertThreadTransferOwnership } = await import("./owners")
      let denied = false
      const transfer = runPendingThreadTransfer(source, (message) => {
        if (!message.includes("切换")) return
        vi.mocked(assertThreadTransferOwnership).mockImplementationOnce(async () => {
          io.onExists = (path) => {
            if (path !== join(target, "threads")) return
            io.onExists = undefined
            try {
              writeFileSync(join(side === "source" ? source : target, history), "edited")
            } catch (error) {
              if ((error as NodeJS.ErrnoException).code !== "EBUSY") throw error
              denied = true
            }
          }
        })
      })
      if (process.platform === "win32") {
        await transfer
        expect(denied).toBe(true)
        expect(registry.mappings.get(owner.id)).toBe(target)
        expect(await get(target, history)).toBe("before")
        return
      }
      await expect(transfer).rejects.toThrow("改变")
      expect(registry.mappings.has(owner.id)).toBe(false)
      expect(await get(source, history)).toBe(side === "source" ? "edited" : "before")
      expect(await get(target, history)).toBe(side === "target" ? "edited" : "before")
    },
    60_000
  )

  it.runIf(process.platform === "win32").each(["source", "target"])(
    "keeps the old route while a %s history writer remains open and releases partial locks",
    async (side) => {
      const { assertThreadTransferOwnership } = await import("./owners")
      await put(source, history, "before")
      await put(source, db, "checkpoint")
      await prepareThreadTransfer(source, [owner], target)
      const file = join(side === "source" ? source : target, history)
      let writer: number | undefined
      try {
        await expect(
          runPendingThreadTransfer(source, (message) => {
            if (!message.includes("切换")) return
            vi.mocked(assertThreadTransferOwnership).mockImplementationOnce(async () => {
              writer = openSync(file, "r+")
              // NTFS can delay change notifications until this handle closes.
              io.onExists = (name) => {
                if (name === join(target, "threads"))
                  writeSync(writer!, Buffer.from("edited"), 0, 6, 0)
              }
            })
          })
        ).rejects.toThrow("无法锁定")
        expect(registry.mappings.has(owner.id)).toBe(false)
        expect(await get(source, history)).toBe("before")
        expect(await get(target, history)).toBe("before")
        writeSync(writer!, Buffer.from("edited"), 0, 6, 0)
        expect(await readFile(file, "utf8")).toBe("edited")
        for (const root of [source, target]) {
          const checkpoint = await open(join(root, db), "r+")
          await checkpoint.close()
        }
      } finally {
        if (writer !== undefined) closeSync(writer)
      }
    },
    60_000
  )

  it.runIf(process.platform === "win32")(
    "defers routing a checkpoint while SQLite has its database open for writing",
    async () => {
      await mkdir(join(source, "threads"))
      const initial = new DatabaseSync(join(source, db))
      try {
        initial.exec("CREATE TABLE history(value TEXT); INSERT INTO history VALUES ('before')")
      } finally {
        initial.close()
      }
      await prepareThreadTransfer(source, [owner], target)
      const { assertThreadTransferOwnership } = await import("./owners")
      let writer: DatabaseSync | undefined
      try {
        await expect(
          runPendingThreadTransfer(source, (message) => {
            if (message.includes("切换")) {
              vi.mocked(assertThreadTransferOwnership).mockImplementationOnce(async () => {
                writer = new DatabaseSync(join(target, db))
              })
            }
          })
        ).rejects.toThrow("无法锁定")
        expect(registry.mappings.has(owner.id)).toBe(false)
        expect(writer!.prepare("SELECT value FROM history").get()?.value).toBe("before")
      } finally {
        writer?.close()
      }
      await runPendingThreadTransfer(source)
      expect(registry.mappings.get(owner.id)).toBe(target)
    },
    60_000
  )

  it.runIf(process.platform === "win32")(
    "holds selected checkpoint files through route publication while another session stays writable",
    async () => {
      const others = join("threads", "other.sqlite")
      for (const root of [source, target]) await put(root, others, "unselected")
      for (const name of [db, db + "-wal", history]) await put(source, name, "selected")
      await prepareThreadTransfer(source, [owner], target)
      registry.set.mockImplementationOnce((_primary, ids, destination) => {
        for (const root of [source, target]) {
          for (const name of [db, db + "-wal", history])
            expect(() => writeFileSync(join(root, name), "modified")).toThrow(/EBUSY/)
          writeFileSync(join(root, others), "updated")
        }
        for (const id of ids) registry.mappings.set(id, destination)
      })
      await runPendingThreadTransfer(source)
      expect(registry.mappings.get(owner.id)).toBe(target)
      for (const root of [source, target]) expect(await get(root, others)).toBe("updated")
      for (const name of [db, db + "-wal", history]) {
        expect(await get(target, name)).toBe("selected")
        expect(existsSync(join(source, name))).toBe(false)
        await put(target, name, "writable")
      }
    },
    60_000
  )

  it("preserves the source route when checkpoint recovery priority changes before a commit retry", async () => {
    await mkdir(join(source, "threads"))
    const older = new Date("2020-01-01")
    const newer = new Date("2021-01-01")
    for (const [name, text] of [
      [db, "current"],
      [db + ".tmp", "old"]
    ]) {
      const path = join(source, name)
      const database = new DatabaseSync(path)
      try {
        database.exec("CREATE TABLE messages(value TEXT)")
        database.prepare("INSERT INTO messages VALUES (?)").run(text)
      } finally {
        database.close()
      }
      await utimes(path, older, name === db ? newer : older)
    }
    await prepareThreadTransfer(source, [owner], target)
    registry.set.mockImplementationOnce(() => {
      throw new Error("route write failed")
    })
    await expect(runPendingThreadTransfer(source)).rejects.toThrow("route write failed")
    const temp = join(target, db + ".tmp")
    await utimes(temp, older, new Date("2022-01-01"))
    await expect(runPendingThreadTransfer(source)).rejects.toThrow("恢复候选")
    expect(registry.mappings.has(owner.id)).toBe(false)
    const original = new DatabaseSync(join(source, db), { readOnly: true })
    try {
      expect(original.prepare("SELECT value FROM messages").get()?.value).toBe("current")
    } finally {
      original.close()
    }
    await utimes(temp, older, older)
    await runPendingThreadTransfer(source)
    expect(registry.mappings.get(owner.id)).toBe(target)
    expect(await listAbandonedThreadTransfers(source)).toEqual([])
  }, 60_000)

  it.each([".tmp", ".tmp-shm", ".flush.tmp"])(
    "keeps the source checkpoint when %s changes recovery priority on the committed target",
    async (variant) => {
      await mkdir(join(source, "threads"))
      const old = new Date("2020-01-01")
      const live = new Date("2021-01-01")
      const latest = new Date("2022-01-01")
      for (const [suffix, value] of [
        ["", "current"],
        [".tmp", "stale"]
      ]) {
        const file = join(source, db + suffix)
        const database = new DatabaseSync(file)
        try {
          database.exec("CREATE TABLE messages(value TEXT)")
          database.prepare("INSERT INTO messages VALUES (?)").run(value)
        } finally {
          database.close()
        }
        await utimes(file, old, suffix ? old : live)
      }
      if (variant === ".tmp-shm") {
        await put(source, db + variant, "")
        await utimes(join(source, db + variant), old, old)
      }
      await prepareThreadTransfer(source, [owner], target)
      const path = join(target, db + variant)
      await runPendingThreadTransfer(source, (message) => {
        if (!message.includes("释放")) return
        if (variant === ".flush.tmp") copyFileSync(join(target, db + ".tmp"), path)
        utimesSync(path, latest, latest)
      })
      expect(registry.mappings.get(owner.id)).toBe(target)
      const [receipt] = await listAbandonedThreadTransfers(source)
      expect(receipt?.kind).toBe("source")
      await expect(cleanAbandonedThreadTransfer(source, receipt.id)).rejects.toThrow()
      for (const name of [db, db + ".tmp"])
        expect(await readFile(join(source, name))).toEqual(await readFile(join(target, name)))
      if (variant === ".flush.tmp") await rm(path)
      else await utimes(path, old, old)
      await cleanAbandonedThreadTransfer(source, receipt.id)
      expect(await listAbandonedThreadTransfers(source)).toEqual([])
      expect(existsSync(join(source, db))).toBe(false)
    },
    60_000
  )

  it("cancels after publish and preserves newly introduced target files", async () => {
    await put(source, history, "bytes")
    await prepareThreadTransfer(source, [owner], target)
    registry.set.mockImplementationOnce(() => {
      throw new Error("simulated failure")
    })
    await expect(runPendingThreadTransfer(source)).rejects.toThrow("simulated")
    const extra = join(dirname(history), "new")
    await put(target, extra, "external")
    await cancelPendingThreadTransfer(source)
    expect(await get(source, history)).toBe("bytes")
    expect(existsSync(join(target, history))).toBe(false)
    expect(await get(target, extra)).toBe("external")
    const [receipt] = await listAbandonedThreadTransfers(source)
    await expect(cleanAbandonedThreadTransfer(source, receipt.id)).rejects.toThrow("请归档后重试")
    await rename(join(target, extra), join(home, "archived-extra"))
    await cleanAbandonedThreadTransfer(source, receipt.id)
    expect(await listAbandonedThreadTransfers(source)).toEqual([])
  }, 60_000)

  it.each(["removed", "replaced"])(
    "keeps the original empty directory when its committed target is %s",
    async (change) => {
      const empty = join(owner.projectDirs[0], "notes", "empty")
      const published = join(target, empty)
      await mkdir(join(source, empty), { recursive: true })
      await prepareThreadTransfer(source, [owner], target)
      await runPendingThreadTransfer(source, (message) => {
        if (!message.includes("释放")) return
        if (change === "removed") rmdirSync(published)
        else {
          renameSync(published, join(home, "archived-empty"))
          mkdirSync(published)
        }
      })
      expect(registry.mappings.get(owner.id)).toBe(target)
      expect((await lstat(join(source, empty))).isDirectory()).toBe(true)
      const [receipt] = await listAbandonedThreadTransfers(source)
      expect(receipt.kind).toBe("source")
      await expect(cleanAbandonedThreadTransfer(source, receipt.id)).rejects.toThrow()
      expect((await lstat(join(source, empty))).isDirectory()).toBe(true)
    },
    60_000
  )

  it("retains the published empty directory structure when its source is gone", async () => {
    const empty = join(owner.projectDirs[0], "notes", "empty")
    await mkdir(join(source, empty), { recursive: true })
    await prepareThreadTransfer(source, [owner], target)
    registry.set.mockImplementationOnce(() => { throw new Error("before route switch") })
    await expect(runPendingThreadTransfer(source)).rejects.toThrow("before route switch")
    await rmdir(join(source, empty))
    await cancelPendingThreadTransfer(source)
    const [retained] = await listRetainedThreadCopies([target])
    expect(retained).toBeDefined()
    expect((await lstat(join(retained, empty))).isDirectory()).toBe(true)
    expect(existsSync(join(target, owner.projectDirs[0]))).toBe(false)
    expect(await listAbandonedThreadTransfers(source)).toEqual([])
    await prepareThreadTransfer(source, [owner], target)
    await runPendingThreadTransfer(source)
    expect(registry.mappings.get(owner.id)).toBe(target)
    expect((await lstat(join(retained, empty))).isDirectory()).toBe(true)
  }, 60_000)

  it("withdraws both publication links for an interrupted quarantine archive", async () => {
    const name = db + ".corrupt.35"
    await put(source, name, "quarantined checkpoint")
    await prepareThreadTransfer(source, [owner], target)
    const { transaction } = JSON.parse(await get(source, ".cmb-thread-transfer.json"))
    const stage = join(target, ".cmb-thread-stage-" + transaction)
    const staged = join(stage, "payload", name)
    const visible = join(target, name)
    io.onExists = (path) => {
      if (path === staged && existsSync(visible)) throw new Error("interrupted after link")
    }
    await expect(runPendingThreadTransfer(source)).rejects.toThrow("interrupted after link")
    io.onExists = undefined
    expect((await lstat(staged)).nlink).toBe(2)
    await cancelPendingThreadTransfer(source)
    const [retained] = await listRetainedThreadCopies([target])
    expect(await get(retained, name)).toBe("quarantined checkpoint")
    expect((await lstat(join(retained, name))).nlink).toBe(1)
    expect(existsSync(join(stage, "payload"))).toBe(false)
    expect(existsSync(visible)).toBe(false)
    expect(await listAbandonedThreadTransfers(source)).toEqual([])
  }, 60_000)

  it.each(["archived", "unlinked"])(
    "keeps the last backup when a partly published main link is %s",
    async (action) => {
      const backup = db + ".bak"
      await put(source, db, "checkpoint")
      await put(source, backup, "only backup")
      await prepareThreadTransfer(source, [owner], target)
      const { transaction } = JSON.parse(await get(source, ".cmb-thread-transfer.json"))
      const stage = join(target, ".cmb-thread-stage-" + transaction)
      const staged = join(stage, "payload", db)
      const visible = join(target, db)
      io.onExists = (path) => {
        if (path === staged && existsSync(visible)) throw new Error("interrupted after link")
      }
      await expect(runPendingThreadTransfer(source)).rejects.toThrow("interrupted after link")
      io.onExists = undefined
      expect((await lstat(staged)).nlink).toBe(2)
      if (action === "archived") await rename(visible, join(home, "archived-main.sqlite"))
      else await rm(visible)
      await rm(join(source, backup))
      await cancelPendingThreadTransfer(source)
      const [retained] = await listRetainedThreadCopies([target])
      expect(await get(retained, backup)).toBe("only backup")
      expect(await get(retained, db)).toBe("checkpoint")
      if (action === "archived") expect(await get(home, "archived-main.sqlite")).toBe("checkpoint")
      expect(existsSync(join(stage, "payload"))).toBe(false)
      expect(await listAbandonedThreadTransfers(source)).toEqual([])
    },
    60_000
  )

  it.each([history, db + "-wal"])(
    "retains the published copy when the source loses %s before withdrawal", async (lost) => {
      await put(source, lost, "only copy")
      if (lost !== history) await put(source, db, "checkpoint")
      await prepareThreadTransfer(source, [owner], target)
      registry.set.mockImplementationOnce(() => { throw new Error("before commit") })
      await expect(runPendingThreadTransfer(source)).rejects.toThrow("before commit")
      await rm(join(source, lost))
      await cancelPendingThreadTransfer(source)
      expect(hasPendingThreadTransfer(source)).toBe(false)
      const [receipt] = await listAbandonedThreadTransfers(source)
      expect(receipt.kind).toBe("destination")
      await expect(cleanAbandonedThreadTransfer(source, receipt.id)).rejects.toThrow("归档目标副本")
      expect(await get(target, lost)).toBe("only copy")
      if (lost !== history) expect(await get(target, db)).toBe("checkpoint")
      await put(source, lost, "only copy")
      await cleanAbandonedThreadTransfer(source, receipt.id)
      expect(await listAbandonedThreadTransfers(source)).toEqual([])
      expect(existsSync(join(target, lost))).toBe(false)
    }, 60_000
  )

  it.each(["intact source", "restored backup", "manually archived main"])(
    "withdraws a partly published checkpoint family with %s",
    async (recovery) => {
      const backup = db + ".bak"
      await put(source, db, "checkpoint")
      await put(source, backup, "backup")
      await prepareThreadTransfer(source, [owner], target)
      await expect(runPendingThreadTransfer(source, (message) => {
        if (!message.includes("切换")) return
        io.onExists = (path) => {
          if (path === join(target, backup)) throw new Error("publication interrupted")
        }
      })).rejects.toThrow("publication interrupted")
      io.onExists = undefined
      expect(await get(target, db)).toBe("checkpoint")
      expect(existsSync(join(target, backup))).toBe(false)
      const loseBackup = recovery !== "intact source"
      if (loseBackup) await rename(join(source, backup), join(home, "old-backup"))

      await cancelPendingThreadTransfer(source)
      if (loseBackup) {
        const [receipt] = await listAbandonedThreadTransfers(source)
        expect(await get(target, db)).toBe("checkpoint")
        expect(await get(join(target, ".cmb-thread-stage-" + receipt.id, "payload"), backup))
          .toBe("backup")
        await expect(cleanAbandonedThreadTransfer(source, receipt.id)).rejects.toThrow("归档目标副本")
        if (recovery === "restored backup") {
          await rename(join(home, "old-backup"), join(source, backup))
        } else {
          await rename(join(target, db), join(home, "archived-main.sqlite"))
        }
        await cleanAbandonedThreadTransfer(source, receipt.id)
      }
      expect(await listAbandonedThreadTransfers(source)).toEqual([])
      expect(existsSync(join(target, db))).toBe(false)
      const [retained] = await listRetainedThreadCopies([source, target])
      if (recovery === "manually archived main") {
        expect(await get(home, "archived-main.sqlite")).toBe("checkpoint")
      } else {
        expect(await get(retained, db)).toBe("checkpoint")
      }
      expect(await get(retained, backup)).toBe("backup")
      await prepareThreadTransfer(source, [owner], target)
      await runPendingThreadTransfer(source)
      expect(await get(target, db)).toBe("checkpoint")
      if (recovery !== "manually archived main") expect(await get(target, backup)).toBe("backup")
    }, 60_000
  )

  it.each([db, history])("keeps late writes to a withdrawn public handle for %s", async (name) => {
    await put(source, name, "original")
    await prepareThreadTransfer(source, [owner], target)
    registry.set.mockImplementationOnce(() => { throw new Error("before commit") })
    await expect(runPendingThreadTransfer(source)).rejects.toThrow("before commit")
    const writer = await open(join(target, name), "a")
    try {
      await cancelPendingThreadTransfer(source)
      const [retained] = await listRetainedThreadCopies([source, target])
      const pending = await listAbandonedThreadTransfers(source)
      if (name === history) expect(pending).toEqual([])
      // Windows can deny the SQLite family's directory rename while a member
      // is open. The receipt then points to the still-visible target family.
      if (pending.length) {
        expect(pending).toEqual([
          { id: expect.any(String), kind: "destination", sources: [source], target }
        ])
        expect(existsSync(join(target, name))).toBe(true)
      } else {
        expect(retained).toBeDefined()
        expect(existsSync(join(target, name))).toBe(false)
      }
      await writer.writeFile(" and late edit")
      expect(await get(pending.length ? target : retained, name)).toBe("original and late edit")
      expect(await get(source, name)).toBe("original")
    } finally {
      await writer.close()
    }
  }, 60_000)

  it("retains published files while their original library is offline", async () => {
    const library = join(home, "old-library")
    const detached = join(home, "offline")
    await mkdir(library)
    registry.libraries.add(library)
    registry.mappings.set(owner.id, library)
    await put(library, db, "checkpoint")
    await put(library, history, "history")
    await prepareThreadTransfer(source, [owner], target)
    registry.set.mockImplementationOnce(() => { throw new Error("before commit") })
    await expect(runPendingThreadTransfer(source)).rejects.toThrow("before commit")
    await rename(library, detached)
    await cancelPendingThreadTransfer(source)
    const [receipt] = await listAbandonedThreadTransfers(source)
    expect(receipt.kind).toBe("destination")
    await expect(cleanAbandonedThreadTransfer(source, receipt.id)).rejects.toThrow("归档目标副本")
    expect(await get(target, history)).toBe("history")
    expect(await get(target, db)).toBe("checkpoint")
    await rename(detached, library)
    await cleanAbandonedThreadTransfer(source, receipt.id)
    expect(await listAbandonedThreadTransfers(source)).toEqual([])
  }, 60_000)

  it("keeps the original checkpoint election if source recovery timestamps change", async () => {
    await put(source, db, "live")
    await put(source, db + ".bak", "backup")
    const backup = join(source, db + ".bak")
    const original = new Date("2020-01-01")
    await utimes(backup, original, original)
    await prepareThreadTransfer(source, [owner], target)
    registry.set.mockImplementationOnce(() => { throw new Error("before commit") })
    await expect(runPendingThreadTransfer(source)).rejects.toThrow("before commit")
    const newer = new Date("2030-01-01")
    await utimes(backup, newer, newer)
    await cancelPendingThreadTransfer(source)
    const [receipt] = await listAbandonedThreadTransfers(source)
    expect(receipt.kind).toBe("destination")
    expect(await get(target, db)).toBe("live")
    expect(await get(target, db + ".bak")).toBe("backup")
    await utimes(backup, original, original)
    await cleanAbandonedThreadTransfer(source, receipt.id)
    expect(await listAbandonedThreadTransfers(source)).toEqual([])
  }, 60_000)

  it("moves current source edits directly after a fully verified withdrawal", async () => {
    await put(source, history, "original history")
    await prepareThreadTransfer(source, [owner], target)
    registry.set.mockImplementationOnce(() => { throw new Error("before commit") })
    await expect(runPendingThreadTransfer(source)).rejects.toThrow("before commit")
    await cancelPendingThreadTransfer(source)
    expect(existsSync(join(target, history))).toBe(false)
    expect(await listAbandonedThreadTransfers(source)).toEqual([])
    await put(source, history, "updated history")
    await prepareThreadTransfer(source, [owner], target)
    await runPendingThreadTransfer(source)
    expect(await get(target, history)).toBe("updated history")
  }, 60_000)

  it.runIf(process.platform === "win32").each([history, owner.projectDirs[0]])(
    "keeps a newly added NTFS stream on published %s during cancellation",
    async (name) => {
      await put(source, history, "bytes")
      await prepareThreadTransfer(source, [owner], target)
      registry.set.mockImplementationOnce(() => { throw new Error("before commit") })
      await expect(runPendingThreadTransfer(source)).rejects.toThrow("before commit")
      const stream = join(target, name) + ":user-note"
      await writeFile(stream, "only on the target")
      await cancelPendingThreadTransfer(source)
      expect(await readFile(stream, "utf8")).toBe("only on the target")
      const [receipt] = await listAbandonedThreadTransfers(source)
      expect(receipt.kind).toBe("destination")
      await expect(cleanAbandonedThreadTransfer(source, receipt.id)).rejects.toThrow("数据流")
      expect(await get(source, history)).toBe("bytes")
    }, 60_000
  )

  it.runIf(process.platform === "win32").each([history, db])(
    "keeps a newly protected destination file %s until its ReadOnly bit is cleared", async (name) => {
      await put(source, name, "bytes")
      await prepareThreadTransfer(source, [owner], target)
      registry.set.mockImplementationOnce(() => { throw new Error("before commit") })
      await expect(runPendingThreadTransfer(source)).rejects.toThrow("before commit")
      const published = join(target, name)
      await chmod(published, 0o444)
      await cancelPendingThreadTransfer(source)
      const [receipt] = await listAbandonedThreadTransfers(source)
      expect(receipt.kind).toBe("destination")
      expect((await lstat(published)).mode & 0o200).toBe(0)
      await chmod(published, 0o600)
      await cleanAbandonedThreadTransfer(source, receipt.id)
      expect(existsSync(published)).toBe(false)
    }, 60_000
  )

  it("rechecks the identity when another disk takes the target location, then resumes when reconnected", async () => {
    await put(source, db, "data")
    await prepareThreadTransfer(source, [owner], target)
    const original = join(home, "detached")
    await rename(target, original)
    await mkdir(target)
    await expect(runPendingThreadTransfer(source)).rejects.toThrow("身份")
    expect(await get(source, db)).toBe("data")
    expect(existsSync(join(target, db))).toBe(false)
    await rmdir(target)
    await rename(original, target)
    await runPendingThreadTransfer(source)
    expect(await get(target, db)).toBe("data")
  }, 60_000)

  it.each(["start", "missing", "finish"])(
    "keeps the committed sessions available and the source-cleanup receipt when disconnected at %s",
    async (when) => {
      const oldLibrary = join(home, "oldLibrary"),
        detached = join(home, "detached")
      registry.libraries.add(oldLibrary)
      registry.mappings.set(owner.id, oldLibrary)
      await put(oldLibrary, db, "history")
      await prepareThreadTransfer(source, [owner], target)
      let disconnected = false
      const disconnect = () => {
        if (disconnected) return
        renameSync(oldLibrary, detached)
        disconnected = true
      }
      await runPendingThreadTransfer(source, (message) => {
        if (!message.includes("释放")) return
        if (when === "start") disconnect()
        if (when === "missing")
          io.onExists = (path) => {
            if (path === join(oldLibrary, "threads")) disconnect()
          }
        if (when === "finish")
          io.onRoot = (path) => {
            if (path === oldLibrary && !existsSync(join(oldLibrary, db))) disconnect()
          }
      })
      io.onRoot = undefined
      io.onExists = undefined
      expect(disconnected).toBe(true)
      expect(hasPendingThreadTransfer(source)).toBe(false)
      expect(registry.mappings.get(owner.id)).toBe(target)
      expect(await get(target, db)).toBe("history")
      const receipts = await listAbandonedThreadTransfers(source)
      expect(receipts).toEqual([
        { id: expect.any(String), kind: "source", sources: [oldLibrary], target }
      ])
      const [{ id }] = receipts
      await expect(cleanAbandonedThreadTransfer(source, id)).rejects.toThrow()
      await put(oldLibrary, db, "foreign")
      await expect(cleanAbandonedThreadTransfer(source, id)).rejects.toThrow()
      expect(await get(oldLibrary, db)).toBe("foreign")
      await rm(oldLibrary, { recursive: true })
      await rename(detached, oldLibrary)
      await cleanAbandonedThreadTransfer(source, id)
      expect(await listAbandonedThreadTransfers(source)).toEqual([])
      expect(existsSync(join(oldLibrary, db))).toBe(false)
      expect(await get(target, db)).toBe("history")
    },
    60_000
  )

  it("preserves all source members if a published backup is replaced before cleanup", async () => {
    await put(source, db, "main")
    await put(source, db + ".bak", "backup")
    await chmod(join(source, db + ".bak"), 0o444)
    await prepareThreadTransfer(source, [owner], target)
    await runPendingThreadTransfer(source, (message) => {
      if (message.includes("释放")) renameSync(join(target, db + ".bak"), join(target, "original"))
    })
    const [receipt] = await listAbandonedThreadTransfers(source)
    await put(target, db + ".bak", "backup")
    await expect(cleanAbandonedThreadTransfer(source, receipt.id)).rejects.toThrow()
    expect(await get(source, db)).toBe("main")
    expect(await get(source, db + ".bak")).toBe("backup")
    await rm(join(target, db + ".bak"))
    await rename(join(target, "original"), join(target, db + ".bak"))
    await cleanAbandonedThreadTransfer(source, receipt.id)
    expect(existsSync(join(source, db))).toBe(false)
    expect(existsSync(join(source, db + ".bak"))).toBe(false)
    expect(await get(target, db + ".bak")).toBe("backup")
  }, 60_000)

  it("keeps the old checkpoint readable when a late WAL appears before cleanup retry", async () => {
    const oldLibrary = join(home, "oldLibrary")
    registry.libraries.add(oldLibrary)
    registry.mappings.set(owner.id, oldLibrary)
    const path = join(oldLibrary, db)
    await mkdir(dirname(path), { recursive: true })
    const initial = new DatabaseSync(path)
    try {
      initial.exec("PRAGMA journal_mode=WAL; CREATE TABLE messages(id); INSERT INTO messages VALUES(1)")
    } finally {
      initial.close()
    }
    await prepareThreadTransfer(source, [owner], target)
    const detached = join(home, "detached")
    await runPendingThreadTransfer(source, (message) => {
      if (message.includes("释放")) renameSync(oldLibrary, detached)
    })
    await rename(detached, oldLibrary)
    const [receipt] = await listAbandonedThreadTransfers(source)
    await leaveLateWal(path)
    await expect(cleanAbandonedThreadTransfer(source, receipt.id)).rejects.toThrow()
    for (const [checkpoint, count] of [[path, 2], [join(target, db), 1]] as const) {
      const reader = new DatabaseSync(checkpoint, { readOnly: true })
      try {
        expect(reader.prepare("SELECT count(*) AS count FROM messages").get()?.count).toBe(count)
      } finally {
        reader.close()
      }
    }
    expect(await listAbandonedThreadTransfers(source)).toEqual([receipt])
  }, 60_000)

  it.each(["pending", "ready"] as const)(
    "keeps the receipt for a %s SQLite release after the target owner is deleted",
    async (phase) => {
      const oldLibrary = join(home, "oldLibrary")
      registry.libraries.add(oldLibrary)
      registry.mappings.set(owner.id, oldLibrary)
      await put(oldLibrary, db, "checkpoint")
      await prepareThreadTransfer(source, [owner], target)
      const detached = join(home, "detached")
      await runPendingThreadTransfer(source, (message) => {
        if (message.includes("释放")) renameSync(oldLibrary, detached)
      })
      const [receipt] = await listAbandonedThreadTransfers(source)
      await rename(detached, oldLibrary)
      const staged = sqliteFamilyReleasePaths(oldLibrary, receipt.id, db)[phase]
      await mkdir(staged)
      await rename(join(oldLibrary, db), join(staged, owner.id + ".sqlite"))
      registry.mappings.delete(owner.id)
      await expect(cleanAbandonedThreadTransfer(source, receipt.id)).rejects.toThrow("旧文件保留")
      await expect(keepTransferredSourceCopies(source, receipt.id)).rejects.toThrow("旧文件保留")
      expect(await listAbandonedThreadTransfers(source)).toEqual([receipt])
      expect(await get(staged, owner.id + ".sqlite")).toBe("checkpoint")
      await rename(staged, join(home, "archived"))
      await cleanAbandonedThreadTransfer(source, receipt.id)
      expect(await listAbandonedThreadTransfers(source)).toEqual([])
    },
    60_000
  )

  it.each(["archive", "retain"])(
    "closes committed receipts after the destination owner is deleted (%s)",
    async (action) => {
      const oldLibrary = join(home, "oldLibrary")
      await mkdir(oldLibrary)
      registry.libraries.add(oldLibrary)
      registry.mappings.set(owner.id, oldLibrary)
      await put(oldLibrary, db, "original")
      await prepareThreadTransfer(source, [owner], target)
      const detached = oldLibrary + "-detached"
      await runPendingThreadTransfer(source)
      // Create a real second transfer for which source cleanup loses the volume just after commit.
      await put(target, db, "second")
      await prepareThreadTransfer(source, [owner], oldLibrary)
      await runPendingThreadTransfer(source, (message) => {
        if (message.includes("释放")) renameSync(target, detached)
      })
      const [receipt] = await listAbandonedThreadTransfers(source)
      expect(receipt.kind).toBe("source")
      registry.mappings.delete(owner.id)
      await rename(detached, target)
      await expect(cleanAbandonedThreadTransfer(source, receipt.id)).rejects.toThrow("旧文件保留")
      if (action === "archive") {
        await rename(join(target, db), join(target, "archived-checkpoint"))
        await cleanAbandonedThreadTransfer(source, receipt.id)
      } else {
        await keepTransferredSourceCopies(source, receipt.id)
        expect(await get(target, db)).toBe("second")
      }
      expect(await listAbandonedThreadTransfers(source)).toEqual([])
    },
    60000
  )

  it("can withdraw a published but uncommitted move while offline, and retries its cleanup on reconnect", async () => {
    await put(source, db, "data")
    await prepareThreadTransfer(source, [owner], target)
    registry.set.mockImplementationOnce(() => {
      throw new Error("before commit")
    })
    await expect(runPendingThreadTransfer(source)).rejects.toThrow("before commit")
    const other = join(home, "detached")
    await rename(target, other)
    await cancelPendingThreadTransfer(source)
    expect(hasPendingThreadTransfer(source)).toBe(false)
    expect(await get(source, db)).toBe("data")
    await put(source, db, "change after cancel")
    await rename(other, target)
    expect((await previewThreadTransfer(source, [owner], target)).bytes).toBe(19)
    await prepareThreadTransfer(source, [owner], target)
    await expect(runPendingThreadTransfer(source)).rejects.toThrow("归档目标副本")
    expect(await get(target, db)).toBe("data")
    await rename(join(target, db), join(home, "archived.sqlite"))
    await runPendingThreadTransfer(source)
    expect(await get(target, db)).toBe("change after cancel")
  }, 60_000)

  it("retains a cancelled destination checkpoint together with its later WAL", async () => {
    const retried = { id: "retried-session", projectDirs: [] }
    const retriedDb = join("threads", retried.id + ".sqlite")
    await put(source, retriedDb, "original checkpoint")
    await mkdir(dirname(join(source, db)), { recursive: true })
    const initial = new DatabaseSync(join(source, db))
    try {
      initial.exec("PRAGMA journal_mode=WAL; CREATE TABLE messages(id); INSERT INTO messages VALUES(1)")
    } finally {
      initial.close()
    }
    await prepareThreadTransfer(source, [owner, retried], target)
    registry.set.mockImplementationOnce(() => { throw new Error("before commit") })
    await expect(runPendingThreadTransfer(source)).rejects.toThrow("before commit")
    const detached = join(home, "detached")
    await rename(target, detached)
    await cancelPendingThreadTransfer(source)
    const [receipt] = await listAbandonedThreadTransfers(source)
    await rename(detached, target)
    const path = join(target, db)
    await leaveLateWal(path)
    await expect(cleanAbandonedThreadTransfer(source, receipt.id)).rejects.toThrow()
    expect(await listAbandonedThreadTransfers(source)).toEqual([receipt])
    const unrelated = { id: "other-session", projectDirs: [] }
    const otherDb = join("threads", unrelated.id + ".sqlite")
    await put(source, otherDb, "other checkpoint")
    await prepareThreadTransfer(source, [unrelated], target)
    await runPendingThreadTransfer(source)
    expect(await get(target, otherDb)).toBe("other checkpoint")
    expect(registry.mappings.get(unrelated.id)).toBe(target)
    expect(await listAbandonedThreadTransfers(source)).toEqual([receipt])
    // Earlier explicit cleanup already verified and released this owner's old
    // checkpoint before reaching the other owner's changed WAL.
    expect(existsSync(join(target, retriedDb))).toBe(false)
    await put(source, retriedDb, "after cancellation")
    await prepareThreadTransfer(source, [retried], target)
    await runPendingThreadTransfer(source)
    expect(await get(target, retriedDb)).toBe("after cancellation")
    await expect(cleanAbandonedThreadTransfer(source, receipt.id)).rejects.toThrow()
    expect(await listAbandonedThreadTransfers(source)).toEqual([receipt])
    const reopened = new DatabaseSync(path, { readOnly: true })
    try {
      expect(reopened.prepare("SELECT count(*) AS count FROM messages").get()?.count).toBe(2)
    } finally {
      reopened.close()
    }
    for (const suffix of ["", "-wal", "-shm"]) {
      if (existsSync(path + suffix)) await rename(path + suffix, join(home, "archived.sqlite" + suffix))
    }
    await cleanAbandonedThreadTransfer(source, receipt.id)
    expect(await listAbandonedThreadTransfers(source)).toEqual([])
    expect(await get(target, retriedDb)).toBe("after cancellation")
  }, 60_000)

  it("rejects simultaneous preparations, and honours cancellation before publishing", async () => {
    await put(source, db, "data")
    const results = await Promise.allSettled([
      prepareThreadTransfer(source, [owner], target),
      prepareThreadTransfer(source, [owner], target)
    ])
    expect(results.filter((r) => r.status === "fulfilled")).toHaveLength(1)
    await expect(runPendingThreadTransfer(source, undefined, AbortSignal.abort())).rejects.toThrow()
    await cancelPendingThreadTransfer(source)
    expect(await get(source, db)).toBe("data")
    expect(existsSync(join(target, db))).toBe(false)
  })

  it("refuses aliases and target-only sqlite variants without changing sources or accepting other libraries", async () => {
    const outside = join(home, "unrelated-" + randomUUID())
    await mkdir(outside)
    await put(outside, "example.txt", "keep")
    await mkdir(dirname(join(source, owner.projectDirs[0])), { recursive: true })
    await symlink(
      outside,
      join(source, owner.projectDirs[0]),
      process.platform === "win32" ? "junction" : "dir"
    )
    await expect(previewThreadTransfer(source, [owner], target)).rejects.toThrow("链接")
    await expect(previewThreadTransfer(source, [owner], outside)).rejects.toThrow("未登记")
    await put(target, db + ".bak", "other")
    await expect(prepareThreadTransfer(source, [owner], target)).rejects.toThrow("已存在")
    expect(await get(outside, "example.txt")).toBe("keep")
    expect(hasPendingThreadTransfer(source)).toBe(false)
  })
})
