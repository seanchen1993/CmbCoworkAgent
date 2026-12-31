import { DatabaseSync } from "node:sqlite"
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, beforeEach, expect, it, vi } from "vitest"
import { desktopFeatureCatalog } from "../services/im/feature-binding-service"
import { NativeSqliteAdapter } from "../db/native-sqlite-adapter"
import { BotStore } from "./store"
import { BotFeatureTurns } from "./feature-turns"
import type { AgentRunDelivery, AgentRunExecutionContext } from "../agent/agent-run-service"
import { botInteractionRoutes } from "../services/im/bot-interaction-route"
import {
  addFeatureSession,
  bindManagedFeatureSession,
  boardFeatureTaskId,
  readFeatureSnapshotFull,
  publishFeatureRun,
  publishFeatureScheduleFailure,
  recoverFeatureOperations,
  startFeatureTurn
} from "./feature-service"
import { LocalBotHost } from "./host"
import { workFeatureOwnerId, type FeatureOwner } from "./feature-store"
import type { BotTask } from "../../shared/bots/contracts"
import { executeFeatureAction, runBotFeatureCommand } from "./feature-command"
import { harnessProjectDeleted } from "../harness-board/feature-catalog-lifecycle"
import * as queue from "../agent/current-run-message-queue"
import { approvalDecisionBroker } from "../agent/approval-decision-broker"
import { requestUserInput, getPendingUserInputForThread, submitUserInputResponse } from "../services/user-input"
import { notificationService } from "../services/notification-service"
import type { AppNotification } from "../../shared/app-notifications"
import type { ApprovalRequest } from "../types"

const io = vi.hoisted(() => ({
  host: vi.fn(),
  thread: vi.fn(),
  featureThreads: vi.fn(),
  page: vi.fn(),
  save: vi.fn(),
  start: vi.fn(),
  pending: vi.fn(),
  active: vi.fn(),
  workflowBusy: vi.fn(),
  workflowActive: vi.fn(),
  workersRunning: vi.fn(),
  workerResultPending: vi.fn(),
  teamNotifications: vi.fn(),
  approval: vi.fn(),
  snapshot: vi.fn(),
  latestRun: vi.fn(),
  running: vi.fn(),
  notes: vi.fn(),
  suppress: vi.fn(),
  controls: vi.fn(),
  cancel: vi.fn(),
  steer: vi.fn(),
  lease: vi.fn(),
  schedule: vi.fn(),
  startManaged: vi.fn(),
  stopManaged: vi.fn(),
  access: vi.fn(),
  validate: vi.fn(),
  create: vi.fn(),
  dataRoot: vi.fn(),
  grant: vi.fn()
}))
vi.mock("./local-service", () => ({ getLocalBotHost: io.host, currentLocalBotHost: io.host }))
vi.mock("../storage", () => ({
  isMemoryEnabled: () => false,
  getBuiltinRobotSettings: () => ({ enabled: false })
}))
vi.mock("../thread-message-hydration/client", () => ({ readThreadMessagesPageInWorker: io.page }))
vi.mock("../db", () => ({
  getDb: vi.fn(),
  saveToDisk: vi.fn(),
  flushStrict: vi.fn(),
  getThread: io.thread,
  getThreadCore: io.thread,
  getFeatureThreadSummaries: io.featureThreads,
  upsertThreadMessages: io.save
}))
vi.mock("../harness-board/managed-run-store", () => ({ managedRunStore: { getRun: io.snapshot, getLatestRun: io.latestRun, findRunningRun: io.running } }))
vi.mock("../agent/pending-notification-scheduler", () => ({ pendingNotificationScheduler: { suppressAfterStop: io.suppress } }))
vi.mock("../agent/thread-run-lease", () => ({ getLocalThreadRunLease: io.lease }))
vi.mock("../harness-board/managed-run-scheduler", () => ({ managedRunScheduler: { get: io.schedule } }))
vi.mock("../harness-board/service", () => ({
  readHarnessFeatureMetadata: (m: { harnessFeature: unknown }) => m.harnessFeature,
  resolveHarnessFeatureCurrentStage: async () => ({ name: "设计", status: "in_progress" }),
  inspectHarnessManagedFeatureStatus: async () => ({ featureStatus: "in_progress" })
}))
vi.mock("../harness-board/human-gate-service", () => ({
  hasPendingHumanGateForThread: () => false
}))
vi.mock("../harness-board/notifications", () => ({
  harnessNotifications: { pending: io.notes, get: () => undefined }
}))
vi.mock("electron", () => ({
  BrowserWindow: { getAllWindows: () => [] },
  app: { getPath: () => tmpdir() }
}))
vi.mock("../app-attention-events", () => ({ emitAppAttention: vi.fn() }))
vi.mock("../services/notification-channels", () => ({ publishNotificationLifecycle: vi.fn() }))
vi.mock("../services/notification-read-model", () => ({
  invalidateNotificationProjection: vi.fn()
}))
vi.mock("../services/app-notifications", () => {
  const notes = new Map<string, AppNotification>()
  return {
    appNotificationStore: {
      insert: (note: AppNotification) => notes.set(note.notificationId, note),
      get: (id: string) => notes.get(id),
      updatePending: (note: AppNotification) => notes.set(note.notificationId, note)
    }
  }
})
vi.mock("../services/user-input", async (original) => ({
  ...(await original<typeof import("../services/user-input")>()),
  summarizePendingUserInputForRuntimeThread: io.pending
}))
vi.mock("../agent/runtime", () => ({ hasPendingApprovalForRuntimeThread: io.approval }))
vi.mock("../agent/agent-run-service", async (original) => ({
  ...(await original<typeof import("../agent/agent-run-service")>()),
  startAgentRun: io.start,
  cancelActiveAgentRun: io.cancel,
  inspectAgentRunControls: io.controls,
  steerAgentRun: io.steer,
  hasActiveTopLevelAgentRun: io.active
}))
vi.mock("../agent/workflow/run-manager", () => ({
  workflowRunManager: { isBusyForThreadAsync: io.workflowBusy, isActive: io.workflowActive }
}))
vi.mock("../agent/coordinator-worker-manager", () => ({
  coordinatorWorkerManager: {
    hasRunningWorkersForThread: io.workersRunning,
    hasTerminalWorkerAwaitingNotificationForThread: io.workerResultPending,
    hasAutoRunnableNotifications: io.teamNotifications
  }
}))
vi.mock("../services/im/remote-access-service", () => ({
  imRemoteAccessService: { getThreadGrant: io.grant }
}))
vi.mock("../agent/renderer-stream-mirror", () => ({ notifyRemoteThreadChanged: vi.fn() }))
vi.mock("../app-data-root", async (original) => ({
  ...(await original<typeof import("../app-data-root")>()),
  getCmbCoworkAgentDataRoot: io.dataRoot
}))
vi.mock("../services/im/feature-binding-service", () => ({
  imFeatureBindingService: { validateFeature: io.validate, featureAccess: io.access, listRemoteFeatures: async () => [{ slug: "report", title: "授权报表" }] },
  desktopFeatureCatalog: { validateFeature: io.validate, featureAccess: io.access, listRemoteFeatures: async () => [{ slug: "report", title: "授权报表" }] }
}))
vi.mock("../harness-board/auto-mode-controller", () => ({
  startManagedRun: io.startManaged, stopManagedRun: io.stopManaged,
  withIdleManagedFeature: (_p: string, _s: string, run: () => unknown) => run()
}))
vi.mock("../services/thread-service", () => ({ createThreadService: io.create }))
vi.mock("./feature-window", () => ({ featureDelivery: () => ({}) }))
vi.mock("../harness-board/auto-mode-action-executor", () => ({
  prepareManagedAgentRun: (
    threadId: string,
    m: { modelMessage: string; userMessageId: string }
  ) => ({ request: { threadId, message: m.modelMessage, userMessageId: m.userMessageId } }),
  startPreparedManagedAgentRun: async (
    p: { request: Parameters<typeof startFeatureTurn>[1] },
    _: unknown,
    op: string
  ) => startFeatureTurn(op, p.request, {} as AgentRunDelivery)
}))

const feature = { projectId: "project", slug: "report", title: "授权报表", projectName: "市场" }
let incoming: BotTask
let owner: FeatureOwner
const groupSource = {
  transport: "im" as const, audienceKey: "im:group-a", bindingId: "group-a", grantVersion: 1, eventId: "event-a"
}
const featureDetail = (host: LocalBotHost, work?: FeatureOwner) =>
  readFeatureSnapshotFull(host, feature.projectId, feature.slug, work?.workId)
let root: string, db: NativeSqliteAdapter, store: BotStore, host: LocalBotHost
let resolveTurn: () => void = () => {},
  context: AgentRunExecutionContext,
  disconnect: () => void
const notice = vi.fn(),
  files = vi.fn()
const rows = new Map<
  string,
  { thread_id: string; title: string; created_at: number; metadata: string; status?: string }
