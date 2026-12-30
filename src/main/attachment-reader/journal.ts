import { createHmac } from "node:crypto"
import type { DatabaseSync } from "node:sqlite"
import { z } from "zod"
import { AttachmentReadRound } from "./round"
import type { ReaderCommand } from "./protocol"
import { AttachmentReview } from "./review"
import { readWithModel, type ReaderReceipt, type ReaderRoute } from "./transport"
import {
  AttachmentVault,
  rangeSchema,
  referenceSchema,
  scopeSchema,
  type VaultHost,
  type VaultScope
} from "./vault"

const submissionId = z.string().regex(/^[a-zA-Z0-9_-]{1,128}$/)
export const taskSchema = z.strictObject({
  submission: submissionId,
  scope: scopeSchema,
  question: z
    .string()
    .min(1)
    .max(96_000)
    .refine((value) => !!value.trim()),
  sources: z
    .array(z.strictObject({ ref: referenceSchema, range: rangeSchema }))
    .min(1)
    .max(256)
})
export type ReaderTask = z.infer<typeof taskSchema>

type State =
  | "queued"
  | "running"
  | "cancelled"
  | "expired"
  | "completed"
  | "unknown"
  | "rejected"
  | "interrupted"
interface Entry {
  owner: string
  materials?: string[]
  plan: string
  expires: number
  state: State
  requests: ReaderReceipt[]
}

const denied = "读取提交已失效或与原授权不一致"
const conflict = "读取提交已处理，请查询原提交状态，禁止重复发送"

/** Exclusive, authenticated VaultHost only. Queue entries commit to the exact approved input.
 * No question, answer, key, tool alias or reusable capability is recoverable from the journal.
 * After restart the trusted caller must re-present the same task and fresh authorization. */
export class ReaderJournal {
  readonly vault: AttachmentVault
  private readonly account: string
  private readonly key: Buffer
  private closed = false

  constructor(
    private readonly db: DatabaseSync,
    private readonly host: VaultHost
  ) {
    this.vault = new AttachmentVault(db, host)
    this.account = host.account
    this.key = Buffer.from(host.key)
    db.exec(
      "CREATE TABLE IF NOT EXISTS reader_journal(" +
        "id TEXT PRIMARY KEY, state TEXT NOT NULL, body TEXT NOT NULL, proof TEXT NOT NULL);" +
        "CREATE INDEX IF NOT EXISTS reader_active ON reader_journal(state)"
    )
    this.installProgressIndex()
    // Exclusive connection. No previous process can still own a running claim.
    for (const row of db.prepare("SELECT id FROM reader_journal WHERE state='running'").all()) {
      const id = String(row.id)
      const entry = this.load(id)!
      this.stop(id, entry)
    }
  }

  /** Only pointers are indexed. Verify every selected journal row again before
   * reporting coverage. Confirmed requests are immutable, so repeated reads of
   * identical positions need only one witness. Unknown submissions stay distinct.
   * A trigger also covers writes by an older service after a rollback. */
  private installProgressIndex() {
    if (
      this.db
        .prepare("SELECT 1 FROM sqlite_schema WHERE type='trigger' AND name='reader_track'")
        .get()
    )
      return
    this.db.exec("SAVEPOINT reader_upgrade")
    try {
      this.db.exec(`
        CREATE TABLE IF NOT EXISTS reader_evidence(
          material TEXT NOT NULL, slot TEXT NOT NULL,
          submission TEXT NOT NULL REFERENCES reader_journal(id) ON DELETE CASCADE,
          PRIMARY KEY(material,slot)
        ) WITHOUT ROWID;
        CREATE VIEW IF NOT EXISTS reader_witnesses AS
          SELECT m.value AS material,
            json_array(r.value->>'revision', r.value->>'kind', r.value->>'partial',
                       r.value->'positions') AS slot, j.id AS submission
          FROM reader_journal j, json_each(j.body,'$.materials') m,
               json_each(j.body,'$.requests') r
          WHERE j.state NOT IN ('queued','expired','cancelled')
            AND r.value->>'status'='confirmed' AND r.value->>'kind'<>'directory'
          UNION ALL
          SELECT m.value, j.id, j.id
          FROM reader_journal j, json_each(j.body,'$.materials') m
          WHERE j.state='unknown';
        INSERT OR IGNORE INTO reader_evidence SELECT * FROM reader_witnesses;
        CREATE TRIGGER reader_track AFTER UPDATE OF body ON reader_journal
          WHEN NEW.state NOT IN ('queued','expired','cancelled')
        BEGIN
          INSERT OR IGNORE INTO reader_evidence
            SELECT * FROM reader_witnesses WHERE submission=NEW.id;
        END;
        RELEASE reader_upgrade;
      `)
    } catch (error) {
      if (this.db.isTransaction) this.db.exec("ROLLBACK TO reader_upgrade; RELEASE reader_upgrade")
      throw error
    }
  }

