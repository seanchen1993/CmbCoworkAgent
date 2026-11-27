import { keepAtSource } from "../storage-management/migration-scope"
import type { BigIntStats } from "node:fs"
import { lstat } from "node:fs/promises"
import { isAbsolute, join, relative, resolve, sep } from "node:path"
import type { StorageUsageReport } from "../../shared/storage-management"
import { sanitizeHistoryPathComponent } from "../agent/context-history-path"
import { sqliteDurableVariantBase, sqliteQuarantineVariantBase } from "../utils/sqlite-durable-file"
import { directoryNames, diskFreeBytes, isPlainDirectory, samePath } from "./filesystem"

const FILE_BATCH_SIZE = 16
const MAX_DEPTH = 128
const MAX_THREAD_ROWS = 100
const DATA_CATEGORIES = new Set([
  "threads",
  "git-hooks",
  "projects",
  "traces",
  "logs",
  "bots",
  "worktrees",
  "updates",
  "subagent-transcript-content",
  "subagent-transcripts",
  "memory",
  "skills",
  "plugins",
  "lsp-data",
  "lsp-runtime",
  "lsp-shared-index",
  "lsp-vsix"
])

function category(name: string): string {
  if (DATA_CATEGORIES.has(name)) return name
  if (/^(?:cmbcoworkagent|langgraph)\.sqlite(?:$|[-.])/.test(name)) return "databases"
  return "other"
}

function family(id: string): string {
  return id.split(/__worker__|__wf_/, 1)[0] || id
}

function addBytes(map: Map<string, number>, key: string, bytes: number): void {
  map.set(key, (map.get(key) ?? 0) + bytes)
}

interface ScanOptions {
  signal?: AbortSignal
  traceRoot?: string
  migrationOnly?: boolean
}

interface Entry {
  path: string
  components: string[]
  stat: BigIntStats
}

async function walk(
  root: string,
  signal: AbortSignal | undefined,
  collect: (entry: Entry) => void,
  migrationOnly = false
): Promise<number> {
  let skipped = 0
  async function visit(components: string[]): Promise<void> {
    signal?.throwIfAborted()
    const path = join(root, ...components)
    const inspect = async (name: string): Promise<string[] | null> => {
      const child = join(path, name)
      if (migrationOnly && keepAtSource(root, child)) return null
      let info: BigIntStats
      try {
        info = await lstat(child, { bigint: true })
      } catch {
        skipped++
        return null
      }
      if (info.isSymbolicLink() || (!info.isDirectory() && !info.isFile())) {
        skipped++
        return null
      }
      const next = [...components, name]
      if (info.isDirectory() && next.length > MAX_DEPTH) {
        skipped++
        return null
      }
      collect({ path: child, components: next, stat: info })
      return info.isDirectory() ? next : null
    }
    async function inspectBatch(names: string[]): Promise<void> {
      const directories = await Promise.all(names.map(inspect))
      for (const child of directories) if (child) await visit(child)
    }
    try {
      // Depth-first batches bound both directory handles and queued filesystem requests.
      if (!(await isPlainDirectory(path))) {
        skipped++
        return
      }
      let batch: string[] = []
      for await (const name of directoryNames(path)) {
        signal?.throwIfAborted()
        batch.push(name)
        if (batch.length >= FILE_BATCH_SIZE) {
          await inspectBatch(batch)
          batch = []
        }
      }
      await inspectBatch(batch)
    } catch {
      signal?.throwIfAborted()
      skipped++
    }
  }
  await visit([])
  signal?.throwIfAborted()
  return skipped
}

function inside(parent: string, path: string): boolean {
  const child = relative(parent, path)
  return child === "" || (!isAbsolute(child) && child !== ".." && !child.startsWith(".." + sep))
}

