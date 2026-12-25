import { randomUUID } from "node:crypto"
import { MAX_MODEL_REQUEST_IMAGE_BYTES } from "../shared/chat-image-budget"
import type { FileAttachment } from "../shared/file-attachment"
import { attachmentTotalLimitMessage, MAX_ATTACHMENT_TOTAL_BYTES, MAX_ATTACHMENT_PICKER_FILES, MAX_ATTACHMENT_TOTAL_CHARS,
  MAX_CHAT_IMAGE_REFERENCES } from "../shared/file-attachment"
import { attachmentVisualCount } from "../shared/attachment-delivery"
import type { FileJobBudget, FileJobItem, FileJobTicket } from "../shared/file-jobs"

export const missingFigureBytes = Symbol("missing draft figure sizes")
export type ObservedFileJobBudget = FileJobBudget & {
  [missingFigureBytes]?: (signal: AbortSignal) => Promise<number>
}

export interface PreparedFileJob {
  item: FileJobItem
  imageOnly?: boolean
  textBudget?(images: number): number | Promise<number>
  /** Bound the renderer preview only after the parser has retained its independent candidate. */
  previewText?(file: FileAttachment, limit: number): FileAttachment
  publishPreview?(ticket: FileJobTicket, file: FileAttachment): void
  trustedBudget?(budget: FileJobBudget): ObservedFileJobBudget
  handoffScope: string
  begin?(token: string): void
  releasePending?(token: string): Promise<void>
  recordHandoff?(tickets: FileJobTicket[], durable: boolean): void
  size: number
  assertCurrent(): void
  run(bytes: ArrayBuffer | undefined, maxLength: number, signal: AbortSignal, token: string,
    textLimitWithImages?: (newImages: number) => Promise<number>): Promise<FileAttachment>
  rollback(file: FileAttachment): Promise<void>
}

function measuredBytes(file: FileAttachment) {
  return file.previewImageBytes?.reduce<number>((total, size) => total + (size ?? 0), 0) ?? 0
}

const budgetFields = ["count", "bytes", "chars", "images", "imageBytes"] as const
const emptyBudget = { count: 0, bytes: 0, chars: 0, images: 0, imageBytes: 0 }
interface DraftBudget extends Record<typeof budgetFields[number], number> {
  references: number
  measureMissing?: ObservedFileJobBudget[typeof missingFigureBytes]
}
interface Entry {
  owner: number
  draft: string
  budget: DraftBudget
  task: PreparedFileJob
  pendingText: Set<PreparedFileJob>
  ticket: FileJobTicket
  controller: AbortController
  phase: "reserved" | "waiting" | "measuring" | "active" | "running" | "ready" | "checking"
  wait?: { resolve(): void; reject(error: Error): void }
  result?: FileAttachment
  expires: number
  created: number
  removed: Promise<void>
  release(): void
}

const budgetLimits = {
  count: MAX_ATTACHMENT_PICKER_FILES, bytes: MAX_ATTACHMENT_TOTAL_BYTES,
  chars: MAX_ATTACHMENT_TOTAL_CHARS, images: MAX_CHAT_IMAGE_REFERENCES
}
export function validateFileJobBudget(budget: FileJobBudget) {
  const ids = budget?.jobIds
  if (ids !== undefined && (!Array.isArray(ids) || ids.length > budget.count || ids.length > MAX_ATTACHMENT_PICKER_FILES ||
      new Set(ids).size !== ids.length || Array.from(ids).some(id =>
        typeof id !== "string" || !id.length || id.length > 256 || id.includes("\0"))))
    throw new Error("无效的已发布附件作业标识")
  const imageBytes = budget?.imageBytes ?? 0
  if (!Number.isSafeInteger(imageBytes) || imageBytes < 0 || imageBytes > MAX_MODEL_REQUEST_IMAGE_BYTES)
    throw new Error("草稿图片累计超过 24 MiB")
  if (budget?.bytes > MAX_ATTACHMENT_TOTAL_BYTES) throw new Error(attachmentTotalLimitMessage)
  for (const key of ["count", "bytes", "chars", "images"] as const) {
    if (!Number.isSafeInteger(budget?.[key]) || budget[key] < 0 || budget[key] > budgetLimits[key])
      throw new Error("附件数量、原始大小、正文或图片超过草稿额度")
  }
}