>()
function child(id: string, runId?: string) {
  rows.set(id, {
    thread_id: id,
    title: id,
    created_at: 1,
    metadata: JSON.stringify({
      workspacePath: root,
      harnessFeature: { ...feature, runId },
      cmb_thread_incarnation: "created-" + id
    })
  })
}
beforeEach(() => {
  vi.resetAllMocks()
  root = mkdtempSync(join(tmpdir(), "bot-feature-"))
  db = new NativeSqliteAdapter(new DatabaseSync(":memory:"))
  store = new BotStore(db)
  rows.clear()
  const bot = store.create({ name: "项目助手", instructions: "", modelRef: null, color: "#168bea" })
  store.setProjectConfig(feature.projectId, bot.id)
  const config = store.ensureProjectMainThread(feature.projectId, () => {})
  const work = store.insertBoardDraft({ projectId: feature.projectId, featureSlug: feature.slug,
    requestKey: "feature", title: feature.title, goal: "核对导出字段" })
  store.transitionBoardStatusWithCas(work.id, work.boardEpoch, "todo", "in_progress")
  owner = store.features.owner(workFeatureOwnerId(work.id))
  incoming = { id: "job", botId: bot.id, threadId: work.threadId, workId: work.id, spaceId: config.spaceId,
    createdAt: 100, mockSource: groupSource, origin: { kind: "work", sourceTaskId: "original-request" } } as BotTask
  child(work.threadId)
  rows.get(work.threadId)!.metadata = JSON.stringify({ botId: bot.id, botWorkId: work.id })
  host = {
    featureStore: store.features,
    getImNotificationSettings: store.getImNotificationSettings.bind(store),
    featureStages: new Map(),
    activeFeatureWork: store.activeFeatureWork.bind(store),
    featureWork: (projectId: string, slug: string) => {
      const id = store.featureWorkId(projectId, slug)
      return id ? store.getBoardWork(id) : undefined
    },
    hasLinkedFeatureWork: (projectId: string, slug: string) => Boolean(store.featureWorkId(projectId, slug)),
    activeFeatureWorkMap: store.activeFeatureWorkMap.bind(store),
    workFeatureOwner: store.workFeatureOwner.bind(store),
    featureBoardChanged: vi.fn(),
    syncFeatureProgress: vi.fn(),
    assertProjectReadable: LocalBotHost.prototype.assertProjectReadable,
    assertProjectWritable: LocalBotHost.prototype.assertProjectWritable,
    projectChoices: (scope: { audience: string }) => scope.audience === "desktop" ? undefined : [feature.projectId],
    getProjectConfig: store.getProjectConfig.bind(store),
    featureTurns: new BotFeatureTurns(),
    featureChanged: vi.fn(),
    getBot: store.getBot.bind(store),
    getWork: store.getWork.bind(store),
    featureTask: () => incoming,
    featureToolTask: () => incoming,
    spaceImTargets: () => {
      const route = host.imGateway.binding("group-a")
      return route ? [route] : []
    },
    imChannel: { validateSource: vi.fn(), featureNotice: notice, publishFiles: files },
    imGateway: {
      personalBinding: vi.fn(),
      binding: () => ({
        id: "group-a",
        realm: "test",
        principal: "owner",
        binding: { id: "binding-a", botId: bot.id, state: "active", version: 1, kind: "group", conversationKey: "conversation-a" }
      }),
      event: () => ({ payload: { event: { eventId: "event-a" }, route: { senderId: "sender" } } })
    }
  } as unknown as LocalBotHost
  io.controls.mockReturnValue({ canSteer: true, backgroundShell: false })
  io.notes.mockReturnValue([])
  io.host.mockReturnValue(host)
  io.dataRoot.mockReturnValue(root)
  io.thread.mockImplementation((id) => rows.get(id))
  io.featureThreads.mockImplementation((projectId, slug) =>
    [...rows.values()]
      .reverse()
      .filter((row) => {
        const feature = JSON.parse(row.metadata).harnessFeature
        return feature?.projectId === projectId && feature?.slug === slug
      })
      .map((row) => ({
        ...row,
        channelGrantState: io.grant(row.thread_id)?.state ?? null
      }))
  )
  io.access.mockResolvedValue({ valid: true, feature, project: { id: "project", name: "市场" } })
  io.validate.mockResolvedValue({
    valid: true,
    workspacePath: root,
    feature,
    project: { id: "project", name: "市场" }
  })
  io.create.mockImplementation(async () => {
    const id = "child-" + io.create.mock.calls.length
    child(id)
    return { thread_id: id }
  })
  io.active.mockImplementation((id) => !!host.featureTurns.operation(id))
  io.pending.mockReturnValue({ count: 0, questions: [] })
  io.workflowBusy.mockResolvedValue(false)
  io.start.mockImplementation(async (request, _delivery, ctx) => {
    context = ctx
    return {
      threadId: request.threadId,
      completion: new Promise<void>((r) => {
        resolveTurn = r
      })
    }
  })
  disconnect = botInteractionRoutes.setTransport(() => true)
})
afterEach(async () => {
  resolveTurn()
  await new Promise<void>((done) => setImmediate(done))
  disconnect()
  db.close()
  rmSync(root, { recursive: true, force: true })
})

// Board-only execution paths still support native ordinary sessions.
function nativeAction(input: { action: "session" | "continue"; requestKey: string; threadId?: string; message: string }) {
  return executeFeatureAction({
    ...input, host, taskId: "job", work: store.getBoardWork(owner.workId), scope: owner,
    task: host.featureToolTask("job"), catalog: desktopFeatureCatalog, authorize: () => host.featureToolTask("job")
  })
}

it("revalidates native Feature identity after asynchronous catalog access", async () => {
  let release!: () => void
  io.validate.mockImplementationOnce(async () => {
    await new Promise<void>(resolve => { release = resolve })
    return { valid: true, workspacePath: root, feature, project: { name: "市场" } }
  })
  const result = nativeAction({ action: "session", ...feature, requestKey: "deleted", message: "推进" })
  await vi.waitFor(() => expect(io.validate).toHaveBeenCalled())
  harnessProjectDeleted(feature.projectId)
  release()
  await expect(result).rejects.toThrow("已删除")
  expect(io.create).not.toHaveBeenCalled()
})

it.each(["event", "desktop"] as const)("creates one native project thread per %s instruction, routes its questions and attachments, and continues that thread", async (origin) => {
  const task = origin === "desktop"
    ? {
        ...incoming,
        mockSource: {
          transport: "im",
          audienceKey: groupSource.audienceKey,
          bindingId: "group-a",
          grantVersion: 1,
          desktopMessageId: "handoff-a"
        }
      }
    : incoming
  vi.spyOn(host, "featureTask").mockReturnValue(task as ReturnType<LocalBotHost["featureTask"]>)
  vi.spyOn(host, "featureToolTask").mockReturnValue(task as ReturnType<LocalBotHost["featureToolTask"]>)
  const command = {
    action: "session" as const,
    ...feature,
    requestKey: "open",
    message: "核对导出字段"
  }
  const result = await nativeAction(command)
  expect(result).toMatchObject({
    feature: { sessions: [{ threadId: "child-1", phase: "running" }] }
  })
  expect(io.start.mock.calls[0][0]).toMatchObject({ managedExecution: false })
  expect(context.remotePolicy?.sharedTaskContext).toBe(true)
  expect(context.allowDeferredUserInputRenderer).toBe(true)
  expect(await nativeAction(command)).toEqual(result)
  expect(io.create).toHaveBeenCalledTimes(1)
  await expect(
    nativeAction({ ...command, message: "another instruction" })
  ).rejects.toThrow("请求标识")
  io.pending.mockReturnValue({ count: 1, questions: ["请选择字段"] })
  expect((await featureDetail(host, owner)).sessions[0]).toMatchObject({
    phase: "question",
    questions: ["请选择字段"]
  })
  io.pending.mockReturnValue({ count: 0 })
  io.approval.mockReturnValue(true)
  expect((await featureDetail(host, owner)).sessions[0].phase).toBe("approval")
  io.approval.mockReturnValue(false)
  expect(botInteractionRoutes.get("child-1")).toMatchObject({
    realm: "test",
    conversationKey: "conversation-a",
    featureGate: { projectId: feature.projectId, slug: feature.slug },
    ...(origin === "event"
      ? { botEventId: "event-a", senderId: "sender" }
      : { botBindingRef: "binding:binding-a:1" })
  })
  if (origin === "desktop")
    expect(botInteractionRoutes.get("child-1")?.botEventId).toBeUndefined()
  store.setImNotification("featureReply", "group", true)
  const file = join(root, "prd.md")
  writeFileSync(file, "approved content")
  const tool = context.additionalTools!.find((t) => t.name === "bot_deliver_files")!
  await tool.invoke({ files: [file] })
  expect(files).toHaveBeenCalledTimes(1)
  const retained = files.mock.calls[0][2][0]
  writeFileSync(file, "rewritten content")
  expect(readFileSync(retained.filePath, "utf8")).toBe("approved content")
  expect(retained.filePath).toContain("mock-group-a")
  expect(io.save.mock.calls.at(-1)?.[0]).toBe(incoming.threadId)
  expect(io.save.mock.calls.at(-1)?.[1][1].name).toBe("bot_deliver_files")
  await context.onFinalAssistant?.({ messageId: "answer", finalText: "字段已核对" })
  context.onRunTerminated?.({ outcome: "success", code: "normal" })
  resolveTurn()
  await vi.waitFor(() => expect(notice).toHaveBeenCalledTimes(1))
  expect(notice.mock.calls[0][0]).toBe(task)
  expect(notice.mock.calls[0][2]).toContain("字段已核对")
  expect(botInteractionRoutes.get("child-1")).toBeNull()
  expect((await featureDetail(host, owner)).sessions[0].phase).toBe("idle")
  await nativeAction({
    action: "continue",
    ...feature,
    requestKey: "resume",
    threadId: "child-1",
    message: "补上日期"
  })
  expect(io.create).toHaveBeenCalledTimes(1)
  expect(io.start).toHaveBeenCalledTimes(2)
  context.onRunTerminated?.({
    outcome: "error",
    code: "provider_error",
    message: "upstream request failed",
    error: Object.assign(new Error("upstream request failed"), { status: 429 }),
    errorDetail: { status: 429, statusLabel: "请求速率限制", reason: "模型请求速率超限" }
  })
  resolveTurn()
  await vi.waitFor(() => expect(notice).toHaveBeenCalledTimes(2))
  expect(notice.mock.calls[1][0]).toBe(task)
  expect(notice.mock.calls[1][2]).toContain("429 请求速率限制")
  expect(notice.mock.calls[1][2]).toContain("错误原因：模型请求速率超限")
})

it.each([true, false])("shares project history with group and project child, writable=%s", async main => {
  incoming = main ? { ...incoming, workId: undefined } : { ...incoming, mockSource: undefined,
    origin: { kind: "work", sourceTaskId: "project-group-request", projectGroupRequest: true } }
  child("native")
  io.grant.mockReturnValue({ state: "active" })
  io.page.mockReturnValue({ messages: [{ role: "user", content: "验收范围" }] })
  expect(await runBotFeatureCommand(host, "job", { action: "read", slug: feature.slug, threadId: "native" }))
    .toEqual({ threadId: "native", messages: [{ role: "user", text: "验收范围" }], nextCursor: null })
  expect(io.featureThreads).not.toHaveBeenCalled()
  expect(io.workflowBusy).not.toHaveBeenCalled()
  expect(await runBotFeatureCommand(host, "job", { action: "read", slug: feature.slug }))
    .toMatchObject({ stage: { name: "设计" }, sessions: [{ threadId: "native", workspaceName: root.split(/[\\/]/).pop(), status: "idle" }],
      management: { status: "none" }, availableActions: main ? ["start", "schedule"] : [] })
  io.access.mockResolvedValueOnce({ valid: false, message: "远程访问已关闭" })
  await expect(runBotFeatureCommand(host, "job", { action: "read", ...feature })).rejects.toThrow("远程访问已关闭")
  expect(io.page).toHaveBeenCalledTimes(1)
})

