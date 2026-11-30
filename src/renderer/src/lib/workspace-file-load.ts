import { normalizeWorkspacePathKey } from "../../../shared/workspace-path"
import type { FileInfo } from "../types"
import type {
  WorkspaceFilePatchEntry,
  WorkspaceFilesChangedPayload
} from "../../../shared/workspace-files-changed"
import {
  WORKSPACE_FILE_SCAN_PAGE_MAX_BYTES,
  WORKSPACE_FILE_SCAN_PAGE_MAX_ENTRIES,
  WORKSPACE_FILE_SCAN_SEGMENT_MAX_BYTES,
  WORKSPACE_FILE_SCAN_SEGMENT_MAX_ENTRIES,
  type WorkspaceFileScanOpenResult,
  type WorkspaceFileScanPageResult
} from "../../../shared/workspace-file-scan"
import {
  appendWorkspaceFileTreeProjectionPage,
  buildWorkspaceFileTreeProjection,
  createWorkspaceFileTreeProjectionBuilder,
  finalizeWorkspaceFileTreeProjection,
  getWorkspaceFileTreeProjection,
  patchWorkspaceFileTreeProjection,
  type WorkspaceFileTreeProjection
} from "./workspace-file-tree-projection"

// Workspace file-tree loads can be triggered from several places: the
// background loader during thread initialization (thread-context), the file
// panel when it mounts (RightPanel/FilesContent), and the file-change watcher.
// Without coordination these double-scan the same workspace. This in-flight
// dedup makes concurrent callers share a single scan.

export interface WorkspaceLoadResult {
  success: boolean
  files: Array<{ path: string; is_dir: boolean; size?: number; modified_at?: string }>
  workspacePath?: string
  error?: string
  /** More entries exist, but this response stopped at the renderer retention budget. */
  truncated?: boolean
  /** The current renderer still owns a scan that can fetch one more bounded segment. */
  continuationAvailable?: boolean
}

type WorkspaceFile = WorkspaceLoadResult["files"][number]

interface CachedWorkspaceResult {
  result: WorkspaceLoadResult
  filesByPath: Map<string, WorkspaceFile>
  projection: WorkspaceFileTreeProjection
  byteSize: number
}

interface WorkspaceLoadApi {
  loadFromDisk: (threadId: string, workspacePath?: string) => Promise<WorkspaceLoadResult>
  fileScanOpen?: (
    threadId: string,
    workspacePath?: string
  ) => Promise<WorkspaceFileScanOpenResult>
  fileScanNext?: (
    scanId: string,
    threadId: string,
    continuation?: string
  ) => Promise<WorkspaceFileScanPageResult>
  fileScanCancel?: (scanId: string) => Promise<{ success: boolean }>
  ensureWatching?: (threadId: string) => Promise<{ success: boolean; restarted?: boolean }>
}

interface InFlightScan {
  promise: Promise<WorkspaceLoadResult>
  // Set only by file-change callers. Ordinary concurrent callers merely share
  // the current scan; otherwise first-open initialization would still scan the
  // same workspace twice, just serially instead of concurrently.
  trailingRescanRequested: boolean
  // Once the single trailing pass starts, further notifications share that
  // pass or queue one debounced follow-up cycle instead of extending this scan
  // loop indefinitely during builds.
  trailingRescanStarted: boolean
  followUpPromise?: Promise<WorkspaceLoadResult>
  threadIds: Set<string>
  invalidationVersion: number
  abortController: AbortController
  persistentConsumer: boolean
  activeSignals: Set<AbortSignal>
  progressSubscribers: Set<(loadedCount: number) => void>
}

const inFlight = new Map<string, InFlightScan>()
const cachedResults = new Map<string, CachedWorkspaceResult>()
const scannedFilesByWorkspaceKey = new WeakMap<readonly { path: string }[], string>()
const pendingStreamFiles = new WeakMap<FileInfo[], { diskFiles: FileInfo[]; reported: ReadonlyMap<string, FileInfo> }>()
let cachedWorkspaceBytes = 0
type PublishedFilePatch = { upserts: readonly WorkspaceFile[]; deletes: ReadonlySet<string> }
type PathIndex<T> = Pick<ReadonlyMap<string, T>, "get" | "has" | "size">
const pathIndexesByFiles = new WeakMap<object, PathIndex<unknown>>()
const resultSubscribers = new Set<
  (
    workspaceKey: string,
    files: WorkspaceLoadResult["files"],
    result?: WorkspaceLoadResult,
    patch?: PublishedFilePatch
  ) => void
>()
const patchSubscribersByWorkspace = new Map<string, Map<string, Set<() => void>>>()
const patchVersionsByWorkspace = new Map<string, Map<string, number>>()
const workspaceUpdateQueues = new Map<string, Promise<unknown>>()
const FOLLOW_UP_RESCAN_DELAY_MS = 100
const MAX_CACHED_WORKSPACE_BYTES = 32 * 1024 * 1024
const CONTINUATION_IDLE_TIMEOUT_MS = 2 * 60 * 1_000
const DEFAULT_WORKSPACE_FILE_SCAN_TIMEOUT_MS = 30_000
const DEFAULT_WORKSPACE_METADATA_READ_TIMEOUT_MS = 3_000
let workspaceCacheByteLimit = MAX_CACHED_WORKSPACE_BYTES
let workspaceFileScanTimeoutMs = DEFAULT_WORKSPACE_FILE_SCAN_TIMEOUT_MS

interface WorkspaceContinuationState {
  scanId: string
  token: string
  threadId: string
  workspacePath: string
  idleTimer?: ReturnType<typeof setTimeout>
}

const continuationsByWorkspace = new Map<string, WorkspaceContinuationState>()
const continuationLoadsByWorkspace = new Map<string, Promise<WorkspaceLoadResult>>()
const resumeLoadsByWorkspace = new Map<string, Promise<WorkspaceLoadResult>>()
const taskYieldResolvers: Array<() => void> = []
let taskYieldSequence = 0
const taskYieldChannel =
  typeof MessageChannel === "undefined"
    ? null
    : (() => {
        const channel = new MessageChannel()
        channel.port1.onmessage = () => taskYieldResolvers.shift()?.()
        return channel
      })()

function yieldWorkspaceFileTask(): Promise<void> {
  taskYieldSequence += 1
  if (!taskYieldChannel || taskYieldSequence % 64 === 0) {
    return new Promise((resolve) => setTimeout(resolve, 0))
  }
  return new Promise((resolve) => {
    taskYieldResolvers.push(resolve)
    taskYieldChannel.port2.postMessage(0)
  })
}

// Workspace paths arrive from persisted thread metadata, so equivalent Windows
// paths may differ only by slash direction, drive-letter case, or a trailing
// separator. Dedup by the physical path rather than by thread identity.
export function normalizeWorkspaceFileKey(workspacePath: string): string {
  return normalizeWorkspacePathKey(workspacePath) || "/"
}

