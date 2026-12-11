import type { ZodType } from "zod"
import { DatabaseSync } from "node:sqlite"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import type { BotTask } from "../../shared/bots/contracts"
import type { BotBoardWorkItem } from "../../shared/bots/work"
import type { ManagedRunSummary } from "../../shared/harness-board-types"
import { NativeSqliteAdapter } from "../db/native-sqlite-adapter"
import { LocalBotHost, type BotRunPort } from "./host"
import { BotStore } from "./store"
import { workFeatureOwnerId } from "./feature-store"
import { buildFeatureSnapshotSync, handleFeatureAllDone, publishFeatureRun, refreshFeatureStage, useNativeManagedFeatureExecution } from "./feature-service"
import { runBotFeatureCommand } from "./feature-command"
import { createBotWorkTools } from "./work-tools"

const native = vi.hoisted(() => ({
  host: vi.fn(), list: vi.fn(), access: vi.fn(), validate: vi.fn(), stage: vi.fn(), status: vi.fn(), run: vi.fn(),
  findRunningRun: vi.fn(), notes: vi.fn(), sessions: vi.fn(), question: vi.fn(), approval: vi.fn(),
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
  managedRunStore: { getLatestRun: native.run, findRunningRun: native.findRunningRun }
}))
vi.mock("../harness-board/notifications", () => ({ harnessNotifications: { pending: native.notes } }))
vi.mock("../harness-board/human-gate-service", () => ({ hasPendingHumanGateForThread: () => false }))
vi.mock("../harness-board/auto-mode-controller", () => ({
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

function fixture(runTurns = false) {
  const db = new NativeSqliteAdapter(new DatabaseSync(":memory:"))
  const store = new BotStore(db)
  const bot = store.create({ name: "负责 Bot", instructions: "", color: "#168bea", modelRef: null })
  const finish = new Map<string, () => void>()
  const runtime: BotRunPort = {
    onAvailable: () => () => {},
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
  return { db, store, bot, host, setup, finish }
}

describe("M3 Feature 看板", () => {
  it("F01 批量导入五张待办且不启动执行，重放同一请求并独立返回跳过和失败", async () => {
    const { host, store, setup } = fixture()
    await setup()
    const input = { projectId: "p", slugs: features.map(feature => feature.slug), requestKey: "import-5" }
    const result = await host.batchCreateFromFeatures(input)
    expect(result.created).toHaveLength(5)
    for (const work of result.created) {
      expect(work).toMatchObject({ boardStatus: "todo", taskOriginKind: "feature",
        completionPolicy: "review_required", threadInitialized: false, entityId: "p" })
    }
    expect(store.recentTasks()).toEqual([])
    expect(await host.batchCreateFromFeatures(input)).toEqual(result)
    expect(await host.listImportableFeatures("p")).toMatchObject(result.created.map(work => ({
      slug: work.featureSlug, activeWorkId: work.id
    })))
    native.list.mockResolvedValue([...features, { slug: "fresh", title: "新特性" }])
    expect(await host.batchCreateFromFeatures({ ...input, slugs: [slug, "missing", "fresh"], requestKey: "mixed" }))
      .toMatchObject({ created: [{ featureSlug: "fresh" }], skippedExisting: [{ slug, workId: result.created[0].id }],
        failed: [{ slug: "missing" }] })
    await expect(host.batchCreateFromFeatures({ ...input, slugs: [] })).rejects.toThrow("参数无效")
  })

  it("F01 项目主会话通过 bot_feature_update 直连操控特性，原子复用或自动建卡且不生成 Bot 子会话，并拒绝 bot_work_create(featureSlug)", async () => {
    const { host, store, bot, setup } = fixture(true)
    const { draft, running } = await setup()
    const first = draft()
    const task = await running(await host.sendProjectMessage("p", { botId: bot.id, requestId: "main", message: "推进项目交付" }))
    await expect(host.createWork(
      { botId: bot.id, operationId: "legacy-dispatch", title: "推进特性", goal: "核对审批记录", featureSlug: slug },
      { taskId: task.id, callId: "legacy-dispatch", key: "legacy-dispatch" }
    )).rejects.toThrow("bot_feature_update")

    const started = await runBotFeatureCommand(host, task.id, {
      action: "manage", projectId: "p", slug, requestKey: "start-existing", modelSelection: "ultra"
    })
    expect(started).toMatchObject({ operation: { followId: workFeatureOwnerId(first.id), state: "active" } })
    expect(store.getBoardWork(first.id)).toMatchObject({ boardStatus: "in_progress", threadInitialized: false })
    expect(native.startManaged).toHaveBeenCalledWith(
      expect.objectContaining({ projectId: "p", featureId: slug, modelSelection: "ultra" }),
      expect.any(Object)
    )

    const created = await runBotFeatureCommand(host, task.id, {
      action: "manage", projectId: "p", slug: features[1].slug, requestKey: "create-fresh"
    })
    const secondWork = store.activeFeatureWork("p", features[1].slug)!
    expect(secondWork).toMatchObject({ featureSlug: features[1].slug, boardStatus: "in_progress", threadInitialized: false, completionPolicy: "review_required" })
    expect(created).toMatchObject({ operation: { followId: workFeatureOwnerId(secondWork.id), state: "active" } })
    expect(store.recentTasks().filter(item => item.workId === first.id || item.workId === secondWork.id)).toEqual([])
    expect(store.activeFeatureWorkMap("p").size).toBe(2)
  })

  it("F02 约束活跃卡唯一，完成、取消和开始删除后释放位置，旧卡重开冲突", async () => {
    const { host, store, setup } = fixture()
    const { draft } = await setup()
    const old = draft()
    expect(() => draft()).toThrow(/UNIQUE/)
    const started = await host.startWork(operation(old, "start"))
    store.cancelBoardQueue(started)
    const completed = await host.completeWorkManually(operation(started, "complete"))
    expect(completed.boardStatus).toBe("done")
    const replacement = draft()
    await expect(host.reopenWork(operation(completed, "conflict"))).rejects.toMatchObject({ code: "CONFLICT" })
    const cancelled = await host.cancelWork(operation(replacement, "cancel"))
    expect(cancelled.boardStatus).toBe("cancelled")
    const deleting = draft()
    store.beginWorkDeletion({ ...operation(deleting, "delete"), botId: deleting.botId,
      version: deleting.version, threadId: deleting.threadId, incarnation: null, audienceKey: deleting.audienceKey })
    expect(store.getBoardWork(deleting.id).featureSlug).toBe(slug)
    expect(store.workFeatureOwner(deleting.id)).toBeUndefined()
    expect(draft().id).not.toBe(deleting.id)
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
    expect(useNativeManagedFeatureExecution("legacy")).toBe(true)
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
    expect((read.schema as ZodType).safeParse({ projectId: "p", slug, followId: "legacy" }).success).toBe(false)
    const update = tools(main)[2]
    expect((update.schema as ZodType).safeParse({
      action: "manage", projectId: "p", slug, requestKey: "rk", modelSelection: "ultra"
    }).success).toBe(true)
    for (const action of ["follow", "complete", "reopen"]) {
      expect((update.schema as ZodType).safeParse({ action, projectId: "p", slug, requestKey: action }).success).toBe(false)
    }
    await expect(runBotFeatureCommand(host, main.id, { action: "list" }))
      .resolves.toMatchObject({ items: expect.arrayContaining([{ projectId: "p", slug, title: features[0].title, activeWorkId: bound.id }]) })
    await expect(runBotFeatureCommand(host, generalTask.id, { action: "read", projectId: "p", slug: features[2].slug }))
      .resolves.toMatchObject({ projectId: "p", slug: features[2].slug, stageName: "设计" })
    await expect(runBotFeatureCommand(host, main.id, { action: "read", projectId: "other", slug }))
      .rejects.toThrow("无权查看")
    await expect(runBotFeatureCommand(host, generalTask.id, { action: "manage", projectId: "p", slug, requestKey: "deny" }))
      .rejects.toThrow("仅可操控")
  })

  it("F04 手动与 Bot 托管的状态进入独立快照，Feature 卡点和任务问答共存", async () => {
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
    const block = { kind: "user_input" as const, requestId: "task-question", reason: "等待任务回答", sinceAt: 1000 }
    store.transitionBoardStatusWithCas(work.id, work.boardEpoch, "in_progress", "blocked", { blocked: block })
    const failed = { ...managed, runId: "bot-run", status: "failed" as const, failureReason: "托管失败" }
    native.run.mockReturnValue(failed)
    const owner = store.features.owner(workFeatureOwnerId(work.id))
    const op = store.features.begin(owner, "bot-turn", "manage", "manage", {}).receipt
    store.features.active(op.id, undefined, failed.runId)
    publishFeatureRun({ ...failed, botOperationId: op.id })
    const projected = await host.board.get(work.id)
    expect(projected).toMatchObject({ boardStatus: "blocked", boardEpoch: work.boardEpoch, blockedInfo: block })
    expect(projected.featureSnapshot?.attentions.map(attention => attention.kind))
      .toEqual(expect.arrayContaining(["human_gate", "biz_retry", "approval", "question", "failed"]))
    expect(store.transitionBoardStatusWithCas(work.id, work.boardEpoch, "blocked", "in_progress")).toBe(true)
    expect(store.transitionBoardStatusWithCas(work.id, work.boardEpoch, "in_progress", "todo")).toBe(true)
    expect(await host.board.hasAttention()).toBe(true)
  })

  it("F05 特性完成直接 CAS 转入 in_review（不要求 threadInitialized、不入队子会话），并保留原生托管执行隔离", async () => {
    const { host, store, setup } = fixture()
    const { draft } = await setup()
    const old = await host.startWork(operation(draft(), "start-old"))
    await host.completeWorkManually(operation(old, "finish-old"))
    const todo = draft()
    handleFeatureAllDone(host, "p", slug, "early")
    expect(store.recentTasks()).toEqual([])
    expect(store.getBoardWork(todo.id).boardStatus).toBe("todo")
    for (const work of [old, todo]) {
      expect((await host.board.get(work.id)).featureSnapshot?.featureStatus).toBe("done")
    }
    const active = await host.startWork(operation(todo, "start-new"))
    expect(active.threadInitialized).toBe(false)
    const owner = store.features.owner(workFeatureOwnerId(active.id))
    const op = store.features.begin(owner, "board:managed", "managed", "manage", {}).receipt
    store.features.active(op.id, undefined, "native")
    expect(useNativeManagedFeatureExecution(op.id)).toBe(false)
    handleFeatureAllDone(host, "p", slug, "duplicate")
    handleFeatureAllDone(host, "p", slug, "duplicate")
    expect(store.recentTasks()).toEqual([])
    const reviewed = store.getBoardWork(active.id)
    expect(reviewed.boardStatus).toBe("in_review")
    expect(reviewed.reviewInfo?.kind).toBe("delivery")
    expect(reviewed.reviewInfo?.summary).toContain("全部阶段已完成")
    host.stopWork(active.botId, active.id)
    expect(useNativeManagedFeatureExecution(op.id)).toBe(true)
    const paused = store.getBoardWork(active.id)
    await host.cancelWork(operation(paused, "cancel"))
    expect(store.features.receipt(op.id).state).toBe("active")
    expect(useNativeManagedFeatureExecution(op.id)).toBe(true)
  })

  it("F05 原生阶段与托管完成事件同时到达时幂等转入审核中且不入队子会话", async () => {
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
    expect(store.getBoardWork(work.id).boardStatus).toBe("in_review")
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
