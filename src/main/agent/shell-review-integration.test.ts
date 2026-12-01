import { execFileSync } from "node:child_process"
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import { afterEach, describe, expect, it, vi } from "vitest"
import { ApprovalStore } from "./approval-store"
import { LocalSandbox, type LocalSandboxOptions } from "./local-sandbox"
import { ToolOrchestrator, type RequestApprovalFn } from "./tool-orchestrator"

vi.mock("electron", () => ({
  app: { getPath: () => tmpdir(), getName: () => "shell-review-test", getVersion: () => "0" },
  BrowserWindow: { getAllWindows: () => [] },
  ipcMain: { handle: () => undefined },
  dialog: {}
}))

const roots: string[] = []
const sandboxes: LocalSandbox[] = []
const bash = process.platform === "win32" ? "C:/Program Files/Git/bin/bash.exe" : "/bin/bash"
const shells =
  process.platform === "win32"
    ? [
        bash,
        path.join(process.env.SystemRoot!, "System32/WindowsPowerShell/v1.0/powershell.exe"),
        path.join(process.env.SystemRoot!, "System32/cmd.exe")
      ]
    : [bash]

function useShell(shell: string): void {
  vi.spyOn(
    LocalSandbox as unknown as { resolveShell(): Promise<string> },
    "resolveShell"
  ).mockResolvedValue(shell)
}

afterEach(async () => {
  for (const sandbox of sandboxes.splice(0)) {
    await LocalSandbox.cancelBackgroundTasksAndWait(sandbox.runId)
  }
  vi.restoreAllMocks()
  vi.unstubAllEnvs()
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true, maxRetries: 5 })
})

function fixture(yolo = false, options?: (root: string) => LocalSandboxOptions) {
  vi.stubEnv("CMB_AGENT_FAIL_FAST", "0")
  const root = mkdtempSync(path.join(tmpdir(), "cmb-shell-review-"))
  roots.push(root)
  const sandbox = new LocalSandbox({
    rootDir: root,
    runId: root,
    windowsSandbox: "none",
    ...options?.(root)
  })
  sandboxes.push(sandbox)
  const request = vi.fn<RequestApprovalFn>().mockResolvedValue({
    type: "approve",
    tool_call_id: "shell-review"
  })
  const raw = vi.spyOn(sandbox, "executeRaw")
  sandbox.setOrchestrator(
    new ToolOrchestrator(
      new ApprovalStore(),
      (command, mode, cwd) => sandbox.executeRaw(command, mode, undefined, undefined, { cwd }),
      request,
      () => yolo
    )
  )
  return { root, sandbox, request, raw }
}

