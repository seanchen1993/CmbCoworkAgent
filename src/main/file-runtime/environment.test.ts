import "./windows-fixture"
import { generateKeyPairSync, sign, createHash } from "node:crypto"
import { chmod, readFile, mkdir, mkdtemp, readdir, rm, stat, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import { afterEach, beforeEach, expect, it, vi } from "vitest"
import { createRuntimeDiscovery, resolveRuntime, moduleGuide, pluginInterpreter } from "./environment"

import { RuntimeCache, TurnSnapshots, verify, withRuntimeSnapshot } from "./trust"
import { RuntimeFailure } from "./failure"
import { compatibleRuntime, installedRuntimeIntact } from "../updater/update-chain"
import { runDirect } from "./direct"
import { bwrap, linuxSandboxFiles } from "./platform"
const { privateKey, publicKey } = generateKeyPairSync("ed25519")
const probe = vi.hoisted(() => vi.fn())
vi.mock("./runner", async (load) => ({
  ...(await load<typeof import("./runner")>()),
  runFileProgram: probe
}))
const hash = (data: string | Buffer) => createHash("sha256").update(data).digest("hex")
let dir: string, root: string
const name = "numpy/__init__.py"
const helpers = process.platform === "linux" ? linuxSandboxFiles : []
function fixture() {
  return {
    schema: 2,
    abi: "cp312",
    id: "b",
    target: process.platform + "-" + process.arch,
    python: "python",
    files: { python: hash("exe"), ...Object.fromEntries(helpers.map(file => [file, hash(file)])) },
    modules: { docx: "1" },
    c: {
      modules: { numpy: "2" },
      files: { [name]: hash("numpy") }
    }
  }
}
const save = async (m: unknown) => {
  const raw = Buffer.from(JSON.stringify(m))
  await writeFile(join(root, "manifest.json"), raw)
  await writeFile(join(root, "manifest.sig"), sign(null, raw, privateKey))
}
it("validates plugin interpreters and rejects changed aliases or C even after reuse", async () => {
  const m = fixture()
  await expect(pluginInterpreter(root)).rejects.toThrow()
  const aliases = process.platform === "win32" ? ["python.exe", "python3.exe"] : ["bin/python", "bin/python3"]
  for (const file of aliases) {
    await mkdir(dirname(join(root, file)), { recursive: true })
    await writeFile(join(root, file), "exe")
    Object.assign(m.files, { [file]: hash("exe") })
  }
  await save(m)
  if (process.platform !== "win32") {
    for (const file of [m.python, ...aliases]) await chmod(join(root, file), 0o700)
  }
  const run = () => pluginInterpreter(root)
  const [first, second] = await Promise.all([run(), run()])
  expect(first).toEqual(second)
  expect(first).toEqual({ python: join(root, "python"), vendor: join(root, "vendor"), extra: join(root, "extra") })
  if (process.platform !== "win32") {
    await chmod(join(root, aliases[1]), 0o600)
    await expect(run()).rejects.toThrow()
    await chmod(join(root, aliases[1]), 0o700)
  }
  await writeFile(join(root, aliases[1]), "altered")
  await expect(run()).rejects.toThrow()
  await writeFile(join(root, aliases[1]), "exe")
  await expect(run()).resolves.toEqual(first)
  await writeFile(join(root, "extra", "numpy", "unexpected.py"), "unlisted")
  await expect(run()).rejects.toThrow()
  await rm(join(root, "extra", "numpy", "unexpected.py"))
  await expect(run()).resolves.toEqual(first)
  await writeFile(join(root, "extra", name), "altered")
  await expect(run()).rejects.toThrow()
})

const resolve = () => resolveRuntime(root)
const discovery = () => createRuntimeDiscovery(root, new AbortController().signal)
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "runtime-env-test-"))
  root = join(dir, "file-runtime")
  await mkdir(join(root, "extra", "numpy"), { recursive: true })
  await writeFile(join(root, "extra", name), "numpy")
  await writeFile(join(root, "python"), "exe")
  for (const file of helpers) {
    await mkdir(dirname(join(root, file)), { recursive: true })
    await writeFile(join(root, file), file)
  }
  vi.stubGlobal("__CMB_RUNTIME_PUBLIC_KEY__", publicKey.export({ type: "spki", format: "pem" }))
  probe.mockResolvedValue({ report: { ok: true } })
  await save(fixture())
})
afterEach(async () => {
  vi.unstubAllGlobals()
  vi.clearAllMocks()
  await rm(dir, { recursive: true, force: true })
})
it("includes the launcher in update compatibility and installed runtime checks", async () => {
  vi.stubGlobal("process", Object.assign(Object.create(process), { resourcesPath: dir }))
  const previous = hash(await readFile(join(root, "manifest.json")))
  const m = fixture()
  const launcher = "file-sandbox/sandbox.exe"
  await mkdir(join(root, "file-sandbox"), { recursive: true })
  await writeFile(join(root, launcher), "sandbox")
  await save({ ...m, files: { ...m.files, [launcher]: hash("sandbox") } })
  const current = hash(await readFile(join(root, "manifest.json")))
  vi.stubGlobal("__CMB_RUNTIME_SHA256__", current)
  expect(compatibleRuntime(previous, current)).toBe(false)
  expect(await installedRuntimeIntact()).toBe(true)
  if (process.platform === "win32") {
    await withRuntimeSnapshot(await resolve(), new AbortController().signal, async (s) => {
      expect(await readdir(s.root)).not.toContain("file-sandbox")
    })
  }
  await writeFile(join(root, launcher), "changed")
  expect(await installedRuntimeIntact()).toBe(false)
  await rm(join(root, launcher))
  expect(await installedRuntimeIntact()).toBe(false)
}, 30000)