/** Only active tickets may read a File into memory. Running cancellations keep their slot
 * until the parser/write and its rollback finish. */
export class FileJobManager {
  private entries = new Map<string, Entry>()
  private drafts = new Map<string, DraftBudget>()
  private active = 0
  private activeBytes = 0

  constructor(private readonly concurrency = 4) {}

  async waitForCancelled(draft: string, items: FileJobItem[]) {
    const attempts = new Map(items.map(item => [item.attachmentId, item.attempt]))
    const finishing = [...this.entries.values()].filter(entry => entry.draft === draft &&
      entry.controller.signal.aborted && (attempts.get(entry.ticket.attachmentId) ?? 0) > entry.ticket.attempt)
    await Promise.all(finishing.map(entry => entry.removed))
  }

  // Observe the UI before authorizing paths asynchronously. Holding the ledger keeps any
  // intervening reservations or handoffs charged until preparation completes.
  prepareReservation(draft: string, existing: ObservedFileJobBudget) {
    const ledger = this.drafts.get(draft) ?? { ...emptyBudget, references: 0 }
    validateFileJobBudget(existing)
    if (existing.jobIds !== undefined) Object.assign(ledger, this.currentBudget(draft, ledger, existing))
    if (existing.jobIds !== undefined || existing[missingFigureBytes]) ledger.measureMissing = existing[missingFigureBytes]
    this.drafts.set(draft, ledger)
    ledger.references++
    return () => this.releaseBudget(draft, ledger)
  }

  private releaseBudget(draft: string, ledger: DraftBudget) {
    if (--ledger.references === 0) this.drafts.delete(draft)
  }

  private currentBudget(draft: string, ledger: DraftBudget, existing: FileJobBudget) {
    const next = { ...emptyBudget }
    // Older clients cannot identify a ready job in their snapshot.
    if (existing.jobIds === undefined) {
      for (const key of budgetFields) next[key] = Math.max(ledger[key], existing[key] ?? 0)
      return next
    }

    const published = new Set(existing.jobIds)
    const live = { ...emptyBudget }, overlap = { ...emptyBudget }
    for (const entry of this.entries.values()) {
      if (entry.draft !== draft) continue
      const result = entry.result
      const charge = { count: 1, bytes: entry.task.size, chars: result?.content.length ?? 0,
        images: result ? attachmentVisualCount(result) : 0, imageBytes: result ? measuredBytes(result) : 0 }
      for (const key of budgetFields) live[key] += charge[key]
      if (result && published.has(entry.ticket.attachmentId)) {
        // A returned descriptor reports its own size. Keep the original reservation if larger.
        charge.bytes = Math.min(result.size, entry.task.size)
        for (const key of budgetFields) overlap[key] += charge[key]
      }
    }
    for (const key of budgetFields)
      next[key] = live[key] + Math.max(0, (existing[key] ?? 0) - overlap[key])
    return next
  }

  reserve(owner: number, draft: string, tasks: PreparedFileJob[], existing?: FileJobBudget) {
    if (!tasks.length || tasks.length > MAX_ATTACHMENT_PICKER_FILES ||
        this.entries.size + tasks.length > MAX_ATTACHMENT_PICKER_FILES * 2) throw new Error("文件作业队列已满")
    const ledger = this.drafts.get(draft) ?? { ...emptyBudget, references: 0 }
    if (existing !== undefined) validateFileJobBudget(existing)
    const keys = new Set([...this.entries.values()].filter(entry => entry.draft === draft)
      .map(entry => entry.ticket.attachmentId))
    let raw = 0
    for (const task of tasks) {
      task.assertCurrent()
      if (keys.has(task.item.attachmentId)) throw new Error("该附件仍有未完成作业")
      keys.add(task.item.attachmentId)
      raw += task.size
    }
    const next = existing === undefined ? { ...ledger } : this.currentBudget(draft, ledger, existing)
    next.count += tasks.length
    next.bytes += raw
    validateFileJobBudget(next)
    Object.assign(ledger, next)
    ledger.references += tasks.length
    this.drafts.set(draft, ledger)
    // Share a batch across its remaining documents. A finished short excerpt
    // immediately returns unused capacity to subsequent reads (notably @file).
    const pendingText = new Set(tasks.filter(task => task.textBudget && !task.imageOnly))
    return tasks.map(task => {
      const ticket = { token: randomUUID(), attachmentId: task.item.attachmentId, attempt: task.item.attempt }
      let release!: () => void
      const removed = new Promise<void>(resolve => { release = resolve })
      this.entries.set(ticket.token, { owner, draft, task, pendingText, ticket, budget: ledger, removed, release,
        phase: "reserved", controller: new AbortController(), created: Date.now(), expires: Date.now() + 300_000 })
      return ticket
    })
  }