it("reads only the selected session, skips tool pages and binds cursors to the thread", async () => {
  projectMain()
  child("one")
  child("two")
  const read = (threadId: string, cursor?: string) =>
    runBotFeatureCommand(host, "job", { action: "read", ...feature, threadId, cursor })
  io.page.mockResolvedValueOnce({
    messages: [{ role: "assistant", content: "<think>private</think>最近" }],
    hasMore: true, beforeOrdinal: 10, beforeMessageId: "ten"
  })
  for (const n of [9, 8, 7]) io.page.mockResolvedValueOnce({
    messages: [{ role: "tool", content: "raw" }], hasMore: true, beforeOrdinal: n, beforeMessageId: String(n)
  })
  const first = await read("one")
  expect(first).toEqual({ threadId: "one", messages: [{ role: "assistant", text: "最近" }], nextCursor: expect.any(String) })
  if (!("nextCursor" in first) || !first.nextCursor) throw new Error("缺少历史分页")
  expect(io.page).toHaveBeenCalledTimes(4)
  await expect(read("two", first.nextCursor)).rejects.toThrow("分页")
  io.page.mockResolvedValueOnce({ messages: [{ role: "user", content: "字".repeat(2100) }] })
  expect(await read("one", first.nextCursor)).toEqual({
    threadId: "one", messages: [{ role: "user", text: "字".repeat(2000), truncated: true }], nextCursor: null
  })
  expect(io.page).toHaveBeenLastCalledWith("one", expect.objectContaining({ beforeOrdinal: 7, beforeMessageId: "7" }))
  expect(io.featureThreads).not.toHaveBeenCalled()
  io.page.mockImplementationOnce(() => {
    rows.delete("one")
    return { messages: [{ role: "user", content: "不可见" }] }
  })
  await expect(read("one")).rejects.toThrow("删除")
})

it("identifies the last managed session without turning interrupted or failed sessions into live work", async () => {
  projectMain()
  child("previous", "stopped")
  child("other")
  rows.get("previous")!.status = "interrupted"
  rows.get("other")!.status = "error"
  io.latestRun.mockReturnValue({ runId: "stopped", status: "cancelled", currentSession: { threadId: "previous" } })
  expect(await runBotFeatureCommand(host, "job", { action: "read", ...feature })).toMatchObject({
    management: { status: "cancelled", threadId: "previous" }, availableActions: ["start", "schedule"],
    sessions: [
      { threadId: "other", status: "failed", availableActions: ["start", "schedule"] },
      { threadId: "previous", status: "interrupted", availableActions: ["start", "schedule"] }
    ]
  })
  expect(io.page).not.toHaveBeenCalled()
  incoming = { ...incoming, mockSource: undefined, spaceId: undefined }
  io.grant.mockImplementation(id => id === "previous" ? { state: "active" } : null)
  const privateRead = await runBotFeatureCommand(host, "job", { action: "read", ...feature })
  expect(JSON.stringify(privateRead)).not.toContain("previous")
})

it("restricts updates to the project main conversation and rechecks writing rights", async () => {
  const command = { action: "start" as const, ...feature, requestKey: "start" }
  await expect(runBotFeatureCommand(host, "job", command)).rejects.toThrow("项目的主对话")
  incoming = { ...incoming, workId: undefined }
  await expect(runBotFeatureCommand(host, "job", { ...command, projectId: "other" })).rejects.toThrow("无权查看")
  vi.spyOn(host, "assertProjectWritable").mockImplementation(() => { throw new Error("无权操作项目") })
  await expect(runBotFeatureCommand(host, "job", command)).rejects.toThrow("无权操作项目")
  expect(store.features.unfinished()).toEqual([])
})

it("returns the accepted start without a second detail read and replays the same key", async () => {
  incoming = { ...incoming, workId: undefined }
  const run = { runId: "managed", projectId: feature.projectId, featureId: feature.slug,
    status: "running", currentSession: { threadId: "created" } }
  io.startManaged.mockImplementation(async (_request, hooks) => {
    hooks.authorize()
    hooks.created(run)
    io.running.mockReturnValue({ snapshot: run })
    return run
  })
  const command = { action: "start" as const, ...feature, requestKey: "manage" }
  const result = await runBotFeatureCommand(host, "job", command)
  expect(result).toMatchObject({ action: "start", accepted: true, sessionMode: "new", threadId: "created" })
  expect(result).not.toHaveProperty("runId")
  run.currentSession.threadId = "later-stage"
  expect(await runBotFeatureCommand(host, "job", command)).toEqual(result)
  expect(io.startManaged).toHaveBeenCalledTimes(1)
  await expect(runBotFeatureCommand(host, "job", { ...command, message: "不同要求" })).rejects.toThrow("请求标识")
})

it("discovers native sessions without a follow and reserves a session when the linked task continues it", async () => {
  incoming = { ...incoming, mockSource: undefined, spaceId: undefined, workId: undefined }
  child("prior-review")
  child("new-review")
  child("foreign-managed", "another-run")
  child("remote-grant")
  child("revoked-grant")
  child("remote-origin")
  const remote = rows.get("remote-origin")!
  remote.metadata = JSON.stringify({ ...JSON.parse(remote.metadata), remoteThread: true })
  const grants: Record<string, string> = { "remote-grant": "suspended", "revoked-grant": "revoked" }
  io.grant.mockImplementation((id: string) => (grants[id] ? { state: grants[id] } : null))
  child("another-feature")
  rows.get("another-feature")!.metadata = JSON.stringify({
    harnessFeature: { projectId: "unrelated", slug: feature.slug },
    workspacePath: root
  })
  io.page.mockReturnValue({ messages: [{ role: "user", content: "验收范围" }] })
  const read = (threadId: string) =>
    runBotFeatureCommand(host, "job", { action: "read", ...feature, threadId })
  for (const threadId of ["prior-review", "new-review"]) {
    expect(await read(threadId)).toMatchObject({ threadId, messages: [{ text: "验收范围" }] })
    expect((await featureDetail(host)).sessions.map((s) => s.threadId)).toContain(
      threadId
    )
  }
  for (const threadId of [
    "another-feature",
    "remote-grant",
    "revoked-grant",
    "remote-origin",
    incoming.threadId
  ])
    await expect(read(threadId)).rejects.toThrow()
  expect(io.page).toHaveBeenCalledTimes(2)
  incoming = { ...incoming, spaceId: owner.spaceId, workId: owner.workId }
  const resume = {
    action: "continue" as const,
    ...feature,
    threadId: "prior-review",
    message: "补充验收标准"
  }
  io.active.mockReturnValueOnce(true)
  await expect(
    nativeAction({ ...resume, requestKey: "busy" })
  ).rejects.toThrow("仍在运行")
  io.workflowBusy.mockResolvedValueOnce(true)
  await expect(
    nativeAction({ ...resume, requestKey: "workflow-busy" })
  ).rejects.toThrow("等待后台任务")
  io.validate
    .mockResolvedValueOnce({ valid: true, workspacePath: root, feature, project: { name: "市场" } })
    .mockResolvedValueOnce({ valid: false, message: "工作区已失效" })
  await expect(
    nativeAction({ ...resume, requestKey: "workspace-changed" })
  ).rejects.toThrow("工作区已失效")
  expect(host.featureStore.sessions(owner.id)).toEqual([])
  await nativeAction({ ...resume, requestKey: "continue" })
  expect(io.start.mock.calls[0][0].threadId).toBe("prior-review")
  expect((await featureDetail(host)).sessions.map((s) => s.threadId)).toEqual([
    "foreign-managed", "new-review"
  ])
  context.onRunTerminated?.({ outcome: "success", code: "normal" })
  resolveTurn()
  await vi.waitFor(() => expect(host.featureTurns.activity(owner.id)).toBeUndefined())
  host.featureStore.deleteWorkFeatureData(owner.workId)
  expect((await featureDetail(host)).sessions.map((s) => s.threadId)).toEqual([
    "foreign-managed", "new-review", "prior-review"
  ])
})

it.each([
  ["workersRunning", "Team 子代理执行中"],
  ["workflowActive", "Workflow 子任务执行中"],
  ["workerResultPending", "Team 子任务结果待汇总"],
  ["teamNotifications", "Team 子任务结果待汇总"],
  ["workflowBusy", "Workflow 结果待汇总"]
] as const)("reads detached %s activity through the Bot Feature tool", async (source, activity) => {
  incoming = { ...incoming, mockSource: undefined }
  child("background")
  rows.get("background")!.status = "interrupted"
  // The parent turn and its lease have ended. Execution and result delivery still belong to it.
  io[source].mockReturnValue(true)
  const read = () => runBotFeatureCommand(host, "job", { action: "read", ...feature })
  expect(await read()).toMatchObject({
    sessions: [{ threadId: "background", status: "running", activity }]
  })
  expect(io[source]).toHaveBeenCalledWith(
    "background",
    ...(source === "workflowBusy" ? [root, true] : [])
  )
  // Delivered results and historical runs must not keep the session busy forever.
  io[source].mockReturnValue(false)
  rows.get("background")!.status = "idle"
  expect(await read()).toMatchObject({ sessions: [{ status: "idle" }] })
  expect(io.page).not.toHaveBeenCalled()
})

it("keeps pending answers and approvals ahead of detached execution", async () => {
  child("background")
  io.workersRunning.mockReturnValue(true)
  io.pending.mockReturnValue({ count: 1, questions: ["请选择方案"] })
  expect(await featureDetail(host, owner)).toMatchObject({
    attentions: [{ kind: "question", threadId: "background" }],
    sessions: [{ phase: "question", questions: ["请选择方案"] }]
  })
  io.pending.mockReturnValue({ count: 0 })
  io.approval.mockReturnValue(true)
  expect(await featureDetail(host, owner)).toMatchObject({
    attentions: [{ kind: "approval", threadId: "background" }],
    sessions: [{ phase: "approval" }]
  })
})

