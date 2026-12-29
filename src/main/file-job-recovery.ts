import { createHash } from "node:crypto"
import { getDb } from "./db"
import {
  beginPendingFileJob, fileJobReceiptScope, recordFileJobHandoffs, type PendingFileJob
} from "./db/file-job-receipts"
import { recoverPendingChatAssets } from "./chat-images"
import type { FileJobTicket } from "../shared/file-jobs"
import { releaseDesignAttachment } from "./services/design/design-attachment-store"

const active = new Set<string>()
const rollingBack = new Map<string, Promise<void>>()

export function beginFileJob(job: PendingFileJob) {
  beginPendingFileJob(getDb(), job)
  active.add(job.token)
}

export function acceptFileJobs(job: Omit<PendingFileJob, "token">, tickets: FileJobTicket[], durable: boolean) {
  recordFileJobHandoffs(getDb(), job.owner.threadId, fileJobReceiptScope(job.scope, job.owner), tickets, durable)
  for (const ticket of tickets) active.delete(ticket.token)
}

type RecoverBotJob = (job: PendingFileJob) => Promise<void>

async function rollbackFileJob(token: string, recoverBot?: RecoverBotJob) {
  const db = getDb()
  const row = db.exec("SELECT scope_json,owner_json,assets,bot_preparation IS NOT NULL FROM file_job_pending WHERE token=?",
    [token])[0]?.values[0]
  if (!row) return
  const job: PendingFileJob = { token, scope: JSON.parse(String(row[0])), owner: JSON.parse(String(row[1])) }
  const assets = (JSON.parse(String(row[2])) as unknown[]).filter((id): id is string => typeof id === "string")
  if (job.scope.kind === "thread") await recoverPendingChatAssets(job.owner, assets)
  else if (job.scope.kind === "design" || job.scope.kind === "design-draft") {
    const scope = job.scope.kind === "design"
      ? { kind: "design" as const, id: job.scope.designSessionId }
      : { kind: "design-draft" as const, id: job.scope.draftId }
    await Promise.all(assets.map(id => releaseDesignAttachment(scope, id)))
  }
  else if (row[3]) {
    const rollback = recoverBot ?? (await import("./bots/file-job-recovery")).recoverUnacceptedBotFileJob
    await rollback(job)
  }
  // A crash during rollback leaves the exact plan in place for another pass.
  db.run("DELETE FROM file_job_origins WHERE job=?", [createHash("sha256").update(token).digest("hex")])
  db.run("DELETE FROM file_job_pending WHERE token=?", [token])
}

function recoverOne(token: string, recoverBot?: RecoverBotJob): Promise<void> {
  if (active.has(token)) return Promise.resolve()
  let work = rollingBack.get(token)
  if (!work) {
    work = rollbackFileJob(token, recoverBot).finally(() => { rollingBack.delete(token) })
    rollingBack.set(token, work)
  }
  return work
}

export function rollbackPendingFileJob(token: string, recoverBot?: RecoverBotJob) {
  active.delete(token)
  return recoverOne(token, recoverBot)
}

/** A failed cleanup leaves its row for the next sweep. Other roots can still make progress. */
export async function recoverPendingFileJobs() {
  const db = getDb()
  let after = 0
  for (;;) {
    const page = db.exec("SELECT rowid,token FROM file_job_pending WHERE rowid>? ORDER BY rowid LIMIT 64", [after])[0]?.values
    if (!page?.length) return
    for (const [rowid, token] of page) {
      after = Number(rowid)
      try { await recoverOne(String(token)) }
      catch (error) { console.warn("[FileJob] 无法清理未接管附件，将重试", (error as NodeJS.ErrnoException).code) }
    }
  }
}
