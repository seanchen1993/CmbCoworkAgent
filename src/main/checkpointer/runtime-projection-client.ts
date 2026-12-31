import { WorkerIdleRetirement } from "../services/worker-idle-retirement"
import type { LegacySearchBootstrapGuard } from "./runtime-projection-protocol"
import type { Worker } from "node:worker_threads"
import { existsSync } from "node:fs"
import { hasSqliteRecoverySidecar } from "../db/sqlite-recovery-family"
import type {
  CheckpointRuntimeProjectionStats,
  LegacyCheckpointTranscriptMigrationStats,
  CheckpointRuntimeProjectionWorkerResponse
} from "./runtime-projection-protocol"
import {
  CHECKPOINT_RUNTIME_PROJECTION_CANCELLED,
  CHECKPOINT_RUNTIME_PROJECTION_SCHEMA_NOT_READY
} from "./runtime-projection-protocol"

type RuntimeProjectionWorkerFactory = () => Promise<Worker>

interface PendingRequest {
  resolve: (value: unknown) => void
  reject: (error: Error) => void
  cancellation?: Int32Array
  bootstrapThreadId?: string
  foregroundKey?: string
  drainCancellation?: boolean
}

export interface LegacyCheckpointTranscriptBootstrapResult {
  runtimeTuple: unknown | null
  stats: LegacyCheckpointTranscriptMigrationStats
}

function emptyLegacyCheckpointBootstrapResult(): LegacyCheckpointTranscriptBootstrapResult {
  return {
    runtimeTuple: null,
    stats: {
      checkpointId: null,
      totalMessages: 0,
      migratedMessages: 0,
      batches: 0,
      payloadBytes: 0
    }
  }
}

export class CheckpointRuntimeProjectionWorkerUnavailableError extends Error {
  readonly code = "CHECKPOINT_RUNTIME_PROJECTION_WORKER_UNAVAILABLE"

  constructor(message: string, options?: ErrorOptions) {
    super(message, options)
    this.name = "CheckpointRuntimeProjectionWorkerUnavailableError"
  }
}

export function isCheckpointRuntimeProjectionCancelled(error: unknown): boolean {
  return error instanceof Error && error.name === CHECKPOINT_RUNTIME_PROJECTION_CANCELLED
}

function checkpointProjectionCancelled(): Error {
  const error = new Error("Checkpoint runtime projection request cancelled")
  error.name = CHECKPOINT_RUNTIME_PROJECTION_CANCELLED
  return error
}

export function isCheckpointRuntimeProjectionSchemaNotReady(error: unknown): boolean {
  return (
    error instanceof Error && error.name === CHECKPOINT_RUNTIME_PROJECTION_SCHEMA_NOT_READY
  )
}

async function createBundledWorker(name = "checkpoint-runtime-projection"): Promise<Worker> {
  try {
    const module = await import("./runtime-projection-worker?nodeWorker")
    return module.default({
      name,
      resourceLimits: {
        maxOldGenerationSizeMb: 256,
        maxYoungGenerationSizeMb: 32,
        stackSizeMb: 4
      }
    })
  } catch (error) {
    throw new CheckpointRuntimeProjectionWorkerUnavailableError(
      "Unable to start the bundled checkpoint runtime projection worker",
      { cause: error }
    )
  }
}

export class CheckpointRuntimeProjectionClient {
  private readonly idle = new WorkerIdleRetirement()
  private worker: Worker | null = null
  private workerPromise: Promise<Worker> | null = null
  private nextRequestId = 1
  private closing = false
  private shutdownResolve: (() => void) | null = null
  private readonly pending = new Map<number, PendingRequest>()
  private readonly projectionRequests = new Map<string, Promise<CheckpointRuntimeProjectionStats>>()
  private readonly tupleRequests = new Map<string, Promise<unknown | null>>()
  private readonly foregroundRequests = new Map<string, number>()

  constructor(private readonly workerFactory: RuntimeProjectionWorkerFactory = createBundledWorker) {}

