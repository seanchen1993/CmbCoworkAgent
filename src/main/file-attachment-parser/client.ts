import { WorkerIdleRetirement } from "../services/worker-idle-retirement"
import type { Worker } from "node:worker_threads"
import { extname } from "node:path"
import { attachmentExtensions, attachmentFileLimitError, MAX_ATTACHMENT_PICKER_FILES,
  MAX_ATTACHMENT_TOTAL_BYTES } from "../../shared/file-attachment"
import type { ParsedDocument } from "../file-parser"
import type { DocumentPreviewPage } from "../document-attachment-images"
import {
  FILE_ATTACHMENT_PARSE_CANCELLED,
  isBoundedParseResponse,
  FILE_ATTACHMENT_PARSE_TIMEOUT,
  FILE_ATTACHMENT_PARSE_TIMEOUT_MS,
  boundedDraftPreview,
  type CaptureDraftPreview,
  type FileAttachmentParserSource,
  type FileAttachmentParserWorkerResponse
} from "./protocol"

type WorkerFactory = () => Promise<Worker>
const smallTextExtensions = new Set(attachmentExtensions.filter(ext => ![".docx", ".xlsx", ".xls", ".html", ".htm"].includes(ext)))

interface ParseJob {
  requestId: number
  source: FileAttachmentParserSource
  size: number
  maxLength?: number
  includeImageBytes: boolean | DocumentPreviewPage
  latestKey: string
  onPreview?: CaptureDraftPreview
  resolve: (result: ParsedDocument) => void
  reject: (error: unknown) => void
  unsubscribe: () => void
  cancelled: boolean
  interrupt?: () => void
}

async function createBundledWorker(): Promise<Worker> {
  const module = await import("./worker?nodeWorker")
  return module.default({
    name: "file-attachment-parser",
    resourceLimits: {
      maxOldGenerationSizeMb: 128,
      maxYoungGenerationSizeMb: 32,
      stackSizeMb: 4
    }
  })
}

function cancelledError(message = "File attachment parsing was cancelled"): Error {
  const error = new Error(message)
  error.name = FILE_ATTACHMENT_PARSE_CANCELLED
  return error
}

export class FileAttachmentParserClient {
  private readonly idle = new WorkerIdleRetirement()
  private worker: Worker | null = null
  private nextRequestId = 1
  private closing = false
  private active?: ParseJob
  private draining?: Promise<void>
  private readonly queue: ParseJob[] = []
  private readonly latestRequests = new Map<string, ParseJob>()
  private readonly smallTextLane?: FileAttachmentParserClient

  constructor(
    private readonly workerFactory: WorkerFactory = createBundledWorker,
    private readonly requestTimeoutMs = FILE_ATTACHMENT_PARSE_TIMEOUT_MS,
    isolateSmallText = false
  ) {
    if (isolateSmallText) this.smallTextLane = new FileAttachmentParserClient(workerFactory, requestTimeoutMs)
  }

  private get reservedBytes(): number {
    return this.queue.reduce((sum, job) => sum + job.size, this.active?.size ?? 0)
  }

  private get count(): number {
    return this.queue.length + Number(!!this.active)
  }

  // parse() transfers source.bytes to the worker thread, detaching the caller's ArrayBuffer.
  async parse(
    source: FileAttachmentParserSource,
    maxLength: number | undefined,
    latestKey: string,
    includeImageBytes: boolean | DocumentPreviewPage = false,
    signal?: AbortSignal,
    onPreview?: CaptureDraftPreview
  ): Promise<ParsedDocument> {
    if (this.closing) throw cancelledError("File attachment parser is closing")
    if (signal?.aborted) throw cancelledError()
    if (!(source.bytes instanceof ArrayBuffer)) throw new Error("无效的附件内容")
    const limitError = attachmentFileLimitError(source.fileName, source.bytes.byteLength)
    if (limitError) throw new Error(limitError)
    this.cancelLatest(latestKey)
    const size = source.bytes.byteLength
    if (this.count + (this.smallTextLane?.count ?? 0) >= MAX_ATTACHMENT_PICKER_FILES ||
        size + this.reservedBytes + (this.smallTextLane?.reservedBytes ?? 0) > MAX_ATTACHMENT_TOTAL_BYTES)
      throw new Error("文件解析队列已满，请稍后重试")
    // A short note can complete while an office library is parsing a large archive.
    if (this.smallTextLane && size <= 256 * 1024 && smallTextExtensions.has(extname(source.fileName).toLowerCase()))
      return this.smallTextLane.parse(source, maxLength, latestKey, includeImageBytes, signal, onPreview)
    return new Promise((resolve, reject) => {
      const cancel = () => this.cancel(job)
      const job: ParseJob = {
        requestId: this.nextRequestId++, source, size, maxLength, includeImageBytes, latestKey, onPreview,
        resolve, reject, cancelled: false,
        unsubscribe: () => signal?.removeEventListener("abort", cancel)
      }
      signal?.addEventListener("abort", cancel, { once: true })
      this.latestRequests.set(latestKey, job)
      this.queue.push(job)
      this.draining ??= Promise.resolve().then(() => this.drain())
    })
  }

  private detach(job: ParseJob): void {
    job.unsubscribe()
    if (this.latestRequests.get(job.latestKey) === job) this.latestRequests.delete(job.latestKey)
  }

