import type { ZodType } from "zod"
import { convertToOpenAITool } from "@langchain/core/utils/function_calling"
import { DatabaseSync } from "node:sqlite"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import type { BotTask } from "../../shared/bots/contracts"
import type { BotBoardWorkItem } from "../../shared/bots/work"
import type { ManagedRunSummary } from "../../shared/harness-board-types"
import { beginHarnessFeatureCatalogRead, type CatalogFeature } from "../harness-board/feature-catalog-lifecycle"
import { NativeSqliteAdapter } from "../db/native-sqlite-adapter"
import { featureBoardStatus, LocalBotHost, type BotRunPort } from "./host"
import { BotStore } from "./store"
import { workFeatureOwnerId } from "./feature-store"
import { buildFeatureSnapshotSync, publishFeatureRun, refreshFeatureStage } from "./feature-service"
import type { ManagedRunSchedule, ManagedRunScheduleInput } from "../../shared/managed-run-schedule"
import { runBotFeatureCommand, startScheduledBotFeature } from "./feature-command"
import { prepareBotFeatureSessionMessage } from "./feature-skill"
import { createBotWorkTools } from "./work-tools"

const native = vi.hoisted(() => ({
  host: vi.fn(), active: vi.fn(), list: vi.fn(), access: vi.fn(), validate: vi.fn(), stage: vi.fn(), status: vi.fn(), run: vi.fn(),
  findRunningRun: vi.fn(), notes: vi.fn(), sessions: vi.fn(), question: vi.fn(), approval: vi.fn(),
  schedule: vi.fn(), reserve: vi.fn(), cancelSchedule: vi.fn(),
  startManaged: vi.fn(), stop: vi.fn(), page: vi.fn()
}))
vi.mock("./local-service", () => ({ currentLocalBotHost: native.host, getLocalBotHost: native.host }))
vi.mock("../services/im/feature-binding-service", () => ({
  desktopFeatureCatalog: { listRemoteFeatures: native.list, featureAccess: native.access, validateFeature: native.validate },
  imFeatureBindingService: { listRemoteFeatures: native.list, featureAccess: native.access, validateFeature: native.validate }
}))
vi.mock("../harness-board/service", () => ({
  resolveHarnessFeatureCurrentStage: native.stage,
  inspectHarnessManagedFeatureStatus: native.status,
  getHarnessProjectAdapterSnapshot: vi.fn(async () => null),
  readHarnessFeatureMetadata: (value: { harnessFeature: unknown }) => value.harnessFeature
}))
vi.mock("../harness-board/managed-run-store", () => ({
  managedRunStore: { listProjectRuns: () => [], getLatestRun: native.run, findRunningRun: native.findRunningRun }
}))
vi.mock("../harness-board/managed-run-scheduler", () => ({ managedRunScheduler: { get: native.schedule, create: native.reserve, cancel: native.cancelSchedule } }))
vi.mock("../harness-board/notifications", () => ({ harnessNotifications: { pending: native.notes } }))
vi.mock("../harness-board/human-gate-service", () => ({ hasPendingHumanGateForThread: () => false }))
vi.mock("../harness-board/auto-mode-controller", () => ({
  validateManagedRunStart: vi.fn(),
  startManagedRun: native.startManaged,
  stopManagedRun: native.stop,
  withIdleManagedFeature: (_p: string, _s: string, fn: () => unknown) => fn()
}))
vi.mock("../db", () => ({
  getDb: vi.fn(), getThread: () => null, saveToDisk: vi.fn(), flushStrict: vi.fn(),
  getThreadCore: () => null, getFeatureThreadSummaries: native.sessions, getThreadMessagesPage: native.page
}))
vi.mock("../services/user-input", async original => ({
  ...await original<typeof import("../services/user-input")>(),
  summarizePendingUserInputForRuntimeThread: native.question
}))
vi.mock("../agent/agent-run-service", async (importOriginal) => ({
  ...await importOriginal<typeof import("../agent/agent-run-service")>(),
  hasActiveTopLevelAgentRun: native.active
}))
vi.mock("../agent/runtime", () => ({ hasPendingApprovalForRuntimeThread: native.approval,
  setCurrentRunTranscriptFlushBeforeInjection: vi.fn() }))
vi.mock("../services/thread-service", () => ({ createThreadService: vi.fn() }))
vi.mock("../harness-board/auto-mode-action-executor", () => ({
  prepareManagedAgentRun: vi.fn(), startPreparedManagedAgentRun: vi.fn()
}))
vi.mock("./feature-window", () => ({ featureDelivery: () => ({}) }))
vi.mock("../services/im/remote-access-service", () => ({ imRemoteAccessService: { getThreadGrant: () => null } }))
vi.mock("electron", () => ({ BrowserWindow: { getAllWindows: () => [] } }))

