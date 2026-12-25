import { createHash } from "node:crypto"
import { createReadStream, createWriteStream } from "node:fs"
import { chmod, lstat, mkdir, mkdtemp, realpath, readdir, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { dirname, join, relative } from "node:path"
import { pipeline } from "node:stream/promises"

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

// Enumerate actual files too: an unlisted module or DLL must never enter the search path.
export async function verify(root: string, files: Catalog, base = false) {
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
  // Bound open handles and drain each batch before deleting a failed stage.
  for (let start = 0; start < names.length; start += 12) {
    const results = await Promise.allSettled(
      names.slice(start, start + 12).map(async (name) => {
        const hash = createHash("sha256")
        for await (const chunk of createReadStream(join(root, name))) hash.update(chunk)
        check(hash.digest("hex") === files[name])
      })
    )
    check(results.every((result) => result.status === "fulfilled"))
  }
}

// Only use fresh files (never links) and recheck the resulting tree. A change to
// the install location during copy fails verification or leaves the copy intact.
export async function withRuntimeSnapshot<T>(
  runtime: Runtime,
  signal: AbortSignal,
  action: (sealed: Runtime) => Promise<T>
): Promise<T> {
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
    for (let i = 0; i < names.length; i += 12) {
      signal.throwIfAborted()
      const batch = await Promise.allSettled(
        names.slice(i, i + 12).map(async (name) => {
          const from = join(root, name)
          const to = join(target, name)
          check((await lstat(from)).isFile())
          if (!directories.has(dirname(to))) {
            await mkdir(dirname(to), { recursive: true, mode: 0o700 })
            for (let path = dirname(to); path !== dir; path = dirname(path)) directories.add(path)
          }
          await pipeline(
            createReadStream(from),
            createWriteStream(to, { flags: "wx", mode: 0o600 }),
            { signal }
          )
          await chmod(to, from === runtime.python ? 0o500 : 0o400)
        })
      )
      signal.throwIfAborted()
      check(batch.every((item) => item.status === "fulfilled"))
    }
    await verify(target, files)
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
    return await action({
      root,
      extra,
      python: join(root, relative(runtime.root, runtime.python)),
      generation: runtime.generation
    })
  } finally {
    if (process.platform !== "win32") for (const path of directories) await chmod(path, 0o700)
    await rm(dir, { recursive: true, force: true, maxRetries: 3 })
  }
}