it("rechecks live waits and ownership after asynchronous Workflow inspection", async () => {
  child("background")
  addFeatureSession(host, owner, "background")
  io.workflowBusy.mockImplementationOnce(async () => {
    io.pending.mockReturnValue({ count: 1, questions: ["确认结果？"] })
    return false
  })
  expect(await featureDetail(host, owner)).toMatchObject({ sessions: [{ phase: "question" }] })
  io.workflowBusy.mockImplementationOnce(async () => {
    io.grant.mockReturnValue({ state: "active" })
    return true
  })
  expect(await featureDetail(host, owner)).toMatchObject({
    sessions: [{ title: "会话不可用", phase: "unavailable" }]
  })
})

it("does not report an unreadable Workflow status as idle or stopped", async () => {
  child("background")
  rows.get("background")!.status = "interrupted"
  io.workflowBusy.mockRejectedValue(new Error("unreadable run index"))
  expect(await featureDetail(host, owner)).toMatchObject({
    sessions: [{ phase: "unknown" }]
  })
})

it("bounds status discovery, omits other owners, and never loads transcripts", async () => {
  for (let i = 0; i < 13; i++) child(`history-${i}`)
  child("another-group")
  const other = rows.get("another-group")!
  other.metadata = JSON.stringify({ ...JSON.parse(other.metadata), botFeatureFollowId: "work:another" })
  let inFlight = 0,
    peak = 0
  io.workflowBusy.mockImplementation(async () => {
    peak = Math.max(peak, ++inFlight)
    await new Promise<void>((done) => setImmediate(done))
    inFlight--
    return false
  })
  const detail = await featureDetail(host, owner)
  expect(detail.sessions).toHaveLength(13)
  expect(detail.sessions.every((s) => s.phase === "idle")).toBe(true)
  expect(io.workflowBusy).toHaveBeenCalledTimes(13)
  expect(io.workflowBusy.mock.calls.every(([id]) => id.startsWith("history-"))).toBe(true)
  expect(peak).toBe(4)
  expect(io.featureThreads).toHaveBeenCalledTimes(3)
  expect(io.page).not.toHaveBeenCalled()
})

it("revalidates the originating group after asynchronous status reads", async () => {
  child("background")
  io.workflowBusy.mockImplementationOnce(async () => {
    host.featureToolTask = () => {
      throw new Error("群绑定已撤销")
    }
    return true
  })
  await expect(
    runBotFeatureCommand(host, "job", { action: "read", ...feature })
  ).rejects.toThrow("群绑定已撤销")
})

it.each(["background__worker__1", "background__wf_run_a0"])(
  "recognizes a real %s question after the parent turn has ended",
  async (runtimeId) => {
      child("background")
    rows.get("background")!.status = "interrupted"
    const service =
      await vi.importActual<typeof import("../services/user-input")>("../services/user-input")
    io.pending.mockImplementation(service.summarizePendingUserInputForRuntimeThread)
    const controller = new AbortController()
    const answer = requestUserInput({
      threadId: runtimeId,
      allowDeferredRenderer: true,
      abortSignal: controller.signal,
      questions: [{ id: "scope", header: "范围", question: "要包含哪些数据？", options: [] }]
    })
    try {
      expect(await featureDetail(host, owner)).toMatchObject({
        attentions: [{ kind: "question", threadId: "background" }],
        sessions: [{ phase: "question", questions: ["要包含哪些数据？"] }]
      })
    } finally {
      controller.abort()
      await expect(answer).rejects.toThrow("cancelled")
    }
    expect((await featureDetail(host, owner)).sessions[0].phase).toBe("interrupted")
  }
)

it("tracks new stage sessions under one owned managed run, distinguishes stopping progression from interrupting an owned turn", async () => {
  const op = host.featureStore.begin(owner, "job", "start", "manage", []).receipt
  host.featureStore.active(op.id, undefined, "run")
  const identity = { projectId: feature.projectId, featureId: feature.slug, runId: "run" }
  for (const nodeId of ["design", "build"]) {
    child(nodeId, "run")
    bindManagedFeatureSession({ ...identity, nodeId }, nodeId, op.id)
  }
  const run = {
    ...identity,
    botOperationId: op.id,
    status: "running",
    decisionBaseline: { nodeId: "build" },
    currentSession: { threadId: "build" }
  }
  io.snapshot.mockImplementation(() => ({ snapshot: run }))
  io.latestRun.mockReturnValue(run)
  expect(await featureDetail(host, owner)).toMatchObject({
    managedRun: { nodeId: "build", currentThreadId: "build" },
    sessions: [{ threadId: "build" }, { threadId: "design" }]
  })
  expect((await featureDetail(host)).sessions).toEqual([])
  await startFeatureTurn(
    op.id,
    { threadId: "build", message: "推进", userMessageId: "stage-two" },
    {} as AgentRunDelivery
  )
  expect(context).toMatchObject({ source: "desktop", botTrace: { botId: incoming.botId, botTaskId: incoming.id, botChannel: "zhaohu_group" } })
  const stopped = { ...run, status: "cancelled" } as Parameters<typeof publishFeatureRun>[0]
  publishFeatureRun(stopped)
  publishFeatureRun(stopped)
  expect(notice).toHaveBeenCalledTimes(1)
  expect(context.signal?.aborted).toBe(false)
  expect(host.featureTurns.interrupt("work:another", "build")).toBe(false)
  expect(host.featureTurns.interrupt(owner.id, "build")).toBe(true)
  expect(context.signal?.aborted).toBe(true)
  context.onRunCancelled?.()
  resolveTurn()
  await vi.waitFor(() => expect(host.featureTurns.operation("build")).toBeUndefined())
  expect(host.featureTurns.interrupt(owner.id, "build")).toBe(false)
  expect(notice).toHaveBeenCalledTimes(1)
})

it.each(["cancelled", "failed", "completed"] as const)("托管状态按渠道去重（%s）", (status) => {
  projectMain()
  const group = host.imGateway.binding("group-a")!
  const dm = { ...group, id: "dm-a", binding: { ...group.binding, kind: "dm" as const } }
  vi.spyOn(host, "spaceImTargets").mockReturnValue([group, dm])
  const push = vi.fn()
  host.imChannel.featureSpaceNotice = push
  if (status !== "completed") store.setImNotification("featureProgress", "group", false)
  const op = store.features.begin(owner, boardFeatureTaskId("start"), "start", "manage", []).receipt
  store.features.active(op.id, undefined, "run")
  publishFeatureRun({
    projectId: feature.projectId,
    featureId: feature.slug,
    runId: "run",
    botOperationId: op.id,
    status
  } as Parameters<typeof publishFeatureRun>[0])
  expect(push.mock.calls.map((call) => call[1])).toEqual(status === "completed" ? [] : ["dm-a"])
  expect(io.save).toHaveBeenCalledTimes(1)
})

it("omits the duplicate cancellation notice only for the conversation handling the stop", () => {
  projectMain()
  const op = store.features.begin(owner, "job", "start", "manage", []).receipt
  store.features.active(op.id, undefined, "run")
  const run = { projectId: feature.projectId, featureId: feature.slug, runId: "run",
    botOperationId: op.id, status: "cancelled" } as Parameters<typeof publishFeatureRun>[0]
  publishFeatureRun(run, { threadId: incoming.threadId, bindingId: groupSource.bindingId })
  expect(store.features.receipt(op.id).terminalPhase).toBe("stopped")
  expect(io.save).not.toHaveBeenCalled()
  expect(notice).not.toHaveBeenCalled()
})

it("rejects a revoked origin before recording a user message or starting the project stream", async () => {
  child("project-chat")
  addFeatureSession(host, owner, "project-chat")
  const op = host.featureStore.begin(owner, "job", "later", "session", []).receipt
  host.featureStore.active(op.id, "project-chat")
  io.validate.mockImplementationOnce(async () => {
    vi.mocked(host.imChannel.validateSource).mockImplementation(() => {
      throw new Error("已解绑")
    })
    return { valid: true }
  })
  const startStream = vi.fn()
  await expect(
    startFeatureTurn(
      op.id,
      { threadId: "project-chat", message: "继续", userMessageId: "late" },
      {} as AgentRunDelivery,
      undefined,
      startStream
    )
  ).rejects.toThrow("已解绑")
  expect(startStream).not.toHaveBeenCalled()
  expect(io.start).not.toHaveBeenCalled()
  expect(botInteractionRoutes.get("project-chat")).toBeNull()
})

it("recovers interrupted submissions without replay and fails closed after the original group revokes access", () => {
  child("project-chat")
  addFeatureSession(host, owner, "project-chat")
  const op = host.featureStore.begin(owner, "job", "new", "session", []).receipt
  host.featureStore.active(op.id, "project-chat")
  recoverFeatureOperations(host, host.featureStore.unfinished())
  expect(notice).toHaveBeenCalledTimes(1)
  expect(host.featureStore.receipt(op.id).state).toBe("failed")
  expect(io.start).not.toHaveBeenCalled()
  const next = host.featureStore.begin(owner, "job", "again", "continue", []).receipt
  host.featureStore.active(next.id, "project-chat")
  vi.mocked(host.imChannel.validateSource).mockImplementation(() => {
    throw new Error("已解绑")
  })
  recoverFeatureOperations(host, host.featureStore.unfinished())
  expect(notice).toHaveBeenCalledTimes(1)
  expect(host.featureStore.receipt(next.id).error).toBe("已解绑")
})

