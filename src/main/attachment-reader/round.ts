import { randomUUID } from "node:crypto"
import { z } from "zod"
import { resolveImageInputLimits, type ImageInputLimits } from "../../shared/chat-image-budget"
import { createModelImageBlock } from "../models/image-request"

// The protected host supplies the already intersected, immutable positions. No path,
// service credential or persistent document ID is ever part of a tool argument.
export interface GrantedDocument {
  assertCurrent: () => void
  sha256: string
  revision: string
  name: string
  passages: readonly { number: number; location: string; read: () => Promise<string> }[]
  completeTail: boolean
  figures: readonly { number: number; size?: number; readWebp: (signal?: AbortSignal) => Promise<Uint8Array> }[]
}

/** Kept by one desktop turn for a single immutable document. No original bytes. */
export interface DesktopPages {
  ref: string
  cursors: Map<string, { key: string; offset: number; match?: number }>
}

export interface ReaderPolicy {
  text: boolean
  image: boolean
  /** Desktop allows a separately budgeted image and its bounded wrapper. */
  desktop?: true
  pages?: DesktopPages
  visionToolResults: boolean
  requireSelectedFigures?: boolean
  limits?: ImageInputLimits
  remainingTokens: number
  /** Recheck the protected task identity, service lease, revocation and frozen route. */
  assertCurrent: () => void
  signal: AbortSignal
}

const number = z.int().positive()
const ref = z.uuid()
const cursor = z.uuid().optional()
const textRequest = z.discriminatedUnion("op", [
  z.strictObject({ ref, op: z.literal("directory"), cursor }),
  z.strictObject({ ref, op: z.literal("range"), range: z.tuple([number, number]), cursor }),
  z.strictObject({ ref, op: z.literal("tail") }),
  z.strictObject({ ref, op: z.literal("search"), query: z.string().trim().min(1).max(256), cursor })
])
const imageRequest = z.strictObject({ ref, figureId: number })
export const READ_TEXT = "read_attachment_text"
export const VIEW_IMAGE = "view_attachment_image"
export const readerSchemas = { [READ_TEXT]: textRequest, [VIEW_IMAGE]: imageRequest }

const denied = "读取请求不在当前授权范围内或已失效"
const exhausted = "本轮附件读取额度不足，请缩小范围或确认继续"
const bytes = (value: unknown) => Buffer.byteLength(JSON.stringify(value))
const callLimit = 4096
const perRound = 16384
const perDirectory = 2048
const callIdLimit = 128
export function toolCost(id: string, content: string) {
  return bytes({ role: "tool", tool_call_id: id, content })
}

// Reserve the longest supported call ID, the figure location and the visual
// message framing. Neither the actual alias nor the ID length is known at preflight.
const imageFraming = bytes({ role: "user", content: [createModelImageBlock("")] })
export function readerImageOverhead(figureId: number) {
  return (
    imageFraming +
    toolCost("x".repeat(callIdLimit), JSON.stringify({ ref: "x".repeat(36), figureId }))
  )
}

interface Result {
  content: string
  image?: ReturnType<typeof createModelImageBlock>
  positions: number[]
  cost: number
}

// IndexBuilder gives physical slices of a single logical record the same
// authenticated source label and consecutive, 1-based UTF-16 offsets. Older
// or unrelated labels are hard boundaries, even for adjacent passage IDs.
export function continuesRecord(
  previous: Pick<GrantedDocument["passages"][number], "number" | "location"> | undefined,
  current: Pick<GrantedDocument["passages"][number], "number" | "location">
) {
  if (!previous || previous.number + 1 !== current.number) return false
  const slice = /^(.+)，字符 (\d+)–(\d+)$/u
  const left = slice.exec(previous.location)
  const right = slice.exec(current.location)
  return left && right && left[1] === right[1] && Number(left[3]) + 1 === Number(right[2])
}

