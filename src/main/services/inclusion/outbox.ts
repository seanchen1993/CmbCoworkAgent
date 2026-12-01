import { createHash } from "node:crypto"
import { mkdirSync, renameSync } from "node:fs"
import { join } from "node:path"
import { DatabaseSync } from "node:sqlite"
import { readBoundedResponseBody } from "../../harness-board/bounded-response-reader"
import {
  diagnosticError,
  diagnosticReturnCode,
  logInclusion,
  type InclusionLog
} from "./diagnostics"
import type { InclusionEvent } from "./protocol"

const BATCH_COUNT = 32
const BATCH_BYTES = 256 * 1024
const BODY_PREFIX = '{"inclusion_events":['
const BODY_SUFFIX = "]}"
const BODY_OVERHEAD = BODY_PREFIX.length + BODY_SUFFIX.length
const FLUSH_MS = 2000
const RETENTION_MS = 7 * 24 * 60 * 60 * 1000
interface BatchAttempt {
  reason:
    | "local_queue"
    | "network"
    | "response_body"
    | "invalid_json"
    | "business"
    | "http"
    | "timeout"
    | "shutdown"
  queueIds: number[]
  httpStatus?: number
  returnCode?: string
}

function openOutbox(file: string): DatabaseSync {
  const db = new DatabaseSync(file)
  try {
    db.exec(
      "PRAGMA page_size=4096; PRAGMA max_page_count=16384; PRAGMA busy_timeout=250; PRAGMA secure_delete=ON"
    )
    db.exec(
      "CREATE TABLE IF NOT EXISTS pending (id INTEGER PRIMARY KEY, created INTEGER NOT NULL, next_try INTEGER NOT NULL DEFAULT 0, payload TEXT NOT NULL); CREATE INDEX IF NOT EXISTS pending_age ON pending(created); CREATE INDEX IF NOT EXISTS pending_delivery ON pending(next_try,id)"
    )
    return db
  } catch (error) {
    db.close()
    throw error
  }
}

/** Only the inclusion worker opens this DB. Source text never enters the adoption DB or trace outbox. */
export class InclusionOutbox {
  private readonly db: DatabaseSync
  private timer?: NodeJS.Timeout
  private active?: Promise<void>
  private controller?: AbortController
  private closed = false
  private failures = 0
  private businessFailures = 0
  private addedDuringFlush = false
  private limit = BATCH_COUNT
  private retryAt = 0
  private nextSweep = 0

  constructor(
    private readonly endpoint: string,
    dataDir: string,
    private readonly post: typeof fetch = fetch,
    private readonly log: InclusionLog = logInclusion
  ) {
    const dir = join(dataDir, "inclusion-rate")
    mkdirSync(dir, { recursive: true, mode: 0o700 })
    const key = createHash("sha256").update(endpoint).digest("hex").slice(0, 24)
    const file = join(dir, key + ".sqlite")
    try {
      this.db = openOutbox(file)
    } catch (error) {
      // SQLite's primary error codes CORRUPT and NOTADB. Leave locked/full stores in place.
      if (![11, 26].includes(Number((error as { errcode?: number }).errcode) & 0xff)) throw error
      renameSync(file, file + ".corrupt")
      for (const sidecar of ["-journal", "-wal", "-shm"]) {
        try {
          renameSync(file + sidecar, file + ".corrupt" + sidecar)
        } catch (e) {
          if ((e as NodeJS.ErrnoException).code !== "ENOENT") throw e
        }
      }
      this.db = openOutbox(file)
      this.log("warn", "queue_recovered", { code: diagnosticError(error) })
    }
    this.schedule(FLUSH_MS) // Replay on launch even when no new files are edited.
  }

  enqueue(events: InclusionEvent[]) {
    if (!events.length) return
    this.sweep()
    this.db.exec("BEGIN IMMEDIATE")
    let firstQueueId = 0
    let lastQueueId = 0
    try {
      const insert = this.db.prepare("INSERT INTO pending(created,payload) VALUES (?,?)")
      for (const event of events) {
        const payload = JSON.stringify(event)
        if (Buffer.byteLength(payload) + BODY_OVERHEAD > BATCH_BYTES) {
          // Normal generation is split before enqueue. Oversized metadata cannot be truncated.
          throw new Error("inclusion record exceeds payload limit")
        }
        const result = insert.run(Number(event.time), payload)
        lastQueueId = Number(result.lastInsertRowid)
        if (!firstQueueId) firstQueueId = lastQueueId
      }
      this.db.exec("COMMIT")
    } catch (error) {
      if (this.db.isTransaction) this.db.exec("ROLLBACK")
      throw error
    }
    if (this.active) this.addedDuringFlush = true
    this.schedule(FLUSH_MS)
    return { firstQueueId, lastQueueId, count: events.length, firstReportId: events[0].report_id }
  }

  private sweep(): void {
    if (this.nextSweep > Date.now()) return
    const { changes } = this.db
      .prepare("DELETE FROM pending WHERE created < ?")
      .run(Date.now() - RETENTION_MS)
    if (changes) this.log("warn", "queue_expired", { count: Number(changes) })
    this.nextSweep = Date.now() + 60 * 60 * 1000
  }

  private schedule(delay: number): void {
    if (this.closed || this.active || this.timer) return
    this.timer = setTimeout(
      () => {
        this.timer = undefined
        void this.flush()
      },
      Math.max(delay, this.retryAt - Date.now())
    )
    this.timer.unref()
  }

