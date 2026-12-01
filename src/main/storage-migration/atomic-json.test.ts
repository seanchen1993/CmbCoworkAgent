import { randomUUID } from "node:crypto"
import {
  mkdir,
  mkdtemp,
  open,
  readFile,
  readdir,
  realpath,
  rename,
  rm,
  writeFile
} from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { setTimeout as delay } from "node:timers/promises"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { finishStorageGitBarrier } from "../storage-git-barrier"
import { directoryIdentity, writeJsonAtomic } from "./filesystem"
import { runPendingStorageMigration } from "./index"

const storage = vi.hoisted(() => ({ control: "", source: "" }))
vi.mock("../storage-management/location", () => ({
  getStorageControlDir: () => storage.control,
  getStorageLocation: () => ({ root: storage.source, generation: 1, datasetId: "fixture" })
}))
vi.mock("../storage-git-barrier", () => ({ finishStorageGitBarrier: vi.fn() }))
vi.mock("electron", () => ({ app: {} }))
vi.mock("node:fs/promises", async (load) => {
  const fs = await load<typeof import("node:fs/promises")>()
  return { ...fs, rename: vi.fn(fs.rename), rm: vi.fn(fs.rm) }
})
vi.mock("node:timers/promises", async (load) => {
  const timers = await load<typeof import("node:timers/promises")>()
  return { ...timers, setTimeout: vi.fn() }
})

it("removes a fully written temporary JSON file when syncing it fails", async () => {
  const dir = await mkdtemp(join(tmpdir(), "storage-atomic-"))
  const path = join(dir, "receipt.json")
  try {
    await writeFile(path, "original")
    const original = await open(path, "r")
    const prototype = Object.getPrototypeOf(original) as typeof original
    await original.close()
    const failure = Object.assign(new Error("disk full during sync"), { code: "ENOSPC" })
    const sync = vi.spyOn(prototype, "sync").mockRejectedValueOnce(failure)
    try {
      await expect(writeJsonAtomic(path, { body: "x".repeat(64000) })).rejects.toBe(failure)
    } finally {
      sync.mockRestore()
    }
    expect(await readdir(dir)).toEqual(["receipt.json"])
    expect(await readFile(path, "utf8")).toBe("original")
    await writeJsonAtomic(path, { ok: true })
    expect(JSON.parse(await readFile(path, "utf8"))).toEqual({ ok: true })
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

describe("migration journal publication", () => {
  let root: string
  let journal: string
  let original: string
  const platform = process.platform
  const locked = () =>
    Object.assign(new Error("locked journal"), {
      code: "EPERM",
      syscall: "rename",
      dest: journal
    })

  beforeEach(async () => {
    vi.clearAllMocks()
    root = await realpath(await mkdtemp(join(tmpdir(), "locked-journal-")))
    storage.control = join(root, "control")
    storage.source = join(root, "source")
    await Promise.all([mkdir(storage.control), mkdir(storage.source)])
    journal = join(storage.control, "migration.json")
    original = JSON.stringify({
      version: 1,
      id: randomUUID(),
      datasetId: "fixture",
      generation: 1,
      phase: "cancelling",
      source: storage.source,
      sourceId: await directoryIdentity(storage.source),
      target: join(root, "CmbCoworkAgentData"),
      parentId: await directoryIdentity(root),
      stageId: "removed"
    })
    await writeFile(journal, original)
    Object.defineProperty(process, "platform", { value: "win32" })
  })

  afterEach(async () => {
    Object.defineProperty(process, "platform", { value: platform })
    vi.resetAllMocks()
    await rm(root, { recursive: true, force: true })
  })

  it("retains the old journal until the same completed temporary file can replace it", async () => {
    vi.mocked(rename).mockRejectedValueOnce(locked())
    vi.mocked(delay).mockImplementationOnce(async () => {
      expect(await readFile(journal, "utf8")).toBe(original)
      const [temp] = vi.mocked(rename).mock.calls[0]
      expect(JSON.parse(await readFile(String(temp), "utf8")).phase).toBe("cancelled")
    })
    await runPendingStorageMigration()
    expect(vi.mocked(rename).mock.calls[1]).toEqual(vi.mocked(rename).mock.calls[0])
    expect(JSON.parse(await readFile(journal, "utf8")).phase).toBe("cancelled")
    expect(await readdir(storage.control)).toEqual(["migration.json"])
  })

  it("keeps the prior journal and original rename error if the lock and cleanup both persist", async () => {
    const error = locked()
    vi.mocked(rename).mockRejectedValue(error)
    const fs = await vi.importActual<typeof import("node:fs/promises")>("node:fs/promises")
    vi.mocked(rm).mockImplementation((path, options) => {
      if (String(path).endsWith(".tmp")) return Promise.reject(new Error("cleanup also locked"))
      return fs.rm(path, options)
    })
    await expect(runPendingStorageMigration()).rejects.toBe(error)
    expect(await readFile(journal, "utf8")).toBe(original)
    const temps = vi.mocked(rename).mock.calls.map(([temp]) => temp)
    expect(temps.length).toBeGreaterThan(1)
    expect(new Set(temps).size).toBe(1)
  })

  it("keeps the migration error when its diagnostic also cannot be saved", async () => {
    const error = new Error("failed to restore the source")
    vi.mocked(finishStorageGitBarrier).mockRejectedValueOnce(error)
    vi.mocked(rename).mockRejectedValue(locked())
    await expect(runPendingStorageMigration()).rejects.toBe(error)
    expect(await readFile(journal, "utf8")).toBe(original)
    expect(rename).toHaveBeenCalled()
  })
})
