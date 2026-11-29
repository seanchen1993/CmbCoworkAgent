import path from "node:path"
import { lstat, realpath } from "node:fs/promises"
import { randomUUID } from "node:crypto"
import { setTimeout as delay } from "node:timers/promises"
import { MessageChannel, type Worker } from "node:worker_threads"
import { AsyncSemaphore } from "../agent/async-lock"
import { getDbPath } from "../storage"
import { getDb } from "../db"
import { getCmbCoworkAgentDataRoot } from "../app-data-root"
import { findProtectedMarketRootAsync } from "./market-content"
import { openStableFileHandle, readStableFileHandleBounded } from "./stable-file-handle"
import {
  isPrivateTurnFile,
  MAX_IMAGE_BYTES,
  MAX_TURN_EVENTS,
  MAX_TURN_FILES,
  TURN_FILE_CHECKOUT_TIMEOUT_MS,
  TURN_FILE_PATCH_TIMEOUT_MS,
  TURN_FILE_REQUEST_TIMEOUT_MS,
  safeRelativePath,
  threadIncarnationSql,
  type TurnFileCaptureOptions,
  type TurnFileObserver,
  type TurnFileWrite
} from "./turn-file-schema"
import {
  canKeepTurnFileSnapshot,
  filePathGuard,
  findFileGitRoot,
  verifyTurnFileCapture,
  type CaptureMarker,
  type CaptureRepository,
  type FileObservation,
  type TurnFileVerification
} from "./turn-file-store"
import {
  fallbackIncompleteTurns as readFallbackIncompleteTurns,
  readIncarnation,
  reserveIncompleteCapture,
  tryHistoryWrite,
  type FallbackCapture
} from "./turn-file-sidecars"

const MAX_ACTIVE_HISTORY_REQUESTS = 24
const MAX_QUEUED_HISTORY_REQUESTS = MAX_TURN_FILES
const MAX_REVIEW_REQUESTS = 24
const historyRequests = new AsyncSemaphore(MAX_ACTIVE_HISTORY_REQUESTS)
// One serialized diff may use its full CPU budget for each admitted file.
const QUEUE_ADMISSION_TIMEOUT_MS = 5000 + MAX_QUEUED_HISTORY_REQUESTS * TURN_FILE_PATCH_TIMEOUT_MS
// Preserve the former 5s database wait plus the 2s recovery window off the main thread.
const MARKER_TIMEOUT_MS = 7000
const MAX_PENDING_BYTES = 8 * 1024 * 1024
let starting: Promise<Worker> | undefined
let retiring: Promise<unknown> | undefined
const evidenceBusy = new WeakSet<Worker>()
let idle: NodeJS.Timeout | undefined
let saveRecovery: { owner: Promise<Worker>; timer: NodeJS.Timeout } | undefined
let outstanding = 0
let outstandingHistory = 0
let outstandingObservations = 0
let outstandingReviews = 0
let pendingBytes = 0
const pendingCaptures = new Map<string, Set<Promise<void>>>()
const pendingCaptureAdmissions = new Map<string, Promise<void>>()
type TurnFileGitLookup = { result?: CaptureRepository | null; absentParent?: string }
const pendingGitDiscovery = new Map<string, TurnFileGitLookup>()

function discoverGitForWrite(root: string, relative: string) {
  const parent = path.dirname(path.join(root, relative))
  const pending = pendingGitDiscovery.get(parent)
  if (pending) return pending
  if (pendingGitDiscovery.size >= MAX_TURN_FILES) return
  const next: TurnFileGitLookup = {}
  pendingGitDiscovery.set(parent, next)
  void findFileGitRoot(root, relative, (missing) => {
    // Creating a file changes its parent even when we already checked for .git there.
    next.absentParent ??= missing
  }).then(
    (repository) => { next.result = repository ?? null },
    () => {}
  ).finally(() => pendingGitDiscovery.delete(parent))
  return next
}

function clearSaveRecovery(owner: Promise<Worker>) {
  if (saveRecovery?.owner !== owner) return
  clearTimeout(saveRecovery.timer)
  saveRecovery = undefined
}

