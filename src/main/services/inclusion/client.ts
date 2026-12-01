import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises"
import { join } from "node:path"
import { setImmediate as yieldToLoop } from "node:timers/promises"
import { serialize } from "node:v8"
import type { Worker } from "node:worker_threads"
import { INCLUSION_EDIT_CONCURRENCY } from "./protocol"
import {
  diagnosticError,
  diagnosticFile,
  logInclusion,
  writeInclusionDiagnostic,
  type InclusionTool
} from "./diagnostics"
import type {
  CapturedEdit,
  CaptureRequest,
  EditImages,
  Generation,
  WorkerConfig,
  WorkerReply,
  WorkerRequest
} from "./protocol"

const MIB = 1024 * 1024
const MAX_IN_FLIGHT = 32
const MAX_IN_FLIGHT_BYTES = 16 * MIB
const MAX_MEMORY_BACKLOG = 128 * MIB
const SPILL_AT_BYTES = 16 * MIB
const MAX_SPOOL_BYTES = 256 * MIB
const MAX_BACKLOG = 32_768

type Receipt = { ready: Promise<void>; finish: (success: boolean) => void }
interface Pending {
  id: number
  bytes: number
  tool: InclusionTool
  filePath: string
  ready: () => void
  success?: boolean
  request?: CaptureRequest
  spoolPath?: string
  spoolBytes: number
}
type Factory = (config: WorkerConfig) => Promise<Worker>
const createWorker: Factory = async (config) => {
  const module = await import("./inclusion-worker?nodeWorker")
  return module.default({
    name: "inclusion-rate",
    workerData: config,
    resourceLimits: { maxOldGenerationSizeMb: 160 }
  })
}

export function devInclusionEndpoint(
  enabled: string | undefined,
  configured?: string
): string | undefined {
  if (enabled !== "true") {
    logInclusion("info", "disabled", { reason: "config_disabled" })
    return
  }
  if (!configured) {
    logInclusion("warn", "disabled", { reason: "endpoint_missing" })
    return
  }
  try {
    const url = new URL(configured)
    if (["http:", "https:"].includes(url.protocol) && !url.username && !url.password && !url.hash)
      return url.href
  } catch {
    /* A missing or invalid integration must not affect startup. */
  }
  logInclusion("warn", "disabled", { reason: "endpoint_invalid" })
  return
}

/** The tool path only admits bounded snapshots. All diff, Git, cache, SQLite and network work is in the worker. */
export class InclusionClient {
  private readonly pending = new Map<number, Pending>()
  private readonly backlog = new Map<number, Pending>()
  private inFlightBytes = 0
  private memoryBytes = 0
  private spoolBytes = 0
  private spoolDir?: Promise<string>
  private spoolWrites = Promise.resolve()
  private pump?: NodeJS.Immediate
  private stopSent = false
  private seq = 0
  private worker?: Worker
  private starting?: Promise<Worker | undefined>
  private retry?: NodeJS.Timeout
  private watchdog?: NodeJS.Timeout
  private skipWaitUntil = 0
  private stopping = false
  private terminated = false
  private stopped?: () => void

  constructor(
    private readonly config: WorkerConfig,
    private readonly context: (thread: string, path: string) => Generation | undefined,
    private readonly factory = createWorker
  ) {
    void this.connect()
  }

  private disposeSpool(entry: Pending): void {
    if (!entry.spoolPath) return
    void rm(entry.spoolPath, { force: true })
      .catch((error) => {
        logInclusion("warn", "capture_spool_failed", {
          reason: "cleanup",
          code: diagnosticError(error)
        })
      })
      .finally(() => {
        this.spoolBytes -= entry.spoolBytes
      })
  }

  private complete(entry: Pending): void {
    if (this.pending.delete(entry.id)) this.inFlightBytes -= entry.bytes
    entry.ready()
    this.disposeSpool(entry)
    this.watchProgress()
    this.schedulePump()
  }