it.runIf(process.platform === "linux")("requires a signed Linux launcher and authenticates its snapshot", async () => {
  const signal = new AbortController().signal
  await withRuntimeSnapshot(await resolve(), signal, async copy => {
    for (const name of linuxSandboxFiles) {
      const file = join(copy.root, name)
      expect((await stat(file)).mode & 0o7777).toBe(name === bwrap ? 0o500 : 0o400)
      expect(await readFile(file, "utf8")).toBe(name)
    }
  })
  const m = fixture()
  await save({ ...m, files: { python: m.files.python } })
  await expect(resolveRuntime(root, false, undefined, "launch")).rejects.toThrow("沙箱")
  await save(m)
  for (const name of linuxSandboxFiles) {
    await writeFile(join(root, name), "changed")
    await expect(resolve()).rejects.toThrow("完整性")
    await writeFile(join(root, name), name)
  }
})

it.runIf(process.platform === "linux")("stops repeated launch failures but permits script repair", async () => {
  const snapshots = new TurnSnapshots()
  const disableForTurn = vi.fn()
  const run = () => runDirect(root, {
    program: { title: "run", positions: [], source: "pass", enhanced: false },
    snapshots, progress: vi.fn(), report: vi.fn(), disableForTurn,
    budget: { count: 0, bytes: 0 }
  }, [], new AbortController().signal, vi.fn(), vi.fn())
  try {
    const { ProgramFailure } = await import("./runner")
    probe.mockRejectedValueOnce(new ProgramFailure("program_error"))
    expect(await run()).toContain("program_error")
    expect(disableForTurn).not.toHaveBeenCalled()
    probe.mockRejectedValueOnce(new RuntimeFailure("linuxNamespace"))
    expect(await run()).toContain("停止重试")
    expect(disableForTurn).toHaveBeenCalledOnce()
  } finally {
    await snapshots.dispose()
  }
})

it("pins B and rejects undeclared or modified code", async () => {
  vi.stubGlobal("__CMB_RUNTIME_SHA256__", "wrong")
  await expect(resolve()).rejects.toThrow()
  vi.stubGlobal("__CMB_RUNTIME_SHA256__", "")
  await writeFile(join(root, "python"), "other")
  await expect(resolve()).rejects.toThrow()
  await writeFile(join(root, "python"), "exe")
  await writeFile(join(root, "extra.py"), "")
  await expect(resolve()).rejects.toThrow()
})