  private handleResponse = (response: CheckpointRuntimeProjectionWorkerResponse): void => {
    if (response.type === "shutdown-complete") {
      this.shutdownResolve?.()
      this.shutdownResolve = null
      return
    }
    const pending = this.pending.get(response.requestId)
    if (!pending) return
    this.pending.delete(response.requestId)
    if (
      pending.foregroundKey &&
      this.foregroundRequests.get(pending.foregroundKey) === response.requestId
    ) {
      this.foregroundRequests.delete(pending.foregroundKey)
    }
    if (pending.cancellation && Atomics.load(pending.cancellation, 0)) {
      pending.reject(checkpointProjectionCancelled())
      return
    }
    if (!response.ok) {
      const error = new Error(response.error.message)
      error.name = response.error.code
      if (response.error.stack) error.stack = response.error.stack
      pending.reject(error)
      return
    }
    if (
      response.type === "read-latest-tuple-result" ||
      response.type === "read-latest-runtime-tuple-result"
    ) {
      pending.resolve(response.tuple)
    } else if (response.type === "inspect-transcript-presence-result") {
      pending.resolve(response.hasTranscript)
    } else if (response.type === "read-interrupted-turns-result") {
      pending.resolve(response.userMessageIds)
    } else if (response.type === "bootstrap-legacy-transcript-result") {
      pending.resolve({ runtimeTuple: response.runtimeTuple, stats: response.stats })
    } else {
      pending.resolve(response.stats)
    }
  }

  private handleWorkerFailure(worker: Worker, error: Error): void {
    if (this.worker !== worker) return
    this.worker = null
    this.workerPromise = null
    const unavailable = new CheckpointRuntimeProjectionWorkerUnavailableError(
      "Checkpoint runtime projection worker stopped unexpectedly",
      { cause: error }
    )
    for (const pending of this.pending.values()) pending.reject(unavailable)
    this.pending.clear()
    this.projectionRequests.clear()
    this.tupleRequests.clear()
    this.foregroundRequests.clear()
  }

  private async attachWorker(worker: Worker): Promise<Worker> {
    if (this.closing) {
      await worker.terminate()
      throw new CheckpointRuntimeProjectionWorkerUnavailableError(
        "Checkpoint runtime projection client is closing"
      )
    }
    this.worker = worker
    this.idle.watch(worker, () => {
      if (this.worker !== worker || this.closing || this.pending.size > 0) return false
      this.worker = null
      this.workerPromise = null
      return true
    })
    worker.on("message", this.handleResponse)
    worker.on("error", (error) => this.handleWorkerFailure(worker, error))
    worker.on("exit", (code) => {
      if (!this.closing) {
        this.handleWorkerFailure(worker, new Error(`Runtime projection worker exited: ${code}`))
      }
    })
    worker.unref()
    return worker
  }

  private getWorker(): Promise<Worker> {
    if (this.worker) return Promise.resolve(this.worker)
    if (this.workerPromise) return this.workerPromise
    this.workerPromise = this.idle.open(this.workerFactory)
      .then((worker) => this.attachWorker(worker))
      .catch((error) => {
        this.workerPromise = null
        if (error instanceof CheckpointRuntimeProjectionWorkerUnavailableError) throw error
        throw new CheckpointRuntimeProjectionWorkerUnavailableError(
          "Unable to start the checkpoint runtime projection worker",
          { cause: error }
        )
      })
    return this.workerPromise
  }

