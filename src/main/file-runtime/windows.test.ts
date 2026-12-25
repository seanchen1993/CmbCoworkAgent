import { describe, it, expect } from "vitest"
import { join } from "node:path"
import { mkdtemp, mkdir, readdir, rm, writeFile, cp } from "node:fs/promises"
import { tmpdir } from "node:os"
import {
  reclaimWindowsJobs,
  protectWindowsDirectory,
  runWindowsProgram,
  windowsSandboxAvailable
} from "./windows"
import { programErrorCode } from "./runner"

it("never advertises the LPAC launcher outside Windows x64", () => {
  if (process.platform !== "win32" || process.arch !== "x64")
    expect(windowsSandboxAvailable()).toBe(false)
})

// Opt in with a local standalone CPython tree with python.exe at its root.
// Copy it, so granting the disposable SIDs never modifies the source runtime.
describe.skipIf(!process.env.CMB_WINDOWS_TEST_PYTHON || process.platform !== "win32")(
  "Windows LPAC",
  () => {
    it("separates inputs, runtime, host and verification, blocks network and descendants, and cancels", async () => {
      const dir = await mkdtemp(join(tmpdir(), "cmb-lpac-test-"))
      try {
        await protectWindowsDirectory(dir)
        const root = join(dir, "B")
        await cp(process.env.CMB_WINDOWS_TEST_PYTHON!, root, { recursive: true })
        const extra = join(dir, "C")
        await mkdir(extra)
        const privateFile = join(extra, "sample_extra.py")
        await writeFile(privateFile, "value = 42")
        const runtime = { root, python: join(root, "python.exe"), generation: "test" }
        const run = (source: string, signal = new AbortController().signal) =>
          runWindowsProgram(
            runtime,
            {
              inputs: [{ as: "a", bytes: Buffer.from("data"), format: "txt" }],
              outputs: [{ key: "b", format: "json" }],
              source
            },
            signal
          )
        const result = await run(`
from filekit import inputs,output,report
import os,sys,socket,subprocess,tempfile
from pathlib import Path
def denied(op):
    try: op()
    except OSError as e:
        assert isinstance(e,PermissionError) or e.winerror == 367
        return
    raise Exception()
denied(lambda: Path(${JSON.stringify(privateFile)}).read_bytes())
denied(lambda: inputs["a"].write_bytes(b"x"))
denied(lambda: Path(sys.executable).with_name("bad").write_bytes(b"x"))
denied(lambda: subprocess.run([sys.executable,"-V"]))
denied(lambda: socket.socket().bind(("0.0.0.0",0)))
denied(lambda: socket.create_connection(("127.0.0.1",1),1))
assert inputs["a"].read_text() == "data"
with tempfile.TemporaryFile() as f: f.write(b"scratch")
output("b").write_text("[1]")
report({"passed":True})`)
        expect(result.report).toEqual({ passed: true })
        expect(Buffer.from(result.artifacts[0].bytes).toString()).toBe("[1]")
        expect(
          await run('import filekit; filekit.output("b").write_text("invalid")').catch(
            programErrorCode
          )
        ).toBe("verification_failed")
        const loaded = await runWindowsProgram(
          { ...runtime, extra },
          {
            inputs: [],
            outputs: [],
            source: "import filekit,sample_extra; filekit.report(sample_extra.value)"
          },
          new AbortController().signal
        )
        expect(loaded.report).toBe(42)
        const controller = new AbortController()
        const timer = setTimeout(() => controller.abort(), 3000)
        try {
          expect(await run("while True: pass", controller.signal).catch(programErrorCode)).toBe(
            "cancelled"
          )
        } finally {
          clearTimeout(timer)
        }
      } finally {
        await rm(dir, { recursive: true, force: true, maxRetries: 4 })
      }
    }, 90000)
  }
)
it.skipIf(process.platform !== "win32")(
  "collects only private marked dead Windows jobs and snapshots",
  async () => {
    const parent = await mkdtemp(join(tmpdir(), "cmb-win-test-"))
    const names = [
      "job-777701-aBCdE1",
      "snapshot-777702-aBCdE2",
      "job-777703-aBCdE3",
      "job-777704-aBCdE4",
      "job-777705-aBCdE5",
      "job-" + process.pid + "-aBCdE6"
    ].map((id) => "cmb-win-v1-" + id)
    try {
      for (const [i, name] of names.entries()) {
        const dir = join(parent, name)
        await mkdir(dir)
        if (i !== 4) await protectWindowsDirectory(dir)
        await writeFile(join(dir, ".owner"), i === 2 ? "wrong" : name)
        if (i === 0) await writeFile(join(dir, "report"), "null")
        if (i === 1) {
          await mkdir(join(dir, "B"))
          await mkdir(join(dir, "job-abc123"))
          await writeFile(join(dir, "job-abc123", "report"), "null")
        }
        if (i === 3) await writeFile(join(dir, "unrelated"), "keep")
      }
      await reclaimWindowsJobs(parent)
      expect((await readdir(parent)).sort()).toEqual(names.slice(2).sort())
    } finally {
      await rm(parent, { recursive: true, force: true, maxRetries: 3 })
    }
  },
  30000
)
