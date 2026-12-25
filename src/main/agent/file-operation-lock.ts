import fs from "node:fs/promises"
import path from "node:path"
import { AsyncRWLock, logSlowGrant } from "./async-lock"
import { waitForAbort } from "../utils/wait-for-abort"

type Access = "read" | "write"
type Entry = { lock: AsyncRWLock; users: number }
type WorkspaceAccess = "file-read" | "file-write" | "scan" | "search" | "exclusive"

// Allow a normal 60s foreground command to finish and drain before giving up.
export const WORKSPACE_ADMISSION_MS = 90_000
type AdmissionStage = "workspace" | "identity" | "path" | "inode" | "command" | "background"

export class WorkspaceExecutionLockUnavailableError extends Error {
  constructor(readonly stage: AdmissionStage = "workspace") {
    super(
      stage === "background"
        ? "Workspace busy (background). A handed-off command is still running. Wait for it to finish before modifying files or starting another command."
        : `Workspace busy (${stage}). Access was not granted. Check other running tasks before retrying.`
    )
  }
}

/** One budget up to the first side effect. Never race an operation or revoke a held lock. */
export class WorkspaceAdmission {
  private stageStarted = performance.now()
  private readonly deadline = this.stageStarted + WORKSPACE_ADMISSION_MS
  private readonly controller = new AbortController()
  readonly signal: AbortSignal
  private readonly timer: ReturnType<typeof setTimeout>
  stage: AdmissionStage = "identity"

  constructor(owner?: AbortSignal) {
    this.signal = owner ? AbortSignal.any([owner, this.controller.signal]) : this.controller.signal
    this.timer = setTimeout(() => {
      // WorkspaceLock reports queue depth and active modes for its own wait.
      if (this.stage !== "workspace" && !this.signal.aborted) {
        console.warn("[WorkspaceLock] admission expired", {
          stage: this.stage,
          waitedMs: Math.round(performance.now() - this.deadline + WORKSPACE_ADMISSION_MS)
        })
      }
      this.controller.abort(new WorkspaceExecutionLockUnavailableError(this.stage))
    }, WORKSPACE_ADMISSION_MS)
  }

  check(): void {
    this.signal.throwIfAborted()
    if (performance.now() >= this.deadline)
      throw new WorkspaceExecutionLockUnavailableError(this.stage)
    logSlowGrant(this.stage, this.stageStarted)
    this.stageStarted = performance.now()
  }

  async lookup<T>(read: () => Promise<T>): Promise<T> {
    this.check()
    this.stage = "identity"
    const result = await waitForAbort(read(), this.signal)
    this.check()
    return result
  }

  enterWorkspace(): AbortSignal {
    this.stage = "workspace"
    this.check()
    return this.signal
  }

  dispose(): void {
    clearTimeout(this.timer)
  }
}

/** Compatible groups overlap, but queued incompatible work cannot be starved. */
class WorkspaceLock {
  private active: Record<WorkspaceAccess, number> = {
    "file-read": 0,
    "file-write": 0,
    scan: 0,
    search: 0,
    exclusive: 0
  }
  private background = 0
  private backgroundWriter = false
  private queue: Array<{ access: WorkspaceAccess; grant: () => void; busy: () => void }> = []

  private blockedByBackground(access: WorkspaceAccess): boolean {
    if (access === "scan") return this.backgroundWriter
    return this.background > 0 && access !== "file-read" && access !== "search"
  }

  private compatible(access: WorkspaceAccess): boolean {
    if (this.active.exclusive > 0) return false
    if (access === "exclusive") return Object.values(this.active).every((count) => count === 0)
    if (access === "scan" || access === "search") return this.active["file-write"] === 0
    if (access === "file-write") return this.active.scan === 0 && this.active.search === 0
    return true
  }

  private drain(): void {
    while (this.queue.length > 0) {
      const { access } = this.queue[0]
      if (this.blockedByBackground(access)) this.queue.shift()!.busy()
      else if (this.compatible(access)) this.queue.shift()!.grant()
      else break
    }
  }

