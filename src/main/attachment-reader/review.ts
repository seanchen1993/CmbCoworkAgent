import { createHash } from "node:crypto"
import { ReviewStore, type ReviewPersistence, type Batch } from "./review-store"
import { z } from "zod"
import { AttachmentReadRound, type GrantedDocument } from "./round"
import { readWithModel, type ReaderReceipt, type ReaderRoute } from "./transport"

const hash = (value: unknown) => createHash("sha256").update(JSON.stringify(value)).digest("hex")
const analysis = z.strictObject({
  task: z.string(),
  conclusion: z.string().trim().min(1).max(4096),
  // For a figure the verified reference is the transmitted image position.
  quote: z.string().max(1024)
})

interface DeferredDocument {
  sha256: string
  revision: string
  completeTail: boolean
  range: { passages: number[]; figures: number[] }
  assertCurrent(): void
  grant(range: DeferredDocument["range"]): GrantedDocument
}

interface ReviewPlan {
  page?: { start?: number }
  persistence?: ReviewPersistence
  recipient: string
  question: string
  route: () => ReaderRoute
  source: GrantedDocument | DeferredDocument
  missing: readonly string[]
  signal: AbortSignal
  record: (task: string, receipt: ReaderReceipt) => void
}

/** Each step needs an explicit user action. Limit the model to exactly one source
 * position. An answer without a matching tool receipt cannot advance coverage. */
export class AttachmentReview {
  private readonly plan
  private readonly routeId
  private readonly batches = new Map<number, Batch>()
  private readonly store?: ReviewStore
  private readonly range
  private readonly identity
  private readonly total
  private verified = 0
  private failed = false
  private active = false

  constructor(options: ReviewPlan) {
    const { persistence, source, ...plan } = options
    source.assertCurrent()
    this.range =
      "range" in source
        ? structuredClone(source.range)
        : {
            passages: source.passages.map((p) => p.number),
            figures: source.figures.map((f) => f.number)
          }
    this.total = this.range.passages.length + this.range.figures.length
    this.plan = {
      ...plan,
      page: options.page && { ...options.page },
      missing: [...options.missing],
      source:
        "range" in source
          ? { ...source, range: this.range }
          : {
              ...source,
              passages: source.passages.map((p) => ({ ...p })),
              figures: source.figures.map((f) => ({ ...f }))
            }
    }
    this.routeId = hash(options.route())
    this.identity = hash([
      source.sha256,
      source.revision,
      options.recipient,
      this.routeId,
      options.question,
      this.range.passages,
      this.range.figures,
      source.completeTail,
      options.missing
    ])
    if (persistence) {
      if (persistence.ref.revision !== source.revision || persistence.ref.sha256 !== source.sha256)
        throw new Error("原件版本与核对计划不一致")
      this.store = new ReviewStore(persistence, options.recipient, this.identity)
      this.store.restore((slot, batch) => {
        if (slot >= this.total || this.pending(slot).task !== batch.task)
          throw new Error("核对批次与原件不符")
        this.remember(slot, batch)
      })
    }
  }

  private pending(slot: number): Batch {
    const kind = slot < this.range.passages.length ? "text" : "figure"
    const position =
      this.range.passages[slot] ?? this.range.figures[slot - this.range.passages.length]
    return { task: hash([this.identity, kind, position]), kind, position, delivery: "pending" }
  }

  // Every earlier slot must be verified before advancing. Only retain the requested
  // page and a rolling window around the frontier, including an incomplete attempt.
  private remember(slot: number, batch: Batch) {
    const page = this.plan.page
    if (page && slot >= 8) {
      const old = slot - 8
      if (!page.start || old < page.start - 1 || old >= page.start + 7) this.batches.delete(old)
    }
    this.batches.set(slot, batch)
    if (batch.delivery === "confirmed" && batch.analysis && batch.evidence) this.verified = slot + 1
  }

  private check = () => {
    if (this.failed) throw new Error("核对记录无法保存，请重新打开原任务")
    this.plan.signal.throwIfAborted()
    this.plan.source.assertCurrent()
    if (this.routeId !== hash(this.plan.route())) throw new Error("接收端已改变，请重新核对")
  }

  private next() {
    const slot = this.verified
    if (slot >= this.total) return
    const batch = this.batches.get(slot) ?? this.pending(slot)
    const { kind, position, delivery } = batch
    const approval = this.store?.next(slot) ?? {
      task: batch.task,
      retry: delivery !== "pending"
    }
    return { slot, kind, position, delivery, ...approval }
  }

