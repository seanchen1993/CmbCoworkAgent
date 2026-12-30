import "./windows-fixture"
import { createHash } from "node:crypto"
import fsp from "node:fs/promises"
import { tmpdir } from "node:os"
import { describe, it, expect, vi } from "vitest"
import {
  ProgramFailure,
  runPreparedProgram,
  reclaimFileJobs,
  canRunFileProgram,
  sandboxFailure,
  bubblewrapFailure,
  sandboxMs,
  programErrorCode,
  runFileProgram
} from "./runner"
import { createRuntimeDiscovery, resolveRuntime } from "./environment"
import { RuntimeCache, TurnSnapshots } from "./trust"
import { linuxStartupFailure } from "./failure"
import { resolve } from "node:path"

if (process.env.CMB_TEST_FILE_SANDBOX === "1")
  vi.stubGlobal(
    "__CMB_RUNTIME_PUBLIC_KEY__",
    await fsp.readFile(process.env.CMB_FILE_RUNTIME_PUBLIC_KEY!, "utf8")
  )
const root = resolve(process.env.CMB_TEST_FILE_RUNTIME_ROOT ?? "resources/file-runtime/stage")
const runtime =
  process.env.CMB_TEST_FILE_SANDBOX === "1"
    ? await resolveRuntime(root)
    : { generation: "test", root, python: resolve(root, "bin/python3") }
const input = { as: "left", format: "txt", bytes: Buffer.from("hello") }
const output = { key: "result", format: "csv" }
const request = { source: "pass", inputs: [input], outputs: [output] }
const signal = new AbortController().signal

it.each([
  ["bwrap: Creating new namespace failed", 1, "命名空间"],
  ["bwrap: loopback: Failed RTM_NEWADDR: Operation not permitted", 1, "AppArmor"],
  ["bwrap: capset failed: Operation not permitted", 1, "命名空间"],
  ["bwrap: setting up uid map", 1, "命名空间"],
  ["bwrap: setting up gid map", 1, "命名空间"],
  ["bwrap: error writing to setgroups", 1, "命名空间"],
  ["bwrap: Failed to make / slave", 1, "挂载"],
  ["bwrap: setting up newroot bind", 1, "挂载"],
  ["bwrap: Failed to make old root rprivate", 1, "挂载"],
  ["bwrap: pivot_root: Invalid argument", 1, "挂载"],
  ["error loading libcap.so.2", 127, "依赖"],
  ["untrusted", 70, "seccomp"],
  ["bwrap: execvp /base/bin/python3.12: Permission denied", 1, "执行权限"]
] as const)("redacts Linux startup diagnostics for %s", (raw, code, expected) => {
  const failure = linuxStartupFailure(raw + " /secret/xlsx PRIVATE", code)
  expect(failure.message).toContain(expected)
  expect(failure.message).not.toMatch(/PRIVATE|secret|xlsx|\/base/)
})

