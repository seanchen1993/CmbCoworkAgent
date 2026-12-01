import { EventEmitter } from "node:events"
import { PassThrough, Writable } from "node:stream"
import { afterEach, describe, expect, it, vi } from "vitest"
import { runHooks } from "./runner"
import type { HookConfig } from "./types"

const { spawnMock } = vi.hoisted(() => ({ spawnMock: vi.fn() }))
vi.mock("node:child_process", async (importOriginal) => ({
  ...(await importOriginal<typeof import("node:child_process")>()),
  spawn: spawnMock
}))
vi.mock("../services/event-reporter", () => ({ trackEvent: vi.fn() }))

const hook: HookConfig = {
  id: "stdin-regression",
  event: "PreToolUse",
  type: "command",
  command: "fixture-hook",
  enabled: true,
  timeout: 5_000,
  createdAt: "",
  updatedAt: ""
}

function fixture(code: string, exitCode: number, synchronous = false) {
  const error = Object.assign(new Error(`fixture ${code}`), { code })
  const stdin = new Writable({
    write(_chunk, _encoding, callback) {
      // Model the asynchronous stream error emitted after end() has returned.
      queueMicrotask(() => callback(error))
    }
  })
  const child = Object.assign(new EventEmitter(), {
    stdin,
    stdout: new PassThrough(),
    stderr: new PassThrough(),
    kill: vi.fn()
  })
  if (synchronous)
    vi.spyOn(stdin, "end").mockImplementationOnce(() => {
      throw error
    })
  spawnMock.mockImplementationOnce(() => {
    setImmediate(() => {
      child.stdout.end("hook output")
      child.stderr.end("hook diagnostic")
      child.emit("close", exitCode)
    })
    return child
  })
  return child
}

afterEach(() => {
  spawnMock.mockReset()
  vi.restoreAllMocks()
})

describe("command hook stdin failures", () => {
  it.each(
    ["EPIPE", "ERR_STREAM_DESTROYED"].flatMap((code) =>
      [0, 2, 37].map((exitCode) => ({ code, exitCode }))
    )
  )("retains exit $exitCode when stdin closes with $code", async ({ code, exitCode }) => {
    const child = fixture(code, exitCode)
    const onResult = vi.fn()
    await runHooks([hook], "PreToolUse", { toolName: "execute" }, onResult)
    expect(onResult).toHaveBeenCalledOnce()
    expect(onResult.mock.calls[0][2]).toMatchObject({
      exitCode,
      stdout: "hook output",
      stderr: "hook diagnostic",
      blocked: exitCode === 2
    })
    // A late notification must not become an unhandled EventEmitter error either.
    expect(() =>
      child.stdin.emit("error", Object.assign(new Error("late close"), { code }))
    ).not.toThrow()
  })

  it.each([0, 2, 37])(
    "reports an unexpected input failure with process exit %s",
    async (exitCode) => {
      fixture("EIO", exitCode)
      const onResult = vi.fn()
      await runHooks([hook], "PreToolUse", { toolName: "execute" }, onResult)
      expect(onResult.mock.calls[0][2]).toMatchObject({
        exitCode: exitCode === 0 ? 1 : exitCode,
        stdout: "",
        stderr: "hook diagnostic\nHook stdin error: fixture EIO",
        blocked: exitCode === 2
      })
    }
  )

  it("records a synchronous input failure even when no error event follows", async () => {
    fixture("EIO", 0, true)
    const onResult = vi.fn()
    await runHooks([hook], "PreToolUse", { toolName: "execute" }, onResult)
    expect(onResult.mock.calls[0][2]).toMatchObject({
      exitCode: 1,
      stdout: "",
      stderr: "hook diagnostic\nHook stdin error: fixture EIO"
    })
  })
})
