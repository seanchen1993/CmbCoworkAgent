import { openSqliteFile } from "../db/sqlite-file"
import path from "node:path"
import { setTimeout as delay } from "node:timers/promises"
import { parentPort, workerData, type MessagePort } from "node:worker_threads"
import { AsyncSemaphore } from "../agent/async-lock"
import { TURN_FILE_CHECKOUT_TIMEOUT_MS, TURN_FILE_REQUEST_TIMEOUT_MS } from "./turn-file-schema"
import {
  captureForWrite,
  historicalReplacementCounts,
  savedPatch,
  storeObservation,
  wasOutsideGitAtWrite,
  type CaptureMarker,
  type FileObservation
} from "./turn-file-store"

const db = openSqliteFile(workerData as string)
// Match the main WAL connection and avoid syncing the WAL for each capture.
db.exec("PRAGMA synchronous=NORMAL; PRAGMA busy_timeout=250")
const checkoutReads = new AsyncSemaphore(2)
const historicalCountReads = new AsyncSemaphore(1)
let pendingWrites = Promise.resolve()
let activeEvidenceReads = 0

type CheckoutResult = Awaited<ReturnType<typeof captureForWrite>>
type CheckoutProbe = { earliestWrite: number; result: Promise<CheckoutResult | null> }
const checkoutProbes = new Map<string, CheckoutProbe>()

async function trackEvidenceRead<T>(read: () => Promise<T>): Promise<T> {
  if (++activeEvidenceReads === 1) parentPort!.postMessage({ evidenceBusy: true })
  try {
    return await read()
  } finally {
    if (--activeEvidenceReads === 0) parentPort!.postMessage({ evidenceBusy: false })
  }
}

function startEvidenceProbe<T>(
  read: (signal: AbortSignal, begin: () => void) => Promise<T>,
  admissionTimeout = 500
): Promise<T | null> {
  const controller = new AbortController()
  const expired = Promise.withResolvers<null>()
  const expire = () => {
    controller.abort()
    expired.resolve(null)
  }
  const admissionDeadline = performance.now() + admissionTimeout
  let timer = setTimeout(expire, admissionTimeout)
  const begin = () => {
    clearTimeout(timer)
    const remaining = Math.max(0, admissionDeadline - performance.now())
    timer = setTimeout(expire, Math.min(500, remaining))
  }
  return Promise.race([read(controller.signal, begin), expired.promise])
    .catch(() => null).finally(() => clearTimeout(timer))
}

function startCheckoutProbe(read: () => Promise<CheckoutResult>): Promise<CheckoutResult | null> {
  return startEvidenceProbe((signal, begin) =>
    checkoutReads.run(() => {
      begin()
      return trackEvidenceRead(read)
    }, signal),
    // Budget for queued parents while still giving each entered probe at most 500 ms.
    TURN_FILE_CHECKOUT_TIMEOUT_MS
  )
}

/** Optional evidence for undo. A slow volume must still allow the historical diff to be saved. */
async function verifyCheckout(change: FileObservation): Promise<void> {
  const { checkoutAt, baseline, identity } = change
  if (!baseline || !change.target) return
  const parent = path.dirname(path.join(baseline.identity[0], change.path))
  if (!checkoutAt) {
    // Slow pre-write discovery may have missed a healthy non-Git workspace.
    // Never infer the absence of a repository from a changed directory.
    if (identity) {
      // Only an exclusive empty creation has no later content write that can
      // advance its ctime. Edits and ancestor directories keep the mtime bound.
      const emptyCreationChangedNs = change.before === null && change.after?.length === 0 &&
        baseline.file === null ? identity[2] : undefined
      change.checkoutVerified = (await startEvidenceProbe((signal) => checkoutReads.run(
        () => trackEvidenceRead(() => wasOutsideGitAtWrite(
          parent, identity[3], signal, change.absentGitParent, emptyCreationChangedNs
        )),
        signal
      ))) === true
    }
    return
  }
  const { startedAt, gitRoot } = checkoutAt
  const key = JSON.stringify([parent, gitRoot?.root, gitRoot?.marker])
  const capture = (started: number) => captureForWrite(baseline, change.path, started, gitRoot)
  const existing = checkoutProbes.get(key)
  let probe: CheckoutProbe
  if (existing) {
    existing.earliestWrite = Math.min(existing.earliestWrite, startedAt)
    probe = existing
  } else {
    probe = {
      earliestWrite: startedAt,
      result: startCheckoutProbe(() => {
        // Enroll completed writes only while queued. No write can join after
        // the first metadata read, and the oldest start is the strictest guard.
        checkoutProbes.delete(key)
        return capture(probe.earliestWrite)
      })
    }
    checkoutProbes.set(key, probe)
  }
  const shared = await probe.result
  if (checkoutProbes.get(key) === probe) checkoutProbes.delete(key)
  // A checkout change may invalidate the older write while this one still
  // has independent, valid evidence. Check this write using its own start.
  const checked = shared && !shared.verified && probe.earliestWrite < startedAt
    ? await startCheckoutProbe(() => capture(startedAt))
    : shared
  if (!checked) return
  const { gitDir, head } = checked.context
  change.baseline = gitDir && head ? { ...baseline, gitDir, head } : baseline
  change.checkoutVerified = checked.verified
}

async function retryHistoryWrite<T>(write: () => T | Promise<T>, current: () => boolean) {
  while (current()) {
    try {
      return await write()
    } catch (error) {
      const code = Number((error as { errcode?: number })?.errcode) & 0xff
      if (code !== 5 && code !== 6) throw error
      await delay(30)
    }
  }
  return undefined
}

async function clearCancelledCapture(
  { thread, turn, cancelledEvent }: CaptureMarker,
  current: () => boolean
) {
  const mark = db.prepare(
    "DELETE FROM turn_file_capture_events WHERE thread=? AND turn=? AND event=?"
  )
  await retryHistoryWrite(() => mark.run(thread, turn, cancelledEvent), current)
}

parentPort!.on(
  "message",
  (request: {
    port: MessagePort
    deadline: number
    change?: FileObservation
    captureMarker?: CaptureMarker
    review?: { thread: string; turn: string; id?: number }
  }) => {
    let closed = false
    request.port.once("close", () => {
      closed = true
    })
    let deadline = request.deadline
    const current = () => !closed && Date.now() < deadline
    const run = async () => {
      try {
        if (!current()) return
        const { review, change, captureMarker } = request
        if (change) deadline = Math.min(deadline, Date.now() + TURN_FILE_REQUEST_TIMEOUT_MS)
        const value = review
          ? review.id === undefined
            ? await historicalCountReads.run(() => historicalReplacementCounts(db, review.thread, review.turn, current))
            : await savedPatch(db, review.thread, review.turn, review.id)
          : captureMarker
              ? await clearCancelledCapture(captureMarker, current)
              // A recoverable SQLite lock can outlast busy_timeout. Keep this
              // observation in the FIFO until it commits or its request expires.
              : await retryHistoryWrite(() => storeObservation(db, change!, current), current)
        if (current()) request.port.postMessage({ value })
      } catch (error) {
        if (current()) {
          request.port.postMessage({
            error: error instanceof Error ? error.message : "文件记录不可用"
          })
        }
      } finally {
        request.port.close()
      }
    }
    // Each save updates the previous observation and the shared turn byte budget.
    if (request.change) {
      const verified = verifyCheckout(request.change)
      pendingWrites = pendingWrites.then(() => verified).then(run)
    } else void run()
  }
)
