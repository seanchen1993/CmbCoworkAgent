import { execFileSync } from "child_process"
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "fs"
import { tmpdir } from "os"
import { join } from "path"
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest"

const electronSend = vi.hoisted(() => vi.fn())

vi.mock("electron", () => ({
  app: { getPath: () => tmpdir(), getName: () => "cmb-test", getVersion: () => "0.0.0" },
  BrowserWindow: {
    getAllWindows: () => [
      { isDestroyed: () => false, webContents: { send: electronSend } }
    ]
  },
  webContents: { getAllWebContents: () => [] },
  ipcMain: { handle: () => undefined, on: () => undefined }
}))

import { validateWorkflowScript } from "./script"
import { workflowRunManager } from "./run-manager"
import {
  generateWorkflowRunId,
  getWorkflowRunsDir,
  loadWorkflowRun,
  sha256Hex
} from "./run-store"

const PREVIOUS_WORKFLOW_DATA_ROOT = process.env.CMB_COWORK_AGENT_HOME

function git(cwd: string, args: string[]): string {
  return execFileSync("git", ["-C", cwd, ...args], {
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"]
  }).trim()
}

function makeRepo(): string {
  const repo = realpathSync(mkdtempSync(join(tmpdir(), "wf-no-shared-fallback-")))
  git(repo, ["init", "--initial-branch=main"])
  git(repo, ["config", "user.name", "Test User"])
  git(repo, ["config", "user.email", "test@example.com"])
  writeFileSync(join(repo, "README.md"), "base\n")
  git(repo, ["add", "README.md"])
  git(repo, ["commit", "-m", "base"])
  return repo
}

