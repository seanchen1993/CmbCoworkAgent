import { DatabaseSync } from "node:sqlite"
import { afterEach, describe, expect, it, vi } from "vitest"
import { NativeSqliteAdapter } from "../db/native-sqlite-adapter"
import { claimLocalThreadRunLease, releaseLocalThreadRunLease } from "../agent/thread-run-lease"
import { BotStore } from "./store"
import { LocalBotHost } from "./host"
import { BotWorkBoardLifecycle } from "./work-board-lifecycle"
import type { UserInputRequest, UserInputResponse } from "../types"
import {
  bindWorkUserInputResponse, getPendingUserInputForThread, requestUserInput,
  submitUserInputResponse, subscribeDesktopUserInputChanges
} from "../services/user-input"
import { botInteractionRoutes } from "../services/im/bot-interaction-route"
import { ImRemoteUserInputService, imRemoteUserInputService } from "../services/im/remote-user-input-service"
import { ImCardReceiptRouter } from "../services/im/card-receipt-router"
import { ImCardInteractionStore } from "../services/im/card-interaction-store"

vi.mock("electron", () => ({ BrowserWindow: { getAllWindows: () => [] }, app: { getPath: () => "/tmp/vitest-home" } }))
vi.mock("../app-attention-events", () => ({ emitAppAttention: vi.fn() }))
imRemoteUserInputService.dispose()
const questions = [{ id: "value", header: "任务参数", question: "采用哪个方案？", options: [{ label: "方案甲", description: "完成检查" }] }]
const responseFor = (requestId: string): UserInputResponse => ({
  requestId,
  answers: { value: { type: "option", questionId: "value", optionIndex: 0, ...questions[0].options[0] } }
})
const operation = (work: { id: string; version: number }, operationId: string) =>
  ({ workId: work.id, expectedVersion: work.version, operationId })

const cleanups: (() => void | Promise<void>)[] = []
afterEach(async () => {
  for (const close of cleanups.splice(0).reverse()) await close()
})

function fixture() {
  const db = new NativeSqliteAdapter(new DatabaseSync(":memory:"))
  cleanups.push(() => db.close())
  let now = 1796169600000
  const store = new BotStore(db, () => now)
  const bot = store.create({ name: "问答助手", instructions: "", color: "#123456", modelRef: null })
  const draft = store.insertBoardDraft({ botId: bot.id, title: "核对", goal: "完成核对", requestKey: "draft" })
  const work = new BotWorkBoardLifecycle(store).startWork(operation(draft, "start"))
  const task = store.pendingTasksForThread(work.threadId)[0]
  const request: UserInputRequest = {
    requestId: "request", botTaskId: task.id, threadId: task.threadId, questions, createdAt: "2026-12-02 08:00:00"
  }
  const persist = (bindingId?: string) => {
    store.transition(task.id, "running")
    store.transition(task.id, "waiting_user")
    expect(store.recordWorkUserInput({ requestId: request.requestId, workId: work.id, taskId: task.id,
      expectedBoardEpoch: work.boardEpoch, payload: request, bindingId })).toBe(true)
  }
  const reopen = () => new BotStore(db, () => now)
  return { db, store, bot, work, task, request, persist, reopen, advanceClock: () => { now += 90 * 86_400_000 } }
}

function remoteQuestions() {
  const publish = vi.fn(async () => ({ interactionId: "card" }))
  const remote = new ImRemoteUserInputService({
    getSettings: () => ({ enabled: true }) as never,
    getThread: () => null,
    conversations: { getReplyMode: () => "card" } as never,
    createCode: () => "010203",
    cards: { publish, interactions: { findByRequestRef: () => null }, resolveDetached() {} } as never,
    events: { enqueueProactiveReplies: async () => [], markOutboxFailed: async () => {} } as never
  })
  cleanups.push(() => remote.dispose())
  return { remote, publish }
}