it.each([true, false])(
  "resumes the originating project runtime after a real group question, card accepted=%s",
  async (accepted) => {
    const { ImRemoteUserInputService, imRemoteUserInputService } =
      await import("../services/im/remote-user-input-service")
    imRemoteUserInputService.dispose()
    const publish = vi.fn(async () => (accepted ? { interactionId: "card-a" } : null))
    const enqueue = vi.fn(async () => [])
    const service = new ImRemoteUserInputService({
      conversations: { getReplyMode: () => "card" } as never,
      getSettings: () => ({ enabled: true }) as never,
      cards: {
        publish,
        interactions: { findByRequestRef: () => null },
        resolveDetached() {}
      } as never,
      events: { enqueueProactiveReplies: enqueue } as never,
      createCode: () => "AABB01"
    })
      try {
      await nativeAction({
        action: "session",
        ...feature,
        requestKey: "ask",
        message: "核对导出范围"
      })
      store.setImNotification("featureReply", "group", true)
      const runtimeId = accepted ? "child-1" : "child-1__worker"
      const wait = requestUserInput({
        threadId: runtimeId,
        allowDeferredRenderer: context.allowDeferredUserInputRenderer,
        abortSignal: context.signal,
        questions: [
          {
            id: "scope",
            header: "导出范围",
            question: "报表需要包含哪些记录？",
            options: [
              { label: "仅有效记录", description: "排除已失效记录" },
              { label: "全部记录", description: "包括历史记录" }
            ]
          }
        ]
      })
      await vi.waitFor(() =>
        expect(publish).toHaveBeenCalledWith(
          expect.objectContaining({
            threadId: "child-1",
            kind: "user_input",
            botEventId: "event-a",
            conversationKey: "conversation-a"
          })
        )
      )
      expect(host.featureTurns.activity(owner.id)).toEqual({
        phase: "question",
        threadId: "child-1"
      })
      expect(await featureDetail(host, owner)).toMatchObject({
        attentions: [{ kind: "question", threadId: "child-1" }],
        sessions: [{ phase: "question" }]
      })
      const id = getPendingUserInputForThread(runtimeId)!.requestId
      const submit = (conversationKey: string) =>
        accepted
          ? service.resolveCardAnswers({
              principalId: "owner",
              conversationKey,
              requestId: id,
              feedback: [{ key: "q0", value: "0" }]
            })
          : service.resolveAnswer({
              principalId: "owner",
              conversationKey,
              botSenderId: "other-group-member",
              argument: "AABB01 1"
            })
      expect(await submit("conversation-b")).toContain("不属于")
      expect(getPendingUserInputForThread(runtimeId)?.requestId).toBe(id)
      if (!accepted) await vi.waitFor(() => expect(enqueue).toHaveBeenCalledTimes(1))
      expect(await submit("conversation-a")).toContain("任务将继续")
      expect((await wait).answers.scope).toMatchObject({ type: "option", label: "仅有效记录" })
      expect(host.featureTurns.activity(owner.id)?.phase).toBe("running")
      expect(await submit("conversation-a")).not.toContain("任务将继续")
      expect(notice).not.toHaveBeenCalled()
      await context.onFinalAssistant?.({ messageId: "done", finalText: "按有效记录继续生成报表。" })
      context.onRunTerminated?.({ outcome: "success", code: "normal" })
      resolveTurn()
      await vi.waitFor(() =>
        expect(notice).toHaveBeenCalledWith(
          incoming,
          expect.any(String),
          expect.stringContaining("按有效记录")
        )
      )
      expect(host.featureTurns.activity(owner.id)).toBeUndefined()
    } finally {
      service.dispose()
    }
  }
)

it.each(["group", "dm"] as const)("撤销 %s 渠道只关闭旧卡，App 仍能回答并继续托管", async kind => {
  const { ImRemoteUserInputService, imRemoteUserInputService } = await import("../services/im/remote-user-input-service")
  imRemoteUserInputService.dispose()
  const original = host.imGateway.binding("group-a")!
  original.binding.kind = kind
  const targets = vi.spyOn(host, "spaceImTargets").mockReturnValue([original])
  if (kind === "dm") incoming = { ...incoming, mockSource: undefined }
  const publish = vi.fn(async () => ({ interactionId: "card-a" }))
  const resolveDetached = vi.fn()
  const service = new ImRemoteUserInputService({
    conversations: { getReplyMode: () => "card" } as never,
    getSettings: () => ({ enabled: true }) as never,
    cards: {
      publish, resolveDetached,
      interactions: { findByRequestRef: () => ({ interactionId: "card-a", targetLabel: feature.title }) }
    } as never
  })
  try {
    const op = host.featureStore.begin(owner, "job", "manage", "manage", []).receipt
    host.featureStore.active(op.id, undefined, "run")
    const bindStage = (nodeId: string) => {
      child(nodeId, "run")
      bindManagedFeatureSession({ projectId: feature.projectId, featureId: feature.slug, runId: "run", nodeId }, nodeId, op.id)
    }
    bindStage("design")
    await startFeatureTurn(op.id, { threadId: "design", message: "开始", userMessageId: "start" }, {} as AgentRunDelivery)
    const answer = requestUserInput({
      threadId: "design", abortSignal: context.signal, allowDeferredRenderer: context.allowDeferredUserInputRenderer,
      questions: [{ id: "scope", header: "范围", question: "导出哪些记录？", options: [] }]
    })
    await vi.waitFor(() => expect(publish).toHaveBeenCalledTimes(1))
    const requestId = getPendingUserInputForThread("design")!.requestId
    targets.mockReturnValue(kind === "group" ? [{
      ...original, id: "group-b", binding: { ...original.binding, id: "binding-b", conversationKey: "conversation-b" }
    }] : [])
    vi.mocked(host.imChannel.validateSource).mockImplementation(() => { throw new Error("已解绑") })
    botInteractionRoutes.invalidateBinding(original.id, kind === "dm" ? incoming.spaceId! : undefined)
    expect(context.signal?.aborted).toBe(false)
    expect(host.featureStore.receipt(op.id)).toMatchObject({ state: "active", runId: "run" })
    expect(resolveDetached).toHaveBeenCalledWith("card-a", expect.anything())
    expect(botInteractionRoutes.get("design")).toBeNull()
    expect(await service.resolveCardAnswers({
      requestId, principalId: "owner", conversationKey: "conversation-a", feedback: [{ key: "q0_other", value: "全部" }]
    })).not.toContain("任务将继续")
    expect(getPendingUserInputForThread("design")?.requestId).toBe(requestId)
    expect((await featureDetail(host, owner)).attentions).toContainEqual(expect.objectContaining({ kind: "question" }))
    expect(submitUserInputResponse({ requestId, answers: { scope: { type: "other", questionId: "scope", text: "全部" } } })).toBe(true)
    expect((await answer).answers.scope).toMatchObject({ text: "全部" })
    expect(host.featureTurns.phase("design")).toBe("running")
    expect(publish).toHaveBeenCalledTimes(1)
    if (kind === "group") {
      const next = requestUserInput({
        threadId: "design", abortSignal: context.signal, allowDeferredRenderer: context.allowDeferredUserInputRenderer,
        questions: [{ id: "format", header: "格式", question: "使用哪种格式？", options: [] }]
      })
      const nextId = getPendingUserInputForThread("design")!.requestId
      expect(nextId).not.toBe(requestId)
      await vi.waitFor(() => expect(publish).toHaveBeenCalledTimes(2))
      expect(publish).toHaveBeenLastCalledWith(expect.objectContaining({
        requestRef: nextId, conversationKey: "conversation-b", botBindingRef: "binding:binding-b:1", botEventId: undefined
      }))
      expect(submitUserInputResponse({ requestId: nextId, answers: { format: { type: "other", questionId: "format", text: "CSV" } } })).toBe(true)
      await next
    }
    context.onRunTerminated?.({ outcome: "success", code: "normal" })
    resolveTurn()
    await vi.waitFor(() => expect(host.featureTurns.phase("design")).toBeUndefined())
    expect(host.featureStore.receipt(op.id).state).toBe("active")
    bindStage("build")
    await startFeatureTurn(op.id, { threadId: "build", message: "继续", userMessageId: "next" }, {} as AgentRunDelivery)
    expect(context.allowDeferredUserInputRenderer).toBe(true)
    expect(context.signal?.aborted).toBe(false)
  } finally {
    service.dispose()
  }
})

it.each(["disconnect", "outbox", "revoke"])(
  "handles %s while publishing a project question without losing its audience",
  async (failure) => {
    const { ImRemoteUserInputService } = await import("../services/im/remote-user-input-service")
    let finishPublish!: (result: null) => void
    const warn = vi.fn()
    const publish = vi.fn(
      () =>
        new Promise<null>((done) => {
          finishPublish = done
        })
    )
    const enqueue = vi.fn(async () => {
      throw new Error("outbox unavailable")
    })
    const service = new ImRemoteUserInputService({
      getSettings: () => ({ enabled: true }) as never,
      cards: { publish, interactions: { findByRequestRef: () => null } } as never,
      events: { enqueueProactiveReplies: enqueue } as never,
      warn
    })
    const controller = new AbortController()
    try {
      await nativeAction({
        action: "session",
        ...feature,
        requestKey: "check-notice",
        message: "核对范围"
      })
      const waiting = requestUserInput({
        threadId: "child-1",
        allowDeferredRenderer: true,
        abortSignal: controller.signal,
        questions: [
          {
            id: "scope",
            header: "范围",
            question: "是否包含历史记录？",
            options: [
              { label: "包含", description: "包括历史记录" },
              { label: "跳过", description: "仅当前记录" }
            ]
          }
        ]
      }).catch(() => {})
      await vi.waitFor(() => expect(publish).toHaveBeenCalledTimes(1))
      if (failure === "disconnect") disconnect()
      if (failure === "revoke") vi.spyOn(host.imGateway, "binding").mockReturnValue(null)
      finishPublish(null)
      await new Promise<void>((resolve) => setImmediate(resolve))
      expect(getPendingUserInputForThread("child-1")).not.toBeNull()
      expect(enqueue).toHaveBeenCalledTimes(failure === "outbox" ? 1 : 0)
      expect(notice).toHaveBeenCalledTimes(failure === "revoke" ? 0 : 1)
      if (failure !== "revoke")
        expect(notice).toHaveBeenCalledWith(
          incoming,
          expect.any(String),
          expect.stringContaining("等你回答")
        )
      controller.abort()
      await waiting
    } finally {
      controller.abort()
      service.dispose()
    }
  }
)

it("discards an expired project decision after a restart while keeping its native run", () => {
  const op = host.featureStore.begin(owner, "job", "restart", "manage", {}).receipt
  host.featureStore.active(op.id, undefined, "restored-run")
  host.featureStore.setDecision(op, "expired-note", "stage", true)
  io.snapshot.mockReturnValue({
    snapshot: { runId: "restored-run", botOperationId: op.id, status: "running" }
  })
  recoverFeatureOperations(host, host.featureStore.unfinished())
  expect(host.featureStore.receipt(op.id).decisionId).toBeNull()
  expect(notice).not.toHaveBeenCalled()
})

