import { DatabaseSync } from "node:sqlite"
import { afterEach, describe, expect, it, vi } from "vitest"
import { NativeSqliteAdapter } from "../db/native-sqlite-adapter"
import { approvalDecisionBroker } from "../agent/approval-decision-broker"
import { claimLocalThreadRunLease, releaseLocalThreadRunLease } from "../agent/thread-run-lease"
import type { BotDefinition, BotTask } from "../../shared/bots/contracts"
import type { BotBoardWorkItem } from "../../shared/bots/work"
import { LocalBotHost, type BotRunLease, type BotRunPort } from "./host"
import { BotStore } from "./store"
import { botWorkApprovals } from "./work-approvals"
import { botPublicationLease } from "./work-result-settlement"

const native = vi.hoisted(() => ({
  threads: new Map<string, Record<string, unknown>>()
}))
vi.mock("../db", () => ({
  getThreadCore: (id: string) => native.threads.has(id)
    ? { thread_id: id, created_at: 100, metadata: JSON.stringify(native.threads.get(id)) } : null,
  getThreadMessagesByIds: () => [],
  upsertThreadMessages: vi.fn(() => 1)
}))
vi.mock("../agent/renderer-stream-mirror", () => ({ mirrorStandardTurnStreamToRenderer: vi.fn() }))
vi.mock("../app-attention-events", () => ({ emitAppAttention: vi.fn() }))
vi.mock("../services/notify", () => ({ notifyIfBackground: vi.fn() }))
vi.mock("../services/im/remote-grant-store", () => ({ imRemoteGrantStore: { getThreadGrant: vi.fn() } }))
vi.mock("../pet", () => ({ showPetCompletedTaskNotice: vi.fn() }))

const now = 1924992000000
const cleanup: Array<() => Promise<void>> = []

afterEach(async () => {
  for (const stop of cleanup.splice(0)) await stop()
  native.threads.clear()
})

type LeaseResult = Awaited<ReturnType<BotRunLease["execute"]>>
type Control = { task: BotTask; resolve: (value: LeaseResult) => void; approvalRequestIds: Set<string> }

function fixture() {
  const database = new DatabaseSync(":memory:")
  const db = new NativeSqliteAdapter(database)
  let clock = now
  const store = new BotStore(db, () => ++clock)
  const bot = store.create({ name: "交付 Bot", instructions: "", color: "#123456", modelRef: null })
  const controls = new Map<string, Control>()
  const prepare = (target: BotDefinition, task: BotTask, work: BotBoardWorkItem) => {
    native.threads.set(task.threadId, {
      botId: target.id,
      botHostId: "local",
      botWorkId: work.id,
      botSpaceId: work.spaceId,
      botAudienceKey: work.audienceKey,
      workspacePath: work.workspace?.path ?? "/workspace/demo"
    })
  }
  const runtime: BotRunPort = {
    onAvailable: () => () => {},
    boardProjects: async () => [{ projectId: "alpha", name: "项目甲", archived: false }],
    workspaces: {
      resolve: async (_botId, request) => request?.kind === "project"
        ? { kind: "project", path: "/workspace/demo", projectId: request.projectId, projectName: "项目甲" }
        : { kind: "default", path: "/workspace/demo" },
      projects: async () => ({ items: [], nextCursor: null })
    },
    prepareProjectMainThread: (target, config, workspace) => {
      native.threads.set(config.mainThreadId!, {
        botId: target.id,
        botHostId: "local",
        botSpaceId: config.spaceId,
        workspacePath: workspace.path
      })
    },
    ...botWorkApprovals,
    acquire: (target, task) => {
      const thread = botPublicationLease(task)
      if (!claimLocalThreadRunLease({ threadId: thread, owner: "bot", runId: task.id }).acquired) return null
      const approvalRequestIds = new Set<string>()
      return {
        approvalRequestIds,
        release: () => { releaseLocalThreadRunLease(thread, "bot", task.id) },
        execute: async (signal) => {
          if (task.workId) {
            const work = store.getBoardWork(task.workId)
            prepare(target, task, work)
            store.initializeWorkThread(target.id, work.id)
          }
          return new Promise<LeaseResult>(resolve => {
            controls.set(task.id, { task, resolve, approvalRequestIds })
            signal.addEventListener("abort", () => resolve({ state: "completed" }), { once: true })
          })
        }
      }
    }
  }
  const host = new LocalBotHost(store, runtime, 4, vi.fn())
  cleanup.push(async () => {
    await host.stop()
    database.close()
  })

  const startWork = async (key: string) => {
    const work = await host.createDraftWork({
      requestKey: key,
      botId: bot.id,
      title: `任务 ${key}`,
      goal: `执行 ${key}`
    })
    await host.startWork({ workId: work.id, expectedVersion: work.version, operationId: `start-${key}` })
    let control: Control | undefined
    await vi.waitFor(() => {
      control = [...controls.values()].find(entry => entry.task.workId === work.id)
      expect(control).toBeDefined()
    })
    return { work: store.getBoardWork(work.id), control: control! }
  }

  return { host, store, bot, startWork }
}