describe("file program boundary", () => {
  it("allows longer jobs and preserves the independent output check budget", () => {
    expect(sandboxMs(false)).toBe(300_000)
    expect(sandboxMs(true)).toBe(60_000)
    expect(sandboxFailure(75, false).message).toContain("脚本执行超过 300 秒")
    expect(sandboxFailure(75, true).message).toContain("输出安全检查超过 60 秒")
    expect(sandboxFailure(null, false, "SIGXCPU").message).toContain("CPU 时间上限 240 秒")
    expect(sandboxFailure(0xc0000044, true).message).toContain("CPU 上限 45 秒")
    expect(sandboxFailure(76, false).message).toContain("384 MiB")
    expect(sandboxFailure(77, false).message).toContain("64 MiB")
    expect(sandboxFailure(79, true).message).toContain("128 MiB")
    expect(sandboxFailure(78, false).message).toContain("临时空间")
    expect(sandboxFailure(71, true).message).toBe("verification_failed")
    expect(sandboxFailure(71, false).message).toBe("missing_module")
    expect(bubblewrapFailure(137, false, null).message).toContain("被系统终止")
    expect(bubblewrapFailure(152, false, null).message).toContain("CPU 时间上限 240 秒")
    expect(bubblewrapFailure(153, false, null).message).toContain("64 MiB")
    expect(sandboxFailure(137, false).message).toBe("program_error")
  })
  it.each([
    { ...request, inputs: [input, input] },
    { ...request, inputs: [{ ...input, format: "../txt" }] },
    { ...request, outputs: [output, output] },
    { ...request, outputs: [{ ...output, key: "../data" }] },
    { ...request, outputs: [{ ...output, format: "exe" }] }
  ])("rejects duplicate declarations, paths and undeclared formats", async (spec) => {
    expect(await runFileProgram(runtime, spec, signal).catch(programErrorCode)).toBe(
      "invalid_request"
    )
  })
  it("checks combined input bytes including repeated references before staging", async () => {
    const bytes = Buffer.alloc(34 * 1024 ** 2)
    const inputs = Array.from({ length: 31 }, (_, i) => ({ ...input, bytes, as: "in" + i }))
    expect(
      await runFileProgram(runtime, { ...request, inputs }, signal).catch(programErrorCode)
    ).toContain("limit_exceeded · 输入合计超过 1024 MiB")
  })
  it("rejects excess before staging", async () => {
    expect(
      await runFileProgram(runtime, { ...request, source: "一".repeat(50000) }, signal).catch(
        programErrorCode
      )
    ).toContain("limit_exceeded · 脚本超过 128 KiB")
  })
  it("never includes abort reason or arbitrary errors in diagnostics", async () => {
    expect(
      await runFileProgram(runtime, request, AbortSignal.abort("secret")).catch(programErrorCode)
    ).toBe("cancelled")
    expect(programErrorCode(new Error("secret"))).toBe("runtime_unavailable")
  })
  it.skipIf(canRunFileProgram())("fails closed on unsupported hosts", async () => {
    expect(await runFileProgram(runtime, request, signal).catch(programErrorCode)).toBe(
      "runtime_unavailable"
    )
  })
})

it("reclaims only marked dead jobs with private files and the same UID and PID namespace", async () => {
  const base = await fsp.mkdtemp(resolve(tmpdir(), "cmb-reclaim-"))
  const names = [
    "123-abc123",
    "124-abc123",
    "125-abc123",
    "126-abc123",
    "127-abc123",
    "128-abc123"
  ].map((id) => "cmb-file-v1-42-" + id)
  const realStat = fsp.lstat
  const kill = vi.spyOn(process, "kill").mockImplementation((pid, signal) => {
    expect(signal).toBe(0)
    if (pid === 124) return true
    throw Object.assign(Error(), { code: "ESRCH" })
  })
  try {
    for (const [index, name] of names.entries()) {
      const dir = resolve(base, name)
      await fsp.mkdir(dir, { mode: 0o700 })
      await fsp.writeFile(resolve(dir, ".owner"), index === 2 ? "wrong" : name)
      await fsp.writeFile(resolve(dir, index === 3 ? "unrelated" : "job"), "test")
    }
    // Model Linux ownership and permissions on Windows too.
    vi.spyOn(fsp, "lstat").mockImplementation((async (path: string) => {
      const stat = await realStat(path)
      stat.uid = path.includes("127-abc123") ? 2 : 1
      stat.mode = stat.mode & ~0o077
      if (path.includes("128-abc123")) stat.mode |= 0o077
      return stat
    }) as typeof fsp.lstat)
    await reclaimFileJobs(base, "41", 1)
    expect(kill).not.toHaveBeenCalled()
    await reclaimFileJobs(base, "42", 1)
    expect((await fsp.readdir(base)).sort()).toEqual(names.slice(1))
  } finally {
    vi.restoreAllMocks()
    await fsp.rm(base, { recursive: true, force: true })
  }
})

