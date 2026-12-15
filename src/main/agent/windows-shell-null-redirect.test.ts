import { existsSync } from "node:fs"
import { mkdtemp, readdir, rm, symlink } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import { afterEach, describe, expect, it, vi } from "vitest"
import { LocalSandbox, type LocalSandboxOptions } from "./local-sandbox"
import { ApprovalStore } from "./approval-store"
import { ToolOrchestrator } from "./tool-orchestrator"
import * as market from "../services/market-content"
import * as telemetry from "./shell-file-effects"
import { findBashNullRedirect, isWindowsMsysBash } from "./windows-shell-null-redirect"

describe("Bash literal NUL write redirections", () => {
  it.each([
    ["true 2>nul", "nul"],
    ["true 2>nul\r\ntrue", "nul"],
    ["true 2>nul\r", "nul"],
    ["true >'nu\rl'", "nul"],
    ["true 2>nul; # complete input line\n)", "nul"],
    ["true 2>nul\ntrue &&\n)", "nul"],
    ["cat <<EOF\n$(true >nul)\nEOF\n)", "nul"],
    ["true >nul " + "\\" + "\n\n)", "nul"],
    [">nul true", "nul"],
    [">Nul", "Nul"],
    ["true &>>'NUL'", "NUL"],
    ["true >|./nul", "./nul"],
    ["true <>nul.log", "nul.log"],
    ["true >&nul", "nul"],
    ["true 1>&nul", "nul"],
    ["true 01>&nul", "nul"],
    ['echo "$(true 2>nul)"', "nul"],
    ["echo `true 2>nul`", "nul"],
    ["cat <(true >nul)", "nul"],
    [String.raw`true >$'\116\125\114'`, "NUL"],
    ["true 3>>sub/NuL/out", "sub/NuL/out"],
    ["true >aux/nul/d", "aux/nul/d"],
    ["echo >n'u'l", "nul"],
    ["true >n$'u'l", "nul"],
    ["true >n\\ul", "nul"],
    ["true | true && true > '$X/nul'", "$X/nul"]
  ])("identifies the filename in %s", async (command, target) => {
    expect((await findBashNullRedirect(command))?.target).toBe(target)
  })
  it.each([
    ["git status 2>nul", "2>/dev/null"],
    [' git  status --short --branch 2>> "NuL"  ', "2>>/dev/null"],
    ["ls -la &>'NUL'", "&>/dev/null"],
    ["pwd>nul", ">/dev/null"]
  ])("suggests only the replacement redirection for %s", async (command, replacement) => {
    expect((await findBashNullRedirect(command))?.advice).toBe(
      "If you intended to discard this stream, replace this redirection with " + replacement + "."
    )
  })
  it.each([
    "pwd >nul # CANARY", "pwd >nul 2>&1", "pwd >nul 2>nul", "pwd >nul\r",
    "pwd >nul\n)", "git status -- CANARY 2>nul", "CANARY=1 pwd >nul",
    "echo CANARY && pwd >nul", "pwd 3>nul", "pwd >&nul", "pwd >nul" + " ".repeat(256)
  ])("gives only local guidance for %s", async (command) => {
    const advice = (await findBashNullRedirect(command))?.advice
    expect(advice).toContain("/dev/null")
    expect(advice).not.toMatch(/retry with|CANARY|pwd|git status/)
  })
  it.each(["pwd >./nul", "ls >CANARY/nul.txt", "pwd <>nul"])(
    "preserves file intent for %s", async (command) => {
      expect((await findBashNullRedirect(command))?.advice).toBe(
        "Choose a file path without a Windows reserved device name."
      )
    }
  )
  it("shows only the affected stream for a command with private arguments", async () => {
    expect((await findBashNullRedirect("git show CANARY 2>>nul"))?.advice).toBe(
      "If you intended to discard this stream, replace this redirection with 2>>/dev/null."
    )
  })
  it("does not echo a numeric argument parsed as a large file descriptor", async () => {
    const advice = (await findBashNullRedirect("printf %s 1234567890123>nul"))?.advice
    expect(advice).toContain("/dev/null")
    expect(advice).not.toMatch(/1234567890123|printf|replace this redirection with/)
  })
  it.each([
    "true 2>/dev/null",
    "true 2>&1",
    "true 2>&1-",
    "true 2>&-",
    "true 2>&nul",
    "true 0>&nul",
    "echo '$(true >nul)'",
    "true <nul",
    "true >nul; )",
    "true >nul " + "\\" + "\n)",
    "true >nul &&\n)",
    "if true; then\ntrue >nul\n)",
    "echo '>nul'",
    "# x >nul\ntrue",
    "[[ a > nul ]]",
    "((x > nul))",
    "cmd /c 'echo hi >nul'",
    "cat <<'DOC'\ntrue >nul\nDOC",
    "IFS= read -r line <<'DOC'\nexample >nul\nDOC\nprintf '%s\\n' \"$line\"",
    "true >$output",
    "true >dir*/nul",
    "true >null",
    "true >annul",
    "true >'oops"
  ])("keeps shell data and uncertain targets intact in %s", async (command) => {
    expect(await findBashNullRedirect(command)).toBeUndefined()
  })
})