/**
 * A file array is valid only for the workspace key that produced it. Clear it
 * synchronously when the path moves to another physical workspace so the Files
 * panel and @ suggestions cannot consume A while B is still hydrating.
 */
export function retainWorkspaceFilesForPathChange<T>(
  files: T[],
  previousWorkspacePath: string | null | undefined,
  nextWorkspacePath: string | null | undefined
): T[] {
  const previousKey = previousWorkspacePath
    ? normalizeWorkspaceFileKey(previousWorkspacePath)
    : ""
  const nextKey = nextWorkspacePath ? normalizeWorkspaceFileKey(nextWorkspacePath) : ""
  return previousKey === nextKey ? files : []
}

function getWorkspaceApi(): WorkspaceLoadApi {
  const workspaceApi = (
    window as unknown as Window & {
      api: { workspace: WorkspaceLoadApi }
    }
  ).api.workspace
  return workspaceApi
}

interface PreparedWorkspaceLoad {
  result: WorkspaceLoadResult
  filesByPath: Map<string, WorkspaceFile>
  projection: WorkspaceFileTreeProjection
  byteSize: number
  continuation?: {
    scanId: string
    token: string
  }
}

function abortError(): Error {
  const error = new Error("Workspace file scan was cancelled")
  error.name = "AbortError"
  return error
}

function throwIfAborted(signal: AbortSignal): void {
  if (signal.aborted) {
    if (signal.reason instanceof Error) throw signal.reason
    throw abortError()
  }
}

function awaitWorkspaceScanCall<T>(operation: Promise<T>, signal: AbortSignal): Promise<T> {
  if (signal.aborted) return Promise.reject(signal.reason ?? abortError())
  return new Promise<T>((resolve, reject) => {
    const onAbort = (): void => {
      signal.removeEventListener("abort", onAbort)
      reject(signal.reason ?? abortError())
    }
    signal.addEventListener("abort", onAbort, { once: true })
    void operation.then(
      (value) => {
        signal.removeEventListener("abort", onAbort)
        resolve(value)
      },
      (error) => {
        signal.removeEventListener("abort", onAbort)
        reject(error)
      }
    )
  })
}

export interface WorkspacePathReadOptions {
  read: () => Promise<string | null>
  getFallback: () => string | null
  signal: AbortSignal
  timeoutMs?: number
  retryDelayMs?: number
}

/** Read persisted workspace metadata without letting a wedged IPC block file hydration. */
export async function readWorkspacePathWithFallback(
  options: WorkspacePathReadOptions
): Promise<string | null> {
  let lastError: unknown
  for (let attempt = 0; attempt < 2; attempt += 1) {
    throwIfAborted(options.signal)
    const attemptController = new AbortController()
    const forwardAbort = (): void => attemptController.abort(options.signal.reason)
    options.signal.addEventListener("abort", forwardAbort, { once: true })
    const timeout = setTimeout(() => {
      const error = new Error("Workspace metadata read timed out")
      error.name = "TimeoutError"
      attemptController.abort(error)
    }, Math.max(1, options.timeoutMs ?? DEFAULT_WORKSPACE_METADATA_READ_TIMEOUT_MS))
    ;(timeout as unknown as { unref?: () => void }).unref?.()
    try {
      return await awaitWorkspaceScanCall(options.read(), attemptController.signal)
    } catch (error) {
      if (options.signal.aborted) throwIfAborted(options.signal)
      lastError = error
      // A pending IPC may never settle. Prefer the already-hydrated ThreadState
      // path immediately instead of issuing another request and blocking @file.
      if (error instanceof Error && error.name === "TimeoutError") {
        const fallback = options.getFallback()
        if (fallback) return fallback
      }
    } finally {
      clearTimeout(timeout)
      options.signal.removeEventListener("abort", forwardAbort)
    }
    if (attempt === 0) {
      await new Promise((resolve) => setTimeout(resolve, options.retryDelayMs ?? 250))
    }
  }
  const fallback = options.getFallback()
  if (fallback) return fallback
  if (lastError) throw lastError
  return null
}

function pageByteLength(files: readonly WorkspaceFile[]): number {
  let bytes = 2
  const encoder = new TextEncoder()
  for (const file of files) bytes += encoder.encode(JSON.stringify(file)).byteLength + 1
  return bytes
}

function workspaceFileByteLength(file: WorkspaceFile): number {
  return new TextEncoder().encode(JSON.stringify(file)).byteLength + 1
}

function clearContinuationTimer(state: WorkspaceContinuationState): void {
  if (state.idleTimer) clearTimeout(state.idleTimer)
  state.idleTimer = undefined
}

function removeCachedWorkspaceResult(key: string): CachedWorkspaceResult | undefined {
  const cached = cachedResults.get(key)
  if (!cached) return undefined
  cachedResults.delete(key)
  cachedWorkspaceBytes = Math.max(0, cachedWorkspaceBytes - cached.byteSize)
  return cached
}

function publishWorkspaceFileResult(key: string, result: WorkspaceLoadResult, patch?: PublishedFilePatch): void {
  scannedFilesByWorkspaceKey.set(result.files, key)
  for (const subscriber of resultSubscribers) {
    if (patch) subscriber(key, result.files, result, patch)
    else subscriber(key, result.files, result)
  }
}

function cancelWorkspaceContinuationByKey(key: string): void {
  const state = continuationsByWorkspace.get(key)
  if (!state) return
  continuationsByWorkspace.delete(key)
  clearContinuationTimer(state)
  const cached = removeCachedWorkspaceResult(key)
  if (cached) {
    cached.result.continuationAvailable = false
    publishWorkspaceFileResult(key, cached.result)
  }
  void getWorkspaceApi().fileScanCancel?.(state.scanId).catch(() => undefined)
}

function armWorkspaceContinuation(
  key: string,
  state: WorkspaceContinuationState
): void {
  clearContinuationTimer(state)
  const idleTimer = setTimeout(() => {
    if (continuationsByWorkspace.get(key) !== state) return
    cancelWorkspaceContinuationByKey(key)
  }, CONTINUATION_IDLE_TIMEOUT_MS)
  // Node-backed renderer tests should not be kept alive solely by the safety
  // timer. Browsers return a number, so this is intentionally feature-tested.
  const nodeTimer = idleTimer as unknown as { unref?: () => void }
  nodeTimer.unref?.()
  state.idleTimer = idleTimer
}

function installWorkspaceContinuation(
  key: string,
  threadId: string,
  workspacePath: string,
  continuation: PreparedWorkspaceLoad["continuation"]
): void {
  const previous = continuationsByWorkspace.get(key)
  if (previous) {
    continuationsByWorkspace.delete(key)
    clearContinuationTimer(previous)
    void getWorkspaceApi().fileScanCancel?.(previous.scanId).catch(() => undefined)
  }
  if (!continuation) return
  const state: WorkspaceContinuationState = {
    scanId: continuation.scanId,
    token: continuation.token,
    threadId,
    workspacePath
  }
  continuationsByWorkspace.set(key, state)
  armWorkspaceContinuation(key, state)
}

