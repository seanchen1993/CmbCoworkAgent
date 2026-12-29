import { Readable } from "node:stream"
import fs from "node:fs/promises"
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises"
import { constants, existsSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, describe, expect, it, vi } from "vitest"
import { LocalSandbox } from "./local-sandbox"
import { ApprovalStore } from "./approval-store"
import { ToolOrchestrator } from "./tool-orchestrator"
import { MARKET_CONTENT_MARKER } from "../services/market-content"
import * as memoryPaths from "../memory/paths"
import { AsyncRWLock } from "./async-lock"
import * as fileOperations from "./file-operation-lock"
import { clearOnceStateForSession, runHooks } from "../hooks/runner"
import { runWorkflowEngine } from "./workflow/engine"
import { createWorkflowRunStore, generateWorkflowRunId, sha256Hex } from "./workflow/run-store"
import { validateWorkflowScript } from "./workflow/script"
import { TurnFileVerificationTimeoutError } from "../services/turn-file-store"

const roots: string[] = []
const releases: Array<() => void> = []
function deferred() {
  let resolve!: () => void
  const promise = new Promise<void>((done) => {
    resolve = done
  })
  return { promise, resolve }
}
async function fixture() {
  const root = await mkdtemp(join(tmpdir(), "cmb-sandbox-lock-"))
  roots.push(root)
  const file = join(root, "a.txt")
  await writeFile(file, "zero")
  const first = new LocalSandbox({ rootDir: root, runId: "first", windowsSandbox: "none" })
  const secondSignal = new AbortController().signal
  const second = new LocalSandbox({
    rootDir: root,
    runId: "second",
    windowsSandbox: "none",
    abortSignal: secondSignal
  })
  return { root, file, first, second, secondSignal }
}
function holdEdit(sandbox: LocalSandbox) {
  const target = sandbox as unknown as {
    writeFileEncoded: (
      file: string,
      content: string,
      encoding: string
    ) => Promise<{ evidence?: Promise<void> }>
  }
  const original = target.writeFileEncoded.bind(target)
  const entered = deferred()
  const release = deferred()
  releases.push(release.resolve)
  vi.spyOn(target, "writeFileEncoded").mockImplementationOnce(async (...args) => {
    entered.resolve()
    await release.promise
    return original(...args)
  })
  return { entered, release }
}
afterEach(async () => {
  vi.useRealTimers()
  releases.splice(0).forEach((release) => release())
  vi.restoreAllMocks()
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })))
})

describe("failed file inspection", () => {
  it.each(["stat", "open", "sample"])("stops ordinary reads cancelled during %s", async stage => {
    const { root, file } = await fixture()
    if (stage === "sample") await fs.truncate(file, 11 * 1024 * 1024)
    const controller = new AbortController()
    const sandbox = new LocalSandbox({ rootDir: root, abortSignal: controller.signal })
    const stat = fs.lstat.bind(fs)
    const open = fs.open.bind(fs)
    const stream = vi.fn()
    let samples = 0
    const abort = () => controller.abort(new Error("cancel read"))
    vi.spyOn(fs, "lstat").mockImplementation(async (...args) => {
      const entry = await stat(...args)
      if (stage === "stat" && args[0] === file) abort()
      return entry
    })
    const opened = vi.spyOn(fs, "open").mockImplementation(async (...args) => {
      const fd = await open(...args)
      if (args[0] === file) {
        const create = fd.createReadStream.bind(fd)
        vi.spyOn(fd, "createReadStream").mockImplementation(options => {
          stream()
          return create(options)
        })
        if (stage === "open") abort()
        if (stage === "sample") {
          vi.spyOn(fd, "read").mockImplementation(async () => {
            samples++
            abort()
            return { bytesRead: 0, buffer: Buffer.alloc(0) }
          })
        }
      }
      return fd
    })
    const format = vi.spyOn(sandbox as unknown as {
      formatReadRange: () => Promise<unknown>
    }, "formatReadRange")
    const result = await sandbox.read(file).catch(error => String(error))
    expect(result).toContain("cancel read")
    await format.mock.results[0].value.catch(() => {})
    expect(opened.mock.calls.filter(([target]) => target === file)).toHaveLength(stage === "stat" ? 0 : 1)
    expect(samples).toBe(stage === "sample" ? 1 : 0)
    expect(stream).not.toHaveBeenCalled()
  })

  it("reuses the locked physical path but still verifies the final target", async () => {
    const { first, file } = await fixture()
    const resolve = vi.spyOn(fs, "realpath")
    const calls = () => resolve.mock.calls.filter(([path]) => path === file).length
    const check = vi.spyOn(memoryPaths, "includesMemoryStoragePath")
    expect((await first.edit(file, "zero", "one")).error).toBeUndefined()
    expect(check.mock.calls.map(([, physical]) => physical)).toEqual([file, file])
    expect(calls()).toBeGreaterThanOrEqual(2)
    expect(await readFile(file, "utf8")).toBe("one")
  })

  it.each(["edit", "write"])("limits %s memory checks to actual workspace targets", async action => {
    const { root, first } = await fixture()
    const name = action === "edit" ? "a.txt" : "new.txt"
    const target = join(root, name)
    const check = memoryPaths.includesMemoryStoragePath
    const candidates = vi.spyOn(memoryPaths, "includesMemoryStoragePath")
      .mockImplementation(async paths => {
        const entries = [...paths]
        if (entries.includes(name)) throw new Error("unrelated cwd EACCES")
        expect(entries).toContain(target)
        return check(entries)
      })
    const call = () => action === "edit" ? first.edit(name, "zero", "ok") : first.write(name, "ok")
    candidates.mockRejectedValueOnce(new Error("target EACCES"))
    expect((await call().catch(error => ({ error: String(error) }))).error).toContain("target EACCES")
    expect((await call()).error).toBeUndefined()
    expect(await readFile(target, "utf8")).toBe("ok")
  })

  it("propagates disk errors from the source and closes the handle", async () => {
    const { first, file } = await fixture()
    const target = first as unknown as {
      formatReadRangeFromStream: (...args: unknown[]) => Promise<unknown>
    }
    const close = vi.fn()
    const stream = new Readable({ read() { this.destroy(new Error("EIO")) } })
    vi.spyOn(fs, "open").mockResolvedValueOnce({
      createReadStream: () => stream,
      close
    } as unknown as Awaited<ReturnType<typeof fs.open>>)
    await expect(target.formatReadRangeFromStream(file, "utf8", 0, 2, {}, new AbortController().signal))
      .rejects.toThrow("EIO")
    expect(close).toHaveBeenCalledOnce()
    expect(stream.destroyed).toBe(true)
  })

  it("never starts rg after a delayed stat exhausts the inspection budget", async () => {
    const { first, file } = await fixture()
    const entered = deferred()
    const resume = deferred()
    const stat = await fs.lstat(file)
    vi.useFakeTimers()
    vi.spyOn(fs, "lstat").mockImplementationOnce(async () => {
      entered.resolve()
      await resume.promise
      return stat
    })
    const rg = vi.spyOn(first as unknown as { ripgrepSearch: () => Promise<null> }, "ripgrepSearch")
    const failure = expect(first.grepRaw("zero", file)).rejects.toThrow("two minutes")
    await entered.promise
    await vi.advanceTimersByTimeAsync(120_000)
    await failure
    resume.resolve()
    await vi.advanceTimersByTimeAsync(0)
    expect(rg).not.toHaveBeenCalled()
  })

  it("bounds canonical read validation before opening a file", async () => {
    const { root, file } = await fixture()
    const sandbox = new LocalSandbox({ rootDir: root, validateFileRead: () => undefined })
    const target = sandbox as unknown as { validateCanonicalFileRead: () => Promise<undefined> }
    const stalled = Promise.withResolvers<undefined>()
    vi.spyOn(target, "validateCanonicalFileRead").mockReturnValue(stalled.promise)
    vi.useFakeTimers()
    const result = sandbox.read(file)
    await vi.advanceTimersByTimeAsync(120_000)
    expect(await result).toContain("two minutes")
    stalled.resolve(undefined)
  })

  it("releases a stalled grep without starting a late fallback search", async () => {
    const { first, file, second } = await fixture()
    vi.useFakeTimers()
    const stalled = Promise.withResolvers<null>()
    const entered = deferred()
    const target = first as unknown as {
      ripgrepSearch: () => Promise<null>
      encodingAwareLiteralSearch: () => Promise<unknown>
    }
    vi.spyOn(target, "ripgrepSearch").mockImplementationOnce(() => {
      entered.resolve()
      return stalled.promise
    })
    const fallback = vi.spyOn(target, "encodingAwareLiteralSearch")
    const failure = expect(first.grepRaw("zero", file)).rejects.toThrow("two minutes")
    await entered.promise
    await vi.advanceTimersByTimeAsync(120000)
    await failure
    vi.useRealTimers()
    await second.edit(file, "zero", "one")
    stalled.resolve(null)
    await new Promise<void>(resolve => setImmediate(resolve))
    expect(fallback).not.toHaveBeenCalled()
    expect(await readFile(file, "utf8")).toBe("one")
  })
})