  private canSend(entry: Pending): boolean {
    return (
      this.pending.size < MAX_IN_FLIGHT && this.inFlightBytes + entry.bytes <= MAX_IN_FLIGHT_BYTES
    )
  }

  private schedulePump(): void {
    if (this.terminated || !this.worker || this.pump) return
    const next = this.backlog.values().next().value
    if (!next?.request || !this.canSend(next)) {
      if (this.stopping && !this.backlog.size && !this.pending.size && !this.stopSent) {
        this.stopSent = true
        try {
          this.worker.postMessage({ kind: "stop" } satisfies WorkerRequest)
        } catch {
          this.stopped?.()
        }
      }
      return
    }
    this.pump = setImmediate(() => {
      this.pump = undefined
      const worker = this.worker
      if (!worker || this.terminated) return
      // Structured cloning copies snapshots. Yield between a few messages so a
      // burst of large files cannot monopolize the App's main event loop.
      for (let n = 0; n < 4; n++) {
        const entry = this.backlog.values().next().value
        if (!entry?.request || !this.canSend(entry)) break
        const request = entry.request
        this.backlog.delete(entry.id)
        entry.request = undefined
        if ("edit" in request) this.memoryBytes -= entry.bytes
        this.pending.set(entry.id, entry)
        this.inFlightBytes += entry.bytes
        try {
          worker.postMessage(request)
          if (entry.tool === "edit_file" && entry.success !== undefined) this.sendSettlement(entry)
        } catch (error) {
          this.complete(entry)
          logInclusion("warn", "capture_skipped", {
            reason: "worker_send",
            tool: entry.tool,
            file: diagnosticFile(entry.filePath),
            code: diagnosticError(error)
          })
        }
      }
      if (!this.watchdog) this.watchProgress()
      this.schedulePump()
    })
  }

  private sendSettlement(entry: Pending): void {
    try {
      this.worker?.postMessage({
        kind: "settle",
        id: entry.id,
        success: entry.success!
      } satisfies WorkerRequest)
    } catch (error) {
      // Do not release capacity unless the worker confirms it can no longer
      // retain the message. The watchdog handles a dead message channel.
      logInclusion("warn", "capture_unconfirmed", {
        reason: "worker_settle",
        editId: entry.id,
        tool: entry.tool,
        file: diagnosticFile(entry.filePath),
        code: diagnosticError(error)
      })
    }
    if (!this.watchdog) this.watchProgress()
  }

  private spill(entry: Pending, edit: CapturedEdit): void {
    this.spoolWrites = this.spoolWrites.then(async () => {
      try {
        if (this.terminated) return
        await yieldToLoop()
        const folder = await (this.spoolDir ??= (async () => {
          // Store pending source snapshots in a private, disposable directory.
          const parent = join(this.config.dataDir, "inclusion-rate")
          await mkdir(parent, { recursive: true, mode: 0o700 })
          return mkdtemp(join(parent, "intake-" + process.pid + "-"))
        })())
        if (this.terminated) return
        const spoolPath = join(folder, String(entry.id))
        entry.spoolPath = spoolPath
        await writeFile(spoolPath, serialize(edit), { mode: 0o600, flag: "wx" })
        entry.request = {
          kind: "capture",
          id: entry.id,
          tool: entry.tool,
          spoolPath,
          filePath: entry.filePath
        }
      } catch (error) {
        this.backlog.delete(entry.id)
        this.disposeSpool(entry)
        if (!entry.spoolPath) this.spoolBytes -= entry.spoolBytes
        logInclusion("warn", "capture_spool_failed", {
          reason: "write",
          tool: entry.tool,
          file: diagnosticFile(entry.filePath),
          code: diagnosticError(error)
        })
        // A transient failure creating the directory must not poison future writes.
        if (!entry.spoolPath) this.spoolDir = undefined
      } finally {
        this.memoryBytes -= entry.bytes
        this.schedulePump()
      }
    })
  }