  private check() {
    const now = this.host.now?.() ?? Date.now()
    if (
      this.closed ||
      !Number.isSafeInteger(now) ||
      now < 0 ||
      this.host.isolated() !== true ||
      this.host.account !== this.account
    )
      throw new Error(denied)
    return now
  }

  private mac(...data: unknown[]) {
    return createHmac("sha256", this.key)
      .update(JSON.stringify(["reader-v1", this.account, ...data]))
      .digest("hex")
  }

  private load(id: string) {
    this.check()
    const row = this.db.prepare("SELECT * FROM reader_journal WHERE id=?").get(id)
    if (!row) return
    if (row.proof !== this.mac("entry", id, row.state, row.body)) throw new Error(denied)
    return { ...(JSON.parse(String(row.body)) as Entry), proof: String(row.proof) }
  }

  private save(id: string, entry: Entry & { proof?: string }) {
    this.check()
    const { proof, ...value } = entry
    const body = JSON.stringify(value)
    const next = this.mac("entry", id, value.state, body)
    // The proof also fences late callbacks from a previous request or process.
    const result = proof
      ? this.db
          .prepare("UPDATE reader_journal SET state=?,body=?,proof=? WHERE id=? AND proof=?")
          .run(value.state, body, next, id, proof)
      : this.db
          .prepare("INSERT INTO reader_journal VALUES(?,?,?,?)")
          .run(id, value.state, body, next)
    if (result.changes !== 1) throw new Error(conflict)
    entry.proof = next
  }

  private stop(id: string, entry: Entry & { proof: string }) {
    const last = entry.requests.at(-1)
    if (last?.status === "attempted") last.status = "unknown"
    entry.state =
      last?.status === "unknown" || last?.status === "rejected" ? last.status : "interrupted"
    this.save(id, entry)
  }

  private find(scope: VaultScope, submission: string) {
    const owner = this.mac("owner", scopeSchema.parse(scope))
    const id = this.mac("submission", submissionId.parse(submission), scope.recipient)
    const entry = this.load(id)
    if (entry && entry.owner !== owner) throw new Error(denied)
    if (entry?.state === "queued" && this.check() >= entry.expires) {
      entry.state = "expired"
      this.save(id, entry)
    }
    return { id, owner, entry }
  }

  lookup(scope: VaultScope, submission: string) {
    const { entry } = this.find(scope, submission)
    return entry && { state: entry.state, requests: entry.requests }
  }

  /** Confirmed positions are delivery evidence only. Never rehydrate an answer
   * or a live grant. Searches return excerpts and cannot count as whole pieces. */
  progress(scope: VaultScope, ref: ReaderTask["sources"][number]["ref"]) {
    const owner = this.mac("owner", scopeSchema.parse(scope))
    const material = this.mac("material", owner, referenceSchema.parse(ref))
    const item = this.vault.describe(scope, ref)
    const passages = new Set<number>(),
      figures = new Set<number>(),
      excerpts = new Set<number>()
    let uncertain = 0
    const witnesses = this.db.prepare(
      "SELECT DISTINCT submission AS id FROM reader_evidence WHERE material=?"
    )
    for (const row of witnesses.iterate(material)) {
      const entry = this.load(String(row.id))
      if (entry?.owner !== owner || !entry.materials?.includes(material)) continue
      if (entry.state === "unknown") uncertain++
      for (const request of entry.requests) {
        if (
          request.revision !== ref.revision ||
          request.status !== "confirmed" ||
          request.kind === "directory"
        )
          continue
        const seen = request.partial ? excerpts : request.kind === "text" ? passages : figures
        for (const number of request.positions) seen.add(number)
      }
    }
    return {
      passages: item.range.passages.filter((p) => passages.has(p)),
      figures: item.range.figures.filter((p) => figures.has(p)),
      excerpts: item.range.passages.filter((p) => excerpts.has(p)),
      uncertain
    }
  }

