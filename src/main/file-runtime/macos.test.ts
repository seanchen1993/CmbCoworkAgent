import { describe, expect, it, vi } from "vitest"
import { spawnSync } from "node:child_process"
import { mkdir, mkdtemp, readdir, readFile, realpath, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { resolve } from "node:path"

import { sandbox } from "./platform"
import { withRuntimeSnapshot } from "./trust"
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
    expect(policy).toContain('(allow file-read* (literal "/"))')
    expect(policy).not.toContain('(subpath "/")')
    expect(policy).toContain('(sysctl-name "kern.hostname")')
    expect(policy).toContain('(sysctl-name "kern.version")')
    expect(policy).not.toMatch(/sysctl-name-prefix "kern\.|kern\.bootargs|security\.mac/)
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

// Use a fixed startup probe with no attachments. Keep stderr out of real file jobs.
it.runIf(process.platform === "darwin" && process.env.CMB_TEST_FILE_SANDBOX === "1")(
  "starts the signed snapshot under Seatbelt before executing file programs",
  async () => {
    vi.stubGlobal(
      "__CMB_RUNTIME_PUBLIC_KEY__",
      await readFile(process.env.CMB_FILE_RUNTIME_PUBLIC_KEY!, "utf8")
    )
    const { resolveRuntime } = await import("./environment")
    const runtime = await resolveRuntime(resolve("resources/file-runtime/stage"))
    await withRuntimeSnapshot(runtime, new AbortController().signal, async (sealed) => {
      const dir = await mkdtemp(resolve(await realpath(tmpdir()), "cmb-macos-probe-"))
      try {
        const scratch = resolve(dir, "scratch")
        await mkdir(scratch, { mode: 0o700 })
        const result = spawnSync(
          sandbox,
          [
            ...macosSandboxArgs(sealed, dir, [], [], false),
            sealed.python,
            "-I",
            "-B",
            "-S",
            "-c",
            "import os; os.uname(); import ctypes, json, pathlib, resource"
          ],
          {
            cwd: dir,
            timeout: 20000,
            encoding: "utf8",
            env: { LANG: "en_US.UTF-8", HOME: scratch, TMPDIR: scratch }
          }
        )
        expect(result.error).toBeUndefined()
        if (result.status !== 0 && process.env.GITHUB_ACTIONS === "true" && result.pid > 0) {
          // Only this fixed probe's denials on the disposable CI runner.
          const { stdout } = spawnSync(
            "/usr/bin/log",
            [
              "show",
              "--last",
              "15s",
              "--style",
              "compact",
              "--predicate",
              'eventMessage CONTAINS "(' +
                result.pid +
                ') deny" AND eventMessage CONTAINS "Sandbox:"'
            ],
            { encoding: "utf8", timeout: 5000 }
          )
          console.warn("Seatbelt startup", stdout?.slice(-2048))
        }
        expect(
          { status: result.status, signal: result.signal },
          result.stderr.slice(0, 1024)
        ).toEqual({ status: 0, signal: null })
      } finally {
        await rm(dir, { recursive: true, force: true })
      }
    })
  },
  45000
)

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
      "                lambda: os.listdir('/Users'),",
      "                lambda: open('/etc/hosts'),",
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