async function cancelPreparedContinuation(prepared: PreparedWorkspaceLoad): Promise<void> {
  if (!prepared.continuation) return
  await getWorkspaceApi()
    .fileScanCancel?.(prepared.continuation.scanId)
    .catch(() => undefined)
}

function enforceWorkspaceCacheByteBudget(): void {
  while (cachedWorkspaceBytes > workspaceCacheByteLimit) {
    const oldestKey = cachedResults.keys().next().value
    if (typeof oldestKey !== "string") break
    if (continuationsByWorkspace.has(oldestKey)) {
      cancelWorkspaceContinuationByKey(oldestKey)
    } else {
      removeCachedWorkspaceResult(oldestKey)
    }
  }
}

async function loadFromDiskProgressively(
  threadId: string,
  workspacePath: string,
  signal: AbortSignal,
  onProgress: (loadedCount: number) => void
): Promise<PreparedWorkspaceLoad> {
  const api = getWorkspaceApi()
  const files: WorkspaceFile[] = []
  const filesByPath = new Map<string, WorkspaceFile>()
  const projection = createWorkspaceFileTreeProjectionBuilder(false)
  let totalBytes = 2
  let lastReportedCount = 0
  let lastReportedAt = performance.now()
  const reportProgress = (loadedCount: number, force = false): void => {
    const now = performance.now()
    if (
      !force &&
      loadedCount - lastReportedCount < 1_024 &&
      now - lastReportedAt < 50
    ) {
      return
    }
    lastReportedCount = loadedCount
    lastReportedAt = now
    onProgress(loadedCount)
  }

  if (api.fileScanOpen && api.fileScanNext && api.fileScanCancel) {
    throwIfAborted(signal)
    const openPromise = api.fileScanOpen(threadId, workspacePath)
    let opened: Awaited<ReturnType<NonNullable<WorkspaceLoadApi["fileScanOpen"]>>>
    try {
      opened = await awaitWorkspaceScanCall(openPromise, signal)
    } catch (error) {
      // IPC itself cannot be aborted. If the renderer moved on while main was
      // still opening the worker scan, reclaim the late scanId as soon as it arrives.
      void openPromise.then((late) => {
        if (late.success && late.scanId) {
          void api.fileScanCancel?.(late.scanId).catch(() => undefined)
        }
      }).catch(() => undefined)
      throw error
    }
    if (!opened.success || !opened.scanId) {
      return {
        result: {
          success: false,
          files: [],
          workspacePath: opened.workspacePath,
          error: opened.error
        },
        filesByPath,
        projection,
        byteSize: 0
      }
    }
    let completed = false
    let pausedAtBudget = false
    let continuationToken: string | undefined
    const cancelOnAbort = (): void => {
      void api.fileScanCancel?.(opened.scanId!).catch(() => undefined)
    }
    signal.addEventListener("abort", cancelOnAbort, { once: true })
    try {
      while (!completed && !pausedAtBudget) {
        throwIfAborted(signal)
        const page = await awaitWorkspaceScanCall(
          api.fileScanNext(opened.scanId, threadId, undefined),
          signal
        )
        throwIfAborted(signal)
        if (!page.success) throw new Error(page.error || "Workspace file scan failed")
        const pageBytes = pageByteLength(page.files)
        if (
          page.files.length > WORKSPACE_FILE_SCAN_PAGE_MAX_ENTRIES ||
          pageBytes > WORKSPACE_FILE_SCAN_PAGE_MAX_BYTES
        ) {
          throw new Error("Workspace file scan page exceeded its renderer budget")
        }
        if (page.truncated && !page.continuation) {
          throw new Error("Workspace file scan omitted its continuation token")
        }
        const nextTotalBytes = totalBytes + Math.max(0, pageBytes - 2)
        if (
          files.length + page.files.length > WORKSPACE_FILE_SCAN_SEGMENT_MAX_ENTRIES ||
          nextTotalBytes > WORKSPACE_FILE_SCAN_SEGMENT_MAX_BYTES
        ) {
          throw new Error("Workspace file scan exceeded its renderer retention budget")
        }
        for (const file of page.files) {
          files.push(file)
          filesByPath.set(file.path, file)
        }
        appendWorkspaceFileTreeProjectionPage(projection, page.files)
        totalBytes = nextTotalBytes
        reportProgress(files.length, page.done || page.truncated === true)
        completed = page.done
        pausedAtBudget = page.truncated === true && !page.done
        continuationToken = pausedAtBudget ? page.continuation : undefined
      }
      await finalizeWorkspaceFileTreeProjection(files, projection, signal)
      return {
        result: {
          success: true,
          files,
          workspacePath: opened.workspacePath ?? workspacePath,
          ...(pausedAtBudget
            ? { truncated: true, continuationAvailable: true }
            : { truncated: false, continuationAvailable: false })
        },
        filesByPath,
        projection,
        byteSize: totalBytes,
        ...(pausedAtBudget && continuationToken
          ? { continuation: { scanId: opened.scanId, token: continuationToken } }
          : {})
      }
    } finally {
      signal.removeEventListener("abort", cancelOnAbort)
      if ((!completed && !pausedAtBudget) || signal.aborted) {
        // Cancellation is cleanup, not part of the load result. A wedged IPC
        // bridge must not defeat the scan timeout and permanently block retry.
        void api.fileScanCancel(opened.scanId).catch(() => undefined)
      }
    }
  }

  // Compatibility path for tests and older preload bundles. Even when the
  // legacy call resolves one large array, projection/index work is split into
  // bounded renderer tasks instead of one 50k-entry Map/sort.
  const result = await awaitWorkspaceScanCall(api.loadFromDisk(threadId, workspacePath), signal)
  let offset = 0
  let retentionTruncated = false
  while (offset < result.files.length) {
    throwIfAborted(signal)
    const page: WorkspaceFile[] = []
    while (offset < result.files.length && page.length < 128) {
      const file = result.files[offset]
      const fileBytes = workspaceFileByteLength(file)
      if (
        files.length >= WORKSPACE_FILE_SCAN_SEGMENT_MAX_ENTRIES ||
        totalBytes + fileBytes > WORKSPACE_FILE_SCAN_SEGMENT_MAX_BYTES
      ) {
        retentionTruncated = true
        break
      }
      offset += 1
      files.push(file)
      filesByPath.set(file.path, file)
      page.push(file)
      totalBytes += fileBytes
    }
    appendWorkspaceFileTreeProjectionPage(projection, page)
    reportProgress(files.length, retentionTruncated || offset >= result.files.length)
    if (retentionTruncated) break
    await yieldWorkspaceFileTask()
  }
  const boundedResult = retentionTruncated
    ? { ...result, files, truncated: true, continuationAvailable: false }
    : result.truncated
      ? { ...result, continuationAvailable: false }
      : result
  if (boundedResult.success) {
    await finalizeWorkspaceFileTreeProjection(boundedResult.files, projection, signal)
  }
  return { result: boundedResult, filesByPath, projection, byteSize: totalBytes }
}

