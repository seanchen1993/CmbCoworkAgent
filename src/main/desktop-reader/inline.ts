import { randomUUID } from "node:crypto"
import { AttachmentReadRound, READ_TEXT, VIEW_IMAGE } from "../attachment-reader/round"
import { indexDesktopDocuments } from "./indexer"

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
  files: readonly InlineSource[]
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
  read(args: InlineRead, signal: AbortSignal): Promise<{ text: string; image?: string }>
}

const invalid = "无法核对附件来源或读取权限，请重新添加文件"
const exhausted = "本轮附件读取已达上限，请在下一条消息继续"
type Cached = {
  key: symbol
  round: AttachmentReadRound
  gaps: string[]
  timer: NodeJS.Timeout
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
  // Only pagination survives switching documents, another recipient or idle eviction.
  const pages = files.map(() => ({ ref: randomUUID(), cursors: new Map() }))
  const projections = new Map<number, string>()
  let calls = 0
  let remaining = 16384
  const assertCurrent = () => {
    if (process.env.CMB_DESKTOP_ATTACHMENT_QA_DISABLED === "1") throw new Error(invalid)
    input.assertCurrent()
  }
  async function read(args: InlineRead, signal: AbortSignal) {
    const i = files.findIndex((f) => f.position === args.position)
    const image = args.op === "image"
    if (i < 0 || (image && (!vision || !args.figureId || args.figureId > files[i].imageCount)))
      throw new Error(invalid)
    assertCurrent()
    signal.throwIfAborted()
    if (++calls > 8) throw new Error(exhausted)
    const key = keys[i]
    const previous = previousRead
    const next = Promise.withResolvers<void>()
    previousRead = next.promise
    await previous
    const abort = () => {
      if (cached?.key === key) drop()
    }
    signal.addEventListener("abort", abort, { once: true })
    try {
      signal.throwIfAborted()
      assertCurrent()
      if (remaining <= 0) throw new Error(exhausted)
      if (cached?.key !== key) {
        drop()
        const file = input.files[i]
        const bytes = await file.load(signal)
        signal.throwIfAborted()
        assertCurrent()
        const indexed = await indexDesktopDocuments([{ name: file.name, bytes }], signal)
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
          round,
          gaps: indexed.missing.map((note) =>
            note.replace(/^附件 1：/, "附件 " + file.position + "：")
          ),
          timer
        }
      }
      const { round, gaps, timer } = cached
      timer.refresh()
      const ref = round.directory()[0].ref
      const request = image
        ? { ref, figureId: args.figureId }
        : {
            ref,
            op: args.op,
            ...(args.op === "search" ? { query: args.query } : {}),
            ...(args.op === "range" ? { range: args.range } : {}),
            ...(args.cursor ? { cursor: args.cursor } : {})
          }
      const result = await round.invoke(randomUUID(), image ? VIEW_IMAGE : READ_TEXT, request)
      signal.throwIfAborted()
      assertCurrent()
      remaining -= result.cost
      const data = JSON.parse(result.content)
      delete data.ref
      return {
        text: JSON.stringify({
          position: args.position,
          ...data,
          ...(gaps.length ? { warnings: gaps } : {})
        }),
        ...(result.image ? { image: result.image.image_url.url } : {})
      }
    } finally {
      if (signal.aborted && cached?.key === key) drop()
      signal.removeEventListener("abort", abort)
      next.resolve()
    }
  }
  return { threadId, source, modelId, routeFingerprint, vision, files, read, assertCurrent }
}