  flush(): Promise<void> {
    if (this.closed) return Promise.resolve()
    if (this.active) return this.active
    if (this.timer) clearTimeout(this.timer)
    this.timer = undefined
    let again = true
    this.addedDuringFlush = false
    const started = Date.now()
    const attempt: BatchAttempt = { reason: "local_queue", queueIds: [] }
    this.active = this.sendBatch(attempt, started)
      .then((more) => {
        again = more
      })
      .catch((error) => {
        if (this.closed) {
          this.log("info", "batch_paused", { ...attempt, elapsedMs: Date.now() - started })
          return
        }
        this.failures = Math.min(this.failures + 1, 8)
        this.retryAt = Math.max(
          this.retryAt,
          Date.now() + Math.min(300_000, 1500 * 2 ** this.failures) + Math.random() * 1000
        )
        this.log("warn", "batch_retry", {
          ...attempt,
          code: diagnosticError(error),
          elapsedMs: Date.now() - started,
          retryInMs: Math.max(0, Math.ceil(this.retryAt - Date.now()))
        })
      })
      .finally(() => {
        this.active = undefined
        if (again || this.addedDuringFlush) this.schedule(100)
      })
    return this.active
  }

  private async sendBatch(attempt: BatchAttempt, started: number): Promise<boolean> {
    this.sweep()
    const ids = attempt.queueIds
    const payloads: string[] = []
    let bytes = BODY_OVERHEAD
    let oversizedId: number | undefined
    for (const row of this.db
      .prepare("SELECT id,payload FROM pending WHERE next_try <= ? ORDER BY next_try,id LIMIT ?")
      .iterate(Date.now(), this.limit)) {
      const payload = row.payload as string
      const nextBytes = bytes + Buffer.byteLength(payload) + (ids.length ? 1 : 0)
      if (nextBytes > BATCH_BYTES) {
        if (!ids.length) oversizedId = Number(row.id)
        break
      }
      bytes = nextBytes
      ids.push(Number(row.id))
      payloads.push(payload)
    }
    if (oversizedId !== undefined) {
      // Older App versions could persist single records larger than one request.
      this.db.prepare("DELETE FROM pending WHERE id = ?").run(oversizedId)
      this.log("warn", "record_rejected", { reason: "payload_too_large", queueIds: [oversizedId] })
      return true
    }
    if (!ids.length) {
      const next = this.db.prepare("SELECT min(next_try) AS next FROM pending").get()?.next
      if (!next) return false
      this.retryAt = Number(next)
      return true
    }
    this.controller = new AbortController()
    const signal = AbortSignal.any([this.controller.signal, AbortSignal.timeout(8000)])
    try {
      attempt.reason = "network"
      const response = await this.post(this.endpoint, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        redirect: "error",
        signal,
        body: BODY_PREFIX + payloads.join(",") + BODY_SUFFIX
      })
      attempt.httpStatus = response.status
      if (response.ok) {
        attempt.reason = "response_body"
        const body = await readBoundedResponseBody(response, 32 * 1024, "inclusion-rate", signal)
        attempt.reason = "invalid_json"
        const returnCode: unknown = JSON.parse(body.toString("utf8"))?.returnCode
        attempt.returnCode = diagnosticReturnCode(returnCode)
        if (returnCode !== "SUC0000") {
          attempt.reason = "business"
          // An unacknowledged record stays durable. Isolate repeated business
          // rejections so one record cannot hold up valid edits for seven days.
          if (++this.businessFailures >= 3) {
            if (ids.length > 1) {
              this.limit = Math.ceil(ids.length / 2)
              this.log("warn", "batch_split", { ...attempt, nextLimit: this.limit })
            } else {
              attempt.reason = "local_queue"
              this.db
                .prepare("UPDATE pending SET next_try=? WHERE id=?")
                .run(Date.now() + 300_000, ids[0])
              this.limit = BATCH_COUNT
              attempt.reason = "business"
              this.log("warn", "record_deferred", { ...attempt, retryInMs: 300_000 })
            }
          }
          throw new Error("unacknowledged")
        }
      } else {
        attempt.reason = "http"
        void response.body?.cancel().catch(() => undefined)
        const seconds = Number(response.headers.get("retry-after"))
        if (response.status === 429 && seconds > 0)
          this.retryAt = Date.now() + Math.min(3600, seconds) * 1000
        // Isolate a permanently invalid entry without sacrificing its neighbours.
        if (![400, 413, 422].includes(response.status)) throw new Error("unavailable")
        if (ids.length > 1) {
          this.limit = Math.ceil(ids.length / 2)
          this.log("warn", "batch_split", { ...attempt, nextLimit: this.limit })
          return true
        }
      }
      attempt.reason = "local_queue"
      this.db
        .prepare("DELETE FROM pending WHERE id IN (" + ids.map(() => "?").join(",") + ")")
        .run(...ids)
      this.log(response.ok ? "info" : "warn", response.ok ? "batch_ack" : "record_rejected", {
        queueIds: ids,
        count: ids.length,
        httpStatus: response.status,
        returnCode: attempt.returnCode,
        elapsedMs: Date.now() - started
      })
      this.limit = BATCH_COUNT
      this.businessFailures = 0
      this.failures = 0
      this.retryAt = 0
      return true
    } catch (error) {
      if (signal.aborted) attempt.reason = this.closed ? "shutdown" : "timeout"
      throw error
    } finally {
      this.controller = undefined
    }
  }

  async close(): Promise<void> {
    this.closed = true
    clearTimeout(this.timer)
    this.controller?.abort()
    await this.active
    this.db.close()
  }
}
