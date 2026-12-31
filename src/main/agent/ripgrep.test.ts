import { delimiter, join, sep } from "node:path"
import { tmpdir } from "node:os"
import { afterEach, expect, it, vi } from "vitest"
import { ensureBundledMacRipgrepOnPath } from "./ripgrep"

const execFile = vi.hoisted(() => vi.fn())
vi.mock("node:child_process", () => ({ execFile }))

afterEach(() => {
  vi.unstubAllEnvs()
  execFile.mockReset()
})

it("shares the bounded probe and keeps concurrent PATH additions", async () => {
  const directory = join(tmpdir(), "rg-working")
  const binary = join(directory, "rg")
  const existing = join(tmpdir(), "system-bin")
  vi.stubEnv("PATH", [existing, directory].join(delimiter))

  const first = ensureBundledMacRipgrepOnPath(binary)
  const second = ensureBundledMacRipgrepOnPath(binary)
  expect(execFile).toHaveBeenCalledExactlyOnceWith(
    binary,
    ["--version"],
    { timeout: 2000, killSignal: "SIGKILL", maxBuffer: 16_384 },
    expect.any(Function)
  )
  expect(process.env.PATH).toBe([existing, directory].join(delimiter))
  const concurrent = join(tmpdir(), "other-tool")
  process.env.PATH += delimiter + concurrent
  execFile.mock.calls[0][3](null, "ripgrep 15.1.0\n")

  expect(await Promise.all([first, second])).toEqual([true, true])
  expect(process.env.PATH).toBe([directory, existing, concurrent].join(delimiter))
})

it.each(["ENOENT", "SIGKILL", "exit 2", "unrecognized version"])(
  "excludes the bundled directory when the probe reports %s",
  async (failure) => {
    const directory = join(tmpdir(), `rg-failed-${failure}`)
    const installed = join(tmpdir(), "installed-rg")
    vi.stubEnv("PATH", [directory + sep, installed, directory].join(delimiter))
    execFile.mockImplementation((_binary, _args, _options, callback) => {
      if (failure === "unrecognized version") callback(null, "unrecognized output")
      else callback(new Error(failure), "")
    })

    expect(await ensureBundledMacRipgrepOnPath(join(directory, "rg"))).toBe(false)
    expect(process.env.PATH).toBe(installed)
    expect(await ensureBundledMacRipgrepOnPath(join(directory, "rg"))).toBe(false)
    expect(execFile).toHaveBeenCalledTimes(1)
  }
)