  private async request(
    request:
      | {
          type: "ensure-runtime-projection"
          databasePath: string
          threadId: string
          checkpointNs: string
        }
      | {
          type: "read-latest-tuple"
          databasePath: string
          threadId: string
          checkpointNs: string
          messageLimit?: number
          messageByteBudget?: number
        }
      | {
          type: "read-latest-runtime-tuple"
          databasePath: string
          threadId: string
          checkpointNs: string
        }
      | {
          type: "bootstrap-legacy-transcript"
          databasePath: string
          messageDatabasePath: string
          threadId: string
          checkpointNs: string
          searchGuard?: LegacySearchBootstrapGuard
        }
      | {
          type: "read-interrupted-turns"
          databasePath: string
          threadId: string
          messageDatabasePath?: string
        }
      | {
          type: "inspect-transcript-presence"
          databasePath: string
          threadId: string
          checkpointNs: string
        },
    options: {
      cancellable?: boolean
      bootstrapThreadId?: string
      foregroundKey?: string
      signal?: AbortSignal
      drainCancellation?: boolean
    } = {}
  ): Promise<unknown> {
    const signal = options.signal
    if (signal?.aborted) throw checkpointProjectionCancelled()
    if (this.closing) {
      throw new CheckpointRuntimeProjectionWorkerUnavailableError(
        "Checkpoint runtime projection client is closing"
      )
    }
    const opening = this.getWorker()
    const worker = signal
      ? await new Promise<Worker>((resolve, reject) => {
          const abort = () => reject(checkpointProjectionCancelled())
          signal.addEventListener("abort", abort, { once: true })
          void opening.then(resolve, reject).finally(() => signal.removeEventListener("abort", abort))
        })
      : await opening
    if (signal?.aborted) throw checkpointProjectionCancelled()
    // close() can start while getWorker() yields, even when the Worker was
    // already available through Promise.resolve(). Re-check before retaining a
    // pending request: close() has already drained the table by then and the
    // closing Worker deliberately ignores exit events, so registering here
    // would otherwise leave the caller unresolved forever.
    if (this.closing) {
      throw new CheckpointRuntimeProjectionWorkerUnavailableError(
        "Checkpoint runtime projection client is closing"
      )
    }
    const requestId = this.nextRequestId++
    const cancellation = options.cancellable
      ? new Int32Array(new SharedArrayBuffer(Int32Array.BYTES_PER_ELEMENT))
      : undefined
    if (options.foregroundKey) {
      const previousId = this.foregroundRequests.get(options.foregroundKey)
      const previous = previousId === undefined ? undefined : this.pending.get(previousId)
      if (previous) {
        if (previous.cancellation) Atomics.store(previous.cancellation, 0, 1)
        // Bootstrap holds a thread mutation lock until the Worker has closed
        // its SQLite handles. Superseded read-only requests can retire early.
        if (!previous.drainCancellation) {
          this.pending.delete(previousId!)
          previous.reject(checkpointProjectionCancelled())
        }
      }
      this.foregroundRequests.set(options.foregroundKey, requestId)
    }
    const abort = () => {
      if (cancellation) Atomics.store(cancellation, 0, 1)
      if (request.type !== "read-interrupted-turns") return
      const pending = this.pending.get(requestId)
      if (!pending) return
      this.pending.delete(requestId)
      if (pending.foregroundKey && this.foregroundRequests.get(pending.foregroundKey) === requestId) {
        this.foregroundRequests.delete(pending.foregroundKey)
      }
      pending.reject(checkpointProjectionCancelled())
    }
    signal?.addEventListener("abort", abort, { once: true })
    return new Promise((resolve, reject) => {
      this.pending.set(requestId, {
        resolve,
        reject,
        drainCancellation: options.drainCancellation,
        ...(cancellation ? { cancellation } : {}),
        ...(options.bootstrapThreadId
          ? { bootstrapThreadId: options.bootstrapThreadId }
          : {}),
        ...(options.foregroundKey ? { foregroundKey: options.foregroundKey } : {})
      })
      try {
        worker.postMessage({
          ...request,
          requestId,
          ...(cancellation ? { cancellationBuffer: cancellation.buffer } : {})
        })
      } catch (error) {
        this.pending.delete(requestId)
        if (
          options.foregroundKey &&
          this.foregroundRequests.get(options.foregroundKey) === requestId
        ) {
          this.foregroundRequests.delete(options.foregroundKey)
        }
        reject(
          new CheckpointRuntimeProjectionWorkerUnavailableError(
            "Unable to send a checkpoint runtime projection request",
            { cause: error }
          )
        )
      }
    }).finally(() => signal?.removeEventListener("abort", abort))
  }

