import { DatabaseSync } from "node:sqlite"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import type { BotBoardWorkItem } from "../../shared/bots/work"
import type { ManagedRunSummary } from "../../shared/harness-board-types"
import { NativeSqliteAdapter } from "../db/native-sqlite-adapter"
import { approvalDecisionBroker } from "../agent/approval-decision-broker"
import { claimLocalThreadRunLease, releaseLocalThreadRunLease } from "../agent/thread-run-lease"
import {
  getPendingUserInputForThread,
  requestUserInput,
  submitUserInputResponse
} from "../services/user-input"
import { LocalBotHost, type BotRunPort } from "./host"
import { BotStore } from "./store"
import { botWorkApprovals } from "./work-approvals"
import { workFeatureOwnerId } from "./feature-store"
import {
  buildFeatureSnapshotSync,
  publishFeatureRun,
  startFeatureTurn
} from "./feature-service"
import { prepareBotFeatureSessionMessage } from "./feature-skill"
import { createBotWorkTools } from "./work-tools"
import type { AgentRunDelivery, AgentRunExecutionContext } from "../agent/agent-run-service"

const io = vi.hoisted(() => ({
  host: vi.fn(),
  threads: new Map<
    string,
    { thread_id: string; title: string; created_at: number; updated_at: number; metadata: string; status?: string }
  >(),
  savedMessages: [] as Array<{ threadId: string; messages: unknown[] }>,
  listRemoteFeatures: vi.fn(),
  featureAccess: vi.fn(),
  validateFeature: vi.fn(),
  resolveStage: vi.fn(),
  inspectStatus: vi.fn(),
  adapterSnapshot: vi.fn(),
  listAllSkills: vi.fn(),
  listPluginSkills: vi.fn(),
  disabledSkills: vi.fn(),
  getLatestRun: vi.fn(),
  findRunningRun: vi.fn(),
  startManagedRun: vi.fn(),
  stopManagedRun: vi.fn(),
  createThread: vi.fn(),
  prepareManaged: vi.fn(),
  startPrepared: vi.fn(),
  steerAgentRun: vi.fn(),
  startAgentRun: vi.fn(),
  hasActiveTopLevel: vi.fn(),
  cancelActiveAgentRun: vi.fn(),
  notes: vi.fn(),
  humanGate: vi.fn(),
  dataRoot: vi.fn()
}))

