import { once } from "node:events"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { fileURLToPath } from "node:url"
import { Worker, type WorkerOptions } from "node:worker_threads"
import { build } from "esbuild"
import { afterEach, expect, it, vi } from "vitest"
import {
  CheckpointRuntimeProjectionClient,
  closeCheckpointRuntimeProjectionWorker,
  readCheckpointInterruptedTurnUserIdsInWorker,
  readLatestCheckpointRuntimeTupleInWorker
} from "./runtime-projection-client"
import { SqlJsSaver } from "./sqljs-saver"

const { spawn } = vi.hoisted(() => ({ spawn: vi.fn<(options: WorkerOptions) => Worker>() }))
vi.mock("./runtime-projection-worker?nodeWorker", () => ({ default: spawn }))

const directories: string[] = []

afterEach(async () => {
  vi.useRealTimers()
  await closeCheckpointRuntimeProjectionWorker()
  spawn.mockReset()
  for (const directory of directories.splice(0)) rmSync(directory, { recursive: true, force: true })
})

it("isolates a slow stop lookup, skips superseded reads, and closes the idle Worker", async () => {
  const directory = mkdtempSync(join(tmpdir(), "cmb-interrupted-turns-worker-"))
  directories.push(directory)
  const bundle = join(directory, "runtime-projection.cjs")
  const runtimePath = join(directory, "current.sqlite")
  const slowPath = join(directory, "slow.sqlite")
  const supersededPath = join(directory, "superseded.sqlite")
  const sidePath = join(directory, "side.sqlite")
  await build({
    entryPoints: [fileURLToPath(new URL("./runtime-projection-worker.ts", import.meta.url))],
    outfile: bundle,
    bundle: true,
    platform: "node",
    format: "cjs"
  })
  const saver = new SqlJsSaver(runtimePath)
  await saver.put({ configurable: { thread_id: "current", checkpoint_ns: "" } }, {
    v: 1,
    id: "checkpoint-current",
    ts: new Date().toISOString(),
    channel_values: { messages: [], todos: [{ id: "todo-current", status: "pending", content: "current" }] },
    channel_versions: { todos: 1 },
    versions_seen: {}
  }, { source: "loop", step: 1, parents: {} })
  await saver.close()

  const diskGate = new Int32Array(new SharedArrayBuffer(Int32Array.BYTES_PER_ELEMENT))
  const readStarted = Promise.withResolvers<void>()
  const readPaths: string[] = []
  spawn.mockImplementation((options) => {
    const worker = new Worker(`
      const { parentPort, workerData } = require("node:worker_threads")
      const fs = require("node:fs")
      const exists = fs.existsSync
      fs.existsSync = (path) => {
        if (workerData.tracked.includes(path)) parentPort.postMessage({ observedPath: path })
        if (path === workerData.slowPath) Atomics.wait(workerData.diskGate, 0, 0, 5000)
        return exists(path)
      }
      require(workerData.bundle)
    `, {
      ...options,
      eval: true,
      workerData: { bundle, slowPath, diskGate, tracked: [slowPath, supersededPath, sidePath] }
    })
    worker.on("message", ({ observedPath }) => {
      if (!observedPath) return
      readPaths.push(observedPath)
      if (observedPath === slowPath) readStarted.resolve()
    })
    return worker
  })

  const open = (database: string, key: string, signal?: AbortSignal) =>
    readCheckpointInterruptedTurnUserIdsInWorker(database, "current", runtimePath, key, signal)
  const allowIdleTermination = Promise.withResolvers<void>()
  const old = open(slowPath, "main").catch((error: Error) => error.name)
  await readStarted.promise
  try {
    const obsolete = open(supersededPath, "main").catch((error: Error) => error.name)
    const closed = new AbortController()
    const closing = open(supersededPath, "closed-pane", closed.signal).catch((error: Error) => error.name)
    const side = open(sidePath, "side")
    await expect(old).resolves.toBe("CHECKPOINT_RUNTIME_PROJECTION_CANCELLED")
    // The real runtime SQLite read finishes while the stop worker is still blocked in I/O.
    await expect(readLatestCheckpointRuntimeTupleInWorker(runtimePath, "current")).resolves.toMatchObject({
      checkpoint: { channel_values: { todos: [{ id: "todo-current" }] } }
    })
    expect(spawn).toHaveBeenCalledTimes(2)
    expect(readPaths).toEqual([slowPath])
    closed.abort()
    await expect(closing).resolves.toBe("CHECKPOINT_RUNTIME_PROJECTION_CANCELLED")
    const deadline = new AbortController()
    const clock = vi.spyOn(AbortSignal, "timeout").mockReturnValueOnce(deadline.signal)
    const expired = open(supersededPath, "timed-out").catch((error: Error) => error.name)
    clock.mockRestore()
    deadline.abort(new DOMException("Timeout", "TimeoutError"))
    await expect(expired).resolves.toBe("TimeoutError")
    const current = open(join(directory, "latest.sqlite"), "main")
    await expect(obsolete).resolves.toBe("CHECKPOINT_RUNTIME_PROJECTION_CANCELLED")
    const stopWorker = spawn.mock.results[0].value as Worker
    const runtimeWorker = spawn.mock.results[1].value as Worker
    const close = vi.spyOn(CheckpointRuntimeProjectionClient.prototype, "close")
    vi.useFakeTimers()
    Atomics.store(diskGate, 0, 1)
    Atomics.notify(diskGate, 0)
    await expect(Promise.all([current, side])).resolves.toEqual([[], []])
    expect(readPaths).toEqual([slowPath, sidePath])
    const stopped = once(stopWorker, "exit")
    const terminating = Promise.withResolvers<void>()
    const terminate = stopWorker.terminate.bind(stopWorker)
    vi.spyOn(stopWorker, "terminate").mockImplementationOnce(async () => {
      terminating.resolve()
      await allowIdleTermination.promise
      return terminate()
    })
    await vi.advanceTimersByTimeAsync(15_000)
    await terminating.promise
    // A conversation can open while the old stop worker is still shutting down.
    await expect(open(sidePath, "side")).resolves.toEqual([])
    expect(spawn).toHaveBeenCalledTimes(3)
    allowIdleTermination.resolve()
    await stopped
    await close.mock.results[0].value
    close.mockRestore()
    expect(runtimeWorker.threadId).toBeGreaterThan(0)
    vi.useRealTimers()

    await expect(open(sidePath, "side")).resolves.toEqual([])
    expect(spawn).toHaveBeenCalledTimes(3)
    const reopenedWorker = spawn.mock.results[2].value as Worker
    await closeCheckpointRuntimeProjectionWorker()
    expect(reopenedWorker.threadId).toBe(-1)
    expect(runtimeWorker.threadId).toBe(-1)
  } finally {
    allowIdleTermination.resolve()
    Atomics.store(diskGate, 0, 1)
    Atomics.notify(diskGate, 0)
  }
}, 15_000)
