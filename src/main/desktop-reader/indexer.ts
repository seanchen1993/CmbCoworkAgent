import { createHash, randomUUID } from "node:crypto"
import type { Worker } from "node:worker_threads"
import {
  attachmentFileLimitError,
  MAX_ATTACHMENT_FILE_NAME_LENGTH,
  MAX_ATTACHMENT_TOTAL_BYTES
} from "../../shared/file-attachment"
import type { FileAttachment } from "../../shared/file-attachment"
import type { GrantedDocument } from "../attachment-reader/round"
import { FILE_ATTACHMENT_PARSE_TIMEOUT_MS } from "../file-attachment-parser/protocol"
import {
  DESKTOP_PROJECTION_VERSION,
  wordTextVersion,
  type WordLayer,
  type FigureRecord,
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

async function parse(
  worker: Worker,
  file: File,
  signal: AbortSignal,
  usage?: IndexRequest["usage"],
  target?: IndexRequest["target"],
  word?: WordLayer
) {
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
    worker.postMessage({ name: file.name, bytes, usage, target, word } satisfies IndexRequest, [
      bytes.buffer
    ])
    const response = await result.promise
    if (performance.now() > deadline) throw new Error("附件索引超时，请缩小范围")
    if ("error" in response) {
      if (response.error === "changed") throw new Error("附件内容已变更，请重新添加")
      if (response.error === "limit") throw new Error("附件索引超过安全上限，请缩小范围")
      if (target)
        throw new UnavailableFigure(
          response.error === "dimensions" ? "尺寸超限" : "无法核实原件或解码图片"
        )
      throw new Error("无法核实附件正文或图片，请检查格式、编码、隐藏内容或选择其他文件")
    }
    return response
  } finally {
    clearTimeout(timer)
    signal.removeEventListener("abort", abort)
    worker.off("message", result.resolve)
  }
}

export class UnavailableFigure extends Error {}

export type DeferredIndex = {
  legacyWord?: boolean
  word?: WordLayer
  usage: NonNullable<IndexRequest["usage"]>
  load(signal: AbortSignal): Promise<Uint8Array>
  check(): void
}

async function withWorker<T>(
  signal: AbortSignal,
  run: (worker: Worker, parsing: AbortSignal) => Promise<T>
) {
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
  try {
    return await run(worker, parsing)
  } finally {
    await worker.terminate()
  }
}

// Capture only verified coordinates and a grant-bound loader, never the raw index request.
function deferredFigure(
  grant: DeferredIndex,
  name: string,
  sha256: string,
  count: number,
  row: FigureRecord
) {
  const index = row.candidate
  return {
    number: row.figureId,
    async readWebp(signal?: AbortSignal) {
      if (!signal || index === undefined || row.unavailable) throw new Error("图片不可用")
      signal.throwIfAborted()
      grant.check()
      const bytes = await grant.load(signal)
      signal.throwIfAborted()
      grant.check()
      validate([{ name, bytes }])
      const result = await withWorker(signal, (worker, parsing) => {
        grant.check()
        return parse(worker, { name, bytes }, parsing, grant.usage, { sha256, index, count })
      })
      signal.throwIfAborted()
      grant.check()
      if (!("pixels" in result)) throw new Error("图片不可用")
      return result.pixels
    }
  }
}

/** Only the current grant may retain a parsed projection, even for identical input. */
export async function indexDesktopDocuments(
  files: readonly File[],
  signal: AbortSignal,
  deferred?: DeferredIndex
) {
  signal.throwIfAborted()
  validate(files)
  if (deferred && files.length !== 1) throw new Error("无法核实附件来源")
  const documents: (GrantedDocument & {
    textComplete: boolean
    structure?: FigureRecord[]
    structurePartial?: boolean
    visibleSheetCount?: number
    wordDrawingOrder?: FileAttachment["wordDrawingOrder"]
  })[] = []
  const missing: string[] = []
  const digests: string[] = []
  await withWorker(signal, async (worker, parsing) => {
    for (const file of files) {
      deferred?.check()
      const word = deferred && !deferred.legacyWord && wordTextVersion(file.name)
        ? (deferred.word ??= { spent: new Int32Array(new SharedArrayBuffer(4)) })
        : undefined
      const value = await parse(worker, file, parsing, deferred?.usage, undefined, word)
      if (!("projection" in value)) throw new Error("无法核实附件来源")
      const { projection, digest, textComplete } = value
      // Another recipient may evict the single heavy index between two tool calls.
      // Retain only verified text for this grant, never the inflated vector pages.
      if (word && value.texts?.size) {
        deferred?.check()
        word.cached = { sha256: projection.sha256, texts: value.texts }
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
        wordDrawingOrder: projection.wordDrawingOrder,
        passages: passages.map(({ number, location, text }) => ({
          number,
          location,
          read: async () => text
        })),
        structure: projection.structure,
        structurePartial: projection.structurePartial,
        visibleSheetCount: projection.visibleSheetCount,
        figures:
          deferred && projection.structure
            ? projection.structure.map((row) =>
                deferredFigure(deferred, name, sha256, projection.candidates!, row)
              )
            : figures.map(({ number, webp }) => ({
                number,
                size: webp.byteLength,
                readWebp: async () => webp
              }))
      })
    }
  })
  signal.throwIfAborted()
  const commitment = createHash("sha256")
    .update(JSON.stringify([DESKTOP_PROJECTION_VERSION, digests]))
    .digest("hex")
  return { documents, missing, commitment }
}