describe("isolated worktree provisioning failure", () => {
  let repo: string
  let workflowDataRoot: string
  let threadId: string
  let runId: string

  beforeEach(() => {
    electronSend.mockClear()
    workflowDataRoot = mkdtempSync(join(tmpdir(), "cmb-workflow-fallback-data-"))
    process.env.CMB_COWORK_AGENT_HOME = workflowDataRoot
    repo = makeRepo()
    threadId = `thread-no-shared-fallback-${Date.now()}`
    runId = generateWorkflowRunId()
  })

  afterEach(async () => {
    try {
      if (workflowRunManager.isActive(threadId)) {
        workflowRunManager.cancel(threadId, runId)
        await workflowRunManager.waitForRunLifecycle(threadId, runId)
      }
    } finally {
      if (PREVIOUS_WORKFLOW_DATA_ROOT === undefined) delete process.env.CMB_COWORK_AGENT_HOME
      else process.env.CMB_COWORK_AGENT_HOME = PREVIOUS_WORKFLOW_DATA_ROOT
      rmSync(repo, { recursive: true, force: true })
      rmSync(workflowDataRoot, { recursive: true, force: true })
    }
  })

  test("never starts the subagent in the shared workspace", async () => {
    const escapedMarker = join(repo, "SHARED-WORKSPACE-FALLBACK.txt")
    const script = `export const meta = { name: "no-shared-fallback", description: "d" }
const result = await agent("create SHARED-WORKSPACE-FALLBACK.txt", { isolation: "worktree" })
return result === null ? "PROVISIONING_BLOCKED" : "UNEXPECTED_AGENT_RESULT"`
    let runtimeStarts = 0

    // Detached source checkouts cannot supply the managed source branch. This
    // provisioning failure must return null, never retry in the shared checkout.
    git(repo, ["checkout", "--detach"])

    await workflowRunManager.prepareLaunch(repo, threadId)
    const launch = workflowRunManager.launch({
      threadId,
      workspacePath: repo,
      runId,
      parsed: validateWorkflowScript(script),
      script,
      scriptSha256: sha256Hex(script),
      subagentDeps: {
        parentThreadId: threadId,
        createRuntime: async (options) => {
          runtimeStarts += 1
          // Make a shared-workspace fallback observable even if a future
          // regression still turns the runtime error into agent() === null.
          if (!options.worktreeIsolation) writeFileSync(escapedMarker, "escaped\n")
          throw new Error("the subagent runtime must not start when provisioning fails")
        },
        cleanupThread: async () => undefined,
        isResumableStreamFailure: () => false
      }
    })

    expect(await launch.whenInitialPersisted).toBe(true)
    await workflowRunManager.waitForRunLifecycle(threadId, runId)

    const persisted = loadWorkflowRun(repo, threadId, runId)
    expect(persisted?.status).toBe("completed")
    expect(persisted?.result).toBe("PROVISIONING_BLOCKED")
    expect(persisted?.agents[0]?.error).toContain("attached to a branch")
    expect(runtimeStarts).toBe(0)
    expect(existsSync(escapedMarker)).toBe(false)
    expect(
      git(repo, ["worktree", "list", "--porcelain"])
        .split("\n")
        .filter((line) => line.startsWith("worktree "))
    ).toHaveLength(1)
  })

  test("does not start an agent when the editable script cannot be persisted", async () => {
    const script = `export const meta = { name: "script-persist-failure", description: "d" }
return await agent("must not start")`
    let runtimeStarts = 0

    await workflowRunManager.prepareLaunch(repo, threadId)
    // A directory at the script-file path deterministically makes writeFile fail
    // on every platform while leaving run.json itself writable.
    mkdirSync(join(getWorkflowRunsDir(repo, threadId), `${runId}.workflow.js`), {
      recursive: true
    })

    const launch = workflowRunManager.launch({
      threadId,
      workspacePath: repo,
      runId,
      parsed: validateWorkflowScript(script),
      script,
      scriptSha256: sha256Hex(script),
      subagentDeps: {
        parentThreadId: threadId,
        createRuntime: async () => {
          runtimeStarts += 1
          throw new Error("the subagent runtime must not start before script persistence")
        },
        cleanupThread: async () => undefined,
        isResumableStreamFailure: () => false
      }
    })

    await expect(launch.whenInitialPersisted).rejects.toThrow(
      "Could not persist the editable workflow script"
    )
    await workflowRunManager.waitForRunLifecycle(threadId, runId)

    const persisted = loadWorkflowRun(repo, threadId, runId)
    expect(persisted?.status).toBe("error")
    expect(persisted?.error).toContain("Could not persist the editable workflow script")
    expect(runtimeStarts).toBe(0)
    expect(
      electronSend.mock.calls.some((call) => call[1]?.type === "workflow_notification")
    ).toBe(false)
    expect(await workflowRunManager.findPendingNotificationAsync(repo, threadId)).toBeNull()
  })
  test("exposes an immutable active identity without changing ordinary launch or cancellation", async () => {
    const script = `export const meta = { name: "identity", description: "d" }; return "finished"`
    const request = {
      threadId,
      workspacePath: repo,
      runId,
      parsed: validateWorkflowScript(script),
      script,
      scriptSha256: sha256Hex(script),
      subagentDeps: {
        parentThreadId: threadId,
        createRuntime: vi.fn(async () => {
          throw new Error("unused")
        }),
        cleanupThread: async () => {},
        isResumableStreamFailure: () => false
      }
    }
    await workflowRunManager.prepareLaunch(repo, threadId)
    const first = workflowRunManager.launch(request)
    const ref = workflowRunManager.activeRunReference(threadId)!
    expect(ref).toMatchObject({ threadId, workspacePath: repo, runId })
    expect(ref.startedAt).toBeTruthy()
    ref.startedAt = "mutated snapshot"
    expect(workflowRunManager.activeRunReference(threadId)?.startedAt).not.toBe(ref.startedAt)
    await first.whenInitialPersisted
    await workflowRunManager.waitForRunLifecycle(threadId, runId)
    expect(loadWorkflowRun(repo, threadId, runId)?.status).toBe("completed")
    expect(workflowRunManager.activeRunReference(threadId)).toBeUndefined()

    const oldStartedAt = loadWorkflowRun(repo, threadId, runId)!.startedAt
    const second = workflowRunManager.launch({ ...request, resumed: true })
    const current = workflowRunManager.activeRunReference(threadId)!
    expect(current.startedAt).not.toBe(oldStartedAt)
    // The original two-argument API still aborts before any engine work starts.
    expect(workflowRunManager.cancel(threadId, runId)).toBe(true)
    await second.whenInitialPersisted
    await workflowRunManager.waitForRunLifecycle(threadId, runId)
    expect(loadWorkflowRun(repo, threadId, runId)?.status).toBe("aborted")
    expect(request.subagentDeps.createRuntime).not.toHaveBeenCalled()
  })
})