function discard(owner: Promise<Worker>) {
  clearSaveRecovery(owner)
  if (starting !== owner) return
  starting = undefined
  // Worker termination waits for entered native filesystem calls. Do not
  // allocate another worker's share of libuv before the old one exits.
  const exit = owner.then((worker) => worker.terminate()).catch(() => {})
  retiring = exit
  void exit.then(() => { if (retiring === exit) retiring = undefined })
}

function scheduleIdle(owner: Promise<Worker>) {
  clearTimeout(idle)
  idle = setTimeout(() => {
    void owner.then((worker) => {
      if (outstanding === 0 && !evidenceBusy.has(worker)) discard(owner)
    }).catch(() => {})
  }, 5000)
  idle.unref()
}

async function request<T>(payload: object): Promise<T> {
  const timeoutMs = "captureMarker" in payload ? MARKER_TIMEOUT_MS : TURN_FILE_REQUEST_TIMEOUT_MS
  if ("review" in payload) {
    if (outstandingReviews >= MAX_REVIEW_REQUESTS) throw new Error("文件历史请求过多")
    return sendRequest<T>(payload, Date.now() + timeoutMs)
  }
  return withHistoryAdmission(() => {
    // Earlier saves share checkout verification and then compute their diffs in order.
    const queueMs = "change" in payload && outstandingObservations
      ? TURN_FILE_CHECKOUT_TIMEOUT_MS + outstandingObservations * TURN_FILE_PATCH_TIMEOUT_MS
      : 0
    return sendRequest<T>(payload, Date.now() + timeoutMs + queueMs)
  })
}

async function withHistoryAdmission<T>(run: () => Promise<T>): Promise<T> {
  if (outstandingHistory >= MAX_ACTIVE_HISTORY_REQUESTS + MAX_QUEUED_HISTORY_REQUESTS) {
    throw new Error("文件历史请求过多")
  }
  const queued = outstandingHistory++ >= MAX_ACTIVE_HISTORY_REQUESTS
  const admissionTimeout = queued ? AbortSignal.timeout(QUEUE_ADMISSION_TIMEOUT_MS) : undefined
  try {
    return await historyRequests.run(run, admissionTimeout)
  } catch (error) {
    if (admissionTimeout?.aborted) {
      throw new Error("文件历史处理超时")
    }
    throw error
  } finally {
    outstandingHistory--
  }
}

async function sendRequest<T>(payload: object, deadline: number): Promise<T> {
  const timeoutMs = deadline - Date.now()
  if (timeoutMs <= 0) throw new Error("文件历史处理超时")
  const review = "review" in payload
  const observation = "change" in payload
  const save = observation || "captureMarker" in payload
  clearTimeout(idle)
  outstanding++
  if (review) outstandingReviews++
  if (observation) outstandingObservations++
  const owner = (starting ??= Promise.resolve(retiring)
    .then(() => import("./turn-file-worker?nodeWorker"))
    .then((module) => {
      const worker = module.default({
        workerData: getDbPath(),
        name: "turn-file-history",
        resourceLimits: { maxOldGenerationSizeMb: 128 }
      })
      worker.on("error", () => discard(owner))
      worker.on("message", (message: { evidenceBusy?: boolean }) => {
        if (message.evidenceBusy === true) evidenceBusy.add(worker)
        else if (message.evidenceBusy === false) {
          evidenceBusy.delete(worker)
          if (outstanding === 0 && starting === owner) scheduleIdle(owner)
        }
      })
      worker.once("exit", () => {
        clearSaveRecovery(owner)
        if (starting === owner) starting = undefined
      })
      worker.unref()
      return worker
    }))
  try {
    return await new Promise<T>((resolve, reject) => {
      const { port1, port2 } = new MessageChannel()
      let finished = false
      const timeout = setTimeout(() => {
        close()
        port2.close()
        reject(new Error("文件历史处理超时"))
        // A healthy save clears this timer. A stuck save must eventually release the FIFO.
        if (save && starting === owner && !saveRecovery) {
          const timer = setTimeout(() => discard(owner), TURN_FILE_REQUEST_TIMEOUT_MS)
          timer.unref()
          saveRecovery = { owner, timer }
        }
      }, timeoutMs)
      function close() {
        finished = true
        clearTimeout(timeout)
        port1.close()
      }
      port1.once("message", (reply: { error?: string; value?: T }) => {
        close()
        if (save) clearSaveRecovery(owner)
        if (reply.error) reject(new Error(reply.error))
        else resolve(reply.value as T)
      })
      port1.once("close", () => {
        close()
        reject(new Error("文件历史读取中断"))
      })
      void owner
        .then((worker) => {
          if (finished) return
          if (starting !== owner) throw new Error("文件历史处理已中断")
          worker.postMessage({ ...payload, deadline, port: port2 }, [port2])
        })
        .catch((error) => {
          port2.close()
          close()
          reject(error)
        })
    })
  } finally {
    if (review) outstandingReviews--
    if (observation) outstandingObservations--
    const active = starting
    if (--outstanding === 0 && active) scheduleIdle(active)
    void owner.catch(() => {
      clearSaveRecovery(owner)
      if (starting === owner) starting = undefined
    })
  }
}

