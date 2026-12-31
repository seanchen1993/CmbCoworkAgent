import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { LocalSandbox } from "./local-sandbox"

describe.skipIf(process.platform === "win32")("LocalSandbox grep with a degraded ripgrep", () => {
  let root: string
  let bin: string
  let workspace: string
  let file: string
  let backend: LocalSandbox

  beforeEach(async () => {
    root = await realpath(await mkdtemp(join(tmpdir(), "cmb-grep-")))
    bin = join(root, "bin")
    workspace = join(root, "workspace")
    await Promise.all([mkdir(bin), mkdir(workspace)])
    file = join(workspace, "sample.txt")
    await writeFile(file, "needle\n")
    vi.stubEnv("PATH", bin)
    backend = new LocalSandbox({ rootDir: workspace, windowsSandbox: "none" })
  })

  afterEach(async () => {
    vi.unstubAllEnvs()
    await rm(root, { recursive: true, force: true })
  })

  async function fakeRipgrep(script: string): Promise<void> {
    await writeFile(join(bin, "rg"), `#!/bin/sh\n${script}\n`, { mode: 0o755 })
  }

  it.each([
    ["a missing executable", null],
    ["a failed exit", "exit 2"],
    ["signal termination", 'kill -TERM "$$"']
  ])("falls back to a directory search after %s", async (_description, script) => {
    if (script) await fakeRipgrep(script)
    expect(await backend.grepRaw("needle", "/", "*.txt")).toEqual([
      { path: file, line: 1, text: "needle" }
    ])
  })

  it("falls back when the backend reports a search timeout", async () => {
    const internals = backend as unknown as { ripgrepSearch: () => Promise<null> }
    vi.spyOn(internals, "ripgrepSearch").mockRejectedValueOnce(
      Object.assign(new Error("ripgrep timed out"), { code: "ETIMEDOUT" })
    )
    expect(await backend.grepRaw("needle", "/")).toEqual([{ path: file, line: 1, text: "needle" }])
  })

  it("keeps directory misses and still decodes a single UTF-16 file", async () => {
    await fakeRipgrep("exit 1")
    const line = "needle 雪"
    await writeFile(file, Buffer.from(`\uFEFF${line}\n`, "utf16le"))
    expect(await backend.grepRaw("needle", "/")).toEqual([])
    expect(await backend.grepRaw("needle", file)).toEqual([{ path: file, line: 1, text: line }])
  })
})