type Source = ReturnType<typeof freezeGrant>
function freezeGrant(doc: GrantedDocument, text: boolean, image: boolean) {
  if (!doc.name || /[/\\\p{Cc}]/u.test(doc.name)) throw new Error(denied)
  doc.assertCurrent()
  if (!/^[0-9a-f]{64}$/.test(doc.sha256) || !z.uuid().safeParse(doc.revision).success)
    throw new Error(denied)
  const passages = text ? doc.passages.map((item) => ({ ...item })) : []
  const figures = image ? doc.figures.map((item) => ({ ...item })) : []
  for (const list of [passages, figures]) {
    if (
      list.some((p, i) => !Number.isSafeInteger(p.number) || p.number <= (list[i - 1]?.number ?? 0))
    )
      throw new Error(denied)
  }
  if (!passages.length && !figures.length) throw new Error(denied)
  const ref = randomUUID()
  const ranges: [number, number][] = []
  for (const { number } of passages) {
    const last = ranges.at(-1)
    if (last && last[1] === number - 1) last[1] = number
    else ranges.push([number, number])
  }
  const tail = doc.completeTail && passages.length > 0
  const directory = {
    ref,
    name: doc.name,
    ...(passages.length ? { ranges, tail } : {}),
    ...(figures.length ? { figures: figures.map((f) => f.number) } : {})
  }
  return { directory, passages, figures, tail, assertCurrent: doc.assertCurrent }
}

/** One instance per recipient and turn, exclusively inside an authenticated reading task. */
export class FigureBudgetError extends Error {}

export class AttachmentReadRound {
  private largestSelectedImage = 0
  private readonly sources = new Map<string, Source>()
  private readonly cursors: DesktopPages["cursors"]
  private readonly ownsCursors: boolean
  private readonly calls = new Map<string, { key: string; result: Promise<Result> }>()
  private readonly limits
  private readonly check
  private readonly signal
  private readonly desktop: boolean
  private remaining: number
  private closed = false
  private busy = false

  constructor(documents: readonly GrantedDocument[], policy: ReaderPolicy) {
    this.check = policy.assertCurrent
    this.signal = policy.signal
    this.desktop = policy.desktop === true
    if (policy.pages && (!this.desktop || documents.length !== 1)) throw new Error(denied)
    this.ownsCursors = !policy.pages
    this.cursors = policy.pages?.cursors ?? new Map()
    this.assertActive()
    if (!Number.isSafeInteger(policy.remainingTokens) || policy.remainingTokens <= 0)
      throw new Error(exhausted)
    // The desktop adapter creates one round per page with a host-issued window.
    // Its single image may cost more than a protected session's whole round.
    this.remaining = policy.pages
      ? policy.remainingTokens
      : Math.min(policy.remainingTokens, perRound)
    this.limits = resolveImageInputLimits(policy.limits)
    if (!documents.length || documents.length > 256) throw new Error(denied)
    for (const document of documents) {
      const image =
        policy.image &&
        policy.visionToolResults &&
        document.figures.every(
          (item) =>
            this.limits.estimatedTokensPerImage + readerImageOverhead(item.number) <=
            this.imageBudget(item.number)
        )
      if (policy.requireSelectedFigures) {
        for (const { size } of document.figures) {
          if (
            !image ||
            !size ||
            !Number.isSafeInteger(size) ||
            size < 20 ||
            size > this.limits.maxImageBytes
          )
            throw new FigureBudgetError()
          this.largestSelectedImage = Math.max(size, this.largestSelectedImage)
        }
      }
      const source = freezeGrant(document, policy.text, image)
      if (policy.pages) source.directory.ref = policy.pages.ref as typeof source.directory.ref
      this.sources.set(source.directory.ref, source)
    }
    const directoryBudget = this.desktop ? perRound : perDirectory
    if (bytes(this.directory()) > Math.min(directoryBudget, this.remaining))
      throw new Error(exhausted)
    this.signal.addEventListener("abort", this.close, { once: true })
  }

  private imageBudget(number: number) {
    const limit = this.desktop
      ? this.limits.estimatedTokensPerImage + readerImageOverhead(number)
      : callLimit
    return Math.min(this.remaining, limit)
  }

  /** Any one advertised image must fit as the first tool result. Reserve
   * the canonical tool call, result wrappers, 128-byte IDs and data URL.
   * Later calls still check the actual accumulated request before writing. */
  preflightImages(initialBytes: number, inputBudget: number) {
    if (!this.largestSelectedImage) return
    const wrapped = initialBytes + 1024
    if (
      wrapped + this.limits.estimatedTokensPerImage > inputBudget ||
      wrapped + 4 * Math.ceil(this.largestSelectedImage / 3) > this.limits.maxRequestBytes
    )
      throw new FigureBudgetError()
  }

