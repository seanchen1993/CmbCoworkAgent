import { afterEach, beforeEach, expect, it, vi } from "vitest"
import { promisify } from "node:util"

const io = vi.hoisted(() => ({
  select: vi.fn(),
  realpath: vi.fn(),
  stat: vi.fn(),
  access: vi.fn()
}))
vi.mock("node:fs/promises", () => io)
vi.mock("node:child_process", () => ({
  execFile: Object.assign(vi.fn(), { [promisify.custom]: io.select })
}))

const platform = Object.getOwnPropertyDescriptor(process, "platform")!
const shim = "/usr/bin/git"
const tools = "/Library/Developer/CommandLineTools"

beforeEach(() => {
  vi.resetModules()
  vi.resetAllMocks()
  Object.defineProperty(process, "platform", { ...platform, value: "darwin" })
  vi.stubEnv("PATH", "/usr/bin")
  io.realpath.mockImplementation(async (file) => file)
  io.stat.mockImplementation(async (file) => ({
    isFile: () => true,
    dev: 1n,
    ino: file === shim ? 1n : 2n
  }))
  io.access.mockResolvedValue(undefined)
})
afterEach(() => {
  Object.defineProperty(process, "platform", platform)
  vi.unstubAllEnvs()
  vi.restoreAllMocks()
})

it("coalesces missing-tool probes, never retries an absent Git until the app restarts", async () => {
  const { backgroundGitExecutable } = await import("./background-git")
  io.select.mockRejectedValueOnce(
    Object.assign(new Error("no active developer directory"), { code: 2 })
  )
  const results = await Promise.allSettled(Array.from({ length: 30 }, backgroundGitExecutable))
  for (const r of results)
    expect(r).toMatchObject({ status: "rejected", reason: { code: "ENOENT" } })
  await expect(backgroundGitExecutable()).rejects.toMatchObject({ code: "ENOENT" })
  expect(io.select).toHaveBeenCalledTimes(1)
  expect(io.select).toHaveBeenCalledWith(
    "/usr/bin/xcode-select",
    ["--print-path"],
    expect.anything()
  )
  vi.spyOn(Date, "now").mockReturnValue(Date.now() + 61_000)
  io.select.mockResolvedValue({ stdout: tools + "\n" })
  vi.stubEnv("DEVELOPER_DIR", tools)
  io.realpath.mockClear()
  io.stat.mockClear()
  await expect(backgroundGitExecutable()).rejects.toMatchObject({ code: "ENOENT" })
  expect(io.realpath).not.toHaveBeenCalled()
  expect(io.stat).not.toHaveBeenCalled()
  expect(io.select).toHaveBeenCalledTimes(1)

  vi.resetModules()
  const restarted = await import("./background-git")
  expect(await restarted.backgroundGitExecutable()).toBe(tools + "/usr/bin/git")
  expect(io.select).toHaveBeenCalledTimes(2)
})

it("retries a timed out installation check without requiring an app restart", async () => {
  io.select.mockRejectedValueOnce(Object.assign(new Error("timed out"), { killed: true }))
  const { findBackgroundGitExecutable } = await import("./background-git")
  expect(await findBackgroundGitExecutable()).toBeNull()
  vi.spyOn(Date, "now").mockReturnValue(Date.now() + 61_000)
  io.select.mockResolvedValue({ stdout: tools })
  expect(await findBackgroundGitExecutable()).toBe(tools + "/usr/bin/git")
  expect(io.select).toHaveBeenCalledTimes(2)
})

it("skips aliases to the launcher and uses a standalone Git later on PATH", async () => {
  vi.stubEnv("PATH", "/usr/local/bin:/usr/bin:/opt/homebrew/bin")
  io.realpath.mockImplementation(async (file) => (file === "/opt/homebrew/bin/git" ? file : shim))
  const { backgroundGitExecutable } = await import("./background-git")
  expect(await backgroundGitExecutable()).toBe("/opt/homebrew/bin/git")
  expect(io.select).not.toHaveBeenCalled()
})

it("recognizes a hard link to the system launcher even under a different name", async () => {
  vi.stubEnv("PATH", "/custom/bin")
  io.stat.mockResolvedValue({ isFile: () => true, dev: 1n, ino: 1n })
  io.select.mockRejectedValue(new Error("no developer tools"))
  const { findBackgroundGitExecutable } = await import("./background-git")
  expect(await findBackgroundGitExecutable()).toBeNull()
})

it("rejects a stale developer directory", async () => {
  io.select.mockResolvedValue({ stdout: tools })
  io.access.mockImplementation(async (file) => {
    if (file !== shim) throw Object.assign(new Error("not executable"), { code: "EACCES" })
  })
  const { findBackgroundGitExecutable } = await import("./background-git")
  expect(await findBackgroundGitExecutable()).toBeNull()
})

it("rejects a selected tool that points back to the launcher", async () => {
  io.select.mockResolvedValue({ stdout: tools })
  const { findBackgroundGitExecutable } = await import("./background-git")
  io.realpath.mockResolvedValue(shim)
  expect(await findBackgroundGitExecutable()).toBeNull()
})

it.each(["win32", "linux"])("keeps normal Git lookup on %s", async (value) => {
  Object.defineProperty(process, "platform", { ...platform, value })
  const { backgroundGitExecutable } = await import("./background-git")
  expect(await backgroundGitExecutable()).toBe("git")
  expect(io.realpath).not.toHaveBeenCalled()
  expect(io.select).not.toHaveBeenCalled()
})
