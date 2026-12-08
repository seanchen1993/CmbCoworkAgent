import { keepAtSource } from "../storage-management/migration-scope"
import {
  getHistoricallyHomeStore,
  historicalStoreNames
} from "../storage-management/historical-stores"
import type { BigIntStats } from "node:fs"
import { lstat } from "node:fs/promises"
import { isAbsolute, join, relative, resolve, sep } from "node:path"
import type { StorageLocationUsage, StorageUsageReport } from "../../shared/storage-management"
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
  "design-workspace",
  "design-template-packages",
  "design-system-library",
  "design-market-local",
  "requirements",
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
  "agents",
  "browser",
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
  historicalStores?: boolean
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
  migrationOnly = false,
  onSkip?: (path: string) => void
): Promise<number> {
  let skipped = 0
  const skip = (path: string) => {
    skipped++
    onSkip?.(path)
  }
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
        skip(child)
        return null
      }
      if (info.isSymbolicLink() || (!info.isDirectory() && !info.isFile())) {
        skip(child)
        return null
      }
      const next = [...components, name]
      if (info.isDirectory() && next.length > MAX_DEPTH) {
        skip(child)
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
        skip(path)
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
      skip(path)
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

function additionalLocations(root: string, options: ScanOptions): StorageLocationUsage[] {
  const locations: StorageLocationUsage[] = []
  if (options.migrationOnly) return locations
  const add = (name: string, value: string, skippedEntries = 0) => {
    const path = resolve(value)
    if (samePath(path, join(root, name))) return
    const existing = locations.find((row) => samePath(row.path, path))
    if (existing) {
      existing.stores.push(name)
      existing.skippedEntries = Math.max(existing.skippedEntries, skippedEntries)
    } else locations.push({ stores: [name], path, bytes: 0, skippedEntries })
  }
  if (options.traceRoot) add("traces", options.traceRoot)
  if (options.historicalStores) {
    for (const name of historicalStoreNames) {
      try {
        add(name, getHistoricallyHomeStore(name))
      } catch (error) {
        const path = (error as NodeJS.ErrnoException).path
        if (!path) throw error
        add(name, path, 1)
      }
    }
  }
  return locations.sort((left, right) => left.path.length - right.path.length)
}

// A configured path can be a subdirectory of another store. Walk each outer root once,
// and report nested paths as a breakdown of that root, including skipped entries.
function locationCounters(rows: StorageLocationUsage[]) {
  return {
    bytes(path: string, bytes: number) {
      for (const row of rows) if (inside(row.path, path)) row.bytes += bytes
    },
    skipped(path: string) {
      for (const row of rows) {
        if (inside(row.path, path) || inside(path, row.path)) row.skippedEntries++
      }
    }
  }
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
  const locations = additionalLocations(root, options)
  for (const row of locations) {
    if (!row.skippedEntries && !(await isPlainDirectory(row.path).catch(() => false)))
      row.skippedEntries++
  }
  const inRoot = locations.filter((row) => inside(root, row.path))
  for (const row of inRoot) row.includedIn = root
  const primaryCounters = locationCounters(inRoot.filter((row) => !row.skippedEntries))
  const skippedEntries = await walk(
    root,
    options.signal,
    ({ path, components, stat }) => {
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
      if (inRoot.length) primaryCounters.bytes(path, bytes)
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
    options.migrationOnly,
    inRoot.length ? primaryCounters.skipped : undefined
  )
  for (const [key, bytes] of projectBytes) {
    const owner = projectOwners.get(key)
    if (owner) addBytes(threadBytes, owner, bytes)
  }

  const outside = locations.filter((row) => !row.includedIn)
  for (const row of outside) {
    if (row.includedIn || row.skippedEntries) continue
    if (inside(row.path, root)) {
      row.skippedEntries++
      continue
    }
    const nested = outside.filter(
      (child) => child !== row && !child.skippedEntries && inside(row.path, child.path)
    )
    for (const child of nested) child.includedIn = row.path
    const counters = locationCounters([row, ...nested])
    await walk(
      row.path,
      options.signal,
      ({ path, stat }) => {
        if (stat.isFile()) counters.bytes(path, Number(stat.size))
      },
      false,
      counters.skipped
    )
  }
  const trace = locations.find((row) => row.stores.includes("traces"))
  const externalTraces = trace
    ? { path: trace.path, bytes: trace.bytes, skippedEntries: trace.skippedEntries }
    : null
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
    externalTraces,
    additionalLocations: locations
  }
}
