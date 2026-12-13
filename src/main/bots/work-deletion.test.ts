import { DatabaseSync } from "node:sqlite"
import { afterEach, describe, expect, it, vi } from "vitest"
import { NativeSqliteAdapter } from "../db/native-sqlite-adapter"
import type { BotBoardWorkItem } from "../../shared/bots/work"
import type { BotDefinition, BotTask } from "../../shared/bots/contracts"
import { LocalBotHost, type BotRunLease, type BotRunPort } from "./host"
import { BotStore } from "./store"

const native = vi.hoisted(() => ({
  threads: new Map<string, Record<string, unknown>>(),
  list: vi.fn(async () => [{ slug: "feat-1", title: "测试特性" }]),
  access: vi.fn(async () => ({ valid: true }))
}))
vi.mock("../db", () => ({
  getDb: vi.fn(),
  saveToDisk: vi.fn(),
  flushStrict: vi.fn(),
  getThread: () => null,
  getThreadCore: (id: string) => native.threads.has(id)
    ? { thread_id: id, created_at: 100, updated_at: 100, status: "idle", title: "任务会话", metadata: JSON.stringify(native.threads.get(id)) }
    : null,
  getThreadMessagesByIds: () => [],
  upsertThreadMessages: vi.fn(() => 1)
}))
vi.mock("../services/im/feature-binding-service", () => ({
  desktopFeatureCatalog: { listRemoteFeatures: native.list, featureAccess: native.access },
  imFeatureBindingService: { listRemoteFeatures: native.list, featureAccess: native.access }
}))
vi.mock("../agent/renderer-stream-mirror", () => ({ mirrorStandardTurnStreamToRenderer: vi.fn() }))
vi.mock("../app-attention-events", () => ({ emitAppAttention: vi.fn() }))
vi.mock("../services/notify", () => ({ notifyIfBackground: vi.fn() }))
vi.mock("../services/im/remote-grant-store", () => ({ imRemoteGrantStore: { getThreadGrant: vi.fn() } }))
vi.mock("../pet", () => ({ showPetCompletedTaskNotice: vi.fn() }))

const now = 1924992000000
const cleanups: Array<() => Promise<void>> = []
afterEach(async () => {
  for (const stop of cleanups.splice(0)) await stop()
  native.threads.clear()
})

type LeaseResult = Awaited<ReturnType<BotRunLease["execute"]>>
type Control = { task: BotTask; resolve: (value: LeaseResult) => void }
const op = (work: { id: string; version: number }, operationId: string) =>
  ({ workId: work.id, expectedVersion: work.version, operationId })