  private acquire(access: WorkspaceAccess, signal?: AbortSignal, deadline?: number): Promise<void> {
    signal?.throwIfAborted()
    if (this.blockedByBackground(access)) {
      return Promise.reject(new WorkspaceExecutionLockUnavailableError("background"))
    }
    if (this.queue.length === 0 && this.compatible(access)) {
      this.active[access]++
      return Promise.resolve()
    }
    const started = performance.now()
    const remaining = deadline === undefined ? undefined : deadline - started
    if (remaining !== undefined && remaining <= 0) {
      return Promise.reject(new WorkspaceExecutionLockUnavailableError())
    }
    return new Promise<void>((resolve, reject) => {
      let timer: ReturnType<typeof setTimeout> | undefined
      const busy = () => {
        console.warn("[WorkspaceLock] admission expired", {
          access,
          waitedMs: Math.round(performance.now() - started),
          active: { ...this.active },
          queued: this.queue.length
        })
        return new WorkspaceExecutionLockUnavailableError()
      }
      const cleanup = () => {
        clearTimeout(timer)
        signal?.removeEventListener("abort", onAbort)
      }
      const cancel = (reason: unknown) => {
        const index = this.queue.indexOf(waiter)
        if (index < 0) return
        this.queue.splice(index, 1)
        cleanup()
        reject(reason)
        this.drain()
      }
      const onAbort = () => {
        const reason = signal?.reason
        cancel(reason instanceof WorkspaceExecutionLockUnavailableError ? busy() : reason)
      }
      const waiter = {
        access,
        busy: () => {
          cleanup()
          reject(new WorkspaceExecutionLockUnavailableError("background"))
        },
        grant: () => {
          cleanup()
          if (deadline !== undefined && performance.now() >= deadline) {
            reject(busy())
            return
          }
          this.active[access]++
          resolve()
        }
      }
      this.queue.push(waiter)
      if (remaining !== undefined) {
        timer = setTimeout(() => cancel(busy()), Math.ceil(remaining))
      }
      signal?.addEventListener("abort", onAbort, { once: true })
      if (signal?.aborted) onAbort()
    })
  }

  async run<T>(
    access: WorkspaceAccess,
    operation: () => Promise<T>,
    signal?: AbortSignal,
    deadline?: number,
    handoff?: AbortSignal
  ) {
    await this.acquire(access, signal, deadline)
    // Only the owner of this grant can change it. A handoff permits live inspection,
    // never another mutation, command hook or rewind. Keep the fence until settlement.
    let promoted = false
    const promote = () => {
      promoted = true
      this.active[access]--
      if (access === "exclusive") this.backgroundWriter = true
      this.background++
      this.drain()
    }
    try {
      signal?.throwIfAborted()
      if (handoff?.aborted) promote()
      else handoff?.addEventListener("abort", promote, { once: true })
      return await operation()
    } finally {
      handoff?.removeEventListener("abort", promote)
      if (promoted) {
        this.background--
        if (access === "exclusive") this.backgroundWriter = false
      } else this.active[access]--
      this.drain()
    }
  }
}

// Shared across sandbox instances and workflow scripts. Entries include queued
// callers and are removed only after the last holder/waiter has settled.
const fileLocks = new Map<string, Entry>()
const workspaceLocks = new Map<string, { lock: WorkspaceLock; users: number }>()

async function resolveResourcePath(target: string, linkDepth = 0): Promise<string> {
  if (linkDepth >= 40) throw new Error("Too many symbolic links while resolving resource")
  let ancestor = path.resolve(target)
  const suffix: string[] = []
  for (;;) {
    try {
      return path.join(await fs.realpath(ancestor), ...suffix)
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error
      // realpath also reports ENOENT for a dangling link. Resolve its target
      // before walking upwards, so alias/new and target/new share admission.
      try {
        if ((await fs.lstat(ancestor)).isSymbolicLink()) {
          const target = path.resolve(
            path.dirname(ancestor),
            await fs.readlink(ancestor),
            ...suffix
          )
          return resolveResourcePath(target, linkDepth + 1)
        }
      } catch (linkError) {
        if ((linkError as NodeJS.ErrnoException).code !== "ENOENT") throw linkError
      }
      const parent = path.dirname(ancestor)
      if (parent === ancestor) throw error
      suffix.unshift(path.basename(ancestor))
      ancestor = parent
    }
  }
}