const features = Array.from({ length: 5 }, (_, index) => ({ slug: `feature-${index}`, title: `特性 ${index}` }))
const slug = features[0].slug
const operation = (work: BotBoardWorkItem, operationId: string) => ({ workId: work.id, expectedVersion: work.version, operationId })
const cleanups: Array<() => Promise<void>> = []
beforeEach(() => {
  vi.resetAllMocks()
  native.list.mockResolvedValue(features)
  native.access.mockImplementation(async (_projectId: string, featureSlug: string) => ({
    valid: true,
    feature: { slug: featureSlug, title: features.find(item => item.slug === featureSlug)?.title ?? featureSlug },
    project: { id: "p", name: "p" }
  }))
  native.validate.mockImplementation(async (_projectId: string, featureSlug: string) => ({
    valid: true,
    workspacePath: "/workspace",
    feature: { slug: featureSlug, title: features.find(item => item.slug === featureSlug)?.title ?? featureSlug },
    project: { id: "p", name: "p" }
  }))
  native.stage.mockResolvedValue({ name: "设计", status: "进行中" })
  native.status.mockResolvedValue({ featureStatus: "in_progress" })
  native.run.mockReturnValue(null)
  native.findRunningRun.mockReturnValue(null)
  native.notes.mockReturnValue([])
  native.sessions.mockReturnValue([])
  native.question.mockReturnValue({ count: 0, questions: [] })
  let runSeq = 0
  native.startManaged.mockImplementation(async (input: { projectId: string; featureId: string }, hooks?: { authorize(): void; created(run: ManagedRunSummary): void }) => {
    hooks?.authorize()
    const run = { projectId: input.projectId, featureId: input.featureId, runId: `managed-${input.featureId}-${++runSeq}`, status: "running" } as ManagedRunSummary
    hooks?.created(run)
    return run
  })
})
afterEach(async () => {
  for (const cleanup of cleanups.splice(0)) await cleanup()
  expect(native.stop).not.toHaveBeenCalled()
})

async function inspectProject(projectId: string, runs: CatalogFeature[]) {
  const read = beginHarnessFeatureCatalogRead([projectId])
  try {
    await read.observed(projectId, runs)
  } finally {
    read.finish()
  }
}

function fixture(runTurns = false, catalog?: CatalogFeature[]) {
  const db = new NativeSqliteAdapter(new DatabaseSync(":memory:"))
  const store = new BotStore(db)
  const bot = store.create({ name: "负责 Bot", instructions: "", color: "#168bea", modelRef: null })
  const finish = new Map<string, () => void>()
  const runtime: BotRunPort = {
    onAvailable: () => () => {},
    refreshProjectFeatures: catalog ? id => inspectProject(id, catalog) : undefined,
    boardProjects: async () => ["p", "other"].map(projectId => ({ projectId, name: projectId, archived: false })),
    prepareProjectMainThread: () => {},
    workspaces: {
      resolve: async (_botId, request) => request?.kind === "project"
        ? { kind: "project", projectId: request.projectId, projectName: request.projectId, path: "/workspace" }
        : { kind: "default", path: "/workspace" },
      projects: async () => ({ items: [], nextCursor: null })
    },
    acquire: (_bot, task) => runTurns ? {
      release() {},
      execute: signal => new Promise(resolve => {
        const complete = () => resolve({ state: "completed", result: "已核对特性进度和任务收尾记录" })
        finish.set(task.id, complete)
        signal.addEventListener("abort", complete, { once: true })
      })
    } : null
  }
  const host = new LocalBotHost(store, runtime, Number.POSITIVE_INFINITY)
  host.setFeatureBoardProjection((projectId, slug) => buildFeatureSnapshotSync(host, projectId, slug))
  native.host.mockReturnValue(host)
  cleanups.push(async () => { await host.stop(); db.close() })
  const setup = async () => {
    const config = await host.setProjectConfig("p", bot.id)
    const draft = (featureSlug = slug) => store.insertBoardDraft({ projectId: "p", featureSlug,
      title: featureSlug, goal: "跟进特性", requestKey: `draft-${featureSlug}` })
    const running = async (task: BotTask) => {
      await vi.waitFor(() => expect(finish.has(task.id)).toBe(true))
      return store.getTask(task.id)
    }
    await host.ensureProjectMainThread("p")
    return { config, draft, running }
  }
  return { db, store, bot, host, setup, finish, runtime }
}