function ensureWatcherAssociation(threadId: string): void {
  const ensureWatching = getWorkspaceApi().ensureWatching
  if (!ensureWatching) return
  void ensureWatching(threadId).catch((error) => {
    console.warn("[WorkspaceFiles] Failed to associate shared workspace watcher:", error)
  })
}

function waitForFollowUpWindow(): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(resolve, FOLLOW_UP_RESCAN_DELAY_MS)
  })
}

function cacheResult(
  key: string,
  result: WorkspaceLoadResult,
  filesByPath: Map<string, WorkspaceFile>,
  projection: WorkspaceFileTreeProjection,
  byteSize: number
): boolean {
  removeCachedWorkspaceResult(key)
  pathIndexesByFiles.set(result.files, filesByPath as Map<string, unknown>)
  if (byteSize > workspaceCacheByteLimit) {
    return false
  }
  const cached: CachedWorkspaceResult = {
    result,
    filesByPath,
    projection,
    byteSize
  }
  cachedResults.set(key, cached)
  cachedWorkspaceBytes += byteSize
  enforceWorkspaceCacheByteBudget()
  return cachedResults.get(key) === cached
}

export function getWorkspaceFilePathIndex<T extends { path: string }>(
  files: T[]
): PathIndex<T> | undefined {
  return pathIndexesByFiles.get(files) as PathIndex<T> | undefined
}

/** Register a caller-built path index without changing the shared file snapshot. */
export function registerWorkspaceFilePathIndex<T extends { path: string }>(
  files: T[],
  index: Map<string, T>
): void {
  pathIndexesByFiles.set(files, index as PathIndex<unknown>)
}

/** Overlay reported files without mutating the shared disk snapshot or its index. */
export function mergeWorkspaceStreamFiles(files: FileInfo[], reported: readonly FileInfo[]): FileInfo[] | undefined {
  const pending = pendingStreamFiles.get(files)
  const diskFiles = pending?.diskFiles ?? files
  const scannedKey = scannedFilesByWorkspaceKey.get(diskFiles)
  const diskIndex = getWorkspaceFilePathIndex(diskFiles)
  if (!diskIndex && diskFiles.length > 1_024) return undefined
  const index = diskIndex ?? new Map(diskFiles.map(file => [file.path, file]))
  let changes: Map<string, FileInfo> | undefined
  for (const { path, is_dir, size } of reported) {
    const onDisk = index.get(path)
    if (onDisk && scannedKey) continue
    const existing = changes?.get(path) ?? pending?.reported.get(path) ?? onDisk
    if (!existing || existing.is_dir !== is_dir || existing.size !== size) {
      changes ??= new Map(pending?.reported)
      changes.set(path, { ...existing, path, is_dir, size })
    }
  }
  if (!changes) return files
  const updates = changes
  // Watcher-owned files stay shared. Copying their indexed entries for every
  // streamed addition would make typing and tool updates compete for the renderer.
  const additions = [...updates.values()].filter(file => !index.has(file.path))
  const base = scannedKey ? diskFiles : diskFiles.map(file => updates.get(file.path) ?? file)
  const nextFiles = base.concat(additions)
  pathIndexesByFiles.set(nextFiles, {
    size: nextFiles.length,
    get: path => updates.get(path) ?? index.get(path),
    has: path => updates.has(path) || index.has(path)
  })
  if (pending && getWorkspaceFileTreeProjection(files)) {
    patchWorkspaceFileTreeProjection(files, nextFiles, reported.filter(file => updates.has(file.path)), [])
  }
  pendingStreamFiles.set(nextFiles, { diskFiles, reported: updates })
  if (scannedKey) scannedFilesByWorkspaceKey.set(nextFiles, scannedKey)
  return nextFiles
}

/** A watcher patch only settles the reported paths. A complete rescan supersedes the overlay. */
export function reconcileWorkspaceFilePatch(
  current: FileInfo[], diskFiles: FileInfo[], patch: PublishedFilePatch | undefined
): FileInfo[] {
  const pending = pendingStreamFiles.get(current)
  if (!patch || !pending) return diskFiles
  const { deletes } = patch
  if (diskFiles === pending.diskFiles && ![...deletes].some(path => pending.reported.has(path))) return current
  const diskIndex = getWorkspaceFilePathIndex(diskFiles)
  const remaining = [...pending.reported.values()].filter(file => !deletes.has(file.path) && !diskIndex?.has(file.path))
  if (!remaining.length) return diskFiles
  const next = mergeWorkspaceStreamFiles(diskFiles, remaining) ?? diskFiles
  if (next !== diskFiles) patchWorkspaceFileTreeProjection(current, next, patch.upserts, [...deletes])
  return next
}

export function setWorkspaceFileCacheByteLimitForTests(byteLimit: number): void {
  workspaceCacheByteLimit = Math.max(1, Math.floor(byteLimit))
  enforceWorkspaceCacheByteBudget()
}

export function setWorkspaceFileScanTimeoutForTests(timeoutMs?: number): void {
  workspaceFileScanTimeoutMs = timeoutMs ?? DEFAULT_WORKSPACE_FILE_SCAN_TIMEOUT_MS
}

export function getWorkspaceFileCacheDiagnosticsForTests(): {
  workspaceCount: number
  byteSize: number
  continuationCount: number
} {
  return {
    workspaceCount: cachedResults.size,
    byteSize: cachedWorkspaceBytes,
    continuationCount: continuationsByWorkspace.size
  }
}

export function subscribeWorkspaceFileResults(
  subscriber: (
    workspaceKey: string,
    files: WorkspaceLoadResult["files"],
    result?: WorkspaceLoadResult,
    patch?: PublishedFilePatch
  ) => void
): () => void {
  resultSubscribers.add(subscriber)
  return () => resultSubscribers.delete(subscriber)
}

function getCachedResult(key: string): WorkspaceLoadResult | undefined {
  const cached = cachedResults.get(key)
  if (!cached) return undefined
  cachedResults.delete(key)
  cachedResults.set(key, cached)
  return cached.result
}

function normalizeWorkspaceVirtualPath(filePath: string): string {
  const relative = filePath.replace(/\\/g, "/").replace(/^\/+/, "")
  return relative ? `/${relative}` : "/"
}

function publishPathPatches(key: string, paths: readonly string[]): void {
  if (paths.length === 0) return
  const listeners = patchSubscribersByWorkspace.get(key)
  if (!listeners) return
  const versions = patchVersionsByWorkspace.get(key) ?? new Map<string, number>()
  patchVersionsByWorkspace.set(key, versions)
  for (const rawPath of paths) {
    const filePath = normalizeWorkspaceVirtualPath(rawPath)
    const pathListeners = listeners.get(filePath)
    if (!pathListeners) continue
    versions.set(filePath, (versions.get(filePath) ?? 0) + 1)
    for (const listener of pathListeners) listener()
  }
}