export function getHistoricalReplacementCounts(thread: string, turn: string) {
  return request<Record<number, { added: number; removed: number }>>({ review: { thread, turn } })
}

export function getTurnPatch(thread: string, turn: string, id: number) {
  return request<string>({ review: { thread, turn, id } })
}

function trackCapture(thread: string, turn: string): () => void {
  const key = JSON.stringify([thread, turn])
  const pending = pendingCaptures.get(key) ?? new Set<Promise<void>>()
  pendingCaptures.set(key, pending)
  const { promise, resolve } = Promise.withResolvers<void>()
  pending.add(promise)
  return () => {
    if (!pending.delete(promise)) return
    if (!pending.size) pendingCaptures.delete(key)
    resolve()
  }
}

/** A stopped graph can settle before a file tool finishes saving its history. */
export function waitForTurnCaptures(thread: string, turns: readonly string[]) {
  if (!pendingCaptures.size) return
  const pending = turns.flatMap((turn) => [
    ...(pendingCaptures.get(JSON.stringify([thread, turn])) ?? [])
  ])
  return pending.length ? Promise.all(pending) : undefined
}

export async function retryHistoryWrite<T>(
  database: ReturnType<typeof getDb>,
  write: () => T,
  verify?: () => Promise<void>,
  retry: { timeoutMs?: number; signal?: AbortSignal } = {}
): Promise<T> {
  const deadline = performance.now() + (retry.timeoutMs ?? 5000)
  for (;;) {
    retry.signal?.throwIfAborted()
    if (verify) await verify()
    try {
      return tryHistoryWrite(database, write)
    } catch (error) {
      const code = Number((error as { errcode?: number })?.errcode) & 0xff
      if ((code !== 5 && code !== 6) || performance.now() >= deadline) throw error
      await delay(30, undefined, { signal: retry.signal })
    }
  }
}

export function fallbackIncompleteTurns(
  thread: string,
  turns: readonly string[],
  promote = false
): string[] {
  return readFallbackIncompleteTurns(getDb, thread, turns, promote)
}

async function recordedFilePath(
  root: string,
  relative: string,
  { read, signal }: TurnFileVerification
): Promise<{ relative: string; physicalPath?: string }> {
  const file = path.join(root, relative)
  let physicalPath: string | undefined
  try {
    const [physicalRoot, physicalFile] = await Promise.all([
      read(() => realpath(root)),
      read(() => realpath(file)).catch((error: NodeJS.ErrnoException) => {
        if (error.code !== "ENOENT") throw error
        return null
      })
    ])
    physicalPath = physicalFile ?? path.join(await read(() => realpath(path.dirname(file))), path.basename(file))
    const recorded = path.relative(physicalRoot, physicalPath)
    if (recorded === relative || !safeRelativePath(recorded)) return { relative, physicalPath }

    // Use the filesystem's spelling on case-insensitive volumes. Keep a symlink's
    // original spelling so the path guard can reject it, even for an in-root target.
    const parts = relative.split(path.sep)
    let entry = root
    for (const part of physicalFile ? parts : parts.slice(0, -1)) {
      entry = path.join(entry, part)
      if ((await read(() => lstat(entry))).isSymbolicLink()) return { relative, physicalPath }
    }
    return { relative: recorded, physicalPath }
  } catch {
    signal.throwIfAborted()
    return { relative, physicalPath }
  }
}