it.each(["missed", "failed"] as const)("预约状态 %s 遵循特性进展设置", status => {
  const op = store.features.begin(owner, boardFeatureTaskId("schedule"), "schedule", "schedule", []).receipt
  store.features.finish(op.id)
  const schedule = { projectId: feature.projectId, featureId: feature.slug, botOperationId: op.id, status,
    scheduleId: "s", scheduledAt: "2026-12-21 09:00:00", workspacePath: root, failureReason: "请重新确认" }
  const push = vi.fn()
  host.imChannel.featureSpaceNotice = push
  publishFeatureScheduleFailure(schedule as Parameters<typeof publishFeatureScheduleFailure>[0])
  expect(push).toHaveBeenCalledTimes(1)
  expect(push.mock.calls[0][3]).toContain("请重新确认")
  store.setImNotification("featureProgress", "group", false)
  publishFeatureScheduleFailure(schedule as Parameters<typeof publishFeatureScheduleFailure>[0])
  expect(push).toHaveBeenCalledTimes(1)
})

it.each(["group", "dm"] as const)("从 %s 发起的项目待办按偏好选择一个渠道，已发送的卡片不随设置迁移", async origin => {
  if (origin === "dm") {
    incoming = {
      ...incoming,
      mockSource: {
        ...groupSource,
        bindingId: "dm-a",
        conversationId: "personal",
        messageId: "message-a",
        senderId: "owner",
        personal: true
      }
    }
  }
  const group = host.imGateway.binding("group-a")!
  const dm = { ...group, id: "dm-a", binding: { ...group.binding, id: "dm-a", kind: "dm" as const, conversationKey: "personal" } }
  const targets = vi.spyOn(host, "spaceImTargets").mockReturnValue([dm, group])
  const op = host.featureStore.begin(owner, "job", "managed", "manage", {}).receipt
  host.featureStore.active(op.id, undefined, "run")
  child("stage", "run")
  bindManagedFeatureSession({ projectId: "project", featureId: "report", runId: "run", nodeId: "prd" }, "stage", op.id)
  await startFeatureTurn(op.id, { threadId: "stage", message: "生成报表", userMessageId: "turn" }, {} as AgentRunDelivery)
  const first = botInteractionRoutes.forQuestion("stage")
  expect(first?.kind).toBe("group")
  if (origin === "dm") {
    expect(first?.botEventId).toBeUndefined()
    expect(first?.botBindingRef).toBe("binding:binding-a:1")
  }
  store.setImNotification("attention", "dm", true)
  const second = botInteractionRoutes.forQuestion("stage")
  expect(first?.isCurrent()).toBe(true)
  expect(second?.conversationKey).toBe("personal")
  if (origin === "group") expect(second?.botEventId).toBeUndefined()
  expect(second?.featureGate?.slug).toBe(feature.slug)
  const push = vi.fn()
  host.imChannel.featureSpaceNotice = push
  second?.onQuestionUndeliverable?.("question")
  if (origin === "group") {
    expect(notice).not.toHaveBeenCalled()
    expect(push).toHaveBeenCalledOnce()
    expect(push.mock.calls[0][1]).toBe("dm-a")
  } else {
    expect(notice).toHaveBeenCalledOnce()
    expect(push).not.toHaveBeenCalled()
  }
  const decision = notificationService.create({
    kind: "decision", type: "biz_retry", title: "重试", message: "请选择下一步",
    targets: ["app_view", "im"],
    payload: { projectId: "project", featureId: "report", sourceThreadId: "stage", runId: "run" }
  })
  const { botFeatureDecisionRoutes } = await import("../services/im/bot-interaction-route")
  const retry = () => botFeatureDecisionRoutes.get(decision.notificationId)
  expect(retry()?.conversationKey).toBe("personal")
  if (origin === "group") expect(retry()?.botEventId).toBeUndefined()
  store.setImNotification("attention", "group", true)
  expect(retry()?.conversationKey).toBe("personal")
  targets.mockReturnValue([dm])
  expect(botInteractionRoutes.forQuestion("stage")?.kind).toBe("dm")
  expect(first?.isCurrent()).toBe(false)
  targets.mockReturnValue([group])
  expect(second?.isCurrent()).toBe(false)
  expect(retry()).toBeNull()
  notificationService.finish(decision.notificationId, {
    status: "resolved", channel: "desktop", reasonCode: "confirmed", result: "继续"
  })
  context.onRunTerminated?.({ outcome: "success", code: "normal" })
  resolveTurn()
  await vi.waitFor(() => expect(host.featureTurns.activity(owner.id)).toBeUndefined())
})

it("未绑定 Bot 渠道时，问题、门禁和托管重试均不借用项目会话的招乎授权", async () => {
  projectMain()
  vi.spyOn(host, "spaceImTargets").mockReturnValue([])
  io.grant.mockReturnValue({ state: "active" })
  const op = host.featureStore.begin(owner, "job", "managed", "manage", {}).receipt
  host.featureStore.active(op.id, undefined, "run")
  child("stage", "run")
  bindManagedFeatureSession({ projectId: "project", featureId: "report", runId: "run", nodeId: "prd" }, "stage", op.id)
  await startFeatureTurn(op.id, { threadId: "stage", message: "生成报表", userMessageId: "turn" }, {} as AgentRunDelivery)
  expect(botInteractionRoutes.has("stage")).toBe(true)
  expect(botInteractionRoutes.get("stage")).toBeNull()
  expect(botInteractionRoutes.forQuestion("stage")).toBeNull()
  const decision = notificationService.create({
    kind: "decision", type: "biz_retry", title: "重试", message: "请选择下一步",
    targets: ["app_view", "im"],
    payload: { projectId: "project", featureId: "report", sourceThreadId: "stage", runId: "run" }
  })
  const { botFeatureDecisionRoutes } = await import("../services/im/bot-interaction-route")
  expect(botFeatureDecisionRoutes.has(decision.notificationId)).toBe(true)
  expect(botFeatureDecisionRoutes.get(decision.notificationId)).toBeNull()
  notificationService.finish(decision.notificationId, {
    status: "resolved", channel: "desktop", reasonCode: "confirmed", result: "继续"
  })
  expect(botFeatureDecisionRoutes.has(decision.notificationId)).toBe(false)
  context.onRunTerminated?.({ outcome: "success", code: "normal" })
  resolveTurn()
  await vi.waitFor(() => expect(host.featureTurns.activity(owner.id)).toBeUndefined())
})

it.each(["before", "during"])("关闭特性结果通知（%s）不影响问题、门禁和托管重试", async when => {
  const mute = () => store.setImNotification("featureProgress", "group", false)
  if (when === "before") mute()
  const op = host.featureStore.begin(owner, "job", "managed", "manage", {}).receipt
  host.featureStore.active(op.id, undefined, "run")
  child("stage", "run")
  bindManagedFeatureSession({ projectId: "project", featureId: "report", runId: "run", nodeId: "prd" }, "stage", op.id)
  await startFeatureTurn(op.id, { threadId: "stage", message: "生成报表", userMessageId: "turn" }, {} as AgentRunDelivery)
  if (when === "during") mute()
  const question = botInteractionRoutes.forQuestion("stage")
  expect(question?.conversationKey).toBe("conversation-a")
  expect(botInteractionRoutes.get("stage")?.featureGate?.slug).toBe(feature.slug)
  question?.onQuestionUndeliverable?.("question")
  expect(notice).toHaveBeenCalledWith(incoming, expect.any(String), expect.stringContaining("等你回答"))
  notice.mockClear()
  const decision = notificationService.create({
    kind: "decision", type: "biz_retry", title: "重试", message: "请选择下一步",
    targets: ["app_view", "im"],
    payload: { projectId: "project", featureId: "report", sourceThreadId: "stage", runId: "run" }
  })
  const { botFeatureDecisionRoutes } = await import("../services/im/bot-interaction-route")
  expect(botFeatureDecisionRoutes.get(decision.notificationId)?.featureGate?.slug).toBe(feature.slug)
  notificationService.finish(decision.notificationId, {
    status: "resolved", channel: "desktop", reasonCode: "confirmed", result: "继续"
  })
  await context.onFinalAssistant?.({ messageId: "done", finalText: "已完成报表" })
  context.onRunTerminated?.({ outcome: "success", code: "normal" })
  resolveTurn()
  await vi.waitFor(() => expect(host.featureTurns.activity(owner.id)).toBeUndefined())
  publishFeatureRun({ projectId: feature.projectId, featureId: feature.slug, runId: "run",
    botOperationId: op.id, status: "failed" } as Parameters<typeof publishFeatureRun>[0])
  expect(notice).not.toHaveBeenCalled()
  expect(io.save).toHaveBeenCalledWith(incoming.threadId, [
    expect.objectContaining({ content: expect.stringContaining("已完成报表") })
  ])
})

it("notifies only the requesting group of local approval and tracks native managed decisions across stage turns", async () => {
  const op = host.featureStore.begin(owner, "job", "managed", "manage", {}).receipt
  host.featureStore.active(op.id, undefined, "owned-run")
  child("stage", "owned-run")
  bindManagedFeatureSession(
    { projectId: "project", featureId: "report", runId: "owned-run", nodeId: "prd" },
    "stage",
    op.id
  )
  await startFeatureTurn(
    op.id,
    { threadId: "stage", message: "生成报表", userMessageId: "turn" } as never,
    {} as AgentRunDelivery
  )
  const resolve = vi.fn()
  const approve = (id: string, runtimeThreadId: string) =>
    approvalDecisionBroker.register({
      threadId: runtimeThreadId,
      runtimeThreadId,
      request: {
        id,
        tool_call: { id: "call" },
        command: "sensitive local arguments"
      } as ApprovalRequest,
      resolve
    })
  try {
    approve("other", "stage-other")
    expect(notice).not.toHaveBeenCalled()
    approve("owned", "stage__executor")
    expect(notice).toHaveBeenCalledTimes(1)
    expect(await featureDetail(host, owner)).toMatchObject({
      attentions: [{ kind: "approval", threadId: "stage" }],
      sessions: [{ phase: "approval" }]
    })
    expect(notice.mock.calls[0][0]).toBe(incoming)
    expect(notice.mock.calls[0][2]).toContain("等待本机操作审批")
    expect(notice.mock.calls[0][2]).not.toContain("sensitive")
    expect(host.featureTurns.activity(owner.id)?.phase).toBe("approval")
    expect(
      approvalDecisionBroker.decide({
        source: { kind: "desktop", webContentsId: 1 },
        requestId: "owned",
        decision: { type: "approve", tool_call_id: "call" }
      }).accepted
    ).toBe(true)
    approvalDecisionBroker.unregister("owned")
    expect(resolve).toHaveBeenCalledTimes(1)
    expect(host.featureTurns.activity(owner.id)?.phase).toBe("running")
    for (const type of ["human_gate", "biz_retry"]) {
      const previousNotices = notice.mock.calls.length
      const value = notificationService.create({
        kind: "decision",
        type,
        title: "阶段确认",
        message: "请确认本阶段输出",
        targets: ["app_view", "im"],
        payload: {
          projectId: "project",
          featureId: "report",
          sourceThreadId: "stage",
          runId: "owned-run"
        }
      })
      if (type === "biz_retry") {
        const { botFeatureDecisionRoutes } = await import("../services/im/bot-interaction-route")
        expect(botInteractionRoutes.get("stage")).toBeNull()
        expect(botFeatureDecisionRoutes.get(value.notificationId)?.featureGate?.slug).toBe(
          feature.slug
        )
        expect(notice).toHaveBeenCalledTimes(previousNotices)
      } else {
        expect(botInteractionRoutes.get("stage")?.featureGate?.slug).toBe(feature.slug)
        expect(notice).toHaveBeenCalledTimes(1)
      }
      expect(host.featureStore.receipt(op.id).decisionId).toBe(value.notificationId)
      notificationService.finish(value.notificationId, {
        status: "resolved",
        channel: "desktop",
        reasonCode: "confirmed",
        result: "通过"
      })
      expect(host.featureStore.receipt(op.id).decisionId).toBeNull()
      if (type === "human_gate") {
        context.onRunTerminated?.({ outcome: "success", code: "normal" })
        resolveTurn()
        await vi.waitFor(() => expect(host.featureTurns.activity(owner.id)).toBeUndefined())
      }
    }
    expect(() => host.featureStore.owner(owner.id, { ...owner, audience: "im:other" })).toThrow()
  } finally {
    approvalDecisionBroker.unregister("owned")
    approvalDecisionBroker.unregister("other")
  }
})