export function subscribeWorkspaceFilePathChanges(
  workspacePath: string,
  filePath: string,
  subscriber: () => void
): () => void {
  const key = normalizeWorkspaceFileKey(workspacePath)
  const normalizedPath = normalizeWorkspaceVirtualPath(filePath)
  const byPath = patchSubscribersByWorkspace.get(key) ?? new Map<string, Set<() => void>>()
  patchSubscribersByWorkspace.set(key, byPath)
  const subscribers = byPath.get(normalizedPath) ?? new Set<() => void>()
  byPath.set(normalizedPath, subscribers)
  subscribers.add(subscriber)
  return () => {
    subscribers.delete(subscriber)
    if (subscribers.size === 0) byPath.delete(normalizedPath)
    if (byPath.size === 0) {
      patchSubscribersByWorkspace.delete(key)
      patchVersionsByWorkspace.delete(key)
    }
  }
}

export function getWorkspaceFilePathRevision(workspacePath: string, filePath: string): number {
  const key = normalizeWorkspaceFileKey(workspacePath)
  const normalizedPath = normalizeWorkspaceVirtualPath(filePath)
  return patchVersionsByWorkspace.get(key)?.get(normalizedPath) ?? 0
}

async function applyWorkspaceFilePatch(
  key: string,
  upserts: readonly WorkspaceFilePatchEntry[],
  deletes: readonly string[]
): Promise<"applied" | "missing-cache" | "requires-rescan"> {
  const cached = cachedResults.get(key)
  if (!cached) return "missing-cache"
  cachedResults.delete(key)
  cachedResults.set(key, cached)

  // A directory event needs recursive discovery/removal. The main watcher
  // normally marks it as a rescan; this renderer guard also covers a deleted
  // directory that predates the watcher's directory snapshot.
  for (const entry of upserts) {
    if (entry.is_dir || cached.filesByPath.get(entry.path)?.is_dir) return "requires-rescan"
  }
  for (const filePath of deletes) {
    if (cached.filesByPath.get(filePath)?.is_dir) return "requires-rescan"
  }

  const insertedFiles = new Map<string, WorkspaceFile>()
  const removed = new Set(deletes)
  let structuralChange = false
  let byteDelta = 0
  const metadataPaths: string[] = []
  for (const entry of upserts) {
    const existing = insertedFiles.get(entry.path) ?? cached.filesByPath.get(entry.path)
    if (existing) {
      if (
        existing.size !== entry.size ||
        existing.modified_at !== entry.modified_at ||
        existing.is_dir !== false
      ) {
        const previousBytes = workspaceFileByteLength(existing)
        existing.is_dir = false
        existing.size = entry.size
        existing.modified_at = entry.modified_at
        byteDelta += workspaceFileByteLength(existing) - previousBytes
        metadataPaths.push(entry.path)
      }
      continue
    }
    const inserted = { ...entry }
    insertedFiles.set(entry.path, inserted)
    byteDelta += workspaceFileByteLength(inserted)
    structuralChange = true
  }
  for (const filePath of removed) {
    const deleted = insertedFiles.get(filePath) ?? cached.filesByPath.get(filePath)
    if (deleted) {
      byteDelta -= workspaceFileByteLength(deleted)
      structuralChange = true
    }
  }

  if (byteDelta !== 0) {
    cached.byteSize = Math.max(0, cached.byteSize + byteDelta)
    cachedWorkspaceBytes = Math.max(0, cachedWorkspaceBytes + byteDelta)
  }

  if (structuralChange) {
    const previousFiles = cached.result.files
    const files: WorkspaceFile[] = []
    const nextIndex = new Map<string, WorkspaceFile>()
    let batchCount = 0
    for (const entries of [cached.filesByPath, insertedFiles]) {
      for (const [path, file] of entries) {
        if (!removed.has(path)) {
          files.push(file)
          nextIndex.set(path, file)
        }
        batchCount += 1
        if (batchCount >= 128) {
          batchCount = 0
          await yieldWorkspaceFileTask()
        }
      }
    }
    cached.filesByPath = nextIndex
    const projectionUpserts = upserts.map(
      (entry) => cached.filesByPath.get(entry.path) ?? entry
    )
    patchWorkspaceFileTreeProjection(previousFiles, files, projectionUpserts, deletes)
    cached.result = { ...cached.result, files }
    pathIndexesByFiles.set(files, cached.filesByPath as Map<string, unknown>)
    publishWorkspaceFileResult(key, cached.result, { upserts: projectionUpserts, deletes: removed })
    publishPathPatches(key, metadataPaths)
  } else {
    if (removed.size) publishWorkspaceFileResult(key, cached.result, { upserts: [], deletes: removed })
    // Existing-file edits mutate the shared FileInfo object in place. Thread
    // states keep the same 50k-entry array while visible file rows receive a
    // path-scoped revision notification for their size label.
    publishPathPatches(key, metadataPaths)
  }
  enforceWorkspaceCacheByteBudget()
  return "applied"
}

function enqueueWorkspaceUpdate<T>(key: string, operation: () => Promise<T>): Promise<T> {
  const previous = workspaceUpdateQueues.get(key) ?? Promise.resolve()
  const current = previous.catch(() => undefined).then(operation)
  workspaceUpdateQueues.set(key, current)
  return current.finally(() => {
    if (workspaceUpdateQueues.get(key) === current) workspaceUpdateQueues.delete(key)
  })
}

