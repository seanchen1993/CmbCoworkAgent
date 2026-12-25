import { createHash, createPublicKey, verify as verifySignature } from "node:crypto"
import { readFile } from "node:fs/promises"
import { join } from "node:path"
import { runFileProgram } from "./runner"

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

function validatePack(c: Pack, modules: Catalog) {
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
}

async function signedManifest(root: string) {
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

async function catalog(root: string) {
  const { raw, generation } = await signedManifest(root)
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
  return { m, generation }
}

// Advertise signed module names without reading attachment bytes, probing
// Python or copying a runtime. Launch still validates the executable tree.
export async function moduleGuide(root: string) {
  const { m } = await catalog(root)
  const base = "签名清单中的基础模块：" + Object.keys(m.modules).join("、") + "。"
  if (!m.c) return base
  try {
    validatePack(m.c, m.modules)
    return (
      base + "使用以下增强模块时传 enhanced=true：" + Object.keys(m.c.modules).join("、") + "。"
    )
  } catch {
    return base
  }
}

async function readBase(root: string, mode: "full" | "snapshot") {
  const { m, generation } = await catalog(root)
  await verify(root, m.files, true, mode)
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
  mode: "full" | "snapshot" = "full"
): Promise<Runtime> {
  const { c, files, ...base } = await readBase(root, mode)
  if (c && (enable || mode === "full") && failed !== base.generation) {
    try {
      validatePack(c, base.modules)
      const extra = join(root, "extra")
      await verify(extra, c.files, false, mode)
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
          c.files
        )
      return bindRuntime({ ...base, available: c.modules }, files)
    } catch {
      // A damaged optional tree never enters B's execution snapshot.
    }
  }
  return bindRuntime({ ...base, available: {} }, files)
}

// Cache only session metadata. The signed generation is checked at every model
// boundary. Execution always uses a turn-private snapshot, verified against
// the catalog before starting Python, including after a cache hit.
export function createRuntimeDiscovery(root: string, signal: AbortSignal, run = runFileProgram) {
  let checked: string | undefined
  let active: Runtime | undefined
  let enabled: string | undefined
  let failed: string | undefined
  async function discover(): Promise<Runtime> {
    signal.throwIfAborted()
    active = undefined
    const runtime = await resolveRuntime(root, !!enabled, failed)
    signal.throwIfAborted()
    if (runtime.extra && (!enabled || runtime.generation !== digest(enabled + ":extra"))) {
      enabled = undefined
      return discover()
    }
    if (!runtime.extra) enabled = undefined
    if (runtime.generation !== checked) {
      await probeRuntime(runtime, signal, run)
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
    const runtime = await resolveRuntime(root, true)
    check(runtime.extra && runtime.generation === digest(generation + ":extra"))
    signal.throwIfAborted()
    try {
      await probeRuntime(runtime, signal, run)
      signal.throwIfAborted()
      check((await resolveRuntime(root, true)).generation === runtime.generation)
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
