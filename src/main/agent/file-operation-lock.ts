import fs from "node:fs/promises"
import path from "node:path"
import { AsyncRWLock } from "./async-lock"

type Access = "read" | "write"
type Entry = { lock: AsyncRWLock; users: number }
type WorkspaceAccess = "file-read" | "file-write" | "scan" | "exclusive"

export class WorkspaceExecutionLockUnavailableError extends Error {
  constructor() {
    super("Timed out waiting for the workspace execution lock")
  }
}

/** Compatible groups overlap, but queued incompatible work cannot be starved. */
class WorkspaceLock {
  private active: Record<WorkspaceAccess, number> = {
    "file-read": 0,
    "file-write": 0,
    scan: 0,
    exclusive: 0
  }
  private queue: Array<{ access: WorkspaceAccess; grant: () => void }> = []

  private compatible(access: WorkspaceAccess): boolean {
    if (this.active.exclusive > 0) return false
    if (access === "exclusive") return Object.values(this.active).every((count) => count === 0)
    if (access === "scan") return this.active["file-write"] === 0
    if (access === "file-write") return this.active.scan === 0
    return true
  }

  private drain(): void {
    while (this.queue.length > 0 && this.compatible(this.queue[0].access)) {
      this.queue.shift()!.grant()
    }
  }

  private acquire(
    access: WorkspaceAccess,
    signal?: AbortSignal,
    deadline?: number
  ): Promise<void> {
    signal?.throwIfAborted()
    if (this.queue.length === 0 && this.compatible(access)) {
      this.active[access]++
      return Promise.resolve()
    }
    const remaining = deadline === undefined ? undefined : deadline - performance.now()
    if (remaining !== undefined && remaining <= 0) {
      return Promise.reject(new WorkspaceExecutionLockUnavailableError())
    }
    return new Promise<void>((resolve, reject) => {
      let timer: ReturnType<typeof setTimeout> | undefined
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
      const onAbort = () => cancel(signal?.reason ?? new DOMException("Aborted", "AbortError"))
      const waiter = {
        access,
        grant: () => {
          cleanup()
          if (deadline !== undefined && performance.now() >= deadline) {
            reject(new WorkspaceExecutionLockUnavailableError())
            return
          }
          this.active[access]++
          resolve()
        }
      }
      this.queue.push(waiter)
      if (remaining !== undefined) {
        timer = setTimeout(
          () => cancel(new WorkspaceExecutionLockUnavailableError()),
          Math.ceil(remaining)
        )
      }
      signal?.addEventListener("abort", onAbort, { once: true })
      if (signal?.aborted) onAbort()
    })
  }

  async run<T>(
    access: WorkspaceAccess,
    operation: () => Promise<T>,
    signal?: AbortSignal,
    deadline?: number
  ) {
    await this.acquire(access, signal, deadline)
    try {
      signal?.throwIfAborted()
      return await operation()
    } finally {
      this.active[access]--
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

async function withWorkspaceAccess<T>(
  workspace: string,
  access: WorkspaceAccess,
  operation: (workspaceKey: string) => Promise<T>,
  signal?: AbortSignal,
  deadline?: number,
  readKey = getWorkspaceExecutionKey
): Promise<T> {
  signal?.throwIfAborted()
  const key = await readKey(workspace)
  let entry = workspaceLocks.get(key)
  if (!entry) {
    entry = { lock: new WorkspaceLock(), users: 0 }
    workspaceLocks.set(key, entry)
  }
  entry.users++
  try {
    return await entry.lock.run(access, () => operation(key), signal, deadline)
  } finally {
    if (--entry.users === 0) workspaceLocks.delete(key)
  }
}

/** Scans coexist with other readers, but exclude writes whose files they may read. */
export async function withWorkspaceExecution<T>(
  workspace: string,
  access: Access,
  operation: () => Promise<T>,
  signal?: AbortSignal,
  /** Monotonic deadline for queued admission. A free lock can still be acquired. */
  deadline?: number,
  onAcquired?: (workspaceKey: string) => void
): Promise<T> {
  return withWorkspaceAccess(
    workspace,
    access === "read" ? "scan" : "exclusive",
    (workspaceKey) => {
      onAcquired?.(workspaceKey)
      return operation()
    },
    signal,
    deadline
  )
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
      admission.signal,
      undefined,
      value => read(() => getWorkspaceExecutionKey(value), admission.signal)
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
  return withWorkspaceAccess(
    workspace,
    access === "read" ? "file-read" : "file-write",
    async () => {
      const original = await fileResource(filePath)
      return withLock(
        fileLocks,
        original.canonical,
        access,
        async () => {
          const current = await fileResource(filePath)
          if (
            current.canonical !== original.canonical ||
            (original.linkedInode && current.inode !== original.linkedInode)
          ) {
            throw new Error(FILE_PATH_CHANGED)
          }
          signal?.throwIfAborted()
          if (!current.linkedInode) return operation(current.canonical, current.physicalPath)
          // A rewind can briefly publish two links to one inode. Hold the path
          // lock throughout, and use the inode lock to coordinate distinct aliases.
          return withLock(
            fileLocks,
            current.linkedInode,
            access,
            async () => {
              const latest = await fileResource(filePath)
              if (latest.canonical !== current.canonical || latest.inode !== current.linkedInode) {
                throw new Error(FILE_PATH_CHANGED)
              }
              signal?.throwIfAborted()
              return operation(latest.canonical, latest.physicalPath)
            },
            signal
          )
        },
        signal
      )
    },
    signal
  )
}
