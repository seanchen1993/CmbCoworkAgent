import { createHash, randomUUID } from "node:crypto"
import { AsyncKeyedLock } from "./ipc/async-keyed-lock"
import type { PreviewFigure, PreviewPixels } from "../shared/attachment-preview"
import {
  attachmentFileLimitError,
  documentFigureNumber,
  readableAttachmentName,
  MAX_ATTACHMENT_FILE_NAME_LENGTH,
  MAX_CHAT_IMAGE_REFERENCES
} from "../shared/file-attachment"
import type { DraftDocumentSnapshot, DraftExcerpt } from "../shared/file-jobs"
import { selectPreviewFigures, validatePreviewQuery, withPreviewRead } from "./attachment-preview"
import { decodePreviewImage } from "./chat-image-decoder"
import { getFileAttachmentParserClient } from "./file-attachment-parser/client"
import type { FileAttachmentParserSource } from "./file-attachment-parser/protocol"

/** One admitted, immutable draft. Only the ordinal map survives a completed read.
 * No path, display text, PDF copy, decoded image or model data is cached here. */
export class DeferredPreview {
  private readonly id = randomUUID()
  private readonly controller = new AbortController()
  private count = 0
  private order?: DraftDocumentSnapshot["wordDrawingOrder"]
  private reading?: Promise<DraftDocumentSnapshot>
  private grant?: { bytes: Uint8Array; check: () => void }

  constructor(
    private readonly name: string,
    bytes: Uint8Array,
    check: () => void
  ) {
    if (
      !name ||
      name.length > MAX_ATTACHMENT_FILE_NAME_LENGTH ||
      /[\\/:\0]/.test(name) ||
      attachmentFileLimitError(name, bytes.byteLength)
    )
      throw new Error("预览文件无效")
    this.grant = { bytes, check }
  }

  dispose() {
    this.controller.abort()
    this.grant = undefined
    this.count = 0
    this.order = undefined
  }

  private assertCurrent() {
    const grant = this.grant
    if (!grant) throw this.controller.signal.reason
    grant.check()
    this.controller.signal.throwIfAborted()
    return grant.bytes
  }

  // The shared queue also serves history and Bot previews. Settle a revoked
  // caller immediately even when a different document is holding the slot.
  private async queued<T>(run: () => Promise<T>) {
    const { signal } = this.controller
    const cancelled = Promise.withResolvers<never>()
    const abort = () => cancelled.reject(signal.reason)
    signal.addEventListener("abort", abort, { once: true })
    try {
      return await Promise.race([withPreviewRead(run), cancelled.promise])
    } finally {
      signal.removeEventListener("abort", abort)
    }
  }

  private source(): FileAttachmentParserSource {
    const bytes = this.assertCurrent()
    return {
      kind: "bytes",
      fileName: this.name,
      bytes: Uint8Array.from(bytes).buffer,
      chatFile: true,
      fairText: true,
      deferredPreview: true,
      // Workbook visibility checks must run even when no excerpts will be published.
      ...(/\.xls[xm]?$/i.test(this.name) ? { localExcerpt: true } : {})
    }
  }

  private figures(): PreviewFigure[] {
    return Array.from({ length: this.count }, (_, figureIndex) => ({
      id: this.id + "/" + figureIndex,
      group: this.name,
      filename: readableAttachmentName(this.name) + " · 图 " + documentFigureNumber(this.order, figureIndex),
      figureIndex,
      available: true
    }))
  }