describe("reviewed shell execution through LocalSandbox", () => {
  it.runIf(process.platform === "win32")(
    "approves a project hook once in its final Shell before running it in the background",
    async () => {
      useShell(bash)
      const accepted = vi.fn()
      const { root, sandbox, request, raw } = fixture(true, (root) => ({
        windowsSandbox: "elevated",
        pluginRoot: path.join(root, "plugin"),
        backgroundCommandLifecycle: { accepted, settled: vi.fn() }
      }))
      mkdirSync(path.join(root, "plugin", "hooks"), { recursive: true })
      const script = path.join(root, "plugin", "hooks", "probe.cjs")
      writeFileSync(
        script,
        'require("node:fs").appendFileSync("hook.txt", "called\\n"); console.log("hook-ok")'
      )
      const command = `node "${script.replace(/\\/g, "/")}"`
      request.mockImplementation(async (approval) => {
        expect(accepted).not.toHaveBeenCalled()
        expect(raw).not.toHaveBeenCalled()
        expect(approval.reason).toContain("Shell: posix")
        return { type: "approve", tool_call_id: "hook" }
      })
      const launch = await sandbox.executeBackground(command)
      const taskId = /\(id: ([^)]+)\)/.exec(launch)?.[1]
      expect(taskId).toBeDefined()
      expect(await sandbox.waitForTaskOutput(taskId!, { timeoutMs: 15_000 })).toMatchObject({
        status: "completed",
        result: { exitCode: 0 }
      })
      expect(readFileSync(path.join(root, "hook.txt"), "utf8")).toBe("called\n")
      expect(request).toHaveBeenCalledOnce()
      expect(accepted).toHaveBeenCalledOnce()
      expect(raw).toHaveBeenCalledOnce()
      expect(raw.mock.calls[0][1]).toBe("none")
    },
    30_000
  )

  it("returns a running receipt when an approved foreground process moves to monitoring", async () => {
    useShell(bash)
    const { root, sandbox, request } = fixture()
    writeFileSync(
      path.join(root, "handoff.cjs"),
      'setTimeout(() => console.log("handoff-ok"), 500)'
    )
    const launch = await sandbox.executeForTool("node handoff.cjs", undefined, {
      signal: new AbortController().signal,
      backgroundAfterMs: 10
    })
    expect(launch.status).toBe("background")
    if (launch.status !== "background") throw new Error(launch.result.output)
    expect(launch.output).toContain("[Command execution status: running]")
    expect(await sandbox.waitForTaskOutput(launch.taskId, { timeoutMs: 15_000 })).toMatchObject({
      status: "completed",
      result: { exitCode: 0, output: "handoff-ok\n" }
    })
    expect(request).toHaveBeenCalledOnce()
  }, 30_000)

  it.each(shells)(
    "executes an approved background script once in %s",
    async (shell) => {
      useShell(shell)
      const { root, sandbox, request, raw } = fixture(true)
      writeFileSync(
        path.join(root, "background.cjs"),
        'require("node:fs").appendFileSync("background.txt", "called\\n"); console.log("background-ok")'
      )
      request.mockResolvedValueOnce({ type: "reject", tool_call_id: "rejected" })
      expect(await sandbox.executeBackground("node background.cjs")).toContain(
        "[Command execution status: rejected]"
      )
      expect(raw).not.toHaveBeenCalled()
      const accepted = await sandbox.executeBackground("node background.cjs")
      expect(accepted).toContain("[Command execution status: running]")
      const taskId = /\(id: ([^)]+)\)/.exec(accepted)?.[1]
      expect(taskId).toBeDefined()
      const result = await sandbox.waitForTaskOutput(taskId!, { timeoutMs: 15_000 })
      expect(result).toMatchObject({
        status: "completed",
        result: { completed: true, exitCode: 0 }
      })
      if (result.status === "completed") expect(result.result.output).toContain("background-ok")
      expect(readFileSync(path.join(root, "background.txt"), "utf8")).toBe("called\n")
      expect(request).toHaveBeenCalledTimes(2)
      expect(raw).toHaveBeenCalledOnce()
    },
    30_000
  )

  it("reports actual process timeouts and cancellation without a success receipt", async () => {
    useShell(bash)
    const { root, sandbox } = fixture()
    writeFileSync(path.join(root, "wait.cjs"), 'console.log("ready"); setInterval(() => {}, 1000)')
    expect(await sandbox.executeRaw("node wait.cjs", "none", 250)).toMatchObject({
      executionStatus: "timed_out"
    })
    const controller = new AbortController()
    expect(
      await sandbox.executeRaw("node wait.cjs", "none", 10_000, controller.signal, {
        onData: (text) => {
          if (text.includes("ready")) controller.abort()
        }
      })
    ).toMatchObject({ executionStatus: "cancelled" })
  }, 30_000)

  it("executes both report formats with Unicode paths and preserves Git state", async () => {
    useShell(bash)
    const { root, sandbox, request } = fixture()
    const git = (...args: string[]) =>
      execFileSync("git", args, {
        cwd: root,
        encoding: "utf8",
        env: { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_SYSTEM: "/dev/null" }
      })
    git("init", "-q")
    git("config", "user.name", "Shell Review")
    git("config", "user.email", "shell-review@example.invalid")
    mkdirSync(path.join(root, ".cmbdevclaw"))
    for (const folder of ["workspace", "zcode-samples"]) {
      mkdirSync(path.join(root, folder))
      for (const letter of ["A", "B"]) {
        writeFileSync(path.join(root, folder, `复核 ${letter}.txt`), `report-${letter}\n`)
      }
    }
    writeFileSync(path.join(root, "result.json"), '{"result":"ok"}\n')
    git("add", "--", ".")
    git("commit", "-qm", "reports")
    const before = [
      git("rev-parse", "HEAD"),
      git("ls-files", "--stage"),
      git("status", "--porcelain")
    ]
    const command =
      'cd . && for f in "workspace/复核 A.txt" "workspace/复核 B.txt" ' +
      '"zcode-samples/复核 A.txt" "zcode-samples/复核 B.txt"; do ' +
      'printf "%s -> " "$f"; od -c "$f" | head -2 | tr \'\\n\' \' \'; echo; done; ' +
      'echo "=== git status"; cd workspace && git status --short'
    const result = await sandbox.execute(command)
    expect(result.exitCode, result.output).toBe(0)
    for (const folder of ["workspace", "zcode-samples"]) {
      for (const letter of ["A", "B"])
        expect(result.output).toContain(`${folder}/复核 ${letter}.txt ->`)
    }
    expect(result.output).toContain("=== git status")
    expect(request).toHaveBeenCalledTimes(1)
    expect(request.mock.calls[0][0].operation).toBe("execute")
    const original = await sandbox.execute(
      'ls -la .cmbdevclaw && for f in result.json; do echo "$f"; /bin/cat "$f"; done; git status --short'
    )
    expect(original.exitCode).toBe(0)
    expect(original.output).toContain('{"result":"ok"}')
    expect([
      git("rev-parse", "HEAD"),
      git("ls-files", "--stage"),
      git("status", "--porcelain")
    ]).toEqual(before)
  }, 30_000)

  it.each(shells.flatMap((shell) => [false, true].map((yolo) => ({ shell, yolo }))))(
    "requires a fresh decision in $shell with YOLO=$yolo",
    async ({ shell, yolo }) => {
      useShell(shell)
      const { root, sandbox, request, raw } = fixture(yolo)
      writeFileSync(
        path.join(root, "probe.cjs"),
        'require("node:fs").appendFileSync("calls.txt", "called\\n"); console.log("probe-ok")'
      )
      request.mockResolvedValueOnce({ type: "reject", tool_call_id: "first" })
      const rejected = await sandbox.execute("node probe.cjs")
      expect(rejected.exitCode).not.toBe(0)
      expect(raw).not.toHaveBeenCalled()
      for (let index = 0; index < 2; index++) {
        const result = await sandbox.execute("node probe.cjs")
        expect(result.exitCode).toBe(0)
        expect(result.output).toContain("probe-ok")
      }
      expect(request).toHaveBeenCalledTimes(3)
      expect(raw).toHaveBeenCalledTimes(2)
      expect(readFileSync(path.join(root, "calls.txt"), "utf8")).toBe("called\ncalled\n")
    },
    30_000
  )
})