it("returns plain fragments without parsing or launching another process", async () => {
  const dir = await fsp.mkdtemp(resolve(tmpdir(), "cmb-plain-"))
  try {
    const outputs = ["txt", "json", "jsonl"].map((format) => ({ key: format, format }))
    const launch = vi.fn(async () => {
      for (const [i, out] of outputs.entries())
        await fsp.writeFile(resolve(dir, "out" + i + "." + out.format), "片段\n{")
    })
    const result = await runPreparedProgram(runtime, { ...request, outputs }, signal, dir, launch, (v) => v)
    expect(launch).toHaveBeenCalledOnce()
    expect(result.artifacts.map((a) => a.bytes.toString())).toEqual(Array(3).fill("片段\n{"))
  } finally {
    await fsp.rm(dir, { recursive: true, force: true })
  }
})

it("checks only risky formats in isolation and rejects mutations", async () => {
  const dir = await fsp.mkdtemp(resolve(tmpdir(), "cmb-mixed-"))
  try {
    const outputs = [{ key: "text", format: "txt" }, output]
    await expect(runPreparedProgram(runtime, { ...request, outputs }, signal, dir,
      async (_, path, inputs, files, check) => {
        if (check) {
          expect(inputs).toEqual([])
          expect(files).toEqual(["out1.csv"])
          expect(JSON.parse(await fsp.readFile(resolve(path, "job"), "utf8")))
            .toEqual({ outputs: { result: "out1.csv" } })
        }
        for (const f of files) await fsp.writeFile(resolve(path, f), check ? "changed" : "safe")
      }, (v) => v)).rejects.toThrow("verification_failed")
  } finally {
    await fsp.rm(dir, { recursive: true, force: true })
  }
})

it("rejects a file over 64 MiB before reading it or starting output verification", async () => {
  const dir = await fsp.mkdtemp(resolve(tmpdir(), "cmb-output-limit-"))
  try {
    const launch = vi.fn(async () => {
      await fsp.truncate(resolve(dir, "out0.csv"), 64 * 1024 ** 2 + 1)
    })
    await expect(runPreparedProgram(runtime, request, signal, dir, launch, (name) => resolve(dir, name)))
      .rejects.toThrow("单个输出超过 64 MiB")
    expect(launch).toHaveBeenCalledOnce()
  } finally {
    await fsp.rm(dir, { recursive: true, force: true })
  }
})

