import { captionKey } from "../word-caption"
import { checkFileInputBytes } from "../../shared/file-program-limits"
import { createHash, randomUUID } from "node:crypto"
import type { ImageInputLimits } from "../../shared/chat-image-budget"
import { readTable, type TableRequest } from "./table"
import type { FigureRecord } from "./index-projection"
import {
  isWordDrawingOrder,
  MAX_ATTACHMENT_PICKER_FILES,
  MAX_CHAT_IMAGE_REFERENCES,
  type FileAttachment
} from "../../shared/file-attachment"
import {
  AttachmentReadRound,
  READ_TEXT,
  VIEW_IMAGE,
  toolCost,
  type DesktopPages
} from "../attachment-reader/round"
import { indexDesktopDocuments, UnavailableFigure, type DeferredIndex } from "./indexer"
import { collectReviewPages, NoPageText, type ReviewPage } from "./review-pages"

type InlineSource = {
  name: string
  position: number
  batch?: number
  reference?: string
  originalPosition?: number
  textOnly?: boolean
  /** Number of extractable figures, never an authorization to view them. */
  imageCount: number
  unscanned?: true
  legacyWord?: boolean
  wordPictures?: boolean
  size?: number
  wordDrawingOrder?: FileAttachment["wordDrawingOrder"]
  load(signal: AbortSignal): Promise<Uint8Array>
}
type Input = {
  threadId: string
  source: "desktop" | "bot"
  groupRecipient?: string
  modelId: string
  routeFingerprint: string
  vision: boolean
  currentSlots?: number
  incompleteBatch?: boolean
  hasDirectText?: boolean
  /** Host-only current projections. Never restore direct text on follow-up. */
  files: readonly InlineSource[]
  assertCurrent(): void
}
export type InlineRead = {
  position: number
  op: "structure" | "directory" | "tail" | "search" | "range" | "image" | "table" | "page"
  page?: number
  table?: TableRequest
  query?: string
  range?: [number, number]
  cursor?: string
  figureId?: number
}

export interface InlineDocuments extends Omit<Input, "files"> {
  files: readonly Omit<InlineSource, "load">[]
  /** A checkpoint can only narrow the current, independently verified directory. */
  directoryKey?: string
  notice?(message: string): void
  review?(
    signal: AbortSignal,
    positions?: readonly number[],
    pageUnits?: number
  ): Promise<ReviewPage[]>
  /** Host-only, after fresh whole-file consent. Never serialize this capability. */
  authorizedOriginal?(position:number,signal:AbortSignal):Promise<Uint8Array>
  read(
    args: InlineRead, signal: AbortSignal, room?: number, limits?: ImageInputLimits
  ): Promise<{ text: string; image?: string }>
}

const invalid = "无法核对附件来源或读取权限，请重新添加文件"
const noRoom = "当前上下文放不下这段内容，请检索关键字或缩小范围"
// A bound on a single in-memory tool message. It is not a turn counter.
const maxMessage = 256 * 1024

// Count original references once, independently of pagination and deduplicated media.
// A caption between two drawings is one number, not proof of either association.
function wordImageSummary(rows: FigureRecord[], inspected: Map<number, string>) {
  const formats = new Map<string, number>()
  const numbers = new Set<string>()
  const groups: Record<"unchecked" | "decoded" | "textOnly" | "unavailable", number[]> = {
    unchecked: [], decoded: [], textOnly: [], unavailable: []
  }
  for (const row of rows) {
    formats.set(row.format, (formats.get(row.format) ?? 0) + 1)
    for (const caption of row.captions ?? (row.caption ? [row.caption] : [])) {
      const number = captionKey(caption)
      if (number) numbers.add(number)
    }
    const observed = inspected.get(row.figureId)
    const group = row.textRange && (row.unavailable || observed) ? "textOnly" : row.unavailable || observed ? "unavailable"
      : observed === "" ? "decoded" : "unchecked"
    groups[group].push(row.figureId)
  }
  return {
    distinctCaptionNumberCount: numbers.size,
    formatCounts: Object.fromEntries(formats),
    ...Object.fromEntries(Object.entries(groups).map(([key, figureIds]) =>
      [key, { count: figureIds.length, figureIds }]))
  }
}

