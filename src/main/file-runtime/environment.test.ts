import { createHash } from "node:crypto"
import { mkdir, mkdtemp, readdir, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import JSZip from "jszip"
import { afterEach, beforeEach, expect, it, vi } from "vitest"
import {
  createRuntimeDiscovery,
  installRuntimePack,
  resolveRuntime,
  uninstallRuntimePack
} from "./environment"

const probe = vi.hoisted(() => vi.fn())
vi.mock("./runner", () => ({ runFileProgram: probe }))
const hash = (data: string | Buffer) => createHash("sha256").update(data).digest("hex")
const download = vi.fn()
let dir: string, root: string, store: string
const name = "numpy/__init__.py"
async function fixture(file = name, symlink = false) {
  const zip = new JSZip()
  zip.file(file, "numpy", { unixPermissions: symlink ? 0o120777 : 0o100644 })
  const bytes = await zip.generateAsync({ type: "nodebuffer", platform: "UNIX" })
  download.mockImplementation(async () => new Response(new Uint8Array(bytes)))
  return {
    schema: 1,
    id: "b",
    target: process.platform + "-" + process.arch,
    python: "python",
    files: { python: hash("exe") },
    modules: { docx: "1" },
    c: {
      url: "https://example.invalid/c.zip",
      sha256: hash(bytes),
      modules: { numpy: "2" },
      files: { [name]: hash("numpy") }
    }
  }
}
const save = async (m: unknown) => writeFile(join(root, "manifest.json"), JSON.stringify(m))
const resolve = () => resolveRuntime(root, store)
const install = (generation: string, signal = new AbortController().signal) =>
  installRuntimePack(root, store, generation, signal)
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "runtime-env-test-"))
  root = join(dir, "B")
  store = join(dir, "C")
  await mkdir(root)
  await writeFile(join(root, "python"), "exe")
  vi.stubGlobal("fetch", download)
  probe.mockResolvedValue({ report: { ok: true } })
  await save(await fixture())
})
afterEach(async () => {
  vi.unstubAllGlobals()
  vi.clearAllMocks()
  await rm(dir, { recursive: true, force: true })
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
it("coalesces concurrent installs, checks every launch, repairs C and uninstalls independently", async () => {
  const b = await resolve()
  expect(b.cOrigin).toBe("https://example.invalid")
  await Promise.all([install(b.generation), install(b.generation)])
  expect(download).toHaveBeenCalledTimes(1)
  expect(probe).toHaveBeenCalledTimes(1)
  const c = await resolve()
  expect(c.generation).not.toBe(b.generation)
  expect(c.modules).toEqual({ docx: "1", numpy: "2" })
  await writeFile(join(c.extra!, "extra.py"), "")
  expect(await resolve()).toEqual(b)
  await install(b.generation)
  expect(await resolve()).toEqual(c)
  await uninstallRuntimePack(root, store)
  expect(await resolve()).toEqual(b)
  expect(await readdir(store)).toEqual([])
})
it.each(["traversal", "link", "hash", "content", "probe", "generation"])(
  "does not publish after %s failure",
  async (kind) => {
    const m = await fixture(kind === "traversal" ? "../" + name : name, kind === "link")
    if (kind === "hash") m.c.sha256 = hash("bad")
    if (kind === "content") m.c.files[name] = hash("bad")
    if (kind === "probe") probe.mockResolvedValueOnce({ report: { ok: false } })
    if (kind === "generation")
      probe.mockImplementationOnce(async () => {
        await save({ ...m, id: "next" })
        return { report: { ok: true } }
      })
    await save(m)
    await expect(install((await resolve()).generation)).rejects.toThrow()
    expect((await resolve()).extra).toBeUndefined()
    expect(await readdir(store)).toEqual([])
    expect(await readdir(dir)).toEqual(["B", "C"])
  }
)
it("isolates a cancelled waiter and revokes a pending publication on uninstall", async () => {
  const { generation } = await resolve()
  const controller = new AbortController()
  const first = install(generation, controller.signal)
  const second = install(generation)
  controller.abort()
  await expect(first).rejects.toThrow()
  await second
  await uninstallRuntimePack(root, store)
  let release!: () => void
  const gate = new Promise<void>((r) => {
    release = r
  })
  probe.mockImplementationOnce(async () => {
    await gate
    return { report: { ok: true } }
  })
  const attempt = expect(install(generation)).rejects.toThrow()
  await vi.waitFor(() => expect(probe).toHaveBeenCalledTimes(2))
  const revoke = uninstallRuntimePack(root, store)
  release()
  await Promise.all([attempt, revoke])
  expect(await readdir(store)).toEqual([])
})
it("keeps B usable while suppressing incompatible C metadata", async () => {
  const m = await fixture()
  await save({ ...m, c: { ...m.c, files: { "docx.py": hash("bad") } } })
  const b = await resolve()
  expect(b.available).toEqual({})
  await expect(install(b.generation)).rejects.toThrow()
  expect(download).not.toHaveBeenCalled()
})

it("rechecks integrity and probes once per generation, including after C installation", async () => {
  const discover = createRuntimeDiscovery(root, store, new AbortController().signal)
  const b = await discover()
  expect(await discover()).toEqual(b)
  expect(probe).toHaveBeenCalledTimes(1)
  await install(b.generation)
  const c = await discover()
  expect(c.extra).toBeTruthy()
  expect(await discover()).toEqual(c)
  expect(probe).toHaveBeenCalledTimes(3)
  expect(probe.mock.lastCall?.[1]).toMatchObject({
    source: expect.stringContaining("numpy.sum"),
    inputs: [],
    outputs: []
  })
  await writeFile(join(c.extra!, "extra.py"), "")
  expect(await discover()).toEqual(b)
  expect(probe).toHaveBeenCalledTimes(4)
})
it("quarantines an intact but incompatible C within one session and still probes B", async () => {
  const b = await resolve()
  await install(b.generation)
  const signal = new AbortController().signal
  const discover = createRuntimeDiscovery(root, store, signal)
  probe.mockClear().mockRejectedValueOnce(new Error("ABI"))
  const fallback = await discover()
  expect(fallback).toEqual({ ...b, cOrigin: undefined, available: {} })
  expect(await discover()).toEqual(fallback)
  expect(probe).toHaveBeenCalledTimes(2)
  expect(probe.mock.calls[0][0].extra).toBeTruthy()
  expect(probe.mock.calls[1][0].extra).toBeUndefined()
  expect((await createRuntimeDiscovery(root, store, signal)()).extra).toBeTruthy()
})
it("rejects failed B probes and never retries after cancellation", async () => {
  const controller = new AbortController()
  const discover = createRuntimeDiscovery(root, store, controller.signal)
  probe.mockResolvedValueOnce({ report: { ok: false } })
  await expect(discover()).rejects.toThrow()
  await install((await resolve()).generation)
  probe.mockClear().mockImplementationOnce(async () => {
    controller.abort()
    throw Error("shutdown")
  })
  await expect(discover()).rejects.toThrow()
  await expect(discover()).rejects.toThrow()
  expect(probe).toHaveBeenCalledTimes(1)
})
it("rechecks host authorization after staging and refuses publication on revocation", async () => {
  let allowed = true
  const guard = () => {
    if (!allowed) throw Error("revoked")
  }
  probe.mockImplementationOnce(async () => {
    allowed = false
    return { report: { ok: true } }
  })
  await expect(
    installRuntimePack(
      root,
      store,
      (await resolve()).generation,
      new AbortController().signal,
      guard
    )
  ).rejects.toThrow("revoked")
  expect(await readdir(store)).toEqual([])
})