it("returns only approved script diagnostics, not exception text or untrusted class names", async () => {
  const dir = await fsp.mkdtemp(resolve(tmpdir(), "cmb-diagnostic-"))
  try {
    const attempt = async (kind: string, line: number, facts = {}, source = "pass\npass") =>
      runPreparedProgram(
        runtime,
        { ...request, source },
        signal,
        dir,
        async () => {
          await fsp.writeFile(
            resolve(dir, "report"),
            JSON.stringify({ line, kind, detail: "private-path", ...facts })
          )
          throw new ProgramFailure("program_error")
        },
        (n) => n
      ).catch(programErrorCode)
    expect(await attempt("NameError", 2)).toMatch(/第 2 行 NameError/)
    const missing = await attempt("FileNotFoundError", 2)
    expect(missing).toMatch(/第 2 行 FileNotFoundError.*inputs.*tempfile.*outputs.*output\(key\)/)
    expect(missing).not.toContain("private-path")
    expect(await attempt("private-path", 1)).not.toContain("private-path")
    expect(await attempt("constructor", 1)).toContain("Exception")
    expect(await attempt("NameError", 3)).toBe("program_error")
    expect(await attempt("AttributeError", 1, { owner: "ReadOnlyWorksheet", member: "merged_cells" },
      "print(sheet.merged_cells)")).toContain("ReadOnlyWorksheet 没有属性 merged_cells")
    expect(await attempt("TypeError", 1, { jsonType: "datetime" })).toContain("datetime 无法序列化")
    expect(await attempt("TypeError", 1, { keyword: "wrong" }, "open(path, wrong=True)"))
      .toContain("不接受关键字参数 wrong")
    expect(await attempt("ModuleNotFoundError", 1, { module: "foo" }, "import foo"))
      .toContain("找不到模块 foo")
    for (const member of ["PRIVATE", "PRIVATE\nline", ".*", "/PRIVATE", "PRIVATE".repeat(100)]) {
      const result = await attempt("AttributeError", 1, { owner: "PRIVATE", member },
        "print('domain.PRIVATE')  # .PRIVATE")
      expect(result).not.toMatch(/PRIVATE|private-path|\.\*/)
    }
    expect(await attempt("TypeError", 1, { jsonType: "PRIVATE" })).not.toContain("PRIVATE")
    expect(await attempt("TypeError", 1, { keyword: "PRIVATE" }, "print('PRIVATE=token')"))
      .not.toContain("PRIVATE")
    expect(await attempt("ModuleNotFoundError", 1, { module: "PRIVATE" }, "import foo"))
      .not.toContain("PRIVATE")
    expect(await attempt("AttributeError", 2, { member: "PRIVATE" }, 'data = """\nobject.PRIVATE\n"""'))
      .not.toContain("PRIVATE")
    expect(await attempt("AttributeError", 1, { member: "PRIVATE" },
      'data = """escaped \\""" object.PRIVATE"""')).not.toContain("PRIVATE")
    expect(await attempt("AttributeError", 1, { member: "PRIVATE" },
      'print(f"{getattr([], "domain.PRIVATE".split(".")[-1])}")')).not.toContain("PRIVATE")
  } finally {
    await fsp.rm(dir, { recursive: true, force: true })
  }
})
// Run on a native release builder with the trusted B stage.
describe.skipIf(process.env.CMB_TEST_FILE_SANDBOX !== "1")("native file sandbox", () => {
  it("runs beyond the former time limits without retiring the runtime on quota failures", async () => {
    const leases = new TurnSnapshots()
    const run = (source: string) =>
      runFileProgram(runtime, { ...request, source, outputs: [] }, signal, leases)
    const python = () => leases.run(runtime, signal, async (sealed) => sealed.python)
    try {
      const original = await python()
      await expect(run("report('x' * 65536)")).rejects.toThrow(/报告超过 65536/)
      await expect(run("raise MemoryError('PRIVATE')")).rejects.toThrow(/内存不足/)
      await expect(run("raise OverflowError('PRIVATE')")).rejects.toThrow(/第 1 行 OverflowError/)
      expect(await python()).toBe(original)
      const result = await run([
        "import time",
        "start, cpu = time.monotonic(), time.process_time()",
        "while time.process_time() - cpu < 16: sum(range(50000))",
        "time.sleep(max(0, 92 - (time.monotonic() - start)))",
        "print('finished')"
      ].join("\n"))
      expect(result.report).toBe("finished\n")
      const large = await runFileProgram(runtime, {
        ...request,
        outputs: [{ key: "result", format: "txt" }],
        source: "output('result').write_bytes(b'x' * (9 * 1024**2))\nreport('PRIVATE' * 10000)"
      }, signal, leases)
      expect(large.artifacts[0].bytes.length).toBe(9 * 1024 ** 2)
      expect(large.report).toContain("未回传")
      expect(large.report).not.toContain("PRIVATE")
    } finally {
      await leases.dispose()
    }
  }, 180000)
  it("returns safe facts from real exceptions and accepts a corrected script", async () => {
    const leases = new TurnSnapshots()
    const run = (source: string) =>
      runFileProgram(runtime, { ...request, source, outputs: [] }, signal, leases)
    try {
      await expect(run("import datetime\nreport(datetime.date.today())"))
        .rejects.toThrow(/第 2 行 TypeError.*date.*JSON/)
      await expect(run("print('x', wrong=True)")).rejects.toThrow(/TypeError.*参数 wrong/)
      await expect(run("import missing_example")).rejects.toThrow(/ModuleNotFoundError.*missing_example/)
      await expect(run("print([1].missing_member)")).rejects.toThrow(/AttributeError.*list.*missing_member/)
      if (process.platform === "win32") {
        const denied = await runFileProgram(runtime, {
          ...request, outputs: [], source: "import tempfile\ntempfile.mkdtemp(prefix='SECRET')"
        }, AbortSignal.timeout(30000), leases).catch(programErrorCode)
        expect(denied).toMatch(/第 2 行 (FileExistsError|PermissionError).*TemporaryFile.*output\(key\)/)
        expect(denied).not.toMatch(/SECRET|[\\/]/)
        const fixed = await runFileProgram(runtime, {
          ...request,
          source: [
            "import tempfile",
            "with tempfile.TemporaryFile() as f:",
            " f.write(b'ok')",
            " f.seek(0)",
            " output('result').write_bytes(f.read())"
          ].join("\n")
        }, signal, leases)
        expect(fixed.artifacts[0].bytes.toString()).toBe("ok")
      }
      const message = await run("raise ValueError('PRIVATE path=/mnt/report id=123')").catch(programErrorCode)
      expect(message).toContain("第 1 行 ValueError")
      expect(message).not.toMatch(/PRIVATE|mnt|123/)
      expect((await run("print('recovered')")).report).toBe("recovered\n")
    } finally {
      await leases.dispose()
    }
  }, 180000)
  it.runIf(process.platform === "linux")(
    "uses packaged seccomp and a capped tmpfs, retaining Python repair diagnostics",
    async () => {
      const execute = (source: string) => runFileProgram(runtime, { ...request, source, outputs: [] }, signal)
      const { report } = await execute([
        "import ctypes, openpyxl",
        "ctypes.CDLL('/base/file-sandbox/lib/libseccomp.so.2')",
        "import tempfile,errno,os,stat",
        "assert all(stat.S_ISCHR(os.fstat(fd).st_mode) for fd in (1,2))",
        "os.write(2, b'bwrap: setting up uid map')",
        "block=b'x'*(8*1024*1024)",
        "files=[tempfile.TemporaryFile(buffering=0) for i in range(17)]",
        "for f in files[:16]: assert f.write(block)==len(block)",
        "try: files[16].write(b'x')",
        "except OSError as e: assert e.errno==errno.ENOSPC",
        "else: raise AssertionError()",
        "print('capped')"
      ].join("\n"))
      expect(report).toBe("capped\n")
      await expect(execute("import sys\nprint(missing)")).rejects.toThrow("第 2 行 NameError")
    },
    120000
  )
  it.skipIf(process.platform !== "linux")(
    "keeps ioctl blocked while named temporary files remain non-inheritable",
    async () => {
      const source = [
        "import errno, fcntl, os, tempfile, termios",
        "with tempfile.NamedTemporaryFile() as f:",
        "    assert not os.get_inheritable(f.fileno())",
        "    try: fcntl.ioctl(f.fileno(), termios.FIOCLEX)",
        "    except OSError as error: assert error.errno == errno.ENOTTY",
        "    else: raise AssertionError('ioctl allowed')",
        "    print('ok')"
      ].join("\n")
      const result = await runFileProgram(runtime, { ...request, source, outputs: [] }, signal)
      expect(result.report).toBe("ok\n")
    },
    120000
  )
  it.skipIf(process.platform !== "win32")(
    "protects fresh private folders and refuses to reinitialize populated folders",
    async () => {
      const { protectWindowsDirectory } = await import("./windows")
      const dir = await fsp.mkdtemp(resolve(tmpdir(), "cmb-acl-test-"))
      try {
        await protectWindowsDirectory(dir)
        const file = resolve(dir, "existing")
        await fsp.writeFile(file, "keep")
        await expect(protectWindowsDirectory(dir)).rejects.toThrow(/目录权限.*0x80070005/)
        expect(await fsp.readFile(file, "utf8")).toBe("keep")
      } finally {
        await fsp.rm(dir, { recursive: true, force: true })
      }
    },
    30000
  )
  it("supports native printing, explicit report precedence and bounded Unicode output", async () => {
    const execute = (source: string) =>
      runFileProgram(runtime, { ...request, source, outputs: [] }, signal)
    expect((await execute("print(inputs['left'].read_text())")).report).toBe("hello\n")
    expect((await execute("print('ignored')\nreport({'n': 1})")).report).toEqual({ n: 1 })
    const scratch = [
      "import sys,tempfile",
      "sys.stdout.reconfigure(encoding='utf-8')",
      "with tempfile.TemporaryFile(mode='w+', encoding='utf-8') as f:",
      " f.write('中文')",
      " f.seek(0)",
      " print(f.read())"
    ].join("\n")
    expect((await execute(scratch)).report).toBe("中文\n")
    const source = "print('你好' * 100000)"
    const standalone = (await execute(source)).report
    expect(standalone).toContain("输出已截断")
    expect(Buffer.byteLength(JSON.stringify(standalone))).toBeLessThanOrEqual(12000)
    const large = (
      await runFileProgram(runtime, { ...request, source, outputs: [], printLimit: 49152 }, signal)
    ).report
    expect(Buffer.byteLength(JSON.stringify(large))).toBeGreaterThan(12000)
    expect(large).toContain("输出已截断")
    expect(Buffer.byteLength(JSON.stringify(large))).toBeLessThanOrEqual(49152)
  }, 240000)
  it.skipIf(process.platform !== "win32")(
    "reuses the read-only interpreter without changing its ACL on each Windows launch",
    async () => {
      const cache = new RuntimeCache()
      const first = new TurnSnapshots(cache)
      const next = new TurnSnapshots(cache)
      const source = [
        "import sys, pathlib",
        "base = pathlib.Path(sys.executable).parent",
        "try: (base / 'unexpected.txt').write_text('x')",
        "except PermissionError: pass",
        "else: raise AssertionError('writable runtime')",
        "job = inputs['left'].parent",
        "try: (job.parent / '.owner').read_bytes()",
        "except PermissionError: pass",
        "else: raise AssertionError('private parent visible')",
        "report([inputs['left'].read_text(), job.name])"
      ].join("\n")
      try {
        const python = await first.run(runtime, signal, async (copy) => copy.python)
        const stamp = async () => (await fsp.stat(python, { bigint: true })).ctimeNs
        const before = await stamp()
        // A bad output belongs to the job, not to the sealed interpreter.
        await expect(runFileProgram(runtime, request, signal, first)).rejects.toThrow("verification_failed")
        const jobs = new Set<string>()
        for (const turn of [first, next]) {
          expect(await turn.run(runtime, signal, async (copy) => copy.python)).toBe(python)
          const result = await runFileProgram(
            runtime,
            { ...request, source, outputs: [] },
            signal,
            turn
          )
          expect(result.report).toEqual(["hello", expect.stringMatching(/^job-[a-zA-Z0-9]{6}$/)])
          const name = (result.report as string[])[1]
          jobs.add(name)
          await expect(fsp.lstat(resolve(python, "../../", name))).rejects.toMatchObject({
            code: "ENOENT"
          })
          expect(await stamp()).toBe(before)
          await turn.dispose()
        }
        expect(jobs.size).toBe(2)
        // Even knowing a live sibling's exact path must not grant access.
        // The host waits for a marker from inside the first LPAC profile.
        const controller = new AbortController()
        const held = runFileProgram(runtime, {
          ...request, outputs: [], source: "import time\nreport('ready')\ntime.sleep(18)"
        }, controller.signal, new TurnSnapshots(cache)).catch(programErrorCode)
        try {
          const parent = resolve(python, "../..")
          let sibling: string | undefined
          await vi.waitFor(async () => {
            const job = (await fsp.readdir(parent)).find(n => n.startsWith("job-"))
            expect(job).toBeDefined()
            expect(await fsp.readFile(resolve(parent, job!, "report"), "utf8")).toBe('"ready"')
            sibling = resolve(parent, job!, "in0.txt")
          }, { timeout: 12000 })
          const other = await runFileProgram(runtime, {
            ...request, outputs: [], source: [
              "from pathlib import Path",
              `try: Path(${JSON.stringify(sibling)}).read_bytes()`,
              "except PermissionError: report('isolated')",
              "else: raise AssertionError('another job is readable')"
            ].join("\n")
          }, signal, new TurnSnapshots(cache))
          expect(other.report).toBe("isolated")
          expect(await fsp.readFile(sibling!, "utf8")).toBe("hello")
        } finally {
          controller.abort()
          expect(await held).toBe("cancelled")
        }
        expect(await new TurnSnapshots(cache).run(runtime, signal, async copy => copy.python)).toBe(python)
        expect(await stamp()).toBe(before)
      } finally {
        await first.dispose()
        await next.dispose()
        await cache.dispose()
      }
    },
    180000
  )
  it("exposes only selected inputs, denies network and process creation, reopens CSV", async () => {
    const source = [
      "from filekit import inputs, output, report",
      "import os, socket",
      "assert not os.path.exists('/etc/passwd')",
      "assert not os.path.exists('/proc/self')",
      "assert not os.environ.get('HOME','').startswith('/home/')",
      "for attempt in (lambda: socket.create_connection(('127.0.0.1',9),timeout=1),lambda: __import__('subprocess').run([__import__('sys').executable,'-V']),lambda: inputs['left'].write_text('overwrite')):",
      "    try: attempt()",
      "    except OSError: continue",
      "    raise AssertionError()",
      "output('result').write_text(inputs['left'].read_text())",
      "report({'ok':True})"
    ].join("\n")
    const result = await runFileProgram(runtime, { ...request, source }, signal)
    expect(result.report).toEqual({ ok: true })
    expect(result.artifacts[0].bytes).toEqual(input.bytes)
  }, 240000)
  it("withholds missing or unsafe output, then accepts a corrected script", async () => {
    const leases = new TurnSnapshots()
    const run = (source: string) => runFileProgram(runtime, { ...request, source }, signal, leases)
    try {
      await expect(run("pass")).rejects.toThrow("verification_failed")
      await expect(run("output('result').write_text('=1+1')")).rejects.toThrow("unsafe_output")
      expect((await run("output('result').write_text('2')")).artifacts[0].bytes.toString()).toBe("2")
    } finally {
      await leases.dispose()
    }
  }, 240000)
  it.each([
    ["csv", "safe;=1+1"],
    ["csv", "safe\t+1+1"],
    ["tsv", "safe,@SUM(1)"],
    ["csv", "sep=^\nsafe^=1+1"],
    ["tsv", '"SEP=;"\nsafe;2'],
    ["csv", 'safe;"＝1+1"']
  ])(
    "withholds ambiguous %s output %s",
    async (format, text) => {
      const source =
        "from filekit import output\noutput('result').write_text(" + JSON.stringify(text) + ")"
      expect(
        await runFileProgram(
          runtime,
          { inputs: [], outputs: [{ ...output, format }], source },
          signal
        ).catch(programErrorCode)
      ).toContain("unsafe_output · 表格文本")
    },
    240000
  )
  it("preserves PDF bytes and mixed JSONL fragments without rasterization", async () => {
    const source = [
      "from pypdf import PdfWriter",
      "import hashlib",
      "doc=PdfWriter()",
      "for i in range(65): doc.add_blank_page(120,180)",
      "from pypdf.generic import DictionaryObject, NameObject, ArrayObject",
      "dest=ArrayObject([doc.pages[0].indirect_reference, NameObject('/Fit')])",
      "doc.root_object[NameObject('/OpenAction')]=DictionaryObject({NameObject('/S'):NameObject('/GoTo'), NameObject('/D'):dest})",
      "doc.add_metadata({'/Title':'preserved'})",
      "doc.write(str(output('pages')))",
      "output('rows').write_bytes(b'partial {')",
      "report(hashlib.sha256(output('pages').read_bytes()).hexdigest())"
    ].join("\n")
    const outputs = [{ key: "rows", format: "jsonl" }, { key: "pages", format: "pdf" }]
    const result = await runFileProgram(runtime, { source, inputs: [], outputs }, signal)
    expect(result.artifacts[0].bytes.toString()).toBe("partial {")
    expect(createHash("sha256").update(result.artifacts[1].bytes).digest("hex")).toBe(result.report)
  }, 240000)
  it.each(["doc.add_attachment('private.txt', b'PRIVATE')", "doc.add_js('PRIVATE')"])(
    "blocks PDF active content without echoing it",
    async (action) => {
      const source = [
        "from pypdf import PdfWriter", "doc=PdfWriter()", "doc.add_blank_page(120,180)",
        action, "doc.write(str(output('pages')))"
      ].join("\n")
      const outputs = [{ key: "pages", format: "pdf" }]
      expect(await runFileProgram(runtime, { inputs: [], outputs, source }, signal).catch(programErrorCode))
        .toBe(sandboxFailure(82, true).message)
    }, 240000
  )
  it.each(["pdf", "json", "jsonl", "txt"])("blocks unreadable %s output", async (format) => {
    const source = "output('bad').write_bytes(bytes([255,0]))"
    await expect(runFileProgram(runtime, { inputs: [], outputs: [{ key: "bad", format }], source }, signal))
      .rejects.toThrow("verification_failed")
  }, 240000)
  it("allows filtered and styled workbooks, ordinary formulas, documents and empty decks", async () => {
    const outputs = ["xlsx", "docx", "pptx"].map((format) => ({ key: format, format }))
    const source = [
      "import openpyxl, docx, pptx",
      "book = openpyxl.Workbook()",
      "ws = book.active",
      "ws.append(['header', 'value'])",
      "ws.append(['link', '=SUM(1,2)'])",
      "ws['A2'].hyperlink = 'https://example.org'",
      "ws.add_table(openpyxl.worksheet.table.Table(displayName='Items', ref='A1:B2'))",
      "book.create_sheet('Sheet2')['A1'] = 'link'",
      "ws['C2'] = '=IF(Items[header]=Sheet2!A1,1,0)'",
      "ws['A1'].font = openpyxl.styles.Font(bold=True)",
      "ws.freeze_panes = 'A2'",
      "ws.auto_filter.ref = 'A1:B2'",
      "book.save(output('xlsx'))",
      "from docx.oxml import OxmlElement",
      "doc = docx.Document()",
      "field = OxmlElement('w:fldSimple')",
      "field.set(docx.oxml.ns.qn('w:instr'), 'MERGEFIELD Link')",
      "doc.add_paragraph()._p.append(field)",
      "doc.save(output('docx'))",
      "pptx.Presentation().save(output('pptx'))"
    ].join("\n")
    const result = await runFileProgram(runtime, { inputs: [], outputs, source }, signal)
    expect(result.artifacts.map((v) => v.key)).toEqual(["xlsx", "docx", "pptx"])
  }, 240000)
  it.each(["cell.value = '=WEBSERVICE(1)'", "cell.hyperlink = 'file:///secret'"])(
    "withholds active spreadsheets",
    async (assignment) => {
      const source = [
        "import openpyxl", "book = openpyxl.Workbook()", "cell = book.active['A1']",
        assignment, "book.save(output('result'))"
      ].join("\n")
      const outputs = [{ key: "result", format: "xlsx" }]
      expect(await runFileProgram(runtime, { inputs: [], outputs, source }, signal).catch(programErrorCode))
        .toContain("unsafe_output · Office")
    }, 240000
  )
  it("loads C only on demand and runs a real dataframe reduction", async () => {
    const { discover, enable } = createRuntimeDiscovery(root, signal)
    const base = await discover()
    await enable(base.generation)
    const extra = await discover()
    expect(base.extra).toBeUndefined()
    expect(extra.extra).toBeTruthy()
    const result = await runFileProgram(
      extra,
      {
        inputs: [],
        outputs: [],
        source: "import pandas, filekit;filekit.report(int(pandas.Series([7,4]).sum()))"
      },
      signal
    )
    expect(result.report).toBe(11)
  }, 360000)
  it("cancels an executing process", async () => {
    expect(
      await runFileProgram(
        runtime,
        { ...request, source: "while True: pass" },
        AbortSignal.timeout(500)
      ).catch(programErrorCode)
    ).toBe("cancelled")
  })
})