// File pages are independent of the legacy, sparse graphic candidate list.
function pageSummary(doc: Cached["document"]) {
  const starts = doc.pageStarts
  if (!starts || !doc.pageCount) return undefined
  let pagesWithText = 0
  for (const [i, start] of starts.entries()) {
    if (start < (starts[i + 1] ?? doc.passages.length + 1)) pagesWithText++
  }
  return { pageCount: doc.pageCount, indexedPageCount: starts.length, pagesWithText }
}

type Cached = {
  key: symbol
  document: Awaited<ReturnType<typeof indexDesktopDocuments>>["documents"][number]
  gaps: string[]
  timer: NodeJS.Timeout
  signal: AbortSignal
}
// The directory is cheap. Only a real tool call loads a saved version.
// Keep at most one index, never an open file or a renderer-selected path.
let cached: Cached | undefined
// Private and group Bots can request material concurrently. Bound peak worker
// memory without treating another recipient's read as an authorization failure.
let previousRead = Promise.resolve()
function drop() {
  if (cached) {
    clearTimeout(cached.timer)
    cached = undefined
  }
}

export type SessionBatch = Input & { submission: string }

/** One turn-local directory and cache. The newest batch keeps the positions
 * of the submitted message. Older grants never replace current positions.
 * A stable opaque reference distinguishes revisions even if positions move. */
export function createSessionDocuments(batches: readonly SessionBatch[]) {
  const [latest, ...earlier] = batches
  if (!latest) return
  if (!earlier.length && !latest.files.some(file => file.unscanned)) return createInlineDocuments(latest)
  const checks = new Set(batches.map(batch => batch.assertCurrent))
  const seen = new Set<string>()
  let position = Math.max(...latest.files.map(file => file.position), latest.currentSlots ?? 0)
  const files = batches.flatMap((batch, index) => {
    if (!batch.submission || seen.has(batch.submission) ||
        batch.threadId !== latest.threadId || batch.source !== latest.source ||
        batch.modelId !== latest.modelId || batch.routeFingerprint !== latest.routeFingerprint ||
        !batch.files.length || batch.files.length > MAX_ATTACHMENT_PICKER_FILES ||
        // A delegated Bot can combine originals and directly sent text files.
        // These are lazy references. Keep the eight-file limit for indexed inputs.
        (batch.files.length > 8 && (batch.source !== "bot" || batch.files.some(file => !file.unscanned))) ||
        new Set(batch.files.map(file => file.position)).size !== batch.files.length)
      throw new Error(invalid)
    seen.add(batch.submission)
    return batch.files.map(file => {
      if (!Number.isSafeInteger(file.position) || file.position < 1 || (index && !file.unscanned)) throw new Error(invalid)
      return {
        ...file,
        position: index ? ++position : file.position,
        batch: index,
        originalPosition: file.position,
        reference: createHash("sha256").update(JSON.stringify([
          batch.threadId, batch.submission, file.position
        ])).digest("hex").slice(0, 16),
        textOnly: !batch.vision
      }
    })
  })
  return openDirectory({
    ...latest, files,
    assertCurrent() {
      for (const check of checks) check()
    }
  })
}

export function createInlineDocuments(input: Input): InlineDocuments {
  if (input.files.length > 8) throw new Error(invalid)
  return openDirectory(input)
}