  private cancel(job: ParseJob): void {
    this.detach(job)
    job.cancelled = true
    const index = this.queue.indexOf(job)
    if (index >= 0) this.queue.splice(index, 1)
    job.interrupt?.()
    job.reject(cancelledError())
  }

  cancelLatest(latestKey: string): void {
    this.smallTextLane?.cancelLatest(latestKey)
    const job = this.latestRequests.get(latestKey)
    if (job) this.cancel(job)
  }

  /** Only the active job transfers bytes to the worker and starts its execution deadline. */
  private async drain(): Promise<void> {
    while (this.queue.length) {
      const job = this.queue.shift()!
      this.active = job
      try {
        if (!this.worker) {
          const worker = await this.idle.open(this.workerFactory)
          const forget = () => { if (this.worker === worker) this.worker = null }
          worker.on("error", forget)
          worker.once("exit", forget)
          this.worker = worker
          if (!this.closing) {
            this.idle.watch(worker, () => {
              if (this.worker !== worker || this.active || this.queue.length) return false
              this.worker = null
              return true
            })
          }
          // The idle watcher adds a persistent message listener, which refs the port.
          worker.unref()
        }
        if (!job.cancelled) job.resolve(await this.execute(this.worker, job))
      } catch (error) {
        job.reject(error)
      } finally {
        this.detach(job)
        this.active = undefined
      }
    }
    this.draining = undefined
  }

  private async execute(worker: Worker, job: ParseJob): Promise<ParsedDocument> {
    const cancellation = new Int32Array(new SharedArrayBuffer(Int32Array.BYTES_PER_ELEMENT))
    let terminate = false
    let timer: NodeJS.Timeout
    const result = Promise.withResolvers<ParsedDocument>()
    const timeout = () => {
      terminate = true
      const error = new Error(`文件解析超时，已超过 ${this.requestTimeoutMs}ms`)
      error.name = FILE_ATTACHMENT_PARSE_TIMEOUT
      result.reject(error)
    }
    const receive = (response: FileAttachmentParserWorkerResponse) => {
      if (response.type !== "parse-result" || response.requestId !== job.requestId) return
      if (job.cancelled) return result.reject(cancelledError())
      if (!response.ok) {
        const error = new Error(response.error.message)
        error.name = response.error.code
        result.reject(error)
      } else if (!isBoundedParseResponse(response.attachment)) {
        result.reject(new Error("Parsed attachment response exceeds the IPC budget"))
      } else {
        const preview = response.preview ?? response.attachment
        if (job.onPreview && !response.attachment.fileInfoOnly && boundedDraftPreview(preview)) {
          const pdf = response.attachment.mimeType === "application/pdf" &&
            response.pdf instanceof ArrayBuffer && response.pdf.byteLength === job.size ? response.pdf : undefined
          job.onPreview(preview, pdf)
        }
        result.resolve(response.attachment)
      }
    }
    const exit = (code: number) => result.reject(new Error(`File attachment parser exited with code ${code}`))
    job.interrupt = () => {
      Atomics.store(cancellation, 0, 1)
      clearTimeout(timer)
      timer = setTimeout(timeout, 150)
      timer.unref()
    }
    worker.ref()
    worker.on("message", receive)
    worker.once("error", result.reject)
    worker.once("exit", exit)
    timer = setTimeout(timeout, this.requestTimeoutMs)
    timer.unref()
    try {
      worker.postMessage({ type: "parse", requestId: job.requestId, source: job.source,
        maxLength: job.maxLength, includeImageBytes: job.includeImageBytes,
        capturePreview: Boolean(job.onPreview), cancellationBuffer: cancellation.buffer }, [job.source.bytes])
      return await result.promise
    } catch (error) {
      if ((error as NodeJS.ErrnoException)?.code === "ERR_WORKER_OUT_OF_MEMORY")
        throw new Error("附件解析超过内存上限，请拆分文档后重试", { cause: error })
      throw error
    } finally {
      clearTimeout(timer)
      job.interrupt = undefined
      worker.off("message", receive)
      worker.off("error", result.reject)
      worker.off("exit", exit)
      worker.unref()
      if (terminate) {
        this.worker = null
        await worker.terminate()
      }
    }
  }

  async close(): Promise<void> {
    this.closing = true
    this.idle.stop()
    for (const job of this.latestRequests.values()) this.cancel(job)
    await Promise.all([this.draining, this.smallTextLane?.close(), this.idle.waitForRetirement()])
    const worker = this.worker
    this.worker = null
    if (worker) await worker.terminate()
  }
}

const clients = new Map<"upload" | "submission" | "preview", FileAttachmentParserClient>()

export function getFileAttachmentParserClient(purpose: "upload" | "submission" | "preview" = "upload"): FileAttachmentParserClient {
  let client = clients.get(purpose)
  if (!client) {
    client = new FileAttachmentParserClient(createBundledWorker, FILE_ATTACHMENT_PARSE_TIMEOUT_MS, purpose === "upload")
    clients.set(purpose, client)
  }
  return client
}

export async function closeFileAttachmentParserWorker(): Promise<void> {
  const active = [...clients.values()]
  clients.clear()
  await Promise.all(active.map(client => client.close()))
}
