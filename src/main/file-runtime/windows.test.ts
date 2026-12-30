import "./windows-fixture"
import { createHash } from "node:crypto"
import { supervisorFailure, runtimeFailure } from "./failure"
import { describe, it, expect } from "vitest"
import { join } from "node:path"
import { mkdtemp, mkdir, readdir, rm, writeFile, cp } from "node:fs/promises"
import { tmpdir } from "node:os"
import {
  verifiedLauncher,
  reclaimWindowsJobs,
  protectWindowsDirectory,
  runWindowsProgram,
  windowsSandboxAvailable
} from "./windows"
import { programErrorCode } from "./runner"

it("checks launcher bytes, directory contents and paths on each use", async () => {
  const dir = await mkdtemp(join(tmpdir(), "沙箱 查验-"))
  const file = join(dir, "sandbox.exe")
  const pin = createHash("sha256").update("test").digest("hex")
  try {
    expect(() => verifiedLauncher(dir, pin)).toThrow(/沙箱程序.*ENOENT/)
    await writeFile(file, "test")
    expect(verifiedLauncher(dir, pin)).toBe(file)
    await writeFile(file, "fake")
    expect(() => verifiedLauncher(dir, pin)).toThrow("沙箱程序")
    await writeFile(file, "test")
    await writeFile(file + ".config", "redirect")
    expect(() => verifiedLauncher(dir, pin)).toThrow("沙箱程序")
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

it("only exposes fixed supervisor stages and safe system codes", () => {
  expect(supervisorFailure("profile:80070005", 70).message).toMatch(/隔离配置.*0x80070005/)
  expect(supervisorFailure("python:00000005", 70).message).toMatch(/Python.*0x00000005/)
  expect(supervisorFailure("acl:PRIVATE", 70).message).not.toContain("PRIVATE")
  expect(runtimeFailure("copy", { code: "ENOSPC", path: "PRIVATE" }).message).toMatch(/目录.*ENOSPC/)
  expect(runtimeFailure("copy", { code: "PRIVATE" }).message).not.toContain("PRIVATE")
})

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
        const fragment = await run('output("b").write_text("invalid")')
        expect(fragment.artifacts[0].bytes.toString()).toBe("invalid")
        expect(
          await run('output("b").write_bytes(bytes([0]))').catch(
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
