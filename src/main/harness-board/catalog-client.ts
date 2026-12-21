import { WorkerIdleRetirement } from "../services/worker-idle-retirement"
import { assertHarnessConfigAvailable, FEATURE_V2_FILE } from "./config-v2"
import { stat } from "node:fs/promises"
import type { BotBoardProject } from "../../shared/bots/work"
import { randomUUID } from "node:crypto"
import { join } from "node:path"
import type { Worker } from "node:worker_threads"
import type { BotProjectPage, BotProjectPageQuery } from "../../shared/bots/project-page"
import type { BotWorkWorkspace } from "../../shared/bots/work"
import { getOpenworkDir } from "../storage"
import type {
  HarnessBoardCatalogPageInput,
  HarnessBoardCatalogPageResult
} from "../../shared/harness-board-types"
import {
  HARNESS_CATALOG_MAX_RESPONSE_BYTES,
  HARNESS_DIALOG_TIPS_MAX_RESPONSE_BYTES,
  HARNESS_LEAN_TOKEN_MAX_RESPONSE_BYTES,
  type BotCatalogRequest,
  type HarnessCatalogReadRequest,
  type SidebarFeatureTimesRequest,
  type HarnessDialogTipsResult,
  type HarnessLeanTokenResult,
  type HarnessProjectContextReadOptions,
  type HarnessProjectContextResult,
  type HarnessCatalogWorkerResponse
} from "./catalog-protocol"
import { harnessWorkerOptions } from "./worker-limits"

type CatalogWorkerFactory = () => Promise<Worker>

interface PendingRequest {
  scope: string
  cancelFlag: Int32Array
  resolve: (value: unknown) => void
  reject: (error: Error) => void
}

export class HarnessCatalogCancelledError extends Error {
  constructor() {
    super("Harness catalog request was superseded")
    this.name = "HarnessCatalogCancelledError"
  }
}

async function createBundledWorker(): Promise<Worker> {
  const module = await import("./catalog-worker?nodeWorker")
  return module.default(harnessWorkerOptions("harness-catalog"))
}

export class HarnessCatalogClient {
  private readonly idle = new WorkerIdleRetirement()
  private worker: Worker | null = null
  private workerPromise: Promise<Worker> | null = null
  private closing = false
  private nextRequestId = 1
  private readonly pending = new Map<number, PendingRequest>()
  private readonly latestByScope = new Map<string, number>()

  constructor(private readonly workerFactory: CatalogWorkerFactory = createBundledWorker) {}

  private readonly handleResponse = (response: HarnessCatalogWorkerResponse): void => {
    if (response.type === "shutdown-complete") return
    const pending = this.pending.get(response.requestId)
    if (!pending) return
    this.pending.delete(response.requestId)
    if (this.latestByScope.get(pending.scope) === response.requestId) {
      this.latestByScope.delete(pending.scope)
    }
    if (response.ok) pending.resolve(response.result)
    else
      pending.reject(
        Object.assign(new Error(response.error.message), {
          stack: response.error.stack,
          ...(response.error.code ? { code: response.error.code } : {})
        })
      )
  }

  private failWorker(worker: Worker, error: Error): void {
    if (this.worker !== worker) return
    this.worker = null
    this.workerPromise = null
    for (const pending of this.pending.values()) pending.reject(error)
    this.pending.clear()
    this.latestByScope.clear()
  }

  private async getWorker(): Promise<Worker> {
    // Main-process availability is checked for every request, including a reused worker instance.
    assertHarnessConfigAvailable()
    if (this.closing) throw new Error("Harness catalog worker client is closing")
    if (this.worker) return this.worker
    if (this.workerPromise) return this.workerPromise
    this.workerPromise = this.idle.open(this.workerFactory)
      .then(async (worker) => {
        if (this.closing) {
          await worker.terminate()
          throw new Error("Harness catalog worker client is closing")
        }
        this.worker = worker
        this.idle.watch(worker, () => {
          if (this.worker !== worker || this.closing || this.latestByScope.size > 0 || this.pending.size > 0) {
            return false
          }
          this.worker = null
          this.workerPromise = null
          return true
        })
        worker.on("message", this.handleResponse)
        worker.on("error", (error) => this.failWorker(worker, error))
        worker.on("exit", (code) => {
          if (!this.closing) {
            this.failWorker(worker, new Error(`Harness catalog worker exited: ${code}`))
          }
        })
        worker.unref()
        return worker
      })
      .finally(() => {
        this.workerPromise = null
      })
    return this.workerPromise
  }

