import { createHash } from "node:crypto"
import { chmod, lstat, mkdir, mkdtemp, open, realpath, readdir, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { dirname, join, relative } from "node:path"

type Catalog = Record<string, string>
type Runtime = { generation: string; root: string; python: string; extra?: string }
const catalogs = new WeakMap<Runtime, { files: Catalog; extra?: Catalog }>()

export function bindRuntime<T extends Runtime>(runtime: T, files: Catalog, extra?: Catalog): T {
  catalogs.set(runtime, { files, extra })
  return Object.freeze(runtime)
}

function check(ok: unknown): asserts ok {
  if (!ok) throw new Error("Invalid file runtime")
}

// Reuse bounded buffers across the thousands of small files. Copy bytes only:
// platform copy helpers can propagate ACLs or alternate streams from the source.
const buffersForBatch = () => Array.from({ length: 12 }, () => Buffer.allocUnsafe(64 * 1024))
async function chunks(
  path: string,
  buffer: Buffer,
  consume: (bytes: Buffer) => void | Promise<void>
) {
  const fd = await open(path, "r")
  try {
    while (true) {
      const { bytesRead } = await fd.read(buffer)
      if (!bytesRead) break
      await consume(buffer.subarray(0, bytesRead))
    }
  } finally {
    await fd.close()
  }
}

// Enumerate actual files too: an unlisted module or DLL must never enter the search path.
async function inventory(root: string, files: Catalog, base: boolean) {
  check((await lstat(root)).isDirectory())
  const names: string[] = []
  async function walk(prefix: string) {
    const entries = await readdir(join(root, prefix), { withFileTypes: true })
    for (const entry of entries) {
      const name = prefix + entry.name
      if (base && name === "extra") continue
      if (entry.isDirectory()) {
        await walk(name + "/")
        continue
      }
      check(entry.isFile())
      if (base && (name === "manifest.json" || name === "manifest.sig")) continue
      check(Object.hasOwn(files, name))
      names.push(name)
    }
  }
  await walk("")
  check(names.length === Object.keys(files).length)
  return names
}

// No batch barriers: a large DLL should not stall the remaining workers.
async function parallelFiles(
  names: string[],
  visit: (name: string, buffer: Buffer) => Promise<void>
) {
  let next = 0
  const workers = buffersForBatch().map(async (buffer) => {
    try {
      while (next < names.length) await visit(names[next++], buffer)
    } catch (error) {
      next = names.length
      throw error
    }
  })
  const results = await Promise.allSettled(workers)
  check(results.every((item) => item.status === "fulfilled"))
}

async function fingerprint(path: string) {
  const stat = await lstat(path, { bigint: true })
  check(stat.isFile() && stat.nlink === 1n)
  return [stat.dev, stat.ino, stat.size, stat.mtimeNs, stat.mode, stat.ctimeNs].join("/")
}

// The direct runner never executes installed files. Validate the source
// inventory, then authenticate the actual private copy before first use.
export async function verify(
  root: string,
  files: Catalog,
  base = false,
  mode: "full" | "snapshot" = "full",
  stamps?: Map<string, string>
) {
  const names = await inventory(root, files, base)
  if (mode === "snapshot") return
  await parallelFiles(names, async (name, buffer) => {
    const path = join(root, name)
    if (stamps) {
      const stamp = await fingerprint(path)
      if (stamps.get(path) === stamp) return
      stamps.set(path, stamp)
    }
    const hash = createHash("sha256")
    await chunks(path, buffer, (chunk) => {
      hash.update(chunk)
    })
    check(hash.digest("hex") === files[name])
  })
}

// Only use fresh files (never links) and recheck the resulting tree. A change to
// the install location during copy fails verification or leaves the copy intact.
async function prepareSnapshot(runtime: Runtime, signal: AbortSignal) {
  signal.throwIfAborted()
  const catalog = catalogs.get(runtime)
  check(catalog)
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
      check((await lstat(from)).isFile())
      if (!directories.has(dirname(to))) {
        await mkdir(dirname(to), { recursive: true, mode: 0o700 })
        for (let path = dirname(to); path !== dir; path = dirname(path)) directories.add(path)
      }
      const out = await open(to, "wx", 0o600)
      try {
        await chunks(from, buffer, (bytes) => {
          signal.throwIfAborted()
          return out.writeFile(bytes)
        })
      } finally {
        await out.close()
      }
      await chmod(to, from === runtime.python ? 0o500 : 0o400)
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
    await copy(runtime.root, root, catalog.files)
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
    const authenticate = async () => {
      await verify(root, catalog.files, false, "full", stamps)
      if (extra && catalog.extra) await verify(extra, catalog.extra, false, "full", stamps)
    }
    await authenticate()
    return { sealed, dispose, authenticate, source: runtime.root }
  } catch (error) {
    await dispose()
    throw error
  }
}

type Snapshot = Awaited<ReturnType<typeof prepareSnapshot>>

// One idle B and one idle B+C per application. A checkout is exclusive:
// one job must not evict a tree still in use by another.
export class RuntimeCache {
  private idle = new Map<boolean, Snapshot>()
  private closed = false
  take(runtime: Runtime) {
    const key = !!runtime.extra
    const snapshot = this.idle.get(key)
    this.idle.delete(key)
    return snapshot
  }
  async release(snapshot: Snapshot) {
    const key = !!snapshot.sealed.extra
    if (this.closed || this.idle.has(key)) await snapshot.dispose()
    else this.idle.set(key, snapshot)
  }
  async dispose() {
    this.closed = true
    const snapshots = [...this.idle.values()]
    this.idle.clear()
    await Promise.all(snapshots.map((s) => s.dispose()))
  }
}
export const runtimeCache = new RuntimeCache()

// Only the read-only interpreter tree is shared.
// Files, writable scratch, Python processes and sandbox identities are per launch.
export class TurnSnapshots {
  constructor(private readonly cache?: RuntimeCache) {}
  private cached?: Snapshot
  private closed = false
  private busy = false
  async run<T>(runtime: Runtime, signal: AbortSignal, action: (sealed: Runtime) => Promise<T>) {
    signal.throwIfAborted()
    const catalog = catalogs.get(runtime)
    check(catalog && !this.closed && !this.busy)
    this.busy = true
    try {
      if (this.cached && !!this.cached.sealed.extra !== !!runtime.extra) await this.release()
      this.cached ??= this.cache?.take(runtime)
      if (
        this.cached?.sealed.generation !== runtime.generation ||
        this.cached.source !== runtime.root
      ) {
        await this.drop()
        this.cached = await prepareSnapshot(runtime, signal)
      } else {
        await this.cached.authenticate()
      }
      signal.throwIfAborted()
      check(!this.closed)
      return await action(this.cached.sealed)
    } catch (error) {
      await this.drop()
      throw error
    } finally {
      this.busy = false
      if (this.closed) await this.drop()
    }
  }
  private async drop() {
    const old = this.cached
    this.cached = undefined
    await old?.dispose()
  }
  private async release() {
    const old = this.cached
    this.cached = undefined
    if (old && this.cache) await this.cache.release(old)
    else await old?.dispose()
  }
  async dispose() {
    this.closed = true
    if (!this.busy) await this.release()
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