const bash = path.join(process.env.ProgramFiles ?? "C:/Program Files", "Git", "bin", "bash.exe")
const roots: string[] = []
function observeBashLaunch(sandbox: LocalSandbox) {
  return vi.spyOn(sandbox as unknown as { executeOnce(): Promise<unknown> }, "executeOnce")
}
async function fixture(options: Partial<LocalSandboxOptions> = {}) {
  const root = await mkdtemp(path.join(tmpdir(), "cmb-nul-shell-"))
  roots.push(root)
  vi.spyOn(
    LocalSandbox as unknown as { resolveShell(): Promise<string> },
    "resolveShell"
  ).mockResolvedValue(bash)
  return {
    root,
    sandbox: new LocalSandbox({ rootDir: root, runId: root, windowsSandbox: "none", ...options })
  }
}
afterEach(async () => {
  for (const root of roots.splice(0)) {
    await LocalSandbox.cancelBackgroundTasksAndWait(root)
    await rm(path.toNamespacedPath(root), { force: true, recursive: true, maxRetries: 3 })
  }
  vi.restoreAllMocks()
})

const command = "echo started > marker.txt && true 2>nul"
describe.skipIf(process.platform !== "win32" || !existsSync(bash))(
  "Windows Git Bash execution",
  () => {
    it.each([false, true])(
      "rejects the entire foreground command before approval (YOLO %s)",
      async (yolo) => {
        const { root, sandbox } = await fixture()
        const approve = vi.fn()
        const execute = vi.spyOn(sandbox, "executeRaw")
        sandbox.setOrchestrator(
          new ToolOrchestrator(
            new ApprovalStore(),
            (cmd, mode, cwd) => sandbox.executeRaw(cmd, mode, undefined, undefined, { cwd }),
            approve,
            () => yolo
          )
        )
        expect(await sandbox.execute(command)).toMatchObject({ notExecuted: true, exitCode: 1 })
        expect(execute).not.toHaveBeenCalled()
        expect(approve).not.toHaveBeenCalled()
        expect(await readdir(root)).toEqual([])
      }
    )

    it("uses the launch PATH and cwd for short and relative Git Bash settings", async () => {
      const env = Object.fromEntries(
        Object.entries(process.env).filter(
          ([key, value]) => key.toUpperCase() !== "PATH" && typeof value === "string"
        )
      ) as Record<string, string>
      env.Path = path.dirname(bash)
      const { sandbox, root } = await fixture({ env })
      const shell = vi.spyOn(
        LocalSandbox as unknown as { resolveShell(): Promise<string> },
        "resolveShell"
      )
      const launch = observeBashLaunch(sandbox)
      await symlink(path.dirname(path.dirname(bash)), path.join(root, "portable-git"), "junction")
      const relativeShell = "portable-git\\bin\\bash.exe"
      for (const setting of ["bash.exe", ".\\" + relativeShell, root.slice(0, 2) + relativeShell]) {
        shell.mockResolvedValue(setting)
        expect(await sandbox.execute(command)).toMatchObject({ notExecuted: true, exitCode: 1 })
      }
      expect(launch).not.toHaveBeenCalled()
      expect(await readdir(root)).toEqual(["portable-git"])
    })

    it("checks the final hook command before background acceptance", async () => {
      const lifecycle = { accepted: vi.fn(), settled: vi.fn() }
      const { root, sandbox } = await fixture({ backgroundCommandLifecycle: lifecycle })
      vi.spyOn(sandbox, "runPreToolUseHookForTool").mockResolvedValue({
        updatedInput: { command: "git status --short 2>nul" },
        stdout: "",
        stderr: "",
        exitCode: 0,
        blocked: false
      })
      const execute = vi.spyOn(sandbox, "executeRaw")
      const reply = await sandbox.executeBackground("echo CANARY")
      expect(reply).toContain("replace this redirection with 2>/dev/null.")
      expect(reply).not.toContain("git status")
      expect(reply).not.toContain("CANARY")
      expect(execute).not.toHaveBeenCalled()
      expect(lifecycle.accepted).not.toHaveBeenCalled()
      expect(await readdir(root)).toEqual([])
    })

    it("validates direct calls and keeps actual /dev/null redirection usable", async () => {
      const { root, sandbox } = await fixture()
      const launch = observeBashLaunch(sandbox)
      expect(await sandbox.executeRaw(command)).toMatchObject({ notExecuted: true, exitCode: 1 })
      expect(await readdir(root)).toEqual([])
      expect(launch).not.toHaveBeenCalled()
      const rejected = await sandbox.executeRaw("pwd >NUL")
      expect(rejected).toMatchObject({ notExecuted: true, exitCode: 1 })
      expect(rejected.output).toContain("replace this redirection with >/dev/null.")
      expect(rejected.output).not.toContain("pwd")
      expect(launch).not.toHaveBeenCalled()
      expect((await sandbox.executeRaw("pwd >/dev/null")).exitCode).toBe(0)
      expect(await readdir(root)).toEqual([])
      expect(
        (await sandbox.executeRaw("printf ok > control.txt && true 2>/dev/null")).exitCode
      ).toBe(0)
      expect(launch).toHaveBeenCalledTimes(2)
      expect(await readdir(root)).toEqual(["control.txt"])
      expect(
        await isWindowsMsysBash(path.join(process.env.SystemRoot!, "System32", "bash.exe"))
      ).toBe(false)
    })

    it("settles an accepted background command once when its final prepared command is rejected", async () => {
      const lifecycle = { accepted: vi.fn(), settled: vi.fn() }
      const { root, sandbox } = await fixture({ backgroundCommandLifecycle: lifecycle })
      const prepare = vi
        .spyOn(market, "prepareMarketCommand")
        .mockReturnValue({ command: "ls >CANARY/nul.txt", cwd: root })
      const launch = await sandbox.executeBackground("true")
      expect(launch).toContain(lifecycle.accepted.mock.calls[0][0].id)
      await vi.waitFor(() => expect(lifecycle.settled).toHaveBeenCalledOnce())
      expect(prepare).toHaveBeenCalled()
      expect(lifecycle.settled.mock.calls[0][0]).toMatchObject({
        exitCode: 1,
        output: expect.stringContaining("Choose a file path")
      })
      expect(lifecycle.settled.mock.calls[0][0].output).not.toContain("CANARY")
      expect(await readdir(root)).toEqual([])
    })

    it("rechecks project hooks when they switch from the sandbox to Git Bash", async () => {
      const pluginRoot = path.join(tmpdir(), "nul-plugin")
      const { root, sandbox } = await fixture({ windowsSandbox: "unelevated", pluginRoot })
      const launch = observeBashLaunch(sandbox)
      const hook = path
        .join(market.resolveMarketRuntimePath(pluginRoot), "hooks", "example")
        .replaceAll("\\", "/")
      const result = await sandbox.executeRaw(`echo '${hook}' && ${command}`)
      expect(result).toMatchObject({ notExecuted: true, exitCode: 1 })
      expect(launch).not.toHaveBeenCalled()
      expect(await readdir(root)).toEqual([])
    })

    it("discards a capture after a late rejection and finalizes a real failed write", async () => {
      const { root, sandbox } = await fixture({ shellFileTelemetry: true })
      const capture = { discard: vi.fn(), finish: vi.fn(async () => ({ changes: [] })) }
      vi.spyOn(telemetry, "beginShellFileCapture").mockResolvedValue(capture)
      vi.spyOn(market, "prepareMarketCommand").mockReturnValueOnce({ cwd: root, command })
      const launch = observeBashLaunch(sandbox)
      expect(await sandbox.execute("echo started > marker.txt")).toMatchObject({
        notExecuted: true
      })
      expect(launch).not.toHaveBeenCalled()
      expect(capture.discard).toHaveBeenCalledOnce()
      expect(capture.finish).not.toHaveBeenCalled()
      expect(await readdir(root)).toEqual([])
      expect((await sandbox.execute("echo started > marker.txt && false")).exitCode).toBe(1)
      expect(launch).toHaveBeenCalledOnce()
      expect(capture.finish).toHaveBeenCalledOnce()
      expect(await readdir(root)).toEqual(["marker.txt"])
    })

    it("checks the outside interpreter after a simulated sandbox denial and never retries a non-start", async () => {
      const { root, sandbox } = await fixture()
      const approve = vi.fn().mockResolvedValue({ type: "approve" })
      const execute = vi.fn((cmd: string, mode?: string, cwd?: string) =>
        sandbox.executeRaw(cmd, mode, undefined, undefined, { cwd })
      )
      const orch = new ToolOrchestrator(new ApprovalStore(), execute, approve)
      const denied = { output: "Access is denied", exitCode: 1, truncated: false }
      expect(
        await orch.maybeRetryOutsideSandbox(command, root, "unelevated", denied, "posix")
      ).toMatchObject({ exitCode: 1, notExecuted: true })
      expect(execute).toHaveBeenCalledTimes(1)
      expect(approve).toHaveBeenCalledTimes(1)
      await orch.maybeRetryOutsideSandbox(
        command,
        root,
        "unelevated",
        { ...denied, notExecuted: true },
        "posix"
      )
      expect(execute).toHaveBeenCalledTimes(1)
      expect(approve).toHaveBeenCalledTimes(1)
      expect(await readdir(root)).toEqual([])
    })
  }
)
