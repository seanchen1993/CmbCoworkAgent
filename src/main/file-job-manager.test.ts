import { describe, expect, it, vi } from "vitest"
import { MAX_ATTACHMENT_TOTAL_BYTES } from "../shared/file-attachment"
import { FileJobManager, validateFileJobBudget, type PreparedFileJob } from "./file-job-manager"

const empty = { count: 0, bytes: 0, images: 0, chars: 0 }
const file = { filename: "report.txt", filePath: "", content: "author", size: 6, truncated: false, mimeType: "text/plain" }
function task(id: string, attempt = 1): PreparedFileJob {
  return { item: { attachmentId: id, attempt, source: { kind: "bytes", filename: "report.txt", size: 6 } },
    size: 6, handoffScope: "current", assertCurrent: vi.fn(), run: vi.fn(async () => file), rollback: vi.fn(async () => undefined) }
}

describe("main process draft file jobs", () => {
  it("bounds active bytes across drafts, including cancellation and subsequent release", async () => {
    const manager = new FileJobManager(4)
    const large = (id: string) => ({ ...task(id), size: 50 * 1024 * 1024 })
    const [a, b] = manager.reserve(1, "left", [large("a"), large("b")], empty)
    const [c] = manager.reserve(2, "right", [large("c")], empty)
    await Promise.all([manager.activate(1, a), manager.activate(1, b)])
    const granted = manager.activate(2, c)
    await expect(manager.run(2, c)).rejects.toThrow("许可")
    await manager.cancel(1, a)
    await granted
    await manager.run(2, c)
    await manager.accept(2, c)
    await manager.cancel(1, b)
  })

  it("sizes new excerpts from current model headroom and rolls back a late excess", async () => {
    const manager = new FileJobManager()
    const first = task("a"), second = task("b")
    first.textBudget = second.textBudget = vi.fn(() => 50_000)
    const [a] = manager.reserve(1, "draft", [first], { ...empty, chars: 49_994 })
    const [b] = manager.reserve(1, "draft", [second], empty)
    await Promise.all([manager.activate(1, a), manager.activate(1, b)])
    await manager.run(1, a)
    expect(first.run).toHaveBeenCalledWith(undefined, 6, expect.anything(), a.token, expect.any(Function))
    await expect(manager.run(1, b)).rejects.toThrow("上下文")
    expect(second.rollback).toHaveBeenCalledWith(file)
    await manager.accept(1, a)
  })

  it("shares the model excerpt budget across documents and returns unused shares", async () => {
    const manager = new FileJobManager()
    const docs = [task("a"), task("b"), task("photo")]
    docs.forEach(item => { item.textBudget = images => 46_713 - images * 4096 })
    docs[2].imageOnly = true
    const [a, b, photo] = manager.reserve(1, "draft", docs, empty)
    for (const ticket of [a, b]) {
      await manager.activate(1, ticket)
      await manager.run(1, ticket)
      await manager.accept(1, ticket)
    }
    expect(docs[0].run).toHaveBeenCalledWith(undefined, 21_308, expect.anything(), a.token, expect.any(Function))
    expect(docs[1].run).toHaveBeenCalledWith(undefined, 42_611, expect.anything(), b.token, expect.any(Function))
    await manager.cancel(1, photo)
  })

  it("reserves a whole batch and concurrent batches before any read", async () => {
    const manager = new FileJobManager(1)
    const first = task("one"), next = task("two")
    expect(() => manager.reserve(1, "draft", [first, next], { ...empty, bytes: MAX_ATTACHMENT_TOTAL_BYTES - 6 })).toThrow()
    const [ticket] = manager.reserve(1, "draft", [first], { ...empty, bytes: MAX_ATTACHMENT_TOTAL_BYTES - 6 })
    expect(() => manager.reserve(1, "draft", [next], empty)).toThrow()
    expect(first.run).not.toHaveBeenCalled()
    expect(next.run).not.toHaveBeenCalled()
    await manager.cancel(1, ticket)
    expect(manager.reserve(1, "draft", [next], empty)).toHaveLength(1)
  })

  it("leaves earlier legacy reservations usable when a later legacy reserve is rejected", async () => {
    const manager = new FileJobManager()
    const [a] = manager.reserve(1, "draft", [task("a")], empty)
    expect(() => manager.reserve(1, "draft", [task("b")], { ...empty, count: 256, chars: 24_000 })).toThrow()
    await manager.activate(1, a)
    await expect(manager.run(1, a)).resolves.toEqual(file)
    await manager.accept(1, a)
  })

  it("releases a removed handoff for both new and previously reserved reads", async () => {
    const manager = new FileJobManager()
    const snapshot = { ...empty, jobIds: [] }
    const textTask = (id: string, length: number): PreparedFileJob => ({
      ...task(id), run: async (_bytes, maxLength) => ({
        ...file, content: "x".repeat(Math.min(maxLength, length)), truncated: length > maxLength
      })
    })
    const [a, b] = manager.reserve(1, "draft", [textTask("a", 95_999), textTask("b", 25)], snapshot)
    await manager.activate(1, a)
    await manager.run(1, a)
    await manager.accept(1, a)
    const [c] = manager.reserve(1, "draft", [textTask("c", 25)], snapshot)
    await manager.activate(1, c)
    await expect(manager.run(1, c)).resolves.toMatchObject({ content: "x".repeat(25), truncated: false })
    await manager.accept(1, c)

    // The UI first adds 95,999 chars outside the manager, then deletes them while B is pending.
    const [d] = manager.reserve(1, "draft", [task("d")], { ...snapshot, count: 1, chars: 95_999 })
    await manager.activate(1, b)
    await expect(manager.run(1, b, undefined, undefined, snapshot)).resolves.toMatchObject({
      content: "x".repeat(25), truncated: false
    })
    await manager.accept(1, b)
    await manager.cancel(1, d)
  })

  it("charges other draft contents and deduplicates only a published live ready job", async () => {
    const manager = new FileJobManager()
    const a = task("a"), b = task("b")
    a.run = async () => ({ ...file, previewImageBytes: [8], embeddedImageCount: 1 })
    const [first, second] = manager.reserve(1, "draft", [a, b], empty)
    await manager.activate(1, first)
    await manager.run(1, first)
    const full = { count: 255, bytes: MAX_ATTACHMENT_TOTAL_BYTES - 6, chars: 95_994,
      images: 1, imageBytes: 24 * 1024 * 1024, jobIds: ["a"] }
    await manager.activate(1, second)
    // The UI already counts the first result plus 254 unrelated files. B fits exactly.
    await expect(manager.run(1, second, undefined, undefined, full)).resolves.toEqual(file)
    await manager.accept(1, second)
    const unpublished = { ...full, jobIds: ["unrelated"] }
    expect(() => manager.reserve(1, "draft", [task("third")], unpublished)).toThrow()
    await manager.cancel(1, first)
  })

  it("retains unpublished host reservations even when their identifiers appear in a snapshot", () => {
    const manager = new FileJobManager()
    manager.reserve(1, "draft", [task("unready")], empty)
    expect(() => manager.reserve(1, "draft", [task("extra")], { ...empty, count: 255, jobIds: ["unready"] })).toThrow()
    for (const jobIds of [["x", "x"], [""], [null], ["missing-count"]]) {
      expect(() => validateFileJobBudget({ ...empty, count: jobIds[0] === "missing-count" ? 0 : 2,
        jobIds: jobIds as string[] })).toThrow("标识")
    }
  })

  it("denies another window and attempt, and cancellation dequeues only that ticket", async () => {
    const manager = new FileJobManager(1)
    const [first, skipped, last] = manager.reserve(1, "draft", [task("1"), task("2"), task("3")], empty)
    expect(() => manager.activate(2, first)).toThrow()
    await expect(manager.run(1, { ...first, attempt: 2 })).rejects.toThrow()
    await manager.activate(1, first)
    const waiting = expect(manager.activate(1, skipped)).rejects.toThrow("取消")
    const released = manager.activate(1, last)
    await manager.cancel(1, skipped)
    await waiting
    await expect(manager.run(1, last)).rejects.toThrow("许可")
    await manager.run(1, first)
    await released
    await manager.run(1, last)
    await manager.accept(1, last)
    await manager.accept(1, first)
  })

  it("rolls back a late write while keeping its concurrency slot until cleanup", async () => {
    const manager = new FileJobManager(1)
    const slow = task("old"), quick = task("new")
    let finish!: () => void
    slow.run = async () => { await new Promise<void>(resolve => { finish = resolve }); return file }
    const [prior, next] = manager.reserve(1, "draft", [slow, quick], empty)
    await manager.activate(1, prior)
    const abandoned = expect(manager.run(1, prior)).rejects.toThrow("取消")
    const waiting = manager.activate(1, next)
    await manager.cancel(1, prior)
    await expect(manager.run(1, next)).rejects.toThrow("许可")
    const retry = task("old", 2)
    const replacing = manager.waitForCancelled("draft", [retry.item])
      .then(() => manager.reserve(1, "draft", [retry], empty))
    finish()
    await abandoned
    const [replacement] = await replacing
    expect(replacement.attempt).toBe(2)
    await manager.cancel(1, replacement)
    expect(slow.rollback).toHaveBeenCalledWith(file)
    await waiting
    await manager.run(1, next)
    await manager.accept(1, next)
    expect(quick.rollback).not.toHaveBeenCalled()
  })

  it("rejects a stale scope on handoff and rolls back each unclaimed artifact on window destruction", async () => {
    const manager = new FileJobManager()
    let allowed = true
    const first = task("a"), second = task("b")
    first.assertCurrent = () => { if (!allowed) throw new Error("workspace changed") }
    const [a, b] = manager.reserve(5, "draft", [first, second], empty)
    await Promise.all([manager.activate(5, a), manager.activate(5, b)])
    await Promise.all([manager.run(5, a), manager.run(5, b)])
    allowed = false
    await expect(manager.accept(5, a)).rejects.toThrow("workspace changed")
    await manager.sweep(5)
    expect(first.rollback).toHaveBeenCalledTimes(1)
    expect(second.rollback).toHaveBeenCalledTimes(1)
  })

  it("holds ready results beyond 65 seconds and transfers only a complete current draft batch", async () => {
    const manager = new FileJobManager()
    const first = task("first"), other = task("other"), external = task("external")
    const [a, b] = manager.reserve(1, "draft", [first, other], empty)
    const [c] = manager.reserve(1, "another", [external], empty)
    for (const ticket of [a, c]) {
      await manager.activate(1, ticket)
      await manager.run(1, ticket)
    }
    await manager.sweep(undefined, Date.now() + 65_000)
    await expect(manager.acceptJobs(1, [a, b])).rejects.toThrow("尚未就绪")
    await expect(manager.acceptJobs(2, [a, c])).rejects.toThrow("失效")
    await expect(manager.acceptJobs(1, [a, c])).rejects.toThrow("同一草稿")
    await expect(manager.acceptJobs(1, [a, a])).rejects.toThrow("重复")
    await manager.activate(1, b)
    await manager.run(1, b)
    await manager.acceptJobs(1, [a, b])
    expect(first.run).toHaveBeenCalledTimes(1)
    expect(other.run).toHaveBeenCalledTimes(1)
    external.assertCurrent = () => { throw new Error("revoked") }
    await manager.sweep()
    expect(external.rollback).toHaveBeenCalledTimes(1)
    expect(first.rollback).not.toHaveBeenCalled()
  })

  it("settles normalized pixels and text against other concurrently completed files", async () => {
    const manager = new FileJobManager()
    const first = task("a"), other = task("b")
    const [a, b] = manager.reserve(1, "draft", [first, other], { ...empty, chars: 95_993 })
    await Promise.all([manager.activate(1, a), manager.activate(1, b)])
    await manager.run(1, b)
    await manager.accept(1, b)
    await expect(manager.run(1, a)).rejects.toThrow("额度")
    expect(first.rollback).toHaveBeenCalledTimes(1)
    const image = task("photo")
    image.run = async () => ({ ...file, previewImageBytes: [8] })
    const [ticket] = manager.reserve(1, "draft", [image], { ...empty, imageBytes: 24 * 1024 * 1024 - 7 })
    await manager.activate(1, ticket)
    await expect(manager.run(1, ticket)).rejects.toThrow("24 MiB")
    expect(image.rollback).toHaveBeenCalledTimes(1)
  })
})