export function createFileObserver(
  thread: string,
  turn: string,
  root: string,
  toolCall: () => string | undefined
): TurnFileObserver {
  const blockedRoot = getCmbCoworkAgentDataRoot()
  const capturedPaths = new Map<string, boolean>()
  let incarnation: string | undefined

  function targetPath(file: string): string | undefined {
    const relative = path.relative(root, file)
    if (!safeRelativePath(relative) || isPrivateTurnFile(file, blockedRoot)) return
    return relative
  }

  function recordCaptureEvent(
    database: ReturnType<typeof getDb>,
    event: string,
    owner: string,
    alreadyWritten: boolean
  ): "capture" | "overflow" | undefined {
    const recorded = database.exec(
      `INSERT INTO turn_file_capture_events(thread,turn,event,state)
      SELECT ?,?,?,'pending' WHERE (SELECT count(*) FROM turn_file_capture_events WHERE thread=? AND turn=?) < ?
        AND EXISTS(SELECT 1 FROM threads WHERE thread_id=? AND ${threadIncarnationSql}=?)
      RETURNING event`,
      [thread, turn, event, thread, turn, MAX_TURN_EVENTS, thread, owner]
    )
    if (recorded[0]?.values.length) return "capture"
    if (alreadyWritten) {
      recordOverflow(database, owner)
      return undefined
    }

    // Keep an individual pending marker until this attempt either mutates
    // the file or cancels. An existing overflow row already blocks rewind.
    const overflow = database.exec(
      `INSERT INTO turn_file_capture_events(thread,turn,event,state)
      SELECT ?,?,?,'pending' WHERE EXISTS(
        SELECT 1 FROM threads WHERE thread_id=? AND ${threadIncarnationSql}=?
      ) AND NOT EXISTS (
        SELECT 1 FROM turn_file_changes WHERE thread=? AND turn=? AND path=''
      ) RETURNING event`,
      [thread, turn, event, thread, owner, thread, turn]
    )
    return overflow[0]?.values.length ? "overflow" : undefined
  }

  function recordOverflow(database: ReturnType<typeof getDb>, owner: string) {
    database.run(
      `INSERT OR IGNORE INTO turn_file_changes(thread,turn,root,path,note,shell,bytes)
      SELECT ?,?,?,'','其余文件超过本轮记录上限',0,0
      WHERE EXISTS(SELECT 1 FROM threads WHERE thread_id=? AND ${threadIncarnationSql}=?)`,
      [thread, turn, root, thread, owner]
    )
  }

  async function clearCancelledCapture(cancelledEvent: string) {
    const captureMarker: CaptureMarker = { thread, turn, cancelledEvent }
    try {
      await request<void>({ captureMarker })
    } catch (error) {
      console.warn("[TurnFiles] Could not update file capture marker", error)
    }
  }

  async function queueSave(
    change: Omit<FileObservation, "target">,
    finish: () => void,
    admit?: () => Promise<boolean>
  ): Promise<void> {
    const before = change.before?.byteLength ?? 0
    const after = change.after?.byteLength ?? 0
    let weight = before + after
    if (
      before > MAX_IMAGE_BYTES ||
      after > MAX_IMAGE_BYTES ||
      weight > MAX_PENDING_BYTES - pendingBytes
    ) {
      if (change.before !== null) change.before = undefined
      if (change.after !== null) change.after = undefined
      weight = 0
    }
    pendingBytes += weight
    // Still under the file lock. A subsequent edit or PostToolUse hook may
    // change these stats while the prior observation is waiting to be stored.
    const { after: expected, identity: written } = change
    const target =
      change.before === undefined || expected === undefined
        ? null
        : await verifyTurnFileCapture(root, async (verification) => {
            const guard = await filePathGuard(root, change.path, false, { deferMarketCheck: true, verification })
            if (process.platform !== "win32" || expected === null || !written || !guard.file) return guard

            // The writable handle supplied the inode. Adopt the final timestamps
            // only if that same file still contains the exact bytes we wrote.
            const [device, inode, changedNs, modifiedNs] = guard.file
            if (device !== written[0] || inode !== written[1]) return null
            if (changedNs === written[2] && modifiedNs === written[3]) return guard
            if (inode === "0") return null
            const matches = await verification.read(async () => {
              const file = await openStableFileHandle(root, path.join(root, change.path), {
                serialPathResolution: true
              })
              try {
                const { identity } = file
                return file.filePath === path.join(guard.identity[0], change.path) &&
                  String(identity.device) === device && String(identity.inode) === inode &&
                  String(identity.changedNs) === changedNs && String(identity.modifiedNs) === modifiedNs &&
                  (await readStableFileHandleBounded(file, MAX_IMAGE_BYTES)).equals(expected)
              } finally {
                await file.handle.close()
              }
            })
            if (!matches) return null
            change.closedIdentity = guard.file
            return guard
          }).catch(() => null)
    const settled = () => {
      pendingBytes -= weight
      finish()
    }
    const warn = (error: unknown) => {
      // A durable pending event blocks rewind even if the worker or app exits.
      console.warn("[TurnFiles] Could not save file change", error)
    }
    const dispatch = (verifiedTarget: FileObservation["target"]) => {
      void request<void>({ change: { ...change, target: verifiedTarget } }).catch(warn).finally(settled)
    }
    // Enqueue under the file lock to keep same-path observations in write
    // order. The tool result does not wait for marker recovery or the recheck.
    const key = JSON.stringify([thread, root, change.path])
    const previous = pendingCaptureAdmissions.get(key)
    if (!admit && !previous && !target) {
      dispatch(null)
      return
    }
    const admission = (previous ?? Promise.resolve()).then(async () => {
      if (admit && !(await admit())) {
        settled()
        return
      }
      const allowed = target && await withHistoryAdmission(() =>
        canKeepTurnFileSnapshot(change.root, change.path, target)
      ).catch(() => false)
      dispatch(allowed ? target : null)
    }).catch((error) => {
      warn(error)
      settled()
    })
    pendingCaptureAdmissions.set(key, admission)
    void admission.then(() => {
      if (pendingCaptureAdmissions.get(key) === admission) pendingCaptureAdmissions.delete(key)
    })
  }

  async function prepareCapture(
    lexical: string,
    snapshotAvailable: boolean,
    finish: () => void,
    signal?: AbortSignal,
    options?: TurnFileCaptureOptions
  ): Promise<TurnFileWrite | undefined> {
    // A pending optional Git discovery must not delay the tool's write.
    let gitLookup: TurnFileGitLookup | undefined
    if (snapshotAvailable && (capturedPaths.get(lexical) ?? capturedPaths.size < MAX_TURN_FILES)) {
      // mkdir reports the first newly created directory. The worker checks
      // the actual file's parent again before allowing undo.
      const firstCreated = options?.firstCreatedParent
      const knownExistingParent = firstCreated && targetPath(
        path.join(path.dirname(firstCreated), path.basename(lexical))
      )
      gitLookup = discoverGitForWrite(root, knownExistingParent || lexical)
    }
    const recorded = await verifyTurnFileCapture(root, async (verification) => {
      const { relative, physicalPath } = await recordedFilePath(root, lexical, verification)
      if (relative !== lexical && !targetPath(path.join(root, relative))) return null
      if (!options?.marketChecked && await verification.read(() =>
        findProtectedMarketRootAsync(path.join(root, lexical), physicalPath, verification.signal)
      )) return null
      return relative
    }, signal).catch(() => undefined)
    if (recorded === null || signal?.aborted || (recorded === undefined && !options?.marketChecked)) return
    // The tool already authorized this lexical path. If its optional capture
    // lookup stalls, retain only an unverifiable record and let the write run.
    const relative = recorded ?? lexical
    let fallback: FallbackCapture | undefined
    try {
      const database = getDb()
      incarnation ??= readIncarnation(database, thread)
      if (!incarnation) return
      const owner = incarnation
      const event = randomUUID()
      const reserve = (alreadyWritten: boolean) => recordCaptureEvent(database, event, owner, alreadyWritten)
      const clear = () => database.run(
        "DELETE FROM turn_file_capture_events WHERE thread=? AND turn=? AND event=?",
        [thread, turn, event]
      )
      let admission: ReturnType<typeof reserve>
      try {
        admission = tryHistoryWrite(database, () => reserve(false))
        if (!admission) return
      } catch {
        // A writer may hold SQLite. Reserve on disk and retry after the actual
        // write so the file tool does not wait for the history database.
        if (readIncarnation(database, thread) !== owner || signal?.aborted) return
        fallback = await reserveIncompleteCapture(thread, turn, owner, event)
      }
      const captureImage = admission !== "overflow" && recorded !== undefined && snapshotAvailable &&
        (capturedPaths.get(relative) ?? capturedPaths.size < MAX_TURN_FILES)
      if (captureImage) capturedPaths.set(relative, true)
      const original = captureImage
        ? await verifyTurnFileCapture(
            root,
            (verification) => filePathGuard(root, relative, true, { deferMarketCheck: true, verification }),
            signal
          ).catch(() => null)
        : null
      const directParent = path.dirname(path.join(root, lexical))
      let siblingLookup: TurnFileGitLookup | undefined
      function sampleCheckout() {
        // Sibling writes can already have checked the actual parent for .git.
        siblingLookup ??= pendingGitDiscovery.get(directParent)
        const ownGitRoot = gitLookup?.result
        const gitRoot = ownGitRoot !== undefined ? ownGitRoot : siblingLookup?.result
        return {
          checkoutAt: original && gitRoot !== undefined ? { gitRoot, startedAt: Date.now() } : undefined,
          absentGitParent: siblingLookup?.absentParent ?? gitLookup?.absentParent
        }
      }
      let checkout = sampleCheckout()
      let settled = false
      return {
        canSnapshot: !!original,
        beforeWrite() {
          checkout = sampleCheckout()
        },
        async complete(before, after, identity, beforeIdentity, encoding) {
          if (settled) return
          settled = true
          // A failed write may have changed the file. Keep the pending marker
          // so rewind stays blocked without counting an unverified file edit.
          if (before === undefined && after === undefined) {
            fallback?.keep()
            finish()
            return
          }
          if (admission === "overflow") {
            void retryHistoryWrite(database, () => database.withImmediateWriteTransaction(() => {
              recordOverflow(database, owner)
              clear()
            }), undefined, { timeoutMs: TURN_FILE_REQUEST_TIMEOUT_MS }).catch((error) => {
              // The pending marker still blocks rewind if this transaction could not commit.
              console.warn("[TurnFiles] Could not save file capture overflow", error)
            }).finally(finish)
            return
          }
          // This turn can no longer recover the original image. Skip additional
          // probes for this path even if its record has not reached SQLite yet.
          if (!snapshotAvailable && (capturedPaths.has(relative) || capturedPaths.size < MAX_TURN_FILES)) {
            capturedPaths.set(relative, false)
          }
          await queueSave({
            thread,
            turn,
            incarnation: owner,
            event,
            root,
            path: relative,
            before: original ? before : undefined,
            after: original ? after : undefined,
            baseline: original,
            ...checkout,
            identity,
            beforeIdentity,
            encoding
          }, finish, fallback && (async () => {
            try {
              const admitted = await retryHistoryWrite(database, () => reserve(true), undefined, {
                timeoutMs: TURN_FILE_REQUEST_TIMEOUT_MS
              })
              // SQLite now owns this event; removing its temporary marker can finish separately.
              void fallback?.remove()
              return admitted === "capture"
            } finally {
              fallback?.keep()
            }
          }))
        },
        cancel(): void | Promise<void> {
          if (settled) return
          settled = true
          if (fallback) return fallback.remove().finally(finish)
          try {
            tryHistoryWrite(database, clear)
          } catch {
            void clearCancelledCapture(event).then(finish, finish)
            return
          }
          finish()
        }
      }
    } catch (error) {
      console.warn("[TurnFiles] Could not prepare file change", error)
      const owner = incarnation
      if (!owner) return
      const marker = fallback ?? await reserveIncompleteCapture(thread, turn, owner)
      return {
        canSnapshot: false,
        async complete() {
          marker.keep()
          finish()
        },
        cancel() {
          return marker.remove().finally(finish)
        }
      }
    }
  }

  async function begin(
    file: string,
    snapshotAvailable = true,
    signal?: AbortSignal,
    options?: TurnFileCaptureOptions
  ): Promise<TurnFileWrite | undefined> {
    const lexical = targetPath(file)
    const call = toolCall()
    if (!lexical || !call || signal?.aborted) return
    const finish = trackCapture(thread, turn)
    let capture: TurnFileWrite | undefined
    try {
      capture = await prepareCapture(lexical, snapshotAvailable, finish, signal, options)
      return capture
    } finally {
      if (!capture) finish()
    }
  }

  return { begin }
}