function fixture() {
  const database = new DatabaseSync(":memory:")
  const db = new NativeSqliteAdapter(database)
  let clock = now
  const store = new BotStore(db, () => ++clock)
  const bot = store.create({ name: "删除测试 Bot", instructions: "", color: "#123456", modelRef: null })
  const controls = new Map<string, Control>()
  const removedBrowsers: string[] = []
  const deletedThreads: string[] = []
  const approvals = new Set<string>()
  const projects = [
    { projectId: "alpha", name: "项目甲", archived: false },
    { projectId: "beta", name: "项目乙", archived: false }
  ]

  const runtime: BotRunPort = {
    onAvailable: () => () => {},
    boardProjects: async () => projects,
    workspaces: {
      resolve: async (_botId, request) => request?.kind === "project"
        ? { kind: "project", path: "/workspace", projectId: request.projectId, projectName: request.projectId }
        : { kind: "default", path: "/workspace" },
      projects: async () => ({ items: [], nextCursor: null })
    },
    prepareProjectMainThread: (target, config, workspace) => {
      native.threads.set(config.mainThreadId!, {
        botId: target.id, botHostId: "local", botSpaceId: config.spaceId, workspacePath: workspace.path
      })
    },
    removeWorkBrowser: async scope => { removedBrowsers.push(scope) },
    pendingApproval: (_task, ids) => [...ids].find(id => approvals.has(id)),
    workHistory: {
      query: async work => ({
        work: { id: work.id, title: work.title, goal: work.goal },
        entries: [],
        nextCursor: null,
        scanned: 0,
        truncated: false,
        coverage: "exhausted" as const
      }),
      resolve: async () => ({ threadId: "t", messageId: "m", ordinal: 0 })
    },
    acquire: (target: BotDefinition, task: BotTask) => {
      const work = task.workId ? store.getWork(target.id, task.workId) : undefined
      if (work) {
        native.threads.set(task.threadId, {
          botId: target.id, botHostId: "local", botWorkId: work.id,
          botSpaceId: work.spaceId, botAudienceKey: work.audienceKey,
          workspacePath: work.workspace?.path ?? "/workspace"
        })
        store.initializeWorkThread(target.id, work.id)
      }
      const lease: BotRunLease = {
        approvalRequestIds: new Set<string>(),
        execute: () => {
          if (task.origin.kind === "work_result") {
            return Promise.resolve({ state: "completed", result: "已同步" })
          }
          return new Promise<LeaseResult>(resolve => {
            controls.set(task.id, { task, resolve })
          })
        },
        release: () => {}
      }
      return lease
    }
  }

  const host = new LocalBotHost(store, runtime)
  cleanups.push(async () => {
    for (const control of controls.values()) control.resolve({ state: "failed" })
    controls.clear()
    await host.stop()
  })

  const deleteThread = async (threadId: string) => {
    deletedThreads.push(threadId)
    native.threads.delete(threadId)
  }

  const draft = async (title: string, projectId?: string): Promise<BotBoardWorkItem> => {
    if (projectId && !host.getProjectConfig(projectId)) await host.setProjectConfig(projectId, bot.id)
    return host.createDraftWork({
      requestKey: `draft-${title}-${++clock}`,
      title,
      goal: `${title}的目标`,
      ...(projectId ? { projectId } : { botId: bot.id })
    })
  }

  const waitControl = async (workId: string): Promise<Control> => {
    for (let i = 0; i < 40; i++) {
      const found = [...controls.values()].find(c => c.task.workId === workId)
      if (found) return found
      await new Promise(resolve => setTimeout(resolve, 10))
    }
    throw new Error(`Timed out waiting for control of ${workId}`)
  }

  return {
    database, store, host, bot, controls, approvals, removedBrowsers, deletedThreads, deleteThread, draft, waitControl
  }
}

