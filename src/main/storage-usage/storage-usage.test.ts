import {
  chmod,
  link,
  mkdir,
  mkdtemp,
  readFile,
  realpath,
  rename,
  rm,
  symlink,
  utimes,
  writeFile
} from "node:fs/promises"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import { afterEach, beforeEach, describe, expect, it } from "vitest"
import { applyGitArchiveCleanup, previewGitArchiveCleanup, scanStorageUsage } from "./index"
import { withGitArchiveLock } from "./git-archive-lock"

const BUCKET = "b".repeat(40)
const SNAPSHOT = "1700000000000-12-cafebeef"
const OLD = new Date(Date.now() - 50 * 86_400_000)
let temp: string
let root: string

async function file(path: string, value: string): Promise<void> {
  await mkdir(dirname(path), { recursive: true })
  await writeFile(path, value)
}

async function snapshot(state: string, id = SNAPSHOT): Promise<string> {
  const path = join(root, "git-hooks", "events", BUCKET, state, id)
  const meta = join(path, "meta.json")
  const blob = join(path, "files", "0000.blob")
  await file(meta, "{}")
  await file(blob, "abcd")
  for (const item of [meta, blob, dirname(blob), path]) await utimes(item, OLD, OLD)
  return path
}

beforeEach(async () => {
  temp = await realpath(await mkdtemp(join(tmpdir(), "cmb-storage-usage-")))
  root = join(temp, "data")
  await mkdir(root)
})

afterEach(async () => {
  await rm(temp, { recursive: true, force: true })
})

describe("storage usage", () => {
  it("accounts per path and per inode, groups checkpoint families, and isolates external traces", async () => {
    await file(join(root, "threads", "chat-id.sqlite"), "123")
    await file(join(root, "threads", "chat-id__worker__1.sqlite.bak"), "45")
    await file(join(root, "threads", "chat-id.sqlite.corrupt.123"), "6")
    await file(join(root, "projects", "workspace", "chat-id", "notes.txt"), "12345")
    await file(join(root, "traces", "chat-id", "trace.jsonl"), "12")
    await file(join(root, "unknown.dat"), "1234")
    await link(join(root, "unknown.dat"), join(root, "copy.dat"))
    const external = join(temp, "external")
    await file(join(external, "a.jsonl"), "outside")
    await symlink(external, join(root, "linked"), "junction")
    const report = await scanStorageUsage(root, { traceRoot: external })
    expect(report.logicalBytes).toBe(21)
    expect(report.uniqueBytes).toBe(17)
    expect(report.skippedEntries).toBe(1)
    expect(report.threads).toEqual([{ threadId: "chat-id", bytes: 13 }])
    expect(report.externalTraces).toEqual({ path: external, bytes: 7, skippedEntries: 0 })
    expect(report.freeBytes).toBeGreaterThan(0)
  })

  it("counts ready backlog independently and does not descend into junctions", async () => {
    await snapshot("ready")
    await snapshot("pending")
    await snapshot("processed")
    const report = await scanStorageUsage(root)
    expect(report.ready.count).toBe(1)
    expect(report.ready.oldestAt).toBeCloseTo(OLD.getTime(), -1)
    expect(report.categories).toEqual([{ key: "git-hooks", bytes: 18 }])
    await expect(scanStorageUsage(root, { signal: AbortSignal.abort() })).rejects.toThrow()
  })

  it("keeps the event loop responsive during a multi-directory scan and supports cancellation", async () => {
    const groups = 16
    const perGroup = 128
    for (let group = 0; group < groups; group++) {
      const dir = join(root, "traces", "thread-" + group)
      await mkdir(dir, { recursive: true })
      await Promise.all(
        Array.from({ length: perGroup }, (_, i) => writeFile(join(dir, i + ".jsonl"), "x"))
      )
    }
    let ticks = 0
    const started = performance.now()
    const pulse = setInterval(() => {
      ticks++
    }, 1)
    try {
      const report = await scanStorageUsage(root)
      expect(report.logicalBytes).toBe(groups * perGroup)
      expect(report.threads).toHaveLength(groups)
      expect(ticks).toBeGreaterThan(0)
      console.info(
        `[storage-usage] ${groups * perGroup} files, ${Math.round(performance.now() - started)} ms, ${ticks} event-loop ticks`
      )
    } finally {
      clearInterval(pulse)
    }
    const controller = new AbortController()
    const scan = scanStorageUsage(root, { signal: controller.signal })
    setTimeout(() => controller.abort(), 0)
    await expect(scan).rejects.toThrow()
  }, 30_000)
})

