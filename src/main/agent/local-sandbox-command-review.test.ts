import { mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import { afterEach, describe, expect, it, vi } from "vitest"
import { LocalSandbox, type LocalSandboxOptions } from "./local-sandbox"
import { ToolOrchestrator, type RequestApprovalFn } from "./tool-orchestrator"
import { ApprovalStore } from "./approval-store"
import type { CommandShellSyntax } from "./exec-policy"
import { runWithShellExecutionPlan } from "./shell-execution-plan"

const rewrite = vi.hoisted(() => ({ command: undefined as string | undefined }))
vi.mock("../services/market-content", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../services/market-content")>()),
  prepareMarketCommand: (command: string, cwd: string) => ({
    command: rewrite.command ?? command,
    cwd
  })
}))
vi.mock("electron", () => ({
  app: { getPath: () => tmpdir(), getName: () => "shell-review-test", getVersion: () => "0.0.0" },
  BrowserWindow: { getAllWindows: () => [] },
  dialog: {},
  ipcMain: { handle: () => undefined }
}))

const shellResolver = LocalSandbox as unknown as {
  resolveCommandShellSyntax(mode: string): Promise<CommandShellSyntax>
  resolveShell(): Promise<string>
}

const roots: string[] = []
afterEach(async () => {
  rewrite.command = undefined
  vi.restoreAllMocks()
  for (const root of roots.splice(0)) {
    await LocalSandbox.cancelBackgroundTasksAndWait(root)
    await rm(root, { recursive: true, force: true })
  }
})

async function fixture(options: LocalSandboxOptions = {}) {
  const root = await mkdtemp(path.join(tmpdir(), "shell-once-review-"))
  roots.push(root)
  vi.spyOn(shellResolver, "resolveCommandShellSyntax").mockResolvedValue("posix")
  const sandbox = new LocalSandbox({
    rootDir: root,
    runId: root,
    windowsSandbox: "none",
    ...options
  })
  const raw = vi.spyOn(sandbox, "executeRaw").mockResolvedValue({
    output: "done",
    exitCode: 0,
    truncated: false
  })
  return { root, sandbox, raw }
}