describe("Windows command admission", () => {
  // Exercise the platform-independent gate directly, including on non-Windows CI.
  const gate = LocalSandbox as unknown as {
    _executionGates: Map<string, unknown>
    runExecutionWithConcurrency: (
      key: string,
      mode: "shared" | "exclusive",
      task: (budget: fileOperations.WorkspaceAdmission) => Promise<void>,
      signal?: AbortSignal,
      handoff?: AbortSignal
    ) => Promise<void>
  }
  const run = gate.runExecutionWithConcurrency

  it.runIf(process.platform === "win32")("reports a live background owner through the Windows command and hook paths", async () => {
    const { root, file } = await fixture()
    const sandbox = new LocalSandbox({ rootDir: root, runId: "same", windowsSandbox: "readonly" })
    const started = deferred()
    const finish = deferred()
    const promoted = new AbortController()
    const target = sandbox as unknown as {
      executeRawUnserialized: () => Promise<{ output: string; exitCode: number; truncated: boolean }>
    }
    const execute = vi.spyOn(target, "executeRawUnserialized").mockImplementation(async () => {
      started.resolve()
      await finish.promise
      return { output: "done", exitCode: 0, truncated: false }
    })
    const command = sandbox.executeRaw("node build.js", "readonly", undefined, undefined, {
      handoff: { promoted: promoted.signal, onSpawn: () => undefined, onPromote: () => {} }
    })
    try {
      await started.promise
      promoted.abort()
      await expect(sandbox.executeRaw("node later.js")).rejects.toMatchObject({ stage: "background" })
      expect(execute).toHaveBeenCalledOnce()
      expect(await sandbox.read(file)).toContain("zero")
      const hook = {
        id: "pre", event: "PreToolUse" as const, enabled: true, command: "echo checked",
        createdAt: "2026-01-01T00:00:00.000Z", updatedAt: "2026-01-01T00:00:00.000Z"
      }
      const reader = new LocalSandbox({ rootDir: root, hooks: [hook] })
      expect(await reader.read(file)).toContain("后台命令仍在运行")
    } finally {
      finish.resolve()
      await command
    }
    expect((await sandbox.executeRaw("node later.js")).exitCode).toBe(0)
    expect(execute).toHaveBeenCalledTimes(2)
  })

  it.each(["exclusive", "shared"] as const)("rejects conflicting Windows waiters on %s handoff", async mode => {
    const key = "promoted-" + mode
    const handoff = new AbortController()
    const blocked = vi.fn(async () => {})
    const compatible = vi.fn(async () => {})
    await run(key, mode, async budget => {
      budget.dispose()
      const waiting = run(key, "exclusive", blocked).catch(e => e)
      const shared = run(key, "shared", compatible).catch(e => e)
      handoff.abort()
      await expect(waiting).resolves.toMatchObject({ stage: "background" })
      await expect(run(key, "exclusive", blocked)).rejects.toMatchObject({ stage: "background" })
      if (mode === "exclusive") {
        expect(await shared).toMatchObject({ stage: "background" })
      } else {
        await shared
        expect(compatible).toHaveBeenCalledOnce()
      }
      expect(blocked).not.toHaveBeenCalled()
    }, undefined, handoff.signal)
    await run(key, "exclusive", blocked)
    expect(blocked).toHaveBeenCalledOnce()
    expect(gate._executionGates.has(key)).toBe(false)
  }, 2000)

  it("rejects shared waiters only when both Windows slots have transferred", async () => {
    const key = "both-transferred"
    const first = new AbortController()
    const second = new AbortController()
    const reader = vi.fn(async () => {})
    await run(key, "shared", async () => {
      first.abort()
      await run(key, "shared", async () => {
        const pending = run(key, "shared", reader).catch(error => error)
        expect(reader).not.toHaveBeenCalled()
        second.abort()
        expect(await pending).toMatchObject({ stage: "background" })
        expect(reader).not.toHaveBeenCalled()
      }, undefined, second.signal)
      await run(key, "shared", reader)
      await expect(run(key, "exclusive", reader)).rejects.toMatchObject({ stage: "background" })
    }, undefined, first.signal)
    await run(key, "exclusive", reader)
    expect(reader).toHaveBeenCalledTimes(2)
    expect(gate._executionGates.has(key)).toBe(false)
  })

  it.each(["abort", "expiry"])("removes a queued writer on %s and drains readers", async (kind) => {
    const key = "writer-" + kind
    const writer = vi.fn(async () => {})
    const controller = new AbortController()
    await run(key, "shared", async (budget) => {
      budget.dispose()
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "performance"] })
      const pending = run(key, "exclusive", writer, controller.signal).catch((e) => e)
      if (kind === "expiry") await vi.advanceTimersByTimeAsync(60_000)
      const reader = vi.fn(async () => {})
      const after = run(key, "shared", reader)
      expect(reader).not.toHaveBeenCalled()
      if (kind === "abort") {
        controller.abort()
        expect(await pending).toBe(controller.signal.reason)
      } else {
        await vi.advanceTimersByTimeAsync(fileOperations.WORKSPACE_ADMISSION_MS - 60_000)
        expect(await pending).toMatchObject({ stage: "command" })
      }
      await after
      expect(reader).toHaveBeenCalledOnce()
    })
    expect(writer).not.toHaveBeenCalled()
    expect(gate._executionGates.has(key)).toBe(false)
  })

  it("rechecks cancellation between grant and start", async () => {
    const controller = new AbortController()
    const task = vi.fn(async () => {})
    const pending = run("race", "exclusive", task, controller.signal)
    controller.abort()
    await expect(pending).rejects.toBe(controller.signal.reason)
    expect(task).not.toHaveBeenCalled()
    expect(gate._executionGates.has("race")).toBe(false)
  })

  it("does not start after expiry even before the timer callback gets a turn", async () => {
    const task = vi.fn(async () => {})
    const clock = vi.spyOn(performance, "now").mockReturnValue(0)
    const pending = run("late", "exclusive", task)
    clock.mockReturnValue(fileOperations.WORKSPACE_ADMISSION_MS)
    await expect(pending).rejects.toMatchObject({ stage: "command" })
    expect(task).not.toHaveBeenCalled()
    expect(gate._executionGates.has("late")).toBe(false)
  })

  it("uses only the remaining command budget at workspace admission", async () => {
    const { root, secondSignal } = await fixture()
    const task = vi.fn(async () => {})
    await fileOperations.withWorkspaceExecution(root, "write", async () => {
      const queued = vi.spyOn(fileOperations.WorkspaceAdmission.prototype, "enterWorkspace")
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "performance"] })
      let pending!: Promise<unknown>
      await run(root, "exclusive", async (holder) => {
        holder.dispose()
        pending = run(
          root,
          "shared",
          (budget) =>
            fileOperations.withWorkspaceExecution(root, "read", task, secondSignal, budget),
          secondSignal
        ).catch((e) => e)
        await vi.advanceTimersByTimeAsync(60_000)
      })
      await vi.waitFor(() => expect(queued).toHaveBeenCalledOnce())
      await vi.advanceTimersByTimeAsync(fileOperations.WORKSPACE_ADMISSION_MS - 60_000)
      expect(await pending).toMatchObject({ stage: "workspace" })
    })
    expect(task).not.toHaveBeenCalled()
    expect(gate._executionGates.has(root)).toBe(false)
  })
})