it("loads local C only on request, checks generation, caches probes and falls back to B", async () => {
  const { discover, enable } = discovery()
  const b = await discover()
  expect(b.modules).toEqual({ docx: "1" })
  expect(b.available).toEqual({ numpy: "2" })
  expect(await discover()).toEqual(b)
  expect(probe).toHaveBeenCalledTimes(1)
  await expect(enable("wrong")).rejects.toThrow()
  await enable(b.generation)
  const c = await discover()
  expect(c.generation).not.toBe(b.generation)
  expect(c.modules).toEqual({ docx: "1", numpy: "2" })
  expect(probe).toHaveBeenCalledTimes(2)
  expect(probe.mock.lastCall?.[1].source).toContain("numpy.sum")
  await writeFile(join(c.extra!, "extra.py"), "")
  expect(await discover()).toEqual({ ...b, available: {} })
  expect(probe).toHaveBeenCalledTimes(3)
})
it.each(["missing", "modified", "shadow"])("isolates %s C", async (kind) => {
  if (kind === "missing") await rm(join(root, "extra"), { recursive: true })
  if (kind === "modified") await writeFile(join(root, "extra", name), "modified")
  if (kind === "shadow") {
    const m = fixture()
    await save({ ...m, c: { ...m.c, files: { "docx.py": hash("bad") } } })
  }
  const { discover, enable } = discovery()
  const b = await discover()
  expect(b.available).toEqual({})
  await expect(enable(b.generation)).rejects.toThrow()
  expect(probe).toHaveBeenCalledTimes(1)
})
it("quarantines failed optional probes for this session", async () => {
  const { discover, enable } = discovery()
  const b = await discover()
  probe.mockRejectedValueOnce(Error("ABI"))
  await expect(enable(b.generation)).rejects.toThrow()
  expect(await discover()).toEqual({ ...b, available: {} })
  expect(await discovery().discover()).toEqual(b)
})
it("never enables a generation changed during the fixed probe", async () => {
  const { discover, enable } = discovery()
  const b = await discover()
  probe.mockImplementationOnce(async () => {
    await save({ ...fixture(), id: "new" })
    return { report: { ok: true } }
  })
  await expect(enable(b.generation)).rejects.toThrow()
  expect((await discover()).extra).toBeUndefined()
})
it("respects cancellation during enable", async () => {
  const controller = new AbortController()
  const { discover, enable } = createRuntimeDiscovery(root, controller.signal)
  const b = await discover()
  probe.mockImplementationOnce(async () => {
    controller.abort()
    return { report: { ok: true } }
  })
  await expect(enable(b.generation)).rejects.toThrow()
  await expect(discover()).rejects.toThrow()
})
it("requires an independent signature even when the digest matches and rejects wrong ABI", async () => {
  const raw = JSON.stringify({ ...fixture(), id: "edited" })
  await writeFile(join(root, "manifest.json"), raw)
  vi.stubGlobal("__CMB_RUNTIME_SHA256__", hash(raw))
  await expect(resolve()).rejects.toThrow()
  vi.stubGlobal("__CMB_RUNTIME_SHA256__", "")
  await save({ ...fixture(), abi: "cp311" })
  await expect(resolve()).rejects.toThrow()
})
it("reuses validated metadata only while the signed generation matches", async () => {
  const launch = () => resolveRuntime(root, false, undefined, "launch")
  const a = await launch()
  expect((await launch()).modules).toBe(a.modules)
  expect(Object.isFrozen(a.modules)).toBe(true)
  await writeFile(join(root, "manifest.sig"), "PRIVATE")
  await expect(launch()).rejects.toThrow(/清单或签名/)
  await save({ ...fixture(), id: "replacement", modules: { csv: "1" } })
  expect((await launch()).modules).toEqual({ csv: "1" })
})

it("isolates execution from changes after verification and removes private copies", async () => {
  const runtime = await resolveRuntime(root, true)
  const signal = new AbortController().signal
  let sealed = ""
  await withRuntimeSnapshot(runtime, signal, async (copy) => {
    sealed = copy.root
    await writeFile(runtime.python, "tamper")
    await rm(join(root, "extra"), { recursive: true })
    expect(await readFile(copy.python, "utf8")).toBe("exe")
    expect(await readFile(join(copy.extra!, name), "utf8")).toBe("numpy")
  })
  await expect(readdir(sealed)).rejects.toMatchObject({ code: "ENOENT" })
  const run = vi.fn()
  await expect(withRuntimeSnapshot(runtime, signal, run)).rejects.toThrow()
  await expect(withRuntimeSnapshot({ ...runtime }, signal, run)).rejects.toThrow()
  expect(run).not.toHaveBeenCalled()
})

