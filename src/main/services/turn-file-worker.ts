import { DatabaseSync } from "node:sqlite"
import type { CompactWriteCall } from "../../shared/turn-file-changes"
import { setTimeout as delay } from "node:timers/promises"
import { parentPort, workerData, type MessagePort } from "node:worker_threads"
import { AsyncSemaphore } from "../agent/async-lock"
import { NativeSqliteAdapter } from "../db/native-sqlite-adapter"
import { TURN_FILE_REQUEST_TIMEOUT_MS } from "./turn-file-schema"
import { findArchivedToolFiles, type ArchivedToolOccurrence } from "./turn-file-tool-history"
import {
  historicalReplacementCounts,
  readCompactWriteTargets,
  savedPatch,
  storeObservation,
  type CaptureMarker,
  type FileObservation
} from "./turn-file-store"

const db = new DatabaseSync(workerData as string)
const history = new NativeSqliteAdapter(db)
// Match the main WAL connection and avoid syncing the WAL for each capture.
db.exec("PRAGMA synchronous=NORMAL; PRAGMA busy_timeout=250")
const historicalCountReads = new AsyncSemaphore(1)
let pendingWrites = Promise.resolve()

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
    review?: { thread: string } & (
      | { kind: "counts"; turn: string; id?: number }
      | { kind: "patch"; turn: string; id: number }
      | { kind: "writeTargets"; calls: readonly CompactWriteCall[]; oldestUpdatedAt: number }
      | { kind: "archivedToolFile"; turn: string; occurrence: ArchivedToolOccurrence }
    )
  }) => {
    const closed = new AbortController()
    request.port.once("close", () => {
      closed.abort()
    })
    let deadline = request.deadline
    const current = () => !closed.signal.aborted && Date.now() < deadline
    const run = async () => {
      try {
        if (!current()) return
        const { review, change, captureMarker } = request
        if (change) deadline = Math.min(deadline, Date.now() + TURN_FILE_REQUEST_TIMEOUT_MS)
        if (review?.kind === "writeTargets") {
          const value = readCompactWriteTargets(db, review.thread, review.calls, review.oldestUpdatedAt)
          if (current()) request.port.postMessage({ value })
          return
        }
        if (review?.kind === "archivedToolFile") {
          const [value] = findArchivedToolFiles(history, review.thread, review.turn, [review.occurrence])
          if (current()) request.port.postMessage({ value })
          return
        }
        const value = review
          ? review.kind === "counts"
            ? await historicalCountReads.run(() =>
              historicalReplacementCounts(db, review.thread, review.turn, { id: review.id, current })
            )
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
    if (request.change) pendingWrites = pendingWrites.then(run)
    else void run()
  }
)
parentPort!.postMessage({ ready: true })
