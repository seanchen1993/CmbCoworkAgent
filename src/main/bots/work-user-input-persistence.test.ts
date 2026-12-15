import { DatabaseSync } from "node:sqlite"
import { afterEach, expect, it, vi } from "vitest"
import { NativeSqliteAdapter } from "../db/native-sqlite-adapter"
import { claimLocalThreadRunLease, releaseLocalThreadRunLease } from "../agent/thread-run-lease"
import { BotStore } from "./store"
import { LocalBotHost } from "./host"
import type { UserInputResponse } from "../types"
import {
  bindWorkUserInputResponse, getPendingUserInputForThread, requestUserInput,
  subscribeDesktopUserInputChanges
} from "../services/user-input"
import { botInteractionRoutes } from "../services/im/bot-interaction-route"
import { ImRemoteUserInputService, imRemoteUserInputService } from "../services/im/remote-user-input-service"

vi.mock("electron", () => ({ BrowserWindow: { getAllWindows: () => [] }, app: { getPath: () => "/tmp/vitest-home" } }))
vi.mock("../app-attention-events", () => ({ emitAppAttention: vi.fn() }))
imRemoteUserInputService.dispose()
const questions = [{ id: "value", header: "任务参数", question: "采用哪个方案？", options: [{ label: "方案甲", description: "完成检查" }] }]
const responseFor = (requestId: string): UserInputResponse => ({
  requestId,
  answers: { value: { type: "option", questionId: "value", optionIndex: 0, ...questions[0].options[0] } }
})
const cleanups: (() => void | Promise<void>)[] = []
afterEach(async () => {
  for (const close of cleanups.splice(0).reverse()) await close()
})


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
  const pending = () => host.pendingWorkQuestions(bot.id, binding.id, work.id).find(row => row.kind === "question")
  await vi.waitFor(() => expect(pending()).toBeDefined())
  const { request } = pending()!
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