function resourceKey(physicalPath: string): string {
  return process.platform === "win32" ? physicalPath.toLowerCase() : physicalPath
}

export async function getWorkspaceExecutionKey(workspace: string): Promise<string> {
  return resourceKey(await resolveResourcePath(workspace))
}

type FileResource = { canonical: string; physicalPath: string; inode?: string; linkedInode?: string }
const FILE_PATH_CHANGED = "File path changed while waiting for access; retry the operation."

async function fileResource(target: string): Promise<FileResource> {
  const physicalPath = await resolveResourcePath(target)
  const canonical = resourceKey(physicalPath)
  try {
    const stat = await fs.stat(target, { bigint: true })
    if (stat.isFile() && stat.ino !== 0n) {
      const inode = `inode:${stat.dev}:${stat.ino}`
      return { canonical, physicalPath, inode, linkedInode: stat.nlink > 1n ? inode : undefined }
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error
  }
  return { canonical, physicalPath }
}

async function withLock<T>(
  entries: Map<string, Entry>,
  key: string,
  access: Access,
  operation: () => Promise<T>,
  signal?: AbortSignal
): Promise<T> {
  signal?.throwIfAborted()
  let entry = entries.get(key)
  if (!entry) {
    entry = { lock: new AsyncRWLock(), users: 0 }
    entries.set(key, entry)
  }
  entry.users++
  try {
    return await entry.lock[access](operation, signal)
  } finally {
    if (--entry.users === 0) entries.delete(key)
  }
}

// A non-blocking monitor can use an idle lock, but must not get stuck resolving
// the workspace. Positive polling budgets include this asynchronous lookup.
async function monitorWorkspaceKey(workspace: string, deadline: number, owner?: AbortSignal) {
  const now = performance.now()
  const expires = deadline > now ? deadline : now + 1_000
  const controller = new AbortController()
  const signal = owner ? AbortSignal.any([controller.signal, owner]) : controller.signal
  const timer = setTimeout(
    () => controller.abort(new WorkspaceExecutionLockUnavailableError("identity")),
    Math.ceil(expires - now)
  )
  try {
    const key = await waitForAbort(getWorkspaceExecutionKey(workspace), signal)
    if (performance.now() >= expires) throw new WorkspaceExecutionLockUnavailableError("identity")
    return key
  } finally {
    clearTimeout(timer)
  }
}

async function withWorkspaceAccess<T>(
  workspace: string,
  access: WorkspaceAccess,
  operation: (workspaceKey: string) => Promise<T>,
  {
    signal,
    admission,
    deadline,
    readKey = getWorkspaceExecutionKey,
    handoff
  }: {
    signal?: AbortSignal
    admission?: WorkspaceAdmission
    deadline?: number
    readKey?: typeof getWorkspaceExecutionKey
    handoff?: AbortSignal
  }
): Promise<T> {
  signal?.throwIfAborted()
  const key = admission
    ? await admission.lookup(() => readKey(workspace))
    : deadline !== undefined
      ? await monitorWorkspaceKey(workspace, deadline, signal)
      : await readKey(workspace)
  const queueSignal = admission ? admission.enterWorkspace() : signal
  let entry = workspaceLocks.get(key)
  if (!entry) {
    entry = { lock: new WorkspaceLock(), users: 0 }
    workspaceLocks.set(key, entry)
  }
  entry.users++
  try {
    return await entry.lock.run(access, () => operation(key), queueSignal, deadline, handoff)
  } finally {
    if (--entry.users === 0) workspaceLocks.delete(key)
  }
}

/** Scans coexist with other readers, but exclude writes whose files they may read. */
export async function withWorkspaceExecution<T>(
  workspace: string,
  access: Access | "search",
  operation: () => Promise<T>,
  signal?: AbortSignal,
  /** Monitor deadline. Zero remaining queue time still allows an idle lock. */
  deadline?: number | WorkspaceAdmission,
  onAcquired?: (workspaceKey: string) => void,
  handoff?: AbortSignal
): Promise<T> {
  // Monitor snapshots retain their own deadline, including zero when idle.
  const admission =
    typeof deadline === "number" ? undefined : (deadline ?? new WorkspaceAdmission(signal))
  try {
    return await withWorkspaceAccess(
      workspace,
      access === "search" ? "search" : access === "read" ? "scan" : "exclusive",
      (workspaceKey) => {
        admission?.check()
        admission?.dispose()
        onAcquired?.(workspaceKey)
        return operation()
      },
      { signal, admission, deadline: typeof deadline === "number" ? deadline : undefined, handoff }
    )
  } finally {
    admission?.dispose()
  }
}

/** Exclusive rewind also fences aliases used by sessions rooted in a nested workspace. */
export async function withWorkspaceFileWrites<T>(
  workspace: string,
  paths: readonly string[],
  operation: () => Promise<T>,
  read: <R>(lookup: () => Promise<R>, signal: AbortSignal) => Promise<R> = lookup => lookup()
): Promise<T> {
  const admission = new AbortController()
  const timeout = setTimeout(
    () => admission.abort(new WorkspaceExecutionLockUnavailableError()),
    3000
  )
  async function resolveFiles() {
    const resources: FileResource[] = []
    for (const file of paths) {
      admission.signal.throwIfAborted()
      resources.push(await read(() => fileResource(file), admission.signal))
    }
    return resources
  }
  try {
    return await withWorkspaceAccess(
      workspace,
      "exclusive",
      async () => {
        const resources = await resolveFiles()
        const pathKeys = [...new Set(resources.map(({ canonical }) => canonical))].sort()
        const inodeKeys = [
          ...new Set(resources.flatMap(({ linkedInode }) => (linkedInode ? [linkedInode] : [])))
        ].sort()
        // Acquire all path locks before any inode lock, just like a single-file operation.
        const keys = pathKeys.concat(inodeKeys)
        async function acquire(index: number): Promise<T> {
          if (index < keys.length) {
            return withLock(
              fileLocks,
              keys[index],
              "write",
              () => acquire(index + 1),
              admission.signal
            )
          }
          const current = await resolveFiles()
          admission.signal.throwIfAborted()
          if (
            current.some(
              (file, i) =>
                file.canonical !== resources[i].canonical ||
                file.linkedInode !== resources[i].linkedInode
            )
          ) {
            throw new Error(FILE_PATH_CHANGED)
          }
          clearTimeout(timeout)
          return operation()
        }
        return acquire(0)
      },
      {
        signal: admission.signal,
        readKey: (value) => read(() => getWorkspaceExecutionKey(value), admission.signal)
      }
    )
  } finally {
    clearTimeout(timeout)
  }
}

/** Acquire in workspace -> file order, after hooks and approval resolve the target. */
export async function withFileOperation<T>(
  workspace: string,
  filePath: string,
  access: Access,
  operation: (canonicalPath: string, physicalPath: string) => Promise<T>,
  signal?: AbortSignal
): Promise<T> {
  const admission = new WorkspaceAdmission(signal)
  const resolveFile = () => admission.lookup(() => fileResource(filePath))
  const start = (file: FileResource) => {
    admission.check()
    admission.dispose()
    return operation(file.canonical, file.physicalPath)
  }
  const acquireFile = async () => {
    const original = await resolveFile()
    admission.stage = "path"
    return withLock(
      fileLocks,
      original.canonical,
      access,
      async () => {
        const current = await resolveFile()
        if (
          current.canonical !== original.canonical ||
          (original.linkedInode && current.inode !== original.linkedInode)
        ) {
          throw new Error(FILE_PATH_CHANGED)
        }
        if (!current.linkedInode) return start(current)
        // Rewind can briefly publish two links to one inode. Keep the path lock
        // while acquiring the inode lock for all aliases.
        admission.stage = "inode"
        return withLock(
          fileLocks,
          current.linkedInode,
          access,
          async () => {
            const latest = await resolveFile()
            if (latest.canonical !== current.canonical || latest.inode !== current.linkedInode) {
              throw new Error(FILE_PATH_CHANGED)
            }
            return start(latest)
          },
          admission.signal
        )
      },
      admission.signal
    )
  }
  try {
    return await withWorkspaceAccess(
      workspace,
      access === "read" ? "file-read" : "file-write",
      acquireFile,
      { admission }
    )
  } finally {
    admission.dispose()
  }
}