  private assertActive() {
    if (this.closed || this.signal.aborted) throw new Error(denied)
    this.check()
    for (const source of this.sources.values()) source.assertCurrent()
  }

  close = () => {
    this.closed = true
    this.sources.clear()
    this.calls.clear()
    if (this.ownsCursors) this.cursors.clear()
    this.signal.removeEventListener("abort", this.close)
  }

  directory() {
    this.assertActive()
    return Array.from(this.sources.values(), (source) => structuredClone(source.directory))
  }

  tools() {
    this.assertActive()
    const sources = Array.from(this.sources.values())
    return [
      ...(sources.some((item) => item.passages.length) ? ([READ_TEXT] as const) : []),
      ...(sources.some((item) => item.figures.length) ? ([VIEW_IMAGE] as const) : [])
    ].map((name) => ({
      type: "function" as const,
      function: { name, parameters: z.toJSONSchema(readerSchemas[name], { target: "draft-7" }) }
    }))
  }

  async invoke(id: string, name: string, args: unknown): Promise<Result> {
    this.assertActive()
    if (!/^[a-zA-Z0-9_-]{1,128}$/.test(id)) throw new Error(denied)
    const schema = name === READ_TEXT ? textRequest : name === VIEW_IMAGE ? imageRequest : null
    const parsed = schema?.safeParse(args)
    if (!parsed?.success) throw new Error(denied)
    const key = JSON.stringify([name, parsed.data])
    const previous = this.calls.get(id)
    if (previous) {
      if (previous.key !== key) throw new Error(denied)
      const result = await previous.result
      this.assertActive()
      return structuredClone(result)
    }
    // A round permits one in-flight read. Parallel calls cannot race its reservation.
    if (this.busy || this.calls.size >= 8 || this.remaining < 1) throw new Error(exhausted)
    if ((!this.desktop || ("cursor" in parsed.data && parsed.data.cursor) || name === VIEW_IMAGE) &&
        Array.from(this.calls.values()).some((value) => value.key === key)) throw new Error(denied)
    this.busy = true
    try {
      const result = this.read(id, parsed.data)
      this.calls.set(id, { key, result })
      const value = await result
      this.assertActive()
      this.remaining -= value.cost
      return structuredClone(value)
    } finally {
      this.busy = false
    }
  }