function runScan(
  key: string,
  threadId: string,
  workspacePath: string,
  options: WorkspaceLoadOptions
): InFlightScan {
  // A fresh snapshot supersedes any paused scan for the same physical
  // workspace. Closing it first also prevents stale continuations from
  // consuming one of the main-process worker slots.
  cancelWorkspaceContinuationByKey(key)
  const entry: InFlightScan = {
    promise: Promise.resolve({ success: false, files: [] }),
    trailingRescanRequested: false,
    trailingRescanStarted: false,
    followUpPromise: undefined,
    threadIds: new Set([threadId]),
    invalidationVersion: 0,
    abortController: new AbortController(),
    persistentConsumer: !options.signal,
    activeSignals: new Set(),
    progressSubscribers: new Set(options.onProgress ? [options.onProgress] : [])
  }

  entry.promise = (async () => {
    const timeout = setTimeout(() => {
      const error = new Error("Workspace file scan timed out")
      error.name = "TimeoutError"
      entry.abortController.abort(error)
    }, workspaceFileScanTimeoutMs)
    ;(timeout as unknown as { unref?: () => void }).unref?.()
    try {
      let scanVersion = entry.invalidationVersion
      let prepared = await loadFromDiskProgressively(
        threadId,
        workspacePath,
        entry.abortController.signal,
        (loadedCount) => {
          for (const subscriber of entry.progressSubscribers) subscriber(loadedCount)
        }
      )
      let result = prepared.result
      // Run at most one trailing pass for file changes that arrived during the
      // initial scan. Further notifications during this pass are coalesced into
      // a debounced follow-up cycle, so they cannot extend this scan loop.
      if (entry.trailingRescanRequested) {
        entry.trailingRescanRequested = false
        entry.trailingRescanStarted = true
        scanVersion = entry.invalidationVersion
        await cancelPreparedContinuation(prepared)
        prepared = await loadFromDiskProgressively(
          threadId,
          workspacePath,
          entry.abortController.signal,
          (loadedCount) => {
            for (const subscriber of entry.progressSubscribers) subscriber(loadedCount)
          }
        )
        result = prepared.result
      }
      if (
        result.success &&
        result.workspacePath &&
        normalizeWorkspaceFileKey(result.workspacePath) === key &&
        scanVersion === entry.invalidationVersion
      ) {
        // All consumers receive this exact result/files reference. Per-thread
        // state can therefore share one large file tree instead of allocating
        // a duplicate array for every task that uses the same checkout.
        const retained = cacheResult(
          key,
          result,
          prepared.filesByPath,
          prepared.projection,
          prepared.byteSize
        )
        if (retained) {
          installWorkspaceContinuation(
            key,
            threadId,
            result.workspacePath,
            prepared.continuation
          )
        } else {
          result.continuationAvailable = false
          await cancelPreparedContinuation(prepared)
        }
        publishWorkspaceFileResult(key, result)
      } else {
        result.continuationAvailable = false
        await cancelPreparedContinuation(prepared)
      }
      return result
    } finally {
      clearTimeout(timeout)
      // IPC can reject (renderer teardown, preload failure, etc.). Never leave a
      // rejected promise cached forever. The identity guard prevents an older
      // request from deleting a newer entry for the same thread/path.
      if (inFlight.get(key) === entry) {
        inFlight.delete(key)
      }
      entry.progressSubscribers.clear()
    }
  })()

  inFlight.set(key, entry)
  return entry
}

export interface WorkspaceLoadOptions {
  requestTrailingRescan?: boolean
  signal?: AbortSignal
  onProgress?: (loadedCount: number) => void
}

export interface WorkspaceInitialHydrationOptions {
  signal: AbortSignal
  isCurrentWorkspace: () => boolean
  setWorkspaceFiles: (files: WorkspaceLoadResult["files"]) => void
  retryDelayMs?: number
}

/** Hydrate the file index used by both the Files panel and @file suggestions. */
export async function hydrateInitialWorkspaceFiles(
  threadId: string,
  workspacePath: string,
  options: WorkspaceInitialHydrationOptions
): Promise<boolean> {
  let lastError: unknown
  for (let attempt = 0; attempt < 2; attempt += 1) {
    throwIfAborted(options.signal)
    if (!options.isCurrentWorkspace()) return false
    try {
      const result = await loadWorkspaceFilesDeduped(threadId, workspacePath, {
        signal: options.signal
      })
      if (!options.isCurrentWorkspace()) return false
      if (
        result.success &&
        result.workspacePath &&
        normalizeWorkspaceFileKey(result.workspacePath) ===
          normalizeWorkspaceFileKey(workspacePath)
      ) {
        options.setWorkspaceFiles(result.files)
        return true
      }
    } catch (error) {
      if (error instanceof Error && error.name === "AbortError") throw error
      lastError = error
    }
    if (attempt === 0) {
      await new Promise((resolve) => setTimeout(resolve, options.retryDelayMs ?? 250))
    }
  }
  if (lastError) throw lastError
  return false
}

function maybeAbortUnobservedScan(entry: InFlightScan): void {
  if (!entry.persistentConsumer && entry.activeSignals.size === 0) {
    entry.abortController.abort()
  }
}

function attachWorkspaceScanConsumer(
  entry: InFlightScan,
  options: WorkspaceLoadOptions
): Promise<WorkspaceLoadResult> {
  if (options.onProgress) entry.progressSubscribers.add(options.onProgress)
  if (!options.signal) {
    entry.persistentConsumer = true
    return entry.promise
  }
  const signal = options.signal
  if (signal.aborted) {
    maybeAbortUnobservedScan(entry)
    return Promise.reject(abortError())
  }
  entry.activeSignals.add(signal)
  return new Promise<WorkspaceLoadResult>((resolve, reject) => {
    const cleanup = (): void => {
      signal.removeEventListener("abort", onAbort)
      entry.activeSignals.delete(signal)
      if (options.onProgress) entry.progressSubscribers.delete(options.onProgress)
    }
    const onAbort = (): void => {
      cleanup()
      maybeAbortUnobservedScan(entry)
      reject(abortError())
    }
    signal.addEventListener("abort", onAbort, { once: true })
    void entry.promise.then(
      (result) => {
        cleanup()
        resolve(result)
      },
      (error) => {
        cleanup()
        reject(error)
      }
    )
  })
}

// Keyed by normalized workspacePath. Different threads that use the same
// checkout share both the in-flight scan and the last successful file tree.
export function loadWorkspaceFilesDeduped(
  threadId: string,
  workspacePath: string,
  options: WorkspaceLoadOptions = {}
): Promise<WorkspaceLoadResult> {
  const key = normalizeWorkspaceFileKey(workspacePath)
  let existing = inFlight.get(key)
  if (existing?.abortController.signal.aborted) {
    if (inFlight.get(key) === existing) inFlight.delete(key)
    existing = undefined
  }
  if (existing) {
    if (!existing.threadIds.has(threadId)) {
      existing.threadIds.add(threadId)
      // Only one thread invokes loadFromDisk for a shared scan. Explicitly arm
      // the other thread's subscription to the same physical watcher.
      ensureWatcherAssociation(threadId)
    }
    // Only a real file-change notification needs a trailing pass. Background
    // initialization and panel mounting should simply share the current scan.
    if (options.requestTrailingRescan) {
      if (!existing.trailingRescanStarted) {
        existing.trailingRescanRequested = true
      } else {
        // A change arrived during the one allowed trailing pass. Queue one
        // debounced next cycle so it is not lost, while keeping each cycle
        // bounded to an initial scan plus at most one trailing scan.
        existing.followUpPromise ??= existing.promise
          .catch(() => undefined)
          .then(waitForFollowUpWindow)
          .then(() =>
            loadWorkspaceFilesDeduped(threadId, workspacePath, {
              requestTrailingRescan: true
            })
          )
        return existing.followUpPromise
      }
    }
    return attachWorkspaceScanConsumer(existing, options)
  }

  if (!options.requestTrailingRescan) {
    const cached = getCachedResult(key)
    if (cached) {
      ensureWatcherAssociation(threadId)
      return Promise.resolve(cached)
    }
  }

  const entry = runScan(key, threadId, workspacePath, options)
  return attachWorkspaceScanConsumer(entry, options)
}