it("reuses only verified metadata, refreshes C, and rejects a changed manifest or revoked task", async () => {
  const controller = new AbortController()
  const { current, enable, discover } = createRuntimeDiscovery(root, controller.signal)
  const base = await discover()
  expect(await current()).toBe(base)
  await enable(base.generation)
  const extended = await current()
  expect(extended.extra).toBeTruthy()
  expect(await current()).toBe(extended)
  expect(probe).toHaveBeenCalledTimes(2)
  await writeFile(join(root, "manifest.sig"), "forged")
  await expect(current()).rejects.toThrow()
  await save({ ...fixture(), id: "next" })
  const next = await current()
  expect(next.extra).toBeUndefined()
  expect(next.generation).not.toBe(base.generation)
  controller.abort()
  await expect(current()).rejects.toThrow()
})

it("checks each executable snapshot even when the signed manifest is unchanged", async () => {
  const { discover, current } = discovery()
  const large = Buffer.alloc(137576, 13)
  large[132875] = 22
  await writeFile(join(root, "python"), large)
  await save({ ...fixture(), files: { ...fixture().files, python: hash(large) } })
  const runtime = await discover()
  const signal = new AbortController().signal
  await withRuntimeSnapshot(runtime, signal, async (copy) => {
    expect((await readFile(copy.python)).equals(large)).toBe(true)
  })
  await writeFile(join(root, "python"), "changed")
  const run = vi.fn()
  await expect(withRuntimeSnapshot(await current(), signal, run)).rejects.toThrow()
  expect(run).not.toHaveBeenCalled()
}, 30000)

it("reuses one verified snapshot within a turn, detects tampering and releases it", async () => {
  const snapshots = new TurnSnapshots()
  const signal = new AbortController().signal
  const runtime = await resolveRuntime(root, true)
  const first = await snapshots.run(runtime, signal, async (s) => s)
  try {
    const second = await snapshots.run(await resolveRuntime(root, true), signal, async (s) => s)
    expect(first.root).toBe(second.root)
    const { chmod } = await import("node:fs/promises")
    await chmod(first.python, 0o600)
    await writeFile(first.python, "changed")
    const action = vi.fn()
    await expect(snapshots.run(runtime, signal, action)).rejects.toThrow()
    expect(action).not.toHaveBeenCalled()
  } finally {
    await snapshots.dispose()
  }
  await expect(readdir(first.root)).rejects.toMatchObject({ code: "ENOENT" })
  await expect(snapshots.run(runtime, signal, async () => {})).rejects.toThrow()
})

it("checks the signed inventory and authenticates the copied bytes before launching", async () => {
  const run = vi.fn()
  const resolveForCopy = () => resolveRuntime(root, false, undefined, "snapshot")
  const signal = new AbortController().signal
  await rm(join(root, "extra"), { recursive: true })
  await withRuntimeSnapshot(await resolveForCopy(), signal, run)
  expect(run).toHaveBeenCalledOnce()
  await writeFile(join(root, "shadow.py"), "")
  await expect(resolveForCopy()).rejects.toThrow()
  await rm(join(root, "shadow.py"))
  await writeFile(join(root, "python"), "changed")
  await expect(withRuntimeSnapshot(await resolveForCopy(), signal, run)).rejects.toThrow()
  expect(run).toHaveBeenCalledOnce()
})

it("lists only modules from a valid signed catalog without probing Python", async () => {
  const m = fixture()
  await save({
    ...m,
    modules: { base_custom: "1" },
    c: { ...m.c, modules: { numpy: "2", extra_custom: "1" } }
  })
  const guide = await moduleGuide(root)
  expect(guide).toContain("base_custom")
  expect(guide).toContain("enhanced=true")
  expect(guide).toContain("extra_custom")
  expect(guide).not.toContain("docx")
  expect(probe).not.toHaveBeenCalled()
  await writeFile(join(root, "manifest.sig"), "bad")
  await expect(moduleGuide(root)).rejects.toThrow()
})

it("leases separate B and B+C trees across turns, evicts stale generations and drains on shutdown", async () => {
  const cache = new RuntimeCache()
  const signal = new AbortController().signal
  async function run(extra: boolean) {
    const turn = new TurnSnapshots(cache)
    try {
      return await turn.run(await resolveRuntime(root, extra), signal, async (s) => s.root)
    } finally {
      await turn.dispose()
    }
  }
  try {
    const base = await run(false)
    const enhanced = await run(true)
    expect(base).not.toBe(enhanced)
    expect(await run(false)).toBe(base)
    expect(await run(true)).toBe(enhanced)
    await save({ ...fixture(), id: "next" })
    const next = await run(false)
    expect(next).not.toBe(base)
    await expect(readdir(base)).rejects.toMatchObject({ code: "ENOENT" })
    await cache.dispose()
    for (const path of [next, enhanced])
      await expect(readdir(path)).rejects.toMatchObject({ code: "ENOENT" })
  } finally {
    await cache.dispose()
  }
}, 30000)