  private lookup(owner: number, ticket: FileJobTicket) {
    const entry = this.entries.get(ticket?.token)
    if (!entry || entry.owner !== owner || entry.ticket.attempt !== ticket.attempt ||
        entry.ticket.attachmentId !== ticket.attachmentId) throw new Error("文件作业已失效，请重新选择")
    return entry
  }

  activate(owner: number, ticket: FileJobTicket) {
    const entry = this.lookup(owner, ticket)
    if (entry.phase !== "reserved") throw new Error("文件作业已开始")
    entry.phase = "waiting"
    return new Promise<void>((resolve, reject) => {
      entry.wait = { resolve, reject }
      this.pump()
    })
  }

  assertActiveBytes(owner: number, ticket: FileJobTicket, size: number) {
    const entry = this.lookup(owner, ticket)
    if (entry.phase !== "active" || entry.task.item.source.kind !== "bytes" || entry.task.size !== size)
      throw new Error("请先预留此附件的读取额度")
    entry.task.assertCurrent()
  }

  private releaseSlot(entry: Entry) {
    this.active--
    this.activeBytes -= entry.task.size
  }

  private pump() {
    for (const entry of this.entries.values()) {
      if (this.active >= this.concurrency) break
      if (entry.phase !== "waiting" || this.activeBytes + entry.task.size > MAX_ATTACHMENT_TOTAL_BYTES) continue
      const wait = entry.wait!
      entry.wait = undefined
      try {
        entry.task.assertCurrent()
        this.active++
        this.activeBytes += entry.task.size
        if (entry.budget.measureMissing) {
          entry.phase = "measuring"
          entry.expires = Date.now() + 120_000
          void this.activateMeasured(entry, wait)
          continue
        }
        entry.phase = "active"
        entry.expires = Date.now() + 60_000
        wait.resolve()
      } catch (error) {
        this.remove(entry, false)
        wait.reject(error instanceof Error ? error : new Error("文件作业已失效"))
      }
    }
  }

  private async activateMeasured(entry: Entry, wait: NonNullable<Entry["wait"]>) {
    try {
      while (entry.budget.measureMissing) await this.measurePending(entry, entry.budget.measureMissing)
      entry.controller.signal.throwIfAborted()
      entry.task.assertCurrent()
      validateFileJobBudget(entry.budget)
      entry.phase = "active"
      entry.expires = Date.now() + 60_000
      wait.resolve()
    } catch (error) {
      this.releaseSlot(entry)
      this.remove(entry, false)
      wait.reject(error instanceof Error ? error : new Error("草稿图片读取失败"))
      this.pump()
    }
  }

  private async measurePending(entry: Entry, measure: NonNullable<DraftBudget["measureMissing"]>,
    signal = entry.controller.signal) {
    signal.throwIfAborted()
    let bytes: number
    try { bytes = await measure(signal) }
    catch (error) {
      signal.throwIfAborted()
      if (entry.budget.measureMissing === measure) throw error
      return
    }
    signal.throwIfAborted()
    entry.task.assertCurrent()
    // A later UI snapshot may have removed these originals while the decoder was running.
    if (entry.budget.measureMissing === measure) {
      entry.budget.imageBytes += bytes
      entry.budget.measureMissing = undefined
    }
  }