export async function scanStorageUsage(
  dataRoot: string,
  options: ScanOptions = {}
): Promise<StorageUsageReport> {
  const root = resolve(dataRoot)
  const categories = new Map<string, number>()
  const threadBytes = new Map<string, number>()
  const projectBytes = new Map<string, number>()
  const projectOwners = new Map<string, string | null>()
  const hardLinks = new Set<string>()
  let logicalBytes = 0
  let uniqueBytes = 0
  let largestFileBytes = 0
  let worktreeBlocker: string | undefined
  let readyCount = 0
  let oldestReady: number | null = null
  const skippedEntries = await walk(
    root,
    options.signal,
    ({ components, stat }) => {
      const [top, second, third, fourth, fifth] = components
      if (stat.isDirectory()) {
        if (
          top === "git-hooks" &&
          second === "events" &&
          /^[0-9a-f]{40}$/.test(third ?? "") &&
          fourth === "ready" &&
          fifth &&
          components.length === 5
        ) {
          readyCount++
          const modifiedAt = Number(stat.mtimeMs)
          oldestReady = oldestReady === null ? modifiedAt : Math.min(oldestReady, modifiedAt)
        }
        return
      }
      const bytes = Number(stat.size)
      largestFileBytes = Math.max(largestFileBytes, bytes)
      if (
        !worktreeBlocker &&
        (top === "worktrees" ||
          components.at(-1) === ".git" ||
          (components.includes(".git") &&
            components.includes("worktrees") &&
            components.at(-1) === "gitdir"))
      ) {
        worktreeBlocker = join(...components)
      }
      logicalBytes += bytes
      addBytes(categories, category(top), bytes)
      if (stat.nlink > 1n && stat.ino !== 0n) {
        const key = stat.dev.toString() + ":" + stat.ino.toString()
        if (!hardLinks.has(key)) uniqueBytes += bytes
        hardLinks.add(key)
      } else {
        uniqueBytes += bytes
      }
      if (top === "threads" && components.length === 2) {
        const id = sqliteDurableVariantBase(second) ?? sqliteQuarantineVariantBase(second)
        if (!id) return
        const owner = family(id)
        addBytes(threadBytes, owner, bytes)
        const key = sanitizeHistoryPathComponent(id)
        if (projectOwners.has(key) && projectOwners.get(key) !== owner) projectOwners.set(key, null)
        else projectOwners.set(key, owner)
      } else if (top === "projects" && components.length >= 4) {
        addBytes(projectBytes, third, bytes)
      } else if (top === "traces" && components.length === 3 && third.endsWith(".jsonl")) {
        addBytes(threadBytes, family(second), bytes)
      }
    },
    options.migrationOnly
  )
  for (const [key, bytes] of projectBytes) {
    const owner = projectOwners.get(key)
    if (owner) addBytes(threadBytes, owner, bytes)
  }

  let externalTraces: StorageUsageReport["externalTraces"] = null
  if (options.traceRoot) {
    const path = resolve(options.traceRoot)
    if (!samePath(path, join(root, "traces"))) {
      externalTraces = { path, bytes: 0, skippedEntries: 0 }
      if (inside(path, root)) externalTraces.skippedEntries = 1
      else {
        // When an explicit subdirectory lies inside the data root, it is an independently
        // configured location. The primary total already includes it; this is a separate view.
        let bytes = 0
        const skipped = await walk(path, options.signal, ({ stat }) => {
          if (stat.isFile()) bytes += Number(stat.size)
        })
        externalTraces = { path, bytes, skippedEntries: skipped }
      }
    }
  }
  return {
    root,
    scannedAt: Date.now(),
    logicalBytes,
    uniqueBytes,
    largestFileBytes,
    worktreeBlocker,
    skippedEntries,
    freeBytes: await diskFreeBytes(root),
    categories: [...categories]
      .map(([key, bytes]) => ({ key, bytes }))
      .sort((a, b) => b.bytes - a.bytes),
    threads: [...threadBytes]
      .map(([threadId, bytes]) => ({ threadId, bytes }))
      .sort((a, b) => b.bytes - a.bytes || a.threadId.localeCompare(b.threadId))
      .slice(0, MAX_THREAD_ROWS),
    ready: { count: readyCount, oldestAt: oldestReady },
    externalTraces
  }
}