vi.mock("./local-service", () => ({
  currentLocalBotHost: io.host,
  getLocalBotHost: io.host
}))
vi.mock("../services/im/feature-binding-service", () => ({
  desktopFeatureCatalog: {
    listRemoteFeatures: io.listRemoteFeatures,
    featureAccess: io.featureAccess,
    validateFeature: io.validateFeature
  },
  imFeatureBindingService: {
    listRemoteFeatures: io.listRemoteFeatures,
    featureAccess: io.featureAccess,
    validateFeature: io.validateFeature
  }
}))
vi.mock("../harness-board/service", () => ({
  resolveHarnessFeatureCurrentStage: io.resolveStage,
  inspectHarnessManagedFeatureStatus: io.inspectStatus,
  getHarnessProjectAdapterSnapshot: io.adapterSnapshot,
  readHarnessFeatureMetadata: (meta: { harnessFeature?: unknown }) => meta.harnessFeature ?? null
}))
vi.mock("../ipc/skills", () => ({
  listAllSkills: io.listAllSkills,
  listPluginSkills: io.listPluginSkills
}))
vi.mock("../storage", () => ({
  getDisabledSkills: io.disabledSkills,
  isMemoryEnabled: () => false,
  getBuiltinRobotSettings: () => ({ enabled: false }),
  getGlobalRoutingMode: () => "default"
}))
vi.mock("../harness-board/managed-run-scheduler", () => ({ managedRunScheduler: { get: () => null } }))
vi.mock("../harness-board/managed-run-store", () => ({
  managedRunStore: {
    getLatestRun: io.getLatestRun,
    findRunningRun: io.findRunningRun,
    getRun: () => ({ snapshot: null })
  }
}))
vi.mock("../harness-board/notifications", () => ({
  harnessNotifications: { pending: io.notes, get: () => undefined }
}))
vi.mock("../harness-board/human-gate-service", () => ({
  hasPendingHumanGateForThread: io.humanGate
}))
vi.mock("../harness-board/auto-mode-controller", () => ({
  startManagedRun: io.startManagedRun,
  stopManagedRun: io.stopManagedRun,
  withIdleManagedFeature: (_p: string, _s: string, fn: () => unknown) => fn()
}))
vi.mock("../harness-board/auto-mode-action-executor", () => ({
  prepareManagedAgentRun: io.prepareManaged,
  startPreparedManagedAgentRun: io.startPrepared
}))
vi.mock("../services/thread-service", () => ({
  createThreadService: io.createThread
}))
vi.mock("../agent/agent-run-service", async (importOriginal) => ({
  ...await importOriginal<typeof import("../agent/agent-run-service")>(),
  steerAgentRun: io.steerAgentRun,
  startAgentRun: io.startAgentRun,
  hasActiveTopLevelAgentRun: io.hasActiveTopLevel,
  cancelActiveAgentRun: io.cancelActiveAgentRun
}))
vi.mock("../agent/runtime", () => ({
  hasPendingApprovalForRuntimeThread: () => false,
  setCurrentRunTranscriptFlushBeforeInjection: vi.fn()
}))
vi.mock("../agent/renderer-stream-mirror", () => ({
  notifyRemoteThreadChanged: vi.fn()
}))
vi.mock("../services/im/remote-access-service", () => ({
  imRemoteAccessService: { getThreadGrant: () => null }
}))
vi.mock("../app-data-root", async (original) => ({
  ...(await original<typeof import("../app-data-root")>()),
  getCmbCoworkAgentDataRoot: io.dataRoot
}))
vi.mock("./feature-window", () => ({
  featureDelivery: () => ({ isAvailable: () => true, send: vi.fn() })
}))
vi.mock("../db", () => ({
  getDb: vi.fn(),
  saveToDisk: vi.fn(),
  flushStrict: vi.fn(),
  getThread: (id: string) => io.threads.get(id) ?? null,
  getThreadCore: (id: string) => io.threads.get(id) ?? null,
  getFeatureThreadSummaries: (projectId: string, slug: string) =>
    [...io.threads.values()]
      .filter((row) => {
        const meta = JSON.parse(row.metadata || "{}")
        return meta.harnessFeature?.projectId === projectId && meta.harnessFeature?.slug === slug
      })
      .sort((a, b) => b.updated_at - a.updated_at)
      .map((row) => ({ ...row, channelGrantState: null })),
  getThreadMessagesPage: () => ({ messages: [] }),
  upsertThreadMessages: (threadId: string, messages: unknown[]) => {
    io.savedMessages.push({ threadId, messages })
    return messages.length
  }
}))
vi.mock("electron", () => ({
  BrowserWindow: { getAllWindows: () => [] },
  app: { getPath: () => tmpdir() }
}))

const op = (work: BotBoardWorkItem, operationId: string) => ({
  workId: work.id,
  expectedVersion: work.version,
  operationId
})

let root: string
const cleanups: Array<() => Promise<void>> = []

function registerNativeThread(
  threadId: string,
  projectId: string,
  slug: string,
  options: { updatedAt?: number; runId?: string; title?: string; followId?: string } = {}
) {
  io.threads.set(threadId, {
    thread_id: threadId,
    title: options.title ?? threadId,
    created_at: options.updatedAt ?? 100,
    updated_at: options.updatedAt ?? 100,
    status: "idle",
    metadata: JSON.stringify({
      workspacePath: root,
      harnessFeature: { projectId, slug, ...(options.runId ? { runId: options.runId } : {}) },
      ...(options.followId ? { botFeatureFollowId: options.followId } : {}),
      cmb_thread_incarnation: `inc-${threadId}`
    })
  })
}