describe("LocalSandbox unknown command review", () => {
  it.runIf(process.platform === "win32").each([false, true])(
    "reviews a rewritten project hook in its final Shell before accepting execution, background=%s",
    async (background) => {
      const accepted = vi.fn()
      const { root, sandbox, raw } = await fixture({
        windowsSandbox: "elevated",
        backgroundCommandLifecycle: { accepted, settled: vi.fn() }
      })
      rewrite.command = "node hook.cjs"
      vi.spyOn(
        sandbox as unknown as { isProjectPluginHookCommand(command: string): boolean },
        "isProjectPluginHookCommand"
      ).mockImplementation((command) => command === rewrite.command)
      vi.mocked(shellResolver.resolveCommandShellSyntax).mockImplementation(async (mode) =>
        mode === "none" ? "posix" : "powershell"
      )
      const decision = Promise.withResolvers<{ type: "reject"; tool_call_id: string }>()
      const approve = vi.fn<RequestApprovalFn>().mockImplementation(() => decision.promise)
      sandbox.setOrchestrator(
        new ToolOrchestrator(
          new ApprovalStore(),
          (command, mode, cwd) => sandbox.executeRaw(command, mode, undefined, undefined, { cwd }),
          approve,
          () => true
        )
      )
      const pending = background
        ? sandbox.executeBackground("echo original")
        : sandbox.execute("echo original")
      await vi.waitFor(() => expect(approve).toHaveBeenCalledOnce())
      expect(approve.mock.calls[0][0]).toMatchObject({ command: "node hook.cjs", cwd: root })
      expect(approve.mock.calls[0][0].reason).toContain("Shell: posix")
      expect(accepted).not.toHaveBeenCalled()
      expect(raw).not.toHaveBeenCalled()
      decision.resolve({ type: "reject", tool_call_id: "hook" })
      const result = await pending
      if (typeof result === "string")
        expect(result).toContain("[Command execution status: rejected]")
      else expect(result).toMatchObject({ executionStatus: "rejected" })
      expect(accepted).not.toHaveBeenCalled()
      expect(raw).not.toHaveBeenCalled()
      expect(approve).toHaveBeenCalledOnce()
      expect(LocalSandbox.hasActiveBackgroundTasks(root)).toBe(false)
    }
  )

  it.runIf(process.platform === "win32").each(["echo hook", "node hook.cjs"])(
    "replans project hook %s before acquiring the workspace lock",
    async (command) => {
      const { root, sandbox, raw } = await fixture()
      raw.mockRestore()
      vi.mocked(shellResolver.resolveCommandShellSyntax).mockImplementation(async (mode) =>
        mode === "none" ? "posix" : "powershell"
      )
      vi.spyOn(shellResolver, "resolveShell").mockResolvedValue("C:/Program Files/Git/bin/bash.exe")
      const internals = sandbox as unknown as {
        isProjectPluginHookCommand(command: string): boolean
        buildExecutionEnv(): Promise<NodeJS.ProcessEnv>
        executeOnce(): Promise<{ output: string; exitCode: number; truncated: boolean }>
      }
      vi.spyOn(internals, "isProjectPluginHookCommand").mockReturnValue(true)
      vi.spyOn(internals, "buildExecutionEnv").mockResolvedValue(process.env)
      const processRun = vi.spyOn(internals, "executeOnce").mockResolvedValue({
        output: "hook completed",
        exitCode: 0,
        truncated: false
      })
      const approve = vi
        .fn<RequestApprovalFn>()
        .mockResolvedValue({ type: "approve", tool_call_id: "test" })
      sandbox.setOrchestrator(
        new ToolOrchestrator(
          new ApprovalStore(),
          (command, mode, cwd) => sandbox.executeRaw(command, mode, undefined, undefined, { cwd }),
          approve,
          () => true
        )
      )
      const result = await runWithShellExecutionPlan(
        { command, cwd: root, sandboxMode: "elevated", shellSyntax: "powershell" },
        () => sandbox.executeRaw(command, "elevated", undefined, undefined, { cwd: root })
      )
      expect(result.exitCode).toBe(0)
      expect(processRun).toHaveBeenCalledTimes(1)
      expect(approve).toHaveBeenCalledTimes(command.startsWith("node") ? 1 : 0)
    }
  )

  it.each([false, true])(
    "keeps unknown scripts unstarted without an orchestrator, background=%s",
    async (background) => {
      const { sandbox, raw } = await fixture()
      const result = background
        ? await sandbox.executeBackground('eval "$SCRIPT"')
        : await sandbox.execute('eval "$SCRIPT"')
      if (typeof result === "string") {
        expect(result).toContain("[Command execution status: needs_review]")
      } else {
        expect(result).toMatchObject({ exitCode: 1, executionStatus: "needs_review" })
      }
      expect(raw).not.toHaveBeenCalled()
    }
  )

  it("reviews the final market-rewritten command before executing", async () => {
    const { sandbox, raw } = await fixture()
    rewrite.command = 'eval "$SCRIPT"'
    const approve = vi
      .fn<RequestApprovalFn>()
      .mockResolvedValue({ type: "reject", tool_call_id: "test" })
    sandbox.setOrchestrator(
      new ToolOrchestrator(
        new ApprovalStore(),
        (command, mode, cwd) => sandbox.executeRaw(command, mode, undefined, undefined, { cwd }),
        approve,
        () => true
      )
    )
    expect(await sandbox.execute("echo original")).toMatchObject({ executionStatus: "rejected" })
    expect(approve.mock.calls[0][0].command).toBe('eval "$SCRIPT"')
    expect(raw).not.toHaveBeenCalled()
  })

  it("waits for the one-shot approval before accepting a background task", async () => {
    const { sandbox, raw } = await fixture()
    const approval = Promise.withResolvers<{ type: "approve"; tool_call_id: string }>()
    const approve = vi.fn<RequestApprovalFn>().mockImplementation(() => approval.promise)
    sandbox.setOrchestrator(
      new ToolOrchestrator(
        new ApprovalStore(),
        (command, mode, cwd) => sandbox.executeRaw(command, mode, undefined, undefined, { cwd }),
        approve,
        () => true
      )
    )
    const pending = sandbox.executeBackground('eval "$SCRIPT"')
    await vi.waitFor(() => expect(approve).toHaveBeenCalledOnce())
    expect(raw).not.toHaveBeenCalled()
    approval.resolve({ type: "approve", tool_call_id: "test" })
    expect(await pending).toContain("[Command execution status: running]")
    expect(raw).toHaveBeenCalledTimes(1)
  })
})
