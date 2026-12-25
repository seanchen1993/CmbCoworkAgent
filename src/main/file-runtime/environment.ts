import { createHash } from "node:crypto"
import { createReadStream, createWriteStream } from "node:fs"
import { chmod, lstat, mkdir, mkdtemp, readFile, readdir, rename, rm } from "node:fs/promises"
import { dirname, join, resolve } from "node:path"
import { pipeline } from "node:stream/promises"
import { Transform } from "node:stream"
import JSZip from "jszip"
import { runFileProgram } from "./runner"

declare const __CMB_RUNTIME_SHA256__: string
type Catalog = Record<string, string>
type Pack = { url: string; sha256: string; files: Catalog; modules: Catalog }
type Manifest = {
  schema: number
  id: string
  target: string
  python: string
  files: Catalog
  modules: Catalog
  c?: Pack
}
const digest = (data: Buffer | string) => createHash("sha256").update(data).digest("hex")
const sha = /^[a-f0-9]{64}$/
const moduleName = /^[A-Za-z_]\w*(?:\.[A-Za-z_]\w*)*$/
const limit = 256 * 1024 * 1024

function check(ok: unknown): asserts ok {
  if (!ok) throw new Error("文件运行环境校验失败")
}

function validateCatalog(map: Catalog, files = false) {
  check(map && typeof map === "object" && !Array.isArray(map) && Object.keys(map).length)
  for (const [key, value] of Object.entries(map)) {
    check(typeof value === "string" && value.length > 0)
    if (!files) {
      check(moduleName.test(key) && key !== "__proto__" && value.length <= 128)
      continue
    }
    check(sha.test(value))
    for (const part of key.split("/")) {
      check(
        part &&
          !/[\\:*?"<>|\p{Cc}]|[. ]$/u.test(part) &&
          !/^(con|prn|aux|nul|com\d|lpt\d)(\.|$)/i.test(part)
      )
    }
  }
}

async function directory(path: string) {
  check((await lstat(path)).isDirectory())
}

// Enumerate actual files too: an unlisted module or DLL must never enter the search path.
async function verify(root: string, files: Catalog, base = false) {
  await directory(root)
  const names: string[] = []
  async function walk(prefix: string) {
    const entries = await readdir(join(root, prefix), { withFileTypes: true })
    for (const entry of entries) {
      const name = prefix + entry.name
      if (entry.isDirectory()) {
        await walk(name + "/")
        continue
      }
      check(entry.isFile())
      if (base && name === "manifest.json") continue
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

function validatePack(c: Pack, modules: Catalog) {
  const url = new URL(c.url)
  check(Object.hasOwn(c.modules, "numpy"))
  check(url.protocol === "https:" && !url.username && !url.password && sha.test(c.sha256))
  validateCatalog(c.modules)
  validateCatalog(c.files, true)
  const reserved = new Set([
    "filekit",
    "sitecustomize",
    "usercustomize",
    ...Object.keys(modules).map((k) => k.split(".")[0].toLowerCase())
  ])
  check(Object.keys(c.files).length <= 50000)
  for (const key of [...Object.keys(c.files), ...Object.keys(c.modules)]) {
    check(!reserved.has(key.split(/[/.]/)[0].toLowerCase()) && !/\.pth$/i.test(key))
  }
  return url.origin
}

async function readBase(root: string) {
  const raw = await readFile(join(root, "manifest.json"))
  const generation = digest(raw)
  const pin = typeof __CMB_RUNTIME_SHA256__ === "string" ? __CMB_RUNTIME_SHA256__ : ""
  if (pin || (process.versions.electron && !process.defaultApp)) check(pin === generation)
  const m: Manifest = JSON.parse(raw.toString("utf8"))
  check(
    m.schema === 1 &&
      m.target === process.platform + "-" + process.arch &&
      typeof m.id === "string" &&
      m.id.length > 0
  )
  validateCatalog(m.files, true)
  validateCatalog(m.modules)
  check(typeof m.python === "string" && Object.hasOwn(m.files, m.python))
  await verify(root, m.files, true)
  let cOrigin: string | undefined
  try {
    if (m.c) cOrigin = validatePack(m.c, m.modules)
  } catch {
    m.c = undefined
  }
  return { generation, root, python: join(root, m.python), modules: m.modules, cOrigin, c: m.c }
}

type Runtime = {
  generation: string
  root: string
  python: string
  extra?: string
  cOrigin?: string
  modules: Catalog
  available: Catalog
}
export async function resolveRuntime(
  root: string,
  store: string,
  baseOnly = false
): Promise<Runtime> {
  const { c, ...base } = await readBase(root)
  if (baseOnly) return { ...base, cOrigin: undefined, available: {} }
  if (c) {
    const extra = join(store, base.generation)
    try {
      await directory(store)
      await verify(extra, c.files)
      return {
        ...base,
        generation: digest(base.generation + c.sha256),
        extra,
        modules: { ...base.modules, ...c.modules },
        available: {}
      }
    } catch {
      // A missing, stale or damaged optional pack cannot disable B.
    }
  }
  return { ...base, extra: undefined, available: c?.modules ?? {} }
}

// Cache only the probe result. Re-verify disk contents even within the same session.
export function createRuntimeDiscovery(root: string, store: string, signal: AbortSignal) {
  let checked: string | undefined
  let baseOnly = false
  let pending: Promise<Runtime> | undefined
  async function discover(): Promise<Runtime> {
    signal.throwIfAborted()
    const runtime = await resolveRuntime(root, store, baseOnly)
    signal.throwIfAborted()
    if (checked === runtime.generation) return runtime
    checked = undefined
    try {
      await probeRuntime(runtime, signal)
    } catch (error) {
      signal.throwIfAborted()
      if (!runtime.extra) throw error
      // Only repeat the fixed, input-free probe. Never retry user code.
      baseOnly = true
      return discover()
    }
    signal.throwIfAborted()
    checked = runtime.generation
    return runtime
  }
  return () =>
    (pending ??= discover().finally(() => {
      pending = undefined
    }))
}

async function probeRuntime(runtime: Runtime, signal: AbortSignal) {
  const source = [
    "import importlib, filekit",
    "for name in " +
      JSON.stringify(Object.keys(runtime.modules)) +
      ": importlib.import_module(name)",
    runtime.extra
      ? "import numpy\nfilekit.report({'ok': int(numpy.sum([1,2])) == 3})"
      : "filekit.report({'ok': True})"
  ].join("\n")
  const result = await runFileProgram(runtime, { source, inputs: [], outputs: [] }, signal)
  check((result.report as { ok?: unknown })?.ok === true)
}

async function extract(c: Pack, stage: string, signal: AbortSignal) {
  const response = await fetch(c.url, { signal, redirect: "error", credentials: "omit" })
  check(response.ok && response.body)
  const reader = response.body.getReader()
  const chunks: Buffer[] = []
  let size = 0
  try {
    for (;;) {
      const { done, value } = await reader.read()
      if (done) break
      size += value.length
      check(size <= limit)
      chunks.push(Buffer.from(value.buffer, value.byteOffset, value.byteLength))
    }
  } finally {
    await reader.cancel()
  }
  const bytes = Buffer.concat(chunks)
  check(digest(bytes) === c.sha256)
  const zip = await JSZip.loadAsync(bytes)
  let expanded = 0
  for (const entry of Object.values(zip.files)) {
    signal.throwIfAborted()
    const type = Number(entry.unixPermissions) & 0o170000
    check(!type || type === (entry.dir ? 0o040000 : 0o100000))
    if (entry.dir) continue
    check(entry.name === entry.unsafeOriginalName && Object.hasOwn(c.files, entry.name))
    const dest = join(stage, entry.name)
    await mkdir(dirname(dest), { recursive: true })
    await pipeline(
      entry.nodeStream(),
      new Transform({
        transform(chunk, _encoding, callback) {
          expanded += chunk.length
          if (expanded > 4 * limit) callback(new Error("增强包过大"))
          else callback(null, chunk)
        }
      }),
      createWriteStream(dest, { flags: "wx" }),
      { signal }
    )
    await chmod(dest, 0o444)
  }
  await verify(stage, c.files)
}

async function install(
  root: string,
  store: string,
  generation: string,
  signal: AbortSignal,
  checkAccess: () => void
) {
  signal.throwIfAborted()
  const { c, ...base } = await readBase(root)
  check(c && generation === base.generation)
  signal.throwIfAborted()
  await mkdir(store, { recursive: true, mode: 0o700 })
  await directory(store)
  const dest = join(store, generation)
  try {
    await verify(dest, c.files)
    return
  } catch {
    // Repair only the current generation after a successful staged probe.
  }
  const stage = await mkdtemp(join(store, ".stage-"))
  try {
    await extract(c, stage, signal)
    await probeRuntime(
      { ...base, extra: stage, modules: { ...base.modules, ...c.modules }, available: {} },
      signal
    )
    check((await readBase(root)).generation === generation)
    await verify(stage, c.files)
    signal.throwIfAborted()
    checkAccess()
    await rm(dest, { recursive: true, force: true })
    checkAccess()
    signal.throwIfAborted()
    await rename(stage, dest)
    try {
      checkAccess()
      signal.throwIfAborted()
    } catch (error) {
      await rm(dest, { recursive: true, force: true })
      throw error
    }
  } catch (error) {
    await rm(stage, { recursive: true, force: true })
    throw error
  }
}

type Job = {
  root: string
  generation: string
  controller: AbortController
  users: Set<() => void>
  done: Promise<void>
}
const jobs = new Map<string, Job>()
const removals = new Map<string, Promise<void>>()

export async function installRuntimePack(
  root: string,
  store: string,
  generation: string,
  signal: AbortSignal,
  checkAccess?: () => void
): Promise<void> {
  signal.throwIfAborted()
  checkAccess?.()
  const key = resolve(store)
  check(!removals.has(key))
  let current = jobs.get(key)
  if (!current) {
    const controller = new AbortController()
    const shared = AbortSignal.any([controller.signal, AbortSignal.timeout(300000)])
    const users = new Set<() => void>()
    const done = install(root, key, generation, shared, () => {
      for (const guard of users) guard()
    }).finally(() => {
      jobs.delete(key)
    })
    current = { root, generation, controller, users, done }
    jobs.set(key, current)
  }
  const job = current
  check(job.generation === generation && job.root === root && !job.controller.signal.aborted)
  const guard = () => checkAccess?.()
  job.users.add(guard)
  await new Promise<void>((accept, reject) => {
    const abort = () => {
      job.users.delete(guard)
      if (job.users.size === 0) job.controller.abort()
      else reject(signal.reason)
    }
    signal.addEventListener("abort", abort, { once: true })
    job.done
      .then(() => (signal.aborted ? reject(signal.reason) : accept()), reject)
      .finally(() => signal.removeEventListener("abort", abort))
  })
}

export async function uninstallRuntimePack(_root: string, store: string): Promise<void> {
  const key = resolve(store)
  const removing = removals.get(key)
  if (removing) return removing
  const job = jobs.get(key)
  const cleanup = async () => {
    job?.controller.abort()
    await job?.done.catch(() => undefined)
    try {
      await directory(key)
      for (const name of await readdir(key)) {
        if (sha.test(name) || /^\.stage-[a-zA-Z0-9]{6}$/.test(name)) {
          await rm(join(key, name), { recursive: true, force: true })
        }
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error
    }
  }
  const done = cleanup().finally(() => {
    removals.delete(key)
  })
  removals.set(key, done)
  return done
}