beforeEach(() => {
  vi.resetAllMocks()
  io.threads.clear()
  io.savedMessages.length = 0
  root = mkdtempSync(join(tmpdir(), "m5-feature-proxy-"))
  io.dataRoot.mockReturnValue(root)
  io.listRemoteFeatures.mockResolvedValue([{ slug: "feat-1", title: "需求一" }])
  io.featureAccess.mockResolvedValue({
    valid: true,
    feature: { slug: "feat-1", title: "需求一" },
    project: { id: "proj-1", name: "项目一" }
  })
  io.validateFeature.mockResolvedValue({
    valid: true,
    workspacePath: root,
    feature: { slug: "feat-1", title: "需求一" },
    project: { id: "proj-1", name: "项目一" }
  })
  io.resolveStage.mockResolvedValue({ name: "开发", status: "进行中" })
  io.inspectStatus.mockResolvedValue({
    featureStatus: "in_progress",
    nextAction: { slashSkill: "stage-dev", userMessage: "按规范执行开发阶段" }
  })
  io.adapterSnapshot.mockResolvedValue({ id: "plugin-bound", name: "BoundPlugin" })
  io.listAllSkills.mockResolvedValue([])
  io.listPluginSkills.mockResolvedValue([
    {
      id: "stage-dev",
      name: "stage-dev",
      path: "/plugins/bound/stage-dev/SKILL.md",
      description: "开发阶段技能",
      pluginId: "plugin-bound",
      pluginName: "BoundPlugin"
    }
  ])
  io.disabledSkills.mockReturnValue([])
  io.getLatestRun.mockReturnValue(null)
  io.findRunningRun.mockReturnValue(null)
  io.notes.mockReturnValue([])
  io.humanGate.mockReturnValue(false)
  io.hasActiveTopLevel.mockReturnValue(false)
  io.cancelActiveAgentRun.mockReturnValue(false)
  io.steerAgentRun.mockResolvedValue({ queued: true })
  io.startManagedRun.mockImplementation(async (req, hooks) => {
    hooks?.authorize()
    const run = {
      projectId: req.projectId,
      featureId: req.featureId,
      runId: `run-${req.modelSelection ?? "default"}`,
      status: "running",
      workspacePath: req.workspacePath
    } as ManagedRunSummary
    hooks?.created(run)
    return run
  })
  io.stopManagedRun.mockResolvedValue(true)
  io.createThread.mockImplementation(async (input: { harnessFeature: { projectId: string; slug: string }; botFeatureFollowId?: string; title?: string }) => {
    const id = `native-thread-${io.createThread.mock.calls.length}`
    registerNativeThread(id, input.harnessFeature.projectId, input.harnessFeature.slug, {
      updatedAt: Date.now() + io.createThread.mock.calls.length,
      title: input.title,
      followId: input.botFeatureFollowId
    })
    return { thread_id: id }
  })
  io.prepareManaged.mockImplementation((threadId: string, msg: { modelMessage: string; displayMessage: string; userMessageId: string }) => ({
    request: { threadId, message: msg.modelMessage, userMessageId: msg.userMessageId, managedExecution: true },
    message: msg
  }))
  io.startPrepared.mockResolvedValue(undefined)
})

afterEach(async () => {
  for (const cleanup of cleanups.splice(0)) await cleanup()
  rmSync(root, { recursive: true, force: true })
})