function openDirectory(input: Input): InlineDocuments {
  const { threadId, source, modelId, routeFingerprint, vision } = input
  const loaders = input.files.map((file) => file.load)
  const files = input.files.map(
    ({ name, position, imageCount, wordDrawingOrder, unscanned, size, batch, reference, originalPosition, textOnly }) => ({
      ...(batch !== undefined ? { batch, reference, originalPosition, textOnly } : {}),
      name,
      position,
      imageCount,
      unscanned,
      size,
      ...(wordDrawingOrder ? { wordDrawingOrder: [...wordDrawingOrder] } : {})
    })
  )
  if (
    !threadId ||
    !modelId ||
    !routeFingerprint ||
    !files.length ||
    new Set(files.map((f) => f.position)).size !== files.length ||
    files.some(
      (f) =>
        !Number.isSafeInteger(f.position) ||
        f.position < 1 ||
        !Number.isSafeInteger(f.imageCount) ||
        f.imageCount < 0 ||
        (f.unscanned &&
          (f.imageCount !== 0 || !!f.wordDrawingOrder || /[\\/:\p{Cc}]/u.test(f.name))) ||
        (f.size !== undefined && (!Number.isSafeInteger(f.size) || f.size <= 0)) ||
        (f.wordDrawingOrder &&
          (!isWordDrawingOrder(f.wordDrawingOrder) ||
            f.wordDrawingOrder.filter((reason) => reason === null).length !== f.imageCount))
    )
  )
    throw new Error(invalid)
  const keys = files.map(() => Symbol())
  // Keep cursors and bounded, completed tool results local to this grant.
  const grants: (DeferredIndex | undefined)[] = input.files.map((file, i) => file.unscanned ? {
    usage: new Int32Array(new SharedArrayBuffer(8)),
    load: loaders[i],
    legacyWord: file.legacyWord,
    wordPictures: vision && !file.textOnly && file.wordPictures,
    check: () => assertCurrent()
  } : undefined)
  const inspected = files.map(() => new Map<number, string>())
  const pages: DesktopPages[] = files.map(() => ({ ref: randomUUID(), cursors: new Map() }))
  const projections = new Map<number, string>()
  const repeated = new Map<string, { text: string; cost: number }>()
  let replayBytes = 0
  let revoked = false
  const assertCurrent = () => {
    if (revoked) throw new Error(invalid)
    try {
      if (process.env.CMB_DESKTOP_ATTACHMENT_QA_DISABLED === "1") throw new Error(invalid)
      input.assertCurrent()
    } catch (error) {
      revoked = true
      if (cached && keys.includes(cached.key)) drop()
      repeated.clear()
      grants.fill(undefined)
      for (const page of pages) page.cursors.clear()
      throw error
    }
  }
  async function withIndex<T>(i: number, signal: AbortSignal, run: (index: Cached) => Promise<T>) {
    assertCurrent()
    signal.throwIfAborted()
    const key = keys[i]
    const previous = previousRead
    const next = Promise.withResolvers<void>()
    previousRead = next.promise
    // Release this waiter immediately on cancellation without allowing a
    // later request to overtake the active worker.
    const cancelled = Promise.withResolvers<never>()
    const stop = () => cancelled.reject(signal.reason)
    signal.addEventListener("abort", stop, { once: true })
    try {
      await Promise.race([previous, cancelled.promise])
    } catch (error) {
      void previous.then(() => next.resolve())
      throw error
    } finally {
      signal.removeEventListener("abort", stop)
    }
    const abort = () => {
      if (cached?.key === key) drop()
    }
    signal.addEventListener("abort", abort, { once: true })
    try {
      signal.throwIfAborted()
      assertCurrent()
      if (cached?.key !== key || cached.signal.aborted) {
        drop()
        const file = files[i]
        const bytes = await loaders[i](signal)
        if (file.size !== undefined && file.size !== bytes.length) throw new Error(invalid)
        signal.throwIfAborted()
        assertCurrent()
        const indexed = await indexDesktopDocuments(
          [{ name: file.name, bytes }],
          signal,
          grants[i]
        )
        signal.throwIfAborted()
        assertCurrent()
        if (
          indexed.documents.length !== 1 ||
          (file.unscanned
            ? !indexed.documents[0].structure
            : indexed.documents[0].figures.length !== file.imageCount ||
              JSON.stringify(indexed.documents[0].wordDrawingOrder) !==
                JSON.stringify(file.wordDrawingOrder))
        )
          throw new Error(invalid)
        if (projections.has(i) && projections.get(i) !== indexed.commitment)
          throw new Error(invalid)
        projections.set(i, indexed.commitment)
        const timer = setTimeout(() => {
          if (cached?.key === key) drop()
        }, 60000)
        timer.unref()
        cached = {
          key,
          signal,
          document: indexed.documents[0],
          gaps: indexed.missing.map((note) =>
            note.replace(/^附件 1：/, "附件 " + file.position + "：")
          ),
          timer
        }
      }
      cached.timer.refresh()
      const result = await run(cached)
      signal.throwIfAborted()
      assertCurrent()
      return result
    } finally {
      if (signal.aborted && cached?.key === key) drop()
      signal.removeEventListener("abort", abort)
      next.resolve()
    }
  }

  async function review(signal: AbortSignal, positions?: readonly number[], pageUnits?: number) {
    const result: ReviewPage[] = []
    for (const [i, file] of files.entries()) {
      if (positions && !positions.includes(file.position)) continue
      await withIndex(i, signal, async ({ document }) => {
        if (!document.passages.length && document.pageStarts && document.pageCount)
          throw new NoPageText(document.pageCount, document.pageStarts.length)
        const first = result.length
        await collectReviewPages(
          result,
          file.position,
          { ...document, assertCurrent: () => signal.throwIfAborted() },
          signal,
          pageUnits
        )
        const coverage = pageSummary(document)
        if (coverage) result[first].coverage = coverage
      })
    }
    return result
  }

  function gap(position: number, figureId: number, unavailable: string, textRange?: [number, number]) {
    const text = JSON.stringify({
      position,
      figureId,
      unavailable,
      textRange,
      note: textRange ? "仅有所在段落的文字线索，不能据此推测画面。"
        : "该图未读取，不能用其他图片代替或推测其内容。"
    })
    return { text }
  }

  function structure(i: number, args: InlineRead, { document, gaps }: Cached, remaining: number, state: DesktopPages) {
    const rows = document.structure
    if (!rows) throw new Error(invalid)
    const { ref, cursors } = state
    const query = args.query && captionKey(args.query, true)
    if (args.query !== undefined && !query) throw new Error(invalid)
    const key = JSON.stringify([ref, "structure", query])
    const from = args.cursor ? cursors.get(args.cursor) : undefined
    if (args.cursor && (!from || from.key !== key)) throw new Error(invalid)
    if (args.cursor) cursors.delete(args.cursor)
    // A drawing can carry conflicting captions. Match every candidate but
    // emit each original object once and show the caption that actually matched.
    const matches = query
      ? rows.flatMap((row) => {
          const candidates = row.captions ?? (row.caption ? [row.caption] : [])
          const caption = candidates.find(
            (value) => captionKey(value) === query
          )
          return caption ? [{ ...row, caption }] : []
        })
      : rows
    const offset = from?.offset ?? 0
    const cursor = randomUUID()
    const partial = document.structurePartial
    const pdf = /\.pdf$/i.test(document.name)
    const textOnlyFormat = /\.(?:rtf|doc|ppt|xlsb?)$/i.test(document.name)
    const names = document.tables?.map(sheet => sheet.name)
    const summary = {
      position: args.position,
      ...pageSummary(document),
      wordImages: !query && !partial && rows.length && /\.doc[xm]$/i.test(document.name)
        ? wordImageSummary(rows, inspected[i]) : undefined,
      ...(pdf
        ? {
            originalImageCount: null,
            indexedRenderablePageCount: rows.length,
            partial: !!partial,
            note: "只列含非文字对象的候选页，不能统计内嵌图数。按文件页序用 page。"
          }
        : partial || textOnlyFormat
          ? { originalImageCount: null, indexedImageCount: rows.length }
          : { originalImageCount: rows.length }),
      ...(textOnlyFormat && !rows.length
        ? { note: "此格式仅提取文字，未统计原文件中的图片。" } : {}),
      ...(/\.(doc[xm]|pp[ts][xm]|xls[xm])$/i.test(files[i].name)
        ? {
            uniqueResourceCount: partial
              ? null
              : new Set(rows.flatMap((r) => (r.resourceId ? [r.resourceId] : []))).size
          }
        : {}),
      lastPassage: document.passages.at(-1)?.number,
      visibleSheetCount: document.visibleSheetCount,
      ...(names && names.length > 1 && toolCost("", JSON.stringify(names)) < Math.min(1800, remaining / 2)
        ? { visibleSheets: names } : {}),
      ...(query
        ? { matchCount: matches.length, ambiguous: matches.length !== 1 || !!matches[0]?.ambiguous }
        : {}),
      ...(gaps.length ? { warnings: gaps } : {})
    }
    const records: Array<Record<string, unknown>> = []
    let text = JSON.stringify({ ...summary, records: [], end: true })
    let next = offset
    for (const row of matches.slice(offset)) {
      const observed = inspected[i].get(row.figureId)
      const unavailable = row.unavailable || observed || undefined
      records.push({
        figureId: row.figureId,
        format: row.format,
        location: row.location,
        textRange: row.textRange,
        resourceId: row.resourceId,
        caption: row.caption,
        captions: row.captions,
        ambiguous: row.ambiguous,
        ...(row.indexedText && !unavailable ? { region: "Word 可见裁剪区" } : {}),
        status: unavailable ? "unavailable" : observed === "" ? "decoded" : "unchecked",
        unavailable
      })
      const end = next + 1 === matches.length
      const encode = () => JSON.stringify({ ...summary, records, end, cursor: end ? undefined : cursor })
      const limit = Math.min(4096, remaining)
      let trial = encode()
      // A narrow window must still admit the original record and continuation.
      if (next === offset && summary.wordImages && toolCost("x".repeat(36), trial) > limit) {
        summary.wordImages = undefined
        trial = encode()
      }
      if (toolCost("x".repeat(36), trial) > limit) {
        if (next === offset) throw new Error(noRoom)
        break
      }
      text = trial
      next++
    }
    if (toolCost("x".repeat(36), text) > remaining) throw new Error(noRoom)
    if (next < matches.length) cursors.set(cursor, { key, offset: next })
    return { text }
  }

  async function read(
    args: InlineRead, signal: AbortSignal, room?: number, limits?: ImageInputLimits
  ) {
    const remaining = Math.min(room ?? maxMessage, maxMessage)
    if (!Number.isSafeInteger(remaining) || remaining < 512) throw new Error(noRoom)
    const i = files.findIndex((f) => f.position === args.position)
    const image = args.op === "image"
    if (i < 0 || (image && files[i].textOnly)) throw new Error(invalid)
    const order = files[i].wordDrawingOrder
    const ordinal = args.figureId ?? 0
    const byPage = args.page !== undefined
    if (byPage) {
      if (!files[i].unscanned || (!image && args.op !== "page") ||
          !Number.isSafeInteger(args.page) || args.page! < 0 ||
          args.figureId !== undefined || args.range || args.query !== undefined ||
          (image && (!vision || !/\.pdf$/i.test(files[i].name)))) throw new Error(invalid)
    } else if (args.op === "page") throw new Error(invalid)
    if (
      image && !byPage &&
      (!vision ||
        !Number.isSafeInteger(ordinal) ||
        ordinal < 1 ||
        ordinal >
          (files[i].unscanned ? MAX_CHAT_IMAGE_REFERENCES : (order?.length ?? files[i].imageCount)))
    )
      throw new Error(invalid)
    if (
      (args.cursor !== undefined && (!args.cursor || image || args.op === "tail")) ||
      (args.op === "structure" &&
        (!files[i].unscanned ||
          args.range ||
          args.figureId ||
          (args.query !== undefined &&
            (typeof args.query !== "string" || args.query.length > 256))))
    )
      throw new Error(invalid)
    if ((args.op === "table") !== !!args.table) throw new Error(invalid)
    const replayKey =
      !image && !args.cursor && args.op !== "structure" && args.op !== "table"
        ? JSON.stringify([i, args.op, args.query, args.range, args.page])
        : undefined
    // A completed, non-paginated answer belongs to this one grant. Revalidate
    // before reuse, even after another recipient evicted the heavy index.
    signal.throwIfAborted()
    assertCurrent()
    // An unavailable original position must never fall through to the next PNG.
    const unavailable = image && (order?.[ordinal - 1] || inspected[i].get(ordinal))
    if (unavailable && !files[i].unscanned) return gap(args.position, ordinal, unavailable)
    const prior = replayKey && repeated.get(replayKey)
    if (prior && prior.cost <= remaining) return { text: prior.text }
    return withIndex(i, signal, async index => {
      // The index lock covers all pages of this operation. Interleaved recipients
      // must not repeatedly evict one another's worker projection mid-read.
      const state: DesktopPages = { ref: pages[i].ref, cursors: new Map() }
      if (args.cursor) {
        const current = pages[i].cursors.get(args.cursor)
        if (!current) throw new Error(invalid)
        state.cursors.set(args.cursor, current)
      }
      const answer = await fillWindow(args, signal, remaining, (request, space) =>
        readPage(i, request, space, signal, index, state, replayKey, limits)
      )
      signal.throwIfAborted()
      assertCurrent()
      // Commit one-use cursors only after all pages succeed. Cancellation or an
      // oversized request can then be retried with the last published cursor.
      const cursors = pages[i].cursors
      if (args.cursor) cursors.delete(args.cursor)
      for (const [id, value] of state.cursors) cursors.set(id, value)
      return answer
    })
  }

  async function readPage(
    i: number, args: InlineRead, remaining: number, signal: AbortSignal, index: Cached,
    state: DesktopPages, replayKey?: string, limits?: ImageInputLimits
  ) {
    const order = files[i].wordDrawingOrder
    const image = args.op === "image"
    if (args.op === "structure") return structure(i, args, index, remaining, state)
    const { gaps, document } = index
    // Use the ordinary empty-page response instead of the preceding text fragment.
    if (args.op === "tail" && document.pageStarts?.at(-1) === document.passages.length + 1)
      args = { ...args, op: "page", page: 0 }
    const page = args.page === 0 ? document.pageCount : args.page
    let details = {}
    if (args.page !== undefined) {
      const starts = document.pageStarts
      if (!page || !starts || page > starts.length || (image && !document.pdfFigure))
        throw new Error("所选页不在可读取的页码范围内。")
      const start = starts[page - 1]
      const end = (starts[page] ?? document.passages.length + 1) - 1
      const ids = document.pdfFigure ? undefined : document.structure
        ?.filter(item => item.location === "第 " + page + " 张幻灯片").map(item => item.figureId)
      details = {
        page, ...pageSummary(document),
        ...(ids?.length ? { figureIds: ids, partial: !!document.structurePartial } : {})
      }
      if (!image) {
        if (end < start) {
          if (args.cursor) throw new Error(invalid)
          const text = JSON.stringify({
            position: args.position, ...details, records: [], end: true,
            note: "本页未提取到文字，不能据此判定为空白页。",
            ...(gaps.length ? { warnings: gaps } : {})
          })
          if (toolCost("x".repeat(36), text) > remaining) throw new Error(noRoom)
          return { text }
        }
        args = { ...args, op: "range", range: [start, end] }
      }
    }
    if (document.pdfFigure && !document.passages.length && !args.cursor &&
        (args.op === "search" || args.op === "directory" || args.op === "range")) {
      const text = JSON.stringify({
        position: args.position, ...pageSummary(document), records: [], end: true,
        note: "已索引页未提取到可检索文字，不能据此判断画面内容。请按本轮附件目录中的可用能力处理。",
        ...(gaps.length ? { warnings: gaps } : {})
      })
      if (toolCost("x".repeat(36), text) > remaining) throw new Error(noRoom)
      return { text }
    }
    const ordinal = page ?? args.figureId ?? 0
    if (args.op === "table") {
      if (!files[i].unscanned || !args.table || args.query || args.range || args.figureId)
        throw new Error(invalid)
      const { ref, cursors } = state
      const key = JSON.stringify([ref, "table", args.table])
      const from = args.cursor ? cursors.get(args.cursor) : undefined
      if (args.cursor && (!from || from.key !== key)) throw new Error(invalid)
      const { text, next } = await readTable(document, args.table, from?.offset ?? 0, remaining - 256, signal)
      signal.throwIfAborted()
      assertCurrent()
      const cursor = next === undefined ? undefined : randomUUID()
      const answer = JSON.stringify({ ...JSON.parse(text), position: args.position, cursor })
      if (toolCost("x".repeat(36), answer) > remaining) throw new Error(noRoom)
      if (args.cursor) cursors.delete(args.cursor)
      if (cursor && next !== undefined) cursors.set(cursor, { key, offset: next })
      return { text: answer }
    }
    if (image && !page && document.structure) {
      const row = document.structure[ordinal - 1]
      if (!row) throw new Error(invalid)
      const missing = row.unavailable || inspected[i].get(ordinal)
      if (missing) return gap(args.position, ordinal, missing, row.textRange)
    }
    const ref = state.ref
    const lastPassage = document.passages.at(-1)?.number
    const fragment =
      args.op === "tail" && document.textComplete && !document.completeTail && lastPassage
    const request = image
      ? {
          ref,
          figureId: order
            ? order.slice(0, ordinal).filter((reason) => reason === null).length
            : ordinal
        }
      : fragment
        ? { ref, op: "range", range: [fragment, fragment] }
        : {
            ref,
            op: args.op,
            ...(args.op === "search" ? { query: args.query } : {}),
            ...(args.op === "range" ? { range: args.range } : {}),
            ...(args.cursor ? { cursor: args.cursor } : {})
          }
    // A cached projection can serve a subsequent call with a different abort signal.
    const active = {
      ...document,
      ...(page && image ? { figures: [document.pdfFigure!(page)] } : {}),
      assertCurrent: () => signal.throwIfAborted()
    }
    const round = new AttachmentReadRound([active], {
      text: true,
      image: vision,
      desktop: true,
      pages: state,
      visionToolResults: vision,
      limits,
      remainingTokens: remaining,
      signal,
      assertCurrent: () => signal.throwIfAborted()
    })
    let result
    try {
      result = await round.invoke(randomUUID(), image ? VIEW_IMAGE : READ_TEXT, request)
    } catch (error) {
      signal.throwIfAborted()
      assertCurrent()
      if (!(error instanceof UnavailableFigure)) throw error
      if (page) return { text: JSON.stringify({ ...details, unavailable: error.message }) }
      inspected[i].set(ordinal, error.message)
      return gap(args.position, ordinal, error.message, document.structure?.[ordinal - 1]?.textRange)
    } finally {
      round.close()
    }
    signal.throwIfAborted()
    assertCurrent()
    if (result.image && !page) inspected[i].set(ordinal, "")
    const data = JSON.parse(result.content)
    delete data.ref
    if (image && order) data.figureId = ordinal
    if (image && page) delete data.figureId
    if (image && !page && document.structure) {
      const row = document.structure[ordinal - 1]
      data.location = row.location
      if (row.indexedText) data.region = "EMF 在 Word 中可见的裁剪区，按原字位渲染，字体可能不同。"
    }
    const text = JSON.stringify({
      position: args.position,
      ...details,
      lastPassage,
      visibleSheetCount: document.visibleSheetCount,
      ...(fragment
        ? { tailFragment: true, note: "仅为可提取正文的最后片段，不能证明原文末段完整。" }
        : {}),
      ...data,
      ...(gaps.length ? { warnings: gaps } : {})
    })
    if (!args.cursor && replayKey && !data.cursor && !repeated.has(replayKey)) {
      const cost = Math.max(toolCost("x".repeat(36), text), result.cost)
      if (cost <= maxMessage - replayBytes) {
        repeated.set(replayKey, { text, cost })
        replayBytes += cost
      }
    }
    return {
      text,
      ...(result.image ? { image: result.image.image_url.url } : {})
    }
  }

  // Pull authenticated pages locally until the requested interval is complete
  // or the model's available window requires another tool response. Use the
  // reader's cursor, not through + 1 (a search can resume inside one passage).
  async function fillWindow(
    args: InlineRead, signal: AbortSignal, available: number,
    pageFor: (args: InlineRead, space: number) => Promise<{ text: string; image?: string }>
  ) {
    const first = await pageFor(args, available)
    if (args.op === "table" || args.op === "image" || args.op === "tail") return first
    const output = JSON.parse(first.text)
    if (!output.cursor) return first
    available -= toolCost("x".repeat(36), first.text)
    while (output.cursor && available >= 4608) {
      // Let cancellation, revocation and other IPC run between local pages.
      await new Promise<void>(resolve => setImmediate(resolve))
      signal.throwIfAborted()
      assertCurrent()
      const page = await pageFor({ ...args, cursor: output.cursor }, available)
      const data = JSON.parse(page.text)
      if (!data.records?.length || data.cursor === output.cursor) throw new Error(invalid)
      output.records.push(...data.records)
      output.cursor = data.cursor
      output.through = data.through
      output.end = data.end
      available -= toolCost("x".repeat(36), page.text)
    }
    signal.throwIfAborted()
    assertCurrent()
    return { text: JSON.stringify(output) }
  }

  return {
    threadId,
    source,
    modelId,
    routeFingerprint,
    vision,
    files,
    async authorizedOriginal(position,signal){
      signal.throwIfAborted()
      assertCurrent()
      const index=files.findIndex(f=>f.position===position)
      const file=files[index]
      if(!file?.unscanned || file.size===undefined || input.incompleteBatch) throw Error(invalid)
      checkFileInputBytes(file.size)
      const bytes=await loaders[index](signal)
      signal.throwIfAborted()
      assertCurrent()
      if(bytes.length!==file.size)throw Error(invalid)
      return bytes
    },
    read,
    review,
    incompleteBatch: input.incompleteBatch,
    hasDirectText: input.hasDirectText,
    groupRecipient: input.groupRecipient,
    assertCurrent
  }
}