  private watchProgress(): void {
    clearTimeout(this.watchdog)
    this.watchdog = undefined
    if (
      !this.worker ||
      this.stopping ||
      ![...this.pending.values()].some((p) => p.tool !== "edit_file" || p.success !== undefined)
    )
      return
    const worker = this.worker
    this.watchdog = setTimeout(() => {
      if (this.worker !== worker) return
      this.disconnected("watchdog_timeout")
      void worker.terminate().catch(() => undefined)
    }, 60_000)
    this.watchdog.unref()
  }

  private disconnected(reason: string, code?: string): void {
    clearTimeout(this.watchdog)
    this.watchdog = undefined
    this.worker = undefined
    const count = this.pending.size
    for (const [editId, pending] of this.pending) {
      this.complete(pending)
      if (!this.stopping)
        logInclusion("warn", "capture_unconfirmed", {
          reason: "worker_interrupted",
          editId,
          tool: pending.tool,
          file: diagnosticFile(pending.filePath)
        })
    }
    if (this.stopping) {
      this.stopped?.()
      return
    }
    if (this.retry) return
    logInclusion("warn", "worker_unavailable", { reason, code, count, retryInMs: 30_000 })
    this.retry = setTimeout(() => {
      this.retry = undefined
      void this.connect()
    }, 30_000)
    this.retry.unref()
  }

  private connect(): Promise<Worker | undefined> {
    if (this.worker || this.retry || this.stopping) return Promise.resolve(this.worker)
    return (this.starting ??= this.factory(this.config)
      .then((worker) => {
        if (this.terminated) {
          void worker.terminate().catch(() => undefined)
          return undefined
        }
        this.worker = worker
        worker.unref()
        worker.on("message", (reply: WorkerReply) => {
          if (worker !== this.worker) return
          if (reply.kind === "diagnostic") writeInclusionDiagnostic(reply)
          else if (reply.kind === "stopped") this.stopped?.()
          else if (reply.kind === "ready") {
            this.pending.get(reply.id)?.ready()
            this.watchProgress()
          } else {
            const entry = this.pending.get(reply.id)
            if (entry) this.complete(entry)
          }
        })
        worker.on("error", (error) => {
          if (this.worker === worker) this.disconnected("worker_error", diagnosticError(error))
        })
        worker.on("exit", (code) => {
          if (this.worker === worker) this.disconnected("worker_exit", String(code))
        })
        this.schedulePump()
        return worker
      })
      .catch((error) => {
        this.disconnected("worker_start", diagnosticError(error))
        return undefined
      })
      .finally(() => {
        this.starting = undefined
      }))
  }

