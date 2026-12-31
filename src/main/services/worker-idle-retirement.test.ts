import { EventEmitter } from "node:events"
import type { Worker } from "node:worker_threads"
import { afterEach, describe, expect, it, vi } from "vitest"
import { ThreadMetadataHydrationClient } from "../thread-metadata-hydration/client"
import { WorkerIdleRetirement } from "./worker-idle-retirement"
import { BrowserProfileImportWorkerClient } from "../browser/chrome/browser-profile-import-worker-client"

afterEach(() => vi.useRealTimers())

describe("idle worker lifecycle", () => {
  it("retains busy or recently active workers and serializes replacement with termination", async () => {
    vi.useFakeTimers()
    const idle = new WorkerIdleRetirement()
    const exited = Promise.withResolvers<number>()
    const first = Object.assign(new EventEmitter(), { terminate: vi.fn(() => exited.promise) })
    let busy = true
    idle.watch(first as unknown as Worker, () => !busy, 100)
    await vi.advanceTimersByTimeAsync(120)
    expect(first.terminate).not.toHaveBeenCalled()
    busy = false
    first.emit("message", {})
    await vi.advanceTimersByTimeAsync(99)
    expect(first.terminate).not.toHaveBeenCalled()
    await vi.advanceTimersByTimeAsync(1)
    expect(first.terminate).toHaveBeenCalledOnce()
    const create = vi.fn(async () => new EventEmitter() as unknown as Worker)
    const opening = idle.open(create)
    expect(create).not.toHaveBeenCalled()
    exited.resolve(0)
    await opening
    expect(create).toHaveBeenCalledOnce()
  })

  it("cancels a queued replacement when the client closes during retirement", async () => {
    vi.useFakeTimers()
    const idle = new WorkerIdleRetirement()
    const exited = Promise.withResolvers<number>()
    const worker = Object.assign(new EventEmitter(), { terminate: () => exited.promise })
    idle.watch(worker as unknown as Worker, () => true, 10)
    await vi.advanceTimersByTimeAsync(10)
    const factory = vi.fn(async () => worker as unknown as Worker)
    const rejected = expect(idle.open(factory)).rejects.toThrow("closed")
    idle.stop()
    exited.resolve(0)
    await rejected
    expect(factory).not.toHaveBeenCalled()
  })

  it("joins a starting worker and its physical termination on client shutdown", async () => {
    const starting = Promise.withResolvers<Worker>()
    const exiting = Promise.withResolvers<number>()
    const terminating = Promise.withResolvers<void>()
    const worker = Object.assign(new EventEmitter(), {
      terminate() { terminating.resolve(); return exiting.promise }
    })
    const client = new ThreadMetadataHydrationClient(() => starting.promise, () => "unused")
    const request = expect(client.readSideParent("test")).rejects.toThrow("closing")
    let closed = false
    const close = client.close().then(() => { closed = true })
    starting.resolve(worker as unknown as Worker)
    await terminating.promise
    expect(closed).toBe(false)
    exiting.resolve(0)
    await Promise.all([request, close])
  })

  it("settles a profile import on shutdown instead of waiting for its request timeout", async () => {
    vi.useFakeTimers()
    const sent = Promise.withResolvers<void>()
    const worker = Object.assign(new EventEmitter(), {
      unref: vi.fn(),
      postMessage() { sent.resolve() },
      terminate: vi.fn(async () => 0)
    })
    const client = new BrowserProfileImportWorkerClient(async () => worker as unknown as Worker)
    const request = client.readProfile({ sourceBrowser: "chrome" })
    await sent.promise
    const result = expect(request).rejects.toThrow("closing")
    await client.close()
    await result
    await vi.advanceTimersByTimeAsync(90_000)
    expect(worker.terminate).toHaveBeenCalledOnce()
  })
})