it("hashes fresh files again before caching a stable fingerprint", async () => {
  const { stat } = await import("node:fs/promises")
  const extra = join(root, "extra")
  const path = join(extra, name)
  const changed = Number((await stat(path, { bigint: true })).ctimeNs / 1_000_000n)
  const stamps = new Map<string, string>()
  const check = () => verify(extra, fixture().c.files, false, "full", stamps)
  const now = vi.spyOn(Date, "now").mockReturnValue(changed + 5)
  try {
    await check()
    expect(stamps.has(path)).toBe(false)
    now.mockReturnValue(changed + 2000)
    await check()
    expect(stamps.has(path)).toBe(true)
    now.mockReturnValue(changed)
    await check()
    expect(stamps.has(path)).toBe(false)
    await writeFile(path, "other")
    await expect(check()).rejects.toThrow("完整性")
    expect(stamps.has(path)).toBe(false)
  } finally {
    now.mockRestore()
  }
})

it("rejects modified idle snapshots including equal-size, timestamp-restored content and recovers", async () => {
  const cache = new RuntimeCache()
  const signal = new AbortController().signal
  const runtime = await resolveRuntime(root, true)
  const first = new TurnSnapshots(cache),
    next = new TurnSnapshots(cache)
  try {
    const copy = await first.run(runtime, signal, async (s) => s)
    const { chmod, stat, utimes } = await import("node:fs/promises")
    const file = join(copy.extra!, name)
    await chmod(file, 0o600)
    await utimes(file, 1700000000, 1700000000)
    await chmod(file, 0o400)
    await first.run(runtime, signal, async () => {})
    await first.dispose()
    const old = await stat(file, { bigint: true })
    await chmod(file, 0o600)
    await writeFile(file, "other")
    await utimes(file, 1700000000, 1700000000)
    expect((await stat(file, { bigint: true })).mtimeNs).toBe(old.mtimeNs)
    await chmod(file, 0o400)
    const action = vi.fn()
    await expect(next.run(runtime, signal, action)).rejects.toThrow()
    expect(action).not.toHaveBeenCalled()
    await next.run(runtime, signal, action)
    expect(action).toHaveBeenCalledOnce()
  } finally {
    await first.dispose()
    await next.dispose()
    await cache.dispose()
  }
}, 30000)

it("shares one cold preparation and one warm check but not the caller's cancellation", async () => {
  const cache = new RuntimeCache()
  const runtime = await resolveRuntime(root, true, undefined, "launch")
  const aborted = new AbortController()
  const live = new AbortController().signal
  const first = new TurnSnapshots(cache)
  const second = new TurnSnapshots(cache)
  const step = vi.fn()
  const skipped = vi.fn()
  const getRoot = async (s: { root: string }) => s.root
  try {
    const cancelled = first.run(runtime, aborted.signal, skipped, step)
    const next = second.run(runtime, live, getRoot, step)
    aborted.abort()
    await expect(cancelled).rejects.toMatchObject({ name: "AbortError" })
    const path = await next
    expect(skipped).not.toHaveBeenCalled()
    expect(await Promise.all([
      first.run(runtime, live, getRoot, step),
      second.run(runtime, live, getRoot, step)
    ])).toEqual([path, path])
    expect(step.mock.calls.flat()).toEqual([
      "准备内置环境", "等待共享环境就绪", "复用并检查内置环境", "等待共享环境就绪"
    ])
    await first.dispose()
    expect(await second.run(runtime, live, getRoot)).toBe(path)
  } finally {
    await second.dispose()
    await cache.dispose()
  }
}, 30000)

it("discards abandoned preparation and permits a fresh attempt", async () => {
  const cache = new RuntimeCache()
  const runtime = await resolveRuntime(root, false, undefined, "launch")
  const cancelled = new AbortController()
  const turn = new TurnSnapshots(cache)
  const step = vi.fn()
  const action = vi.fn()
  try {
    const pending = turn.run(runtime, cancelled.signal, action, step)
    cancelled.abort()
    await expect(pending).rejects.toMatchObject({ name: "AbortError" })
    expect(action).not.toHaveBeenCalled()
    await turn.run(runtime, new AbortController().signal, action, step)
    expect(action).toHaveBeenCalledOnce()
    expect(step.mock.calls.flat()).toEqual(["准备内置环境", "准备内置环境"])
  } finally {
    await cache.dispose()
  }
}, 30000)