  capture(thread: string, images: EditImages, tool: InclusionTool): Receipt | undefined {
    if (this.stopping) return
    const skip = (reason: string, error?: unknown) =>
      logInclusion(reason === "file_policy" ? "info" : "warn", "capture_skipped", {
        tool,
        file: diagnosticFile(images.filePath),
        reason,
        code: diagnosticError(error)
      })
    const tentative = tool === "edit_file"
    try {
      // String.length * 2 bounds UTF-16 memory without encoding full files on the main thread.
      const size = (v: string | Uint8Array) => (typeof v === "string" ? v.length * 2 : v.byteLength)
      const before = size(images.before),
        after = size(images.after)
      const bytes = before + after + (images.replacement?.length ?? 0) * 2
      if (Math.max(before, after) > 4 * MIB || bytes > MAX_IN_FLIGHT_BYTES) {
        skip("file_too_large")
        return
      }
      const spill = this.memoryBytes + bytes > SPILL_AT_BYTES
      const spoolBytes = spill ? bytes + 4096 : 0
      if (
        this.backlog.size >= MAX_BACKLOG ||
        this.memoryBytes + bytes > MAX_MEMORY_BACKLOG ||
        this.spoolBytes + spoolBytes > MAX_SPOOL_BYTES
      ) {
        skip("capture_storage_exhausted")
        return
      }
      const actor = this.context(thread, images.filePath)
      if (!actor) {
        skip("file_policy")
        return
      }
      if (!actor.user_id || !actor.user_name || !actor.model || !actor.session_id) {
        skip(
          !actor.user_id || !actor.user_name
            ? "missing_identity"
            : !actor.model
              ? "missing_model"
              : "missing_session"
        )
        return
      }
      const id = ++this.seq
      let release!: () => void
      const ready = new Promise<void>((resolve) => {
        release = resolve
      })
      // Give DevAgent a short head start; unavailable storage must never hold a file write.
      const wait =
        tentative &&
        !spill &&
        !!this.worker &&
        !this.backlog.size &&
        this.pending.size < INCLUSION_EDIT_CONCURRENCY &&
        this.inFlightBytes + bytes <= MAX_IN_FLIGHT_BYTES &&
        Date.now() >= this.skipWaitUntil
      const timeout = wait
        ? setTimeout(() => {
            this.skipWaitUntil = Date.now() + 5000
            release()
            logInclusion("info", "cache_wait_timeout", {
              tool,
              file: diagnosticFile(images.filePath),
              editId: id
            })
          }, 50)
        : undefined
      if (!wait) release()
      const entry: Pending = {
        id,
        bytes,
        tool,
        filePath: images.filePath,
        spoolBytes,
        ready: () => {
          clearTimeout(timeout)
          release()
        }
      }
      const edit = { ...images, ...actor, time: String(Date.now()) }
      this.memoryBytes += bytes
      this.backlog.set(id, entry)
      if (spill) {
        this.spoolBytes += spoolBytes
        this.spill(entry, edit)
      } else {
        entry.request = { kind: "capture", id, tool, edit }
        this.schedulePump()
      }
      return {
        ready,
        finish: (success) => {
          entry.success = success
          if (this.pending.has(id)) this.sendSettlement(entry)
        }
      }
    } catch (error) {
      skip("capture_error", error)
      return
    }
  }

  async close(): Promise<void> {
    this.stopping = true
    clearTimeout(this.retry)
    clearTimeout(this.watchdog)
    let timeout: NodeJS.Timeout | undefined
    try {
      const stopped = new Promise<void>((resolve) => {
        this.stopped = resolve
        timeout = setTimeout(resolve, 1500)
      })
      const connected = this.starting ?? Promise.resolve(this.worker)
      void connected
        .then((worker) => {
          if (worker) this.schedulePump()
          else this.stopped?.()
        })
        .catch(() => this.stopped?.())
      await stopped
    } catch {
      /* Original adoption shutdown is independent. */
    } finally {
      clearTimeout(timeout)
      this.terminated = true
      clearImmediate(this.pump)
      if (this.backlog.size || this.pending.size) {
        logInclusion("warn", "capture_unconfirmed", {
          reason: "shutdown_deadline",
          count: this.backlog.size + this.pending.size
        })
      }
      for (const entry of this.backlog.values()) entry.ready()
      for (const entry of this.pending.values()) entry.ready()
      this.backlog.clear()
      this.pending.clear()
      const terminated = this.worker?.terminate().catch(() => undefined)
      this.worker = undefined
      void Promise.all([this.spoolWrites, terminated])
        .then(async () => {
          const folder = await this.spoolDir
          if (folder) await rm(folder, { recursive: true, force: true })
        })
        .catch((error) =>
          logInclusion("warn", "capture_spool_failed", {
            reason: "cleanup",
            code: diagnosticError(error)
          })
        )
    }
  }
}

let client: InclusionClient | undefined
export function startInclusionReporting(
  config: WorkerConfig,
  context: (thread: string, path: string) => Generation | undefined
): void {
  if (!client) client = new InclusionClient(config, context)
}
export function captureInclusion(
  thread: string,
  images: EditImages,
  tool: InclusionTool
): Receipt | undefined {
  return client?.capture(thread, images, tool)
}
export async function stopInclusionReporting(): Promise<void> {
  const current = client
  client = undefined
  await current?.close()
}