function projectMain() {
  const threadId = store.getBoardWork(owner.workId).parentThreadId!
  incoming = { ...incoming, threadId, workId: undefined }
  child(threadId)
  rows.get(threadId)!.metadata = JSON.stringify({ botId: owner.botId })
}

it.each(["pending", "starting"])("includes a %s reservation without starting or cancelling it", async status => {
  projectMain()
  const schedule = { scheduleId: "reservation", status, scheduledAt: "2026-12-21 09:00:00" }
  io.schedule.mockReturnValue(schedule)
  expect(await runBotFeatureCommand(host, "job", { action: "list", activeOnly: true }))
    .toMatchObject({ items: [{ slug: feature.slug, schedule, management: { status: "none" } }] })
  expect(await runBotFeatureCommand(host, "job", { ...feature, action: "read" }))
    .toMatchObject({ schedule, availableActions: status === "pending" ? ["cancel_schedule"] : [] })
  await expect(runBotFeatureCommand(host, "job", { ...feature, action: "start", requestKey: "start" }))
    .rejects.toThrow(schedule.scheduledAt)
  await runBotFeatureCommand(host, "job", { ...feature, action: "stop", requestKey: "stop" })
  expect(io.stopManaged).not.toHaveBeenCalled()
  expect(io.startManaged).not.toHaveBeenCalled()
})

it("stops only managed execution, including its final stage after a transition", async () => {
  projectMain()
  child("ordinary")
  child("first", "auto")
  child("last", "auto")
  const run = { runId: "auto", status: "running", currentSession: { threadId: "first" } }
  io.running.mockReturnValue({ snapshot: run })
  io.controls.mockReturnValue({ managedRunId: "auto" })
  const active = new Set(["ordinary", "first", "last"])
  io.lease.mockImplementation(id => active.has(id) ? { owner: "desktop", runId: "turn-" + id } : undefined)
  io.stopManaged.mockImplementation(async (_, before) => {
    before({ ...run, currentSession: { threadId: "last" } })
    io.running.mockReturnValue(null)
    return true
  })
  io.cancel.mockImplementation(id => active.delete(id))
  const command = { ...feature, action: "stop" as const, requestKey: "managed" }
  expect(await runBotFeatureCommand(host, "job", command)).toMatchObject({
    autoAdvanceStopped: true, sessionInterruptSent: true, verifiedIdle: true, threadId: "last"
  })
  expect(io.cancel).toHaveBeenCalledWith("last", "turn-last")
  expect(io.suppress).toHaveBeenCalledExactlyOnceWith("last")
  expect(await runBotFeatureCommand(host, "job", { ...command, requestKey: "no-managed" }))
    .toMatchObject({ outcome: "already_idle", remainingActivity: "当前没有运行中的托管" })
  expect(io.cancel).toHaveBeenCalledTimes(1)
  expect(active.has("ordinary")).toBe(true)
  await runBotFeatureCommand(host, "job", { ...command, requestKey: "ordinary", threadId: "ordinary" })
  expect(io.cancel).toHaveBeenCalledWith("ordinary", "turn-ordinary")
  expect(io.suppress.mock.calls).toEqual([["last"], ["ordinary"]])
  expect(io.stopManaged).toHaveBeenCalledTimes(1)
})

it("does not interrupt a replacement turn even if the managed session ID is unchanged", async () => {
  projectMain()
  child("stage", "auto")
  const run = { runId: "auto", status: "running", currentSession: { threadId: "stage" } }
  io.running.mockReturnValue({ snapshot: run })
  io.lease.mockReturnValue({ owner: "desktop", runId: "old" })
  io.stopManaged.mockImplementation(async (_, before) => {
    before(run)
    io.running.mockReturnValue(null)
    io.lease.mockReturnValue({ owner: "desktop", runId: "new" })
    return true
  })
  expect(await runBotFeatureCommand(host, "job", { ...feature, action: "stop", requestKey: "auto" }))
    .toMatchObject({ autoAdvanceStopped: true, verifiedIdle: false, outcome: "unverified" })
  expect(io.cancel).not.toHaveBeenCalled()
  expect(io.suppress).not.toHaveBeenCalled()
})

it("replays a cardless stop without interrupting later work and reports outstanding children", async () => {
  projectMain()
  child("manual")
  vi.spyOn(host, "featureWork").mockReturnValue(undefined)
  io.lease.mockReturnValue({ owner: "desktop", runId: "one" })
  io.cancel.mockImplementation(() => {
    io.lease.mockReturnValue(undefined)
    return true
  })
  io.workersRunning.mockReturnValue(true)
  const command = { ...feature, action: "stop" as const, threadId: "manual", requestKey: "manual" }
  const first = await runBotFeatureCommand(host, "job", command)
  expect(first).toMatchObject({ outcome: "partial_background_active", verifiedIdle: false })
  io.lease.mockReturnValue({ owner: "desktop", runId: "two" })
  expect(await runBotFeatureCommand(host, "job", command)).toEqual(first)
  expect(io.cancel).toHaveBeenCalledTimes(1)
  await expect(runBotFeatureCommand(host, "job", { ...command, threadId: undefined })).rejects.toThrow("请求标识")
})

it.each(["injected", "discarded"])("checks the original project turn before delivery: %s", async outcome => {
  projectMain()
  child("manual")
  io.grant.mockReturnValue({ state: "active" })
  io.lease.mockReturnValue({ owner: "desktop", runId: "original" })
  io.steer.mockResolvedValue({ queued: true })
  const command = { ...feature, action: "send" as const, requestKey: "send", threadId: "manual", message: "增加导出" }
  await expect(runBotFeatureCommand(host, "job", { ...command, threadId: undefined })).rejects.toThrow("无法接收")
  const queued = await runBotFeatureCommand(host, "job", command)
  expect(queued).toMatchObject({ deliveryState: "queued", accepted: true })
  const { message } = io.steer.mock.calls[0][0]
  io.pending.mockReturnValue({ count: 1, questions: ["先确认导出范围"] })
  await expect(runBotFeatureCommand(host, "job", { ...command, requestKey: "blocked" })).rejects.toThrow("人工待办")
  queue.setCurrentRunMessageQueueOwner("manual", "original")
  try {
    expect(queue.queueCurrentRunMessage("manual", message, "original")).toBe(true)
    const { beforeModel } = queue.createCurrentRunMessageQueueMiddleware("original")
    const resume = typeof beforeModel === "function" ? beforeModel : beforeModel!.hook
    if (outcome === "injected") {
      expect(queue.peekCurrentRunMessageQueue("manual")).toHaveLength(1)
      io.pending.mockReturnValue({ count: 0 })
      await resume({ messages: [] } as never, { configurable: { thread_id: "manual" } } as never)
      expect(await runBotFeatureCommand(host, "job", command)).toMatchObject({ deliveryState: "injected" })
      expect(notice).not.toHaveBeenCalled()
    } else {
      expect(message.beforeInject()).toBe(false)
      io.lease.mockReturnValue({ owner: "desktop", runId: "replacement" })
      io.pending.mockReturnValue({ count: 0 })
      expect(message.beforeInject()).toBe(false)
      queue.clearCurrentRunMessageQueue("manual", "original")
      expect(notice).toHaveBeenCalledWith(incoming, expect.any(String), expect.stringContaining("未送达"))
    }
  } finally {
    queue.clearCurrentRunMessageQueue("manual", "original")
  }
  expect(io.steer).toHaveBeenCalledTimes(1)
  expect(io.start).not.toHaveBeenCalled()
})

it("includes real approval details and forbids starting during a pending decision", async () => {
  projectMain()
  child("review")
  approvalDecisionBroker.register({
    threadId: "review", runtimeThreadId: "review",
    request: { id: "confirm", operation: "git_commit", suggestedCommitMessage: "修复导出", tool_call: { id: "git" } } as ApprovalRequest,
    resolve: vi.fn()
  })
  try {
    expect(await runBotFeatureCommand(host, "job", { ...feature, action: "read" })).toMatchObject({
      attentions: [{ kind: "approval", label: "待确认 Git 提交", detail: "修复导出" }],
      availableActions: [], sessions: [{ status: "waiting" }]
    })
  } finally {
    approvalDecisionBroker.unregister("confirm")
  }
})