async function createFixture(runTurns = false) {
  const db = new NativeSqliteAdapter(new DatabaseSync(":memory:"))
  const store = new BotStore(db)
  const bot = store.create({ name: "项目负责人", instructions: "", color: "#168bea", modelRef: null })
  const activeFinish = new Map<string, () => void>()
  const runtime: BotRunPort = {
    onAvailable: () => () => {},
    boardProjects: async () => [{ projectId: "proj-1", name: "项目一", projectCode: "P1", archived: false }],
    prepareProjectMainThread: (_bot, config) => {
      io.threads.set(config.mainThreadId!, {
        thread_id: config.mainThreadId!,
        title: "项目主对话",
        created_at: 1,
        updated_at: 1,
        status: "idle",
        metadata: JSON.stringify({ botId: bot.id, botSpaceId: config.spaceId, workspacePath: root })
      })
    },
    workspaces: {
      resolve: async (_botId, request) =>
        request?.kind === "project"
          ? { kind: "project", projectId: request.projectId, projectName: "项目一", path: root }
          : { kind: "default", path: root },
      projects: async () => ({ items: [], nextCursor: null })
    },
    featureThreadIds: (projectId, slug) =>
      [...io.threads.values()]
        .filter((row) => {
          const meta = JSON.parse(row.metadata || "{}")
          return meta.harnessFeature?.projectId === projectId && meta.harnessFeature?.slug === slug
        })
        .sort((a, b) => b.updated_at - a.updated_at)
        .map((row) => row.thread_id),
    pendingThreadUserInput: (threadId) => getPendingUserInputForThread(threadId),
    answerUserInput: (response) => submitUserInputResponse(response),
    ...botWorkApprovals,
    acquire: (_bot, task) =>
      runTurns
        ? {
            release() {},
            execute: (signal) =>
              new Promise((resolve) => {
                const done = () => resolve({ state: "completed", result: "ok" })
                activeFinish.set(task.id, done)
                signal.addEventListener("abort", done, { once: true })
              })
          }
        : null
  }
  const host = new LocalBotHost(store, runtime, Number.POSITIVE_INFINITY)
  host.setFeatureBoardProjection((projectId, slug) => buildFeatureSnapshotSync(host, projectId, slug))
  io.host.mockReturnValue(host)
  cleanups.push(async () => {
    await host.stop()
    db.close()
  })
  await host.setProjectConfig("proj-1", bot.id)
  const ready = await host.ensureProjectMainThread("proj-1")
  const draft = (slug = "feat-1") =>
    store.insertBoardDraft(
      { projectId: "proj-1", featureSlug: slug, title: `特性 ${slug}`, goal: "跟进特性", requestKey: `draft-${slug}` },
      { kind: "project", projectId: "proj-1", projectName: "项目一", path: root },
      "P1"
    )
  const waitRunning = async (taskId: string) => {
    await vi.waitFor(() => expect(activeFinish.has(taskId)).toBe(true))
    return store.getTask(taskId)
  }
  return { db, store, bot, host, config: ready, draft, waitRunning }
}

