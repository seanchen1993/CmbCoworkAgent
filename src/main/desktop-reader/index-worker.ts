import { createHash } from "node:crypto"
import { parentPort } from "node:worker_threads"
import { renderPdfPage } from "../pdf-attachment"
import { wordEmfBudget } from "../word-emf-text"
import { renderWordEmf } from "./word-emf-image"
import {
  parseDesktopFigure,
  parseSourceProjection,
  ProjectionBudget,
  projectionLimit
} from "../attachment-reader/index-source"
import { FILE_ATTACHMENT_PARSE_TIMEOUT_MS } from "../file-attachment-parser/protocol"
import { MAX_ATTACHMENT_ARCHIVE_TOTAL_BYTES } from "../file-parser"
import { MAX_CHAT_IMAGE_REFERENCES } from "../../shared/file-attachment"
import {
  projectionDigest,
  type FigureRecord,
  type IndexRequest,
  type IndexResponse
} from "./index-projection"

const budget = new ProjectionBudget()
const port = parentPort!

async function index({ name, bytes, usage, target, word }: IndexRequest) {
  let exceeded = false
  try {
    const deadline = performance.now() + FILE_ATTACHMENT_PARSE_TIMEOUT_MS
    const sha256 = createHash("sha256").update(bytes).digest("hex")
    const check = () => {
      if (exceeded) throw new Error(projectionLimit)
      if (performance.now() > deadline) throw new Error("timeout")
    }
    const chargeEntry = (size: number, media: boolean) => {
      check()
      if (!usage || Atomics.load(usage, 0) + size > MAX_ATTACHMENT_ARCHIVE_TOTAL_BYTES) {
        exceeded = true
        throw new Error(projectionLimit)
      }
      Atomics.add(usage, 0, size)
      if (media) Atomics.add(usage, 1, 1)
    }
    if (target) {
      if (!usage || sha256 !== target.sha256) {
        port.postMessage({ error: "changed" } satisfies IndexResponse)
        return
      }
      if (target.pdfPage && (!/\.pdf$/i.test(name) || target.index < 0 || target.index >= target.count))
        throw new Error("invalid")
      const webp = target.pdfPage
        ? await renderPdfPage(Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength), target.index + 1, check)
        : target.emf
          ? await renderWordEmf(bytes, target.index, target.emf, chargeEntry, check)
          : await parseDesktopFigure(name, bytes, target.index, target.count, chargeEntry, check)
      check()
      if (target.pdfPage && webp.length > 2 * 1024 * 1024) throw new Error("尺寸超限")
      const pixels = Uint8Array.from(webp)
      port.postMessage({ pixels } satisfies IndexResponse, [pixels.buffer])
      return
    }
    if (word?.cached && word.cached.sha256 !== sha256) throw new Error("changed")
    const wordLayer = word && {
      texts: word.cached?.texts ?? new Map<number, string>(),
      reserve: word.cached ? undefined : wordEmfBudget(word.spent)
    }
    const structure: FigureRecord[] = []
    const resources = new Map<string, number>()
    const risks: string[] = []
    let textComplete = false
    const parsed = await parseSourceProjection(name, bytes, sha256, {
      budget,
      desktopCoverage(complete) {
        textComplete = complete
      },
      check,
      deferred: usage
        ? {
            chargeEntry,
            wordLayer,
            describeFigure(item, resource) {
              if (structure.length >= MAX_CHAT_IMAGE_REFERENCES) throw new Error(projectionLimit)
              if (resource && !resources.has(resource)) resources.set(resource, resources.size + 1)
              structure.push({
                ...item,
                figureId: structure.length + 1,
                ...(resource ? { resourceId: resources.get(resource) } : {})
              })
            }
          }
        : undefined,
      risk(kind) {
        risks.push(
          kind === "pdf"
            ? "PDF 文字层可能包含页面上不可见的文字。"
            : "幻灯片使用未裁剪的嵌入原图，可能包含裁剪区域之外的内容。"
        )
      }
    })
    for (const risk of risks) {
      if (!parsed.missing.some(note => note.includes(risk.replace(/。$/, "")))) parsed.missing.push(risk)
    }
    // Sharp buffers may be marked untransferable. Move only exact-sized owned buffers.
    const transfers = parsed.figures.map((figure) => {
      const webp = Uint8Array.from(figure.webp)
      figure.webp = webp
      return webp.buffer
    })
    if (usage) {
      // Word paragraph numbers also count empty paragraphs; range uses actual
      // indexed passage numbers, including every slice of an oversized paragraph.
      const ranges = new Map<string, [number, number]>()
      if (structure.some(row => row.indexedText)) {
        for (const { location, number } of parsed.passages) {
          const paragraph = location.split("，", 1)[0]
          const range = ranges.get(paragraph)
          if (range) range[1] = number
          else ranges.set(paragraph, [number, number])
        }
      }
      let candidate = 0
      const order = parsed.wordDrawingOrder
      if (structure.length !== (order?.length ?? parsed.candidates)) throw new Error("invalid")
      for (const row of structure) {
        if (row.indexedText) {
          row.textRange = ranges.get(row.location)
          if (!row.textRange) throw new Error("invalid")
        }
        const reason = order?.[row.figureId - 1]
        if (reason) row.unavailable ??= reason
        else row.candidate = candidate++
      }
      if (candidate !== parsed.candidates) throw new Error("invalid")
    }
    const projection = { ...parsed, name, sha256, ...(usage ? { structure } : {}) }
    const digest = projectionDigest(projection)
    const texts = word?.cached ? undefined : wordLayer?.texts
    port.postMessage({ projection, digest, textComplete, texts } satisfies IndexResponse, transfers)
    port.once("message", index)
  } catch (error) {
    const message = error instanceof Error ? error.message : ""
    const limit = exceeded || message === projectionLimit
    const dimensions = target && (message === "尺寸超限" || message.includes("pixel limit"))
    port.postMessage({
      error: limit ? "limit" : dimensions ? "dimensions" : "invalid"
    } satisfies IndexResponse)
  }
}

port.once("message", index)
