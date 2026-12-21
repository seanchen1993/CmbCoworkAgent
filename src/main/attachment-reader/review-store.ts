import { createCipheriv, createDecipheriv, createHmac, randomBytes } from "node:crypto"
import type { DatabaseSync } from "node:sqlite"
import type { ReaderReceipt } from "./transport"
import { referenceSchema, scopeSchema, type VaultReference, type VaultScope } from "./vault"

export interface ReviewPersistence {
  db: DatabaseSync
  key: Uint8Array
  scope: VaultScope
  ref: VaultReference
}

export interface Batch {
  kind: "text" | "figure"
  position: number
  task: string
  delivery: "pending" | "partial" | "confirmed" | "unknown"
  analysis?: string
  evidence?: string
}

const invalid = "无法验证核对记录，请先检查原任务"
const stale = "核对进度已改变，请重新确认"

/** One row per explicit, potentially billable attempt. The owner's grant must
 * still exist to read it. Revoke/expiry deletes the analysis even if another
 * holder of the same bytes survives. No question, URL, key or tool alias is stored. */
export class ReviewStore {
  private readonly db: DatabaseSync
  private readonly holder: string
  private readonly plan: string
  private readonly key: Buffer
  private slot = -1
  private attempts = 0

  constructor(options: ReviewPersistence, recipient: string, identity: string) {
    const scope = scopeSchema.parse(options.scope)
    const ref = referenceSchema.parse(options.ref)
    if (options.key.byteLength !== 32 || scope.recipient !== recipient) throw new Error(invalid)
    this.db = options.db
    this.holder = ref.holder
    const derive = (purpose: string) =>
      createHmac("sha256", options.key)
        .update(JSON.stringify(["attachment-review-v1", purpose, scope, ref, identity]))
        .digest()
    this.plan = derive("plan").toString("hex")
    this.key = derive("results")
    this.db.exec(
      "CREATE TABLE IF NOT EXISTS reader_review(" +
        "plan TEXT NOT NULL, slot INTEGER NOT NULL, attempt INTEGER NOT NULL," +
        "holder TEXT NOT NULL REFERENCES vault_holder(id) ON DELETE CASCADE," +
        "sealed BLOB NOT NULL, PRIMARY KEY(plan,slot,attempt)) WITHOUT ROWID;" +
        "CREATE INDEX IF NOT EXISTS reader_review_holder ON reader_review(holder)"
    )
  }

  private context(slot: number, attempt: number) {
    return Buffer.from(JSON.stringify([this.plan, this.holder, slot, attempt]))
  }

  next(slot: number) {
    const count = this.slot === slot ? this.attempts : 0
    const task = createHmac("sha256", this.key)
      .update(this.context(slot, count + 1))
      .digest("hex")
    return { task, retry: count > 0 }
  }

  restore(accept: (slot: number, batch: Batch) => void) {
    let nextSlot = 0
    let unknown = false
    const rows = this.db.prepare(
      "SELECT slot,attempt,holder,sealed FROM reader_review WHERE plan=? ORDER BY slot,attempt"
    )
    for (const row of rows.iterate(this.plan)) {
      const slot = Number(row.slot)
      const attempt = Number(row.attempt)
      const data = row.sealed
      if (
        unknown ||
        slot !== nextSlot ||
        row.holder !== this.holder ||
        !(data instanceof Uint8Array) ||
        attempt !== (this.slot === slot ? this.attempts : 0) + 1
      )
        throw new Error(invalid)
      try {
        const cipher = createDecipheriv("aes-256-gcm", this.key, data.subarray(0, 12))
        cipher.setAAD(this.context(slot, attempt))
        cipher.setAuthTag(data.subarray(12, 28))
        const raw = Buffer.concat([cipher.update(data.subarray(28)), cipher.final()])
        const { result } = JSON.parse(raw.toString("utf8")) as { result: Batch }
        accept(slot, result)
        if (result.delivery === "confirmed" && result.analysis && result.evidence) ++nextSlot
        unknown = result.delivery === "unknown"
        this.slot = slot
        this.attempts = attempt
      } catch {
        throw new Error(invalid)
      }
    }
  }

  /** First receipt claims a unique attempt before fetch. Until the whole round
   * settles, recovery treats the claim as unknown. A stale instance cannot
   * overwrite it or obtain the subsequent slot by replaying its approval. */
  save(slot: number, result: Batch, receipts: ReaderReceipt[], claim: boolean) {
    const attempt = (this.slot === slot ? this.attempts : 0) + (claim ? 1 : 0)
    const iv = randomBytes(12)
    const cipher = createCipheriv("aes-256-gcm", this.key, iv)
    cipher.setAAD(this.context(slot, attempt))
    const text = cipher.update(JSON.stringify({ result, receipts }), "utf8")
    const end = cipher.final()
    const sealed = Buffer.concat([iv, cipher.getAuthTag(), text, end])
    if (claim) {
      const row = this.db.prepare("SELECT lease FROM vault_holder WHERE id=?").get(this.holder)
      if (!row || JSON.parse(String(row.lease)).submitted !== true) throw new Error(invalid)
      const inserted = this.db
        .prepare(
          "INSERT INTO reader_review(plan,slot,attempt,holder,sealed) VALUES(?,?,?,?,?)" +
            " ON CONFLICT(plan,slot,attempt) DO NOTHING"
        )
        .run(this.plan, slot, attempt, this.holder, sealed)
      if (inserted.changes !== 1) throw new Error(stale)
      this.slot = slot
      this.attempts = attempt
    } else {
      const updated = this.db
        .prepare(
          "UPDATE reader_review SET sealed=? WHERE plan=? AND slot=? AND attempt=? AND holder=?"
        )
        .run(sealed, this.plan, slot, attempt, this.holder)
      if (updated.changes !== 1) throw new Error(stale)
    }
  }
}