  async run(owner: number, ticket: FileJobTicket, bytes?: ArrayBuffer, maxLength = MAX_ATTACHMENT_TOTAL_CHARS, existing?: FileJobBudget) {
    const entry = this.lookup(owner, ticket)
    if (entry.phase !== "active") throw new Error("文件作业尚未取得读取许可")
    entry.phase = "running"
    entry.expires = Date.now() + 120_000
    let result: FileAttachment | undefined
    let pending = false
    try {
      entry.task.assertCurrent()
      if (!Number.isSafeInteger(maxLength) || maxLength < 0 || maxLength > MAX_ATTACHMENT_TOTAL_CHARS)
        throw new Error("无效的附件正文额度")
      if (existing !== undefined) {
        const observed: ObservedFileJobBudget = entry.task.trustedBudget?.(existing) ?? existing
        validateFileJobBudget(observed)
        if (observed.jobIds !== undefined || observed[missingFigureBytes]) entry.budget.measureMissing = observed[missingFigureBytes]
        Object.assign(entry.budget, this.currentBudget(entry.draft, entry.budget, observed))
        validateFileJobBudget(entry.budget)
      }
      while (entry.budget.measureMissing) await this.measurePending(entry, entry.budget.measureMissing)
      validateFileJobBudget(entry.budget)
      entry.controller.signal.throwIfAborted()
      // A selected photo consumes model context even when a text job finishes first.
      const imageCount = () => {
        let count = entry.budget.images
        for (const other of this.entries.values()) {
          if (other.budget === entry.budget && other.task.imageOnly && !other.result) count++
        }
        return count
      }
      const textLimit = entry.task.textBudget
        ? await entry.task.textBudget(imageCount()) : MAX_ATTACHMENT_TOTAL_CHARS
      entry.controller.signal.throwIfAborted()
      entry.task.assertCurrent()
      const share = (limit: number) => Math.max(0, Math.floor(
        (limit - entry.budget.chars) / Math.max(1, entry.pendingText.size)
      ))
      const remaining = Math.min(maxLength, share(textLimit))
      entry.task.begin?.(entry.ticket.token)
      pending = true
      // Embedded images are known only after parsing. Size the final excerpt before sealing it.
      const textLimitWithImages = async (newImages: number) => {
        if (!entry.task.textBudget || !newImages) return remaining
        const adjusted = await entry.task.textBudget(imageCount() + newImages)
        entry.controller.signal.throwIfAborted()
        return Math.min(remaining, share(adjusted))
      }
      const preview = entry.task.previewText
      result = await entry.task.run(bytes, preview ? MAX_ATTACHMENT_TOTAL_CHARS : remaining,
        entry.controller.signal, entry.ticket.token, preview ? undefined : textLimitWithImages)
      entry.controller.signal.throwIfAborted()
      entry.task.assertCurrent()
      if (preview && (result.deferredDocument || result.content.length ||
          result.embeddedImages?.length || result.embeddedImageCount)) {
        const limit = await textLimitWithImages(attachmentVisualCount(result))
        entry.controller.signal.throwIfAborted()
        entry.task.assertCurrent()
        result = preview(result, Math.min(limit, share(textLimit)))
      }
      while (entry.budget.measureMissing) await this.measurePending(entry, entry.budget.measureMissing)
      const chars = entry.budget.chars + result.content.length
      const images = entry.budget.images + attachmentVisualCount(result)
      if (result.content.length && (chars > textLimit || result.content.length > remaining))
        throw new Error("附件正文合计超过可用上下文额度，请减少附件或切换模型后重试")
      const imageBytes = (entry.budget.imageBytes ?? 0) + measuredBytes(result)
      validateFileJobBudget({ ...entry.budget, chars, images, imageBytes })
      entry.task.publishPreview?.(entry.ticket, result)
      Object.assign(entry.budget, { chars, images, imageBytes })
      entry.pendingText.delete(entry.task)
      entry.result = result
      entry.phase = "ready"
      // The draft now owns a bounded result until handoff, explicit release or scope loss.
      entry.expires = Infinity
      return result
    } catch (error) {
      try { if (result) await entry.task.rollback(result) }
      finally {
        try { if (pending) await entry.task.releasePending?.(entry.ticket.token) }
        finally { this.remove(entry, false) }
      }
      throw error
    } finally {
      this.releaseSlot(entry)
      this.pump()
    }
  }

  async accept(owner: number, ticket: FileJobTicket, durable = false) {
    return this.acceptJobs(owner, [ticket], durable)
  }