  ensureRuntimeProjection(
    databasePath: string,
    threadId: string,
    checkpointNs = ""
  ): Promise<CheckpointRuntimeProjectionStats> {
    const key = `${databasePath}\u0000${threadId}\u0000${checkpointNs}`
    const existing = this.projectionRequests.get(key)
    if (existing) return existing
    const request = this.request({
      type: "ensure-runtime-projection",
      databasePath,
      threadId,
      checkpointNs
    })
      .then((value) => value as CheckpointRuntimeProjectionStats)
      .finally(() => {
        if (this.projectionRequests.get(key) === request) this.projectionRequests.delete(key)
      })
    this.projectionRequests.set(key, request)
    return request
  }

  readLatestTuple(
    databasePath: string,
    threadId: string,
    checkpointNs = "",
    options: {
      messageLimit?: number
      messageByteBudget?: number
      foregroundKey?: string | number
    } = {}
  ): Promise<unknown | null> {
    const key = `${databasePath}\u0000${threadId}\u0000${checkpointNs}\u0000${options.messageLimit ?? ""}\u0000${options.messageByteBudget ?? ""}`
    const existing = options.foregroundKey === undefined ? this.tupleRequests.get(key) : undefined
    if (existing) return existing
    const request = this.request(
      {
        type: "read-latest-tuple",
        databasePath,
        threadId,
        checkpointNs,
        messageLimit: options.messageLimit,
        messageByteBudget: options.messageByteBudget
      },
      options.foregroundKey === undefined
        ? {}
        : { cancellable: true, foregroundKey: String(options.foregroundKey) }
    )
      .then((value) => value ?? null)
      .finally(() => {
        if (this.tupleRequests.get(key) === request) this.tupleRequests.delete(key)
      })
    if (options.foregroundKey === undefined) this.tupleRequests.set(key, request)
    return request
  }

  readLatestRuntimeTuple(
    databasePath: string,
    threadId: string,
    checkpointNs = "",
    foregroundKey?: string | number,
    signal?: AbortSignal
  ): Promise<unknown | null> {
    return this.request(
      {
        type: "read-latest-runtime-tuple",
        databasePath,
        threadId,
        checkpointNs
      },
      {
        cancellable: foregroundKey !== undefined || !!signal,
        drainCancellation: true,
        foregroundKey: foregroundKey === undefined ? undefined : String(foregroundKey),
        signal
      }
    ).then((value) => value ?? null)
  }

  bootstrapLegacyTranscript(
    databasePath: string,
    messageDatabasePath: string,
    threadId: string,
    checkpointNs = "",
    foregroundKey?: string | number,
    options?: { guard?: LegacySearchBootstrapGuard; signal?: AbortSignal }
  ): Promise<LegacyCheckpointTranscriptBootstrapResult> {
    return this.request(
      {
        type: "bootstrap-legacy-transcript",
        databasePath,
        messageDatabasePath,
        threadId,
        checkpointNs,
        searchGuard: options?.guard
      },
      {
        cancellable: true,
        drainCancellation: true,
        bootstrapThreadId: threadId,
        signal: options?.signal,
        ...(foregroundKey === undefined ? {} : { foregroundKey: String(foregroundKey) })
      }
    ).then((value) => value as LegacyCheckpointTranscriptBootstrapResult)
  }

  hasTranscript(
    databasePath: string,
    threadId: string,
    checkpointNs = "",
    foregroundKey?: string | number
  ): Promise<boolean> {
    return this.request(
      {
        type: "inspect-transcript-presence",
        databasePath,
        threadId,
        checkpointNs
      },
      foregroundKey === undefined
        ? {}
        : { cancellable: true, foregroundKey: `transcript-presence:${foregroundKey}` }
    ).then(Boolean)
  }

  readInterruptedTurnUserIds(
    databasePath: string,
    threadId: string,
    messageDatabasePath?: string,
    foregroundKey?: string,
    signal?: AbortSignal
  ): Promise<string[]> {
    return this.request({
      type: "read-interrupted-turns",
      databasePath,
      threadId,
      messageDatabasePath
    }, { cancellable: foregroundKey !== undefined || !!signal, foregroundKey, signal })
      .then((value) => value as string[])
  }

