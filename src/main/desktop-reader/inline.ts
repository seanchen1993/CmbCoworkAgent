import { randomUUID } from "node:crypto"
import { AttachmentReadRound, READ_TEXT, VIEW_IMAGE } from "../attachment-reader/round"
import { indexDesktopDocuments } from "./indexer"
import { collectReviewPages, type ReviewPage } from "./review-pages"

type InlineSource = {
  name: string
  position: number
  /** Number of extractable figures, never an authorization to view them. */
  imageCount: number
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
  files: readonly InlineSource[]
  reopen?(check: () => void): Promise<InlineDocuments | undefined>
  assertCurrent(): void
}
export type InlineRead = {
  position: number
  op: "directory" | "tail" | "search" | "range" | "image"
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
  review?(signal: AbortSignal, positions?: readonly number[], pageUnits?: number): Promise<ReviewPage[]>
  read(args: InlineRead, signal: AbortSignal): Promise<{ text: string; image?: string }>
}

const invalid = "无法核对附件来源或读取权限，请重新添加文件"
const exhausted = "本轮附件读取已达上限，请在下一条消息继续"
type Cached = {
  key: symbol
  round: AttachmentReadRound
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
    cached.round.close()
    cached = undefined
  }
}

export function createInlineDocuments(input: Input): InlineDocuments {
  const { threadId, source, modelId, routeFingerprint, vision } = input
  const files = input.files.map(({ name, position, imageCount }) => ({
    name,
    position,
    imageCount
  }))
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
        f.imageCount < 0
    )
  )
    throw new Error(invalid)
  const keys = files.map(() => Symbol())
  // Keep cursors and bounded, completed tool results local to this grant.
  const pages = files.map(() => ({ ref: randomUUID(), cursors: new Map() }))
  const projections = new Map<number, string>()
  const repeated = new Map<string, { text: string; cost: number }>()
  let calls = 0
  let remaining = 16384
  const assertCurrent = () => {
    if (process.env.CMB_DESKTOP_ATTACHMENT_QA_DISABLED === "1") throw new Error(invalid)
    input.assertCurrent()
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
        const file = input.files[i]
        const bytes = await file.load(signal)
        signal.throwIfAborted()
        assertCurrent()
        const indexed = await indexDesktopDocuments([{ name: file.name, bytes }], signal, true)
        signal.throwIfAborted()
        assertCurrent()
        if (
          indexed.documents.length !== 1 ||
          indexed.documents[0].figures.length !== file.imageCount
        )
          throw new Error(invalid)
        if (projections.has(i) && projections.get(i) !== indexed.commitment)
          throw new Error(invalid)
        projections.set(i, indexed.commitment)
        const round = new AttachmentReadRound(indexed.documents, {
          text: true,
          image: vision,
          desktop: true,
          pages: pages[i],
          visionToolResults: vision,
          remainingTokens: remaining,
          signal,
          assertCurrent: () => signal.throwIfAborted()
        })
        const timer = setTimeout(() => {
          if (cached?.key === key) drop()
        }, 60000)
        timer.unref()
        cached = {
          key,
          signal,
          round,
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
        await collectReviewPages(result, file.position, document, signal, pageUnits)
      })
    }
    return result
  }

  async function read(args: InlineRead, signal: AbortSignal) {
    const i = files.findIndex((f) => f.position === args.position)
    const image = args.op === "image"
    if (i < 0 || (image && (!vision || !args.figureId || args.figureId > files[i].imageCount)))
      throw new Error(invalid)
    if (++calls > 8 || remaining <= 0) throw new Error(exhausted)
    const replayKey = !image && !args.cursor
      ? JSON.stringify([i, args.op, args.query, args.range])
      : undefined
    // A completed, non-paginated answer belongs to this one grant. Revalidate
    // before reuse, even after another recipient evicted the heavy index.
    signal.throwIfAborted()
    assertCurrent()
    const prior = replayKey && repeated.get(replayKey)
    if (prior) {
      if (prior.cost > remaining) throw new Error(exhausted)
      remaining -= prior.cost
      return { text: prior.text }
    }
    return withIndex(i, signal, async ({ round, gaps, document }) => {
      if (remaining <= 0) throw new Error(exhausted)
      const ref = round.directory()[0].ref
      const lastPassage = document.passages.at(-1)?.number
      const fragment = args.op === "tail" && document.textComplete && !document.completeTail && lastPassage
      const request = image
        ? { ref, figureId: args.figureId }
        : fragment ? { ref, op: "range", range: [fragment, fragment] } : {
            ref,
            op: args.op,
            ...(args.op === "search" ? { query: args.query } : {}),
            ...(args.op === "range" ? { range: args.range } : {}),
            ...(args.cursor ? { cursor: args.cursor } : {})
          }
      const result = await round.invoke(randomUUID(), image ? VIEW_IMAGE : READ_TEXT, request)
      signal.throwIfAborted()
      assertCurrent()
      // Replay may have consumed part of the shared grant during this await.
      if (result.cost > remaining) throw new Error(exhausted)
      remaining -= result.cost
      const data = JSON.parse(result.content)
      delete data.ref
      const text = JSON.stringify({
          position: args.position,
          lastPassage,
          ...(fragment ? { tailFragment: true, note: "仅为可提取正文的最后片段，不能证明原文末段完整。" } : {}),
          ...data,
          ...(gaps.length ? { warnings: gaps } : {})
        })
      if (replayKey && !data.cursor && !image) repeated.set(replayKey, { text, cost: result.cost })
      return {
        text,
        ...(result.image ? { image: result.image.image_url.url } : {})
      }
    })
  }
  return { threadId, source, modelId, routeFingerprint, vision, files, read, review,
    incompleteBatch: input.incompleteBatch, groupReply: input.groupReply, reopen: input.reopen, assertCurrent }
}