export function cancelWorkspaceFileContinuation(
  threadId: string,
  workspacePath: string
): void {
  void threadId
  cancelWorkspaceContinuationByKey(normalizeWorkspaceFileKey(workspacePath))
}

/**
 * Fetch exactly one additional scan segment after an explicit user action.
 * The initial load intentionally never calls this function: every invocation
 * is independently bounded by the worker's entry/byte segment budget and
 * publishes only after its cooperative projection is complete.
 */
export function continueWorkspaceFilesDeduped(
  threadId: string,
  workspacePath: string,
  options: Omit<WorkspaceLoadOptions, "requestTrailingRescan"> = {}
): Promise<WorkspaceLoadResult> {
  const key = normalizeWorkspaceFileKey(workspacePath)
  const existing = continuationLoadsByWorkspace.get(key)
  if (existing) return existing

  const operation = enqueueWorkspaceUpdate(key, async () => {
    const callerSignal = options.signal ?? new AbortController().signal
    throwIfAborted(callerSignal)
    const cached = cachedResults.get(key)
    const state = continuationsByWorkspace.get(key)
    if (!cached || !state) {
      if (cached) cached.result.continuationAvailable = false
      return (
        cached?.result ?? {
          success: false,
          files: [],
          workspacePath,
          error: "Workspace file continuation is no longer available",
          truncated: true,
          continuationAvailable: false
        }
      )
    }

    const api = getWorkspaceApi()
    if (!api.fileScanNext || !api.fileScanCancel) {
      cached.result.continuationAvailable = false
      cancelWorkspaceContinuationByKey(key)
      return cached.result
    }

    const operationController = new AbortController()
    const forwardCallerAbort = (): void => operationController.abort(callerSignal.reason)
    if (callerSignal.aborted) forwardCallerAbort()
    else callerSignal.addEventListener("abort", forwardCallerAbort, { once: true })
    const timeout = setTimeout(() => {
      const error = new Error("Workspace file continuation timed out")
      error.name = "TimeoutError"
      operationController.abort(error)
    }, workspaceFileScanTimeoutMs)
    ;(timeout as unknown as { unref?: () => void }).unref?.()
    const signal = operationController.signal
    clearContinuationTimer(state)
    const segmentFiles: WorkspaceFile[] = []
    let segmentBytes = 2
    let completed = false
    let pausedAtBudget = false
    let continuationToken: string | undefined = state.token
    let nextContinuationToken: string | undefined
    let lastReportedCount = cached.result.files.length
    let lastReportedAt = performance.now()
    const reportProgress = (force = false): void => {
      if (!options.onProgress) return
      const loadedCount = cached.result.files.length + segmentFiles.length
      const now = performance.now()
      if (
        !force &&
        loadedCount - lastReportedCount < 1_024 &&
        now - lastReportedAt < 50
      ) {
        return
      }
      lastReportedCount = loadedCount
      lastReportedAt = now
      options.onProgress(loadedCount)
    }
    const cancelOnAbort = (): void => cancelWorkspaceContinuationByKey(key)
    signal.addEventListener("abort", cancelOnAbort, { once: true })
    try {
      while (!completed && !pausedAtBudget) {
        throwIfAborted(signal)
        const page = await awaitWorkspaceScanCall(
          api.fileScanNext(state.scanId, threadId, continuationToken),
          signal
        )
        continuationToken = undefined
        throwIfAborted(signal)
        if (continuationsByWorkspace.get(key) !== state) throw abortError()
        if (!page.success) throw new Error(page.error || "Workspace file scan failed")
        const pageBytes = pageByteLength(page.files)
        if (
          page.files.length > WORKSPACE_FILE_SCAN_PAGE_MAX_ENTRIES ||
          pageBytes > WORKSPACE_FILE_SCAN_PAGE_MAX_BYTES
        ) {
          throw new Error("Workspace file scan page exceeded its renderer budget")
        }
        if (page.truncated && !page.continuation) {
          throw new Error("Workspace file scan omitted its continuation token")
        }
        const nextSegmentBytes = segmentBytes + Math.max(0, pageBytes - 2)
        if (
          segmentFiles.length + page.files.length >
            WORKSPACE_FILE_SCAN_SEGMENT_MAX_ENTRIES ||
          nextSegmentBytes > WORKSPACE_FILE_SCAN_SEGMENT_MAX_BYTES
        ) {
          throw new Error("Workspace file scan exceeded its renderer retention budget")
        }
        segmentFiles.push(...page.files)
        segmentBytes = nextSegmentBytes
        completed = page.done
        pausedAtBudget = page.truncated === true && !page.done
        nextContinuationToken = pausedAtBudget ? page.continuation : undefined
        reportProgress(completed || pausedAtBudget)
      }

      throwIfAborted(signal)
      if (
        cachedResults.get(key) !== cached ||
        continuationsByWorkspace.get(key) !== state
      ) {
        throw abortError()
      }

      const filesByPath = new Map<string, WorkspaceFile>()
      let copiedSinceYield = 0
      for (const [filePath, file] of cached.filesByPath) {
        filesByPath.set(filePath, file)
        copiedSinceYield += 1
        if (copiedSinceYield >= 128) {
          copiedSinceYield = 0
          await yieldWorkspaceFileTask()
          throwIfAborted(signal)
        }
      }
      let byteSize = cached.byteSize
      for (const file of segmentFiles) {
        const previous = filesByPath.get(file.path)
        if (previous) byteSize -= workspaceFileByteLength(previous)
        filesByPath.set(file.path, file)
        byteSize += workspaceFileByteLength(file)
      }
      const files: WorkspaceFile[] = []
      copiedSinceYield = 0
      for (const file of filesByPath.values()) {
        files.push(file)
        copiedSinceYield += 1
        if (copiedSinceYield >= 128) {
          copiedSinceYield = 0
          await yieldWorkspaceFileTask()
          throwIfAborted(signal)
        }
      }
      const projection = await buildWorkspaceFileTreeProjection(files, signal)
      throwIfAborted(signal)
      if (
        cachedResults.get(key) !== cached ||
        continuationsByWorkspace.get(key) !== state
      ) {
        throw abortError()
      }

      const result: WorkspaceLoadResult = {
        success: true,
        files,
        workspacePath: cached.result.workspacePath ?? state.workspacePath,
        truncated: pausedAtBudget,
        continuationAvailable: pausedAtBudget
      }
      if (pausedAtBudget && nextContinuationToken) {
        state.token = nextContinuationToken
        state.threadId = threadId
        state.workspacePath = workspacePath
      }
      const retained = cacheResult(key, result, filesByPath, projection, byteSize)
      if (!retained) {
        result.continuationAvailable = false
        cancelWorkspaceContinuationByKey(key)
      } else if (pausedAtBudget) {
        armWorkspaceContinuation(key, state)
      } else {
        continuationsByWorkspace.delete(key)
        clearContinuationTimer(state)
      }
      publishWorkspaceFileResult(key, result)
      return result
    } catch (error) {
      if (continuationsByWorkspace.get(key) === state) {
        cancelWorkspaceContinuationByKey(key)
      }
      throw error
    } finally {
      signal.removeEventListener("abort", cancelOnAbort)
      callerSignal.removeEventListener("abort", forwardCallerAbort)
      clearTimeout(timeout)
    }
  })
  const tracked = operation.finally(() => {
    if (continuationLoadsByWorkspace.get(key) === tracked) {
      continuationLoadsByWorkspace.delete(key)
    }
  })
  continuationLoadsByWorkspace.set(key, tracked)
  return tracked
}