describe("boardPendingApproval & boardDecideApproval", () => {
  it("returns tool approval summary when Bot owns active lease and settles approve/reject cleanly", async () => {
    const f = fixture()
    const { work, control } = await f.startWork("tool-approve")
    const requestId = "approval-tool-1"
    control.approvalRequestIds.add(requestId)
    const resolve = vi.fn()
    const changed = vi.fn()
    const unsubscribe = f.host.subscribe(changed)

    approvalDecisionBroker.register({
      threadId: work.threadId,
      runtimeThreadId: work.threadId,
      resolve,
      request: {
        id: requestId,
        operation: "execute",
        command: "npm test -- --run",
        cwd: "/workspace/demo",
        reason: "运行自动化测试验证改动",
        safety_level: "needs_approval",
        tool_call: { id: "tc-1", name: "execute", args: { command: "npm test -- --run" } },
        allowed_decisions: ["approve", "reject"],
        allowed_approval_types: ["approve", "reject"]
      }
    })
    try {
      expect(f.host.boardPendingApproval(work.id)).toEqual({
        requestId,
        workId: work.id,
        threadId: work.threadId,
        kind: "tool",
        toolName: "execute",
        summary: "npm test -- --run",
        detail: "运行自动化测试验证改动\n工作目录: /workspace/demo"
      })

      changed.mockClear()
      f.host.boardDecideApproval(work.id, requestId, "approve", 42)
      expect(resolve).toHaveBeenCalledExactlyOnceWith({
        type: "approve",
        tool_call_id: "tc-1"
      })
      expect(changed).toHaveBeenCalled()
      expect(f.host.boardPendingApproval(work.id)).toBeNull()
    } finally {
      unsubscribe()
      approvalDecisionBroker.unregister(requestId)
    }

    // Second request: reject flow
    const rejectId = "approval-tool-2"
    control.approvalRequestIds.add(rejectId)
    const rejectResolve = vi.fn()
    approvalDecisionBroker.register({
      threadId: work.threadId,
      runtimeThreadId: work.threadId,
      resolve: rejectResolve,
      request: {
        id: rejectId,
        operation: "write_file",
        filePath: "/workspace/demo/src/app.ts",
        cwd: "/workspace/demo",
        safety_level: "needs_approval",
        tool_call: { id: "tc-2", name: "write_file", args: { path: "/workspace/demo/src/app.ts" } },
        allowed_decisions: ["approve", "reject"],
        allowed_approval_types: ["approve", "reject"]
      }
    })
    try {
      expect(f.host.boardPendingApproval(work.id)).toMatchObject({
        requestId: rejectId,
        kind: "tool",
        toolName: "write_file",
        summary: "/workspace/demo/src/app.ts"
      })
      f.host.boardDecideApproval(work.id, rejectId, "reject", 42)
      expect(rejectResolve).toHaveBeenCalledExactlyOnceWith({
        type: "reject",
        tool_call_id: "tc-2"
      })
    } finally {
      approvalDecisionBroker.unregister(rejectId)
    }
  })

  it("returns git_commit metadata, blocks plain approve, and allows reject", async () => {
    const f = fixture()
    const { work, control } = await f.startWork("git-commit")
    const requestId = "approval-git-1"
    control.approvalRequestIds.add(requestId)
    const resolve = vi.fn()

    approvalDecisionBroker.register({
      threadId: work.threadId,
      runtimeThreadId: work.threadId,
      resolve,
      request: {
        id: requestId,
        operation: "git_commit",
        cwd: "/workspace/demo",
        reason: "提交前请确认改动文件和任务卡号",
        suggestedCommitMessage: "feat: add attention inbox",
        suggestedCommitFilePaths: ["src/a.ts", "src/b.ts"],
        suggestedCommitFileBasePath: "/workspace/demo",
        suggestedGitWorktreePath: "/workspace/demo",
        commitBindingVersion: "bind-v2",
        suggestedGitRepositories: [{ path: "/workspace/demo", displayPath: "demo", gitRoot: "/workspace/demo" }],
        suggestedCommitFileSelectionSource: "pathspec",
        safety_level: "needs_approval",
        tool_call: { id: "tc-git", name: "execute", args: {} },
        allowed_decisions: ["approve", "reject"],
        allowed_approval_types: ["approve", "reject"]
      }
    })
    try {
      expect(f.host.boardPendingApproval(work.id)).toEqual({
        requestId,
        workId: work.id,
        threadId: work.threadId,
        kind: "git_commit",
        toolName: "execute",
        summary: "feat: add attention inbox",
        detail: "提交前请确认改动文件和任务卡号",
        gitCommit: {
          workspacePath: "/workspace/demo",
          independentWork: true,
          suggestedMessage: "feat: add attention inbox",
          suggestedFilePaths: ["src/a.ts", "src/b.ts"],
          suggestedFileBasePath: "/workspace/demo",
          suggestedGitWorktreePath: "/workspace/demo",
          commitBindingVersion: "bind-v2",
          reviewReason: "提交前请确认改动文件和任务卡号",
          suggestedGitRepositories: [{ path: "/workspace/demo", displayPath: "demo", gitRoot: "/workspace/demo" }],
          suggestedFileSelectionSource: "pathspec"
        }
      })

      expect(() => f.host.boardDecideApproval(work.id, requestId, "approve", 42))
        .toThrow("Git 提交确认请使用提交确认弹窗完成。")
      expect(resolve).not.toHaveBeenCalled()

      f.host.boardDecideApproval(work.id, requestId, "reject", 42)
      expect(resolve).toHaveBeenCalledExactlyOnceWith({
        type: "reject",
        tool_call_id: "tc-git"
      })
    } finally {
      approvalDecisionBroker.unregister(requestId)
    }
  })

  it("returns null and rejects decisions when lease is not owned or requestId mismatches", async () => {
    const f = fixture()
    const { work, control } = await f.startWork("lease-check")
    const requestId = "approval-lease-1"
    control.approvalRequestIds.add(requestId)
    const resolve = vi.fn()

    // No pending approval registered yet
    expect(f.host.boardPendingApproval(work.id)).toBeNull()
    expect(() => f.host.boardDecideApproval(work.id, requestId, "approve", 1)).toThrow("当前没有可处理的待审批操作")

    approvalDecisionBroker.register({
      threadId: work.threadId,
      runtimeThreadId: work.threadId,
      resolve,
      request: {
        id: requestId,
        operation: "execute",
        command: "ls -la",
        cwd: "/workspace/demo",
        safety_level: "needs_approval",
        tool_call: { id: "tc-lease", name: "execute", args: {} },
        allowed_decisions: ["approve", "reject"],
        allowed_approval_types: ["approve", "reject"]
      }
    })
    try {
      // Mismatched requestId is rejected
      expect(() => f.host.boardDecideApproval(work.id, "wrong-request", "approve", 1)).toThrow("当前没有可处理的待审批操作")

      // Replace thread lease with another owner -> pendingApproval returns null and decide rejects
      releaseLocalThreadRunLease(work.threadId, "bot", control.task.id)
      claimLocalThreadRunLease({ threadId: work.threadId, owner: "desktop", runId: "other-run" })
      try {
        expect(f.host.boardPendingApproval(work.id)).toBeNull()
        expect(() => f.host.boardDecideApproval(work.id, requestId, "approve", 1)).toThrow("当前没有可处理的待审批操作")
        expect(resolve).not.toHaveBeenCalled()
      } finally {
        releaseLocalThreadRunLease(work.threadId, "desktop", "other-run")
        claimLocalThreadRunLease({ threadId: work.threadId, owner: "bot", runId: control.task.id })
      }
    } finally {
      approvalDecisionBroker.unregister(requestId)
    }
  })
})
