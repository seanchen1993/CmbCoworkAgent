import { createHash, randomUUID } from "node:crypto"
import { setImmediate as yieldTask } from "node:timers/promises"
import type { Worker } from "node:worker_threads"
import {
  attachmentFileLimitError,
  MAX_ATTACHMENT_FILE_NAME_LENGTH,
  MAX_ATTACHMENT_TOTAL_BYTES
} from "../../shared/file-attachment"
import type { GrantedDocument } from "../attachment-reader/round"
import { FILE_ATTACHMENT_PARSE_TIMEOUT_MS } from "../file-attachment-parser/protocol"
import {
  DESKTOP_PROJECTION_VERSION,
  type IndexRequest,
  type IndexResponse
} from "./index-projection"

export { DESKTOP_PROJECTION_VERSION }
type File = { name: string; bytes: Uint8Array }

function validate(files: readonly File[]) {
  if (!files.length || files.length > 8) throw new Error("附件问答每次可使用 1 至 8 份文件")
  let total = 0
  for (const { name, bytes } of files) {
    if (
      !name ||
      name.length > MAX_ATTACHMENT_FILE_NAME_LENGTH ||
      /[\\/\p{Cc}:]/u.test(name) ||
      !(bytes instanceof Uint8Array) ||
      !bytes.byteLength
    )
      throw new Error("附件原件无效，请重新添加")
    const limit = attachmentFileLimitError(name, bytes.byteLength)
    if (limit) throw new Error(limit)
    if ((total += bytes.byteLength) > MAX_ATTACHMENT_TOTAL_BYTES)
      throw new Error("附件原始大小合计超过 100 MiB")
  }
}

async function parse(worker: Worker, file: File, signal: AbortSignal) {
  signal.throwIfAborted()
  const result = Promise.withResolvers<IndexResponse>()
  const abort = () => result.reject(signal.reason)
  const timeout = () => result.reject(new Error("附件索引超时，请缩小范围"))
  const deadline = performance.now() + FILE_ATTACHMENT_PARSE_TIMEOUT_MS
  const timer = setTimeout(timeout, FILE_ATTACHMENT_PARSE_TIMEOUT_MS)
  signal.addEventListener("abort", abort, { once: true })
  worker.once("message", result.resolve)
  try {
    // Never detach the retained original or send unrelated bytes from a pooled Buffer.
    const bytes = Uint8Array.from(file.bytes)
    worker.postMessage({ name: file.name, bytes } satisfies IndexRequest, [bytes.buffer])
    const response = await result.promise
    if (performance.now() > deadline) throw new Error("附件索引超时，请缩小范围")
    if ("error" in response)
      throw new Error(
        response.error === "limit"
          ? "附件索引超过安全上限，请缩小范围"
          : "无法核实附件正文或图片，请检查格式、编码、隐藏内容或选择其他文件"
      )
    return response
  } finally {
    clearTimeout(timer)
    signal.removeEventListener("abort", abort)
    worker.off("message", result.resolve)
  }
}

// Only cache raw parser output. Each consumer must restore and verify its own
// bytes first and receives a new document revision, round and cursor state.
type Parsed = Exclude<IndexResponse, { error: string }>
const parsedLimit = 16 * 1024 * 1024
const parsed = new Map<string, { result: Parsed; size: number; timer: NodeJS.Timeout }>()

function evict(key: string) {
  const previous = parsed.get(key)
  if (previous) clearTimeout(previous.timer)
  parsed.delete(key)
}

function remember(key: string, result: Parsed) {
  const { passages, figures, missing } = result.projection
  let size = 1024
  for (const p of passages) size += 192 + (p.text.length + p.location.length) * 2
  for (const f of figures) size += 128 + f.webp.byteLength
  for (const note of missing) size += 128 + note.length * 2
  if (size > parsedLimit) return
  evict(key)
  for (const old of parsed.keys()) {
    if (parsed.size < 4 && Array.from(parsed.values()).reduce((n, v) => n + v.size, size) <= parsedLimit) break
    evict(old)
  }
  const timer = setTimeout(() => evict(key), 45000)
  timer.unref()
  parsed.set(key, { result, size, timer })
}

async function keyOf(file: File, signal: AbortSignal) {
  const hash = createHash("sha256")
  const step = 1024 * 1024
  for (let i = 0; i < file.bytes.length; i += step) {
    if (i) await yieldTask()
    signal.throwIfAborted()
    hash.update(file.bytes.subarray(i, i + step))
  }
  return JSON.stringify([DESKTOP_PROJECTION_VERSION, file.name, hash.digest("hex")])
}

/** The desktop session owner reserves the single active group and verifies authority.
 * This adapter only sees the retained bytes. No original or filesystem path is returned. */
export async function indexDesktopDocuments(files: readonly File[], signal: AbortSignal, reuse = false) {
  signal.throwIfAborted()
  validate(files)
  const key = reuse && files.length === 1 ? await keyOf(files[0], signal) : undefined
  const hit = key ? parsed.get(key)?.result : undefined
  const { default: launch } = await import("./index-worker?nodeWorker")
  signal.throwIfAborted()
  const worker = hit ? undefined : launch({
    name: "desktop-attachment-index",
    resourceLimits: { maxOldGenerationSizeMb: 256, maxYoungGenerationSizeMb: 32, stackSizeMb: 4 }
  })
  // Keep the error listener until termination, including cancellation between jobs.
  const failed = new AbortController()
  const fail = () => failed.abort(new Error("附件索引任务异常结束"))
  worker?.on("error", fail)
  worker?.once("exit", fail)
  const parsing = AbortSignal.any([signal, failed.signal])
  const documents: (GrantedDocument & { textComplete: boolean })[] = []
  const missing: string[] = []
  const digests: string[] = []
  try {
    for (const file of files) {
      const value = hit ?? await parse(worker!, file, parsing)
      const { projection, digest, textComplete } = value
      if (key && !hit) {
        if (key !== JSON.stringify([DESKTOP_PROJECTION_VERSION, file.name, projection.sha256]))
          throw new Error("附件内容已变更，请重新添加")
        remember(key, value)
      }
      const { name, sha256, passages, figures, completeTail } = projection
      const ordinal = documents.length + 1
      for (const note of projection.missing) missing.push("附件 " + ordinal + "：" + note)
      digests.push(digest)
      documents.push({
        name,
        sha256,
        revision: randomUUID(),
        assertCurrent: () => signal.throwIfAborted(),
        completeTail,
        textComplete: textComplete === true,
        passages: passages.map(({ number, location, text }) => ({
          number,
          location,
          read: async () => text
        })),
        figures: figures.map(({ number, webp }) => ({
          number,
          size: webp.byteLength,
          readWebp: async () => reuse ? Uint8Array.from(webp) : webp
        }))
      })
    }
  } finally {
    await worker?.terminate()
  }
  signal.throwIfAborted()
  const commitment = createHash("sha256")
    .update(JSON.stringify([DESKTOP_PROJECTION_VERSION, digests]))
    .digest("hex")
  return { documents, missing, commitment }
}