describe("Git terminal archive cleanup", () => {
  it.runIf(process.platform === "win32")(
    "retains an archive marked ReadOnly after preview",
    async () => {
      const path = await snapshot("skipped")
      const preview = await previewGitArchiveCleanup(root)
      const blob = join(path, "files", "0000.blob")
      await chmod(blob, 0o444)
      expect(await applyGitArchiveCleanup(root, preview.token)).toMatchObject({
        removedCount: 0,
        skippedCount: 1
      })
      expect(await previewGitArchiveCleanup(root)).toMatchObject({ eligibleCount: 0 })
      expect(await readFile(blob, "utf8")).toBe("abcd")
    }
  )

  it("removes only previewed old terminal snapshots and preserves ledgers and active queues", async () => {
    const old = await snapshot("skipped")
    const ready = await snapshot("ready")
    const pending = await snapshot("pending")
    const push = await snapshot("push-intents")
    const ignored = await snapshot("skipped", "unknown-format")
    const recent = await snapshot("processed")
    await utimes(join(recent, "files", "0000.blob"), new Date(), new Date())
    const ledger = join(root, "git-hooks", "events", BUCKET, "processed-commits.json")
    await writeFile(ledger, "ledger")
    const preview = await previewGitArchiveCleanup(root)
    expect(preview).toMatchObject({ eligibleCount: 1, eligibleBytes: 6, skippedEntries: 1 })
    const fresh = await snapshot("processed", "1700000001000-12-cafebeef")
    const result = await applyGitArchiveCleanup(root, preview.token)
    expect(result).toMatchObject({
      removedCount: 1,
      removedBytes: 6,
      skippedCount: 0,
      failedCount: 0
    })
    await expect(readFile(join(old, "meta.json"))).rejects.toMatchObject({ code: "ENOENT" })
    for (const item of [ready, pending, push, recent, fresh, ignored]) {
      expect(await readFile(join(item, "meta.json"), "utf8")).toBe("{}")
    }
    expect(await readFile(ledger, "utf8")).toBe("ledger")
    await expect(applyGitArchiveCleanup(root, preview.token)).rejects.toThrow("预览")
  })

  it("does not act on files changed while the archive consumer holds the shared lock", async () => {
    const old = await snapshot("processed")
    const preview = await previewGitArchiveCleanup(root)
    let signal!: () => void
    const held = new Promise<void>((resolve) => {
      signal = resolve
    })
    let release!: () => void
    const wait = new Promise<void>((resolve) => {
      release = resolve
    })
    const writer = withGitArchiveLock(dirname(old), async () => {
      signal()
      await wait
      await writeFile(join(old, "meta.json"), '{"new":true}')
    })
    await held
    const clean = applyGitArchiveCleanup(root, preview.token)
    release()
    await writer
    expect(await clean).toMatchObject({ removedCount: 0, skippedCount: 1 })
    expect(await readFile(join(old, "files", "0000.blob"), "utf8")).toBe("abcd")
  })

  it("rejects wrong roots, replaced archive directories, extra files, and link targets", async () => {
    const path = await snapshot("skipped")
    const preview = await previewGitArchiveCleanup(root)
    await expect(applyGitArchiveCleanup(temp, preview.token)).rejects.toThrow("预览")
    const outside = join(temp, "outside")
    await rename(path, outside)
    await symlink(outside, path, "junction")
    expect(await applyGitArchiveCleanup(root, preview.token)).toMatchObject({
      removedCount: 0,
      skippedCount: 1
    })
    expect(await readFile(join(outside, "files", "0000.blob"), "utf8")).toBe("abcd")
    const alien = await snapshot("processed")
    await file(join(alien, "private.txt"), "keep")
    await utimes(alien, OLD, OLD)
    expect(await previewGitArchiveCleanup(root)).toMatchObject({
      eligibleCount: 0,
      skippedEntries: 2
    })
  })
})
