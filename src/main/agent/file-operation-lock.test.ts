import {
  link,
  mkdir,
  mkdtemp,
  readFile,
  rename,
  rm,
  symlink,
  unlink,
  writeFile
} from "node:fs/promises"
import fsPromises from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, describe, expect, it, vi } from "vitest"
import { AsyncRWLock } from "./async-lock"
import {
  isResumableStreamFailure,
  isRetryableApiError,
  isRetryableManagedProviderError
} from "./failover"
import {
  WORKSPACE_ADMISSION_MS,
  WorkspaceAdmission,
  withFileOperation,
  withWorkspaceExecution,
  withWorkspaceFileWrites,
  WorkspaceExecutionLockUnavailableError
} from "./file-operation-lock"

const roots: string[] = []
async function fixture() {
  const root = await mkdtemp(join(tmpdir(), "cmb-resource-lock-"))
  roots.push(root)
  return root
}
function deferred() {
  let resolve!: () => void
  const promise = new Promise<void>((done) => {
    resolve = done
  })
  return { promise, resolve }
}
afterEach(async () => {
  vi.useRealTimers()
  vi.restoreAllMocks()
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })))
})

describe("shared file resources", () => {
  it("reports only the slow identity lookup, without the target or the operation duration", async () => {
    vi.useFakeTimers()
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {})
    const admission = new WorkspaceAdmission()
    try {
      await admission.lookup(async () => {
        await vi.advanceTimersByTimeAsync(6_000)
        return "private file"
      })
      admission.dispose()
      await vi.advanceTimersByTimeAsync(20_000)
      admission.dispose()
      expect(warn.mock.calls).toEqual([["[Admission] slow grant", { stage: "identity", waitedMs: 6000 }]])
    } finally {
      admission.dispose()
    }
  })

  it("hands off an exclusive command without trapping reads behind a queued writer", async () => {
    const root = await fixture()
    const file = join(root, "file")
    const promotion = new AbortController()
    const entered = deferred(),
      finish = deferred()
    const holder = withWorkspaceExecution(
      root,
      "write",
      async () => {
        entered.resolve()
        await finish.promise
      },
      undefined,
      undefined,
      undefined,
      promotion.signal
    )
    await entered.promise
    const signal = new AbortController().signal
    const queued = vi.spyOn(WorkspaceAdmission.prototype, "enterWorkspace")
    const mutate = vi.fn(async () => {})
    try {
      const writer = withFileOperation(root, file, "write", mutate, signal)
      await vi.waitFor(() => expect(queued).toHaveBeenCalledOnce())
      const read = withFileOperation(root, file, "read", async () => "live", signal)
      await vi.waitFor(() => expect(queued).toHaveBeenCalledTimes(2))
      promotion.abort()
      await expect(writer).rejects.toMatchObject({ stage: "background" })
      expect(await read).toBe("live")
      await expect(withWorkspaceFileWrites(root, [file], mutate)).rejects.toMatchObject({
        stage: "background"
      })
      await expect(withWorkspaceExecution(root, "read", mutate)).rejects.toMatchObject({
        stage: "background"
      })
    } finally {
      finish.resolve()
      await holder
    }
    expect(mutate).not.toHaveBeenCalled()
    await withWorkspaceExecution(root, "write", mutate, undefined, 0)
    expect(mutate).toHaveBeenCalledOnce()
  })

  it("expires an ordinary read and scan together without granting either behind an exclusive command", async () => {
    const root = await fixture()
    const acquired = deferred()
    const release = deferred()
    const holder = withWorkspaceExecution(root, "write", async () => {
      acquired.resolve()
      await release.promise
    })
    await acquired.promise
    const operation = vi.fn(async () => undefined)
    const warning = vi.spyOn(console, "warn").mockImplementation(() => {})
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "performance"] })
    try {
      const signal = new AbortController().signal
      const queued = vi.spyOn(WorkspaceAdmission.prototype, "enterWorkspace")
      const requests = Promise.allSettled([
        withFileOperation(root, join(root, "file"), "read", operation, signal),
        withWorkspaceExecution(root, "read", operation, signal)
      ])
      await vi.waitFor(() => expect(queued).toHaveBeenCalledTimes(2))
      await vi.advanceTimersByTimeAsync(WORKSPACE_ADMISSION_MS)
      for (const item of await requests) {
        expect(item).toMatchObject({ status: "rejected", reason: { stage: "workspace" } })
        if (item.status !== "rejected") throw new Error("Unexpected admission")
        expect(isRetryableApiError(item.reason)).toBe(false)
        expect(isRetryableManagedProviderError(item.reason)).toBe(false)
        expect(isResumableStreamFailure(item.reason)).toBe(false)
      }
      expect(warning).toHaveBeenCalledWith(
        expect.any(String),
        expect.objectContaining({ active: expect.objectContaining({ exclusive: 1 }) })
      )
      expect(JSON.stringify(warning.mock.calls)).not.toContain(root)
      expect(vi.getTimerCount()).toBe(0)
      await expect(
        withWorkspaceExecution(root, "read", operation, undefined, 0)
      ).rejects.toBeInstanceOf(WorkspaceExecutionLockUnavailableError)
    } finally {
      release.resolve()
      await holder
    }
    expect(operation).not.toHaveBeenCalled()
    await withWorkspaceExecution(root, "write", operation)
    expect(operation).toHaveBeenCalledOnce()
  })

  it.each(["path", "inode"])("charges workspace and %s queues to one budget", async (stage) => {
    const root = await fixture()
    const file = join(root, "file")
    const alias = stage === "inode" ? join(root, "alias") : file
    await writeFile(file, "intact")
    if (file !== alias) await link(file, alias)
    const entered = deferred()
    const release = deferred()
    // An independently rooted writer holds the same physical file.
    const writer = withFileOperation(tmpdir(), file, "write", async () => {
      entered.resolve()
      await release.promise
    })
    await entered.promise
    const operation = vi.fn(async () => undefined)
    const acquire = vi.spyOn(AsyncRWLock.prototype, "write")
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "performance"] })
    try {
      let pending!: Promise<unknown>
      await withWorkspaceExecution(root, "read", async () => {
        const signal = new AbortController().signal
        const queued = vi.spyOn(WorkspaceAdmission.prototype, "enterWorkspace")
        pending = withFileOperation(root, alias, "write", operation, signal).catch((error) => error)
        await vi.waitFor(() => expect(queued).toHaveBeenCalledOnce())
        await vi.advanceTimersByTimeAsync(60_000)
      })
      await vi.waitFor(() => expect(acquire).toHaveBeenCalledTimes(stage === "inode" ? 2 : 1))
      await vi.advanceTimersByTimeAsync(WORKSPACE_ADMISSION_MS - 60_000)
      expect(await pending).toMatchObject({ stage })
      // The timed-out writer must also give back its workspace slot.
      await withWorkspaceExecution(root, "read", async () => undefined, undefined, 0)
      expect(vi.getTimerCount()).toBe(0)
    } finally {
      release.resolve()
      await writer
    }
    expect(operation).not.toHaveBeenCalled()
    await withFileOperation(root, alias, "write", operation)
    expect(operation).toHaveBeenCalledOnce()
  })

  it("never times out or releases a write that has already started", async () => {
    const root = await fixture()
    const file = join(root, "file")
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "performance"] })
    await withFileOperation(root, file, "write", async () => {
      expect(vi.getTimerCount()).toBe(0)
      await vi.advanceTimersByTimeAsync(WORKSPACE_ADMISSION_MS * 2)
      await expect(
        withWorkspaceExecution(root, "read", async () => {}, undefined, 0)
      ).rejects.toBeInstanceOf(WorkspaceExecutionLockUnavailableError)
      await writeFile(file, "committed")
    })
    expect(
      await withWorkspaceExecution(root, "read", () => readFile(file, "utf8"), undefined, 0)
    ).toBe("committed")
  })

  it("abandons only the stalled identity lookup and never starts a late write", async () => {
    const root = await fixture()
    const file = join(root, "file")
    await writeFile(file, "intact")
    const original = fsPromises.realpath
    const stalled = deferred()
    const operation = vi.fn(async () => undefined)
    let lookups = 0
    vi.spyOn(fsPromises, "realpath").mockImplementation(async (target) => {
      if (target === file && ++lookups === 2) await stalled.promise
      return original(target)
    })
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "performance"] })
    try {
      const pending = withFileOperation(root, file, "write", operation).catch((error) => error)
      await vi.waitFor(() => expect(lookups).toBe(2))
      await vi.advanceTimersByTimeAsync(WORKSPACE_ADMISSION_MS)
      expect(await pending).toMatchObject({ stage: "identity" })
      await withFileOperation(root, file, "write", async () => undefined)
    } finally {
      stalled.resolve()
    }
    await readFile(file)
    expect(operation).not.toHaveBeenCalled()
  })

  it("coordinates new files reached through a dangling directory link", async () => {
    const root = await fixture()
    const target = join(root, "missing")
    const alias = join(root, "alias")
    await symlink(target, alias, process.platform === "win32" ? "junction" : "dir")
    const entered = deferred()
    const release = deferred()
    const controller = new AbortController()
    const holder = withFileOperation(root, join(target, "new"), "write", async () => {
      entered.resolve()
      await release.promise
      await mkdir(target)
      await writeFile(join(target, "new"), "created")
    })
    await entered.promise
    const acquire = vi.spyOn(AsyncRWLock.prototype, "write")
    const handler = vi.fn(async () => undefined)
    const pending = withFileOperation(root, join(alias, "new"), "write", handler, controller.signal)
    try {
      await vi.waitFor(() => expect(acquire).toHaveBeenCalledOnce())
      expect(acquire.mock.instances[0]).toMatchObject({ writerQueue: [expect.anything()] })
      expect(handler).not.toHaveBeenCalled()
    } finally {
      release.resolve()
      await Promise.all([holder, pending])
    }
    expect(handler).toHaveBeenCalledTimes(1)
  })

  it.each(["read", "write"] as const)("coordinates hard-link %s aliases", async (access) => {
    const root = await fixture()
    const file = join(root, "a")
    const alias = join(root, "alias")
    await writeFile(file, "initial")
    await link(file, alias)
    const entered = deferred()
    const release = deferred()
    const controller = new AbortController()
    const holder = withFileOperation(root, file, "write", async () => {
      entered.resolve()
      await release.promise
    })
    await entered.promise
    const acquire = vi.spyOn(AsyncRWLock.prototype, access)
    const handler = vi.fn(async () => undefined)
    const pending = withFileOperation(root, alias, access, handler, controller.signal)
    try {
      await vi.waitFor(() => expect(acquire).toHaveBeenCalledTimes(2))
      const queue = access === "read" ? "readerQueue" : "writerQueue"
      expect(acquire.mock.instances[1]).toMatchObject({ [queue]: [expect.anything()] })
      expect(handler).not.toHaveBeenCalled()
    } finally {
      release.resolve()
      await Promise.all([holder, pending])
    }
    expect(handler).toHaveBeenCalledTimes(1)
  })

  it("queues a nested workspace writer until the rewind publication link is removed", async () => {
    const root = await fixture()
    const workspace = join(root, "nested")
    const target = join(workspace, "file")
    const staged = join(workspace, "stage")
    const backup = join(workspace, "backup")
    await mkdir(workspace)
    await writeFile(target, "after the first turn")
    await writeFile(staged, "before the first turn")
    const published = deferred()
    const release = deferred()
    const controller = new AbortController()
    const rewind = withWorkspaceFileWrites(root, [target], async () => {
      await rename(target, backup)
      await link(staged, target)
      published.resolve()
      await release.promise
      await unlink(staged)
    })
    await published.promise
    const acquire = vi.spyOn(AsyncRWLock.prototype, "write")
    const writer = withFileOperation(
      workspace,
      target,
      "write",
      async () => {
        const current = await readFile(target, "utf8")
        await writeFile(target, `${current}, then edited in the nested workspace`)
      },
      controller.signal
    )
    try {
      await vi.waitFor(() => expect(acquire).toHaveBeenCalledOnce())
      expect(acquire.mock.instances[0]).toMatchObject({ writerQueue: [expect.anything()] })
    } finally {
      release.resolve()
      await Promise.all([rewind, writer])
    }
    expect(await readFile(target, "utf8")).toBe(
      "before the first turn, then edited in the nested workspace"
    )
    expect(await readFile(backup, "utf8")).toBe("after the first turn")
  })

  it.each(["read", "write"] as const)("checks a single-link file twice for %s", async (access) => {
    const root = await fixture()
    const target = join(root, "file")
    await writeFile(target, "starting bytes")
    const stat = vi.spyOn(fsPromises, "stat")
    const realpath = vi.spyOn(fsPromises, "realpath")

    await expect(
      withFileOperation(root, target, access, async () => readFile(target, "utf8"))
    ).resolves.toBe("starting bytes")
    expect(stat.mock.calls.filter(([file]) => file === target)).toHaveLength(2)
    expect(realpath.mock.calls.filter(([file]) => file === target)).toHaveLength(2)
  })

  it.each(["single-file", "rewind-batch"] as const)(
    "rejects a queued %s path whose alias now points to a different file",
    async (kind) => {
      const root = await fixture()
      const real = join(root, "real")
      const other = join(root, "other")
      const alias = join(root, "alias")
      await Promise.all([mkdir(real), mkdir(other)])
      await Promise.all([writeFile(join(real, "a"), "old"), writeFile(join(other, "a"), "new")])
      await symlink(real, alias, process.platform === "win32" ? "junction" : "dir")
      const entered = deferred()
      const release = deferred()
      const resolvedAlias = deferred()
      const original = fsPromises.realpath
      vi.spyOn(fsPromises, "realpath").mockImplementation(async (target) => {
        const resolved = await original(target)
        if (String(target) === join(alias, "a")) resolvedAlias.resolve()
        return resolved
      })
      const holder = withFileOperation(
        kind === "single-file" ? root : real,
        join(real, "a"),
        "write",
        async () => {
          entered.resolve()
          await release.promise
        }
      )
      await entered.promise
      const handler = vi.fn(async () => undefined)
      const pending =
        kind === "single-file"
          ? withFileOperation(root, join(alias, "a"), "write", handler)
          : withWorkspaceFileWrites(root, [join(alias, "a")], handler)
      const rejected = expect(pending).rejects.toThrow("File path changed")
      await resolvedAlias.promise
      await rm(alias)
      await symlink(other, alias, process.platform === "win32" ? "junction" : "dir")
      release.resolve()
      await Promise.all([holder, rejected])
      expect(handler).not.toHaveBeenCalled()
    }
  )

  it("overlaps different files and same-file readers", async () => {
    const root = await fixture()
    const cases: Array<Array<[string, "read" | "write"]>> = [
      [
        ["a", "write"],
        ["b", "write"]
      ],
      [
        ["a", "read"],
        ["a", "read"]
      ]
    ]
    for (const accesses of cases) {
      const entered = [deferred(), deferred()]
      const release = deferred()
      const jobs = accesses.map(([file, access], i) =>
        withFileOperation(root, join(root, file), access, async () => {
          entered[i].resolve()
          await release.promise
        })
      )
      try {
        await Promise.all(entered.map((item) => item.promise))
      } finally {
        release.resolve()
        await Promise.all(jobs)
      }
    }
  })

  it.each(["read", "write"] as const)("excludes same-file %s while writing", async (access) => {
    const root = await fixture()
    const started = deferred()
    const release = deferred()
    let writing = false
    const writer = withFileOperation(root, join(root, "a"), "write", async () => {
      writing = true
      started.resolve()
      await release.promise
      writing = false
    })
    await started.promise
    const next = withFileOperation(root, join(root, "a"), access, async () => {
      expect(writing).toBe(false)
    })
    await withFileOperation(root, join(root, "b"), "write", async () => undefined)
    release.resolve()
    await Promise.all([writer, next])
  })

  it("protects new files reached through a junction or symlink", async () => {
    const root = await fixture()
    const real = join(root, "real")
    const alias = join(root, "alias")
    await mkdir(real)
    await symlink(real, alias, process.platform === "win32" ? "junction" : "dir")
    const started = deferred()
    const release = deferred()
    let writing = false
    const first = withFileOperation(root, join(real, "nested", "new.txt"), "write", async () => {
      writing = true
      started.resolve()
      await release.promise
      await mkdir(join(real, "nested"))
      await writeFile(join(real, "nested", "new.txt"), "first")
      writing = false
    })
    await started.promise
    const second = withFileOperation(root, join(alias, "nested", "new.txt"), "write", async () => {
      expect(writing).toBe(false)
    })
    await withFileOperation(root, join(root, "unrelated"), "write", async () => undefined)
    release.resolve()
    await Promise.all([first, second])
  })

  it("excludes file operations during an unknown command, but not another workspace", async () => {
    const root = await fixture()
    const other = await fixture()
    const started = deferred()
    const release = deferred()
    let executing = false
    const command = withWorkspaceExecution(root, "write", async () => {
      executing = true
      started.resolve()
      await release.promise
      executing = false
    })
    await started.promise
    const file = withFileOperation(root, join(root, "a"), "write", async () => {
      expect(executing).toBe(false)
    })
    await withFileOperation(other, join(other, "a"), "write", async () => {
      expect(executing).toBe(true)
    })
    release.resolve()
    await Promise.all([command, file])
  })

  it.each(["abort", "timeout", "poll"])("bounds monitor identity lookup on %s", async mode => {
    const root = await fixture()
    const controller = new AbortController()
    const stalled = deferred()
    const operation = vi.fn(async () => undefined)
    const original = fsPromises.realpath
    vi.spyOn(fsPromises, "realpath").mockImplementationOnce(async value => {
      await stalled.promise
      return original(value)
    })
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "performance"] })
    try {
      const deadline = performance.now() + (mode === "poll" ? 0 : 50)
      const pending = withWorkspaceExecution(root, "write", operation, controller.signal, deadline)
        .catch(error => error)
      if (mode === "abort") controller.abort(new Error("cancel monitor"))
      else await vi.advanceTimersByTimeAsync(mode === "poll" ? 1_000 : 50)
      const result = await Promise.race([
        pending,
        new Promise(resolve => setImmediate(() => resolve("still waiting")))
      ])
      if (mode === "abort") expect(result).toBe(controller.signal.reason)
      else expect(result).toMatchObject({ stage: "identity" })
    } finally {
      stalled.resolve()
    }
    await withWorkspaceExecution(root, "write", async () => {}, undefined, 0)
    expect(operation).not.toHaveBeenCalled()
  })

  it("limits queued workspace admission and never runs expired work after release", async () => {
    const root = await fixture()
    const entered = deferred()
    const release = deferred()
    const holder = withWorkspaceExecution(root, "write", async () => {
      entered.resolve()
      await release.promise
    })
    const operation = vi.fn(async () => undefined)
    await entered.promise
    try {
      for (const timeout of [0, 50]) {
        await expect(
          withWorkspaceExecution(root, "write", operation, undefined, performance.now() + timeout)
        ).rejects.toBeInstanceOf(WorkspaceExecutionLockUnavailableError)
      }
      expect(operation).not.toHaveBeenCalled()
    } finally {
      release.resolve()
      await holder
    }
    await withWorkspaceExecution(root, "write", operation, undefined, 0)
    expect(operation).toHaveBeenCalledOnce()
  })

  it.each(["file", "workspace", "bounded workspace"])(
    "cancels a queued %s waiter and leaves the holder intact",
    async (kind) => {
      const root = await fixture()
      const started = deferred()
      const release = deferred()
      const controller = new AbortController()
      const run = (fn: () => Promise<void>, signal?: AbortSignal) =>
        kind === "file"
          ? withFileOperation(root, join(root, "a"), "write", fn, signal)
          : withWorkspaceExecution(
              root,
              "write",
              fn,
              signal,
              kind === "bounded workspace" ? performance.now() + 5000 : undefined
            )
      const holder = run(async () => {
        started.resolve()
        await release.promise
      })
      await started.promise
      const handler = vi.fn(async () => undefined)
      const enqueued = kind === "bounded workspace"
        ? vi.spyOn(controller.signal, "addEventListener")
        : vi.spyOn(WorkspaceAdmission.prototype, "enterWorkspace")
      const acquire = vi.spyOn(AsyncRWLock.prototype, "write")
      const pending = run(handler, controller.signal)
      const canceled = expect(pending).rejects.toMatchObject({ name: "AbortError" })
      if (kind === "file") {
        await vi.waitFor(() => expect(acquire).toHaveBeenCalledOnce())
        expect(acquire.mock.instances[0]).toMatchObject({ writerQueue: [expect.anything()] })
      } else {
        await vi.waitFor(() => expect(enqueued).toHaveBeenCalledOnce())
      }
      controller.abort()
      await canceled
      expect(handler).not.toHaveBeenCalled()
      release.resolve()
      await holder
      await run(handler)
      expect(handler).toHaveBeenCalledTimes(1)
    }
  )

  it("releases both levels after failure", async () => {
    const root = await fixture()
    await expect(
      withFileOperation(root, join(root, "a"), "write", async () => {
        throw new Error("failed")
      })
    ).rejects.toThrow("failed")
    await withWorkspaceExecution(root, "write", async () => undefined)
    await withFileOperation(root, join(root, "a"), "write", async () => undefined)
  })

  const modes = ["file-read", "file-write", "scan", "exclusive"] as const
  type Mode = (typeof modes)[number]
  const runMode = (
    root: string,
    mode: Mode,
    file: string,
    fn: () => Promise<void>,
    signal?: AbortSignal
  ) =>
    mode === "file-read" || mode === "file-write"
      ? withFileOperation(
          root,
          join(root, file),
          mode === "file-read" ? "read" : "write",
          fn,
          signal
        )
      : withWorkspaceExecution(root, mode === "scan" ? "read" : "write", fn, signal)

  it.each(modes.flatMap((first) => modes.map((second) => [first, second] as const)))(
    "coordinates workspace modes %s then %s",
    async (first, second) => {
      const root = await fixture()
      const entered = deferred()
      const release = deferred()
      const controller = new AbortController()
      const compatible =
        first !== "exclusive" &&
        second !== "exclusive" &&
        !([first, second].includes("scan") && [first, second].includes("file-write"))
      let holding = true
      const holder = runMode(root, first, "a", async () => {
        entered.resolve()
        await release.promise
        holding = false
      })
      await entered.promise
      const queued = vi.spyOn(WorkspaceAdmission.prototype, "enterWorkspace")
      const handler = vi.fn(async () => {
        expect(holding).toBe(compatible)
      })
      const pending = runMode(root, second, "b", handler, controller.signal)
      try {
        await vi.waitFor(() => expect(compatible ? handler : queued).toHaveBeenCalledOnce())
        expect(handler).toHaveBeenCalledTimes(compatible ? 1 : 0)
      } finally {
        release.resolve()
        await Promise.all([holder, pending])
      }
    }
  )

  it("does not let new writes starve a queued scan, and cancellation unblocks them", async () => {
    const root = await fixture()
    const entered = deferred()
    const release = deferred()
    const scanController = new AbortController()
    const writerController = new AbortController()
    const holder = runMode(root, "file-write", "a", async () => {
      entered.resolve()
      await release.promise
    })
    await entered.promise
    const queued = vi.spyOn(WorkspaceAdmission.prototype, "enterWorkspace")
    const scan = runMode(root, "scan", "a", async () => undefined, scanController.signal)
    const canceled = expect(scan).rejects.toMatchObject({ name: "AbortError" })
    await vi.waitFor(() => expect(queued).toHaveBeenCalledOnce())
    const handler = vi.fn(async () => undefined)
    const writer = runMode(root, "file-write", "b", handler, writerController.signal)
    await vi.waitFor(() => expect(queued).toHaveBeenCalledTimes(2))
    expect(handler).not.toHaveBeenCalled()
    scanController.abort()
    await canceled
    await writer
    expect(handler).toHaveBeenCalledTimes(1)
    release.resolve()
    await holder
  })
})