  private async read(
    id: string,
    request: z.infer<typeof textRequest> | z.infer<typeof imageRequest>
  ) {
    const source = this.sources.get(request.ref)
    if (!source) throw new Error(denied)
    const max =
      "figureId" in request
        ? this.imageBudget(request.figureId)
        : Math.min(this.remaining, callLimit)
    // UTF-8 bytes conservatively bound the text and JSON wrapper for byte-level BPE.
    const wrap = (payload: unknown, positions: number[], imageCost = 0): Result => {
      const content = JSON.stringify(payload)
      const cost = toolCost(id, content) + imageCost
      if (cost > max) throw new Error(exhausted)
      return { content, positions, cost }
    }
    if ("figureId" in request) {
      const figure = source.figures.find((item) => item.number === request.figureId)
      if (!figure) throw new Error(denied)
      const result = wrap(
        { ref: request.ref, figureId: figure.number },
        [figure.number],
        this.limits.estimatedTokensPerImage + imageFraming
      )
      const pixels = Buffer.from(await figure.readWebp(this.signal))
      this.assertActive()
      if (
        pixels.length > this.limits.maxImageBytes ||
        pixels.toString("ascii", 0, 4) !== "RIFF" ||
        pixels.toString("ascii", 8, 12) !== "WEBP"
      )
        throw new Error(denied)
      result.image = createModelImageBlock("data:image/webp;base64," + pixels.toString("base64"))
      return result
    }
    if (!source.passages.length) throw new Error(denied)
    if (request.op === "tail" && !source.tail) throw new Error(denied)
    let entries = source.passages
    let clipped = false
    if (request.op === "tail") entries = entries.slice(-1)
    if (request.op === "range") {
      const [start, requestedEnd] = request.range
      // Inline callers can ask past the readable index. Never skip gaps or infer EOF.
      const end = this.desktop ? Math.min(requestedEnd, entries.at(-1)!.number) : requestedEnd
      if (start > end) throw new Error(denied)
      entries = entries.filter((item) => item.number >= start && item.number <= end)
      if (entries.length !== end - start + 1) throw new Error(denied)
      clipped = end < requestedEnd
    }
    const key = JSON.stringify({ ...request, cursor: undefined })
    let offset = 0,
      match = 0
    if ("cursor" in request && request.cursor) {
      const next = this.cursors.get(request.cursor)
      if (!next || next.key !== key) throw new Error(denied)
      this.cursors.delete(request.cursor)
      offset = next.offset
      match = next.match ?? 0
    }
    if (request.op === "search") {
      // Search inside the grant, not the original. Keep enough preceding UTF-16
      // units to match even across very small chunks. Never span an omitted position.
      const hits: {
        number: number
        from: number
        location: string
        endInPiece: number
        text: string
      }[] = []
      const matched = new Set<number>()
      const pending: { text: string; number: number }[] = []
      const cursor = randomUUID()
      const query = request.query
      let suffix = ""
      let page: Result | undefined
      // On resume rebuild the suffix preceding the next *end* position.
      const start = Math.max(0, offset - query.length + 1)
      for (let i = start; i < entries.length; i++) {
        if ((i - start) % 128 === 0) {
          await new Promise<void>((resolve) => setImmediate(resolve))
          this.assertActive()
        }
        const item = entries[i]
        if (!continuesRecord(entries[i - 1], item)) {
          suffix = ""
          pending.length = 0
        }
        const text = await item.read()
        if (!text) throw new Error(denied)
        const joined = suffix + text
        const resume = i === offset ? match : 0
        for (
          let at = i < offset ? -1 : joined.indexOf(query, resume);
          at !== -1;
          at = joined.indexOf(query, at + 1)
        ) {
          this.assertActive()
          let skip = at
          let from = item.number
          for (const previous of pending) {
            if (skip < previous.text.length) {
              from = previous.number
              break
            }
            skip -= previous.text.length
          }
          // Context must not pull in additional preceding positions.
          hits.push({
            from,
            number: item.number,
            location: item.location,
            endInPiece: at + query.length - suffix.length,
            text:
              at < suffix.length
                ? joined.slice(at, at + query.length + 80)
                : text.slice(
                    Math.max(0, at - suffix.length - 80),
                    at - suffix.length + query.length + 80
                  )
          })
          for (let n = from; n <= item.number; ++n) matched.add(n)
          try {
            page = wrap({ ref: request.ref, records: hits, through: item.number, cursor }, [
              ...matched
            ])
          } catch (error) {
            if (!page) throw error
            this.cursors.set(cursor, { key, offset: i, match: at })
            return page
          }
        }
        pending.push({ text, number: item.number })
        suffix = joined.slice(Math.max(0, joined.length - query.length + 1))
        let trim = joined.length - suffix.length
        while (trim && pending.length) {
          if (pending[0].text.length > trim) {
            pending[0].text = pending[0].text.slice(trim)
            break
          }
          trim -= pending.shift()!.text.length
        }
      }
      this.assertActive()
      return wrap({ ref: request.ref, records: hits, through: entries.at(-1)!.number }, [
        ...matched
      ])
    }
    const records: { number: number; location: string; text?: string }[] = []
    const token = randomUUID()
    let result: Result | undefined
    for (let i = offset; i < entries.length && i < offset + 256; ++i) {
      const item = entries[i]
      this.assertActive()
      const text = request.op === "directory" ? undefined : await item.read()
      this.assertActive()
      records.push({ number: item.number, location: item.location, text })
      const more = i + 1 < entries.length
      try {
        result = wrap(
          {
            ref: request.ref,
            records,
            through: item.number,
            ...(clipped ? { clipped: true } : {}),
            cursor: more ? token : undefined
          },
          records.map((row) => row.number)
        )
      } catch (error) {
        if (!result) throw error
        break
      }
      if (more) this.cursors.set(token, { key, offset: i + 1 })
      else this.cursors.delete(token)
    }
    if (!result) throw new Error(denied)
    return result
  }
}
