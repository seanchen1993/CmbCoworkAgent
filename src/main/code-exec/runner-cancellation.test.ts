import type { ChildProcessWithoutNullStreams, SpawnOptionsWithoutStdio } from "node:child_process"
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { expect, it, vi } from "vitest"
import { LocalProcessRunner } from "./runner"

const test = vi.hoisted(() => ({
  root: "",
  child: undefined as ChildProcessWithoutNullStreams | undefined,
  abort: new AbortController()
}))
vi.mock("electron", () => ({ app: { getAppPath: () => test.root } }))
vi.mock("node:child_process", async (original) => {
  const childProcess = await original<typeof import("node:child_process")>()
  return {
    ...childProcess,
    spawn(command: string, args: string[], options: SpawnOptionsWithoutStdio) {
      test.child = childProcess.spawn(command, args, options)
      queueMicrotask(() => test.abort.abort())
      return test.child
    }
  }
})

it("cancels a real helper with a pending large stdin write without leaking a pipe error", async () => {
  test.root = mkdtempSync(join(tmpdir(), "mcp-code-exec-"))
  const resources = Object.getOwnPropertyDescriptor(process, "resourcesPath")
  try {
    if (!resources) Reflect.set(process, "resourcesPath", test.root)
    const dir = join(test.root, "out", "main")
    mkdirSync(dir, { recursive: true })
    writeFileSync(join(dir, "code-exec-helper.js"), "setTimeout(() => process.exit(1), 5000)")
    const runner = new LocalProcessRunner({
      invoke: vi.fn(),
      listTools: vi.fn(),
      getTool: vi.fn(),
      invalidate: vi.fn(),
      close: vi.fn()
    })
    const result = await runner.run({
      request: {
        code: "x".repeat(1024 * 1024),
        workspacePath: test.root,
        signal: test.abort.signal
      }
    })
    expect(test.child?.pid).toBeDefined()
    expect(result.ok).toBe(false)
    expect(result.error).toMatch(/abort/i)
    await vi.waitFor(() => expect(() => process.kill(test.child!.pid!, 0)).toThrow())
  } finally {
    test.child?.kill()
    if (!resources) Reflect.deleteProperty(process, "resourcesPath")
    rmSync(test.root, { recursive: true, force: true })
  }
})