  cancelScope(scope: string): void {
    const requestId = this.latestByScope.get(scope)
    if (requestId === undefined) return
    const pending = this.pending.get(requestId)
    if (pending) {
      Atomics.store(pending.cancelFlag, 0, 1)
      this.pending.delete(requestId)
      pending.reject(new HarnessCatalogCancelledError())
    }
    this.latestByScope.delete(scope)
  }

  readPage(
    input: HarnessBoardCatalogPageInput,
    scope: string
  ): Promise<HarnessBoardCatalogPageResult> {
    return this.readCatalog({ type: "read-page", input }, scope)
  }

  readCatalog(request: Extract<BotCatalogRequest, { type: "bot-board-projects" }>, scope: string): Promise<BotBoardProject[]>
  readCatalog(request: { type: "read-page"; input: HarnessBoardCatalogPageInput }, scope: string): Promise<HarnessBoardCatalogPageResult>
  readCatalog(request: Extract<BotCatalogRequest, { type: "bot-project-page" }>, scope: string): Promise<BotProjectPage>
  readCatalog(request: Extract<BotCatalogRequest, { type: "bot-project-directory" }>, scope: string): Promise<Extract<BotWorkWorkspace, { kind: "project" }> | undefined>
  async readCatalog(request: BotCatalogRequest | { type: "read-page"; input: HarnessBoardCatalogPageInput }, scope: string): Promise<unknown> {
    const openworkDir = getOpenworkDir()
    return this.request(scope, {
      ...request,
      projectStorePath: join(openworkDir, "harness-board-projects.json"),
      pluginStorePath: join(openworkDir, "plugins.json"),
      maxResponseBytes: HARNESS_CATALOG_MAX_RESPONSE_BYTES
    })
  }

  readSidebarFeatureTimes(scope: string): Promise<Record<string, number>> {
    return this.request(scope, {
      type: "read-sidebar-feature-times",
      featureBindingStorePath: join(getOpenworkDir(), FEATURE_V2_FILE)
    })
  }

  private async request<T>(
    scope: string,
    message:
      | (BotCatalogRequest & Omit<HarnessCatalogReadRequest, "type" | "input" | "requestId" | "cancelBuffer">)
      | Omit<HarnessCatalogReadRequest, "requestId" | "cancelBuffer">
      | Omit<SidebarFeatureTimesRequest, "requestId" | "cancelBuffer">
  ): Promise<T> {
    this.cancelScope(scope)
    const requestId = this.nextRequestId++
    this.latestByScope.set(scope, requestId)
    let worker: Worker
    try {
      worker = await this.getWorker()
    } catch (error) {
      if (this.latestByScope.get(scope) === requestId) this.latestByScope.delete(scope)
      throw error
    }
    if (this.latestByScope.get(scope) !== requestId) throw new HarnessCatalogCancelledError()
    const cancelBuffer = new SharedArrayBuffer(Int32Array.BYTES_PER_ELEMENT)
    const cancelFlag = new Int32Array(cancelBuffer)
    return new Promise<T>((resolve, reject) => {
      this.pending.set(requestId, {
        scope,
        cancelFlag,
        resolve: (value) => resolve(value as T),
        reject
      })
      try {
        worker.postMessage({ ...message, requestId, cancelBuffer })
      } catch (error) {
        this.pending.delete(requestId)
        this.latestByScope.delete(scope)
        reject(error instanceof Error ? error : new Error(String(error)))
      }
    })
  }

