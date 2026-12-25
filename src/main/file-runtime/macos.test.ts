import { describe, expect, it, vi } from "vitest"
import { readdir, readFile, realpath } from "node:fs/promises"
import { tmpdir } from "node:os"
import { resolve } from "node:path"

import { macosSandboxArgs, macosSandboxAvailable } from "./macos"

const runtime = {
  generation: "test",
  root: '/private/tmp/") (allow default) ;',
  python: "/private/tmp/B/bin/python3",
  extra: "/private/tmp/C"
}

describe("macOS Seatbelt policy", () => {
  it("keeps paths out of the profile and only permits exec of the staged interpreter", () => {
    const args = macosSandboxArgs(runtime, "/private/job", ["in0.txt"], ["out0.txt"], false)
    const policy = args.at(-1)!
    expect(policy).toContain("(deny default)")
    expect(policy).not.toMatch(/allow default|process-fork|network|mach-lookup|file-write\*/)
    expect(policy).not.toContain("/private/")
    expect(args).toContain("P0=" + runtime.root)
    expect(args).toContain("P2=" + runtime.extra)
    const exec = /\(allow process-exec \(literal \(param "(P\d+)"\)\)\)/.exec(policy)
    expect(args).toContain(exec?.[1] + "=" + runtime.python)
    const row = policy.split("\n").find((line) => line.startsWith("(allow file-write-data "))!
    expect(
      [...row.matchAll(/"(P\d+)"/g)].map(
        ([, key]) => args.find((arg) => arg.startsWith(key + "="))?.split("=")[1]
      )
    ).toEqual([expect.stringMatching(/report$/), expect.stringMatching(/out0.txt$/)])
  })

  it("never exposes inputs, scratch, report or write privileges to verification", () => {
    const args = macosSandboxArgs(
      { ...runtime, extra: undefined },
      "/private/job",
      ["in0.txt"],
      ["out0.txt"],
      true
    )
    expect(args.join(" ")).not.toMatch(/in0|scratch|report|file-write|\/tmp\/C/)
    expect(args.join(" ")).toContain("out0.txt")
  })

  it.skipIf(process.platform === "darwin" && process.arch === "arm64")(
    "fails closed elsewhere",
    () => {
      expect(macosSandboxAvailable()).toBe(false)
    }
  )
})

it.skipIf(process.platform !== "darwin" || process.env.CMB_TEST_FILE_SANDBOX !== "1")(
  "confines the real interpreter and cleans private jobs",
  async () => {
    vi.stubGlobal(
      "__CMB_RUNTIME_PUBLIC_KEY__",
      await readFile(process.env.CMB_FILE_RUNTIME_PUBLIC_KEY!, "utf8")
    )
    const { runFileProgram } = await import("./runner")
    const root = resolve("resources/file-runtime/stage")
    const { resolveRuntime } = await import("./environment")
    const workspaceFile = await realpath("package.json")
    const jobs = async () =>
      (await readdir(tmpdir()))
        .filter((name) => name.startsWith("cmb-file-v1-macos-" + process.pid + "-"))
        .sort()
    const before = await jobs()
    const source = [
      "import os, socket, sys, tempfile",
      "from filekit import report",
      "for attempt in [lambda: open(" + JSON.stringify(workspaceFile) + "),",
      "                lambda: socket.socket().bind(('127.0.0.1',0)),",
      "                lambda: os.posix_spawn(sys.executable,[sys.executable,'-V'],{}),",
      "                lambda: os.posix_spawn('/bin/sh',['sh','-c','true'],{})]:",
      "    try: attempt()",
      "    except PermissionError: continue",
      "    raise AssertionError()",
      "with tempfile.NamedTemporaryFile() as scratch: scratch.write(b'ok')",
      "report('ok')"
    ].join("\n")
    const result = await runFileProgram(
      await resolveRuntime(root),
      { source, inputs: [], outputs: [] },
      new AbortController().signal
    )
    expect(result.report).toBe("ok")
    expect(await jobs()).toEqual(before)
  },
  45000
)