  cancelLegacyTranscriptBootstrap(threadId: string): void {
    for (const request of this.pending.values()) {
      if (request.bootstrapThreadId === threadId && request.cancellation) {
        Atomics.store(request.cancellation, 0, 1)
      }
    }
  }

  async close(): Promise<void> {
    if (this.closing) return
    this.closing = true
    this.idle.stop()
    const unavailable = new CheckpointRuntimeProjectionWorkerUnavailableError(
      "Checkpoint runtime projection worker is shutting down"
    )
    for (const pending of this.pending.values()) pending.reject(unavailable)
    this.pending.clear()
    this.projectionRequests.clear()
    this.tupleRequests.clear()
    this.foregroundRequests.clear()
    const worker = this.worker ?? (await this.workerPromise?.catch(() => null))
    this.worker = null
    this.workerPromise = null
    if (!worker) return this.idle.waitForRetirement()
    await new Promise<void>((resolve) => {
      let settled = false
      const finish = (): void => {
        if (settled) return
        settled = true
        clearTimeout(timeout)
        resolve()
      }
      this.shutdownResolve = finish
      const timeout = setTimeout(finish, 500)
      timeout.unref()
      try {
        worker.postMessage({ type: "shutdown" })
      } catch {
        finish()
      }
    })
    this.shutdownResolve = null
    await worker.terminate()
  }
}

let defaultClient: CheckpointRuntimeProjectionClient | null = null
let shutdownHookRegistered = false

const INTERRUPTED_TURNS_READ_TIMEOUT_MS = 6_000
const INTERRUPTED_TURNS_WORKER_IDLE_MS = 15_000
let interruptedTurnsWorker: {
  client: CheckpointRuntimeProjectionClient
  readers: number
  idle?: NodeJS.Timeout
} | undefined
const interruptedTurnsClosures = new Set<Promise<void>>()

function closeInterruptedTurnsWorker(): void {
  const worker = interruptedTurnsWorker
  if (!worker) return
  interruptedTurnsWorker = undefined
  clearTimeout(worker.idle)
  const closing = worker.client.close().finally(() => {
    interruptedTurnsClosures.delete(closing)
  })
  interruptedTurnsClosures.add(closing)
  void closing.catch(() => {})
}

function registerShutdownHook(): void {
  if (shutdownHookRegistered) return
  shutdownHookRegistered = true
  process.once("beforeExit", () => {
    void closeCheckpointRuntimeProjectionWorker().catch(() => {})
  })
}

function getDefaultClient(): CheckpointRuntimeProjectionClient {
  registerShutdownHook()
  return (defaultClient ??= new CheckpointRuntimeProjectionClient())
}

export function ensureCheckpointRuntimeProjectionInWorker(
  databasePath: string,
  threadId: string,
  checkpointNs = ""
): Promise<CheckpointRuntimeProjectionStats> {
  return getDefaultClient().ensureRuntimeProjection(databasePath, threadId, checkpointNs)
}

export function readLatestCheckpointTupleInWorker(
  databasePath: string,
  threadId: string,
  checkpointNs = "",
  options: {
    messageLimit?: number
    messageByteBudget?: number
    foregroundKey?: string | number
  } = {}
): Promise<unknown | null> {
  // A task does not get a checkpoint database until its first persisted run.
  // Preserve `null` exclusively for that authoritative empty state; once the
  // file exists, worker/SQLite/decoding failures must still reject so callers
  // can distinguish a failed read from an absent checkpoint.
  if (!existsSync(databasePath)) return Promise.resolve(null)
  return getDefaultClient().readLatestTuple(databasePath, threadId, checkpointNs, options)
}

export function readLatestCheckpointRuntimeTupleInWorker(
  databasePath: string,
  threadId: string,
  checkpointNs = "",
  foregroundKey?: string | number,
  signal?: AbortSignal
): Promise<unknown | null> {
  if (!existsSync(databasePath) && !hasSqliteRecoverySidecar(databasePath)) {
    return Promise.resolve(null)
  }
  return getDefaultClient().readLatestRuntimeTuple(
    databasePath,
    threadId,
    checkpointNs,
    foregroundKey,
    signal
  )
}