describe("M4 persisted work user input", () => {
  it("opens the prior question table additively and keeps its saved question without inventing a working group code", () => {
    const db = new NativeSqliteAdapter(new DatabaseSync(":memory:"))
    cleanups.push(() => db.close())
    db.run(`CREATE TABLE bot_work_user_inputs (request_id TEXT PRIMARY KEY, work_id TEXT, task_id TEXT,
      expected_board_epoch INTEGER, binding_id TEXT, payload_json TEXT, state TEXT, response_json TEXT,
      created_at INTEGER, resolved_at INTEGER, im_delivery TEXT)`)
    const request = { requestId: "old", threadId: "work-thread", questions, createdAt: "2026-12-02T00:00:00Z" }
    db.run(`INSERT INTO bot_work_user_inputs VALUES('old','work','task',1,'binding',?,'pending',NULL,1,NULL,'sent')`, [JSON.stringify(request)])
    const store = new BotStore(db)
    expect(store.getWorkUserInputByRequestId("old")).toMatchObject({ request, state: "pending", bindingId: "binding" })
    expect(store.getWorkUserInputByRequestId("old")?.imProgress).toBeUndefined()
  })
  it("B01 keeps the question open after restart without expiry and enqueues one deterministic resume", () => {
    const f = fixture()
    f.persist()
    f.advanceClock()
    const store = f.reopen()
    const host = new LocalBotHost(store, { acquire: () => null, onAvailable: () => () => {} })
    cleanups.push(() => host.stop())
    expect(store.getTask(f.task.id).state).toBe("interrupted")
    expect(store.getBoardWork(f.work.id)).toMatchObject({ boardStatus: "blocked", boardEpoch: f.work.boardEpoch,
      blockedInfo: { kind: "user_input", requestId: f.request.requestId, actionHint: "应用已重启，请在桌面任务详情中继续回答" } })
    expect(host.boardPendingQuestion(f.work.id)).toMatchObject({ taskId: f.task.id, request: f.request })
    const response = responseFor(f.request.requestId)
    host.boardAnswerQuestion(f.work.id, f.task.id, response)
    expect(() => host.boardAnswerQuestion(f.work.id, f.task.id, response)).toThrow("该问题已作答或已失效")
    expect(store.getBoardWork(f.work.id)).toMatchObject({ boardStatus: "in_progress", boardEpoch: f.work.boardEpoch + 1, blockedInfo: null })
    expect(store.getWorkUserInputByRequestId(f.request.requestId)).toMatchObject({ state: "resumed", response })
    expect(store.pendingTasksForThread(f.work.threadId)).toEqual([expect.objectContaining({
      requestId: "work-input-resume-request", claimedBoardEpoch: f.work.boardEpoch + 1,
      origin: { kind: "work", sourceTaskId: f.task.id, resumedUserInput: {
        requestId: "request", payload: f.request, response: { ...response, submittedAt: "2027-03-02 08:00:00" }
      } }
    })])
  })

  it.each([true, false])("restores the original reporting protocol for an unanswered question (legacy=%s)", legacy => {
    const f = fixture()
    f.persist()
    if (legacy) {
      // Reopen an in-memory database with the pre-upgrade schema, including its pending input.
      f.db.run("ALTER TABLE bot_tasks DROP COLUMN work_update_version")
      f.db.run("ALTER TABLE bot_tasks DROP COLUMN pending_work_update_json")
    }
    const store = f.reopen()
    const host = new LocalBotHost(store, { acquire: () => null, onAvailable: () => () => {} })
    cleanups.push(() => host.stop())
    expect(store.getTask(f.task.id).legacyWorkUpdates).toBe(legacy || undefined)
    host.boardAnswerQuestion(f.work.id, f.task.id, responseFor(f.request.requestId))
    const turns = store.pendingTasksForThread(f.work.threadId)
    expect(turns).toHaveLength(1)
    expect(turns[0].legacyWorkUpdates).toBe(legacy || undefined)
    expect(turns[0].origin).toMatchObject({ kind: "work", sourceTaskId: f.task.id })
  })

  it("settles a saved update once when restarting the model after a successful tool call", async () => {
    const f = fixture()
    f.store.transition(f.task.id, "running")
    f.store.savePendingWorkUpdate(f.task.id, {
      boardOutcome: { status: "in_review", summary: "核对完毕" },
      updateNote: { key: "before-restart", body: "两份清单相符" }
    })
    f.store.recordWorkModelBoundary(f.task.id, "after-tool", [])
    const store = f.reopen()
    const execute = vi.fn(async () => ({ state: "completed" as const, result: "完成" }))
    const host = new LocalBotHost(store, {
      acquire: () => ({ release: () => {}, execute }), onAvailable: () => () => {}
    })
    cleanups.push(() => host.stop())
    await vi.waitFor(() => expect(store.getTask(f.task.id).state).toBe("completed"))
    expect(execute).toHaveBeenCalledTimes(1)
    expect(store.getBoardWork(f.work.id)).toMatchObject({ boardStatus: "in_review", reviewInfo: { summary: "核对完毕" } })
    expect(store.pendingWorkUpdate(f.task.id)).toBeUndefined()
    const again = f.reopen()
    again.recover()
    expect(again.boardTimeline(f.work.id).items.filter(e => e.kind === "comment").map(e => e.body)).toEqual(["两份清单相符"])
  })

  it("B01 finishes a staged response idempotently during recovery", () => {
    const f = fixture()
    f.persist()
    f.db.run("UPDATE bot_work_user_inputs SET state='answered_pending_resume',response_json=? WHERE request_id=?",
      [JSON.stringify(responseFor(f.request.requestId)), f.request.requestId])
    const store = f.reopen()
    store.recover()
    store.recover()
    expect(store.getWorkUserInputByRequestId(f.request.requestId)?.state).toBe("resumed")
    expect(store.pendingTasksForThread(f.work.threadId).map(task => task.requestId)).toEqual(["work-input-resume-request"])
  })

  it.each(["desktop", "IM"])("B02 lets %s answer a live question once", async (winner) => {
    const f = fixture()
    const started = vi.fn()
    const host = new LocalBotHost(f.store, {
      onAvailable: () => () => {},
      subscribeWorkQuestionChanges: subscribeDesktopUserInputChanges,
      bindWorkUserInputResponse,
      pendingUserInput: task => getPendingUserInputForThread(task.threadId),
      answerUserInput: submitUserInputResponse,
      acquire: (_bot, task) => {
        claimLocalThreadRunLease({ threadId: task.threadId, owner: "bot", runId: task.id })
        return {
          release: () => releaseLocalThreadRunLease(task.threadId, "bot", task.id),
          execute: async (signal, waiting) => {
            if (!task.workId) return { state: "completed" }
            waiting(true)
            const input = await requestUserInput({ threadId: task.threadId, questions, abortSignal: signal,
              allowDeferredRenderer: true })
            waiting(false)
            started(input)
            return { state: "completed" }
          }
        }
      }
    })
    cleanups.push(() => host.stop())
    cleanups.push(botInteractionRoutes.setTransport(() => true))
    cleanups.push(botInteractionRoutes.register({
      threadId: f.work.threadId, principalId: "owner", conversationKey: "room", realm: "realm",
      kind: "dm", prefix: "任务", isCurrent: () => true
    }))
    const { remote, publish } = remoteQuestions()
    await vi.waitFor(() => expect(publish).toHaveBeenCalledOnce())
    const request = host.boardPendingQuestion(f.work.id)!.request
    const answer = responseFor(request.requestId)
    const desktop = () => host.boardAnswerQuestion(f.work.id, f.task.id, answer)
    const im = () => remote.resolveCardAnswers({ requestId: request.requestId, principalId: "owner",
      conversationKey: "room", feedback: [{ key: "q0", value: "0" }] })
    if (winner === "desktop") {
      desktop()
      expect(await im()).not.toContain("任务将继续执行")
    } else {
      expect(await im()).toContain("任务将继续执行")
      expect(desktop).toThrow("该问题已作答或已失效")
    }
    await vi.waitFor(() => expect(started).toHaveBeenCalledExactlyOnceWith(expect.objectContaining(answer)))
    expect(f.store.getWorkUserInputByRequestId(request.requestId)).toMatchObject({ state: "resumed" })
    expect(f.store.getBoardWork(f.work.id).boardEpoch).toBe(f.work.boardEpoch)
  })

  it("B02 rejects the old card and the old short code after restart, while desktop can answer", async () => {
    const f = fixture()
    const route = f.store.imGateway.register("realm", "owner", {
      id: "private", botId: f.bot.id, kind: "dm", label: "本人", version: 1, state: "active",
      conversationKey: "room", expiresAt: "2099-01-01T00:00:00Z", createdAt: "2026-12-02T00:00:00Z"
    })
    f.persist(route.id)
    f.store.reserveWorkUserInputImReference(f.request.requestId, { code: "010203" })
    f.store.reserveWorkUserInputImReference(f.request.requestId, { cardTag: "old-card-tag" })
    const store = f.reopen()
    const host = new LocalBotHost(store, { acquire: () => null, onAvailable: () => () => {} })
    cleanups.push(() => host.stop())
    cleanups.push(botInteractionRoutes.setWorkInputs({
      feedback: (key, owner, room) => host.workUserInputImFeedback(key, owner, room),
      reserveReference: () => {}, hasCode: () => true, sendText: async () => false
    }))
    const { remote } = remoteQuestions()
    const card = () => remote.resolveCardAnswers({ requestId: f.request.requestId,
      principalId: "owner", conversationKey: "room", feedback: [] })
    const expired = "应用已重启，该卡片已失效，请在桌面任务看板中继续处理。"
    expect(await card()).toBe(expired)
    const enqueueProactiveReplies = vi.fn(async () => [])
    const acknowledgeReceipt = vi.fn(async () => {})
    const router = new ImCardReceiptRouter({ cards: {
      interactions: new ImCardInteractionStore(), acknowledgeReceipt, closeForgotten: vi.fn()
    } as never, events: { enqueueProactiveReplies } })
    await router.handle({ schemaVersion: 1, receiptId: "click", kind: "user_input", tag: "old-card-tag",
      interactionId: "old-card", principalId: "owner", conversationKey: "room", feedback: [], occurredAt: "2026-12-02T00:00:00Z" })
    expect(enqueueProactiveReplies).toHaveBeenCalledExactlyOnceWith([expect.objectContaining({ message: { type: "text", content: expired } })])
    expect(acknowledgeReceipt).toHaveBeenCalledExactlyOnceWith("click")
    expect(await remote.resolveAnswer({ principalId: "owner", conversationKey: "room", argument: "010203 1" })).toBe(expired)
    host.boardAnswerQuestion(f.work.id, f.task.id, responseFor(f.request.requestId))
    expect(await card()).toBe("该问题已在桌面或招乎处理完成。")
  })

  it.each(["done", "cancelled", "deleted"] as const)("B02 revokes unanswered requests when the work is %s", action => {
    const f = fixture()
    f.persist()
    const work = f.store.getBoardWork(f.work.id)
    if (action === "deleted") {
      f.store.beginWorkDeletion({ botId: work.botId, workId: work.id, threadId: work.threadId, version: work.version, incarnation: null })
    } else {
      expect(f.store.transitionBoardStatusWithCas(work.id, work.boardEpoch, "blocked", action, { bumpEpoch: true })).toBe(true)
    }
    expect(f.store.getWorkUserInputByRequestId(f.request.requestId)?.state).toBe("revoked")
    expect(f.store.getPendingWorkUserInput(f.work.id)).toBeUndefined()
  })
})

