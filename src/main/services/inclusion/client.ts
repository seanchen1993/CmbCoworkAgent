import type { Worker } from "node:worker_threads"
import {
  diagnosticError,
  diagnosticFile,
  logInclusion,
  writeInclusionDiagnostic,
  type InclusionTool
} from "./diagnostics"
import type { EditImages, Generation, WorkerConfig, WorkerReply, WorkerRequest } from "./protocol"

type Receipt = { ready: Promise<void>; finish: (success: boolean) => void }
interface Pending {
  bytes: number
  tool: InclusionTool
  filePath: string
  ready: () => void
  awaitingWrite: boolean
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
  private bytes = 0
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

  private complete(id: number): void {
    const pending = this.pending.get(id)
    if (!pending) return
    this.bytes -= pending.bytes
    this.pending.delete(id)
    pending.ready()
    this.watchProgress()
  }

  private watchProgress(): void {
    clearTimeout(this.watchdog)
    this.watchdog = undefined
    if (!this.worker || this.stopping || ![...this.pending.values()].some((p) => !p.awaitingWrite))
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
      this.complete(editId)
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
          } else this.complete(reply.id)
        })
        worker.on("error", (error) => {
          if (this.worker === worker) this.disconnected("worker_error", diagnosticError(error))
        })
        worker.on("exit", (code) => {
          if (this.worker === worker) this.disconnected("worker_exit", String(code))
        })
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
    if (this.retry) {
      skip("worker_restarting")
      return
    }
    const tentative = tool === "edit_file"
    try {
      // String.length * 2 bounds UTF-16 memory without encoding full files on the main thread.
      const size = (v: string | Uint8Array) => (typeof v === "string" ? v.length * 2 : v.byteLength)
      const before = size(images.before),
        after = size(images.after)
      const bytes = before + after + (images.replacement?.length ?? 0) * 2
      if (Math.max(before, after) > 4 * 1024 * 1024) {
        skip("file_too_large")
        return
      }
      if (this.pending.size >= 32 || this.bytes + bytes > 16 * 1024 * 1024) {
        skip("capture_capacity")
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
      this.bytes += bytes
      let release!: () => void
      const ready = new Promise<void>((resolve) => {
        release = resolve
      })
      // Give DevAgent a short head start; unavailable storage must never hold a file write.
      const wait = tentative && Date.now() >= this.skipWaitUntil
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
      this.pending.set(id, {
        bytes,
        tool,
        filePath: images.filePath,
        awaitingWrite: tentative,
        ready: () => {
          clearTimeout(timeout)
          release()
        }
      })
      const message: WorkerRequest = {
        kind: "capture",
        id,
        tool,
        edit: { ...images, ...actor, time: String(Date.now()) }
      }
      const sent = this.connect()
        .then((worker) => {
          if (!worker || !this.pending.has(id)) {
            this.complete(id)
            return
          }
          worker.postMessage(message)
          if (!tentative && !this.watchdog) this.watchProgress()
          return worker
        })
        .catch((error) => {
          this.complete(id)
          skip("worker_send", error)
          return undefined
        })
      return {
        ready,
        finish: (success) => {
          void sent
            .then((worker) => {
              const pending = this.pending.get(id)
              if (!pending) return
              pending.awaitingWrite = false
              worker?.postMessage({ kind: "settle", id, success } satisfies WorkerRequest)
              if (!this.watchdog) this.watchProgress()
            })
            .catch((error) => {
              this.complete(id)
              skip("worker_settle", error)
            })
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
      // Earlier capture callbacks run first, even when quitting during worker startup.
      void connected
        .then((worker) => {
          if (!worker || this.terminated) this.stopped?.()
          else worker.postMessage({ kind: "stop" } satisfies WorkerRequest)
        })
        .catch(() => this.stopped?.())
      await stopped
    } catch {
      /* Original adoption shutdown is independent. */
    } finally {
      clearTimeout(timeout)
      this.terminated = true
      void this.worker?.terminate().catch(() => undefined)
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