describe("board.delete & cross-audience history errors", () => {
  it("deletes todo draft without thread cleanup and supports idempotent retry", async () => {
    const f = fixture()
    const work = await f.draft("待办删除测试", "alpha")
    const schedule = f.host.saveBoardWorkWakeup({
      workId: work.id, mode: "remind_only", frequency: "daily", runAtTime: "09:00", enabled: true
    })
    f.database.prepare(`INSERT INTO bot_work_im_pushes
      (id,work_id,space_id,bot_id,channel_type,binding_id,milestone,board_epoch,dedupe_key,status,payload_text,created_at,updated_at)
      VALUES('push-1',?,?,?,?,?,'blocked',1,'dedupe-1','pending','text',1,1)`)
      .run(work.id, work.spaceId!, work.botId, "dm", "dm-1")

    const operation = op(work, "del-todo-1")
    await f.host.boardDeleteWork(operation, f.deleteThread)
    await expect(f.host.boardDeleteWork(operation, f.deleteThread)).resolves.toBeUndefined()

    expect(f.deletedThreads).toEqual([])
    expect(f.removedBrowsers).toContain(`work-${work.id}--${f.bot.id}`)
    expect((await f.host.board.query({ scope: "project", projectId: "alpha" })).todo.items).toEqual([])
    expect(f.store.schedules().find(item => item.id === schedule.id)).toMatchObject({ enabled: false, nextRunAt: null })
    expect(f.database.prepare("SELECT status FROM bot_work_im_pushes WHERE id='push-1'").get()).toEqual({ status: "revoked" })
  })

  it("rejects deleting actively running work, allows deleting once idle, done, or cancelled", async () => {
    const f = fixture()
    // 1. Running work -> rejected; after completion -> idle in_progress -> deleted
    const work = await f.draft("运行中任务", "alpha")
    await f.host.startWork(op(work, "start-1"))
    const control = await f.waitControl(work.id)
    const liveWork = await f.host.board.get(work.id)

    await expect(f.host.boardDeleteWork(op(liveWork, "del-running"), f.deleteThread))
      .rejects.toMatchObject({ code: "CONFLICT", message: "请先停止当前执行后再删除此任务。" })

    // Add schedule so completion keeps task in_progress (idle) instead of transitioning to in_review
    f.host.saveBoardWorkWakeup({
      workId: work.id, mode: "check_in", frequency: "daily", runAtTime: "09:00", enabled: true
    })
    control.resolve({ state: "completed", result: "中间进度" })
    await vi.waitFor(async () => {
      const current = await f.host.board.get(work.id)
      expect(current.executionState).toBe("completed")
      expect(f.store.boardWorkPending(current)).toBe(false)
    })

    // Wrong version rejected
    await expect(f.host.boardDeleteWork({ workId: work.id, operationId: "del-stale", expectedVersion: work.version }, f.deleteThread))
      .rejects.toMatchObject({ code: "CONFLICT" })

    const idleWork = await f.host.board.get(work.id)
    expect(idleWork.boardStatus).toBe("in_progress")
    expect(idleWork.threadInitialized).toBe(true)
    await f.host.boardDeleteWork(op(idleWork, "del-idle"), f.deleteThread)
    expect(f.deletedThreads).toContain(idleWork.threadId)
    expect(native.threads.has(idleWork.threadId)).toBe(false)

    // 2. Done work -> deleted
    const work2 = await f.draft("已完成任务")
    const started2 = await f.host.startWork(op(work2, "start-2"))
    const control2 = await f.waitControl(work2.id)
    f.host.saveBoardWorkWakeup({
      workId: work2.id, mode: "check_in", frequency: "daily", runAtTime: "09:00", enabled: true
    })
    control2.resolve({ state: "completed", result: "完成" })
    await vi.waitFor(async () => {
      const current = await f.host.board.get(work2.id)
      expect(current.executionState).toBe("completed")
      expect(f.store.boardWorkPending(current)).toBe(false)
    })
    const completed = await f.host.completeWorkManually(op(await f.host.board.get(work2.id), "complete-2"))
    expect(completed.boardStatus).toBe("done")
    await f.host.boardDeleteWork(op(completed, "del-done"), f.deleteThread)
    expect(f.deletedThreads).toContain(started2.threadId)

    // 3. Cancelled work -> deleted
    const work3 = await f.draft("已取消任务")
    const cancelled = await f.host.cancelWork(op(work3, "cancel-3"))
    expect(cancelled.boardStatus).toBe("cancelled")
    await f.host.boardDeleteWork(op(cancelled, "del-cancelled"), f.deleteThread)
    expect((await f.host.board.query({ scope: "all" })).cancelled.items).toEqual([])
  })

  it("guards pending bot_work_user_inputs and cleans only the deleted task records", async () => {
    const f = fixture()
    await f.host.setProjectConfig("alpha", f.bot.id)
    await expect(f.host.createDraftWork({
      requestKey: "feature-work-1",
      projectId: "alpha",
      featureSlug: "feat-1",
      title: "关联特性任务",
      goal: "推进特性"
    })).rejects.toThrow("特性卡由项目模式自动同步")
    const work = await f.draft("普通任务", "alpha")
    // A blocked work with a live pending question cannot be deleted until stopped/cancelled
    f.store.transitionBoardStatusWithCas(work.id, work.boardEpoch, "todo", "blocked", {
      blocked: { kind: "user_input", requestId: "ui-live", reason: "待确认", sinceAt: now }
    })
    const blocked = await f.host.board.get(work.id)
    f.database.prepare(`INSERT INTO bot_work_user_inputs
      (request_id,work_id,task_id,expected_board_epoch,binding_id,payload_json,state,response_json,created_at,resolved_at,im_delivery)
      VALUES('ui-live',?, 't-1', ?, NULL, '{}', 'pending', NULL, 1, NULL, NULL)`).run(work.id, blocked.boardEpoch)

    await expect(f.host.boardDeleteWork(op(blocked, "del-with-ui"), f.deleteThread))
      .rejects.toMatchObject({ code: "CONFLICT", message: "请先停止当前执行后再删除此任务。" })

    // After cancelling, deletion succeeds, revokes any lingering pending user inputs, and cleans only this work's bot_feature_ops
    const cancelled = await f.host.cancelWork(op(blocked, "cancel-feat"))
    f.database.prepare(`INSERT INTO bot_work_user_inputs
      (request_id,work_id,task_id,expected_board_epoch,binding_id,payload_json,state,response_json,created_at,resolved_at,im_delivery)
      VALUES('ui-stale',?, 't-0', 0, NULL, '{}', 'pending', NULL, 1, NULL, NULL)`).run(work.id)
    f.database.prepare(`INSERT OR IGNORE INTO bot_feature_ops
      (id,follow_id,task_id,action,fingerprint,state)
      VALUES('op-1',?,'task-1','manage','fp-1','active')`).run(`work:${work.id}`)
    f.database.prepare(`INSERT OR IGNORE INTO bot_feature_ops
      (id,follow_id,task_id,action,fingerprint,state)
      VALUES('op-other','work:other','task-2','manage','fp-2','active')`).run()

    await f.host.boardDeleteWork(op(cancelled, "del-feat-clean"), f.deleteThread)
    expect(f.database.prepare("SELECT state FROM bot_work_user_inputs WHERE request_id='ui-stale'").get()).toEqual({ state: "revoked" })
    expect(f.database.prepare("SELECT * FROM bot_feature_ops WHERE id='op-1'").all()).toEqual([])
    expect(f.database.prepare("SELECT * FROM bot_feature_ops WHERE id='op-other'").all()).toHaveLength(1)
  })

  it("distinguishes desktop/space cross-audience history errors from IM channel errors", async () => {
    const f = fixture()
    const alphaWork = await f.draft("甲项目任务", "alpha")
    const betaWork = await f.draft("乙项目任务", "beta")

    // Space:beta task trying to read Space:alpha work history gets accurate cross-project error
    await f.host.startWork(op(betaWork, "start-beta"))
    const betaControl = await f.waitControl(betaWork.id)
    await expect(f.host.workHistory(betaControl.task.id, { workId: alphaWork.id }))
      .rejects.toMatchObject({ code: "CONFLICT", message: "当前任务无权读取其他项目或对话的任务历史。" })

    // Genuine external/channel task trying to read desktop private history still gets the channel error
    const desktopWork = await f.draft("桌面私有任务")
    const mockBinding = f.host.createMockBinding({
      simulation: true,
      botId: f.bot.id,
      operationId: "mock-bind-1",
      kind: "dm",
      channelKey: "mock-channel-1",
      label: "外部渠道",
      allowedSenderIds: ["alice"]
    })
    const accepted = f.host.injectMockEvent({
      simulation: true,
      bindingId: mockBinding.id,
      eventId: "evt-1",
      messageId: "msg-1",
      senderId: "alice",
      text: "查一下私有任务",
      mentionsBotIds: []
    })
    await vi.waitFor(() => {
      expect(f.controls.has(accepted.taskId!)).toBe(true)
    })
    await expect(f.host.workHistory(accepted.taskId!, { workId: desktopWork.id }))
      .rejects.toMatchObject({ code: "CONFLICT", message: "渠道会话不能读取本机私有历史" })
  })
})