it("retires on cleanup failure during cancellation without requiring Promise.withResolvers", async () => {
  const cache = new RuntimeCache()
  const runtime = await resolveRuntime(root)
  const controller = new AbortController()
  const turn = new TurnSnapshots(cache)
  const available = Object.getOwnPropertyDescriptor(Promise, "withResolvers")
  let path = ""
  try {
    Object.defineProperty(Promise, "withResolvers", { configurable: true, value: undefined })
    await expect(turn.run(runtime, controller.signal, async s => {
      path = s.root
      controller.abort()
      throw new RuntimeFailure("work")
    })).rejects.toBeInstanceOf(RuntimeFailure)
    expect(path).toBeTruthy()
    await expect(readdir(path)).rejects.toMatchObject({ code: "ENOENT" })
  } finally {
    if (available) Object.defineProperty(Promise, "withResolvers", available)
    else Reflect.deleteProperty(Promise, "withResolvers")
    await cache.dispose()
  }
}, 30000)

it("keeps active readers alive across failed leases, generation changes and shutdown", async () => {
  const cache = new RuntimeCache()
  const signal = new AbortController().signal
  const first = new TurnSnapshots(cache)
  const second = new TurnSnapshots(cache)
  try {
    for (const change of ["failure", "generation", "shutdown"]) {
      const runtime = await resolveRuntime(root)
      let replacement: string | undefined
      const old = await first.run(runtime, signal, async (s) => {
        expect(await second.run(runtime, signal, async other => other.root)).toBe(s.root)
        if (change === "failure") {
          await expect(second.run(runtime, signal, async () => {
            throw Error("failed job")
          })).rejects.toThrow("failed job")
        } else if (change === "generation") {
          await save({ ...fixture(), id: "next" })
        } else {
          await cache.dispose()
          await expect(second.run(runtime, signal, async () => {})).rejects.toThrow()
        }
        if (change !== "shutdown") {
          replacement = await second.run(await resolveRuntime(root), signal, async r => r.root)
          expect(replacement).not.toBe(s.root)
        }
        expect(await readFile(s.python, "utf8")).toBe("exe")
        return s.root
      })
      await expect(readdir(old)).rejects.toMatchObject({ code: "ENOENT" })
      if (replacement) {
        expect(await second.run(await resolveRuntime(root), signal, async r => r.root)).toBe(replacement)
      }
    }
  } finally {
    await cache.dispose()
  }
}, 30000)

it("reuses a stable inventory but detects nested additions and restored mtimes", async () => {
  const { stat, utimes } = await import("node:fs/promises")
  const extra = join(root, "extra")
  const folder = join(extra, "numpy")
  const stamps = new Map<string, string>()
  const index = { names: [] as string[], stamps: new Map<string, string>() }
  const run = () => verify(extra, fixture().c.files, false, "full", stamps, "C", index)
  const now = vi.spyOn(Date, "now").mockReturnValue(Date.now() + 5000)
  try {
    await run()
    const names = index.names
    await run()
    expect(index.names).toBe(names)
    const old = await stat(folder)
    await writeFile(join(folder, "unexpected.py"), "shadow")
    await utimes(folder, old.atime, old.mtime)
    await expect(run()).rejects.toThrow("目录结构异常")
  } finally {
    now.mockRestore()
  }
})

it("rejects a tampered tree for both concurrent callers and rebuilds on the next launch", async () => {
  const { chmod } = await import("node:fs/promises")
  const cache = new RuntimeCache()
  const runtime = await resolveRuntime(root)
  const signal = new AbortController().signal
  const action = vi.fn()
  const run = () => new TurnSnapshots(cache).run(runtime, signal, action)
  try {
    const file = await new TurnSnapshots(cache).run(runtime, signal, async s => s.python)
    await chmod(file, 0o600)
    await writeFile(file, "bad")
    const errors = await Promise.allSettled([run(), run()])
    expect(errors.map(e => e.status)).toEqual(["rejected", "rejected"])
    expect(action).not.toHaveBeenCalled()
    await run()
    expect(action).toHaveBeenCalledOnce()
  } finally {
    await cache.dispose()
  }
}, 30000)