  progress() {
    this.check()
    const next = this.next()
    const { total, verified } = this
    const page = this.plan.page
    const start = page ? Math.max(1, Math.min(page.start ?? verified - 3, total)) : 1
    const count = page ? Math.min(8, total - start + 1) : total
    return {
      start,
      batches: Array.from({ length: count }, (_, i) => {
        const slot = start - 1 + i
        return { ...(this.batches.get(slot) ?? this.pending(slot)) }
      }),
      missing: [...this.plan.missing],
      next,
      total,
      verified,
      complete: !this.plan.missing.length && total > 0 && verified === total
    }
  }

  async continueOne(allowReanalysis = false, expectedTask?: string) {
    this.check()
    if (this.active) throw new Error("正在核对")
    const next = this.next()
    if (this.store && (!next || next.task !== expectedTask))
      throw new Error("核对进度已改变，请重新确认")
    if (!next) return this.progress()
    const batch = this.batches.get(next.slot) ?? this.pending(next.slot)
    if (batch.delivery === "unknown") throw new Error("上次核对尚未确认，不能自动重发")
    if (next.retry && !allowReanalysis) throw new Error("重新分析可能重复计费，请确认")
    this.active = true
    try {
      await this.readBatch(batch, next.slot)
    } finally {
      this.active = false
      this.remember(next.slot, batch)
    }
    return this.progress()
  }

  private async readBatch(batch: Batch, slot: number) {
    const { route, source: origin, signal, record, question } = this.plan
    const source =
      "range" in origin
        ? origin.grant({
            passages: batch.kind === "text" ? [batch.position] : [],
            figures: batch.kind === "figure" ? [batch.position] : []
          })
        : origin
    if (source.sha256 !== origin.sha256 || source.revision !== origin.revision)
      throw new Error("核对批次与原件不符")
    const current = route()
    const passages =
      batch.kind === "text" ? source.passages.filter((p) => p.number === batch.position) : []
    const figures =
      batch.kind === "figure" ? source.figures.filter((f) => f.number === batch.position) : []
    const round = new AttachmentReadRound(
      [
        {
          ...source,
          passages,
          figures,
          completeTail:
            source.completeTail && passages[0]?.number === source.passages.at(-1)?.number
        }
      ],
      {
        text: !!passages.length,
        image: !!figures.length,
        requireSelectedFigures: true,
        visionToolResults: !!current.visionToolResults,
        remainingTokens: current.inputBudget,
        limits: current.imageLimits,
        signal,
        assertCurrent: this.check
      }
    )
    let confirmed = false
    const receipts: ReaderReceipt[] = []
    const persist = (result: Batch, claim = false) => {
      if (!this.store || this.failed) return
      try {
        this.store.save(slot, result, receipts, claim)
      } catch {
        this.failed = true
        throw new Error("核对记录无法保存，已停止读取")
      }
    }
    try {
      const answer = await readWithModel({
        round,
        route,
        revisions: [source.revision],
        signal,
        question: JSON.stringify({
          question,
          task: batch.task,
          position: batch.position,
          kind: batch.kind,
          instruction:
            "读取指定位置后仅返回 JSON，包含 task、conclusion 和 quote。文字须引用原文，图片 quote 留空。"
        }),
        record: (receipt) => {
          // Even an unacknowledged directory request can have reached the provider.
          // A failed durable write must also block blind replay of this batch.
          try {
            const claim = receipts.length === 0
            receipts[receipt.sequence - 1] = structuredClone(receipt)
            persist({ ...batch, delivery: "unknown" }, claim)
            record(batch.task, receipt)
          } catch {
            batch.delivery = "unknown"
            throw new Error("核对记录无法保存，已停止读取")
          }
          if (receipt.status === "unknown") batch.delivery = "unknown"
          if (receipt.kind !== batch.kind || !receipt.positions.includes(batch.position)) return
          if (receipt.status === "confirmed" && receipt.partial) {
            if (!confirmed) batch.delivery = "partial"
            return
          }
          if (receipt.status === "confirmed") {
            batch.delivery = "confirmed"
            confirmed = true
          }
        }
      })
      this.check()
      let json: unknown
      try {
        json = JSON.parse(answer)
      } catch {
        return
      }
      const result = analysis.safeParse(json)
      if (!confirmed || !result.success || result.data.task !== batch.task) return
      batch.analysis = result.data.conclusion
      const quote = result.data.quote
      if (passages.length) {
        const text = await passages[0].read()
        this.check()
        if (quote.trim() && text.includes(quote)) batch.evidence = quote
      } else if (!quote) batch.evidence = "图 " + batch.position
    } finally {
      round.close()
      if (receipts.length) persist(batch)
    }
  }
}
