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

// The direct runner never executes installed files. Validate the source
// inventory, then hash the actual private copy before every launch.
export async function verify(
  root: string,
  files: Catalog,
  base = false,
  mode: "full" | "snapshot" = "full"
) {
  const names = await inventory(root, files, base)
  if (mode === "snapshot") return
  // Bound open handles and drain each batch before deleting a failed stage.
  const buffers = buffersForBatch()
  for (let start = 0; start < names.length; start += buffers.length) {
    const results = await Promise.allSettled(
      names.slice(start, start + buffers.length).map(async (name, i) => {
        const hash = createHash("sha256")
        await chunks(join(root, name), buffers[i], (chunk) => {
          hash.update(chunk)
        })
        check(hash.digest("hex") === files[name])
      })
    )
    check(results.every((result) => result.status === "fulfilled"))
  }
}

// Only use fresh files (never links) and recheck the resulting tree. A change to
// the install location during copy fails verification or leaves the copy intact.
async function prepareSnapshot(runtime: Runtime, signal: AbortSignal) {
  signal.throwIfAborted()
  const catalog = catalogs.get(runtime)
  check(catalog)
  const dir =
    process.platform === "win32"
      ? await (await import("./windows")).createWindowsSnapshotDirectory()
      : await mkdtemp(join(await realpath(tmpdir()), "cmb-runtime-"))
  const directories = new Set<string>()
  async function copy(root: string, target: string, files: Catalog) {
    const names = Object.keys(files)
    const buffers = buffersForBatch()
    for (let i = 0; i < names.length; i += buffers.length) {
      signal.throwIfAborted()
      const batch = await Promise.allSettled(
        names.slice(i, i + buffers.length).map(async (name, index) => {
          const from = join(root, name)
          const to = join(target, name)
          check((await lstat(from)).isFile())
          if (!directories.has(dirname(to))) {
            await mkdir(dirname(to), { recursive: true, mode: 0o700 })
            for (let path = dirname(to); path !== dir; path = dirname(path)) directories.add(path)
          }
          const out = await open(to, "wx", 0o600)
          try {
            await chunks(from, buffers[index], (bytes) => {
              signal.throwIfAborted()
              return out.writeFile(bytes)
            })
          } finally {
            await out.close()
          }
          await chmod(to, from === runtime.python ? 0o500 : 0o400)
        })
      )
      signal.throwIfAborted()
      check(batch.every((item) => item.status === "fulfilled"))
    }
    await verify(target, files)
  }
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
      generation: runtime.generation
    })
    return { sealed, dispose }
  } catch (error) {
    await dispose()
    throw error
  }
}

// Bound to one physical turn. Only the read-only interpreter tree is shared.
// Files, writable scratch, Python processes and sandbox identities are per launch.
export class TurnSnapshots {
  private cached?: Awaited<ReturnType<typeof prepareSnapshot>>
  private closed = false
  private busy = false
  async run<T>(runtime: Runtime, signal: AbortSignal, action: (sealed: Runtime) => Promise<T>) {
    signal.throwIfAborted()
    const catalog = catalogs.get(runtime)
    check(catalog && !this.closed && !this.busy)
    this.busy = true
    try {
      if (this.cached?.sealed.generation !== runtime.generation) {
        await this.drop()
        this.cached = await prepareSnapshot(runtime, signal)
      } else {
        const { root, extra } = this.cached.sealed
        await verify(root, catalog.files)
        check(!!extra === !!catalog.extra)
        if (extra && catalog.extra) await verify(extra, catalog.extra)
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
  async dispose() {
    this.closed = true
    if (!this.busy) await this.drop()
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