it("shares successful manual probes only for the same signed generation and pack", async () => {
  const probes = new Map<boolean, string>()
  const open = () => createRuntimeDiscovery(root, new AbortController().signal, undefined, probes)
  for (let i = 0; i < 2; i++) {
    const session = open()
    const base = await session.discover()
    expect(base.available).toEqual({ numpy: "2" })
    await session.enable(base.generation)
    expect((await session.current()).extra).toBeTruthy()
  }
  expect(probe).toHaveBeenCalledTimes(2)
  await writeFile(join(root, "manifest.sig"), "invalid")
  await expect(open().discover()).rejects.toThrow()
  await save({ ...fixture(), id: "next" })
  probe.mockRejectedValueOnce(Error("ABI"))
  await expect(open().discover()).rejects.toThrow()
  await open().discover()
  expect(probe).toHaveBeenCalledTimes(4)
  await writeFile(join(root, "shadow.py"), "")
  await expect(open().discover()).rejects.toThrow()
})

it("walks the installed packs only on a miss, but rechecks the signed generation and sealed tree", async () => {
  const cache = new RuntimeCache()
  const turn = new TurnSnapshots(cache)
  const launch = () => resolveRuntime(root, true, undefined, "launch")
  const signal = new AbortController().signal
  const run = async () => turn.run(await launch(), signal, async (s) => s)
  try {
    const first = await run()
    await writeFile(join(root, "extra", "unexpected.py"), "shadow")
    expect((await run()).root).toBe(first.root)
    await expect(withRuntimeSnapshot(await launch(), signal, async () => {})).rejects.toThrow()
    await writeFile(join(root, "manifest.sig"), "bad")
    await expect(run()).rejects.toThrow()
    await save(fixture())
    await rm(join(root, "extra", "unexpected.py"))
    const { chmod } = await import("node:fs/promises")
    await chmod(first.extra!, 0o700)
    await writeFile(join(first.extra!, "unexpected.py"), "shadow")
    await expect(run()).rejects.toThrow()
    const next = await run()
    expect(next.root).not.toBe(first.root)
    await save({ ...fixture(), id: "next" })
    expect((await run()).root).not.toBe(next.root)
  } finally {
    await turn.dispose()
    await cache.dispose()
  }
}, 60000)

it("rejects a changed source before launching and retries with a clean copy", async () => {
  const turn = new TurnSnapshots()
  const signal = new AbortController().signal
  const launch = () => resolveRuntime(root, false, undefined, "launch")
  const action = vi.fn()
  try {
    await writeFile(join(root, "python"), "bad")
    await expect(turn.run(await launch(), signal, action)).rejects.toThrow(/内置 B.*完整性/)
    expect(action).not.toHaveBeenCalled()
    await writeFile(join(root, "python"), "exe")
    await turn.run(await launch(), signal, action)
    expect(action).toHaveBeenCalledOnce()
  } finally {
    await turn.dispose()
  }
}, 30000)

it.each(["missing", "modified", "invalid metadata"])(
  "keeps B available without auto-running the enhanced program when C is %s on first use",
  async (damage) => {
    if (damage === "missing") await rm(join(root, "extra"), { recursive: true })
    else if (damage === "invalid metadata") await save({ ...fixture(), c: { modules: {}, files: {} } })
    else await writeFile(join(root, "extra", name), "bad")
    const snapshots = new TurnSnapshots()
    const signal = new AbortController().signal
    const launch = vi.fn()
    probe.mockImplementationOnce((runtime, _request, abort, turn) =>
      turn.run(runtime, abort, launch)
    )
    try {
      const result = await runDirect(
        root,
        {
          program: { title: "summary", positions: [], source: "import numpy", enhanced: true },
          snapshots,
          progress: vi.fn(),
          report: vi.fn(),
          budget: { count: 0, bytes: 0 }
        },
        [],
        signal,
        vi.fn(),
        vi.fn()
      )
      expect(result).toContain("内置 C")
      expect(result).toContain("改用基础库")
      expect(result).toContain("enhanced=false")
      expect(probe).toHaveBeenCalledTimes(damage === "invalid metadata" ? 0 : 1)
      expect(launch).not.toHaveBeenCalled()
      const base = await resolveRuntime(root, false, undefined, "launch")
      expect(base.extra).toBeUndefined()
      await snapshots.run(base, signal, launch)
      expect(launch).toHaveBeenCalledOnce()
    } finally {
      await snapshots.dispose()
    }
  },
  30000
)
