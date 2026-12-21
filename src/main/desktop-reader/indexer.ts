import { createHash, randomUUID } from "node:crypto"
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

/** The desktop session owner reserves the single active group and verifies authority.
 * This adapter only sees the retained bytes. No original or filesystem path is returned. */
export async function indexDesktopDocuments(files: readonly File[], signal: AbortSignal) {
  signal.throwIfAborted()
  validate(files)
  const { default: launch } = await import("./index-worker?nodeWorker")
  signal.throwIfAborted()
  const worker = launch({
    name: "desktop-attachment-index",
    resourceLimits: { maxOldGenerationSizeMb: 256, maxYoungGenerationSizeMb: 32, stackSizeMb: 4 }
  })
  // Keep the error listener until termination, including cancellation between jobs.
  const failed = new AbortController()
  const fail = () => failed.abort(new Error("附件索引任务异常结束"))
  worker.on("error", fail)
  worker.once("exit", fail)
  const parsing = AbortSignal.any([signal, failed.signal])
  const documents: GrantedDocument[] = []
  const missing: string[] = []
  const digests: string[] = []
  try {
    for (const file of files) {
      const { projection, digest } = await parse(worker, file, parsing)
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
        passages: passages.map(({ number, location, text }) => ({
          number,
          location,
          read: async () => text
        })),
        figures: figures.map(({ number, webp }) => ({
          number,
          size: webp.byteLength,
          readWebp: async () => webp
        }))
      })
    }
  } finally {
    await worker.terminate()
  }
  signal.throwIfAborted()
  const commitment = createHash("sha256")
    .update(JSON.stringify([DESKTOP_PROJECTION_VERSION, digests]))
    .digest("hex")
  return { documents, missing, commitment }
}
