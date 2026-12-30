import { createHash, createPublicKey, verify as verifySignature } from "node:crypto"
import { access, constants, readFile } from "node:fs/promises"
import { join } from "node:path"
import { runFileProgram } from "./runner"

import { runtimeFailure, RuntimeFailure } from "./failure"
import { linuxSandboxFiles } from "./platform"
import { bindRuntime, verify } from "./trust"
declare const __CMB_RUNTIME_SHA256__: string
declare const __CMB_RUNTIME_PUBLIC_KEY__: string
type Catalog = Record<string, string>
type Pack = { files: Catalog; modules: Catalog }
type Manifest = {
  schema: number
  abi: string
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

let validatedExtra: Pack | undefined
function validatePack(c: Pack, modules: Catalog) {
  if (validatedExtra === c) return
  check(Object.hasOwn(c.modules, "numpy"))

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
  Object.freeze(c.modules)
  Object.freeze(c.files)
  validatedExtra = c
}

async function signedManifest(root: string) {
  try {
    return await authenticateManifest(root)
  } catch (error) {
    throw runtimeFailure("manifest", error)
  }
}

async function authenticateManifest(root: string) {
  const raw = await readFile(join(root, "manifest.json"))
  const generation = digest(raw)
  const pin = typeof __CMB_RUNTIME_SHA256__ === "string" ? __CMB_RUNTIME_SHA256__ : ""
  if (pin || (process.versions.electron && !process.defaultApp)) check(pin === generation)
  const key = createPublicKey(__CMB_RUNTIME_PUBLIC_KEY__)
  check(key.asymmetricKeyType === "ed25519")
  check(verifySignature(null, raw, key, await readFile(join(root, "manifest.sig"))))
  return { raw, generation }
}

export async function signedGeneration(root: string, extra: boolean) {
  const { generation } = await signedManifest(root)
  return extra ? digest(generation + ":extra") : generation
}

// The digest and signature are checked on every access. Reuse only immutable
// metadata, never approval for an installed tree or an executable snapshot.
let parsed: { m: Manifest; generation: string } | undefined
async function catalog(root: string) {
  try {
    const { raw, generation } = await signedManifest(root)
    return parseCatalog(raw, generation)
  } catch (error) {
    throw runtimeFailure("manifest", error)
  }
}

function parseCatalog(raw: Buffer, generation: string) {
  if (parsed?.generation === generation) return parsed
  const m: Manifest = JSON.parse(raw.toString("utf8"))
  check(
    m.schema === 2 &&
      m.abi === "cp312" &&
      m.target === process.platform + "-" + process.arch &&
      typeof m.id === "string" &&
      m.id.length > 0
  )
  validateCatalog(m.files, true)
  validateCatalog(m.modules)
  check(typeof m.python === "string" && Object.hasOwn(m.files, m.python))
  if (process.platform === "linux" && linuxSandboxFiles.some(file => !Object.hasOwn(m.files, file)))
    throw new RuntimeFailure("launcher", undefined, "B")
  Object.freeze(m.files)
  Object.freeze(m.modules)
  if (m.c) Object.freeze(m.c)
  parsed = { m: Object.freeze(m), generation }
  return parsed
}

// Plugin children (including long-lived MCP servers) use the installed tree,
// never a file task's disposable sandbox snapshot. Reuse unchanged hashes.
function pluginInventory(key: string) {
  const index = () => ({ names: [] as string[], stamps: new Map<string, string>() })
  return { key, stamps: new Map<string, string>(), base: index(), extra: index() }
}
let pluginCheck: (ReturnType<typeof pluginInventory> & { pending?: Promise<void> }) | undefined

export async function pluginInterpreter(root: string) {
  check(root)
  const { m, generation } = await catalog(root)
  check(m.c)
  validatePack(m.c, m.modules)
  const names = process.platform === "win32" ? ["python.exe", "python3.exe"] : ["bin/python", "bin/python3"]
  check(names.every(name => Object.hasOwn(m.files, name)))
  const key = join(root, generation)
  if (pluginCheck?.key !== key) pluginCheck = pluginInventory(key)
  const entry = pluginCheck
  const extra = join(root, "extra")
  if (!entry.pending) {
    const pack = m.c
    entry.pending = verify(root, m.files, true, "full", entry.stamps, "B", entry.base)
      .then(() => verify(extra, pack.files, false, "full", entry.stamps, "C", entry.extra))
      .finally(() => { entry.pending = undefined })
  }
  await entry.pending
  // A POSIX shell skips a non-executable PATH candidate and can silently
  // launch the system Python even if all file hashes still match.
  if (process.platform !== "win32")
    await Promise.all([m.python, ...names].map(name => access(join(root, name), constants.X_OK)))
  return { python: join(root, m.python), vendor: join(root, "vendor"), extra }
}

// Advertise signed module names without reading attachment bytes, probing
// Python or copying a runtime. Launch still validates the executable tree.
export async function moduleGuide(root: string) {
  const { m } = await catalog(root)
  const base = "可直接导入标准库及 " + Object.keys(m.modules).join("、") + "。"
  if (!m.c) return base
  try {
    validatePack(m.c, m.modules)
    return (
      base + "使用 " + Object.keys(m.c.modules).join("、") + " 时传 enhanced=true。"
    )
  } catch {
    return base
  }
}

async function readBase(root: string, mode: "full" | "snapshot" | "launch") {
  const { m, generation } = await catalog(root)
  if (mode !== "launch") await verify(root, m.files, true, mode)
  return {
    generation,
    root,
    python: join(root, m.python),
    modules: m.modules,
    files: m.files,
    c: m.c
  }
}

type Runtime = {
  generation: string
  root: string
  python: string
  extra?: string
  modules: Catalog
  available: Catalog
}
export async function resolveRuntime(
  root: string,
  enable = false,
  failed?: string,
  mode: "full" | "snapshot" | "inventory" | "launch" = "full"
): Promise<Runtime> {
  const deferred = mode === "launch"
  const { c, files, ...base } = await readBase(root, mode === "inventory" ? "snapshot" : mode)
  if (c && (enable || mode === "full" || mode === "inventory") && failed !== base.generation) {
    try {
      validatePack(c, base.modules)
      const extra = join(root, "extra")
      if (!deferred) await verify(extra, c.files, false, mode === "full" ? "full" : "snapshot")
      if (enable)
        return bindRuntime(
          {
            ...base,
            generation: digest(base.generation + ":extra"),
            extra,
            modules: { ...base.modules, ...c.modules },
            available: {}
          },
          files,
          c.files,
          deferred
        )
      return bindRuntime({ ...base, available: c.modules }, files)
    } catch (error) {
      if (deferred && enable) throw new RuntimeFailure("manifest", undefined, "C")
      // A damaged optional tree never enters B's execution snapshot.
    }
  }
  return bindRuntime({ ...base, available: {} }, files, undefined, deferred)
}

// Only successful ABI probes may be shared across manual file tasks. The signed generation is checked at every model
// boundary. Concurrent launches share a verified, read-only snapshot and
// keep their sandbox identities, input and output directories separate.
export function createRuntimeDiscovery(
  root: string,
  signal: AbortSignal,
  run = runFileProgram,
  probes?: Map<boolean, string>
) {
  let checked: string | undefined
  let active: Runtime | undefined
  let enabled: string | undefined
  let failed: string | undefined
  async function resolve(extra: boolean) {
    const prior = probes?.get(extra)
    const warm = prior && prior === join(root, await signedGeneration(root, extra))
    return resolveRuntime(root, extra, failed, warm ? "inventory" : "full")
  }
  async function ensureProbe(runtime: Runtime) {
    const key = join(root, runtime.generation)
    if (probes?.get(!!runtime.extra) !== key) {
      await probeRuntime(runtime, signal, run)
      signal.throwIfAborted()
      if (probes) {
        check((await signedGeneration(root, !!runtime.extra)) === runtime.generation)
        signal.throwIfAborted()
        probes.set(!!runtime.extra, key)
      }
    }
  }
  async function discover(): Promise<Runtime> {
    signal.throwIfAborted()
    active = undefined
    const runtime = await resolve(!!enabled)
    signal.throwIfAborted()
    if (runtime.extra && (!enabled || runtime.generation !== digest(enabled + ":extra"))) {
      enabled = undefined
      return discover()
    }
    if (!runtime.extra) enabled = undefined
    if (runtime.generation !== checked) {
      await ensureProbe(runtime)
      signal.throwIfAborted()
      checked = runtime.generation
    }
    active = runtime
    return runtime
  }
  async function current(): Promise<Runtime> {
    signal.throwIfAborted()
    if (active) {
      const { generation } = await signedManifest(root)
      signal.throwIfAborted()
      if (active && (enabled ?? active.generation) === generation) return active
    }
    return discover()
  }
  async function enable(generation: string) {
    signal.throwIfAborted()
    active = undefined
    check(generation !== failed)
    const runtime = await resolve(true)
    check(runtime.extra && runtime.generation === digest(generation + ":extra"))
    signal.throwIfAborted()
    try {
      await ensureProbe(runtime)
      signal.throwIfAborted()
      check(
        (await resolveRuntime(root, true, undefined, "snapshot")).generation === runtime.generation
      )
      signal.throwIfAborted()
      active = runtime
      enabled = generation
      checked = runtime.generation
    } catch (error) {
      failed = generation
      enabled = undefined
      throw error
    }
  }
  return { discover, current, enable }
}

async function probeRuntime(runtime: Runtime, signal: AbortSignal, run: typeof runFileProgram) {
  const source = [
    "import importlib, filekit, sys, sysconfig",
    "if sys.implementation.cache_tag != 'cpython-312' or sysconfig.get_config_var('Py_DEBUG') or sys.maxsize < 2**32: raise RuntimeError('ABI')",
    "for name in " +
      JSON.stringify(Object.keys(runtime.modules)) +
      ": importlib.import_module(name)",
    runtime.extra
      ? "import numpy\nfilekit.report({'ok': int(numpy.sum([1,2])) == 3})"
      : "filekit.report({'ok': True})"
  ].join("\n")
  const result = await run(runtime, { source, inputs: [], outputs: [] }, signal)
  check((result.report as { ok?: unknown })?.ok === true)
}
