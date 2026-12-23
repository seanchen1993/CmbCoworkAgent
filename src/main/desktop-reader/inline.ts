import { randomUUID } from "node:crypto"
import {
  isWordDrawingOrder,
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
import { collectReviewPages, type ReviewPage } from "./review-pages"

type InlineSource = {
  name: string
  position: number
  /** Number of extractable figures, never an authorization to view them. */
  imageCount: number
  unscanned?: true
  legacyWord?: boolean
  size?: number
  wordDrawingOrder?: FileAttachment["wordDrawingOrder"]
  load(signal: AbortSignal): Promise<Uint8Array>
}
type Input = {
  threadId: string
  source: "desktop" | "bot"
  modelId: string
  routeFingerprint: string
  vision: boolean
  groupReply?: boolean
  incompleteBatch?: boolean
  /** Host-only current projections. Never restore direct text on follow-up. */
  botCurrentBatch?: readonly import("../../shared/file-attachment").FileAttachment[]
  files: readonly InlineSource[]
  reopen?(check: () => void): Promise<InlineDocuments | undefined>
  assertCurrent(): void
}
export type InlineRead = {
  position: number
  op: "structure" | "directory" | "tail" | "search" | "range" | "image"
  query?: string
  range?: [number, number]
  cursor?: string
  figureId?: number
}

export interface InlineDocuments extends Omit<Input, "files"> {
  files: readonly Omit<InlineSource, "load">[]
  fullReview?: boolean
  reviewQuestion?: string
  notice?(message: string): void
  review?(
    signal: AbortSignal,
    positions?: readonly number[],
    pageUnits?: number
  ): Promise<ReviewPage[]>
  read(args: InlineRead, signal: AbortSignal): Promise<{ text: string; image?: string }>
}

const invalid = "无法核对附件来源或读取权限，请重新添加文件"
const exhausted = "本轮附件读取已达上限，请在下一条消息继续"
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

export function createInlineDocuments(input: Input): InlineDocuments {
  const { threadId, source, modelId, routeFingerprint, vision } = input
  const loaders = input.files.map((file) => file.load)
  const files = input.files.map(
    ({ name, position, imageCount, wordDrawingOrder, unscanned, size }) => ({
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
    files.length > 8 ||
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
    check: () => assertCurrent()
  } : undefined)
  const inspected = files.map(() => new Map<number, string>())
  const pages: DesktopPages[] = files.map(() => ({ ref: randomUUID(), cursors: new Map() }))
  const projections = new Map<number, string>()
  const repeated = new Map<string, { text: string; cost: number }>()
  let calls = 0
  let remaining = 16384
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
        await collectReviewPages(
          result,
          file.position,
          { ...document, assertCurrent: () => signal.throwIfAborted() },
          signal,
          pageUnits
        )
      })
    }
    return result
  }

  function charge(text: string, minCost = 0) {
    const cost = Math.max(minCost, toolCost("x".repeat(36), text))
    if (cost > remaining) throw new Error(exhausted)
    remaining -= cost
    return cost
  }

  function gap(position: number, figureId: number, unavailable: string, textRange?: [number, number]) {
    const text = JSON.stringify({
      position,
      figureId,
      unavailable,
      textRange,
      note: textRange ? "用 read_attachment_text 的 range 读取所在段落，不能据此推测画面。"
        : "该图未读取，不能用其他图片代替或推测其内容。"
    })
    charge(text)
    return { text }
  }

  function structure(i: number, args: InlineRead, { document, gaps }: Cached) {
    const rows = document.structure
    if (!rows) throw new Error(invalid)
    const { ref, cursors } = pages[i]
    const normalize = (text: string) =>
      text
        .trim()
        .replace(/^图\s*/u, "图")
        .replace(/\s*[-－–]\s*/gu, "-")
    const query = args.query && normalize(args.query)
    if (query !== undefined && !/^图\d+(?:-\d+)*$/u.test(query)) throw new Error(invalid)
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
            (value) => /^图\d+(?:-\d+)*/u.exec(normalize(value))?.[0] === query
          )
          return caption ? [{ ...row, caption }] : []
        })
      : rows
    const offset = from?.offset ?? 0
    const cursor = randomUUID()
    const partial = document.structurePartial
    const pdf = /\.pdf$/i.test(document.name)
    const textOnlyFormat = /\.(?:rtf|doc|ppt|xlsb?)$/i.test(document.name)
    const summary = {
      position: args.position,
      ...(pdf
        ? {
            originalImageCount: null,
            indexedRenderablePageCount: rows.length,
            partial: !!partial,
            note: "仅列出可尝试整页渲染的候选页。figureId 是候选序号，实际页码见 location。无法由此统计 PDF 内嵌图数。"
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
        status: unavailable ? "unavailable" : observed === "" ? "decoded" : "unchecked",
        unavailable
      })
      const end = next + 1 === matches.length
      const trial = JSON.stringify({ ...summary, records, end, cursor: end ? undefined : cursor })
      if (toolCost("x".repeat(36), trial) > Math.min(4096, remaining)) {
        if (next === offset) throw new Error(exhausted)
        break
      }
      text = trial
      next++
    }
    charge(text)
    if (next < matches.length) cursors.set(cursor, { key, offset: next })
    return { text }
  }

  async function read(args: InlineRead, signal: AbortSignal) {
    const i = files.findIndex((f) => f.position === args.position)
    const image = args.op === "image"
    if (i < 0) throw new Error(invalid)
    const order = files[i].wordDrawingOrder
    const ordinal = args.figureId ?? 0
    if (
      image &&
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
    if (++calls > 8 || remaining <= 0) throw new Error(exhausted)
    const replayKey =
      !image && !args.cursor && args.op !== "structure"
        ? JSON.stringify([i, args.op, args.query, args.range])
        : undefined
    // A completed, non-paginated answer belongs to this one grant. Revalidate
    // before reuse, even after another recipient evicted the heavy index.
    signal.throwIfAborted()
    assertCurrent()
    // An unavailable original position must never fall through to the next PNG.
    const unavailable = image && (order?.[ordinal - 1] || inspected[i].get(ordinal))
    if (unavailable) return gap(args.position, ordinal, unavailable)
    const prior = replayKey && repeated.get(replayKey)
    if (prior) {
      if (prior.cost > remaining) throw new Error(exhausted)
      remaining -= prior.cost
      return { text: prior.text }
    }
    return withIndex(i, signal, async (index) => {
      if (remaining <= 0) throw new Error(exhausted)
      if (args.op === "structure") return structure(i, args, index)
      const { gaps, document } = index
      if (image && document.structure) {
        const row = document.structure[ordinal - 1]
        if (!row) throw new Error(invalid)
        if (row.unavailable) return gap(args.position, ordinal, row.unavailable, row.textRange)
      }
      const ref = pages[i].ref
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
      const active = { ...document, assertCurrent: () => signal.throwIfAborted() }
      const round = new AttachmentReadRound([active], {
        text: true,
        image: vision,
        desktop: true,
        pages: pages[i],
        visionToolResults: vision,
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
        inspected[i].set(ordinal, error.message)
        return gap(args.position, ordinal, error.message)
      } finally {
        round.close()
      }
      signal.throwIfAborted()
      assertCurrent()
      if (result.image) inspected[i].set(ordinal, "")
      const data = JSON.parse(result.content)
      delete data.ref
      if (image && order) data.figureId = ordinal
      if (image && document.structure)
        data.location = document.structure[ordinal - 1].location
      const text = JSON.stringify({
        position: args.position,
        lastPassage,
        visibleSheetCount: document.visibleSheetCount,
        ...(fragment
          ? { tailFragment: true, note: "仅为可提取正文的最后片段，不能证明原文末段完整。" }
          : {}),
        ...data,
        ...(gaps.length ? { warnings: gaps } : {})
      })
      const cost = charge(text, result.cost)
      if (replayKey && !data.cursor) repeated.set(replayKey, { text, cost })
      return {
        text,
        ...(result.image ? { image: result.image.image_url.url } : {})
      }
    })
  }
  return {
    threadId,
    source,
    modelId,
    routeFingerprint,
    vision,
    files,
    read,
    review,
    incompleteBatch: input.incompleteBatch,
    botCurrentBatch: input.botCurrentBatch,
    groupReply: input.groupReply,
    reopen: input.reopen,
    assertCurrent
  }
}