  async read(capture?: (excerpt: DraftExcerpt) => void): Promise<DraftDocumentSnapshot> {
    this.assertCurrent()
    this.reading ??= this.queued(async () => {
      const source = this.source()
      // Build selection evidence only when opening a live draft. Never expose
      // the search index, workbook or parser proof through the preview IPC.
      if (capture) source.localExcerpt = true
      let excerpt: DraftExcerpt | undefined
      let snapshot: DraftDocumentSnapshot | undefined
      const parsed = await getFileAttachmentParserClient("preview")
        .parse(
          source,
          undefined,
          this.id,
          false,
          this.controller.signal,
          ({ content, truncated, figureAnchors, visualNotice, excerpt: passages }, pdf) => {
            excerpt = passages
            snapshot = { content, truncated, figureAnchors, visualNotice, pdf }
          }
        )
        .catch(() => null)
      this.assertCurrent()
      if (!parsed) {
        return {
          content: "",
          truncated: false,
          unavailable: "文档预览失败，请重试或检查原件是否加密、损坏或超过处理上限。"
        }
      }
      if (parsed.fileInfoOnly) {
        return {
          content: "",
          truncated: false,
          unavailable: /\.doc$/i.test(this.name)
            ? "请用 Word 或 WPS 另存为 .docx 后重新添加。"
            : "暂时无法预览此文件，请检查文件格式或使用本机应用打开。"
        }
      }
      const count = parsed.embeddedImageCount ?? 0
      const order = parsed.wordDrawingOrder
      if (
        !snapshot ||
        !Number.isSafeInteger(count) ||
        count < 0 ||
        count > MAX_CHAT_IMAGE_REFERENCES ||
        (order && order.filter((reason) => reason === null).length !== count)
      )
        throw new Error("无法核实文档预览，请重新打开。")
      if (capture && excerpt) {
        if (excerpt.parserVersion !== 1 ||
            excerpt.sha256 !== createHash("sha256").update(this.assertCurrent()).digest("hex"))
          throw new Error("无法核实文档选区，请重新打开。")
        capture(excerpt)
      }
      this.count = count
      this.order = order?.slice()
      return { ...snapshot, wordDrawingOrder: order, deferredFigures: this.figures() }
    }).finally(() => {
      this.reading = undefined
    })
    const snapshot = await this.reading
    this.assertCurrent()
    return snapshot
  }

  async pixels(query: PreviewPixels): Promise<PreviewFigure[]> {
    this.assertCurrent()
    if (query?.kind !== "thumbnail" && query?.kind !== "full") throw new Error("图片预览请求无效")
    validatePreviewQuery(query)
    const selected = selectPreviewFigures(this.figures(), query)
    const thumbnail = query.kind === "thumbnail"
    const maxBytes = thumbnail ? 64 * 1024 : 2 * 1024 * 1024
    const result = await this.queued(async () => {
      this.assertCurrent()
      const sources = Array.from({ length: this.count }, (_, index) => index)
      const page: PreviewFigure[] = []
      // One bounded extraction at a time. A damaged or oversize part must not
      // invalidate its neighbours or exhaust their combined worker transfer budget.
      for (const item of selected) {
        const index = item.figureIndex!
        const source = this.source()
        const parsed = await getFileAttachmentParserClient("preview")
          .parse(
            source,
            1,
            this.id,
            { indices: [index], count: this.count, sources },
            this.controller.signal
          )
          .catch(() => null)
        this.assertCurrent()
        const image = parsed?.documentImages?.[0]
        if (image && image.index === index && image.sourceIndex === index) {
          const decoded = await decodePreviewImage(
            "preview" + image.extension,
            image.bytes,
            { thumbnail, maxBytes },
            this.controller.signal
          ).catch(() => null)
          this.assertCurrent()
          if (decoded?.data?.length && decoded.data.length <= maxBytes) {
            const url = "data:image/webp;base64," + Buffer.from(decoded.data).toString("base64")
            page.push({ ...item, url })
            continue
          }
        }
        page.push({ ...item, available: false })
      }
      return page
    })
    this.assertCurrent()
    return result
  }
}

// Serialize restoration as well as parsing so queued previews hold no source bytes.
// Figure selectors are only meaningful after rechecking the owning message and its original.
const restores = new AsyncKeyedLock({ maxWaitersTotal: 32, label: "History preview" })

export function withHistoryPreview<T>(
  load: () => Promise<{ name: string; bytes: Uint8Array; check: () => void }>,
  position: number,
  run: (preview: DeferredPreview, figureId: (index: number) => string) => Promise<T>
) {
  return restores.withKey("original", async () => {
    const { name, bytes, check } = await load()
    check()
    const preview = new DeferredPreview(name, bytes, check)
    try {
      const digest = createHash("sha256").update(bytes).digest("hex")
      const output = await run(preview, index => `source:${position}:${digest}:${index}`)
      check()
      return output
    } finally {
      preview.dispose()
    }
  })
}