  async readProjectContexts(
    projectIds: string[],
    scope: string,
    options: HarnessProjectContextReadOptions = {}
  ): Promise<HarnessProjectContextResult> {
    this.cancelScope(scope)
    const requestId = this.nextRequestId++
    this.latestByScope.set(scope, requestId)
    let worker: Worker
    try {
      worker = await this.getWorker()
    } catch (error) {
      if (this.latestByScope.get(scope) === requestId) this.latestByScope.delete(scope)
      throw error
    }
    if (this.latestByScope.get(scope) !== requestId) throw new HarnessCatalogCancelledError()
    const cancelBuffer = new SharedArrayBuffer(Int32Array.BYTES_PER_ELEMENT)
    const cancelFlag = new Int32Array(cancelBuffer)
    const openworkDir = getOpenworkDir()
    return new Promise<HarnessProjectContextResult>((resolve, reject) => {
      this.pending.set(requestId, {
        scope,
        cancelFlag,
        resolve: (value) => resolve(value as HarnessProjectContextResult),
        reject
      })
      try {
        worker.postMessage({
          type: "read-project-contexts",
          requestId,
          projectStorePath: join(openworkDir, "harness-board-projects.json"),
          pluginStorePath: join(openworkDir, "plugins.json"),
          leanTokenStorePath: join(openworkDir, "leanstar-config.json"),
          projectIds,
          ...(options.featureSlug
            ? {
                featureSlug: options.featureSlug,
                featureBindingStorePath: join(openworkDir, FEATURE_V2_FILE)
              }
            : {}),
          maxResponseBytes: HARNESS_CATALOG_MAX_RESPONSE_BYTES,
          cancelBuffer
        })
      } catch (error) {
        this.pending.delete(requestId)
        this.latestByScope.delete(scope)
        reject(error instanceof Error ? error : new Error(String(error)))
      }
    })
  }

  async readDialogTips(
    projectId: string,
    slug: string,
    scope: string
  ): Promise<HarnessDialogTipsResult> {
    this.cancelScope(scope)
    const requestId = this.nextRequestId++
    this.latestByScope.set(scope, requestId)
    let worker: Worker
    try {
      worker = await this.getWorker()
    } catch (error) {
      if (this.latestByScope.get(scope) === requestId) this.latestByScope.delete(scope)
      throw error
    }
    if (this.latestByScope.get(scope) !== requestId) throw new HarnessCatalogCancelledError()
    const cancelBuffer = new SharedArrayBuffer(Int32Array.BYTES_PER_ELEMENT)
    const cancelFlag = new Int32Array(cancelBuffer)
    const openworkDir = getOpenworkDir()
    return new Promise<HarnessDialogTipsResult>((resolve, reject) => {
      this.pending.set(requestId, {
        scope,
        cancelFlag,
        resolve: (value) => resolve(value as HarnessDialogTipsResult),
        reject
      })
      try {
        worker.postMessage({
          type: "read-dialog-tips",
          requestId,
          projectStorePath: join(openworkDir, "harness-board-projects.json"),
          pluginStorePath: join(openworkDir, "plugins.json"),
          leanTokenStorePath: join(openworkDir, "leanstar-config.json"),
          projectId,
          slug,
          maxResponseBytes: HARNESS_DIALOG_TIPS_MAX_RESPONSE_BYTES,
          cancelBuffer
        })
      } catch (error) {
        this.pending.delete(requestId)
        this.latestByScope.delete(scope)
        reject(error instanceof Error ? error : new Error(String(error)))
      }
    })
  }