  async acceptJobs(owner: number, tickets: FileJobTicket[], durable = false) {
    if (!Array.isArray(tickets) || !tickets.length || tickets.length > MAX_ATTACHMENT_PICKER_FILES)
      throw new Error("无效的文件作业批次")
    const entries = tickets.map(ticket => this.lookup(owner, ticket))
    if (new Set(entries).size !== entries.length || entries.some(entry =>
      entry.draft !== entries[0].draft || entry.task.handoffScope !== entries[0].task.handoffScope))
      throw new Error("文件作业不属于同一草稿或已重复")
    const first = entries[0]
    if (entries.some(entry => entry.phase !== "ready")) throw new Error("文件作业尚未就绪")
    if (first.budget.measureMissing) {
      // Revalidate a newer draft snapshot only once for this handoff. Any revoked member
      // cancels the measurement before the batch can be transferred.
      for (const entry of entries) entry.phase = "checking"
      const signal = AbortSignal.any(entries.map(entry => entry.controller.signal))
      try {
        while (first.budget.measureMissing) await this.measurePending(first, first.budget.measureMissing, signal)
      } finally {
        for (const entry of entries) entry.phase = "ready"
      }
    }
    validateFileJobBudget(first.budget)
    for (const entry of entries) {
      this.lookup(owner, entry.ticket)
      if (entry.phase !== "ready") throw new Error("文件作业尚未就绪")
      try { entry.task.assertCurrent() } catch (error) {
        await this.cancel(owner, entry.ticket)
        throw error
      }
    }
    // Commit the durable acknowledgement and transfer every result without yielding.
    if (durable && !first.task.recordHandoff) throw new Error("此文件作业不支持持久接管确认")
    first.task.recordHandoff?.(entries.map(entry => entry.ticket), durable)
    for (const entry of entries) this.remove(entry, true)
  }

  private remove(entry: Entry, accepted: boolean) {
    if (!this.entries.delete(entry.ticket.token)) return
    entry.pendingText.delete(entry.task)
    if (!accepted) {
      entry.budget.count--
      entry.budget.bytes -= entry.task.size
      if (entry.result) {
        entry.budget.chars -= entry.result.content.length
        entry.budget.images -= attachmentVisualCount(entry.result)
        entry.budget.imageBytes = (entry.budget.imageBytes ?? 0) - measuredBytes(entry.result)
      }
    }
    this.releaseBudget(entry.draft, entry.budget)
    entry.release()
    console.info("[FileJob]", { outcome: accepted ? "accepted" : entry.controller.signal.aborted ? "cancelled" : "failed",
      phase: entry.phase, elapsedMs: Date.now() - entry.created, remaining: this.entries.size,
      sourceSize: entry.task.size <= 256 * 1024 ? "up-to-256KiB" : entry.task.size <= 1024 * 1024 ? "up-to-1MiB" :
        entry.task.size <= 5 * 1024 * 1024 ? "up-to-5MiB" : entry.task.size <= 20 * 1024 * 1024 ? "up-to-20MiB" : "up-to-50MiB" })
  }

  async cancel(owner: number, ticket: FileJobTicket) {
    if (!this.entries.has(ticket?.token)) return
    const entry = this.lookup(owner, ticket)
    entry.controller.abort(new Error("文件作业已取消，请重试或重新选择"))
    if (entry.phase === "running" || entry.phase === "measuring") return
    entry.wait?.reject(entry.controller.signal.reason)
    if (entry.phase === "active") this.releaseSlot(entry)
    this.remove(entry, false)
    this.pump()
    if (entry.result) {
      try { await entry.task.rollback(entry.result) }
      finally { await entry.task.releasePending?.(entry.ticket.token) }
    }
  }

  async sweep(owner?: number, now = Date.now()) {
    await Promise.allSettled([...this.entries.values()].filter(entry =>
      owner !== undefined ? entry.owner === owner : entry.expires <= now || !this.isCurrent(entry))
      .map(entry => this.cancel(entry.owner, entry.ticket)))
  }

  private isCurrent(entry: Entry) {
    try { entry.task.assertCurrent(); return true } catch { return false }
  }
}
