import { tmpdir } from "os"
import path from "path"
import { execFileSync } from "child_process"
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "fs"
import { describe, expect, it, vi } from "vitest"
import { ApprovalStore } from "./approval-store"
import { ToolOrchestrator, type RawExecuteFn, type RequestApprovalFn } from "./tool-orchestrator"
import type { ApprovalDecision } from "../types"

vi.mock("electron", () => ({
  app: { getPath: () => tmpdir(), getName: () => "cmb-test", getVersion: () => "0.0.0" },
  BrowserWindow: { getAllWindows: () => [] },
  dialog: {},
  ipcMain: { handle: () => undefined }
}))

describe("ToolOrchestrator YOLO git behavior", () => {
  it("uses IM-only approval for execute but never waits for desktop Git dialogs", async () => {
    const root = mkdtempSync(path.join(tmpdir(), "card-im-only-"))
    try {
      initRepository(root)
      const raw = vi.fn<RawExecuteFn>().mockResolvedValue({
        output: "done",
        exitCode: 0,
        truncated: false
      })
      const request = vi.fn<RequestApprovalFn>().mockResolvedValue({
        type: "approve",
        tool_call_id: "im-once"
      })
      const channel = vi.fn(
        (operation: "execute" | "git_commit" | "git_push") => operation === "execute"
      )
      const orchestrator = new ToolOrchestrator(
        new ApprovalStore(),
        raw,
        request,
        () => true,
        false,
        true,
        root,
        undefined,
        channel
      )
      for (const command of ["git push origin HEAD", "git commit -m test -- file.txt"]) {
        expect(await orchestrator.execute(command, root, "none", "posix")).toMatchObject({
          executionStatus: "needs_review"
        })
      }
      expect(channel.mock.calls.map(([operation]) => operation)).toEqual(["git_push", "git_commit"])
      expect(request).not.toHaveBeenCalled()
      expect(raw).not.toHaveBeenCalled()
      expect(await orchestrator.execute("node probe.cjs", root, "none", "posix")).toMatchObject({
        exitCode: 0
      })
      expect(request).toHaveBeenCalledOnce()
      expect(request.mock.calls[0][0].operation).toBe("execute")
      expect(raw).toHaveBeenCalledOnce()

      const worktree = new ToolOrchestrator(
        new ApprovalStore(),
        raw,
        request,
        () => true,
        false,
        false,
        root,
        undefined,
        channel
      )
      expect(await worktree.execute("git push origin HEAD", root, "none", "posix")).toMatchObject({
        exitCode: 0
      })
      expect(request).toHaveBeenCalledTimes(2)
      expect(request.mock.calls[1][0].operation).toBe("execute")
      expect(channel.mock.calls.at(-1)).toEqual([
        "execute",
        expect.objectContaining({ command: "git push origin HEAD", cwd: root })
      ])
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })

  it("uses a scoped session approval for known commands without an interactive channel", async () => {
    let interactive = true
    const raw = vi.fn<RawExecuteFn>().mockResolvedValue({
      output: "merged",
      exitCode: 0,
      truncated: false
    })
    const request = vi.fn<RequestApprovalFn>().mockResolvedValue({
      type: "approve_session",
      tool_call_id: "merge"
    })
    const orchestrator = new ToolOrchestrator(
      new ApprovalStore(),
      raw,
      request,
      () => false,
      false,
      true,
      undefined,
      undefined,
      () => interactive
    )
    expect(
      (await orchestrator.execute("git merge feature", process.cwd(), "none", "posix")).exitCode
    ).toBe(0)
    interactive = false
    expect(
      (await orchestrator.execute("git merge feature", process.cwd(), "none", "posix")).exitCode
    ).toBe(0)
    expect(raw).toHaveBeenCalledTimes(2)
    expect(request).toHaveBeenCalledOnce()
    expect(
      await orchestrator.execute("git merge other", process.cwd(), "none", "posix")
    ).toMatchObject({ executionStatus: "needs_review" })
    expect(raw).toHaveBeenCalledTimes(2)
  })

  it.each([false, true])(
    "does not wait for push approval without a channel, ordinary=%s",
    async (ordinary) => {
      const raw = vi.fn<RawExecuteFn>()
      const request = vi.fn<RequestApprovalFn>()
      const orchestrator = new ToolOrchestrator(
        new ApprovalStore(),
        raw,
        request,
        () => true,
        false,
        ordinary,
        undefined,
        undefined,
        () => false
      )
      expect(
        await orchestrator.execute("git push origin HEAD", process.cwd(), "none", "posix")
      ).toMatchObject({ executionStatus: "needs_review" })
      expect(raw).not.toHaveBeenCalled()
      expect(request).not.toHaveBeenCalled()
    }
  )

  it("does not wait for the task-card dialog without an approval channel", async () => {
    const root = mkdtempSync(path.join(tmpdir(), "card-no-channel-"))
    try {
      initRepository(root)
      const raw = vi.fn<RawExecuteFn>()
      const request = vi.fn<RequestApprovalFn>()
      const orchestrator = new ToolOrchestrator(
        new ApprovalStore(),
        raw,
        request,
        () => true,
        false,
        true,
        root,
        undefined,
        () => false
      )
      expect(
        await orchestrator.execute("git commit -m test -- file.txt", root, "none", "posix")
      ).toMatchObject({ executionStatus: "needs_review" })
      expect(raw).not.toHaveBeenCalled()
      expect(request).not.toHaveBeenCalled()
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })

  it("approves an unknown outside-sandbox retry once with its final execution context", async () => {
    const raw = vi
      .fn<RawExecuteFn>()
      .mockResolvedValueOnce({ output: "Access is denied", exitCode: 1, truncated: false })
      .mockResolvedValueOnce({ output: "done", exitCode: 0, truncated: false })
    const request = vi.fn<RequestApprovalFn>().mockResolvedValue({
      type: "approve",
      tool_call_id: "retry"
    })
    const orchestrator = new ToolOrchestrator(new ApprovalStore(), raw, request, () => true)
    const command = "node script.cjs"
    expect(
      await orchestrator.execute(command, process.cwd(), "unelevated", "powershell", "posix")
    ).toMatchObject({ exitCode: 0 })
    expect(request).toHaveBeenCalledTimes(2)
    expect(request.mock.calls[1][0]).toMatchObject({
      command,
      cwd: process.cwd(),
      allowed_approval_types: ["approve", "reject"]
    })
    expect(request.mock.calls[1][0].reason).toContain("Shell: posix")
    expect(request.mock.calls[1][0].reason).toContain("间接 Git")
    expect(raw.mock.calls).toEqual([
      [command, "unelevated", process.cwd()],
      [command, "none", process.cwd()]
    ])
  })

  it.each(["reject", "approve_session", "approve_permanent"] as const)(
    "does not accept %s for an unknown sandbox retry",
    async (type) => {
      const raw = vi.fn<RawExecuteFn>()
      const request = vi.fn<RequestApprovalFn>().mockResolvedValue({ type, tool_call_id: "retry" })
      const orchestrator = new ToolOrchestrator(new ApprovalStore(), raw, request, () => true)
      await orchestrator.maybeRetryOutsideSandbox(
        "node script.cjs",
        process.cwd(),
        "unelevated",
        { output: "Access is denied", exitCode: 1, truncated: false },
        "posix"
      )
      expect(request).toHaveBeenCalledOnce()
      expect(raw).not.toHaveBeenCalled()
    }
  )

  it("returns needs_review when a sandbox retry has no approval channel", async () => {
    const raw = vi.fn<RawExecuteFn>().mockResolvedValue({
      output: "Access is denied",
      exitCode: 1,
      truncated: false
    })
    const request = vi.fn<RequestApprovalFn>()
    const orchestrator = new ToolOrchestrator(
      new ApprovalStore(),
      raw,
      request,
      () => true,
      false,
      true,
      undefined,
      undefined,
      () => false
    )
    const result = await orchestrator.execute(
      "npm run build",
      process.cwd(),
      "unelevated",
      "powershell"
    )
    expect(result).toMatchObject({ executionStatus: "needs_review" })
    expect(result.output).toContain("Access is denied")
    expect(raw).toHaveBeenCalledTimes(1)
    expect(request).not.toHaveBeenCalled()
  })
  it.each([false, true])("requires a fresh unknown-script approval with YOLO=%s", async (yolo) => {
    const store = new ApprovalStore()
    const raw = vi
      .fn<RawExecuteFn>()
      .mockResolvedValue({ output: "done", exitCode: 0, truncated: false })
    const approve = vi
      .fn<RequestApprovalFn>()
      .mockResolvedValue({ type: "approve", tool_call_id: "test" })
    const orchestrator = new ToolOrchestrator(store, raw, approve, () => yolo)
    const command = 'eval "$SCRIPT"'
    store.put(command, "approved_permanent")
    store.put(store.makeKey(command, process.cwd(), "none"), "approved_session")
    for (let i = 0; i < 2; i++) {
      expect((await orchestrator.execute(command, process.cwd(), "none", "posix")).exitCode).toBe(0)
    }
    expect(raw).toHaveBeenCalledTimes(2)
    expect(approve).toHaveBeenCalledTimes(2)
    expect(approve.mock.calls[0][0].allowed_approval_types).toEqual(["approve", "reject"])
    expect(approve.mock.calls[0][0].reason).toContain("间接 Git")
  })

  it("checks the complete final approval before waiting for a remote-only channel", async () => {
    const raw = vi.fn<RawExecuteFn>()
    const approve = vi.fn<RequestApprovalFn>()
    const available = vi.fn().mockReturnValue(false)
    const orchestrator = new ToolOrchestrator(
      new ApprovalStore(),
      raw,
      approve,
      () => true,
      false,
      true,
      undefined,
      undefined,
      available
    )
    const command = `node -e '${"x".repeat(30_000)}'`
    expect(await orchestrator.execute(command, process.cwd(), "none", "posix")).toMatchObject({
      executionStatus: "needs_review"
    })
    expect(available).toHaveBeenCalledWith(
      "execute",
      expect.objectContaining({
        command,
        cwd: process.cwd(),
        operation: "execute",
        reason: expect.stringContaining("间接 Git")
      })
    )
    expect(raw).not.toHaveBeenCalled()
    expect(approve).not.toHaveBeenCalled()
    available.mockClear()
    expect(
      await orchestrator.maybeRetryOutsideSandbox(
        command,
        process.cwd(),
        "unelevated",
        { output: "Access is denied", exitCode: 1, truncated: false },
        "posix"
      )
    ).toMatchObject({ executionStatus: "needs_review" })
    expect(available).toHaveBeenCalledWith(
      "execute",
      expect.objectContaining({
        command,
        cwd: process.cwd(),
        retry_reason: expect.any(String)
      })
    )
    expect(raw).not.toHaveBeenCalled()
    expect(approve).not.toHaveBeenCalled()
  })

  it("keeps an unknown script unstarted without an interactive approval channel", async () => {
    const raw = vi.fn<RawExecuteFn>()
    const approve = vi.fn<RequestApprovalFn>()
    const orchestrator = new ToolOrchestrator(
      new ApprovalStore(),
      raw,
      approve,
      () => true,
      false,
      true,
      undefined,
      undefined,
      async () => false
    )
    expect(
      await orchestrator.execute('eval "$SCRIPT"', process.cwd(), "none", "posix")
    ).toMatchObject({ exitCode: 1, executionStatus: "needs_review" })
    expect(raw).not.toHaveBeenCalled()
    expect(approve).not.toHaveBeenCalled()
  })

  it.each(["reject", "approve_session", "approve_permanent"] as const)(
    "does not accept %s as a one-shot unknown approval",
    async (type) => {
      const raw = vi.fn<RawExecuteFn>()
      const approve = vi.fn<RequestApprovalFn>().mockResolvedValue({ type, tool_call_id: "test" })
      const orchestrator = new ToolOrchestrator(new ApprovalStore(), raw, approve, () => true)
      expect(
        await orchestrator.execute('eval "$SCRIPT"', process.cwd(), "none", "posix")
      ).toMatchObject({ exitCode: 1, executionStatus: "rejected" })
      expect(raw).not.toHaveBeenCalled()
    }
  )

  it("does not retry an approved unknown script when retry has been disabled", async () => {
    const raw = vi
      .fn<RawExecuteFn>()
      .mockResolvedValue({ output: "EACCES permission denied", exitCode: 1, truncated: false })
    const approve = vi
      .fn<RequestApprovalFn>()
      .mockResolvedValue({ type: "approve", tool_call_id: "test" })
    const orchestrator = new ToolOrchestrator(new ApprovalStore(), raw, approve, () => true)
    await orchestrator.execute(
      'eval "$SCRIPT"',
      process.cwd(),
      "readonly",
      "posix",
      "posix",
      undefined,
      () => false
    )
    expect(raw).toHaveBeenCalledTimes(1)
    expect(approve).toHaveBeenCalledTimes(1)
  })

  function initRepository(repoPath: string): void {
    mkdirSync(repoPath, { recursive: true })
    const git = (args: string[]): void => {
      execFileSync("git", args, {
        cwd: repoPath,
        env: {
          ...process.env,
          GIT_CONFIG_GLOBAL: "/dev/null",
          GIT_CONFIG_SYSTEM: "/dev/null",
          GIT_AUTHOR_NAME: "t",
          GIT_AUTHOR_EMAIL: "t@t",
          GIT_COMMITTER_NAME: "t",
          GIT_COMMITTER_EMAIL: "t@t"
        }
      })
    }
    git(["init", "-q"])
    writeFileSync(path.join(repoPath, "file.txt"), "initial\n")
    git(["add", "."])
    git(["commit", "-q", "-m", "initial"])
    writeFileSync(path.join(repoPath, "file.txt"), "changed\n")
  }
  it("returns needs_review if the approval channel disappears before a decision", async () => {
    const rawExecute = vi.fn<RawExecuteFn>()
    const orchestrator = new ToolOrchestrator(
      new ApprovalStore(),
      rawExecute,
      async (request) => ({
        type: "error",
        tool_call_id: request.tool_call.id,
        channelUnavailable: true
      }),
      () => true
    )
    const result = await orchestrator.execute("node probe.cjs", process.cwd(), "none")
    expect(result.executionStatus).toBe("needs_review")
    expect(rawExecute).not.toHaveBeenCalled()
  })

  it("runs git merge without an approval prompt in YOLO mode", async () => {
    const rawExecute = vi.fn<RawExecuteFn>().mockResolvedValue({
      output: "merge ok",
      exitCode: 0,
      truncated: false
    })
    const requestApproval = vi.fn<RequestApprovalFn>()
    const orchestrator = new ToolOrchestrator(
      new ApprovalStore(),
      rawExecute,
      requestApproval,
      () => true
    )

    const result = await orchestrator.execute(
      "git -C /c/ai/CmbCoworkAgent merge codex/git-panel-lazy-diff",
      "C:/ai/CmbCoworkAgent",
      "none"
    )

    expect(result.output).toBe("merge ok")
    expect(rawExecute).toHaveBeenCalledTimes(1)
    expect(requestApproval).not.toHaveBeenCalled()
  })

  it("runs force push without an approval prompt in YOLO mode", async () => {
    const rawExecute = vi.fn<RawExecuteFn>().mockResolvedValue({
      output: "force push ok",
      exitCode: 0,
      truncated: false
    })
    const requestApproval = vi.fn<RequestApprovalFn>()
    const orchestrator = new ToolOrchestrator(
      new ApprovalStore(),
      rawExecute,
      requestApproval,
      () => true
    )

    const result = await orchestrator.execute("git push --force", "C:/ai/CmbCoworkAgent", "none")

    expect(result.output).toBe("force push ok")
    expect(rawExecute).toHaveBeenCalledTimes(1)
    expect(requestApproval).not.toHaveBeenCalled()
  })

  it("keeps force push behind approval outside YOLO mode", async () => {
    const rawExecute = vi.fn<RawExecuteFn>().mockResolvedValue({
      output: "should not run",
      exitCode: 0,
      truncated: false
    })
    const requestApproval = vi.fn<RequestApprovalFn>().mockResolvedValue({
      type: "reject",
      tool_call_id: "test"
    } satisfies ApprovalDecision)
    const orchestrator = new ToolOrchestrator(
      new ApprovalStore(),
      rawExecute,
      requestApproval,
      () => false
    )

    const result = await orchestrator.execute("git push --force", "C:/ai/CmbCoworkAgent", "none")

    expect(result.exitCode).toBe(1)
    expect(result.output).toContain("Command rejected")
    expect(rawExecute).not.toHaveBeenCalled()
    expect(requestApproval).toHaveBeenCalledTimes(1)
  })

  it("marks ordinary shell approval requests as execute operations", async () => {
    const rawExecute = vi.fn<RawExecuteFn>()
    const requestApproval = vi.fn<RequestApprovalFn>().mockResolvedValue({
      type: "reject",
      tool_call_id: "test"
    } satisfies ApprovalDecision)
    const orchestrator = new ToolOrchestrator(
      new ApprovalStore(),
      rawExecute,
      requestApproval,
      () => false
    )
    const command = "custom-risky-command --inspect"

    await orchestrator.execute(command, process.cwd(), "none")

    expect(requestApproval).toHaveBeenCalledTimes(1)
    expect(requestApproval.mock.calls[0][0]).toMatchObject({
      operation: "execute",
      command
    })
    expect(rawExecute).not.toHaveBeenCalled()
  })

  it("reports push-specific cwd validation errors for routed git push commands", async () => {
    const rawExecute = vi.fn<RawExecuteFn>().mockResolvedValue({
      output: "should not run",
      exitCode: 0,
      truncated: false
    })
    const requestApproval = vi.fn<RequestApprovalFn>()
    const orchestrator = new ToolOrchestrator(
      new ApprovalStore(),
      rawExecute,
      requestApproval,
      () => false
    )
    const cwd = process.cwd()
    const missingGitCwd = path.join(cwd, ".missing-git-push-cwd-for-test")

    const result = await orchestrator.execute(`git -C "${missingGitCwd}" push`, cwd, "none")

    expect(result.exitCode).toBe(1)
    expect(result.output).toContain("`git push` 的工作目录不存在")
    expect(result.output).not.toContain("git commit")
    expect(result.output).not.toContain("任务卡片")
    expect(rawExecute).not.toHaveBeenCalled()
    expect(requestApproval).not.toHaveBeenCalled()
  })

  it("never offers an unsandboxed retry for an isolated worktree runtime", async () => {
    const rawExecute = vi.fn<RawExecuteFn>()
    const requestApproval = vi.fn<RequestApprovalFn>()
    const orchestrator = new ToolOrchestrator(
      new ApprovalStore(),
      rawExecute,
      requestApproval,
      () => true,
      false,
      false
    )
    const denied = {
      output: "operation not permitted by sandbox",
      exitCode: 1,
      truncated: false
    }

    const result = await orchestrator.maybeRetryOutsideSandbox(
      "touch escaped.txt",
      process.cwd(),
      "unelevated",
      denied
    )

    expect(result).toBe(denied)
    expect(rawExecute).not.toHaveBeenCalled()
    expect(requestApproval).not.toHaveBeenCalled()
  })

  it("fails closed for commit scope options the task-card dialog cannot reproduce", async () => {
    const rawExecute = vi.fn<RawExecuteFn>()
    const requestApproval = vi.fn<RequestApprovalFn>()
    const orchestrator = new ToolOrchestrator(
      new ApprovalStore(),
      rawExecute,
      requestApproval,
      () => false
    )

    const result = await orchestrator.execute(
      'git commit --pathspec-from-file=files.txt -m "test"',
      process.cwd(),
      "none"
    )

    expect(result.exitCode).toBe(1)
    expect(result.output).toContain("无法安全复现")
    expect(rawExecute).not.toHaveBeenCalled()
    expect(requestApproval).not.toHaveBeenCalled()
  })

  it("preserves native isolated Git commands and separately approves push", async () => {
    const rawExecute = vi.fn<RawExecuteFn>().mockResolvedValue({
      output: "native git",
      exitCode: 0,
      truncated: false
    })
    const requestApproval = vi.fn<RequestApprovalFn>().mockResolvedValue({
      type: "approve",
      tool_call_id: "isolated-push"
    })
    const orchestrator = new ToolOrchestrator(
      new ApprovalStore(),
      rawExecute,
      requestApproval,
      () => true,
      false,
      false
    )

    for (const command of [
      "git add src/a.ts",
      'git add src/a.ts && git commit -m "isolated"',
      "git commit --amend --no-edit",
      "git commit --fixup HEAD"
    ]) {
      const result = await orchestrator.execute(command, process.cwd(), "none")
      expect(result.exitCode, command).toBe(0)
      expect(result.output, command).toBe("native git")
    }

    const pushed = await orchestrator.execute("git push origin HEAD", process.cwd(), "none")
    expect(pushed.exitCode).toBe(0)
    expect(requestApproval).toHaveBeenCalledTimes(1)
    expect(rawExecute).toHaveBeenCalledWith("git push origin HEAD", "none", process.cwd())

    const forcePush = await orchestrator.execute(
      "git push --force origin HEAD",
      process.cwd(),
      "none"
    )
    expect(forcePush.exitCode).toBe(1)
    expect(forcePush.output).toContain("force push")

    for (const command of [
      "bash -lc 'git push origin HEAD'",
      "git -c alias.pub='!git push origin HEAD' pub"
    ]) {
      const indirectPush = await orchestrator.execute(command, process.cwd(), "none")
      expect(indirectPush.exitCode, command).toBe(1)
      expect(indirectPush.output, command).toContain("must be issued directly")
      expect(rawExecute).not.toHaveBeenCalledWith(command, "none", process.cwd())
    }
    expect(requestApproval).toHaveBeenCalledTimes(1)
  })

  it("reads the latest global YOLO state for each operation", async () => {
    let yoloMode = false
    const rawExecute = vi.fn<RawExecuteFn>().mockResolvedValue({
      output: "push ok",
      exitCode: 0,
      truncated: false
    })
    const requestApproval = vi.fn<RequestApprovalFn>().mockResolvedValue({
      type: "reject",
      tool_call_id: "force-push"
    })
    const orchestrator = new ToolOrchestrator(
      new ApprovalStore(),
      rawExecute,
      requestApproval,
      () => yoloMode
    )

    const rejected = await orchestrator.execute("git push --force", process.cwd(), "none")
    expect(rejected.exitCode).toBe(1)
    expect(requestApproval).toHaveBeenCalledTimes(1)
    expect(rawExecute).not.toHaveBeenCalled()

    yoloMode = true
    const approved = await orchestrator.execute("git push --force", process.cwd(), "none")
    expect(approved.exitCode).toBe(0)
    expect(rawExecute).toHaveBeenCalledTimes(1)

    yoloMode = false
    await orchestrator.execute("git push --force", process.cwd(), "none")
    expect(requestApproval).toHaveBeenCalledTimes(2)
  })

  it("rejects a bare commit instead of restaging unstaged hunks from indexed files", async () => {
    const rawExecute = vi.fn<RawExecuteFn>()
    const requestApproval = vi.fn<RequestApprovalFn>()
    const orchestrator = new ToolOrchestrator(
      new ApprovalStore(),
      rawExecute,
      requestApproval,
      () => false,
      false,
      true,
      process.cwd()
    )

    const result = await orchestrator.execute('git commit -m "test"', process.cwd(), "none")

    expect(result.exitCode).toBe(1)
    expect(result.output).toContain("必须指定明确文件路径")
    expect(result.output).toContain("暂存区/未暂存片段语义")
    expect(rawExecute).not.toHaveBeenCalled()
    expect(requestApproval).not.toHaveBeenCalled()
  })

  it("projects explicit paths from a nested Git cwd to the repository operation target", async () => {
    const workspace = process.cwd()
    const nestedCwd = path.join(workspace, "src", "main")
    const rawExecute = vi.fn<RawExecuteFn>()
    const requestApproval = vi.fn<RequestApprovalFn>().mockResolvedValue({
      type: "reject",
      tool_call_id: "test"
    } satisfies ApprovalDecision)
    const orchestrator = new ToolOrchestrator(
      new ApprovalStore(),
      rawExecute,
      requestApproval,
      () => false,
      false,
      true,
      workspace
    )

    await orchestrator.execute(
      'git commit -m "test" -- agent/tool-orchestrator.ts',
      nestedCwd,
      "none"
    )

    expect(requestApproval).toHaveBeenCalledTimes(1)
    expect(requestApproval.mock.calls[0][0]).toMatchObject({
      operation: "git_commit",
      suggestedCommitFilePaths: ["src/main/agent/tool-orchestrator.ts"],
      suggestedCommitFileBasePath: path.resolve(workspace),
      suggestedGitWorktreePath: path.resolve(workspace),
      suggestedCommitFileSelectionSource: "pathspec"
    })
    expect(rawExecute).not.toHaveBeenCalled()
  })

  it("routes a commit from a multi-repository parent to a target-selection approval", async () => {
    const workspace = mkdtempSync(path.join(tmpdir(), "agent-multi-repo-"))
    try {
      const repoA = path.join(workspace, "repo-a")
      const repoB = path.join(workspace, "repo-b")
      initRepository(repoA)
      initRepository(repoB)
      const rawExecute = vi.fn<RawExecuteFn>()
      const requestApproval = vi.fn<RequestApprovalFn>().mockResolvedValue({
        type: "reject",
        tool_call_id: "test"
      } satisfies ApprovalDecision)
      const orchestrator = new ToolOrchestrator(
        new ApprovalStore(),
        rawExecute,
        requestApproval,
        () => false,
        false,
        true,
        workspace
      )

      await orchestrator.execute('git commit -m "test" -- repo-a/file.txt', workspace, "none")

      expect(requestApproval).toHaveBeenCalledTimes(1)
      expect(requestApproval.mock.calls[0][0]).toMatchObject({
        operation: "git_commit",
        suggestedCommitFilePaths: ["repo-a/file.txt"],
        suggestedCommitFileBasePath: path.resolve(workspace),
        suggestedGitWorktreePath: undefined,
        suggestedGitRepositories: [
          { path: path.resolve(repoA), displayPath: "repo-a" },
          { path: path.resolve(repoB), displayPath: "repo-b" }
        ]
      })
      expect(rawExecute).not.toHaveBeenCalled()
    } finally {
      rmSync(workspace, { recursive: true, force: true })
    }
  })

  it("offers only task-authorized repositories when the session also contains an unrelated repository", async () => {
    const directory = mkdtempSync(path.join(tmpdir(), "agent-bound-multi-repo-"))
    const workspace = path.join(directory, "workspace")
    const local = path.join(workspace, "local")
    const registered = [path.join(directory, "billing"), path.join(directory, "ledger")]
    const bindingModule = await import("../services/task-commit-binding")
    const binding = vi.spyOn(bindingModule, "readTaskCommitBinding").mockResolvedValue({
      version: "v1",
      workspacePath: workspace,
      cardNumber: "C-1",
      repositoryPaths: registered
    })
    try {
      for (const repo of [local, ...registered]) initRepository(repo)
      const raw = vi.fn<RawExecuteFn>()
      const approve = vi
        .fn<RequestApprovalFn>()
        .mockResolvedValue({ type: "reject", tool_call_id: "test" })
      const agent = new ToolOrchestrator(
        new ApprovalStore(),
        raw,
        approve,
        () => false,
        false,
        true,
        workspace,
        { threadId: "task", canReview: () => true }
      )
      await agent.execute('git commit -m "test" -- file.txt', workspace, "none")
      expect(approve).toHaveBeenCalledTimes(1)
      expect(approve.mock.calls[0][0].suggestedGitRepositories?.map((repo) => repo.path)).toEqual(
        registered
      )
      await agent.execute('git commit -m "test" -- local/file.txt', workspace, "none")
      expect(approve.mock.calls[1][0].suggestedCommitFilePaths).toEqual([
        path.join(local, "file.txt")
      ])
      const denied = await agent.execute(
        'git -C local commit -m "test" -- file.txt',
        workspace,
        "none"
      )
      expect(denied.output).toContain("未登记")
      expect(approve).toHaveBeenCalledTimes(2)
      expect(raw).not.toHaveBeenCalled()
    } finally {
      binding.mockRestore()
      rmSync(directory, { recursive: true, force: true })
    }
  })

  it("infers the only repository below a non-Git parent without showing a target selector", async () => {
    const workspace = mkdtempSync(path.join(tmpdir(), "agent-single-child-repo-"))
    try {
      const repository = path.join(workspace, "repo-a")
      initRepository(repository)
      const rawExecute = vi.fn<RawExecuteFn>()
      const requestApproval = vi.fn<RequestApprovalFn>().mockResolvedValue({
        type: "reject",
        tool_call_id: "test"
      } satisfies ApprovalDecision)
      const orchestrator = new ToolOrchestrator(
        new ApprovalStore(),
        rawExecute,
        requestApproval,
        () => false,
        false,
        true,
        workspace
      )

      await orchestrator.execute('git commit -m "test" -- repo-a/file.txt', workspace, "none")

      expect(requestApproval).toHaveBeenCalledTimes(1)
      expect(requestApproval.mock.calls[0][0]).toMatchObject({
        operation: "git_commit",
        suggestedCommitFilePaths: ["file.txt"],
        suggestedCommitFileBasePath: path.resolve(repository),
        suggestedGitWorktreePath: path.resolve(repository),
        suggestedGitRepositories: undefined
      })
      expect(rawExecute).not.toHaveBeenCalled()
    } finally {
      rmSync(workspace, { recursive: true, force: true })
    }
  })

  it("returns the ignored-only auto-dismiss reason to the Agent verbatim", async () => {
    const workspace = process.cwd()
    const message = "Agent 指定的文件均被 Git ignore，未发起提交。"
    const rawExecute = vi.fn<RawExecuteFn>()
    const requestApproval = vi.fn<RequestApprovalFn>().mockResolvedValue({
      type: "approve",
      tool_call_id: "test",
      commitResult: { success: false, error: message }
    } satisfies ApprovalDecision)
    const orchestrator = new ToolOrchestrator(
      new ApprovalStore(),
      rawExecute,
      requestApproval,
      () => false,
      false,
      true,
      workspace
    )

    const result = await orchestrator.execute(
      'git commit -m "test" -- manual-tests/agent-commit-ignore/ignored-secret.log',
      workspace,
      "none"
    )

    expect(result).toMatchObject({ output: message, exitCode: 1 })
    expect(rawExecute).not.toHaveBeenCalled()
  })

  it.skipIf(process.platform !== "win32")(
    "projects MSYS absolute pathspecs from Git Bash on Windows",
    async () => {
      const workspace = process.cwd()
      const msysWorkspace = `/${workspace[0].toLowerCase()}${workspace
        .slice(2)
        .replace(/\\/g, "/")}`
      const rawExecute = vi.fn<RawExecuteFn>()
      const requestApproval = vi.fn<RequestApprovalFn>().mockResolvedValue({
        type: "reject",
        tool_call_id: "test"
      } satisfies ApprovalDecision)
      const orchestrator = new ToolOrchestrator(
        new ApprovalStore(),
        rawExecute,
        requestApproval,
        () => false,
        false,
        true,
        workspace
      )

      await orchestrator.execute(
        `git commit -m "test" -- '${msysWorkspace}/src/main/agent/tool-orchestrator.ts'`,
        workspace,
        "none",
        "posix"
      )

      expect(requestApproval.mock.calls[0][0]).toMatchObject({
        operation: "git_commit",
        suggestedCommitFilePaths: ["src/main/agent/tool-orchestrator.ts"]
      })
      expect(rawExecute).not.toHaveBeenCalled()
    }
  )

  it("requires one-shot review of a Git alias in YOLO mode", async () => {
    const rawExecute = vi.fn<RawExecuteFn>()
    const requestApproval = vi
      .fn<RequestApprovalFn>()
      .mockResolvedValue({ type: "reject", tool_call_id: "test" })
    const orchestrator = new ToolOrchestrator(
      new ApprovalStore(),
      rawExecute,
      requestApproval,
      () => true
    )

    const result = await orchestrator.execute(
      "git -c alias.ci='!git add -f .env && git commit -m bypass' ci",
      process.cwd(),
      "none"
    )

    expect(result.exitCode).toBe(1)
    expect(result.output).toContain("Command rejected")
    expect(rawExecute).not.toHaveBeenCalled()
    expect(requestApproval).toHaveBeenCalledOnce()
    expect(requestApproval.mock.calls[0][0].allowed_approval_types).toEqual(["approve", "reject"])
  })

  it.each([false, true])("preserves Git safety decisions when YOLO is %s", async (yolo) => {
    const rawExecute = vi.fn<RawExecuteFn>().mockResolvedValue({
      output: "rewrite completed",
      exitCode: 0,
      truncated: false
    })
    const requestApproval = vi.fn<RequestApprovalFn>().mockResolvedValue({
      type: "reject",
      tool_call_id: "test"
    } satisfies ApprovalDecision)
    const orchestrator = new ToolOrchestrator(
      new ApprovalStore(),
      rawExecute,
      requestApproval,
      () => yolo
    )
    const cwd = process.cwd()
    const rewrite = "node <<'EOF'\nconst seenKeys = new Set()\nseenKeys.add('input')\nEOF"

    const ordinary = await orchestrator.execute(rewrite, cwd, "none", "posix")
    expect(ordinary.exitCode).toBe(1)
    expect(rawExecute).not.toHaveBeenCalled()
    expect(requestApproval).toHaveBeenCalledOnce()
    rawExecute.mockClear()
    requestApproval.mockClear()
    for (const [index, command] of [
      "git add -f .env",
      "for c in HEAD; do git add -f .env; done",
      'for c in HEAD; do echo "$(git add -f .env)"; done',
      'for c in HEAD; do bash -c "git add -f .env"; done',
      "sh -c 'for c in HEAD; do bash -c \"git add -f .env\"; done'",
      "for c in HEAD; do git show --ext-diff $c; done",
      "for c in add; do git $c -f .env; done",
      'rg $options "git add -f" src',
      "git diff $options -- src/*",
      "cat > /tmp/force.sh <<'EOF'\ngit add -f .env\nEOF\nsh /tmp/force.sh",
      "cat > /tmp/force.sh <<'EOF'\ngit add -f .env\nEOF\n$RUN /tmp/force.sh",
      "node <<'EOF'\nrequire('node:child_process').execSync('git add -f .env')\nEOF",
      "python3 <<'PY'\nimport subprocess\nsubprocess.run(['git', 'add', '-f', '.env'])\nPY",
      "$BIN add = -f .env",
      "$BIN add.foo -f .env",
      "$BIN foo.add -f .env",
      "$BIN .add -f .env",
      "$BIN seenKeys.add -f .env",
      "$BIN const add -f .env",
      "$BIN var commit",
      "/cmd/g?t.exe foo.add -f .env",
      "sudo /cmd/g?t.exe foo.add -f .env",
      "( /cmd/g?t.exe foo.add -f .env )"
    ].entries()) {
      const blocked = await orchestrator.execute(command, cwd, "none", "posix")
      expect(blocked.exitCode).toBe(1)
      expect(blocked.output).toContain(
        index < 5 ? "Command forbidden:" : "Command rejected by user."
      )
    }
    for (const { command, shellSyntax } of [
      { command: 'rg @options "git add -f" src', shellSyntax: "powershell" as const },
      { command: "git diff @options -- src/*", shellSyntax: "powershell" as const },
      { command: "%BIN% commit.foo", shellSyntax: "cmd" as const },
      { command: "%BIN% const add -f .env", shellSyntax: "cmd" as const },
      {
        command: "Write-Output $(& $exe const add -f .env)",
        shellSyntax: "powershell" as const
      },
      { command: "& $exe foo.add -f .env", shellSyntax: "powershell" as const }
    ]) {
      const blocked = await orchestrator.execute(command, cwd, "none", shellSyntax)
      expect(blocked.exitCode).toBe(1)
      expect(blocked.output).toContain("Command rejected by user.")
    }
    const denied = await orchestrator.execute("$BIN add = -f .env", cwd, "none", "posix")
    expect(denied.exitCode).toBe(1)
    expect(denied.output).toContain("Command rejected by user.")
    expect(denied.output).not.toContain("forced git add")
    expect(rawExecute).not.toHaveBeenCalled()
    expect(requestApproval).toHaveBeenCalled()
    expect(
      requestApproval.mock.calls.every(
        ([request]) => request.allowed_approval_types?.join(",") === "approve,reject"
      )
    ).toBe(true)
  })

  it.each([false, true])("executes ordinary Git-text commands when YOLO is %s", async (yolo) => {
    const rawExecute = vi.fn<RawExecuteFn>().mockResolvedValue({
      output: "ordinary command completed",
      exitCode: 0,
      truncated: false
    })
    const requestApproval = vi.fn<RequestApprovalFn>().mockResolvedValue({
      type: "approve",
      tool_call_id: "test"
    } satisfies ApprovalDecision)
    const orchestrator = new ToolOrchestrator(
      new ApprovalStore(),
      rawExecute,
      requestApproval,
      () => yolo
    )
    for (const { command, shellSyntax, needsReview, oneShot } of [
      {
        command: "node <<'EOF'\nconst $seen = new Set()\n$seen.add('input')\nEOF",
        shellSyntax: "posix" as const,
        needsReview: true,
        oneShot: true
      },
      {
        command: "cat <<'EOF'\ngit add -f .env\ngit commit -m example\nEOF",
        shellSyntax: "posix" as const,
        needsReview: true,
        oneShot: true
      },
      {
        command: 'echo "git add -f $file"',
        shellSyntax: "posix" as const,
        needsReview: true
      },
      {
        command: 'Write-Output "git add -f $file"',
        shellSyntax: "powershell" as const,
        needsReview: true,
        oneShot: true
      },
      {
        command: "git diff -- src/*",
        shellSyntax: "posix" as const,
        needsReview: false
      },
      {
        command: "git status --short $path",
        shellSyntax: "powershell" as const,
        needsReview: true
      },
      {
        command:
          "cd /Users/chenqiang/Desktop/projects/CmbCoworkAgent && " +
          'for c in HEAD main; do echo "##### $c $(git log -1 --format=%s $c)"; ' +
          'git show --stat --format="  author=%an date=%ad" $c | head -60; ' +
          "echo; done 2>&1 | head -400",
        shellSyntax: "posix" as const,
        needsReview: true
      },
      {
        command: 'for c in HEAD; do echo "git commit -m example; git add -f .env"; done',
        shellSyntax: "posix" as const,
        needsReview: true
      }
    ]) {
      rawExecute.mockClear()
      requestApproval.mockClear()
      const result = await orchestrator.execute(command, process.cwd(), "none", shellSyntax)
      expect(result.exitCode).toBe(0)
      expect(rawExecute).toHaveBeenCalledTimes(1)
      expect(requestApproval).toHaveBeenCalledTimes(oneShot || (!yolo && needsReview) ? 1 : 0)
      if (oneShot || (!yolo && needsReview)) {
        expect(requestApproval.mock.calls[0][0].operation).toBe("execute")
      }
    }
  })

  it("runs a report-reading loop in Bash only after ordinary command approval", async () => {
    const root = mkdtempSync(path.join(tmpdir(), "report-loop-"))
    const command =
      "cd . && ls -la .cmbdevclaw && for f in case-01/result.json case-02/result.json; " +
      'do echo "===== $f"; /bin/cat "$f"; done; echo "== git =="; ' +
      "git status --short 2>&1 | head -20; git log --oneline 2>&1 | head -10"
    const git = (...args: string[]) => execFileSync("git", args, { cwd: root, encoding: "utf8" })
    const bash = process.platform === "win32" ? "C:/Program Files/Git/bin/bash.exe" : "/bin/bash"
    try {
      initRepository(root)
      mkdirSync(path.join(root, ".cmbdevclaw"))
      for (const folder of ["case-01", "case-02"]) {
        mkdirSync(path.join(root, folder))
        writeFileSync(path.join(root, folder, "result.json"), JSON.stringify({ folder }) + "\n")
      }
      const head = git("rev-parse", "HEAD")
      const index = git("ls-files", "--stage")
      const rawExecute = vi.fn<RawExecuteFn>().mockImplementation(async (script) => ({
        output: execFileSync(bash, ["--noprofile", "--norc", "-c", script], {
          cwd: root,
          encoding: "utf8"
        }),
        exitCode: 0,
        truncated: false
      }))
      for (const type of ["reject", "approve"] as const) {
        const request = vi.fn<RequestApprovalFn>().mockResolvedValue({ type, tool_call_id: "test" })
        const orchestrator = new ToolOrchestrator(
          new ApprovalStore(),
          rawExecute,
          request,
          () => false
        )
        const result = await orchestrator.execute(command, root, "none", "posix")
        expect(request).toHaveBeenCalledTimes(1)
        expect(request.mock.calls[0][0].operation).toBe("execute")
        if (type === "reject") {
          expect(rawExecute).not.toHaveBeenCalled()
          expect(result.output).toContain("Command rejected")
        } else {
          expect(rawExecute).toHaveBeenCalledTimes(1)
          expect(result.exitCode).toBe(0)
          expect(result.output).toContain('{"folder":"case-01"}')
          expect(result.output).toContain('{"folder":"case-02"}')
          expect(result.output).toContain(" M file.txt")
          expect(result.output).toContain("initial")
        }
      }
      expect(git("rev-parse", "HEAD")).toBe(head)
      expect(git("ls-files", "--stage")).toBe(index)
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  }, 15_000)

  it("lets the user reject a read-only POSIX loop without executing it", async () => {
    const rawExecute = vi.fn<RawExecuteFn>()
    const requestApproval = vi.fn<RequestApprovalFn>().mockResolvedValue({
      type: "reject",
      tool_call_id: "test"
    } satisfies ApprovalDecision)
    const orchestrator = new ToolOrchestrator(
      new ApprovalStore(),
      rawExecute,
      requestApproval,
      () => false
    )
    const result = await orchestrator.execute(
      'for c in HEAD; do echo "$(git log -1 --format=%s $c)"; done',
      process.cwd(),
      "none",
      "posix"
    )
    expect(result.output).toContain("Command rejected")
    expect(result.output).not.toContain("Command forbidden")
    expect(requestApproval).toHaveBeenCalledOnce()
    expect(rawExecute).not.toHaveBeenCalled()
  })

  it("uses the actual POSIX shell syntax before the YOLO raw-execute shortcut", async () => {
    const rawExecute = vi.fn<RawExecuteFn>()
    const requestApproval = vi.fn<RequestApprovalFn>()
    const orchestrator = new ToolOrchestrator(
      new ApprovalStore(),
      rawExecute,
      requestApproval,
      () => true
    )

    const result = await orchestrator.execute(
      String.raw`echo \" & git commit -m x -- package.json & echo \"`,
      process.cwd(),
      "none",
      "posix"
    )

    expect(result.exitCode).toBe(1)
    expect(result.output).toContain("串联执行")
    expect(rawExecute).not.toHaveBeenCalled()
    expect(requestApproval).not.toHaveBeenCalled()
  })

  it("never raw-executes a WSL-wrapped commit in YOLO mode", async () => {
    const rawExecute = vi.fn<RawExecuteFn>()
    const requestApproval = vi.fn<RequestApprovalFn>()
    const orchestrator = new ToolOrchestrator(
      new ApprovalStore(),
      rawExecute,
      requestApproval,
      () => true
    )

    const result = await orchestrator.execute(
      "wsl git commit -m x -- package.json",
      process.cwd(),
      "none",
      "posix"
    )

    expect(result.exitCode).toBe(1)
    expect(result.output).toContain("wrapped git commit")
    expect(rawExecute).not.toHaveBeenCalled()
    expect(requestApproval).not.toHaveBeenCalled()
  })

  it("rechecks Git routing when an approved retry changes shell syntax", async () => {
    const rawExecute = vi.fn<RawExecuteFn>()
    const requestApproval = vi.fn<RequestApprovalFn>().mockResolvedValue({
      type: "approve",
      tool_call_id: "retry"
    } satisfies ApprovalDecision)
    const orchestrator = new ToolOrchestrator(
      new ApprovalStore(),
      rawExecute,
      requestApproval,
      () => true
    )
    const command = String.raw`echo \" ; git commit -m x -- package.json ; echo \"`

    const result = await orchestrator.maybeRetryOutsideSandbox(
      command,
      process.cwd(),
      "unelevated",
      { output: "Permission denied", exitCode: 1, truncated: false },
      "posix"
    )

    expect(result.exitCode).toBe(1)
    expect(result.output).toContain("串联执行")
    expect(requestApproval).toHaveBeenCalledTimes(1)
    expect(rawExecute).not.toHaveBeenCalled()
  })
})