describe("sandbox resource concurrency", () => {
  it("returns busy for both read_file and grep behind a command and recovers", async () => {
    const { root, file, second } = await fixture()
    const target = second as unknown as { ripgrepSearch: () => Promise<null> }
    const search = vi.spyOn(target, "ripgrepSearch").mockResolvedValue(null)
    await fileOperations.withWorkspaceExecution(root, "write", async () => {
      const queued = vi.spyOn(fileOperations.WorkspaceAdmission.prototype, "enterWorkspace")
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "performance"] })
      const requests = Promise.allSettled([second.read(file), second.grepRaw("zero", root)])
      await vi.waitFor(() => expect(queued).toHaveBeenCalledTimes(2))
      await vi.advanceTimersByTimeAsync(fileOperations.WORKSPACE_ADMISSION_MS)
      for (const result of await requests) {
        expect(result).toMatchObject({ status: "rejected", reason: { stage: "workspace" } })
      }
    })
    expect(search).not.toHaveBeenCalled()
    expect(await second.read(file)).toContain("zero")
    expect(await second.grepRaw("zero", file)).toHaveLength(1)
  })

  it.each(["scan", "open"] as const)(
    "does not start a late fallback read when cancelled during the %s stat",
    async (stage) => {
      const { root, file, second } = await fixture()
      const controller = new AbortController()
      const sandbox = new LocalSandbox({ rootDir: root, abortSignal: controller.signal })
      const target = sandbox as unknown as {
        ripgrepSearch: () => Promise<null>
        readResolvedFileBuffer: () => Promise<unknown>
        encodingAwareLiteralSearch: () => Promise<unknown>
      }
      vi.spyOn(target, "ripgrepSearch").mockResolvedValue(null)
      const fallback = vi.spyOn(target, "encodingAwareLiteralSearch")
      const read = vi.spyOn(target, "readResolvedFileBuffer")
      const open = vi.spyOn(fs, "open")
      const entered = deferred()
      const release = deferred()
      releases.push(release.resolve)
      const lstat = fs.lstat.bind(fs)
      vi.spyOn(fs, "lstat").mockImplementation(async (...args) => {
        const stat = await lstat(...args)
        if (args[0] === file && (stage === "scan" ? fallback : read).mock.calls.length) {
          entered.resolve()
          await release.promise
        }
        return stat
      })
      const failure = expect(sandbox.grepRaw("zero", file)).rejects.toThrow("cancel grep")
      await entered.promise
      controller.abort(new Error("cancel grep"))
      await failure
      release.resolve()
      await expect(fallback.mock.results[0].value).rejects.toThrow("cancel grep")
      if (stage === "scan") expect(read).not.toHaveBeenCalled()
      expect(open).not.toHaveBeenCalled()
      expect((await second.edit(file, "zero", "one")).error).toBeUndefined()
    }
  )

  it("stops before opening a restricted file when canonical resolution finishes late", async () => {
    const { root, file } = await fixture()
    const sandbox = new LocalSandbox({ rootDir: root, validateFileRead: () => undefined })
    const controller = new AbortController()
    const target = sandbox as unknown as {
      readResolvedFileBuffer: (...args: unknown[]) => Promise<unknown>
    }
    const open = vi.spyOn(fs, "open")
    const pending = Promise.withResolvers<string>()
    vi.spyOn(fs, "realpath").mockReturnValueOnce(pending.promise)
    const read = target.readResolvedFileBuffer(file, file, 1024, false, controller.signal)
    controller.abort(new Error("cancel grep"))
    pending.resolve(file)
    await expect(read).rejects.toThrow("cancel grep")
    expect(open).not.toHaveBeenCalled()
  })

  it("closes a late fallback handle without starting its content stream", async () => {
    const { file, first } = await fixture()
    const target = first as unknown as {
      ripgrepSearch: () => Promise<null>
      encodingAwareLiteralSearch: () => Promise<unknown>
    }
    vi.spyOn(target, "ripgrepSearch").mockResolvedValue(null)
    const fallback = vi.spyOn(target, "encodingAwareLiteralSearch")
    const opened = deferred()
    const release = deferred()
    releases.push(release.resolve)
    const handle = await fs.open(file, "r")
    const stream = vi.spyOn(handle, "createReadStream")
    const close = vi.spyOn(handle, "close")
    vi.spyOn(fs, "open").mockImplementationOnce(async () => {
      opened.resolve()
      await release.promise
      return handle
    })
    vi.useFakeTimers()
    try {
      const failure = expect(first.grepRaw("zero", file)).rejects.toThrow("two minutes")
      await opened.promise
      await vi.advanceTimersByTimeAsync(120_000)
      await failure
      release.resolve()
      await expect(fallback.mock.results[0].value).rejects.toThrow("two minutes")
      expect(stream).not.toHaveBeenCalled()
      expect(close).toHaveBeenCalledOnce()
    } finally {
      await handle.close()
    }
  })

  it("stops fallback grep on abort even if a per-file read also failed", async () => {
    const { root, file } = await fixture()
    const controller = new AbortController()
    const sandbox = new LocalSandbox({ rootDir: root, abortSignal: controller.signal })
    const target = sandbox as unknown as {
      ripgrepSearch: () => Promise<null>
      readResolvedFileBuffer: () => Promise<never>
    }
    vi.spyOn(target, "ripgrepSearch").mockResolvedValue(null)
    vi.spyOn(target, "readResolvedFileBuffer").mockImplementation(async () => {
      controller.abort(new Error("cancel grep"))
      throw new Error("unreadable")
    })
    await expect(sandbox.grepRaw("zero", file)).rejects.toThrow("cancel grep")
    await fileOperations.withWorkspaceExecution(root, "write", async () => {}, undefined, 0)
  })

  it("fails closed for pre hooks, keeps post receipts and preserves monitor polling", async () => {
    const { root } = await fixture()
    const hook = {
      id: "check",
      enabled: true,
      createdAt: "2026-01-01T00:00:00.000Z",
      updatedAt: "2026-01-01T00:00:00.000Z",
      command: "echo executed"
    }
    const sandbox = new LocalSandbox({
      rootDir: root,
      hooks: [{ ...hook, event: "PostToolUse" }]
    })
    await fileOperations.withWorkspaceExecution(root, "write", async () => {
      const queued = vi.spyOn(fileOperations.WorkspaceAdmission.prototype, "enterWorkspace")
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "performance"] })
      const abortSignal = new AbortController().signal
      const context = { workspacePath: root, toolName: "read_file", abortSignal }
      const pre = (["PreToolUse", "PreSkillUse", "UserPromptSubmit"] as const).map((event) =>
        runHooks([{ ...hook, event }], event, context)
      )
      const post = sandbox.applyPostToolUseHookToText("edit_file", {}, "saved", undefined, {
        abortSignal
      })
      const poll = sandbox
        .applyPostToolUseHookToText("task_output", {}, "done", undefined, { abortSignal })
        .catch((e) => e)
      await vi.waitFor(() => expect(queued).toHaveBeenCalledTimes(5))
      await vi.advanceTimersByTimeAsync(fileOperations.WORKSPACE_ADMISSION_MS)
      for (const result of await Promise.all(pre)) {
        expect(result).toMatchObject({ blocked: true, stdout: expect.stringContaining("工作区忙") })
      }
      expect(await post).toMatch(/saved[\s\S]*勿重复执行/)
      expect(await poll).toBeInstanceOf(fileOperations.WorkspaceExecutionLockUnavailableError)
    })
  })

  it.each(["Stop", "PostSkillUse"] as const)(
    "preserves %s forced outcomes across busy hooks without consuming once",
    async (event) => {
      const { root } = await fixture()
      const context = { workspacePath: root, sessionId: root, workspaceLockDeadline: 0 }
      const common = {
        event,
        enabled: true,
        once: true,
        command: "echo check",
        createdAt: "2026-01-01T00:00:00.000Z",
        updatedAt: "2026-01-01T00:00:00.000Z"
      }
      const first = { ...common, id: "first", forcedReason: "must check" }
      const last = { ...common, id: "last" }
      const recorded = vi.fn()
      try {
        await fileOperations.withWorkspaceExecution(root, "write", async () => {
          for (const forcedOutcome of ["always-halt", "always-revise"] as const) {
            const result = await runHooks(
              [{ ...first, forcedOutcome }, last],
              event,
              context,
              recorded
            )
            expect(result).toMatchObject(
              forcedOutcome === "always-halt"
                ? { continue: false, stopReason: "must check" }
                : { decision: "block", reason: "must check" }
            )
          }
          expect(recorded).toHaveBeenCalledTimes(4)
          for (const [, , result] of recorded.mock.calls) {
            expect(result).toMatchObject({
              exitCode: 1,
              stderr: expect.stringContaining("Workspace busy")
            })
          }
        })
      } finally {
        clearOnceStateForSession(root)
      }
    }
  )

  it("keeps isolated background process lifetimes out of file admission", async () => {
    const { root, file } = await fixture()
    const sandbox = new LocalSandbox({
      rootDir: root,
      runId: "background",
      windowsSandbox: "none",
      worktreeIsolation: {
        workspaceRoot: root,
        worktreeRoot: root,
        commonDir: join(root, ".git"),
        branch: "test-background"
      }
    })
    const entered = deferred()
    const release = deferred()
    releases.push(release.resolve)
    const target = sandbox as unknown as {
      executeRawUnserialized: () => Promise<{
        output: string
        exitCode: number
        truncated: boolean
      }>
    }
    vi.spyOn(target, "executeRawUnserialized").mockImplementation(async () => {
      entered.resolve()
      await release.promise
      return { output: "stopped", exitCode: 0, truncated: false }
    })
    const background = sandbox.executeRaw("npm run dev", "none", undefined, undefined, {
      background: true
    })
    await entered.promise
    try {
      expect(await sandbox.read(file)).toContain("zero")
    } finally {
      release.resolve()
      await background
    }
  })

  it("excludes another edit throughout a synchronous formatter hook", async () => {
    const { root, file, second } = await fixture()
    const ready = join(root, "ready")
    const gate = join(root, "release")
    const script = join(root, "formatter.cjs")
    await writeFile(
      script,
      `const fs = require("node:fs")
const { setTimeout } = require("node:timers/promises")
const [file, ready, gate] = process.argv.slice(2)
async function main() {
  const before = fs.readFileSync(file, "utf8")
  fs.writeFileSync(ready, "ready")
  while (!fs.existsSync(gate)) await setTimeout(10)
  fs.writeFileSync(file, before + "-formatted")
}
main().catch(() => process.exit(1))`
    )
    const first = new LocalSandbox({
      rootDir: root,
      runId: "formatter",
      windowsSandbox: "none",
      hooks: [
        {
          id: "formatter",
          event: "PostToolUse",
          matcher: "edit_file",
          enabled: true,
          createdAt: "2026-01-01T00:00:00.000Z",
          updatedAt: "2026-01-01T00:00:00.000Z",
          command: `"${process.execPath}" "${script}" "${file}" "${ready}" "${gate}"`,
          timeout: 10_000
        }
      ]
    })
    const firstEdit = first.edit(file, "zero", "one")
    let secondEdit: ReturnType<LocalSandbox["edit"]> | undefined
    try {
      await vi.waitFor(() => expect(existsSync(ready)).toBe(true), { timeout: 8_000 })
      const queued = vi.spyOn(fileOperations.WorkspaceAdmission.prototype, "enterWorkspace")
      secondEdit = second.edit(file, "one", "two")
      await vi.waitFor(() => expect(queued).toHaveBeenCalledOnce())
      expect(await readFile(file, "utf8")).toBe("one")
    } finally {
      await writeFile(gate, "release")
      expect((await firstEdit).error).toBeUndefined()
    }
    expect((await secondEdit)?.error).toBeUndefined()
    expect(await readFile(file, "utf8")).toBe("two-formatted")
  }, 15_000)

  it("serializes same-file edits across sandbox instances while another file progresses", async () => {
    const { root, file, first, second } = await fixture()
    const hold = holdEdit(first)
    const firstEdit = first.edit(file, "zero", "one")
    await hold.entered.promise
    const next = second.edit(file, "one", "two")
    expect((await second.write(join(root, "b.txt"), "independent")).error).toBeUndefined()
    hold.release.resolve()
    expect((await firstEdit).error).toBeUndefined()
    expect((await next).error).toBeUndefined()
    expect(await readFile(file, "utf8")).toBe("two")
  })

  it("does not read a file while another instance is inside its edit critical section", async () => {
    const { root, file, first, second } = await fixture()
    const hold = holdEdit(first)
    const edit = first.edit(file, "zero", "updated")
    await hold.entered.promise
    const reading = second.read(file)
    await second.write(join(root, "b.txt"), "independent")
    hold.release.resolve()
    await edit
    expect(await reading).toContain("updated")
  })

  it.each(["write", "edit"] as const)(
    "rejects %s if a directory is redirected during approval",
    async (action) => {
      const { root, first } = await fixture()
      const target = join(root, "target")
      const other = join(root, "other")
      const file = join(target, "draft.txt")
      await fs.mkdir(target)
      await fs.mkdir(other)
      if (action === "edit") {
        await writeFile(file, "before")
        await writeFile(join(other, "draft.txt"), "before")
      }
      first.setOrchestrator(
        new ToolOrchestrator(
          new ApprovalStore(),
          vi.fn(),
          async () => {
            await fs.rename(target, join(root, "original"))
            await fs.symlink(other, target, process.platform === "win32" ? "junction" : "dir")
            return { type: "approve", tool_call_id: "redirect" }
          },
          () => false
        )
      )
      const result =
        action === "edit"
          ? await first.edit(file, "before", "after")
          : await first.write(file, "after")
      expect(result.error).toContain("Access denied")
      if (action === "edit") expect(await readFile(file, "utf8")).toBe("before")
      else expect(existsSync(file)).toBe(false)
    }
  )

  it.each([
    ["write", "memory"],
    ["edit", "memory"],
    ["write", "market"],
    ["edit", "market"]
  ])(
    "rechecks %s policy after approval even for an unchanged destination (%s)",
    async (action, policy) => {
      const { root, first, file } = await fixture()
      first.setOrchestrator(
        new ToolOrchestrator(
          new ApprovalStore(),
          vi.fn(),
          async () => {
            if (policy === "market") await writeFile(join(root, MARKET_CONTENT_MARKER), "{}")
            else vi.spyOn(memoryPaths, "includesMemoryStoragePath").mockResolvedValue(true)
            return { type: "approve", tool_call_id: "policy" }
          },
          () => false
        )
      )
      const result =
        action === "edit"
          ? await first.edit(file, "zero", "one")
          : await first.write(join(root, "new.txt"), "one")
      expect(result.error).toContain("Access denied")
      expect(await readFile(file, "utf8")).toBe("zero")
      expect(existsSync(join(root, "new.txt"))).toBe(false)
    }
  )

  it.each(["plain", "restricted", "degraded", "snapshot"] as const)(
    "preserves a same-size external edit during final policy checks (%s)",
    async mode => {
      const { root, file } = await fixture()
      const cancel = vi.fn()
      const complete = vi.fn(async () => {})
      const sandbox = new LocalSandbox({
        rootDir: root,
        windowsSandbox: "none",
        validateFileRead: mode === "restricted" ? () => undefined : undefined,
        turnFileObserver: mode === "plain" || mode === "restricted" ? undefined : {
          begin: async () => ({ canSnapshot: mode === "snapshot", cancel, complete })
        }
      })
      const check = memoryPaths.includesMemoryStoragePath
      vi.spyOn(memoryPaths, "includesMemoryStoragePath")
        .mockImplementationOnce(check)
        .mockImplementationOnce(async candidates => {
          await writeFile(file, "user")
          const later = new Date(Date.now() + 2000)
          await fs.utimes(file, later, later)
          return check(candidates)
        })
      expect((await sandbox.edit(file, "zero", "agent")).error).toContain("modified externally")
      expect(await readFile(file, "utf8")).toBe("user")
      expect(complete).not.toHaveBeenCalled()
      if (mode === "degraded" || mode === "snapshot") expect(cancel).toHaveBeenCalledOnce()
      expect((await sandbox.edit(file, "user", "fresh")).error).toBeUndefined()
    }
  )

  it.each([
    [new Error("version unavailable"), "version unavailable"],
    [new TurnFileVerificationTimeoutError(), "本次未写入，请重新读取文件后重试"]
  ] as const)("does not truncate when the write handle cannot confirm the version (%s)", async (error, hint) => {
    const { file, first } = await fixture()
    const open = fs.open.bind(fs)
    const spy = vi.spyOn(fs, "open").mockImplementation(async (...args) => {
      const fd = await open(...args)
      if (args[0] === file && typeof args[1] === "number" && (args[1] & constants.O_WRONLY)) {
        vi.spyOn(fd, "stat").mockRejectedValueOnce(error)
      }
      return fd
    })
    expect((await first.edit(file, "zero", "one")).error).toContain(hint)
    expect(await readFile(file, "utf8")).toBe("zero")
    spy.mockRestore()
    expect((await first.edit(file, "zero", "one")).error).toBeUndefined()
  })

  it("rejects a redirected parent during the final asynchronous edit check", async () => {
    const { root, first } = await fixture()
    const folder = join(root, "target")
    const other = join(root, "other")
    for (const dir of [folder, other]) {
      await fs.mkdir(dir)
      await writeFile(join(dir, "a.txt"), "zero")
    }
    const check = memoryPaths.includesMemoryStoragePath
    vi.spyOn(memoryPaths, "includesMemoryStoragePath")
      .mockImplementationOnce(check)
      .mockImplementationOnce(async (candidates) => {
        await fs.rename(folder, join(root, "original"))
        await fs.symlink(other, folder, process.platform === "win32" ? "junction" : "dir")
        return check(candidates)
      })
    const result = await first.edit(join(folder, "a.txt"), "zero", "one")
    expect(result.error).toContain("Access denied")
    for (const dir of [join(root, "original"), other]) {
      expect(await readFile(join(dir, "a.txt"), "utf8")).toBe("zero")
    }
  })

  it("times out a stalled policy check without admitting a late edit", async () => {
    const { file, first, second } = await fixture()
    const entered = deferred()
    const release = deferred()
    releases.push(release.resolve)
    vi.spyOn(memoryPaths, "includesMemoryStoragePath").mockImplementationOnce(async () => {
      entered.resolve()
      await release.promise
      return false
    })
    vi.useFakeTimers()
    const edit = first.edit(file, "zero", "stale")
    await entered.promise
    await vi.advanceTimersByTimeAsync(120_000)
    expect((await edit).error).toContain("two minutes")
    vi.useRealTimers()
    expect((await second.edit(file, "zero", "fresh")).error).toBeUndefined()
    release.resolve()
    await new Promise<void>(resolve => setImmediate(resolve))
    expect(await readFile(file, "utf8")).toBe("fresh")
  })

  it("awaits approval before taking file resources and re-reads the approved target", async () => {
    const { file, first, second } = await fixture()
    const entered = deferred()
    const release = deferred()
    releases.push(release.resolve)
    first.setOrchestrator(
      new ToolOrchestrator(
        new ApprovalStore(),
        (command, mode, cwd) => first.executeRaw(command, mode, undefined, undefined, { cwd }),
        async () => {
          entered.resolve()
          await release.promise
          return { type: "approve", tool_call_id: "test" }
        },
        () => false
      )
    )
    const waiting = first.edit(file, "zero", "first")
    await entered.promise
    expect((await second.edit(file, "zero", "second")).error).toBeUndefined()
    release.resolve()
    expect((await waiting).error).toBeTruthy()
    expect(await readFile(file, "utf8")).toBe("second")
  })

  it("protects files against a hook-rewritten foreground command without Windows sandboxing", async () => {
    const { file, first, second } = await fixture()
    const hold = holdEdit(first)
    const edit = first.edit(file, "zero", "one")
    await hold.entered.promise
    const privateSandbox = second as unknown as {
      runPreToolUseHook: () => Promise<unknown>
      executeRawUnserialized: () => Promise<{
        output: string
        exitCode: number
        truncated: boolean
      }>
    }
    vi.spyOn(privateSandbox, "runPreToolUseHook").mockResolvedValue({
      updatedInput: { command: "node -e writeSomething()" }
    })
    const execute = vi
      .spyOn(privateSandbox, "executeRawUnserialized")
      .mockImplementation(async () => {
        expect(await readFile(file, "utf8")).toBe("one")
        return { output: "executed", exitCode: 0, truncated: false }
      })
    const queued = deferred()
    const original = fileOperations.withWorkspaceExecution
    vi.spyOn(fileOperations, "withWorkspaceExecution").mockImplementation(function observe<T>(
      workspace: string,
      access: "read" | "write" | "search",
      operation: () => Promise<T>,
      signal?: AbortSignal
    ) {
      const result = original(workspace, access, operation, signal)
      if (access === "write") queued.resolve()
      return result
    })
    const shell = second.execute("git status")
    await queued.promise
    expect(execute).not.toHaveBeenCalled()
    hold.release.resolve()
    await edit
    expect((await shell).exitCode).toBe(0)
    expect(execute).toHaveBeenCalledTimes(1)
    expect(await readFile(file, "utf8")).toBe("one")
  })

  function runFileScript(root: string, script: string, signal: AbortSignal) {
    const parsed = validateWorkflowScript(script)
    const now = new Date().toISOString()
    const store = createWorkflowRunStore({
      workspacePath: root,
      threadId: "file-test",
      initial: {
        version: 1,
        runId: generateWorkflowRunId(),
        threadId: "file-test",
        workflowName: "files",
        script,
        scriptSha256: sha256Hex(script),
        status: "running",
        phases: [],
        currentPhase: null,
        agents: [],
        worktrees: [],
        logs: [],
        journal: [],
        stats: {
          agentsTotal: 0,
          agentsCached: 0,
          agentsFailed: 0,
          outputTokens: 0,
          durationMs: 0
        },
        startedAt: now,
        updatedAt: now
      }
    })
    const workflow = runWorkflowEngine({
      parsed,
      runStore: store,
      workspacePath: root,
      agentProfiles: [],
      signal,
      emit: () => {},
      subagentRunner: async () => {
        throw new Error("No model call expected")
      }
    })
    return { workflow, store }
  }

  it("closes child timers independently while allowing the parent to keep writing", async () => {
    const { root, file } = await fixture()
    await writeFile(join(root, "child.workflow.js"), `
      export const meta = { name: "child", description: "test" }
      await writeFile("child.txt", "saved")
      setTimeout(() => writeFile("late.txt", "unexpected"), 10)
    `)
    const { workflow } = runFileScript(root, `
      export const meta = { name: "files", description: "test" }
      await workflow({ scriptPath: "child.workflow.js" })
      await new Promise(resolve => setTimeout(resolve, 60))
      await writeFile("a.txt", "parent")
    `, new AbortController().signal)
    expect((await workflow).status).toBe("completed")
    expect(await readFile(file, "utf8")).toBe("parent")
    expect(await readFile(join(root, "child.txt"), "utf8")).toBe("saved")
    expect(existsSync(join(root, "late.txt"))).toBe(false)
  })

  it("drains a detached child's first write without accepting more after the parent returns", async () => {
    const { root, file } = await fixture()
    const entered = deferred()
    const release = deferred()
    releases.push(release.resolve)
    await writeFile(join(root, "child.workflow.js"), `
      export const meta = { name: "child", description: "test" }
      await writeFile("a.txt", "child")
      await writeFile("late.txt", "unexpected")
    `)
    const write = fs.writeFile.bind(fs)
    vi.spyOn(fs, "writeFile").mockImplementation(async (...args) => {
      if (args[0] === file) {
        entered.resolve()
        await release.promise
      }
      return write(...args)
    })
    const { workflow } = runFileScript(root, `
      export const meta = { name: "files", description: "test" }
      workflow({ scriptPath: "child.workflow.js" })
      while (!(await exists("ready.txt"))) await new Promise(resolve => setTimeout(resolve, 5))
    `, new AbortController().signal)
    await entered.promise
    await writeFile(join(root, "ready.txt"), "return")
    await new Promise(resolve => setTimeout(resolve, 80))
    release.resolve()
    expect((await workflow).status).toBe("completed")
    expect(await readFile(file, "utf8")).toBe("child")
    expect(existsSync(join(root, "late.txt"))).toBe(false)
  })

  it("stops new script timers and writes on return while draining work already started", async () => {
    const { root, file } = await fixture()
    const entered = deferred(), release = deferred()
    releases.push(release.resolve)
    const write = fs.writeFile.bind(fs)
    const seen: unknown[] = []
    vi.spyOn(fs, "writeFile").mockImplementation(async (...args) => {
      if (args[0] === file) {
        entered.resolve()
        await release.promise
      }
      if (String(args[0]).endsWith(".txt")) seen.push(args[0])
      return write(...args)
    })
    const { workflow } = runFileScript(root, `
      export const meta = { name: "files", description: "test" }
      await new Promise(resolve => setTimeout(resolve, 1))
      setTimeout(() => writeFile("late.txt", "unexpected"), 25)
      writeFile("a.txt", "saved").then(() => writeFile("later.txt", "unexpected"))
    `, new AbortController().signal)
    await entered.promise
    await new Promise(resolve => setTimeout(resolve, 80))
    release.resolve()
    expect((await workflow).status).toBe("completed")
    expect(seen).toEqual([file])
    expect(await readFile(file, "utf8")).toBe("saved")
  })

  it.each(["read", "write"] as const)("does not start workflow %s after a late stat", async access => {
    const { root, file } = await fixture()
    const entered = deferred()
    const release = deferred()
    releases.push(release.resolve)
    const controller = new AbortController()
    const stat = fs.stat.bind(fs)
    vi.spyOn(fs, "stat").mockImplementation(async (...args) => {
      const result = await stat(...args)
      if (args[0] === file && !args[1]) {
        entered.resolve()
        await release.promise
      }
      return result
    })
    const io = vi.spyOn(fs, access === "write" ? "writeFile" : "readFile")
    const body = access === "write" ? 'await writeFile("a.txt", "late")' : 'await readFile("a.txt")'
    const { workflow } = runFileScript(root,
      'export const meta = { name: "files", description: "test" }\n' + body, controller.signal)
    await entered.promise
    controller.abort()
    expect((await workflow).status).toBe("aborted")
    release.resolve()
    await new Promise<void>(resolve => setImmediate(resolve))
    expect(io.mock.calls.some(([target]) => target === file)).toBe(false)
    expect(await readFile(file, "utf8")).toBe("zero")
  })

  it.each(["mkdir", "write", "unawaited"] as const)(
    "settles workflow file mutations before publishing a terminal state (%s)",
    async stage => {
      const { root, file } = await fixture()
      const controller = new AbortController()
      const entered = deferred()
      const release = deferred()
      releases.push(release.resolve)
      const write = fs.writeFile.bind(fs)
      const mkdir = fs.mkdir.bind(fs)
      const pause = async () => {
        entered.resolve()
        await release.promise
      }
      vi.spyOn(fs, "mkdir").mockImplementation(async (...args) => {
        if (stage === "mkdir" && args[0] === root) await pause()
        return mkdir(...args)
      })
      vi.spyOn(fs, "writeFile").mockImplementation(async (...args) => {
        if (stage !== "mkdir" && args[0] === file) await pause()
        return write(...args)
      })
      const prefix = stage === "unawaited" ? "" : "await "
      const { workflow, store } = runFileScript(root,
        'export const meta = { name: "files", description: "test" }\n' +
          prefix + 'writeFile("a.txt", "script")', controller.signal)
      const publishing = vi.spyOn(store, "persistFullResult")
      await entered.promise
      if (stage !== "unawaited") controller.abort()
      await new Promise<void>(resolve => setImmediate(() => setImmediate(resolve)))
      const during = publishing.mock.calls.length
      release.resolve()
      expect((await workflow).status).toBe(stage === "unawaited" ? "completed" : "aborted")
      expect(during).toBe(0)
      expect(await readFile(file, "utf8")).toBe(stage === "mkdir" ? "zero" : "script")
    }
  )

  it.each(["read", "write"] as const)(
    "coordinates workflow %s with an active sandbox edit",
    async (access) => {
      const { root, file, first } = await fixture()
      const hold = holdEdit(first)
      const edit = first.edit(file, "zero", "one")
      await hold.entered.promise
      const script = `export const meta = { name: "files", description: "test" }
${access === "read" ? 'return await readFile("a.txt")' : 'await writeFile("a.txt", "script"); return "script"'}`
      const controller = new AbortController()
      const queued = deferred()
      let operationStarted = false
      const original = AsyncRWLock.prototype[access]
      vi.spyOn(AsyncRWLock.prototype, access).mockImplementation(function observe<T>(
        this: AsyncRWLock,
        operation: () => Promise<T>,
        signal?: AbortSignal
      ) {
        const result = original.call(
          this,
          async () => {
            operationStarted = true
            return operation()
          },
          signal
        ) as Promise<T>
        queued.resolve()
        return result
      })
      const { workflow } = runFileScript(root, script, controller.signal)
      await queued.promise
      expect(operationStarted).toBe(false)
      hold.release.resolve()
      await edit
      const expected = access === "read" ? "one" : "script"
      expect(await workflow).toMatchObject({ status: "completed", result: expected })
      expect(await readFile(file, "utf8")).toBe(expected)
    }
  )

  it.each(["shell", "grep"] as const)("keeps %s out of a truncated file write", async (kind) => {
    const { file, first, second } = await fixture()
    // Pause the editor's actual mutation. An external truncate before it opens
    // the write handle must now be treated as an edit conflict.
    const hold = { entered: deferred(), release: deferred() }
    releases.push(hold.release.resolve)
    const open = fs.open.bind(fs)
    vi.spyOn(fs, "open").mockImplementation(async (...args) => {
      const fd = await open(...args)
      if (args[0] === file) {
        const truncate = fd.truncate.bind(fd)
        vi.spyOn(fd, "truncate").mockImplementationOnce(async size => {
          await truncate(size)
          hold.entered.resolve()
          await hold.release.promise
        })
      }
      return fd
    })
    const edit = first.edit(file, "zero", "one")
    await hold.entered.promise
    expect(await readFile(file, "utf8")).toBe("")
    const queued = vi.spyOn(fileOperations.WorkspaceAdmission.prototype, "enterWorkspace")
    const target = second as unknown as {
      executeRawUnserialized: () => Promise<{
        output: string
        exitCode: number
        truncated: boolean
      }>
      ripgrepSearch: () => Promise<Record<string, Array<[number, string]>>>
    }
    const shellRead = vi.spyOn(target, "executeRawUnserialized").mockImplementation(async () => ({
      output: await readFile(file, "utf8"),
      exitCode: 0,
      truncated: false
    }))
    const grepRead = vi.spyOn(target, "ripgrepSearch").mockImplementation(async () => ({
      [file]: [[1, await readFile(file, "utf8")]]
    }))
    const reading = kind === "shell" ? second.execute("cat a.txt") : second.grepRaw("one", file)
    await vi.waitFor(() => expect(queued).toHaveBeenCalledOnce())
    expect(shellRead).not.toHaveBeenCalled()
    expect(grepRead).not.toHaveBeenCalled()
    hold.release.resolve()
    expect((await edit).error).toBeUndefined()
    const result = await reading
    if (kind === "shell") expect(result).toMatchObject({ output: "one", exitCode: 0 })
    else expect(result).toEqual([{ path: file, line: 1, text: "one" }])
  })
})