  /** A status request is local. An approval binds one specific attempt and
   * cannot authorize the following batch or a retry after reconnecting. */
  async review(
    request: Extract<ReaderCommand, { action: "review" }>,
    route: () => ReaderRoute,
    signal: AbortSignal
  ) {
    const { scope, ref, question, step } = request
    const file = this.vault.reviewGrant(scope, ref)
    const open = (source: typeof file) =>
      new AttachmentReview({
        recipient: scope.recipient,
        question,
        route,
        source,
        page: { start: request.start },
        missing: source.missing,
        signal,
        persistence: { db: this.db, key: this.key, scope, ref },
        record: () => {
          signal.throwIfAborted()
          this.check()
        }
      })
    let review = open(file)
    let progress = review.progress()
    const previous = progress.next
    if (step) {
      if (
        !previous ||
        previous.task !== step.task ||
        previous.retry !== step.retry ||
        previous.delivery === "unknown"
      )
        throw new Error(conflict)
      // First submission replaces the draft lease. Only the new grant is
      // usable afterwards. Subsequent steps never extend this deadline.
      this.vault.submit(scope, ref)
      if (!file.submitted) review = open(this.vault.reviewGrant(scope, ref))
      progress = await review.continueOne(step.retry, step.task)
    }
    const { batches, next, ...summary } = progress
    return {
      ...summary,
      next,
      // Keep the model's internal task IDs out of the approval protocol.
      results: batches.map((batch) => ({
        kind: batch.kind,
        position: batch.position,
        delivery: batch.delivery,
        analysis: batch.analysis,
        evidence: batch.evidence
      }))
    }
  }

  cancel(scope: VaultScope, submission: string) {
    const { id, entry } = this.find(scope, submission)
    if (entry?.state === "cancelled") return
    if (entry?.state !== "queued") throw new Error(conflict)
    entry.state = "cancelled"
    this.save(id, entry)
  }

  enqueue(input: ReaderTask, route: ReaderRoute) {
    const task = taskSchema.parse(input)
    const { id, owner, entry } = this.find(task.scope, task.submission)
    const plan = this.mac("plan", this.mac("task", task), route)
    if (entry) {
      if (entry.plan !== plan) throw new Error(denied)
      return entry.state
    }
    for (const { ref, range } of task.sources) this.vault.grant(task.scope, ref, range)
    this.save(id, {
      owner,
      materials: task.sources.map(({ ref }) => this.mac("material", owner, ref)),
      plan,
      expires: this.check() + 86_400_000,
      state: "queued",
      requests: []
    })
    return "queued"
  }

  async run(
    input: ReaderTask,
    route: () => ReaderRoute,
    signal: AbortSignal,
    assertCurrent: () => void = () => {}
  ) {
    const task = taskSchema.parse(input)
    const { id, entry } = this.find(task.scope, task.submission)
    if (entry?.state !== "queued") throw new Error(conflict)
    // Large position lists are immutable local copies. Verify the changing route separately.
    const taskDigest = this.mac("task", task)
    const current = () => {
      signal.throwIfAborted()
      assertCurrent()
      this.check()
      const endpoint = structuredClone(route())
      if (this.mac("plan", taskDigest, endpoint) !== entry.plan) throw new Error(denied)
      return endpoint
    }
    const initial = current()
    const references = task.sources.map((source) => source.ref)
    this.vault.commitSubmission(task.scope, references, () => {
      if (this.check() >= entry.expires) throw new Error(denied)
      entry.state = "running"
      this.save(id, entry)
    })
    try {
      const documents = task.sources.map(({ ref, range }) =>
        this.vault.grant(task.scope, ref, range)
      )
      const round = new AttachmentReadRound(documents, {
        text: true,
        image: true,
        requireSelectedFigures: true,
        visionToolResults: initial.visionToolResults === true,
        limits: initial.imageLimits,
        remainingTokens: initial.inputBudget,
        signal,
        assertCurrent: current
      })
      const answer = await readWithModel({
        round,
        signal,
        question: task.question,
        route: current,
        revisions: documents.map((doc) => doc.revision),
        record: (receipt) => {
          const last = entry.requests.at(-1)
          if (receipt.status === "attempted") {
            if (
              (last && last.status !== "confirmed") ||
              receipt.sequence !== entry.requests.length + 1
            )
              throw new Error(conflict)
            entry.requests.push(receipt)
          } else {
            if (
              last?.status !== "attempted" ||
              last.sequence !== receipt.sequence ||
              last.digest !== receipt.digest
            )
              throw new Error(conflict)
            last.status = receipt.status
          }
          this.save(id, entry)
        }
      })
      current()
      if (!answer || entry.requests.at(-1)?.status !== "confirmed") throw new Error(denied)
      entry.state = "completed"
      this.save(id, entry)
      return answer
    } catch (error) {
      if (!this.closed) this.stop(id, entry)
      throw error
    }
  }

  close() {
    if (this.closed) return
    this.closed = true
    this.key.fill(0)
    this.vault.close()
  }
}