  async readLeanToken(scope: string): Promise<HarnessLeanTokenResult> {
    this.cancelScope(scope)
    const requestId = this.nextRequestId++
    this.latestByScope.set(scope, requestId)
    let worker: Worker
    try {
      worker = await this.getWorker()
    } catch (error) {
      if (this.latestByScope.get(scope) === requestId) this.latestByScope.delete(scope)
      throw error
    }
    if (this.latestByScope.get(scope) !== requestId) throw new HarnessCatalogCancelledError()
    const cancelBuffer = new SharedArrayBuffer(Int32Array.BYTES_PER_ELEMENT)
    const cancelFlag = new Int32Array(cancelBuffer)
    const openworkDir = getOpenworkDir()
    return new Promise<HarnessLeanTokenResult>((resolve, reject) => {
      this.pending.set(requestId, {
        scope,
        cancelFlag,
        resolve: (value) => resolve(value as HarnessLeanTokenResult),
        reject
      })
      try {
        worker.postMessage({
          type: "read-lean-token",
          requestId,
          leanTokenStorePath: join(openworkDir, "leanstar-config.json"),
          maxResponseBytes: HARNESS_LEAN_TOKEN_MAX_RESPONSE_BYTES,
          cancelBuffer
        })
      } catch (error) {
        this.pending.delete(requestId)
        this.latestByScope.delete(scope)
        reject(error instanceof Error ? error : new Error(String(error)))
      }
    })
  }

  async close(): Promise<void> {
    if (this.closing) return
    this.closing = true
    this.idle.stop()
    for (const scope of this.latestByScope.keys()) this.cancelScope(scope)
    const startingWorker = this.workerPromise
    const worker = this.worker ?? (startingWorker ? await startingWorker.catch(() => null) : null)
    this.worker = null
    this.workerPromise = null
    if (!worker) return this.idle.waitForRetirement()
    await worker.terminate()
  }
}

let defaultClient: HarnessCatalogClient | null = null

function getDefaultClient(): HarnessCatalogClient {
  defaultClient ??= new HarnessCatalogClient()
  return defaultClient
}

export function readHarnessCatalogPageInWorker(
  input: HarnessBoardCatalogPageInput,
  scope: string
): Promise<HarnessBoardCatalogPageResult> {
  return getDefaultClient().readPage(input, scope)
}

export async function readBotBoardProjectsInWorker(ids?: readonly string[]): Promise<BotBoardProject[]> {
  if (ids?.length === 0) return []
  // A new profile has no project registry. Leave the catalog worker asleep until it is needed.
  try {
    await stat(join(getOpenworkDir(), "harness-board-projects.json"))
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return []
    throw error
  }
  return getDefaultClient().readCatalog({ type: "bot-board-projects", ids }, "bot-board-projects:" + randomUUID())
}

export function readBotProjectPageInWorker(input: BotProjectPageQuery) {
  return getDefaultClient().readCatalog(
    { type: "bot-project-page", input }, "bot-project-page:" + randomUUID())
}

export function findBotProjectDirectoryInWorker(path: string) {
  return getDefaultClient().readCatalog(
    { type: "bot-project-directory", path }, "bot-project-directory:" + randomUUID())
}

export function cancelHarnessCatalogScope(scope: string): void {
  defaultClient?.cancelScope(scope)
}

export function readSidebarFeatureTimesInWorker(scope: string): Promise<Record<string, number>> {
  return getDefaultClient().readSidebarFeatureTimes(scope)
}

export function readHarnessProjectContextsInWorker(
  projectIds: string[],
  scope: string,
  options: HarnessProjectContextReadOptions = {}
): Promise<HarnessProjectContextResult> {
  return getDefaultClient().readProjectContexts(projectIds, scope, options)
}

export function readHarnessDialogTipsInWorker(
  projectId: string,
  slug: string,
  scope: string
): Promise<HarnessDialogTipsResult> {
  return getDefaultClient().readDialogTips(projectId, slug, scope)
}

export function readHarnessLeanTokenInWorker(scope: string): Promise<HarnessLeanTokenResult> {
  return getDefaultClient().readLeanToken(scope)
}

export async function closeHarnessCatalogWorker(): Promise<void> {
  const client = defaultClient
  defaultClient = null
  await client?.close()
}
