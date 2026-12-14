import path from "node:path"
import type { CompactWriteCall } from "../../shared/turn-file-changes"
import { lstat, realpath } from "node:fs/promises"
import { randomUUID } from "node:crypto"
import { setTimeout as delay } from "node:timers/promises"
import { MessageChannel, type Worker } from "node:worker_threads"
import { AsyncSemaphore } from "../agent/async-lock"
import { getDbPath } from "../storage"
import { getDb } from "../db"
import { getCmbCoworkAgentDataRoot } from "../app-data-root"
import { findProtectedMarketRootAsync } from "./market-content"
import {
  isPrivateTurnFile,
  MAX_IMAGE_BYTES,
  MAX_TURN_EVENTS,
  MAX_TURN_FILES,
  TURN_FILE_CHECKOUT_TIMEOUT_MS,
  TURN_FILE_DELAYED_IDENTITY_TIMEOUT_MS,
  TURN_FILE_PATCH_TIMEOUT_MS,
  TURN_FILE_REQUEST_TIMEOUT_MS,
  safeRelativePath,
  threadIncarnationSql,
  type FileIdentity,
  type TurnFileCaptureOptions,
  type TurnFileObserver,
  type TurnFileWrite
} from "./turn-file-schema"
import {
  canKeepTurnFileSnapshot,
  filePathGuard,
  findFileGitRoot,
  HISTORY_DISK_TIMEOUT_MS,
  matchesWindowsWrittenFile,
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
import type { ArchivedToolFile, ArchivedToolOccurrence } from "./turn-file-tool-history"

const MAX_ACTIVE_HISTORY_REQUESTS = 24
const MAX_QUEUED_HISTORY_REQUESTS = MAX_TURN_FILES
const MAX_REVIEW_REQUESTS = 24
const historyRequests = new AsyncSemaphore(MAX_ACTIVE_HISTORY_REQUESTS)
// One serialized diff may use its full CPU budget for each admitted file.
const QUEUE_ADMISSION_TIMEOUT_MS = 5000 + MAX_QUEUED_HISTORY_REQUESTS * TURN_FILE_PATCH_TIMEOUT_MS
const WORKER_STARTUP_TIMEOUT_MS = 5000
// Preserve the former 5s database wait plus the 2s recovery window off the main thread.
const MARKER_TIMEOUT_MS = 7000
const WINDOWS_WRITE_HANDOFF_TIMEOUT_MS =
  TURN_FILE_REQUEST_TIMEOUT_MS + WORKER_STARTUP_TIMEOUT_MS + TURN_FILE_DELAYED_IDENTITY_TIMEOUT_MS
const MAX_PENDING_BYTES = 8 * 1024 * 1024
let starting: Promise<Worker> | undefined
let retiring: { exit: Promise<unknown>; timedOut: boolean } | undefined
const evidenceBusy = new WeakSet<Worker>()
const workerReady = new WeakMap<Worker, Promise<boolean>>()
const delayedObservations = new WeakMap<Worker, number>()
let idle: NodeJS.Timeout | undefined
let saveRecovery: { owner: Promise<Worker>; timer: NodeJS.Timeout } | undefined
let outstanding = 0
let outstandingHistory = 0
let outstandingObservations = 0
let outstandingReviews = 0
let pendingBytes = 0
let compactEditCaptureEnabled = false

export function setCompactEditCaptureEnabled(enabled: boolean): void {
  compactEditCaptureEnabled = enabled
}

const pendingCaptures = new Map<string, Set<Promise<void>>>()
const pendingCaptureAdmissions = new Map<string, Promise<void>>()
const pendingWindowsWriteProofs = new Map<string, Promise<void>>()
type TurnFileGitLookup = { result?: CaptureRepository | null; absentParent?: string }
const pendingGitDiscovery = new Map<string, TurnFileGitLookup>()

function waitForDeferredIdentity(pending: Promise<FileIdentity | undefined>) {
  const budget = new AbortController()
  return Promise.race([
    pending,
    delay(TURN_FILE_REQUEST_TIMEOUT_MS, undefined, { signal: budget.signal, ref: false })
  ]).catch(() => undefined).finally(() => budget.abort())
}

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
  if (retiring) {
    retiring.timedOut = true
    return
  }
  const exit = owner.then((worker) => worker.terminate()).catch(() => {})
  retiring = { exit, timedOut: false }
  void exit.then(() => { if (retiring?.exit === exit) retiring = undefined })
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

type HistoryRequest = { change: FileObservation } | { captureMarker: CaptureMarker } | { review: object }

async function request<T>(payload: HistoryRequest, identityChecked?: () => void): Promise<T> {
  const timeoutMs = "captureMarker" in payload ? MARKER_TIMEOUT_MS : TURN_FILE_REQUEST_TIMEOUT_MS
  if ("review" in payload) {
    if (outstandingReviews >= MAX_REVIEW_REQUESTS) throw new Error("文件历史请求过多")
    return sendRequest<T>(payload, timeoutMs)
  }
  return withHistoryAdmission(() => {
    // A save can wait for checkout evidence before its SQLite work begins.
    const queueMs = "change" in payload
      ? TURN_FILE_CHECKOUT_TIMEOUT_MS + outstandingObservations * TURN_FILE_PATCH_TIMEOUT_MS
      : 0
    return sendRequest<T>(payload, timeoutMs + queueMs, identityChecked)
  }, identityChecked)
}

async function withHistoryAdmission<T>(run: () => Promise<T>, onQueued?: () => void): Promise<T> {
  if (outstandingHistory >= MAX_ACTIVE_HISTORY_REQUESTS + MAX_QUEUED_HISTORY_REQUESTS) {
    throw new Error("文件历史请求过多")
  }
  const queued = outstandingHistory++ >= MAX_ACTIVE_HISTORY_REQUESTS
  if (queued) onQueued?.()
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

async function sendRequest<T>(
  payload: HistoryRequest, timeoutMs: number, identityChecked?: () => void
): Promise<T> {
  if (retiring?.timedOut) throw new Error("文件历史处理超时")
  const review = "review" in payload
  const observation = "change" in payload
  const delayed = observation && payload.change.verifyDelayedIdentity
  const save = observation || "captureMarker" in payload
  clearTimeout(idle)
  outstanding++
  if (review) outstandingReviews++
  if (observation) outstandingObservations++
  const owner: Promise<Worker> = (starting ??= Promise.resolve(retiring?.exit)
    .then(() => import("./turn-file-worker?nodeWorker"))
    .then((module) => {
      if (starting !== owner) throw new Error("文件历史处理已中断")
      const worker = module.default({
        workerData: getDbPath(),
        name: "turn-file-history",
        resourceLimits: { maxOldGenerationSizeMb: 128 }
      })
      const ready = Promise.withResolvers<boolean>()
      workerReady.set(worker, ready.promise)
      worker.on("error", () => discard(owner))
      worker.on("message", (message: { ready?: boolean; evidenceBusy?: boolean }) => {
        if (message.ready === true) ready.resolve(true)
        else if (message.evidenceBusy === true) evidenceBusy.add(worker)
        else if (message.evidenceBusy === false) {
          evidenceBusy.delete(worker)
          if (outstanding === 0 && starting === owner) scheduleIdle(owner)
        }
      })
      worker.once("exit", () => {
        ready.resolve(false)
        clearSaveRecovery(owner)
        if (starting === owner) starting = undefined
      })
      worker.unref()
      return worker
    }))
  let delayedWorker: Worker | undefined
  try {
    return await new Promise<T>((resolve, reject) => {
      const { port1, port2 } = new MessageChannel()
      let finished = false
      let submitted = false
      let timeout = setTimeout(expire, WORKER_STARTUP_TIMEOUT_MS)
      function expire() {
        close()
        port2.close()
        reject(new Error("文件历史处理超时"))
        if (starting !== owner) return
        if (!submitted) {
          discard(owner)
          return
        }
        // A healthy save clears this timer. A stuck save must eventually release the FIFO.
        if (save && !saveRecovery) {
          const timer = setTimeout(() => discard(owner), TURN_FILE_REQUEST_TIMEOUT_MS)
          timer.unref()
          saveRecovery = { owner, timer }
        }
      }
      function close() {
        finished = true
        clearTimeout(timeout)
        port1.close()
      }
      port1.on("message", (reply: { error?: string; value?: T; identityChecked?: true }) => {
        if (finished) return
        if (reply.identityChecked) {
          identityChecked?.()
          return
        }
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
        .then(async (worker) => {
          if (finished) return
          const ready = await workerReady.get(worker)
          if (finished) return
          if (!ready || starting !== owner) throw new Error("文件历史处理已中断")
          // Module loading and opening SQLite use the startup budget. Only
          // start the request deadline once the worker can handle messages.
          const pendingDelayed = delayedObservations.get(worker) ?? 0
          // The worker starts evidence probes in parallel, then saves in FIFO order.
          const evidenceMs = observation && (delayed || pendingDelayed > 0)
            ? TURN_FILE_DELAYED_IDENTITY_TIMEOUT_MS + HISTORY_DISK_TIMEOUT_MS : 0
          if (delayed) {
            delayedObservations.set(worker, pendingDelayed + 1)
            delayedWorker = worker
          }
          const requestTimeoutMs = timeoutMs + evidenceMs
          clearTimeout(timeout)
          timeout = setTimeout(expire, requestTimeoutMs)
          const deadline = Date.now() + requestTimeoutMs
          submitted = true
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
    if (delayedWorker) {
      const pendingDelayed = delayedObservations.get(delayedWorker) ?? 1
      if (pendingDelayed === 1) delayedObservations.delete(delayedWorker)
      else delayedObservations.set(delayedWorker, pendingDelayed - 1)
    }
    const active = starting
    if (--outstanding === 0 && active) scheduleIdle(active)
    void owner.catch(() => {
      clearSaveRecovery(owner)
      if (starting === owner) starting = undefined
    })
  }
}

export function getCompactWriteTargets(
  thread: string,
  calls: readonly CompactWriteCall[],
  oldestUpdatedAt: number
) {
  return request<(string | null)[]>({ review: { kind: "writeTargets", thread, calls, oldestUpdatedAt } })
}

export function getArchivedToolFile(thread: string, turn: string, occurrence: ArchivedToolOccurrence) {
  return request<ArchivedToolFile | undefined>({ review: { kind: "archivedToolFile", thread, turn, occurrence } })
}

export function getHistoricalReplacementCounts(thread: string, turn: string, id?: number) {
  return request<Record<number, { added: number; removed: number }>>({
    review: { kind: "counts", thread, turn, id }
  })
}

export function getTurnPatch(thread: string, turn: string, id: number) {
  return request<string>({ review: { kind: "patch", thread, turn, id } })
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
    admit?: () => Promise<boolean>,
    pendingIdentity?: Promise<FileIdentity | undefined>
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
    const expected = change.after
    function verifyTarget(written: FileIdentity | undefined) {
      if (change.before === undefined || expected === undefined) return Promise.resolve(null)
      return verifyTurnFileCapture(root, async (verification) => {
        const guard = await filePathGuard(root, change.path, false, { deferMarketCheck: true, verification })
        if (process.platform !== "win32" || expected === null || !written || !guard.file) return guard

        // The writable handle supplied the inode. Adopt the final timestamps
        // only if that same file still contains the exact bytes we wrote.
        const [device, inode, changedNs, modifiedNs] = guard.file
        if (device !== written[0] || inode !== written[1]) return null
        if (changedNs === written[2] && modifiedNs === written[3]) return guard
        if (!(await matchesWindowsWrittenFile(root, change.path, guard, written, expected, verification))) return null
        change.closedIdentity = guard.file
        return guard
      }).catch(() => null)
    }
    // Start the timeout as soon as each write completes, even when a prior
    // observation of the same path is still waiting for evidence.
    const deferred = pendingIdentity && change.before !== undefined && expected !== undefined
      ? waitForDeferredIdentity(pendingIdentity) : undefined
    const key = JSON.stringify([thread, root, change.path])
    const previous = pendingCaptureAdmissions.get(key)
    // The first edit can return while Windows finishes closing the handle. Keep
    // the next tool on the same file from overwriting this version before proof.
    // Skip the handoff if the save must wait for earlier history work.
    const physical = deferred && process.platform === "win32" && change.baseline && !admit && !previous
      ? path.join(change.baseline.identity[0], change.path) : undefined
    const identityProof = physical ? Promise.withResolvers<void>() : undefined
    let proofTimeout: NodeJS.Timeout | undefined
    const identityChecked = physical && identityProof ? () => {
      clearTimeout(proofTimeout)
      identityProof.resolve()
      if (pendingWindowsWriteProofs.get(physical) === identityProof.promise) {
        pendingWindowsWriteProofs.delete(physical)
      }
    } : undefined
    if (physical && identityProof && identityChecked) {
      pendingWindowsWriteProofs.set(physical, identityProof.promise)
      proofTimeout = setTimeout(identityChecked, WINDOWS_WRITE_HANDOFF_TIMEOUT_MS)
      proofTimeout.unref()
    }
    const target = deferred ? null : await verifyTarget(change.identity)
    const settled = () => {
      identityChecked?.()
      pendingBytes -= weight
      finish()
    }
    const warn = (error: unknown) => {
      // A durable pending event blocks rewind even if the worker or app exits.
      console.warn("[TurnFiles] Could not save file change", error)
    }
    const dispatch = (
      verifiedTarget: FileObservation["target"],
      captureFailure?: FileObservation["captureFailure"],
      delayedIdentity?: FileIdentity
    ) => {
      const hasCandidate = !!(verifiedTarget || delayedIdentity)
      const missingIdentity = !hasCandidate && change.before !== undefined && change.after !== undefined
      const observation: FileObservation = {
        ...change,
        ...(delayedIdentity && { identity: delayedIdentity, verifyDelayedIdentity: true }),
        before: hasCandidate ? change.before : undefined,
        after: hasCandidate ? change.after : undefined,
        target: verifiedTarget,
        captureFailure: captureFailure ?? (missingIdentity ? "identity" : undefined)
      }
      if (!delayedIdentity) identityChecked?.()
      void request<void>({ change: observation }, identityChecked).catch(warn).finally(settled)
    }
    // Enqueue under the file lock to keep same-path observations in write
    // order. The tool result does not wait for marker recovery or the recheck.
    if (!admit && !previous && !target && !deferred) {
      dispatch(null)
      return
    }
    const admission = (previous ?? Promise.resolve()).then(async () => {
      if (admit && !(await admit())) {
        settled()
        return
      }
      const identity = deferred ? await deferred : undefined
      if (identity) {
        // The history worker owns the late disk check. It must leave the
        // workspace's foreground evidence slot available for the next edit.
        dispatch(null, undefined, identity)
        return
      }
      const snapshotTarget = target
      const allowed = snapshotTarget ? await withHistoryAdmission(() =>
        canKeepTurnFileSnapshot(change.root, change.path, snapshotTarget)
      ).catch(() => null) : true
      const marketProtection = allowed === null ? "unverified" : allowed ? undefined : "protected"
      dispatch(allowed ? snapshotTarget : null, marketProtection)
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
    call: string,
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
        const startedAt = Date.now()
        return {
          checkoutAt: original && gitRoot !== undefined ? { gitRoot, startedAt } : undefined,
          windowsEditStartedAt: process.platform === "win32" && original?.file ? startedAt : undefined,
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
            identity: identity instanceof Promise ? undefined : identity,
            beforeIdentity,
            encoding,
            edit: options?.edit && compactEditCaptureEnabled ? { call, capturedAt: Date.now() } : undefined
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
          }), identity instanceof Promise ? identity : undefined)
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
      capture = await prepareCapture(lexical, snapshotAvailable, finish, call, signal, options)
      return capture
    } finally {
      if (!capture) finish()
    }
  }

  function waitForPendingWrite(physicalPath: string, signal?: AbortSignal) {
    if (process.platform !== "win32" || signal?.aborted) return
    // The lock supplies the filesystem spelling before folding its key.
    const pending = pendingWindowsWriteProofs.get(physicalPath)
    if (!pending) return
    const budget = new AbortController()
    const deadline = signal ? AbortSignal.any([signal, budget.signal]) : budget.signal
    return Promise.race([
      pending,
      delay(WINDOWS_WRITE_HANDOFF_TIMEOUT_MS, undefined, { signal: deadline, ref: false })
    ]).catch(() => undefined).finally(() => budget.abort())
  }

  return { begin, waitForPendingWrite }
}