export async function readCheckpointInterruptedTurnUserIdsInWorker(
  databasePath: string,
  threadId: string,
  messageDatabasePath: string,
  foregroundKey?: string,
  signal?: AbortSignal
): Promise<string[]> {
  if (signal?.aborted) throw checkpointProjectionCancelled()
  // Slow read-only I/O must never delay the checkpoint worker that hydrates active conversations.
  const worker = (interruptedTurnsWorker ??= {
    client: new CheckpointRuntimeProjectionClient(() => createBundledWorker("checkpoint-interrupted-turns")),
    readers: 0
  })
  registerShutdownHook()
  clearTimeout(worker.idle)
  worker.readers++
  const timeout = AbortSignal.timeout(INTERRUPTED_TURNS_READ_TIMEOUT_MS)
  const deadline = signal ? AbortSignal.any([signal, timeout]) : timeout
  try {
    return await worker.client.readInterruptedTurnUserIds(databasePath, threadId, messageDatabasePath, foregroundKey, deadline)
  } catch (error) {
    if (deadline.reason === timeout.reason && timeout.aborted) throw timeout.reason
    throw error
  } finally {
    worker.readers--
    if (!worker.readers && interruptedTurnsWorker === worker) {
      worker.idle = setTimeout(closeInterruptedTurnsWorker, INTERRUPTED_TURNS_WORKER_IDLE_MS)
      worker.idle.unref()
    }
  }
}

export function bootstrapLegacyCheckpointTranscriptInWorker(
  databasePath: string,
  messageDatabasePath: string,
  threadId: string,
  checkpointNs = "",
  foregroundKey?: string | number,
  signal?: AbortSignal
): Promise<LegacyCheckpointTranscriptBootstrapResult> {
  if (!existsSync(databasePath) && !hasSqliteRecoverySidecar(databasePath)) {
    return Promise.resolve(emptyLegacyCheckpointBootstrapResult())
  }
  return getDefaultClient().bootstrapLegacyTranscript(
    databasePath,
    messageDatabasePath,
    threadId,
    checkpointNs,
    foregroundKey,
    { signal }
  )
}

export async function restoreSideConversationParentTranscript(
  databasePath: string,
  messageDatabasePath: string,
  threadId: string,
  signal: AbortSignal
): Promise<void> {
  signal.throwIfAborted()
  if (!existsSync(databasePath) && !hasSqliteRecoverySidecar(databasePath)) return

  // A recovery request can hold the parent's mutation lock. Keep it out of
  // the shared projection worker queue used by foreground checkpoint reads.
  const client = new CheckpointRuntimeProjectionClient()
  let closing: Promise<void> | undefined
  const close = () => (closing ??= client.close())
  const cancel = () => { void close().catch(() => undefined) }
  signal.addEventListener("abort", cancel, { once: true })
  try {
    await client.bootstrapLegacyTranscript(databasePath, messageDatabasePath, threadId, "", undefined, { signal })
  } finally {
    signal.removeEventListener("abort", cancel)
    // Maintain the parent's mutation lock until any SQLite writes have drained.
    await close()
  }
}

export function hasVisibleCheckpointTranscriptInWorker(
  databasePath: string,
  threadId: string,
  checkpointNs = "",
  foregroundKey?: string | number
): Promise<boolean> {
  if (!existsSync(databasePath)) return Promise.resolve(false)
  return getDefaultClient().hasTranscript(databasePath, threadId, checkpointNs, foregroundKey)
}

export function cancelLegacyCheckpointTranscriptBootstrap(threadId: string): void {
  defaultClient?.cancelLegacyTranscriptBootstrap(threadId)
}

export async function closeCheckpointRuntimeProjectionWorker(): Promise<void> {
  const client = defaultClient
  defaultClient = null
  closeInterruptedTurnsWorker()
  await Promise.all([client?.close(), ...interruptedTurnsClosures])
}
