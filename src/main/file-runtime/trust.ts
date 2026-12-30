import { createHash } from "node:crypto"
import { chmod, lstat, mkdir, mkdtemp, open, realpath, readdir, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { dirname, join, relative } from "node:path"
import { RuntimeFailure, runtimeFailure } from "./failure"
import { bwrap } from "./platform"

type Catalog = Record<string, string>
type DirectoryIndex = { names: string[]; stamps: Map<string, string> }
type Runtime = { generation: string; root: string; python: string; extra?: string }
const catalogs = new WeakMap<Runtime, { files: Catalog; extra?: Catalog; deferred: boolean }>()

export function bindRuntime<T extends Runtime>(
  runtime: T,
  files: Catalog,
  extra?: Catalog,
  deferred = false
): T {
  catalogs.set(runtime, { files, extra, deferred })
  return Object.freeze(runtime)
}

function check(ok: unknown): asserts ok {
  if (!ok) throw new Error("Invalid file runtime")
}

// Reuse bounded buffers across the thousands of small files. Copy bytes only:
// platform copy helpers can propagate ACLs or alternate streams from the source.
async function chunks(
  path: string,
  buffer: Buffer,
  consume: (bytes: Buffer) => void | Promise<void>,
  size?: number
) {
  const fd = await open(path, "r")
  try {
    let remaining = size ?? Infinity
    while (remaining > 0) {
      const { bytesRead } = await fd.read(buffer, 0, Math.min(remaining, buffer.length))
      if (!bytesRead) break
      await consume(buffer.subarray(0, bytesRead))
      // During copy the measured size saves an EOF read for every small file.
      // Verification independently hashes the actual destination through EOF.
      remaining -= bytesRead
    }
  } finally {
    await fd.close()
  }
}

// Enumerate actual files too: an unlisted module or DLL must never enter the search path.
async function inventory(
  root: string,
  files: Catalog,
  base: boolean,
  pack: "B" | "C" = base ? "B" : "C",
  index?: DirectoryIndex
) {
  try {
    return await listFiles(root, files, base, index)
  } catch (error) {
    throw runtimeFailure("inventory", error, pack)
  }
}

async function listFiles(root: string, files: Catalog, base: boolean, index?: DirectoryIndex) {
  // Reuse the flat file list only when *all* directory identities and change
  // times are stable. A parent stamp alone cannot detect a nested addition.
  const stableBefore = BigInt(Date.now() - 1000) * 1_000_000n
  if (index?.names.length) {
    let changed = false
    await parallelFiles([...index.stamps.keys()], async (dir) => {
      const stamp = await fingerprint(dir, stableBefore, true)
      if (!stamp || index.stamps.get(dir) !== stamp) changed = true
    })
    if (!changed) return index.names
    index.names = []
    index.stamps.clear()
  }
  if (!index) check((await lstat(root)).isDirectory())
  const names: string[] = []
  const pending = [""]
  async function walk(prefix: string) {
    // Avoid a trailing separator: lstat must inspect the directory itself,
    // including on platforms that otherwise follow a final symlink.
    const dir = join(root, prefix.slice(0, -1))
    if (index) index.stamps.set(dir, (await fingerprint(dir, stableBefore, true)) ?? "")
    const entries = await readdir(dir, { withFileTypes: true })
    for (const entry of entries) {
      const name = prefix + entry.name
      if (base && name === "extra") continue
      if (entry.isDirectory()) {
        pending.push(name + "/")
        continue
      }
      check(entry.isFile())
      if (base && (name === "manifest.json" || name === "manifest.sig")) continue
      check(Object.hasOwn(files, name))
      names.push(name)
    }
  }
  while (pending.length) {
    const batch = await Promise.allSettled(pending.splice(-12).map(walk))
    for (const item of batch) if (item.status === "rejected") throw item.reason
  }
  check(names.length === Object.keys(files).length)
  if (index) index.names = names
  return names
}

// No batch barriers: a large DLL should not stall the remaining workers.
async function parallelFiles(
  names: string[],
  visit: (name: string, buffer: () => Buffer) => Promise<void>
) {
  let next = 0
  const workers = Array.from({ length: Math.min(12, names.length) }, async () => {
    // Metadata-only checks never need a copy/hash buffer.
    let bytes: Buffer | undefined
    const buffer = () => (bytes ??= Buffer.allocUnsafe(64 * 1024))
    try {
      while (next < names.length) await visit(names[next++], buffer)
    } catch (error) {
      next = names.length
      throw error
    }
  })
  const results = await Promise.allSettled(workers)
  for (const item of results) if (item.status === "rejected") throw item.reason
}

async function fingerprint(path: string, stableBefore: bigint, directory = false) {
  const stat = await lstat(path, { bigint: true })
  check(directory ? stat.isDirectory() : stat.isFile() && stat.nlink === 1n)
  // Two writes within a filesystem clock tick can share ctime even when mtime
  // is restored. Hash recent or future-dated files again on the next checkout.
  if (stat.ctimeNs <= 0n || stat.ctimeNs >= stableBefore) return
  return [stat.dev, stat.ino, stat.size, stat.mtimeNs, stat.mode, stat.ctimeNs].join("/")
}

// The interpreter only runs from the snapshot. Validate the source
// inventory, then authenticate the actual private copy before first use.
export async function verify(
  root: string,
  files: Catalog,
  base = false,
  mode: "full" | "snapshot" = "full",
  stamps?: Map<string, string>,
  pack: "B" | "C" = base ? "B" : "C",
  index?: DirectoryIndex
) {
  const names = await inventory(root, files, base, pack, index)
  if (mode === "snapshot") return
  const stableBefore = BigInt(Date.now() - 1000) * 1_000_000n
  await parallelFiles(names, async (name, buffer) => {
    const path = join(root, name)
    const stamp = stamps && (await fingerprint(path, stableBefore))
    if (stamp && stamps?.get(path) === stamp) return
    stamps?.delete(path)
    const hash = createHash("sha256")
    await chunks(path, buffer(), (chunk) => {
      hash.update(chunk)
    })
    check(hash.digest("hex") === files[name])
    if (stamp) stamps?.set(path, stamp)
  }).catch((error) => {
    throw runtimeFailure("integrity", error, pack)
  })
}

// Only use fresh files (never links) and recheck the resulting tree. A change to
// the install location during copy fails verification or leaves the copy intact.
async function prepareSnapshot(runtime: Runtime, signal: AbortSignal) {
  signal.throwIfAborted()
  const catalog = catalogs.get(runtime)
  check(catalog)
  // On a cache hit only the sealed tree enters the interpreter search path.
  // Check the installed inventory whenever we actually need to copy from it.
  if (catalog.deferred) {
    await inventory(runtime.root, catalog.files, true)
    if (runtime.extra) {
      check(catalog.extra)
      await inventory(runtime.extra, catalog.extra, false)
    }
    signal.throwIfAborted()
  }
  const windows =
    process.platform === "win32"
      ? await (await import("./windows")).createWindowsSnapshotDirectory(!!runtime.extra)
      : undefined
  const dir = windows?.dir ?? (await mkdtemp(join(await realpath(tmpdir()), "cmb-runtime-")))
  const directories = new Set<string>()
  async function copy(root: string, target: string, files: Catalog) {
    await parallelFiles(Object.keys(files), async (name, buffer) => {
      signal.throwIfAborted()
      const from = join(root, name)
      const to = join(target, name)
      const source = await lstat(from)
      check(source.isFile())
      if (!directories.has(dirname(to))) {
        await mkdir(dirname(to), { recursive: true, mode: 0o700 })
        for (let path = dirname(to); path !== dir; path = dirname(path)) directories.add(path)
      }
      const out = await open(to, "wx", 0o600)
      try {
        await chunks(
          from,
          buffer(),
          (bytes) => {
            signal.throwIfAborted()
            return out.writeFile(bytes)
          },
          source.size
        )
      } finally {
        await out.close()
      }
      const executable = from === runtime.python ||
        (process.platform === "linux" && root === runtime.root && name === bwrap)
      await chmod(to, executable ? 0o500 : 0o400)
    })
  }
  const stamps = new Map<string, string>()
  async function dispose() {
    if (process.platform !== "win32") for (const path of directories) await chmod(path, 0o700)
    await rm(dir, { recursive: true, force: true, maxRetries: 3 })
  }
  try {
    if (process.platform !== "win32") await chmod(dir, 0o700)
    const root = join(dir, "B")
    const extra = runtime.extra ? join(dir, "C") : undefined
    // The host runs the pinned launcher in place. Keep it out of the interpreter tree.
    const files = { ...catalog.files }
    if (windows) delete files["file-sandbox/sandbox.exe"]
    await copy(runtime.root, root, files)
    if (runtime.extra && extra) {
      check(catalog.extra)
      await copy(runtime.extra, extra, catalog.extra)
    }
    if (process.platform !== "win32") for (const path of directories) await chmod(path, 0o500)
    signal.throwIfAborted()
    const sealed = Object.freeze({
      root,
      extra,
      python: join(root, relative(runtime.root, runtime.python)),
      readSid: windows?.readSid,
      generation: runtime.generation
    })
    const baseIndex: DirectoryIndex = { names: [], stamps: new Map() }
    const extraIndex: DirectoryIndex = { names: [], stamps: new Map() }
    const authenticate = async () => {
      await verify(root, files, false, "full", stamps, "B", baseIndex)
      if (extra && catalog.extra)
        await verify(extra, catalog.extra, false, "full", stamps, "C", extraIndex)
    }
    await authenticate()
    return { sealed, dispose, authenticate }
  } catch (error) {
    await dispose()
    throw error
  }
}

type Snapshot = Awaited<ReturnType<typeof prepareSnapshot>>

// One read-only tree per tier. Concurrent callers join preparation or the
// current integrity pass, never another job's execution or writable files.
class SharedSnapshot {
  users = 0
  readonly controller = new AbortController()
  snapshot?: Snapshot
  pending?: Promise<Snapshot>

  constructor(readonly runtime: Runtime) {}

  async authenticate() {
    try {
      if (this.snapshot) await this.snapshot.authenticate()
      else {
        this.snapshot = await prepareSnapshot(this.runtime, this.controller.signal).catch(
          (error) => {
            throw runtimeFailure("copy", error)
          }
        )
      }
      return this.snapshot
    } finally {
      this.pending = undefined
    }
  }

  async dispose() {
    this.controller.abort()
    await this.pending?.catch(() => {})
    await this.snapshot?.dispose()
  }
}

export class RuntimeCache {
  private entries = new Map<boolean, SharedSnapshot>()
  private closed = false

  async run<T>(
    runtime: Runtime,
    signal: AbortSignal,
    action: (sealed: Runtime) => Promise<T>,
    progress?: (step: string) => void
  ): Promise<T> {
    signal.throwIfAborted()
    check(!this.closed && catalogs.has(runtime))
    const key = !!runtime.extra
    const current = this.entries.get(key)
    const stale =
      current &&
      (current.runtime.generation !== runtime.generation || current.runtime.root !== runtime.root)
    if (stale) {
      this.entries.delete(key)
      // An active tree is retired by its last user. Never remove a running
      // interpreter, or let an old lease evict the new generation.
      if (!current.users) {
        await current.dispose()
        return this.run(runtime, signal, action, progress)
      }
    }
    const entry = this.entries.get(key) ?? new SharedSnapshot(runtime)
    this.entries.set(key, entry)
    entry.users++
    const retire = () => {
      if (this.entries.get(key) === entry) this.entries.delete(key)
    }
    // Native sandbox tests also run on Node 20, before Promise.withResolvers.
    let cancel!: () => void
    const cancelled = new Promise<never>((_, reject) => {
      cancel = () => reject(signal.reason)
    })
    signal.addEventListener("abort", cancel, { once: true })
    try {
      progress?.(
        entry.pending ? "等待共享环境就绪" : entry.snapshot ? "复用并检查内置环境" : "准备内置环境"
      )
      entry.pending ??= entry.authenticate().catch((error) => {
        retire()
        throw error
      })
      const snapshot = await Promise.race([entry.pending, cancelled])
      signal.throwIfAborted()
      check(!this.closed)
      return await action(snapshot.sealed)
    } catch (error) {
      // A clean cancellation leaves the shared tree usable. A host failure
      // (including failed job cleanup) retires it even if cancellation raced.
      if (!signal.aborted || error instanceof RuntimeFailure) retire()
      throw error
    } finally {
      signal.removeEventListener("abort", cancel)
      if (--entry.users === 0) {
        // Cancel preparation only if no one else is waiting for it.
        if (entry.pending) retire()
        if (this.entries.get(key) !== entry) await entry.dispose()
      }
    }
  }

  async dispose() {
    this.closed = true
    const entries = [...this.entries.values()]
    this.entries.clear()
    for (const entry of entries) entry.controller.abort()
    await Promise.all(entries.filter((e) => !e.users).map((e) => e.dispose()))
  }
}
export const runtimeCache = new RuntimeCache()

// Unbound callers own a private cache. Disposing a chat must never close
// the application cache or affect another chat's in-flight job.
export class TurnSnapshots {
  private readonly cache: RuntimeCache
  private closed = false
  private busy = false

  constructor(private readonly shared?: RuntimeCache) {
    this.cache = shared ?? new RuntimeCache()
  }

  async run<T>(
    runtime: Runtime,
    signal: AbortSignal,
    action: (sealed: Runtime) => Promise<T>,
    progress?: (step: string) => void
  ) {
    check(!this.closed && !this.busy)
    this.busy = true
    try {
      return await this.cache.run(runtime, signal, action, progress)
    } finally {
      this.busy = false
    }
  }

  async dispose() {
    this.closed = true
    if (!this.shared) await this.cache.dispose()
  }
}

export async function withRuntimeSnapshot<T>(
  runtime: Runtime,
  signal: AbortSignal,
  action: (sealed: Runtime) => Promise<T>
) {
  const snapshots = new TurnSnapshots()
  try {
    return await snapshots.run(runtime, signal, action)
  } finally {
    await snapshots.dispose()
  }
}