/**
 * Continue a paused scan and transparently rebuild its cursor if the main
 * process already evicted the live worker session. Paused cursors are an
 * optimization, not durable state: the main process bounds their count and
 * the renderer expires idle cursors. A stale Files-panel button must therefore
 * recover by replaying bounded segments until it passes the previously visible
 * file count instead of reporting a successful no-op.
 */
async function resumeWorkspaceFiles(
  threadId: string,
  workspacePath: string,
  options: Omit<WorkspaceLoadOptions, "requestTrailingRescan"> = {}
): Promise<WorkspaceLoadResult> {
  const key = normalizeWorkspaceFileKey(workspacePath)
  const previousResult = cachedResults.get(key)?.result
  const previousCount = previousResult?.files.length ?? 0
  let continuationError: unknown

  try {
    const continued = await continueWorkspaceFilesDeduped(threadId, workspacePath, options)
    if (
      continued.success &&
      (continued.files.length > previousCount || continued.truncated !== true)
    ) {
      return continued
    }
    continuationError = new Error("Workspace file continuation made no progress")
  } catch (error) {
    if (options.signal?.aborted || (error instanceof Error && error.name === "AbortError")) {
      throw error
    }
    continuationError = error
  }

  // There was no retained snapshot to resume. Preserve the original failure
  // instead of turning an unrelated first-load error into an implicit rescan.
  if (!previousResult) {
    if (continuationError) throw continuationError
    return {
      success: false,
      files: [],
      workspacePath,
      error: "Workspace file continuation is no longer available"
    }
  }

  markWorkspaceFilesStale(threadId, workspacePath)
  const reportRecoveryProgress = options.onProgress
    ? (loadedCount: number): void => options.onProgress?.(Math.max(previousCount, loadedCount))
    : undefined
  let result = await loadWorkspaceFilesDeduped(threadId, workspacePath, {
    requestTrailingRescan: true,
    signal: options.signal,
    onProgress: reportRecoveryProgress
  })
  if (!result.success) return result

  // Replaying to the old boundary is necessary because a recovered first
  // segment contains the same prefix. The extra segment is the actual user
  // requested progress. Each iteration remains bounded by the worker budget.
  const maximumRecoverySegments = Math.max(
    1,
    Math.ceil(previousCount / WORKSPACE_FILE_SCAN_SEGMENT_MAX_ENTRIES) + 1
  )
  for (
    let recoverySegment = 0;
    result.continuationAvailable === true &&
    result.files.length <= previousCount &&
    recoverySegment < maximumRecoverySegments;
    recoverySegment += 1
  ) {
    result = await continueWorkspaceFilesDeduped(threadId, workspacePath, {
      signal: options.signal,
      onProgress: reportRecoveryProgress
    })
    if (!result.success) return result
  }
  return result
}

export function resumeWorkspaceFilesDeduped(
  threadId: string,
  workspacePath: string,
  options: Omit<WorkspaceLoadOptions, "requestTrailingRescan"> = {}
): Promise<WorkspaceLoadResult> {
  const key = normalizeWorkspaceFileKey(workspacePath)
  const existing = resumeLoadsByWorkspace.get(key)
  if (existing) return existing
  const operation = resumeWorkspaceFiles(threadId, workspacePath, options)
  const tracked = operation.finally(() => {
    if (resumeLoadsByWorkspace.get(key) === tracked) resumeLoadsByWorkspace.delete(key)
  })
  resumeLoadsByWorkspace.set(key, tracked)
  return tracked
}

export function hasLoadedWorkspaceFiles(threadId: string, workspacePath: string): boolean {
  void threadId
  return cachedResults.has(normalizeWorkspaceFileKey(workspacePath))
}

/** A nonempty list can also come from tool events without an initial scan. */
export function isWorkspaceFileScanSnapshot(workspacePath: string, files: readonly { path: string }[]): boolean {
  return scannedFilesByWorkspaceKey.get(files) === normalizeWorkspaceFileKey(workspacePath)
}

export function markWorkspaceFilesStale(threadId: string, workspacePath: string): void {
  void threadId
  const key = normalizeWorkspaceFileKey(workspacePath)
  cancelWorkspaceContinuationByKey(key)
  removeCachedWorkspaceResult(key)
  const entry = inFlight.get(key)
  if (entry) {
    entry.invalidationVersion += 1
    if (!entry.trailingRescanStarted) entry.trailingRescanRequested = true
  }
}

export interface WorkspaceFileRefreshCandidate {
  threadId: string
  workspacePath: string
}

/**
 * Consume one physical-workspace change as one invalidation and, when at least
 * one associated task is hydrated, one shared scan. The result subscriber fans
 * the exact same files array out to every matching ThreadState in one React
 * transaction.
 */
export async function refreshWorkspaceFilesFromChangeBatch(
  event: WorkspaceFilesChangedPayload,
  candidates: readonly WorkspaceFileRefreshCandidate[]
): Promise<void> {
  if (event.changeType === "meta" || event.threadIds.length === 0) return
  const key = normalizeWorkspaceFileKey(event.workspacePath)
  await enqueueWorkspaceUpdate(key, async () => {
    const eventThreadIds = new Set(event.threadIds)
    const target = candidates.find(
      (candidate) =>
        eventThreadIds.has(candidate.threadId) &&
        normalizeWorkspaceFileKey(candidate.workspacePath) === key
    )

    if (event.update?.kind === "patch") {
      // If an initial/full scan is already running, apply this patch after its
      // publication so stale scan output cannot overwrite the newer file stat.
      const pending = inFlight.get(key)
      if (pending) await pending.promise.catch(() => undefined)
      const outcome = await applyWorkspaceFilePatch(
        key,
        event.update.upserts,
        event.update.deletes
      )
      if (outcome === "applied") return
      if (!target) {
        if (outcome === "requires-rescan") {
          markWorkspaceFilesStale(event.threadIds[0], event.workspacePath)
        }
        return
      }
      // No cache (first hydration) or a conservatively detected directory
      // change falls through to the full-scan coordinator.
    }

    if (!target) {
      markWorkspaceFilesStale(event.threadIds[0], event.workspacePath)
      return
    }
    markWorkspaceFilesStale(event.threadIds[0], event.workspacePath)
    await loadWorkspaceFilesDeduped(target.threadId, target.workspacePath, {
      requestTrailingRescan: true
    })
  })
}