describe("M5 特性代理卡直连原生项目模式 + 全量卡点 UI 直通", () => {
  it("prepareBotFeatureSessionMessage 按项目模式规则注入当前阶段 slashSkill，缺失或异常时优雅回退", async () => {
    const prepared = await prepareBotFeatureSessionMessage("proj-1", "feat-1", "请实现登录表单")
    expect(prepared.skillName).toBe("stage-dev")
    expect(prepared.modelMessage).toContain("请实现登录表单")
    expect(prepared.modelMessage).toContain("<CMBDEVCLAW-SKILL-USE-V1>")
    expect(prepared.modelMessage).toContain("<name>stage-dev</name>")
    expect(prepared.displayMessage).toBe(prepared.modelMessage)
    const withGoal = await prepareBotFeatureSessionMessage("proj-1", "feat-1", undefined, "补充测试")
    expect(withGoal.modelMessage).toContain("按规范执行开发阶段\n\n跟进要求：补充测试\n\n<CMBDEVCLAW-SKILL-USE-V1>")

    // Bound plugin skill takes priority over local skill of same name
    io.listAllSkills.mockResolvedValue([
      { id: "stage-dev", name: "stage-dev", path: "/local/stage-dev/SKILL.md", description: "本地技能" }
    ])
    const prioritized = await prepareBotFeatureSessionMessage("proj-1", "feat-1", "优先绑定插件")
    expect(prioritized.modelMessage).toContain("/plugins/bound/stage-dev/SKILL.md")

    // Graceful fallback when no slashSkill configured
    io.inspectStatus.mockResolvedValueOnce({ featureStatus: "in_progress", nextAction: {} })
    const plain = await prepareBotFeatureSessionMessage("proj-1", "feat-1", "纯消息发送")
    expect(plain.modelMessage).toBe("纯消息发送")
    expect(plain.skillName).toBeUndefined()

    // Graceful fallback when inspect throws
    io.inspectStatus.mockRejectedValueOnce(new Error("inspect error"))
    const resilient = await prepareBotFeatureSessionMessage("proj-1", "feat-1", "容错发送")
    expect(resilient.modelMessage).toBe("容错发送")
  })

  it("startWork 直连原生托管/单会话（零 Bot 子会话），已有运行中托管或会话时直接挂载同步", async () => {
    const { host, store, draft } = await createFixture()
    const card = draft("feat-1")

    // Default start -> manage with default model, zero Bot subsession
    const started = await host.startWork(op(card, "start-default"))
    expect(started.boardStatus).toBe("in_progress")
    expect(started.threadInitialized).toBe(false)
    expect(store.recentTasks()).toEqual([])
    expect(io.startManagedRun).toHaveBeenCalledWith(
      expect.objectContaining({ projectId: "proj-1", featureId: "feat-1", modelSelection: "default" }),
      expect.any(Object)
    )

    // Start in session mode injects stage slashSkill
    io.startManagedRun.mockClear()
    const card2 = draft("feat-2")
    io.validateFeature.mockResolvedValueOnce({
      valid: true,
      workspacePath: root,
      feature: { slug: "feat-2", title: "需求二" },
      project: { id: "proj-1", name: "项目一" }
    })
    await host.startWork({
      ...op(card2, "start-session"),
      featureStart: { mode: "session" }
    })
    expect(io.startManagedRun).not.toHaveBeenCalled()
    expect(io.createThread).toHaveBeenCalledTimes(1)
    expect(io.prepareManaged).toHaveBeenCalledWith(
      "native-thread-1",
      expect.objectContaining({
        modelMessage: expect.stringContaining("按规范执行开发阶段\n\n跟进要求：跟进特性\n\n<CMBDEVCLAW-SKILL-USE-V1>")
      }),
      expect.anything()
    )
    expect(store.recentTasks()).toEqual([])

    // Mount existing running ManagedRun without starting duplicate run
    io.startManagedRun.mockClear()
    const card3 = draft("feat-3")
    io.findRunningRun.mockReturnValueOnce({
      snapshot: {
        projectId: "proj-1",
        featureId: "feat-3",
        runId: "existing-native-run",
        status: "running",
        currentSession: { threadId: "native-existing" }
      }
    })
    const mounted = await host.startWork(op(card3, "start-mount"))
    expect(mounted.boardStatus).toBe("in_progress")
    expect(io.startManagedRun).not.toHaveBeenCalled()
    expect(store.recentTasks()).toEqual([])
  })

  it.each(["start", "manage"])("%s 托管使用指定的已有会话，不取最近会话", async mode => {
    const { host, draft } = await createFixture()
    const card = draft("feat-1")
    registerNativeThread("chosen", "proj-1", "feat-1", { updatedAt: 100 })
    registerNativeThread("latest", "proj-1", "feat-1", { updatedAt: 200 })
    if (mode === "start") {
      await host.startWork({ ...op(card, mode), featureStart: { mode: "manage", threadId: "chosen" } })
    } else {
      await host.controlFeatureWork({ ...op(card, mode), action: "manage", threadId: "chosen" })
    }
    expect(io.startManagedRun).toHaveBeenCalledWith(
      expect.objectContaining({ existingThreadId: "chosen" }), expect.any(Object)
    )
  })

  it("commentBoardWork 不创建 Bot 子会话：托管中锁定纠偏、非托管支持切换/新建带 slashSkill 原生会话", async () => {
    const { host, store, draft } = await createFixture()
    const card = draft("feat-1")
    const started = await host.startWork(op(card, "start"))

    registerNativeThread("t-managed", "proj-1", "feat-1", { updatedAt: 200, runId: "run-default" })
    registerNativeThread("t-other", "proj-1", "feat-1", { updatedAt: 150 })
    io.findRunningRun.mockReturnValue({
      snapshot: {
        projectId: "proj-1",
        featureId: "feat-1",
        runId: "run-default",
        status: "running",
        currentSession: { threadId: "t-managed" }
      }
    })

    // Mismatched targetThreadId while managed run is active -> clear CONFLICT error
    await expect(
      host.commentBoardWork({ ...op(started, "wrong-target"), message: "改另一个会话", targetThreadId: "t-other" })
    ).rejects.toThrow("托管运行中仅可纠偏当前托管会话，请先停止托管")
    await expect(
      host.commentBoardWork({ ...op(started, "wrong-new"), message: "新建会话", targetThreadId: "__new__" })
    ).rejects.toThrow("托管运行中仅可纠偏当前托管会话，请先停止托管")

    // Matching / omitted targetThreadId while managed run is active -> steers t-managed at safe boundary
    claimLocalThreadRunLease({ threadId: "t-managed", owner: "desktop", runId: "lease-1" })
    try {
      await host.commentBoardWork({ ...op(started, "steer-managed"), message: "请补充边界校验" })
      expect(io.steerAgentRun).toHaveBeenCalledWith(
        expect.objectContaining({
          threadId: "t-managed",
          owner: "desktop",
          runId: "lease-1",
          message: expect.objectContaining({ content: "请补充边界校验" })
        })
      )
      expect(store.recentTasks()).toEqual([])
    } finally {
      releaseLocalThreadRunLease("t-managed", "desktop", "lease-1")
    }

    // No active ManagedRun -> targetThreadId="__new__" creates a new native session with slashSkill
    io.findRunningRun.mockReturnValue(null)
    io.createThread.mockClear()
    io.prepareManaged.mockClear()
    const latest1 = store.getBoardWork(started.id)
    await host.commentBoardWork({ ...op(latest1, "comment-new"), message: "新开会话排查", targetThreadId: "__new__" })
    expect(io.createThread).toHaveBeenCalledTimes(1)
    expect(io.prepareManaged).toHaveBeenCalledWith(
      expect.stringMatching(/^native-thread-/),
      expect.objectContaining({ modelMessage: expect.stringContaining("<CMBDEVCLAW-SKILL-USE-V1>") }),
      expect.anything()
    )

    io.inspectStatus.mockResolvedValue({ featureStatus: "done" })
    host.syncFeatureProgress("proj-1", "feat-1", "done")
    await host.commentBoardWork({
      ...op(store.getBoardWork(started.id), "new-from-done"), message: "检查已完成特性", targetThreadId: "__new__"
    })
    expect(io.createThread).toHaveBeenCalledTimes(2)
    const done = store.getBoardWork(started.id)
    expect(done.boardStatus).toBe("done")
    io.prepareManaged.mockClear()
    await expect(host.rejectWorkReview({ ...op(done, "reject-1"), feedback: "请补全单元测试" })).rejects.toThrow("项目模式")
    expect(io.prepareManaged).not.toHaveBeenCalled()
    expect(store.recentTasks()).toEqual([])
  })

  it("controlFeatureWork 支持 manage（选择模型并保持待办列）、session、stop（含项目模式直启托管）与 interrupt", async () => {
    const { host, store, draft } = await createFixture()
    const card = draft("feat-1")

    io.inspectStatus.mockResolvedValue({ featureStatus: "not_started" })
    const managed = await host.controlFeatureWork({
      ...op(card, "ctrl-manage"),
      action: "manage",
      modelSelection: "idle-ultra"
    })
    expect(managed.boardStatus).toBe("todo")
    expect(io.startManagedRun).toHaveBeenCalledWith(
      expect.objectContaining({ modelSelection: "idle-ultra" }),
      expect.any(Object)
    )

    // controlFeature stop stops a natively started ManagedRun from Project Mode
    io.findRunningRun.mockReturnValueOnce({
      snapshot: {
        projectId: "proj-1",
        featureId: "feat-1",
        runId: "project-mode-native-run",
        status: "running",
        currentSession: { threadId: "t-pm" }
      }
    })
    await host.controlFeatureWork({
      ...op(store.getBoardWork(card.id), "ctrl-stop"),
      action: "stop"
    })
    expect(io.stopManagedRun).toHaveBeenCalledWith({
      projectId: "proj-1",
      featureId: "feat-1",
      runId: "project-mode-native-run"
    })

    // controlFeature interrupt cancels a running native session via cancelActiveAgentRun
    registerNativeThread("t-running", "proj-1", "feat-1", { updatedAt: 500 })
    io.hasActiveTopLevel.mockImplementation((id: string) => id === "t-running")
    io.cancelActiveAgentRun.mockReturnValueOnce(true)
    await host.controlFeatureWork({
      ...op(store.getBoardWork(card.id), "ctrl-interrupt"),
      action: "interrupt",
      threadId: "t-running"
    })
    expect(io.cancelActiveAgentRun).toHaveBeenCalledWith("t-running")
  })

  it("saveBoardWorkWakeup 拒绝特性卡定时计划；checkBoardWorkNow 仅刷新 Feature 阶段不入队子会话", async () => {
    const { host, store, draft } = await createFixture()
    const card = draft("feat-1")

    expect(() =>
      host.saveBoardWorkWakeup({
        workId: card.id,
        mode: "check_in",
        frequency: "interval",
        intervalMinutes: 15,
        enabled: true
      })
    ).toThrow("特性卡暂不支持定时计划")

    io.resolveStage.mockClear()
    await host.checkBoardWorkNow(op(card, "check-now"))
    expect(io.resolveStage).toHaveBeenCalledWith("proj-1", "feat-1", { watch: true })
    expect(store.recentTasks()).toEqual([])
  })

  it("原生会话 request_user_input 与 approval / git_commit 全量直通后端，且计入 hasAttention 与侧栏待处理数", async () => {
    const { host, store, draft } = await createFixture()
    const card = await host.startWork(op(draft("feat-1"), "start-qa"))
    registerNativeThread("t-native-1", "proj-1", "feat-1", { updatedAt: 100 })
    registerNativeThread("t-native-2", "proj-1", "feat-1", { updatedAt: 200 })
    registerNativeThread("t-other-feat", "proj-1", "feat-other", { updatedAt: 300 })

    // Managed run prioritizes t-native-1 over newer t-native-2
    publishFeatureRun({
      projectId: "proj-1",
      featureId: "feat-1",
      runId: "run-1",
      status: "running",
      currentSession: { threadId: "t-native-1" }
    } as ManagedRunSummary)

    // 1. request_user_input pass-through
    const controller = new AbortController()
    const pendingPromise = requestUserInput({
      threadId: "t-native-1",
      allowDeferredRenderer: true,
      abortSignal: controller.signal,
      questions: [{ id: "q1", header: "方案", question: "是否采用方案 A？", options: [{ label: "采用", description: "采用方案 A" }] }]
    })
    try {
      const pending = host.boardPendingQuestion(card.id)
      expect(pending).toMatchObject({
        kind: "question",
        workId: card.id,
        taskId: "feature-thread:t-native-1",
        workTitle: card.title
      })
      expect(await host.board.hasAttention()).toBe(true)
      expect((await host.board.sidebar([])).attentionCount).toBe(1)

      // Reject foreign threadId
      expect(() =>
        host.boardAnswerQuestion(card.id, "feature-thread:t-other-feat", {
          requestId: pending!.request.requestId,
          answers: { q1: { type: "option", questionId: "q1", optionIndex: 0, label: "采用", description: "采用方案 A" } }
        })
      ).toThrow("不属于当前特性")

      // Submit valid answer directly to native session
      host.boardAnswerQuestion(card.id, pending!.taskId, {
        requestId: pending!.request.requestId,
        answers: { q1: { type: "option", questionId: "q1", optionIndex: 0, label: "采用", description: "采用方案 A" } }
      })
      const result = await pendingPromise
      expect(result.answers.q1).toMatchObject({ type: "option", label: "采用" })
      expect(host.boardPendingQuestion(card.id)).toBeNull()
      expect(store.recentTasks()).toEqual([])
    } finally {
      controller.abort()
    }

    // 2. approval & git_commit pass-through
    const resolveApproval = vi.fn()
    approvalDecisionBroker.register({
      threadId: "t-native-1",
      runtimeThreadId: "t-native-1",
      resolve: resolveApproval,
      request: {
        id: "feat-git-1",
        operation: "git_commit",
        cwd: root,
        reason: "提交原生项目会话代码",
        suggestedCommitMessage: "feat: implement stage dev",
        suggestedCommitFilePaths: ["src/foo.ts"],
        safety_level: "needs_approval",
        tool_call: { id: "tc-feat-git", name: "execute", args: {} },
        allowed_decisions: ["approve", "reject"],
        allowed_approval_types: ["approve", "reject"]
      }
    })
    try {
      const approval = host.boardPendingApproval(card.id)
      expect(approval).toMatchObject({
        requestId: "feat-git-1",
        workId: card.id,
        threadId: "t-native-1",
        source: "feature_session",
        kind: "git_commit",
        gitCommit: {
          independentWork: false,
          suggestedMessage: "feat: implement stage dev"
        }
      })
      expect(host.pendingApprovalWorkIds().get(card.id)).toBe("feat-git-1")
      expect(await host.board.hasAttention()).toBe(true)

      // Plain approve is still blocked for git_commit
      expect(() => host.boardDecideApproval(card.id, "feat-git-1", "approve", 99)).toThrow("提交确认弹窗")
      expect(resolveApproval).not.toHaveBeenCalled()

      // Reject resolves via broker
      host.boardDecideApproval(card.id, "feat-git-1", "reject", 99)
      expect(resolveApproval).toHaveBeenCalledExactlyOnceWith({
        type: "reject",
        tool_call_id: "tc-feat-git"
      })
      expect(host.boardPendingApproval(card.id)).toBeNull()
    } finally {
      approvalDecisionBroker.unregister("feat-git-1")
    }
  })

  it("桌面看板直连托管的终态通知回写至项目主对话，且拒绝删除特性卡并保留原生会话", async () => {
    const { host, store, config, draft } = await createFixture()
    const card = await host.startWork(op(draft("feat-1"), "start-notice"))
    registerNativeThread("t-board-1", "proj-1", "feat-1", {
      updatedAt: 200,
      runId: "run-default",
      followId: workFeatureOwnerId(card.id)
    })
    store.features.addSession(
      store.features.owner(workFeatureOwnerId(card.id)),
      "t-board-1",
      JSON.stringify({ token: "inc-t-board-1", legacyCreatedAt: 200 })
    )
    const opId = store.features.unfinished()[0]!.id
    io.startAgentRun.mockImplementation(async (_req, _delivery, ctx: AgentRunExecutionContext) => {
      ctx.onRunTerminated?.({ outcome: "success", code: "normal" })
      await ctx.onFinalAssistant?.({ messageId: "m1", finalText: "阶段开发已完成" })
      return { completion: Promise.resolve() }
    })
    await startFeatureTurn(
      opId,
      { threadId: "t-board-1", message: "推进", userMessageId: "u1" },
      { isAvailable: () => true, send: vi.fn() } as unknown as AgentRunDelivery
    )
    await vi.waitFor(() =>
      expect(io.savedMessages.some((entry) => entry.threadId === config.mainThreadId)).toBe(true)
    )

    io.stopManagedRun.mockClear()
    const current = store.getBoardWork(card.id)
    await expect(host.boardDeleteWork(op(current, "delete-feature-card"))).rejects.toThrow("项目模式")
    expect(io.stopManagedRun).not.toHaveBeenCalled()
    expect(io.threads.has("t-board-1")).toBe(true)
    expect(store.features.sessions(workFeatureOwnerId(card.id))).toHaveLength(1)
  })

  it("bot_work_create 不暴露 featureSlug 且拒绝将其作为普通任务执行", async () => {
    const { host, bot, config, waitRunning } = await createFixture(true)
    const mainTask = await waitRunning(
      (await host.sendProjectMessage("proj-1", {
        botId: bot.id,
        requestId: "main-req",
        message: "推进需求一"
      })).id
    )
    const tools = createBotWorkTools(mainTask, () => host, new AbortController().signal)
    const createTool = tools.find((tool) => tool.name === "bot_work_create")!
    const schema = createTool.schema as import("zod").ZodObject
    expect(schema.shape).not.toHaveProperty("featureSlug")
    const args = { requestKey: "rk-1", title: "需求一" }
    expect(schema.safeParse(args).success).toBe(true)
    expect(schema.safeParse({ ...args, featureSlug: "feat-1" }).success).toBe(false)
    expect(config.mainThreadId).toBeTruthy()
  })
})
