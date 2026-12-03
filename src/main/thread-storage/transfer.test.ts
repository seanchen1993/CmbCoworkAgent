import { randomUUID } from "node:crypto"
import { existsSync, renameSync } from "node:fs"
import {
  chmod,
  link,
  lstat,
  mkdir,
  mkdtemp,
  readFile,
  realpath,
  rename,
  rm,
  rmdir,
  symlink,
  writeFile
} from "node:fs/promises"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import {
  cancelPendingThreadTransfer,
  keepTransferredSourceCopies,
  cleanAbandonedThreadTransfer,
  listAbandonedThreadTransfers,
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

vi.mock("./owners", () => ({ assertThreadTransferOwnership: () => undefined }))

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
  }, 60_000)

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
            if (path === join(oldLibrary, db)) disconnect()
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
      registry.set.mockImplementationOnce((_p, ids, dest) => {
        for (const id of ids) registry.mappings.set(id, dest)
        renameSync(target, detached)
      })
      await runPendingThreadTransfer(source)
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
    await runPendingThreadTransfer(source)
    expect(await get(target, db)).toBe("change after cancel")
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