it("lets the original group answer an App-only question and resumes its live independent task once", async () => {
  const db = new NativeSqliteAdapter(new DatabaseSync(":memory:"))
  cleanups.push(() => db.close())
  const store = new BotStore(db)
  const bot = store.create({ name: "核对助手", instructions: "", color: "#123456", modelRef: null })
  const binding = store.imGateway.register("realm", "owner", {
    id: "group", botId: bot.id, kind: "group", label: "交付组", version: 1, state: "active",
    conversationKey: "room", expiresAt: "2099-01-01T00:00:00Z", createdAt: "2026-12-02T00:00:00Z"
  })
  store.im.importImBinding({ id: binding.id, botId: bot.id, kind: "group", label: "交付组", channelKey: "room", version: 1 })
  const main = store.sendAppGroupConversation(bot.id, binding.id, "start", "检查交付情况", "app")
  store.transition(main.id, "running")
  const { task, work } = store.createWork({ botId: bot.id, operationId: "check", title: "核对交付", goal: "完成核对" },
    { taskId: main.id, callId: "create", key: "check" })
  store.settle(main.id, "completed", null, "开始核对")
  const { remote, publish } = remoteQuestions()
  cleanups.push(botInteractionRoutes.setTransport(() => true))
  const resumed = vi.fn()
  const host = new LocalBotHost(store, {
    onAvailable: () => () => {}, subscribeWorkQuestionChanges: subscribeDesktopUserInputChanges,
    bindWorkUserInputResponse, pendingUserInput: run => getPendingUserInputForThread(run.threadId),
    acquire: (_bot, run) => {
      claimLocalThreadRunLease({ threadId: run.threadId, owner: "bot", runId: run.id })
      return { release: () => releaseLocalThreadRunLease(run.threadId, "bot", run.id), execute: async (signal, waiting) => {
        if (run.id === task.id) {
          waiting(true)
          resumed(await requestUserInput({ threadId: run.threadId, questions, abortSignal: signal, allowDeferredRenderer: true }))
          waiting(false)
        }
        return { state: "completed" }
      } }
    }
  })
  cleanups.push(() => host.stop())
  await vi.waitFor(() => expect(host.boardPendingQuestion(work.id)).not.toBeNull())
  const { request } = host.boardPendingQuestion(work.id)!
  const source = host.pendingQuestionGroupTarget(task.id, request.requestId)!
  expect(source.target.id).toBe(binding.id)
  expect(host.pendingQuestionGroupTarget(main.id, request.requestId)).toBeNull()
  expect(host.pendingQuestionGroupTarget(task.id, "obsolete-question")).toBeNull()
  expect(publish).not.toHaveBeenCalled()
  const share = () => remote.shareGroupQuestion(source.request, source.target,
    () => !!host.pendingQuestionGroupTarget(task.id, request.requestId), true)
  expect(await share()).toBe("sent")
  expect(publish).toHaveBeenCalledOnce()
  expect(await remote.resolveCardAnswers({ requestId: request.requestId, principalId: "owner",
    conversationKey: "room", feedback: [{ key: "q0", value: "0" }] })).toContain("任务将继续")
  await vi.waitFor(() => expect(resumed).toHaveBeenCalledExactlyOnceWith(expect.objectContaining(responseFor(request.requestId))))
  expect(await share()).toBeNull()
})