describe("M3 Feature 看板", () => {
  it("按特性状态映射列，只有进入或离开已完成才增加轮次", async () => {
    const { host, store, setup } = fixture()
    const { draft } = await setup()
    const initial = draft()
    for (const status of ["in_progress", "blocked", "warning", "error", "skipped"] as const) {
      expect(featureBoardStatus(status)).toBe("in_progress")
      host.syncFeatureProgress("p", slug, status)
      expect(store.getBoardWork(initial.id)).toMatchObject({ boardStatus: "in_progress", boardEpoch: initial.boardEpoch })
    }
    for (const status of ["unknown", undefined] as const) {
      expect(featureBoardStatus(status)).toBeUndefined()
      host.syncFeatureProgress("p", slug, status)
      expect(store.getBoardWork(initial.id).boardStatus).toBe("in_progress")
    }
    for (const [status, boardStatus, delta] of [
      ["not_started", "todo", 0], ["done", "done", 1], ["done", "done", 1],
      ["in_progress", "in_progress", 2], ["archived", "done", 3]
    ] as const) {
      host.syncFeatureProgress("p", slug, status)
      expect(store.getBoardWork(initial.id)).toMatchObject({ boardStatus, boardEpoch: initial.boardEpoch + delta })
    }
  })

  it("负责 Bot 绑定成功即可返回，不等待插件扫描结束", async () => {
    const { host, bot, runtime } = fixture(false, [])
    let finish!: () => void
    const scan = new Promise<void>(resolve => { finish = resolve })
    runtime.refreshProjectFeatures = vi.fn(() => scan)
    try {
      await host.setProjectConfig("p", bot.id)
      expect(runtime.refreshProjectFeatures).toHaveBeenCalledWith("p")
      expect(host.getProjectConfig("p")?.defaultBotId).toBe(bot.id)
    } finally {
      finish()
    }
  })

  it("目录归档已有卡时静默收口，历史归档特性不建卡", async () => {
    const { host, store, setup } = fixture()
    const { draft } = await setup()
    const card = draft()
    host.syncFeatureProgress("p", slug, "in_progress")
    await host.syncProjectFeatures("p", [
      { slug, location: "archived", featureStatus: "in_progress" }, { slug: "old", featureStatus: "archived" }
    ])
    expect(store.getBoardWork(card.id).boardStatus).toBe("done")
    expect((await host.getBoardWorkFeatureDetail(card.id))?.featureStatus).toBe("archived")
    expect(store.featureWorkId("p", "old")).toBeNull()
  })

  it("待办特性可启动并计入运行中，托管开始与结束均不代替项目状态", async () => {
    const { host, store, setup } = fixture()
    const { draft } = await setup()
    native.status.mockResolvedValue({ featureStatus: "not_started" })
    const card = draft()
    await host.syncProjectFeatures("p", [{ slug, featureStatus: "not_started", managedRunStatus: "running" }])
    const started = await host.startWork(operation(card, "start-todo"))
    expect(started.boardStatus).toBe("todo")
    const run = { projectId: "p", featureId: slug, runId: "r", status: "running" } as ManagedRunSummary
    native.run.mockReturnValue(run)
    publishFeatureRun(run)
    expect((await host.board.query({ scope: "running" })).todo.items).toMatchObject([{ id: card.id }])
    const completed = { ...run, status: "completed" as const }
    native.run.mockReturnValue(completed)
    publishFeatureRun(completed)
    await refreshFeatureStage(host, "p", slug, true)
    expect(store.getBoardWork(card.id).boardStatus).toBe("todo")
  })

  it("单开阶段会话时将跟进要求附在默认阶段消息之后", async () => {
    native.status.mockResolvedValue({ nextAction: { userMessage: "执行当前阶段" } })
    const prepared = await prepareBotFeatureSessionMessage("p", slug, undefined, "检查边界")
    expect(prepared.modelMessage).toBe("执行当前阶段\n\n跟进要求：检查边界")
  })

  it("F01 绑定时同步特性，后续读取只补充新卡，不启动托管或子会话", async () => {
    const { host, store, bot } = fixture(false, features)
    native.status.mockResolvedValue({ featureStatus: "not_started" })
    await inspectProject("p", features)
    expect(store.featureWorkId("p", slug)).toBeNull()
    await host.setProjectConfig("p", bot.id)
    await vi.waitFor(() => expect(host.listActiveFeatureWorks()).toHaveLength(5))
    const id = store.featureWorkId("p", slug)!
    expect(store.getBoardWork(id)).toMatchObject({ boardStatus: "todo", taskOriginKind: "feature",
      goal: "追踪该特性的进展。", threadInitialized: false })
    const stale = beginHarnessFeatureCatalogRead(["p"])
    await inspectProject("p", [...features, { slug: "特性2-堆排序", title: "特性2-堆排序" },
      { slug: "old", location: "archived" }, { slug: "finished", featureStatus: "done" }])
    await stale.observed("p", [{ slug: "stale" }])
    stale.finish()
    expect(store.featureWorkId("p", "stale")).toBeNull()
    expect(host.listActiveFeatureWorks()).toHaveLength(6)
    expect(store.featureWorkId("p", "old")).toBeNull()
    expect(store.featureWorkId("p", "特性2-堆排序")).toBeTruthy()
    expect(store.featureWorkId("p", slug)).toBe(id)
    const finished = store.featureWorkId("p", "finished")!
    expect(store.getBoardWork(finished).boardStatus).toBe("done")
    await inspectProject("p", [{ slug: "finished", featureStatus: "done" }])
    expect(store.featureWorkId("p", "finished")).toBe(finished)
    expect(native.startManaged).not.toHaveBeenCalled()
    expect(store.recentTasks()).toEqual([])
  })

  it("F01 项目主会话通过 bot_feature_update 直连操控特性，原子复用或自动建卡且不生成 Bot 子会话，并拒绝 bot_work_create(featureSlug)", async () => {
    const { host, store, bot, setup } = fixture(true)
    native.status.mockResolvedValue({ featureStatus: "not_started" })
    const { draft, running } = await setup()
    const first = draft()
    const task = await running(await host.sendProjectMessage("p", { botId: bot.id, requestId: "main", message: "推进项目交付" }))
    await expect(host.createWork(
      { botId: bot.id, operationId: "legacy-dispatch", title: "推进特性", goal: "核对审批记录", featureSlug: slug },
      { taskId: task.id, callId: "legacy-dispatch", key: "legacy-dispatch" }
    )).rejects.toThrow("bot_feature_update")

    const started = await runBotFeatureCommand(host, task.id, {
      action: "start", projectId: "p", slug, requestKey: "start-existing", modelSelection: "ultra"
    })
    expect(started).toMatchObject({ action: "start", accepted: true })
    expect(store.getBoardWork(first.id)).toMatchObject({ boardStatus: "todo", threadInitialized: false })
    expect(native.startManaged).toHaveBeenCalledWith(
      expect.objectContaining({ projectId: "p", featureId: slug, modelSelection: "ultra" }),
      expect.any(Object)
    )

    const created = await runBotFeatureCommand(host, task.id, {
      action: "start", projectId: "p", slug: features[1].slug, requestKey: "create-fresh"
    })
    const secondWork = store.activeFeatureWork("p", features[1].slug)!
    expect(secondWork).toMatchObject({ featureSlug: features[1].slug, boardStatus: "todo", threadInitialized: false, completionPolicy: "review_required" })
    expect(created).toMatchObject({ action: "start", accepted: true })
    expect(store.recentTasks().filter(item => item.workId === first.id || item.workId === secondWork.id)).toEqual([])
    expect(store.activeFeatureWorkMap("p").size).toBe(2)

    native.status.mockResolvedValue({ featureStatus: "done" })
    await refreshFeatureStage(host, "p", slug)
    const done = store.getBoardWork(first.id)
    expect(done.boardStatus).toBe("done")
    expect(await runBotFeatureCommand(host, task.id, { action: "read", projectId: "p", slug }))
      .toMatchObject({ startBlockedReason: "该特性已完成", availableActions: [] })
    await expect(runBotFeatureCommand(host, task.id, {
      action: "start", projectId: "p", slug, requestKey: "manage-done"
    })).rejects.toThrow("已完成")
    expect(store.featureWorkId("p", slug)).toBe(first.id)
    expect(store.getBoardWork(first.id)).toMatchObject({ boardStatus: "done", boardEpoch: done.boardEpoch })
  })

  it.each(["bot", "board"])("预约到点后沿用 %s 的 Bot 归属，启动时只附加一次跟进要求", async origin => {
    const { host, bot, setup, store, finish } = fixture(true)
    const { draft, running } = await setup()
    const work = draft()
    const scheduledAt = "2099-01-01 10:00:00"
    const options = { scheduledAt, modelSelection: "ultra", message: "补充测试" } as const
    let reservation: ManagedRunSchedule
    native.reserve.mockImplementation((input: ManagedRunScheduleInput, _now: Date, botOperationId: string) => {
      reservation = { ...input, botOperationId, scheduleId: "reservation", status: "pending", createdAt: "", updatedAt: "" }
      native.schedule.mockReturnValue(reservation)
      return reservation
    })
    if (origin === "bot") {
      const task = await running(await host.sendProjectMessage("p", { botId: bot.id, requestId: "main", message: "预约托管" }))
      const input = { action: "schedule", slug, requestKey: "reserve", ...options } as const
      for (let i = 0; i < 2; i++)
        expect(await runBotFeatureCommand(host, task.id, input))
          .toMatchObject({ accepted: true, state: "pending", scheduledAt })
      finish.get(task.id)!()
      await vi.waitFor(() => expect(store.getTask(task.id).state).toBe("completed"))
    } else {
      await host.startWork({ ...operation(work, "reserve"), featureStart: { mode: "manage", ...options } })
    }
    expect(native.reserve).toHaveBeenCalledTimes(1)
    expect(native.startManaged).not.toHaveBeenCalled()
    expect(reservation!.botOperationId).toBeTruthy()
    await expect(startScheduledBotFeature({ ...reservation!, featureId: "other" })).rejects.toThrow("不匹配")
    native.startManaged.mockRejectedValueOnce(new Error("工作区暂时不可用"))
    await expect(startScheduledBotFeature({ ...reservation!, status: "starting" })).rejects.toThrow("工作区暂时不可用")
    const run = await startScheduledBotFeature({ ...reservation!, status: "starting", scheduledAt: "2099-01-02 10:00:00" })
    expect(native.startManaged).toHaveBeenCalledWith(expect.objectContaining({
      scheduledStartId: "reservation", modelSelection: "ultra", initialUserMessage: "补充测试\n\n跟进要求：跟进特性"
    }), expect.objectContaining({ operationId: expect.any(String) }))
    expect(store.features.operationForRun(run.runId)?.followId).toBe(workFeatureOwnerId(work.id))
  })

  it("按预约 ID 取消，重复请求不会取消后续预约或停止执行", async () => {
    const { host, bot, setup } = fixture(true)
    const { draft, running } = await setup()
    draft()
    const task = await running(await host.sendProjectMessage("p", { botId: bot.id, requestId: "main", message: "取消预约" }))
    const cancel = { action: "cancel_schedule", slug, requestKey: "cancel", scheduleId: "first" } as const
    for (let i = 0; i < 2; i++)
      expect(await runBotFeatureCommand(host, task.id, cancel)).toMatchObject({ outcome: "schedule_cancelled" })
    expect(native.cancelSchedule).toHaveBeenCalledExactlyOnceWith({ projectId: "p", featureId: slug, scheduleId: "first" })
    expect(native.startManaged).not.toHaveBeenCalled()
  })

  it("F02 复用已关联任务，跟进要求可编辑，名称和状态由项目模式维护", async () => {
    const { host, store, setup } = fixture()
    const { draft } = await setup()
    const old = draft()
    await host.syncProjectFeatures("p", [{ slug, title: "新的名称", featureStatus: "in_progress" }])
    const work = store.getBoardWork(old.id)
    expect(work).toMatchObject({ title: "新的名称", goal: old.goal, taskKey: old.taskKey, boardStatus: "in_progress" })
    await expect(host.cancelWork(operation(work, "cancel"))).rejects.toThrow("项目模式")
    await expect(host.boardDeleteWork(operation(work, "delete"))).rejects.toThrow("项目模式")
    await expect(host.completeWorkManually(operation(work, "complete"))).rejects.toThrow("项目模式")
    await expect(host.updateBoardWorkMeta({ ...operation(work, "rename"), meta: { title: "改名" } })).rejects.toThrow("项目模式")
    await host.updateBoardWorkMeta({ ...operation(work, "goal"), meta: { goal: "检查测试结果" } })
    await host.syncProjectFeatures("p", features)
    expect(store.getBoardWork(old.id).goal).toBe("检查测试结果")
    expect(store.featureWorkId("p", slug)).toBe(old.id)
    await host.controlFeatureWork({ ...operation(store.getBoardWork(old.id), "manage"), action: "manage" })
    expect(native.startManaged).toHaveBeenCalledWith(expect.objectContaining({
      initialUserMessage: expect.stringContaining("检查测试结果")
    }), expect.anything())
  })

  it("F02 兼容空库和旧库，仅清理旧 Bot 归属并保留一次性提示", () => {
    const { db, store } = fixture()
    expect(store.featureCutoverNotice()).toEqual({ cleanedCount: 0, dismissed: false })
    db.run("DELETE FROM bot_work_commands WHERE command_id='migration:m3-feature-board-cutover'")
    db.run("INSERT INTO bot_feature_follows (id,bot_id,audience,project_id,slug,project_name,title) VALUES('legacy','bot','desktop','p',?,'P','特性')", [slug])
    for (const id of ["legacy", "work:kept"]) {
      db.run("INSERT INTO bot_feature_sessions VALUES(?,?,?,NULL)", [id, id, "native-incarnation"])
      db.run("INSERT INTO bot_feature_ops (id,follow_id,task_id,action,fingerprint,state) VALUES(?,?,?,'manage','fp','active')", [id, id, "task"])
    }
    const migrated = new BotStore(db)
    expect(migrated.featureCutoverNotice()).toEqual({ cleanedCount: 1, dismissed: false })
    expect(db.exec("SELECT id FROM bot_feature_follows")[0].values).toEqual([])
    expect(migrated.features.unfinished().map(op => op.followId)).toEqual(["work:kept"])
    expect(migrated.features.sessions("work:kept")).toMatchObject([{ incarnation: "native-incarnation" }])
    expect(migrated.features.sessions("legacy")).toEqual([])
    expect(native.run).not.toHaveBeenCalled()
    migrated.dismissFeatureCutoverNotice()
    expect(new BotStore(db).featureCutoverNotice()).toEqual({ cleanedCount: 1, dismissed: true })
  })

  it("F03 按稳定会话身份分级，项目主会话开放 bot_feature_update，普通任务仅只读读取本项目 Feature", async () => {
    const { host, store, bot, setup } = fixture(true)
    const { draft, running } = await setup()
    const main = await running(await host.sendProjectMessage("p", { botId: bot.id, requestId: "main", message: "进度" }))
    const ordinary = store.insertBoardDraft({ projectId: "p", title: "通用检查", goal: "核对项目", requestKey: "general" })
    const bound = draft()
    await host.startWork(operation(ordinary, "start-general"))
    await host.startWork(operation(bound, "start-bound"))
    expect(store.recentTasks().filter(task => task.workId === bound.id)).toEqual([])
    const generalTask = await running(store.recentTasks().find(task => task.workId === ordinary.id)!)
    const tools = (task: BotTask, work?: BotBoardWorkItem) =>
      createBotWorkTools(task, () => host, new AbortController().signal, undefined, false, work)
        .filter(tool => tool.name.startsWith("bot_feature"))
    expect(tools(main).map(tool => tool.name)).toEqual(["bot_feature_list", "bot_feature_read", "bot_feature_update"])
    expect(tools(generalTask, ordinary).map(tool => tool.name)).toEqual(["bot_feature_list", "bot_feature_read"])
    expect(tools({ ...main, spaceId: undefined, mockSource: { transport: "im", audienceKey: "im:unbound" } } as BotTask)).toEqual([])
    const read = tools(generalTask, ordinary)[1]
    expect((read.schema as ZodType).safeParse({ slug, cursor: "page" }).success).toBe(false)
    expect((read.schema as ZodType).safeParse({ slug, threadId: "session", cursor: "page" }).success).toBe(true)
    expect((read.schema as ZodType).safeParse({ slug, includeHistory: true }).success).toBe(false)
    expect((read.schema as ZodType).safeParse({ projectId: "p", slug, followId: "legacy" }).success).toBe(false)
    const update = tools(main)[2]
    expect((update.schema as ZodType).safeParse({
      action: "start", projectId: "p", slug, requestKey: "rk", modelSelection: "ultra"
    }).success).toBe(true)
    expect(convertToOpenAITool(update).function.parameters).toMatchObject({
      type: "object", properties: { action: { enum: ["start", "schedule", "cancel_schedule", "send", "stop"] } }
    })
    for (const args of [{ action: "send" }, { action: "stop", message: "x" },
      { action: "schedule" }, { action: "cancel_schedule" }, { action: "start", scheduledAt: "x" },
      { action: "schedule", scheduledAt: "2027-01-01 10:00:00", workspacePath: "/other" },
      { action: "send", message: "x", modelSelection: "ultra" }, { action: "stop", runId: "old" }]) {
      expect((update.schema as ZodType).safeParse({ ...args, slug, requestKey: "rk" }).success).toBe(false)
    }
    for (const action of ["follow", "complete", "reopen", "continue", "interrupt", "session", "manage"]) {
      expect((update.schema as ZodType).safeParse({ action, projectId: "p", slug, requestKey: action }).success).toBe(false)
    }
    const list = tools(main)[0]
    const listed = await list.invoke({ type: "tool_call", id: "list-features", name: list.name, args: {} })
    const { items }: { items: Array<{ slug: string }> } = JSON.parse(listed.content as string).receipt
    expect(items).toEqual(expect.arrayContaining([expect.objectContaining({ projectId: "p", slug, title: features[0].title })]))
    expect(items.find(item => item.slug === slug)).not.toHaveProperty("activeWorkId")
    await expect(runBotFeatureCommand(host, generalTask.id, { action: "read", projectId: "p", slug: features[2].slug }))
      .resolves.toMatchObject({ projectId: "p", slug: features[2].slug, stage: { name: "设计" } })
    await expect(runBotFeatureCommand(host, main.id, { action: "read", projectId: "other", slug }))
      .rejects.toThrow("无权查看")
    await expect(runBotFeatureCommand(host, generalTask.id, { action: "start", projectId: "p", slug, requestKey: "deny" }))
      .rejects.toThrow("项目的主对话")
  })

  it("blocks ordinary work tools for Feature cards and still stops ordinary project work", async () => {
    const { host, store, bot, setup } = fixture(true)
    const { draft, running } = await setup()
    const feature = draft()
    const ordinary = store.insertBoardDraft({ projectId: "p", title: "通用检查", goal: "核对项目", requestKey: "general" })
    const main = await running(await host.sendProjectMessage("p", { botId: bot.id, requestId: "main", message: "停止任务" }))
    const tools = createBotWorkTools(main, () => host, new AbortController().signal)
    const invoke = (name: string, args: Record<string, unknown>, id = name) =>
      tools.find(tool => tool.name === name)!.invoke({ type: "tool_call", id, name, args })

    const read = await invoke("bot_work_read", { workId: feature.id })
    expect(read.status).toBe("error")
    expect(JSON.parse(read.content as string).error).toContain("bot_feature_read")
    const stop = (work: BotBoardWorkItem, requestKey: string) =>
      invoke("bot_work_stop", { workId: work.id, expectedVersion: work.version, requestKey }, requestKey)
    const rejected = await stop(feature, "stop-feature")
    expect(rejected.status).toBe("error")
    expect(JSON.parse(rejected.content as string).error).toContain("bot_feature_update")
    expect(store.getBoardWork(feature.id).dispatchStopped).toBeFalsy()
    const stopped = await stop(ordinary, "stop-ordinary")
    expect(JSON.parse(stopped.content as string).receipt).toMatchObject({ id: ordinary.id, stopRequested: true })
    expect(store.getBoardWork(ordinary.id).dispatchStopped).toBe(true)
  })

  it("项目模式会话从运行转为待回答时，刷新目录后仍可从收件箱处理", async () => {
    const { host, store, bot } = fixture(false, [{ slug, featureStatus: "in_progress" }])
    native.sessions.mockReturnValue([{ thread_id: "native-thread" }])
    native.active.mockReturnValue(true)
    await host.setProjectConfig("p", bot.id)
    await vi.waitFor(() => expect(store.featureWorkId("p", slug)).toBeTruthy())
    const id = store.featureWorkId("p", slug)
    expect((await host.board.query({ scope: "running" })).in_progress.items.map(item => item.id)).toEqual([id])
    native.question.mockReturnValue({ count: 1, questions: ["选择编程语言"] })
    await inspectProject("p", [{ slug, featureStatus: "in_progress" }])
    expect((await host.board.query({ scope: "running" })).in_progress.items).toEqual([])
    const inbox = await host.board.query({ scope: "attention" })
    expect(inbox.in_progress.items).toMatchObject([{ id, featureSnapshot: {
      attentions: [{ kind: "question", threadId: "native-thread" }]
    } }])
    expect(native.startManaged).not.toHaveBeenCalled()
  })

  it("F04 特性卡点和问答投影到收件箱，项目阻塞时仍在进行中列", async () => {
    const { host, store, setup } = fixture()
    const { draft } = await setup()
    const work = await host.startWork(operation(draft(), "start"))
    const managed = { projectId: "p", featureId: slug, runId: "native-run", status: "running",
      currentSession: { threadId: "native-thread" } } as ManagedRunSummary
    native.run.mockReturnValue(managed)
    native.sessions.mockReturnValue([{ thread_id: "native-thread" }])
    native.notes.mockReturnValue(["human_gate", "biz_retry"].map(type => ({ type, projectId: "p", featureId: slug,
      sourceThreadId: "native-thread", status: "pending", notificationId: type, message: "等待处理" })))
    native.approval.mockReturnValue(true)
    native.question.mockReturnValue({ count: 1, questions: ["审批范围"] })
    publishFeatureRun(managed)
    expect(await host.getBoardWorkFeatureDetail(work.id)).toMatchObject({ stageName: "设计", managedRun: { runId: "native-run" } })
    expect((await host.board.query({ scope: "attention" })).in_progress.items[0].id).toBe(work.id)
    expect(await host.board.hasAttention()).toBe(true)
    expect(await host.board.sidebar([])).toMatchObject({ attentionCount: 1,
      projects: expect.arrayContaining([{ projectId: "p", name: "p", activeCount: 1, preview: [] }]) })
    const expanded = await host.board.sidebar(["p"])
    expect(expanded.projects.find(project => project.projectId === "p")?.preview[0])
      .toMatchObject({ id: work.id, featureSnapshot: { attentions: expect.any(Array) } })
    native.status.mockResolvedValue({ featureStatus: "blocked" })
    const failed = { ...managed, runId: "bot-run", status: "failed" as const, failureReason: "托管失败" }
    native.run.mockReturnValue(failed)
    const owner = store.features.owner(workFeatureOwnerId(work.id))
    const op = store.features.begin(owner, "bot-turn", "manage", "manage", {}).receipt
    store.features.active(op.id, undefined, failed.runId)
    publishFeatureRun({ ...failed, botOperationId: op.id })
    await refreshFeatureStage(host, "p", slug)
    const projected = await host.board.get(work.id)
    expect(projected).toMatchObject({ boardStatus: "in_progress", boardEpoch: work.boardEpoch })
    expect(projected.blockedInfo).toBeFalsy()
    // The runtime approval probe also reports a pending human gate.
    expect(projected.featureSnapshot?.attentions.map(attention => attention.kind))
      .toEqual(["human_gate", "biz_retry", "question", "failed"])
    native.status.mockResolvedValue({ featureStatus: "not_started" })
    await refreshFeatureStage(host, "p", slug)
    expect(store.getBoardWork(work.id).boardStatus).toBe("todo")
    expect(await host.board.hasAttention()).toBe(true)
  })

  it("F05 特性完成自动结单且保留原生托管执行隔离", async () => {
    const { host, store, setup } = fixture()
    const { draft } = await setup()
    const active = await host.startWork(operation(draft(), "start-new"))
    expect(active.threadInitialized).toBe(false)
    const owner = store.features.owner(workFeatureOwnerId(active.id))
    const op = store.features.begin(owner, "board:managed", "managed", "manage", {}).receipt
    store.features.active(op.id, undefined, "native")
    host.syncFeatureProgress("p", slug, "done")
    host.syncFeatureProgress("p", slug, "done")
    expect(store.recentTasks()).toEqual([])
    const done = store.getBoardWork(active.id)
    expect(done.boardStatus).toBe("done")
    expect(done.reviewInfo).toBeFalsy()
    await expect(host.reopenWork(operation(done, "reopen"))).rejects.toThrow("项目模式")
    expect(store.features.receipt(op.id).state).toBe("active")
  })

  it("F05 原生阶段与托管完成事件同时到达时只结单一次且不入队子会话", async () => {
    const { host, store, setup } = fixture()
    const { draft } = await setup()
    const work = await host.startWork(operation(draft(), "start"))
    const running = { projectId: "p", featureId: slug, runId: "native-run", status: "running" } as ManagedRunSummary
    native.run.mockReturnValue(running)
    await refreshFeatureStage(host, "p", slug)
    native.status.mockResolvedValue({ featureStatus: "done" })
    const completed = { ...running, status: "completed" as const }
    native.run.mockReturnValue(completed)
    await refreshFeatureStage(host, "p", slug, true)
    publishFeatureRun(completed)
    expect(store.recentTasks()).toEqual([])
    expect(store.getBoardWork(work.id).boardStatus).toBe("done")
  })

  it("F05 普通任务卡以实时原生状态确定本轮是否可以自动结单", async () => {
    const { host, store, setup, db, finish } = fixture(true)
    const { running } = await setup()
    const work = store.insertBoardDraft({ projectId: "p", title: "阶段验收", goal: "核对特性全部阶段", requestKey: "auto-check" })
    db.run("UPDATE bot_work_items SET completion_policy='auto_on_criteria', completion_rule_json=?, feature_slug=? WHERE id=?",
      [JSON.stringify({ kind: "feature_all_done" }), slug, work.id])
    // Ordinary task card started before binding completion verifier
    db.run("UPDATE bot_work_items SET feature_slug=NULL WHERE id=?", [work.id])
    await host.startWork(operation(store.getBoardWork(work.id), "start"))
    db.run("UPDATE bot_work_items SET feature_slug=? WHERE id=?", [slug, work.id])
    const task = await running(store.recentTasks().find(item => item.workId === work.id)!)
    native.status.mockResolvedValue({ featureStatus: "done" })
    host.reportBoardOutcome(task.id, { status: "complete_request", summary: "已核对项目全部阶段结束", evidence: "最后阶段已通过" })
    finish.get(task.id)!()
    await vi.waitFor(() => expect(store.getBoardWork(work.id).boardStatus).toBe("done"))
    expect(native.status).toHaveBeenCalledWith("p", slug)
  })
})