it("leaves a manually restarted turn alone when its thread still carries managed metadata", async () => {
  projectMain()
  child("reused", "auto")
  const run = { runId: "auto", status: "running", currentSession: { threadId: "reused" } }
  io.running.mockReturnValue({ snapshot: run })
  io.lease.mockReturnValue({ owner: "desktop", runId: "manual" })
  io.active.mockReturnValue(true)
  io.stopManaged.mockImplementation(async (_, before) => {
    before(run)
    io.running.mockReturnValue(null)
    return true
  })
  expect(await runBotFeatureCommand(host, "job", { ...feature, action: "read" }))
    .toMatchObject({ management: { status: "running" }, availableActions: ["stop"], sessions: [{ managed: false }] })
  expect(await runBotFeatureCommand(host, "job", { ...feature, action: "stop", requestKey: "auto" }))
    .toMatchObject({ autoAdvanceStopped: true, verifiedIdle: false, outcome: "unverified" })
  expect(io.cancel).not.toHaveBeenCalled()
})

it("does not forward queued input after the managed run releases a session", async () => {
  projectMain()
  child("stage", "auto")
  io.running.mockReturnValue({ snapshot: { runId: "auto", status: "running", currentSession: { threadId: "stage" } } })
  io.controls.mockReturnValue({ canSteer: true, managedRunId: "auto" })
  io.lease.mockReturnValue({ owner: "desktop", runId: "turn" })
  io.steer.mockResolvedValue({ queued: true })
  await runBotFeatureCommand(host, "job", { ...feature, action: "send", requestKey: "send", message: "导出" })
  const { message } = io.steer.mock.calls[0][0]
  expect(message.beforeInject()).toBe(true)
  io.running.mockReturnValue(null)
  expect(message.beforeInject()).toBe(false)
})

it("shows unknown execution when workflow discovery fails and refuses to claim a successful stop", async () => {
  projectMain()
  child("unreadable")
  io.workflowBusy.mockRejectedValue(new Error("索引读取失败"))
  expect(await runBotFeatureCommand(host, "job", { ...feature, action: "read" }))
    .toMatchObject({ sessions: [{ status: "unknown" }], availableActions: [] })
  await expect(runBotFeatureCommand(host, "job", { ...feature, action: "start", requestKey: "start" }))
    .rejects.toThrow("无法核实")
  expect(await runBotFeatureCommand(host, "job", { ...feature, action: "stop", threadId: "unreadable", requestKey: "stop" }))
    .toMatchObject({ outcome: "unverified", verifiedIdle: false })
})

it("reuses an idle project session without taking over its existing IM grant", async () => {
  projectMain()
  child("manual")
  io.grant.mockReturnValue({ state: "active" })
  const identity = { projectId: feature.projectId, featureId: feature.slug, runId: "auto" }
  io.startManaged.mockImplementation(async (input, hooks) => {
    hooks.authorize()
    const run = { ...identity, status: "running", currentSession: { threadId: input.existingThreadId } }
    hooks.created(run)
    bindManagedFeatureSession({ ...identity, nodeId: "design" }, input.existingThreadId, hooks.operationId)
    return run
  })
  expect(await runBotFeatureCommand(host, "job", {
    ...feature, action: "start", requestKey: "reuse", threadId: "manual"
  })).toMatchObject({ action: "start", accepted: true, sessionMode: "existing", threadId: "manual" })
  expect(io.startManaged.mock.calls[0][0].existingThreadId).toBe("manual")
  expect(host.featureStore.sessions(owner.id)).toEqual([])
})

it("can stop automatic progression at a human gate even when the stage is unavailable", async () => {
  projectMain()
  const run = { runId: "auto", status: "running", currentSession: { threadId: "removed" } }
  io.running.mockReturnValue({ snapshot: run })
  io.stopManaged.mockImplementation(async (_, before) => {
    before(run)
    return true
  })
  const result = await runBotFeatureCommand(host, "job", { ...feature, action: "stop", requestKey: "stop" })
  expect(result).toMatchObject({ autoAdvanceStopped: true, outcome: "unverified", verifiedIdle: false })
  expect(io.cancel).not.toHaveBeenCalled()
  expect(io.suppress).not.toHaveBeenCalled()
})

it("filters active Features before pagination and distinguishes reservations from managed runs", async () => {
  projectMain()
  incoming = { ...incoming, mockSource: undefined }
  const features = Array.from({ length: 32 }, (_, i) => ({
    projectId: feature.projectId, slug: "item-" + i, title: "特性 " + i, status: "in_progress"
  }))
  const list = vi.spyOn(desktopFeatureCatalog, "listRemoteFeatures").mockResolvedValue(features)
  const managed = new Set(features.slice(1, 31).map((item) => item.slug))
  io.running.mockImplementation((_, slug) => managed.has(slug) ? { snapshot: { status: "running" } } : null)
  io.schedule.mockImplementation((_, slug) => slug === "item-31" ? { status: "pending" } : null)
  try {
    const input = { action: "list" as const, activeOnly: true }
    const first = await runBotFeatureCommand(host, "job", input)
    expect(first).toMatchObject({ nextOffset: 30 })
    expect(first).toHaveProperty("items.0", expect.objectContaining({ slug: "item-1", management: { status: "running" } }))
    expect(await runBotFeatureCommand(host, "job", { ...input, offset: 30 })).toMatchObject({
      items: [{ slug: "item-31", management: { status: "none" }, schedule: { status: "pending" } }], nextOffset: undefined
    })
    expect(io.workflowBusy).not.toHaveBeenCalled()
  } finally {
    list.mockRestore()
  }
})

it("retains a live turn and its pending decisions when workflow history is unreadable", async () => {
  projectMain()
  child("live")
  io.workflowBusy.mockRejectedValue(new Error("索引读取失败"))
  io.lease.mockReturnValue({ owner: "desktop", runId: "turn" })
  io.active.mockReturnValue(true)
  const read = () => runBotFeatureCommand(host, "job", { ...feature, action: "read" })
  expect(await read()).toMatchObject({
    sessions: [{ status: "running", availableActions: ["send", "stop"] }]
  })
  io.approval.mockReturnValue(true)
  expect(await read()).toMatchObject({
    sessions: [{ status: "waiting", availableActions: ["stop"] }],
    attentions: [{ kind: "approval" }]
  })
  io.approval.mockReturnValue(false)
  io.pending.mockReturnValue({ count: 1, questions: ["确认字段？"] })
  expect(await read()).toMatchObject({
    sessions: [{ status: "waiting", questions: ["确认字段？"], availableActions: ["stop"] }]
  })
  await expect(runBotFeatureCommand(host, "job", { ...feature, action: "start", requestKey: "start" }))
    .rejects.toThrow("人工待办")
  expect(io.startManaged).not.toHaveBeenCalled()
})

it("keeps private attention scoped to visible sessions regardless of workflow discovery", async () => {
  incoming = { ...incoming, spaceId: undefined, workId: undefined, mockSource: undefined }
  child("visible")
  child("hidden")
  io.grant.mockImplementation(id => id === "hidden" ? { state: "active" } : null)
  io.notes.mockReturnValue(["visible", "hidden"].map(sourceThreadId => ({
    projectId: feature.projectId, featureId: feature.slug, type: "biz_retry", sourceThreadId,
    status: "pending", message: "private details"
  })))
  io.workflowBusy.mockRejectedValue(new Error("索引读取失败"))
  const result = await runBotFeatureCommand(host, "job", { ...feature, action: "read" })
  expect(result).toMatchObject({
    sessions: [{ threadId: "visible", status: "waiting" }],
    attentions: [{ kind: "biz_retry", threadId: "visible" }],
    availableActions: []
  })
  expect(JSON.stringify(result)).not.toContain("private details")
})

it("includes detached shell activity in active lists and blocks a conflicting start", async () => {
  projectMain()
  child("build")
  io.controls.mockReturnValue({ backgroundShell: true, canSteer: false })
  expect(await runBotFeatureCommand(host, "job", { action: "list", activeOnly: true }))
    .toMatchObject({ items: [{ slug: feature.slug, hasRunningSession: true, management: { status: "none" } }] })
  expect(io.workflowBusy).not.toHaveBeenCalled()
  io.workflowBusy.mockRejectedValue(new Error("索引读取失败"))
  expect(await runBotFeatureCommand(host, "job", { ...feature, action: "read" })).toMatchObject({
    sessions: [{ threadId: "build", status: "running", availableActions: [] }], availableActions: []
  })
  await expect(runBotFeatureCommand(host, "job", { ...feature, action: "start", requestKey: "start" }))
    .rejects.toThrow("运行中")
})

it.each(["completed", "cancelled"] as const)("reports %s during startup and on replay without a new launch", async status => {
  projectMain()
  io.startManaged.mockImplementation(async (_, hooks) => {
    hooks.authorize()
    hooks.created({ runId: "auto" })
    return { runId: "auto", status }
  })
  const command = { ...feature, action: "start" as const, requestKey: "instant" }
  const result = await runBotFeatureCommand(host, "job", command)
  expect(result).toMatchObject({ action: "start", accepted: false, state: status === "completed" ? "completed" : "stopped" })
  expect(await runBotFeatureCommand(host, "job", command)).toEqual(result)
  expect(io.startManaged).toHaveBeenCalledOnce()
  expect(host.featureStore.unfinished()).toEqual([])
})

it.each(["completed", "cancelled"] as const)("replays the original %s result even when another run is active", async status => {
  projectMain()
  const command = { ...feature, action: "start" as const, requestKey: "prior" }
  const run = { projectId: feature.projectId, featureId: feature.slug, runId: "first", status: "running" }
  io.startManaged.mockImplementation(async (_, hooks) => {
    hooks.authorize()
    hooks.created(run)
    return run
  })
  expect(await runBotFeatureCommand(host, "job", command)).toMatchObject({ accepted: true })
  const [op] = host.featureStore.unfinished()
  publishFeatureRun({ ...run, botOperationId: op.id, status } as Parameters<typeof publishFeatureRun>[0])
  io.running.mockReturnValue({ snapshot: { ...run, runId: "second" } })
  expect(await runBotFeatureCommand(host, "job", command))
    .toMatchObject({ action: "start", accepted: false, state: status === "completed" ? "completed" : "stopped" })
  expect(io.startManaged).toHaveBeenCalledOnce()
})

it("does not suppress summaries when the target cannot be interrupted", async () => {
  projectMain()
  child("manual")
  io.lease.mockReturnValue({ owner: "desktop", runId: "turn" })
  io.cancel.mockReturnValue(false)
  const command = { ...feature, action: "stop" as const, threadId: "manual", requestKey: "refused" }
  expect(await runBotFeatureCommand(host, "job", command))
    .toMatchObject({ sessionInterruptSent: false, outcome: "unverified" })
  expect(io.suppress).not.toHaveBeenCalled()
})
