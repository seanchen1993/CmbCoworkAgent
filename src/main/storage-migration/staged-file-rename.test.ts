import { spawn } from "node:child_process"
import { once } from "node:events"
import { chmod, mkdir, mkdtemp, readFile, readdir, realpath, rename, rm, rmdir, stat, unlink, utimes, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import { setTimeout as delay } from "node:timers/promises"
import { afterEach, describe, expect, it, vi } from "vitest"
import { copyManifest, scanStorageTree } from "./filesystem"
import * as fileSystem from "./filesystem"
import { renameStagedFile } from "./staged-file-rename"
import { restoreCopyLayout } from "./restore-copy-layout"

vi.mock("node:fs/promises", async (importOriginal) => {
  const fs = await importOriginal<typeof import("node:fs/promises")>()
  return {
    ...fs, rename: vi.fn(fs.rename), rm: vi.fn(fs.rm),
    rmdir: vi.fn(fs.rmdir), unlink: vi.fn(fs.unlink)
  }
})
vi.mock("node:timers/promises", async (importOriginal) => {
  const timers = await importOriginal<typeof import("node:timers/promises")>()
  return { ...timers, setTimeout: vi.fn(timers.setTimeout) }
})

const platform = process.platform
const fsError = (code: string) => Object.assign(new Error(code), { code })

async function layoutIdentity(payload: string) {
  const stage = dirname(payload)
  return {
    parentId: await fileSystem.directoryIdentity(dirname(stage)),
    stageId: await fileSystem.directoryIdentity(stage),
    payloadId: await fileSystem.directoryIdentity(payload)
  }
}

afterEach(() => {
  Object.defineProperty(process, "platform", { value: platform })
  vi.resetAllMocks()
})

describe("staged file publication", () => {
  it("resumes cleanup of a locked conversion sidecar and its directory", async () => {
    Object.defineProperty(process, "platform", { value: "win32" })
    const root = await realpath(await mkdtemp(join(tmpdir(), "staged-cleanup-")))
    try {
      const original = await scanStorageTree(root)
      const extra = join(root, "renamed")
      await mkdir(extra)
      await writeFile(join(extra, "history.sqlite-journal"), "interrupted conversion")
      vi.mocked(unlink).mockRejectedValueOnce(fsError("EBUSY"))
      vi.mocked(rmdir).mockRejectedValueOnce(fsError("EPERM"))
      vi.mocked(delay).mockResolvedValue(undefined)
      const waiting = vi.fn()
      await restoreCopyLayout(root, original, await layoutIdentity(root), undefined, waiting)
      expect(waiting.mock.calls).toEqual([[true], [false], [true], [false]])
      expect(await readdir(root)).toEqual([])
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  })

  it("leaves replacement payload contents and their read-only attribute intact during traversal", async () => {
    const root = await realpath(await mkdtemp(join(tmpdir(), "staged-swap-")))
    const payload = join(root, "stage", "payload")
    const bucket = join(payload, "bucket")
    const replacement = join(root, "replacement")
    const note = join("bucket", "keep.txt")
    const marker = join(replacement, note)
    await mkdir(payload, { recursive: true })
    const original = await scanStorageTree(payload)
    const location = await layoutIdentity(payload)
    const identify = fileSystem.directoryIdentity
    const spy = vi.spyOn(fileSystem, "directoryIdentity")
    try {
      await mkdir(bucket)
      await mkdir(dirname(marker), { recursive: true })
      await writeFile(marker, "different data")
      await chmod(marker, 0o444)
      let swapped = false
      spy.mockImplementation(async path => {
        const id = await identify(path)
        if (path === bucket && !swapped) {
          swapped = true
          await rename(payload, join(root, "offline"))
          await rename(replacement, payload)
        }
        return id
      })
      await expect(restoreCopyLayout(payload, original, location)).rejects.toThrow("暂存目录身份已改变")
      expect(swapped).toBe(true)
      expect(await readFile(join(payload, note), "utf8")).toBe("different data")
      expect((await stat(join(payload, note))).mode & 0o200).toBe(0)
    } finally {
      spy.mockRestore()
      await rm(root, { recursive: true, force: true })
    }
  })

  it.each(["payload", "bucket"])("rechecks a replaced %s after a sharing retry even for the same file ID", async (level) => {
    Object.defineProperty(process, "platform", { value: "win32" })
    const root = await realpath(await mkdtemp(join(tmpdir(), "staged-backoff-")))
    try {
      const payload = join(root, "stage", "payload")
      const bucket = join(payload, "bucket")
      await mkdir(payload, { recursive: true })
      const original = await scanStorageTree(payload)
      const location = await layoutIdentity(payload)
      await mkdir(bucket)
      const file = join(bucket, "keep.txt")
      await writeFile(file, "retained")
      const before = (await stat(file, { bigint: true })).ino
      vi.mocked(unlink).mockRejectedValueOnce(fsError("EBUSY"))
      vi.mocked(delay).mockImplementationOnce(async () => {
        const offline = join(root, "offline")
        await rename(level === "payload" ? payload : bucket, offline)
        await mkdir(bucket, { recursive: true })
        await rename(join(offline, level === "payload" ? "bucket" : "", "keep.txt"), file)
      })
      await expect(restoreCopyLayout(payload, original, location)).rejects.toThrow("暂存目录身份已改变")
      expect(unlink).toHaveBeenCalledTimes(1)
      expect((await stat(file, { bigint: true })).ino).toBe(before)
      expect(await readFile(file, "utf8")).toBe("retained")
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  })

  it("retries Windows sharing errors on the same file and clears the waiting state once", async () => {
    Object.defineProperty(process, "platform", { value: "win32" })
    const waiting = vi.fn()
    vi.mocked(delay).mockResolvedValue(undefined)
    vi.mocked(rename)
      .mockRejectedValueOnce(fsError("EPERM"))
      .mockRejectedValueOnce(fsError("EACCES"))
      .mockRejectedValueOnce(fsError("EBUSY"))
      .mockResolvedValueOnce(undefined)
    await renameStagedFile("one.partial", "payload", "one.ts", undefined, waiting)
    expect(vi.mocked(rename).mock.calls).toEqual(
      Array(4).fill(["one.partial", join("payload", "one.ts")])
    )
    expect(waiting.mock.calls).toEqual([[true], [false]])
  })

  it("stops waiting for a persistent lock within a bounded backoff", async () => {
    Object.defineProperty(process, "platform", { value: "win32" })
    const locked = fsError("EBUSY")
    const waiting = vi.fn()
    vi.mocked(rename).mockRejectedValue(locked)
    vi.mocked(delay).mockResolvedValue(undefined)
    await expect(
      renameStagedFile("temp", "payload", "lib.d.ts", undefined, waiting)
    ).rejects.toMatchObject({
      code: "EBUSY",
      cause: locked,
      message: expect.stringContaining("lib.d.ts")
    })
    const pauses = vi.mocked(delay).mock.calls.map(([ms]) => ms ?? 0)
    expect(pauses.length).toBeGreaterThan(0)
    expect(pauses.reduce((sum, ms) => sum + ms, 0)).toBeLessThanOrEqual(10000)
    expect(rename).toHaveBeenCalledTimes(pauses.length + 1)
    expect(waiting.mock.calls).toEqual([[true], [false]])
  })

  it.each([
    ["linux", "EBUSY"],
    ["win32", "ENOSPC"],
    ["win32", "ENOENT"]
  ])("reports %s %s immediately", async (system, code) => {
    Object.defineProperty(process, "platform", { value: system })
    const failure = fsError(code)
    vi.mocked(rename).mockRejectedValue(failure)
    const waiting = vi.fn()
    await expect(renameStagedFile("temp", "payload", "dest", undefined, waiting)).rejects.toBe(
      failure
    )
    expect(rename).toHaveBeenCalledTimes(1)
    expect(waiting).not.toHaveBeenCalled()
    expect(delay).not.toHaveBeenCalled()
  })

  it("cancels a pending backoff before another rename", async () => {
    Object.defineProperty(process, "platform", { value: "win32" })
    const controller = new AbortController()
    const waiting = vi.fn((active: boolean) => {
      if (active) setImmediate(() => controller.abort())
    })
    vi.mocked(rename).mockRejectedValue(fsError("EBUSY"))
    await expect(
      renameStagedFile("temp", "payload", "dest", controller.signal, waiting)
    ).rejects.toMatchObject({ name: "AbortError" })
    expect(rename).toHaveBeenCalledTimes(1)
    expect(waiting.mock.calls).toEqual([[true], [false]])
  })

  it("preserves the publication error and earlier copies when cleanup is also locked", async () => {
    const root = await realpath(await mkdtemp(join(tmpdir(), "staged-copy-error-")))
    try {
      const source = join(root, "source")
      const dest = join(root, "payload")
      await mkdir(source)
      await mkdir(dest)
      await writeFile(join(source, "old"), "already copied")
      await writeFile(join(dest, "old"), "already copied")
      await writeFile(join(source, "new"), "new copy")
      const diskError = fsError("ENOSPC")
      vi.mocked(rename).mockRejectedValueOnce(diskError)
      vi.mocked(rm).mockRejectedValueOnce(fsError("EBUSY"))
      await expect(copyManifest(source, dest, await scanStorageTree(source))).rejects.toBe(
        diskError
      )
      expect(await readFile(join(dest, "old"), "utf8")).toBe("already copied")
      expect(await readdir(dest)).toEqual(["old"])
      expect((await readdir(root)).filter((name) => name.endsWith(".partial"))).toHaveLength(1)
      await copyManifest(source, dest, await scanStorageTree(source))
      expect(await readFile(join(dest, "new"), "utf8")).toBe("new copy")
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  })

  it.runIf(platform === "win32").each(["replacement", "timestamp", "verification"])(
    "resumes %s after a real Windows sharing handle closes",
    async operation => {
      const root = await realpath(await mkdtemp(join(tmpdir(), "staged-sharing-handle-")))
      try {
        const source = join(root, "source")
        const dest = join(root, "payload")
        const name = "lib.es2015.symbol.d.ts"
        await mkdir(source)
        await mkdir(dest)
        await writeFile(join(source, name), "verified replacement")
        await writeFile(join(dest, name), operation === "replacement" ? "incomplete earlier copy" : "verified replacement")
        await utimes(join(source, name), 1700000000, 1700000000)
        await utimes(join(dest, name), 1600000000, 1600000000)
        const tree = await scanStorageTree(source)
        const script =
          "$ErrorActionPreference='Stop';" +
          "$f=[IO.File]::Open($env:CMB_LOCKED_FILE,'Open','Read',$env:CMB_SHARE_MODE);" +
          "try{[Console]::WriteLine('locked');[Console]::ReadLine()|Out-Null}finally{$f.Dispose()}"
        const owner = spawn(
          "powershell.exe",
          ["-NoProfile", "-NonInteractive", "-Command", script],
          {
            env: { ...process.env, CMB_LOCKED_FILE: join(dest, name),
              CMB_SHARE_MODE: operation === "verification" ? "None" : "Read" },
            windowsHide: true
          }
        )
        const finished = once(owner, "close")
        try {
          const [data] = await Promise.race([
            once(owner.stdout, "data"),
            finished.then((): never => {
              throw new Error("Could not acquire Windows file lock")
            })
          ])
          expect(String(data).trim()).toBe("locked")
          const waits: number[] = []
          await copyManifest(source, dest, tree, undefined, (_copied, _reused, _total, waiting) => {
            waits.push(waiting)
            if (waiting && !owner.stdin.writableEnded) owner.stdin.end("\n")
          })
          expect(waits).toContain(1)
          expect(waits.at(-1)).toBe(0)
          const calls = vi.mocked(rename).mock.calls
          if (operation === "replacement") {
            expect(calls.length).toBeGreaterThan(1)
            expect(new Set(calls.map(([temp]) => temp)).size).toBe(1)
          } else {
            expect(calls).toHaveLength(0)
          }
          expect((await stat(join(dest, name))).mtimeMs).toBe(1700000000000)
          expect(await readFile(join(dest, name), "utf8")).toBe("verified replacement")
          expect((await readdir(root)).filter((entry) => entry.endsWith(".partial"))).toEqual([])
        } finally {
          if (!owner.stdin.writableEnded) owner.stdin.end("\n")
          await finished
        }
      } finally {
        await rm(root, { recursive: true, force: true })
      }
    },
    90000
  )
})
