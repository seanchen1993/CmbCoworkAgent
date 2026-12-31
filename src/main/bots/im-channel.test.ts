import { createHash } from "node:crypto"
import { createBotGroupMessageTool, createBotSetReplyMentionsTool, createGroupMemberSearchTool } from "./group-delivery"
import { ImDeliveryOrder, nextImDeliveryOrder } from "../services/im/delivery-order"
import { ImEventStore } from "../services/im/event-store"
import { ensureImServiceSchema } from "../services/im/schema"
import { ImReplyClient } from "../services/im/reply-client"
import { unavailableImGatewayClient, type ImCardSubmissionResult } from "../services/im/gateway-client"
import { ImCardPublisher } from "../services/im/card-publisher"
import { buildImProactiveReplies } from "../services/im/reply-segmentation"
import type { BotWorkHistoryPort } from "../../shared/bots/work-history"
import { botMemoryContext } from "../../shared/bots/memory-scope"
import { mkdtemp, writeFile, readFile, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { execFileSync } from "node:child_process"
import type { BotWorkWorkspacePort } from "../../shared/bots/work"
import { DatabaseSync } from "node:sqlite"
import assert from "node:assert/strict"
import { afterEach, describe, expect, it, vi } from "vitest"
import { NativeSqliteAdapter } from "../db/native-sqlite-adapter"
import { BotStore } from "./store"
import { LocalBotHost, type BotRunLease, type BotRunPort } from "./host"
import { claimLocalThreadRunLease, releaseLocalThreadRunLease } from "../agent/thread-run-lease"
import { ImCardReceiptRouter } from "../services/im/card-receipt-router"
import { ImCardInteractionStore } from "../services/im/card-interaction-store"
import { BotImChannelService, type BotImGatewayClient } from "../services/im/bot-channel-service"
import { ImGatewayCommandError } from "../services/im/gateway-ws-client"
import { BotImGatewayStore, botImScopeId } from "./im-gateway-store"
import {
  APP_GROUP_MESSAGE_PREFIX,
  botImCardRoute,
  assertBotImBinding,
  assertBotImEvent,
  imFileScope,
  type BotImBinding,
  type BotImEvent
} from "../../shared/bots/im-channel"
import type { BotTask } from "../../shared/bots/contracts"
import { BOT_ROUTINE_SILENT } from "../../shared/bots/routine-silence"
import { buildBotPrompt } from "./prompt"
import { HumanMessage } from "@langchain/core/messages"
import { prepareBotTurnInput } from "../agent/bot-turn-context"
import { parseBotMockSource } from "./mock-channel-validation"
import { canSteerBotTask } from "./continuation"
import { HOOK_AGENT_OWNER_METADATA_KEY } from "../hooks/execution-context"
import { BOT_EVENTS } from "../../shared/bots/telemetry"
import { botTraceForTask } from "./trace-attribution"
import { createBotWorkTools } from "./work-tools"
import { createBotScheduleTools } from "./tools"

import { botInteractionRoutes } from "../services/im/bot-interaction-route"
import { ImRemoteUserInputService, imRemoteUserInputService } from "../services/im/remote-user-input-service"
import { requestUserInput, getPendingUserInputForThread, submitUserInputResponse, cancelUserInputsForThread,
  subscribeDesktopUserInputChanges, bindWorkUserInputResponse } from "../services/user-input"
vi.mock("electron", () => ({ app: { getPath: () => tmpdir() }, BrowserWindow: { getAllWindows: () => [] } }))
vi.mock("../app-attention-events", () => ({ emitAppAttention: vi.fn() }))
imRemoteUserInputService.dispose()
const interactionCommand = vi.hoisted(() => vi.fn(async () => undefined))
vi.mock("../services/im/bot-interaction-command", () => ({
  handleBotImInteractionCommand: interactionCommand
}))
const cleanups: (() => Promise<void>)[] = []
afterEach(async () => {
  try {
    for (const close of cleanups.splice(0)) await close()
  } finally {
    vi.useRealTimers()
  }
})
const eventually = async (condition: () => boolean) => {
  const until = Date.now() + 4500
  while (!condition()) {
    if (Date.now() > until) throw new Error("condition timed out")
    await new Promise((r) => setTimeout(r, 10))
  }
}
function ageTaskHistory(db: NativeSqliteAdapter, bot: Pick<BotTask, "botId" | "threadId">) {
  const now = Date.now(), expired = now - 31 * 86_400_000
  db.run("UPDATE bot_tasks SET updated_at=?,created_at=?", [expired, expired])
  db.run(`WITH RECURSIVE tail(i) AS (VALUES(1) UNION ALL SELECT i+1 FROM tail WHERE i<100)
    INSERT INTO bot_tasks (id,bot_id,request_id,message,state,created_at,updated_at,thread_id,origin_json)
    SELECT 'task-'||i,?,'request-'||i,'tail','completed',?,?,?,'{"kind":"user"}' FROM tail`,
    [bot.botId, now, now, bot.threadId])
}

function fixture(
  execute?: (
    task: BotTask,
    host: LocalBotHost,
    signal: AbortSignal,
    waiting: (value: boolean) => void
  ) => ReturnType<BotRunLease["execute"]>,
  externalBindingId?: string,
  available: () => boolean = () => true,
  workspaces?: BotWorkWorkspacePort,
  workHistory?: BotWorkHistoryPort,
  concurrency = 2,
  workRuntimeStatus?: BotRunPort["workRuntimeStatus"],
  routinePublisher?: BotRunPort["scheduleObservationPublication"],
  contexts?: Pick<BotRunPort,"reviewGroupUpdate" | "withContextTransition" | "validateContextProject" | "availableProjectPage" | "availableProjects" | "privateChatHistory" | "privateChatBoundary" | "groupWorkspaceCopy" | "boardProjects" | "prepareProjectMainThread" | "pendingUserInput" | "subscribeWorkQuestionChanges" | "bindWorkUserInputResponse">
) {
  const db = new NativeSqliteAdapter(new DatabaseSync(":memory:")),
    store = new BotStore(db)
  const bot = store.create({
    name: "IM Bot",
    instructions: "Write text",
    color: "#123456",
    modelRef: null
  })
  const calls: BotTask[] = [],
    errors: unknown[] = []
  const steering: Pick<BotRunLease, "steer" | "hasPendingWorkCommit"> = {}
  const cancelBackground = vi.fn(async (_threadId: string) => {})
  const cancelBackgroundCommands = vi.fn(async (_ids: readonly string[]) => {})
  const cancelWorkflowInstances = vi.fn(async (runs: readonly import("../agent/workflow/run-manager").WorkflowRunReference[]) => {
    for (const run of runs) host.retireWorkflow(run)
  })
  const host: LocalBotHost = new LocalBotHost(
    store,
    {
      ...contexts,
      workspaces,
      workHistory,
      workRuntimeStatus,
      scheduleObservationPublication: routinePublisher,
      cancelBackground,
      cancelBackgroundCommands,
      cancelWorkflowInstances,
      onAvailable: () => () => {},
      acquire: (_bot, task) =>
        available()
          ? {
              ...steering,
              release: () => undefined,
              execute: async (signal, waiting) => {
                calls.push(task)
                if (task.mockSource) host.mockExecution(task)
                return execute
                  ? execute(task, host, signal, waiting)
                  : { state: "completed", result: `reply:${task.message}` }
              }
            }
          : null
    },
    concurrency,
    (error) => errors.push(error),
    routinePublisher ? (input, from) => input.runAt ?? new Date(from.getTime() + 300_000).toISOString() : undefined
  )
  const remote = new Map<string, BotImBinding>()
  const createOperations = new Map<string, string>()
  let sequence = 0
  const client = {
    getStatus: () => ({ principalId: "owner" }) as ReturnType<BotImGatewayClient["getStatus"]>,
    supportsBotChannel: () => true,
    supportsMarkdownReplies: vi.fn(() => false),
    supportsGroupCreation: vi.fn(() => false),
    botBindingCommand: vi.fn<BotImGatewayClient["botBindingCommand"]>(
      async (command, operationId) => {
        if (command.action === "list")
          return {
            items: [...remote.values()].filter((binding) => binding.botId === command.botId),
            before: null
          }
        if (command.action === "create_group") {
          const prior = remote.get(command.bindingId)!
          if (prior.instruction || prior.state !== "pending" || prior.version !== command.expectedVersion)
            throw new Error("Unexpected grant")
          const group: BotImBinding = {
            ...prior, state: "active", peerLabel: command.groupName, conversationKey: "group-" + command.bindingId
          }
          remote.set(group.id, group)
          return group
        }
        if (command.action === "resume_work") return remote.get(command.bindingId)!
        if (command.action === "revoke") {
          const result = {
            ...remote.get(command.bindingId)!,
            version: command.expectedVersion + 1,
            state: "revoked" as const
          }
          remote.set(result.id, result)
          return result
        }
        const known = operationId && createOperations.get(operationId)
        if (known) return remote.get(known)!
        sequence++
        const binding: BotImBinding = {
          id: externalBindingId ?? `binding-${sequence}`,
          botId: command.botId,
          kind: command.kind,
          label: command.label,
          version: 1,
          state: "pending",
          conversationKey: null,
          createdAt: new Date().toISOString(),
          expiresAt: new Date(Date.now() + 600000).toISOString(),
          ...(command.provision ? {} : { instruction: "/绑定Bot abcdefghijklmnopqrstuvwx" })
        }
        remote.set(binding.id, binding)
        if (operationId) createOperations.set(operationId, binding.id)
        return binding
      }
    ),
    sendAcknowledgement: vi.fn<BotImGatewayClient["sendAcknowledgement"]>(async () => {}),
    acquireBotPermit: vi.fn<BotImGatewayClient["acquireBotPermit"]>(async () => ({
      status: "granted",
      expiresAt: new Date(Date.now() + 90000).toISOString(),
      leaseId: "lease"
    })),
    renewBotPermit: vi.fn<BotImGatewayClient["renewBotPermit"]>(async () => ({
      status: "granted",
      expiresAt: new Date(Date.now() + 90000).toISOString(),
      leaseId: "lease"
    })),
    submitReply: vi.fn<BotImGatewayClient["submitReply"]>(async () => ({ state: "accepted" }))
  } satisfies BotImGatewayClient
  const service = new BotImChannelService(
    client,
    "realm",
    () => host,
    (error) => errors.push(error),
    () => false
  )
  service.start()
  cleanups.push(async () => {
    service.stop()
    await host.stop()
    db.close()
  })
  const binding = async (kind: "dm" | "group" = "group", selection?: { mode: "connect_current" | "independent" }) => {
    const value = await service.create(bot.id, kind, `create-${sequence}`, undefined, selection)
    const active: BotImBinding = { ...value, state: "active", conversationKey: `convo-${value.id}` }
    delete active.instruction
    remote.set(value.id, active)
    await service.list(bot.id)
    return active
  }
  const event = (binding: BotImBinding, id = "event", text = "Hello"): BotImEvent => ({
    route: {
      bindingId: binding.id,
      botId: bot.id,
      kind: binding.kind,
      label: binding.label,
      version: binding.version,
      senderId: "member-a"
    },
    event: {
      schemaVersion: 1,
      eventId: id,
      platformMessageId: `platform-${id}`,
      principalId: "owner",
      conversationKey: binding.conversationKey!,
      conversationSeq: 1,
      message: { type: "text", text },
      occurredAt: new Date().toISOString(),
      redelivered: false,
      lease: { id: "lease", expiresAt: new Date(Date.now() + 90000).toISOString() }
    }
  })
  return {
    db,
    store,
    bot,
    host,
    steering,
    calls,
    errors,
    service,
    client,
    binding,
    event,
    remote,
    cancelBackground,
    cancelBackgroundCommands,
    cancelWorkflowInstances
  }
}

async function ownerGroupFixture(mode: "independent" | "connect_current", execute: Parameters<typeof fixture>[0]) {
  const f = fixture(execute, undefined, undefined, undefined, undefined, 2, undefined, undefined, {
    withContextTransition: async (_bot, _thread, apply) => apply("native/1")
  })
  const dm = await f.binding("dm")
  const pending = await f.service.create(f.bot.id, "group", "group-channel", undefined, { mode })
  const group = { ...pending, state: "active" as const, conversationKey: "group", instruction: undefined }
  f.remote.set(group.id, group)
  await f.service.list(f.bot.id)
  const id = botImScopeId("realm", "owner", group.id)
  if (mode === "independent") await f.host.movePersonal(dm, { id, version: group.version })
  return { f, group, dm, id }
}

function simulateFileDelivery(client: BotImGatewayClient) {
  const finished: string[] = [],
    routes: string[] = []
  let offset = 0
  Object.assign(client, {
    supportsBotFiles: () => true,
    supportsBotFileReceipts: () => true,
    botFileCommand: async (request: import("../../shared/bots/im-file").BotImFileCommand) => {
      if (request.action === "begin") {
        routes.push(request.conversationKey)
        offset = 0
        return { state: "uploading", uploadId: request.deliveryId, offset }
      }
      if (request.action === "chunk") {
        offset += Buffer.from(request.data, "base64").length
        return { state: "uploading", uploadId: request.uploadId, offset }
      }
      if (request.action === "status")
        return {
          state: "receipts",
          receipts: request.deliveries.map((item) => ({
            deliveryId: item.deliveryId,
            state: "sent",
            version: 1
          }))
        }
      if (request.action === "finish") finished.push(request.uploadId)
      return { state: "accepted" }
    }
  })
  return { finished, routes }
}

describe("IM permit concurrency", () => {
  const grant = (leaseId = "lease") => ({
    status: "granted" as const, expiresAt: new Date(Date.now() + 90_000).toISOString(), leaseId
  })
  function pause() {
    let resume!: () => void
    const wait = new Promise<void>(resolve => { resume = resolve })
    return { wait, resume }
  }

  async function waitingWork(options: { cards?: ImCardPublisher; pauseAtCheckpoint?: boolean } = {}) {
    let workId = "", taskId = "", followId = ""
    const answers: string[] = []
    const remote = new ImRemoteUserInputService({
      getSettings: () => ({ enabled: true }) as never, getThread: () => null,
      cards: options.cards,
      conversations: { getReplyMode: () => options.cards ? "card" : "text" } as never
    })
    cleanups.push(async () => remote.dispose())
    const f = fixture(async (task, host, signal, waiting) => {
      if (!task.workId) {
        f.store.recordPreparedInput(task.id, task.message)
        const source = { taskId: task.id, callId: "work", key: "work" }
        if (!workId) {
          workId = (await host.createWork({
            botId: task.botId, operationId: "audit", title: "核对", goal: "核对"
          }, source)).work.id
        } else followId = host.sendWork(source, workId, "补充说明").id
        return { state: "completed", result: "收到" }
      }
      if (task.origin.kind !== "work" || task.origin.dispatch !== "create") {
        answers.push("follow")
        return { state: "completed", result: "已补充" }
      }
      taskId = task.id
      const threadId = task.threadId
      claimLocalThreadRunLease({ threadId, owner: "bot", runId: task.id })
      const release = botInteractionRoutes.register({
        threadId, kind: "group", realm: "realm", principalId: "owner", conversationKey: group.conversationKey!,
        prefix: "核对", workId, durableBindingId: task.mockSource!.bindingId,
        ...botImCardRoute(group, host.imGateway.event(task.mockSource!.eventId!)!.payload.event.eventId),
        isCurrent: () => {
          if (signal.aborted || !host.groupReplyAllowed(task)) return false
          try { host.mockExecution(task); return true } catch { return false }
        },
        isQuestionSuspended: requestId => host.isImQuestionSuspended(task.id, requestId),
        sendAppApprovalNotice: () => false,
        sendQuestionText: async (id, text) => host.sendGroupInteraction(task.id, id, text)
      })
      try {
        waiting(true)
        const response = await requestUserInput({ threadId, requestId: task.id, allowDeferredRenderer: true,
          questions: ["one", "two"].map(id => ({
            id, header: "确认", question: "继续吗？", options: [{ label: "继续", description: "继续" }]
          })), abortSignal: signal })
        await host.waitForImWorkPermission(task.id, signal)
        waiting(false)
        host.mockExecution(task)
        answers.push(...Object.keys(response.answers))
        if (options.pauseAtCheckpoint) {
          host.recordWorkModelBoundary(task.id, "after-answer", [])
          await new Promise(resolve => signal.addEventListener("abort", resolve, { once: true }))
          signal.throwIfAborted()
        }
        return { state: "completed", result: "已核对" }
      } finally {
        release()
        releaseLocalThreadRunLease(threadId, "bot", task.id)
      }
    }, undefined, () => true, undefined, undefined, 2, undefined, undefined, {
      pendingUserInput: task => getPendingUserInputForThread(task.threadId),
      subscribeWorkQuestionChanges: subscribeDesktopUserInputChanges, bindWorkUserInputResponse
    })
    const service = f.service as unknown as { pump(): Promise<void>; syncBindings(): Promise<void>; timer: ReturnType<typeof setInterval> }
    clearInterval(service.timer)
    Object.assign(f.client, { supportsBotCards: () => !!options.cards, supportsWorkRestart: () => true })
    Object.assign(f.steering, { canHoldImWait: () => true })
    const group = await f.binding()
    f.client.acquireBotPermit.mockResolvedValueOnce({ ...grant(), expiresAt: new Date(Date.now() + 50_000).toISOString() })
    await f.service.receive(f.event(group, "original", "请核对"))
    const question = () => workId ? f.store.getPendingWorkUserInput(workId) : undefined
    await eventually(() => Boolean(question()?.imProgress))
    const respond = (code: string) => remote.resolveAnswer({
      principalId: "owner", botSenderId: "other", conversationKey: group.conversationKey!, argument: code + " 1"
    })
    const follow = async () => {
      await f.service.receive(f.event(group, "follow", "请转交补充说明"))
      await eventually(() => Boolean(followId))
      return followId
    }
    return { ...f, group, workId, taskId, answers, remote, serviceLoop: service, respond, question, follow }
  }

  it.each(["card", "code", "revoked"] as const)("keeps an in-flight question only for its resumed group (%s)", async via => {
    const ack = Promise.withResolvers<ImCardSubmissionResult>()
    let online = true
    const sendCard = vi.fn(() => ack.promise)
    const cards = new ImCardPublisher({
      gateway: { ...unavailableImGatewayClient, isAuthenticated: () => online, sendCard,
        updateCard: async () => ({ state: "accepted" }) },
      interactions: new ImCardInteractionStore(), isThreadLive: () => true, usesTextReplies: () => false
    })
    const f = await waitingWork({ cards })
    await eventually(() => sendCard.mock.calls.length === 1)
    const { requestId, imProgress } = f.question()!
    online = false
    Object.assign(f.client, { supportsBotCards: () => online })
    f.service.disconnected()
    ack.resolve({ state: "rejected", reasonCode: "DESKTOP_OFFLINE", resultUnknown: true })
    await new Promise(resolve => setImmediate(resolve))
    expect(await f.respond(imProgress!.code)).not.toContain("已记录")
    if (via === "revoked") await f.service.leaseRevoked("original")
    online = true
    const resend = () => f.remote.resendPendingAsText(f.group.conversationKey!)
    if (via === "code") expect(await resend()).toEqual({ resent: 0, failed: 1 })
    await f.serviceLoop.syncBindings()
    if (via === "code") {
      expect(await resend()).toEqual({ resent: 1, failed: 0 })
      expect(await resend()).toEqual({ resent: 0, failed: 0 })
      expect(await f.respond(imProgress!.code)).toContain("已记录第 1 题")
      expect(await f.respond(f.question()!.imProgress!.code)).toContain("已从招乎提交回答")
    } else {
      const result = await f.remote.resolveCardAnswers({ requestId, principalId: "owner",
        conversationKey: f.group.conversationKey!, feedback: [{ key: "q0", value: "0" }, { key: "q1", value: "0" }] })
      if (via === "revoked") {
        expect(result).not.toContain("已从招乎提交回答")
        expect(f.answers).toEqual([])
        return
      }
      expect(result).toContain("已从招乎提交回答")
    }
    await eventually(() => f.answers.length === 2)
    expect(sendCard).toHaveBeenCalledTimes(1)
    expect(f.answers).toEqual(["one", "two"])
  })

  it.each(["legacy", "resume", "upgrade", "disconnect"] as const)("revalidates a resumed wait after quitting at a checkpoint (%s)", async mode => {
    const f = await waitingWork({ pauseAtCheckpoint: true })
    f.service.disconnected()
    await f.serviceLoop.syncBindings()
    await f.respond(f.question()!.imProgress!.code)
    await f.respond(f.question()!.imProgress!.code)
    await eventually(() => f.answers.length === 2)
    f.service.prepareAppQuit()
    const stopped = f.host.stop()
    f.service.stop()
    await stopped
    expect(f.store.getTask(f.taskId).state).toBe("queued")
    if (mode === "upgrade") f.db.run("ALTER TABLE bot_im_local_execution DROP COLUMN session_only")
    const store = new BotStore(f.db)
    const host = new LocalBotHost(store, { acquire: () => null, onAvailable: () => () => {} })
    const supported = mode === "resume" || mode === "disconnect"
    Object.assign(f.client, { supportsWorkRestart: () => supported })
    const channel = new BotImChannelService(f.client, "realm", () => host)
    try {
      f.client.botBindingCommand.mockClear()
      await (channel as unknown as { syncBindings(): Promise<void> }).syncBindings()
      const resumes = f.client.botBindingCommand.mock.calls.filter(([cmd]) => cmd.action === "resume_work")
      expect(resumes).toHaveLength(supported ? 1 : 0)
      expect(store.getTask(f.taskId).state).toBe(supported ? "queued" : "failed")
      expect(store.nextQueued([])?.id).toBe(supported ? f.taskId : undefined)
      if (mode === "disconnect") {
        channel.disconnected()
        Object.assign(f.client, { supportsWorkRestart: () => false })
        await (channel as unknown as { syncBindings(): Promise<void> }).syncBindings()
        expect(store.getTask(f.taskId).state).toBe("failed")
        expect(store.nextQueued([])).toBeFalsy()
      }
      if (mode === "resume") {
        new BotImGatewayStore(f.db)
        store.im.setOnline(f.bot.id, botImScopeId("realm", "owner", f.group.id), true)
        expect(store.nextQueued([])).toBeFalsy()
      }
    } finally {
      channel.stop()
      await host.stop()
    }
  })

  it.each(["disconnect", "timeout"] as const)("preserves a group question and a queued Bot follow-up across %s", async loss => {
    const f = await waitingWork()
    const first = f.question()!
    expect(await f.respond(first.imProgress!.code)).toContain("已记录第 1 题")
    const second = f.question()!.imProgress!.code
    const follow = await f.follow()
    if (loss === "timeout")
      f.client.renewBotPermit.mockResolvedValueOnce({ status: "denied", reasonCode: "DESKTOP_OFFLINE" })
    await f.serviceLoop.pump()
    await f.serviceLoop.pump()
    expect(f.client.sendAcknowledgement.mock.calls.filter(([ack]) => ack.type === "waiting_desktop"))
      .toEqual([[{ type: "waiting_desktop", eventId: "original", leaseId: "lease" }]])
    if (loss === "disconnect") f.service.disconnected()
    expect(f.store.getTask(f.taskId).state).toBe("waiting_user")
    expect(f.store.getTask(follow).state).toBe("queued")
    expect(f.question()?.requestId).toBe(first.requestId)
    expect(() => f.host.mockExecution(f.store.getTask(f.taskId))).toThrow()
    await f.serviceLoop.syncBindings()
    expect(f.client.botBindingCommand.mock.calls.map(([command]) => command).filter(c => c.action === "resume_work"))
      .toHaveLength(loss === "disconnect" ? 2 : 1)
    f.service.disconnected()
    await f.serviceLoop.syncBindings()
    expect(f.question()?.imProgress?.code).toBe(second)
    expect(await f.respond(second)).toContain("已从招乎提交回答")
    await eventually(() => f.store.getTask(follow).state === "completed")
    expect(await f.respond(second)).not.toContain("已从招乎提交回答")
    expect(f.answers).toEqual(["one", "two", "follow"])
    expect(f.errors).toEqual([])
  })

  it.each(["revoked", "superseded", "denied", "wrong-group", "legacy"] as const)("fences group wait on %s", async mode => {
    const f = await waitingWork()
    if (mode === "superseded") Object.assign(f.client, { isReconnectBlocked: () => true })
    if (mode === "legacy") Object.assign(f.client, { supportsWorkRestart: () => false })
    f.service.disconnected()
    if (mode === "revoked") await f.service.leaseRevoked("original")
    if (mode === "denied" || mode === "wrong-group") {
      const command = f.client.botBindingCommand.getMockImplementation()!
      f.client.botBindingCommand.mockImplementation(async (input, key) => {
        if (input.action !== "resume_work") return command(input, key)
        if (mode === "wrong-group") return { ...f.group, conversationKey: "another-room" }
        throw new ImGatewayCommandError("denied", { reasonCode: "WORK_RESUME_DENIED" })
      })
    }
    await f.serviceLoop.syncBindings()
    await eventually(() => f.store.getTask(f.taskId).state !== "waiting_user")
    if (mode === "legacy") {
      expect(f.question()?.taskId).toBe(f.taskId)
      expect(f.question()?.imProgress).toBeUndefined()
      expect(f.answers).toEqual([])
      f.host.boardAnswerQuestion(f.workId, f.taskId, {
        requestId: f.question()!.requestId,
        answers: {
          one: { questionId: "one", type: "other", text: "继续" },
          two: { questionId: "two", type: "other", text: "确认" }
        }
      })
      await eventually(() => f.answers.length === 1)
      expect(f.question()).toBeUndefined()
      expect(f.calls.filter(t => t.origin.kind === "work" && t.origin.resumedUserInput)).toHaveLength(1)
    } else {
      expect(f.store.getTask(f.taskId).state).toBe("cancelled")
      expect(f.answers).toEqual([])
    }
    expect(f.errors).toEqual([])
  })

  it("does not accept a stale grant during a second outage or run a cancelled question", async () => {
    const f = await waitingWork()
    const gate = pause()
    const command = f.client.botBindingCommand.getMockImplementation()!
    let renewing = false
    f.client.botBindingCommand.mockImplementation(async (input, key) => {
      if (input.action === "resume_work") { renewing = true; await gate.wait }
      return command(input, key)
    })
    f.service.disconnected()
    const restore = f.serviceLoop.syncBindings()
    await eventually(() => renewing)
    f.service.disconnected()
    gate.resume()
    await restore
    expect(f.question()?.taskId).toBe(f.taskId)
    expect(() => f.host.mockExecution(f.store.getTask(f.taskId))).toThrow()
    f.host.cancel(f.taskId)
    await eventually(() => f.store.getTask(f.taskId).state === "cancelled")
    await f.serviceLoop.syncBindings()
    expect(f.answers).toEqual([])
    expect(f.errors).toEqual([])
  })

  it("does not send a wait acknowledgement while a sibling is executing", async () => {
    const f = await waitingWork()
    const original = f.store.getTask(f.taskId)
    const tasks = f.host.imGateway.pendingEventTasks.bind(f.host.imGateway)
    const read = vi.spyOn(f.host.imGateway, "pendingEventTasks")
    read.mockImplementationOnce(id => [...tasks(id), { id: "sibling", state: "running", workId: original.workId }])
    await f.serviceLoop.pump()
    expect(f.client.sendAcknowledgement.mock.calls.some(([ack]) => ack.type === "waiting_desktop")).toBe(false)
    read.mockRestore()
    expect(f.errors).toEqual([])
  })

  it.each([true, false])("rechecks the event before releasing a pending local approval, allowed=%s", async allowed => {
    const decision = pause(), actions: string[] = []
    let current!: BotTask
    const f = fixture(async (task, host, signal, waiting) => {
      if (!task.workId) {
        f.store.recordPreparedInput(task.id, task.message)
        await host.createWork({ botId: task.botId, operationId: "new", title: "操作", goal: "核对" },
          { taskId: task.id, key: "start", callId: "start" })
        return { state: "completed", result: "已交办" }
      }
      current = task
      waiting(true)
      await decision.wait
      await host.waitForImWorkPermission(task.id, signal)
      host.mockExecution(task)
      waiting(false)
      actions.push("approved")
      return { state: "completed", result: "完成" }
    })
    Object.assign(f.steering, { approvalRequestIds: new Set(["approval"]), canHoldImWait: () => true })
    Object.assign(f.client, { supportsWorkRestart: () => true })
    const group = await f.binding()
    const service = f.service as unknown as { syncBindings(): Promise<void>; timer: ReturnType<typeof setInterval> }
    clearInterval(service.timer)
    await f.service.receive(f.event(group, "approval"))
    await eventually(() => Boolean(current))
    f.service.disconnected()
    decision.resume()
    await new Promise(resolve => setImmediate(resolve))
    expect(actions).toEqual([])
    if (!allowed) await f.service.leaseRevoked("approval")
    await service.syncBindings()
    await eventually(() => f.store.getTask(current.id).state === (allowed ? "completed" : "cancelled"))
    expect(actions).toEqual(allowed ? ["approved"] : [])
    expect(f.errors).toEqual([])
  })

  it.each([["dm", "desktop"], ["group", "desktop"], ["dm", "card"], ["group", "card"]] as const)(
    "keeps the original %s main question until the gateway authorizes its %s answer", async (kind, method) => {
      const publish = vi.fn(async () => ({}))
      const remote = new ImRemoteUserInputService({
        getSettings: () => ({ enabled: true }) as never, getThread: () => null,
        conversations: { getReplyMode: () => "card" } as never,
        cards: { publish, interactions: { findByRequestRef: () => null }, resolveDetached: vi.fn() } as never
      })
      cleanups.push(async () => remote.dispose())
      let current!: BotTask
      const answers: string[] = []
      const f = fixture(async (task, host, signal, waiting) => {
        current = task
        const threadId = task.threadId
        claimLocalThreadRunLease({ threadId, owner: "bot", runId: task.id })
        const release = botInteractionRoutes.register({
          threadId, kind, realm: "realm", principalId: "owner", conversationKey: binding.conversationKey!,
          prefix: "核对", botEventId: "question",
          isCurrent: () => !signal.aborted && Boolean(host.mockExecution(task))
        })
        try {
          waiting(true)
          const response = await requestUserInput({
            threadId, requestId: task.id, allowDeferredRenderer: true, abortSignal: signal,
            questions: [{ id: "choose", header: "确认", question: "继续吗？",
              options: [{ label: "继续", description: "继续" }] }]
          })
          await host.waitForImWorkPermission(task.id, signal)
          waiting(false)
          host.mockExecution(task)
          answers.push(...Object.keys(response.answers))
          return { state: "completed", result: "已核对" }
        } finally {
          release()
          releaseLocalThreadRunLease(threadId, "bot", task.id)
        }
      }, undefined, () => true, undefined, undefined, 2, undefined, undefined, {
        pendingUserInput: task => getPendingUserInputForThread(task.threadId)
      })
      const service = f.service as unknown as { pump(): Promise<void>; timer: ReturnType<typeof setInterval> }
      clearInterval(service.timer)
      Object.assign(f.client, { supportsWorkRestart: () => true, supportsBotCards: () => true })
      Object.assign(f.steering, { canHoldImWait: () => true })
      const binding = await f.binding(kind)
      await f.service.receive(f.event(binding, "question"))
      await eventually(() => publish.mock.calls.length === 1)
      await service.pump()
      expect(f.client.sendAcknowledgement).toHaveBeenCalledWith({
        type: "waiting_desktop", eventId: "question", leaseId: "lease"
      })
      const pending = getPendingUserInputForThread(current.threadId)!
      expect(current.workId).toBeFalsy()
      f.service.disconnected()
      expect(getPendingUserInputForThread(current.threadId)?.requestId).toBe(pending.requestId)
      expect(f.store.getTask(current.id).state).toBe("waiting_user")
      expect(() => f.host.mockExecution(current)).toThrow()
      if (method === "desktop") expect(submitUserInputResponse({
        requestId: pending.requestId, answers: { choose: { questionId: "choose", type: "other", text: "确认" } }
      }, { desktopMainFrame: true })).toBe(true)
      await new Promise(resolve => setImmediate(resolve))
      expect(answers).toEqual([])
      await Promise.all([f.service.recoverPendingInteractions(), f.service.recoverPendingInteractions(binding.conversationKey!)])
      if (method === "card") {
        const answer = () => remote.resolveCardAnswers({ requestId: pending.requestId, principalId: "owner",
          conversationKey: binding.conversationKey!, feedback: [{ key: "q0", value: "0" }] })
        expect(await answer()).toContain("已从招乎提交回答")
        expect(await answer()).not.toContain("已从招乎提交回答")
      }
      await eventually(() => f.store.getTask(current.id).state === "completed")
      expect(publish).toHaveBeenCalledTimes(1)
      expect(answers).toEqual(["choose"])
      expect(f.client.botBindingCommand.mock.calls.filter(([c]) => c.action === "resume_work")).toHaveLength(1)
      expect(f.errors).toEqual([])
    })

  it("keeps an unrequested permit retryable across disconnect during group activation", async () => {
    const gate = pause()
    let activating = false
    const f = fixture(undefined, undefined, () => false, undefined, undefined, 2, undefined, undefined, {
      withContextTransition: async (_bot, _thread, commit) => {
        if (activating) await gate.wait
        return commit("native/1")
      }
    })
    const pending = await f.service.create(f.bot.id, "group", "link-main", undefined, { mode: "connect_current" })
    const group = { ...pending, state: "active" as const, conversationKey: "group-a", instruction: undefined }
    f.remote.set(group.id, group)
    // The gateway has confirmed the grant but the native thread is still being linked.
    f.host.registerImBinding("realm", "owner", group)
    const original = f.event(group)
    activating = true
    const first = f.service.receive(original)
    await eventually(() => !!f.store.imGateway.event(botImScopeId("realm", "owner", "event")))
    expect(f.client.sendAcknowledgement).not.toHaveBeenCalled()
    expect(f.client.acquireBotPermit).not.toHaveBeenCalled()
    f.service.disconnected()
    gate.resume()
    await first
    await f.service.list(f.bot.id)
    const replay = { ...original, event: { ...original.event, redelivered: true, lease: { ...original.event.lease, id: "new" } } }
    f.client.acquireBotPermit.mockResolvedValue(grant("new"))
    await f.service.receive(replay)
    await f.service.receive(replay)
    expect(f.client.acquireBotPermit).toHaveBeenCalledExactlyOnceWith({ eventId: "event", leaseId: "new" })
    expect(f.client.sendAcknowledgement).toHaveBeenCalledWith({ type: "accepted", eventId: "event", leaseId: "new" })
    expect(f.store.recentTasks()).toHaveLength(1)
  })

  it.each(["message", "control"])("does not lose a %s when a pre-permit ACK fails", async kind => {
    const f = fixture(undefined, undefined, () => false), group = await f.binding()
    interactionCommand.mockClear()
    const delivery = f.event(group, "retry", kind === "control" ? "/回答 ABC 1" : "retry me")
    f.client.sendAcknowledgement.mockRejectedValueOnce(new Error("socket closed"))
    await expect(f.service.receive(delivery)).rejects.toThrow("socket closed")
    f.service.disconnected()
    await f.service.list(f.bot.id)
    expect(f.client.acquireBotPermit).not.toHaveBeenCalled()
    const replay = { ...delivery, event: { ...delivery.event, redelivered: true, lease: { ...delivery.event.lease, id: "new" } } }
    f.client.acquireBotPermit.mockResolvedValue(grant("new"))
    await f.service.receive(replay)
    await f.service.receive(replay)
    expect(f.client.acquireBotPermit).toHaveBeenCalledExactlyOnceWith({ eventId: "retry", leaseId: "new" })
    expect(interactionCommand).toHaveBeenCalledTimes(kind === "control" ? 1 : 0)
    expect(f.store.recentTasks()).toHaveLength(kind === "control" ? 0 : 1)
  })

  it.each(["reconnect", "revoke"] as const)("fences a late pre-permit ACK after %s", async action => {
    const f = fixture(undefined, undefined, () => false), group = await f.binding(), gate = pause()
    const original = f.event(group)
    f.client.sendAcknowledgement.mockImplementationOnce(async () => gate.wait)
    const first = f.service.receive(original)
    await eventually(() => f.client.sendAcknowledgement.mock.calls.length === 1)
    if (action === "reconnect") {
      f.service.disconnected()
      await f.service.list(f.bot.id)
      f.client.acquireBotPermit.mockResolvedValueOnce(grant("new"))
      await f.service.receive({ ...original, event: { ...original.event, redelivered: true,
        lease: { ...original.event.lease, id: "new" } } })
    } else {
      await f.service.leaseRevoked("event")
    }
    gate.resume()
    await first
    if (action === "reconnect")
      expect(f.client.acquireBotPermit).toHaveBeenCalledExactlyOnceWith({ eventId: "event", leaseId: "new" })
    else expect(f.client.acquireBotPermit).not.toHaveBeenCalled()
    expect(f.store.recentTasks()).toHaveLength(action === "reconnect" ? 1 : 0)
  })

  it("recovers only pre-permit receipts on startup, never an uncertain acquire", async () => {
    const f = fixture(), group = await f.binding(), gate = pause()
    const before = f.store.imGateway.receive("realm", "owner", f.event(group, "before"))
    f.client.acquireBotPermit.mockImplementationOnce(async () => { await gate.wait; return grant() })
    const run = f.service.receive(f.event(group, "during"))
    await eventually(() => f.client.acquireBotPermit.mock.calls.length === 1)
    const reopened = new BotStore(f.db)
    gate.resume()
    await run
    expect(reopened.imGateway.event(before.id)?.state).toBe(before.state)
    expect(reopened.imGateway.event(botImScopeId("realm", "owner", "during"))?.state).toBe("unknown")
    expect(reopened.recentTasks()).toHaveLength(0)
  })

  it.each(["revoke", "replace", "disconnect"] as const)("fences a late acquire after %s", async action => {
    const f = fixture(), group = await f.binding(), gate = pause()
    const input = f.event(group)
    const localId = botImScopeId("realm", "owner", "event")
    f.client.acquireBotPermit.mockImplementationOnce(async () => { await gate.wait; return grant() })
    const run = f.service.receive(input)
    await eventually(() => f.client.acquireBotPermit.mock.calls.length === 1)
    if (action === "revoke") await f.service.leaseRevoked("event")
    if (action === "replace") {
      await f.service.revoke(f.bot.id, group.id, group.version)
      await f.binding()
    }
    if (action === "disconnect") {
      f.service.disconnected()
      await f.service.list(f.bot.id)
    }
    gate.resume()
    await run
    expect(f.store.imGateway.event(localId)?.state).toBe("unknown")
    expect(f.store.recentTasks()).toHaveLength(0)
    expect(f.client.sendAcknowledgement).not.toHaveBeenCalledWith(expect.objectContaining({ type: "accepted" }))
  })

  it("honors a revoke before the local receipt exists and never runs the revoked instruction", async () => {
    const f = fixture(), group = await f.binding()
    const run = f.service.receive(f.event(group))
    expect(await f.service.leaseRevoked("event")).toBe(true)
    await run
    expect(f.client.acquireBotPermit).not.toHaveBeenCalled()
    expect(f.calls).toHaveLength(0)
  })

  it("reserves ordinary slots across groups before acquire, leaving authorized controls independent", async () => {
    const f = fixture(undefined, undefined, () => false), gate = pause()
    const groups: BotImBinding[] = []
    for (let index = 0; index < 17; index++) groups.push(await f.binding())
    interactionCommand.mockClear()
    f.client.acquireBotPermit.mockImplementation(async event => {
      if (event.eventId.startsWith("ordinary")) await gate.wait
      return grant()
    })
    const deliveries = groups.map((group, index) => f.service.receive(f.event(group, "ordinary" + index)))
    await eventually(() => f.client.sendAcknowledgement.mock.calls.length >= 17)
    expect(f.client.acquireBotPermit).toHaveBeenCalledTimes(16)
    expect(f.client.sendAcknowledgement).toHaveBeenCalledWith(expect.objectContaining({ type: "busy", eventId: "ordinary16" }))
    await f.service.receive(f.event(groups[0], "control", "/回答 123 选项"))
    expect(interactionCommand).toHaveBeenCalledTimes(1)
    const forged = f.event(groups[0], "forged", "/批准 A1B2C3")
    forged.route.version++
    await f.service.receive(forged)
    expect(f.client.sendAcknowledgement).toHaveBeenCalledWith(expect.objectContaining({ eventId: "forged", reasonCode: "BOT_BINDING_NOT_AUTHORIZED" }))
    gate.resume()
    await Promise.all(deliveries)
    expect(f.store.imGateway.activeCount("realm", "owner")).toBe(16)
    await f.service.receive(f.event(groups[0], "control2", "/批准 A1B2C3"))
    expect(interactionCommand).toHaveBeenCalledTimes(2)
    await f.service.receive(f.event(groups[16], "next"))
    expect(f.client.sendAcknowledgement.mock.calls.at(-1)?.[0].type).toBe("busy")
    await f.service.leaseRevoked("ordinary0")
    await f.service.receive(f.event(groups[16], "replacement"))
    expect(f.client.sendAcknowledgement.mock.calls.at(-1)?.[0].type).toBe("accepted")
    expect(f.errors).toEqual([])
  })

  it("tracks a replacement lease from acquire through acceptance and terminal delivery", async () => {
    const f = fixture(), group = await f.binding()
    f.client.acquireBotPermit.mockResolvedValueOnce(grant("replacement"))
    await f.service.receive(f.event(group))
    expect(f.client.sendAcknowledgement).toHaveBeenCalledWith(expect.objectContaining({ type: "accepted", leaseId: "replacement" }))
    await eventually(() => f.client.sendAcknowledgement.mock.calls.some(([a]) => a.type === "completed" && a.leaseId === "replacement"))
  })

  it("does not execute an approval revoked while the accepted ACK is in flight", async () => {
    const f = fixture(), group = await f.binding()
    interactionCommand.mockClear()
    f.client.sendAcknowledgement.mockImplementation(async ack => {
      if (ack.type === "accepted") await f.service.leaseRevoked("event")
    })
    await f.service.receive(f.event(group, "event", "/批准 A1B2C3"))
    expect(interactionCommand).not.toHaveBeenCalled()
    expect(f.store.imGateway.event(botImScopeId("realm", "owner", "event"))?.state).toBe("unknown")
  })

  it("continues an authorized control across its original deadline after renewal", async () => {
    const f = fixture(), group = await f.binding()
    const service = f.service as unknown as { pump(): Promise<void> }
    vi.useFakeTimers({ toFake: ["Date"] })
    const start = Date.now()
    interactionCommand.mockClear()
    f.client.acquireBotPermit.mockResolvedValueOnce({ ...grant(), expiresAt: new Date(start + 5000).toISOString() })
    f.client.sendAcknowledgement.mockImplementation(async ack => {
      if (ack.type !== "accepted") return
      await service.pump()
      vi.setSystemTime(start + 10_000)
    })
    await f.service.receive(f.event(group, "event", "/批准 A1B2C3"))
    expect(interactionCommand).toHaveBeenCalledTimes(1)
    expect(f.store.imGateway.event(botImScopeId("realm", "owner", "event"))?.state).toBe("completed")
  })

  it("renews all 41 leases by expiry without a batch barrier, double renewal or late revival", async () => {
    const f = fixture(), group = await f.binding(), gate = pause(), now = Date.now()
    const service = f.service as unknown as { pump(): Promise<void>; timer: ReturnType<typeof setInterval> }
    clearInterval(service.timer)
    const events = Array.from({ length: 41 }, (_, index) => {
      const event = f.store.imGateway.receive("realm", "owner", f.event(group, "lease-" + index))
      f.store.imGateway.settle(event, "active", undefined, now + 10_000 + index)
      return event
    })
    let active = 0, peak = 0
    f.client.renewBotPermit.mockImplementation(async event => {
      peak = Math.max(peak, ++active)
      if (event.eventId === "lease-0") await gate.wait
      else await new Promise<void>(resolve => setImmediate(resolve))
      active--
      return grant()
    })
    const pump = service.pump()
    await service.pump()
    await eventually(() => f.client.renewBotPermit.mock.calls.length === 41)
    expect(f.client.renewBotPermit.mock.calls[0][0].eventId).toBe("lease-0")
    expect(peak).toBe(4)
    await f.service.leaseRevoked("lease-0")
    gate.resume()
    await pump
    expect(f.store.imGateway.event(events[0].id)?.state).toBe("unknown")
    expect(f.store.imGateway.active()).toHaveLength(40)
    expect(f.store.imGateway.active().every(event => event.expiresAt > now + 60_000)).toBe(true)
    expect(f.errors).toEqual([])
  })
})

describe("Bot conversation foundation", () => {
  function setup(enabled = true, execute?: Parameters<typeof fixture>[0], groupWorkspaceCopy?: BotRunPort["groupWorkspaceCopy"], workspaces?: BotWorkWorkspacePort) {
    let history = 1
    const f = fixture(
      execute,
      undefined,
      () => enabled,
      workspaces,
      undefined,
      2,
      undefined,
      undefined,
      {
        groupWorkspaceCopy,
        privateChatHistory: (_bot, append) => {
          for (let i = history; i > 0; i--) append({ role: "user", text: "私聊约定-" + i })
        },
        privateChatBoundary: () => history,
        withContextTransition: async (_bot, _thread, apply) => apply("native/" + history),
        validateContextProject: async (id) => {
          if (id === "archived") throw new Error("项目已归档")
        }
      }
    )
    const active = async (pending: BotImBinding, group: string) => {
      const binding = {
        ...pending,
        state: "active" as const,
        conversationKey: group,
        peerLabel: group
      }
      delete binding.instruction
      f.remote.set(binding.id, binding)
      return (await f.service.list(f.bot.id)).items.find((b) => b.id === pending.id)!
    }
    return {
      ...f,
      active,
      // Materialize an instruction issued by the previous App; current clients cannot create it.
      oldShared: async (id: string, operationId: string) => {
        const bot = f.host.getBot(id), key = botImScopeId("realm","owner",operationId)
        const old = {mode:"reuse_bot_thread" as const}
        if (!f.store.contexts.saved(key,id,old)) await f.host.withContextTransition(bot,bot.threadId, mark => {
          f.store.contexts.assertIdle(id,bot.threadId,true)
          f.store.contexts.reserve(key,bot,old,mark,undefined,{operationId,label:bot.name})
        },true)
        return f.service.create(id,"group",operationId,undefined,old)
      },
      advance: () => {
        history++
      }
    }
  }
  function newGroup(botId: string) {
    return {
      botId, expectedScope: "owner-scope", operationId: "create-real", groupName: "报表协作群",
      members: [{ name: "测试成员", openId: "MEMBER_1" }],
      selection: { mode: "independent" as const },
      openingMessage: "大家好，我是经营助手 👋",
      businessContext: { title: "仅作群背景的标题", description: "仅供 Bot 参考" }
    }
  }

  it.each(["independent", "copy_private_history", "connect_current"] as const)(
    "anchors invitee roles to the exact verified member of the created group (%s)", async mode => {
      const f = setup()
      f.client.supportsGroupCreation.mockReturnValue(true)
      const ref = (binding: string, id: string) => createHash("sha256").update(binding + ":" + id).digest("hex")
      const identities = ["P1", "P2"]
      const search = vi.fn(async (binding: string) => ({
        members: identities.map((id, i) => ({ memberRef: ref(binding, id), name: i ? "新姓名" : "同名", role: "member" as const })),
        hasMore: false
      }))
      Object.assign(f.client, { supportsGroupMentions: () => true, searchGroupMembers: search })
      const input = { ...newGroup(f.bot.id), selection: mode === "copy_private_history" ? { mode, workIds: [] } : { mode },
        members: [{ openId: "P1", name: "同名" }, { openId: "P2", name: "同名", businessRoles: ["产品", "联合验收"] }] }
      const result = await f.service.createGroup(input)
      expect(result.status).toBe("connected")
      const id = result.conversationId!, wire = result.bindingId!
      expect(f.client.botBindingCommand.mock.calls[1][0]).toMatchObject({
        action: "create_group", members: identities.map(openId => ({ openId, name: "同名" }))
      })
      expect(JSON.stringify(f.client.botBindingCommand.mock.calls)).not.toContain("联合验收")
      expect(JSON.stringify(f.client.submitReply.mock.calls)).not.toContain("联合验收")
      expect(search).not.toHaveBeenCalled()
      const memberRef = ref(wire, "P2")
      expect(f.store.imGateway.groupMember(id, 1, memberRef)).toBeUndefined()
      const message = f.event(f.remote.get(wire)!, "invitee-first", "你好")
      message.route.senderId = memberRef
      await f.service.receive(message)
      await eventually(() => f.calls.length > 0)
      expect(f.host.groupTurnContext(f.calls[0])).toContain('"businessRoles":["产品","联合验收"]')
      const page = await f.service.searchGroupMembers(id, "", 0, "产品")
      expect(page.members).toEqual([{ memberRef, name: "新姓名", role: "member", businessRoles: ["产品","联合验收"] }])
      expect(f.store.imGateway.groupMember(id, 1, ref(wire, "P1"))?.businessRoles).toBeUndefined()
      await f.service.setMemberRoles(id, 1, memberRef, ["开发"])
      await f.service.list(f.bot.id)
      expect(f.store.imGateway.groupMember(id, 1, memberRef)?.businessRoles).toEqual(["开发"])
    }
  )

  it("does not trust unconfirmed invitees or fail an already-created group on local role errors", async () => {
    const f = setup()
    f.client.supportsGroupCreation.mockReturnValue(true)
    Object.assign(f.client, { supportsGroupMentions: () => true, searchGroupMembers: async () => ({
      members: [{ memberRef: "a".repeat(64), name: "同名", role: "member" }], hasMore: false
    }) })
    const input = { ...newGroup(f.bot.id), members: [{ openId: "P2", name: "同名", businessRoles: ["测试"] }] }
    const group = await f.service.createGroup(input)
    await expect(f.service.searchGroupMembers(group.conversationId!, "", 0, "测试")).rejects.toThrow("成员已变化")
    expect((await f.service.searchGroupMembers(group.conversationId!, "", 0, "测试")).members).toEqual([])
    vi.spyOn(f.store.imGateway, "seedInvitedRoles").mockImplementationOnce(() => { throw new Error("local") })
    const other = await f.service.createGroup({ ...input, operationId: "another-group" })
    expect(other).toMatchObject({ status: "connected", message: expect.stringContaining("角色未保存") })
    expect(f.remote.size).toBe(2)
    expect(f.client.submitReply).toHaveBeenCalledTimes(2)
  })

  it.each(["independent", "copy_private_history", "connect_current"] as const)(
    "creates a real group and sends exactly one opening without a model call (%s)", async mode => {
      const f = setup()
      f.client.supportsGroupCreation.mockReturnValue(true)
      f.client.supportsMarkdownReplies.mockReturnValue(true)
      const input = { ...newGroup(f.bot.id), selection: mode === "copy_private_history" ? { mode, workIds: [] } : { mode } }
      const result = await f.service.createGroup(input)
      expect(result).toMatchObject({ status: "connected", botId: f.bot.id })
      const binding = f.remote.get(result.bindingId!)!
      expect(binding.state).toBe("active")
      expect(result.conversationId).toBe(botImScopeId("realm", "owner", binding.id))
      const channel = f.host.threadContexts.forBinding(f.bot.id, result.conversationId!)!
      expect(channel.threadId === f.bot.threadId).toBe(mode === "connect_current")
      expect(f.host.threadContexts.copiedHistory(f.bot.id, channel.threadId).messages.length)
        .toBe(mode === "copy_private_history" ? 1 : 0)
      expect(f.calls).toEqual([])
      expect(f.client.submitReply).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
        conversationKey: binding.conversationKey, message: { type: "markdown", content: input.openingMessage }
      }))
      expect(f.client.botBindingCommand.mock.calls.map(([command]) => command)).toEqual([
        { action: "create", provision: true, kind: "group", label: f.bot.name, botId: f.bot.id },
        { action: "create_group", bindingId: binding.id, expectedVersion: 1, groupName: input.groupName, members: input.members }
      ])
      expect((await f.service.createGroup(input)).status).toBe("failed")
      await f.service.list(f.bot.id)
      expect(f.remote.size).toBe(1)
      expect(f.client.submitReply).toHaveBeenCalledTimes(1)
      await f.service.receive(f.event(binding, "first-question", "请介绍需求"))
      await eventually(() => f.calls.length > 0)
      expect(f.host.threadContexts.groupBackground(f.calls[0])).toEqual(input.businessContext)
      expect(f.calls[0].message).not.toContain("MEMBER_1")
    }
  )

  it("disables creation on legacy gateways and supports a silent group without a business background", async () => {
    const f = setup()
    const input = { ...newGroup(f.bot.id), businessContext: undefined, openingMessage: undefined }
    expect(await f.service.createGroup(input)).toMatchObject({
      status: "failed", unavailableReason: "GROUP_CREATE_NOT_NEGOTIATED",
      message: expect.stringContaining("当前连接未提供建群能力")
    })
    Object.assign(f.client, {groupCreationUnavailableReason: () => "GROUP_CREATOR_NAME_MISSING"})
    expect(await f.service.createGroup(input)).toMatchObject({
      status: "failed", unavailableReason: "GROUP_CREATOR_NAME_MISSING",
      message: expect.stringContaining("姓名")
    })
    expect(f.client.botBindingCommand).not.toHaveBeenCalled()
    f.client.supportsGroupCreation.mockReturnValue(true)
    const [created, duplicate] = await Promise.all([f.service.createGroup(input), f.service.createGroup(input)])
    expect(created.status).toBe("connected")
    expect(duplicate.status).toBe("failed")
    expect(f.client.submitReply).not.toHaveBeenCalled()
    expect(f.calls).toHaveLength(0)
    expect(f.host.threadContexts.intent(created.conversationId!)?.target.businessContext).toBeUndefined()
  })

  it.each([
    ["GROUP_CREATE_TIMEOUT", "failed", "超时"],
    ["GROUP_CREATED_NOT_BOUND", "pending", "无需重新建群"],
    ["GROUP_CREATED_ROBOT_MISSING", "pending", "邀请"],
    ["GROUP_CREATE_FAILED", "failed", "拒绝"]
  ])("does not retry or send greetings after %s", async (reasonCode, status, hint) => {
    const f = setup()
    f.client.supportsGroupCreation.mockReturnValue(true)
    const original = f.client.botBindingCommand.getMockImplementation()!
    f.client.botBindingCommand.mockImplementation((request, operationId) => {
      if (request.action === "create_group") throw new ImGatewayCommandError("failed", { reasonCode })
      return original(request, operationId)
    })
    const result = await f.service.createGroup(newGroup(f.bot.id))
    expect(result).toMatchObject({ status, message: expect.stringContaining(hint) })
    await eventually(() => [...f.remote.values()].every(item => item.state === "revoked"))
    expect(f.client.botBindingCommand.mock.calls.filter(([cmd]) => cmd.action === "create_group")).toHaveLength(1)
    expect(f.client.submitReply).not.toHaveBeenCalled()
    expect(f.calls).toHaveLength(0)
  })

  it("keeps an existing main DM when creating a new group and keeps the group when removing only the DM", async () => {
    const f = setup()
    f.client.supportsGroupCreation.mockReturnValue(true)
    const dm = await f.binding("dm")
    const botId = f.bot.id
    const result = await f.service.createGroup({ ...newGroup(botId), selection: { mode: "connect_current" } })
    expect(result.status).toBe("connected")
    const group = f.remote.get(result.bindingId!)!
    expect(f.remote.get(dm.id)).toEqual(dm)
    expect(f.client.submitReply.mock.calls.map(([r]) => r.conversationKey)).toEqual([group.conversationKey])
    await f.service.revoke(botId, dm.id, dm.version)
    expect(f.host.snapshot().personalIm).toEqual([])
    expect(f.host.snapshot().imConversations?.find(c => c.id === result.conversationId)?.ownerDm).toBeUndefined()
    expect(f.remote.get(group.id)?.state).toBe("active")
    await f.service.receive(f.event(group, "still-active", "仍然可用"))
    await eventually(() => f.client.submitReply.mock.calls.length === 2)
    expect(f.client.submitReply.mock.calls[1][0].conversationKey).toBe(group.conversationKey)
    expect(f.errors).toEqual([])
  })

  it("keeps the original DM when the shared conversation changes during group creation", async () => {
    const f = setup()
    const dm = await f.binding("dm")
    f.client.supportsGroupCreation.mockReturnValue(true)
    const original = f.client.botBindingCommand.getMockImplementation()!
    f.client.botBindingCommand.mockImplementation((request, operationId) => {
      if (request.action === "create_group") f.advance()
      return original(request, operationId)
    })
    const result = await f.service.createGroup({ ...newGroup(f.bot.id), selection: { mode: "connect_current" } })
    expect(result.status).toBe("pending")
    await eventually(() => [...f.remote.values()].some(item => item.kind === "group" && item.state === "revoked"))
    expect(f.remote.get(dm.id)?.state).toBe("active")
    expect(f.host.getBot(f.bot.id).threadContext?.groupScopeId).toBeUndefined()
    expect(f.client.submitReply).not.toHaveBeenCalled()
  })

  it("reports welcome delivery failure separately from binding and never redirects to DM", async () => {
    const f = setup()
    const dm = await f.binding("dm")
    f.client.supportsGroupCreation.mockReturnValue(true)
    f.client.submitReply.mockRejectedValueOnce(new Error("gateway unavailable"))
    const result = await f.service.createGroup(newGroup(f.bot.id))
    expect(result).toMatchObject({ status: "connected", message: expect.stringContaining("开场白") })
    expect(f.remote.get(dm.id)?.state).toBe("active")
    expect(f.client.submitReply.mock.calls[0][0].conversationKey).not.toBe(dm.conversationKey)
    expect(f.client.submitReply.mock.calls[0][0].message.type).toBe("text")
    expect(f.client.submitReply).toHaveBeenCalledTimes(1)
  })


  it.each(["independent", "copy_private_history", "connect_current"] as const)(
    "exposes only group-owned file libraries after binding (%s)", async mode => {
      const f = setup()
      const pending = await f.service.create(f.bot.id, "group", "library", undefined,
        mode === "copy_private_history" ? { mode, workIds: [] } : { mode })
      const binding = await f.active(pending, "目标群")
      const id = botImScopeId("realm", "owner", binding.id)
      const group = f.host.snapshot().imConversations!.find(item => item.id === id)!
      const scope = imFileScope(group)
      if (mode === "connect_current") {
        expect(scope).toBeUndefined()
        expect(() => f.host.imFileWorkspace({
          bindingId: id, botId: f.bot.id, bindingVersion: binding.version, threadId: f.bot.threadId
        })).toThrow()
      } else {
        expect(scope?.threadId).not.toBe(f.bot.threadId)
        expect(f.host.imFileWorkspace(scope!).workspaceId).toBe(`mock-${group.groupScopeId ?? id}`)
      }
    })

  it.each(["independent", "copy_private_history", "connect_current"] as const)(
    "keeps the business background inside the verified group, including App discussions (%s)", async mode => {
      const f = setup(), id = f.bot.id, contexts = f.host.threadContexts
      const background = { title: "月报优化", description: "按月汇总", links: ["https://example.test/doc"] }
      const pending = await f.service.create(id, "group", "group-op", undefined,
        mode === "copy_private_history" ? { mode, workIds: [] } : { mode })
      const key = botImScopeId("realm", "owner", pending.id)
      contexts.setGroupBackground(key, background)
      contexts.setGroupBackground(key, background)
      expect(() => contexts.setGroupBackground(key, { title: "另一需求" })).toThrow(/不同/)
      const group = await f.active(pending, "目标群")
      expect(f.calls).toHaveLength(0)
      expect(f.host.imConversationHistory(id, key).items).toEqual([])
      await f.service.receive(f.event(group, "inbound", "招乎提问"))
      f.host.sendImConversation(id, key, "local", "本地讨论", "app")
      await eventually(() => f.calls.length === 2)
      for (const task of f.calls) {
        expect(contexts.groupBackground(task)).toEqual(background)
        expect(task.message).not.toContain(background.title)
        expect(contexts.groupBackground({ ...task, botId: "other" })).toBeUndefined()
        expect(contexts.groupBackground({ ...task, threadId: "other" })).toBeUndefined()
      }
      const first = f.calls[0]
      expect(new BotStore(f.db).contexts.groupBackground(first)).toEqual(background)
      await f.service.revoke(id, group.id, group.version)
      expect(contexts.groupBackground(first)).toBeUndefined()
      const next = await f.active(await f.service.create(id, "group", "next-group"), "其他群")
      await f.service.receive(f.event(next, "next", "另一群提问"))
      await eventually(() => f.calls.length === 3)
      expect(contexts.groupBackground(f.calls[2])).toBeUndefined()
      expect(contexts.groupBackground({ ...f.calls[2], threadContext: first.threadContext, threadId: first.threadId })).toBeUndefined()
      const restored = await f.active(await f.service.create(id, "group", "restore-background", undefined,
        { mode: "reconnect", previousBindingId: group.id }), "目标群")
      expect(restored.localError).toBeUndefined()
      await f.service.receive(f.event(restored, "restored", "原群恢复"))
      await eventually(() => f.calls.length === 4)
      expect(contexts.groupBackground(f.calls[3])).toEqual(background)
      expect(contexts.groupBackground(first)).toBeUndefined()
    }
  )
  it("discards an unused business background along with its expired group grant", async () => {
    const f = setup()
    const pending = await f.service.create(f.bot.id, "group", "expire-background")
    const key = botImScopeId("realm", "owner", pending.id)
    f.host.threadContexts.setGroupBackground(key, { title: "本群专用" })
    f.remote.set(pending.id, { ...pending, state: "expired", instruction: undefined })
    await f.service.list(f.bot.id)
    expect(f.host.threadContexts.intent(key)?.target.businessContext).toBeUndefined()
  })
  it("prepares workspace files only on opt-in, pins retries, and never publishes an expired copy", async () => {
    const files = { prepare: vi.fn(async (_bot: string, _thread: string) => ({ count: 3, works: [] })), install: vi.fn(() => "/fixture/group"), discard: vi.fn(async () => {}) }
    const f = setup(false, undefined, files), id = f.bot.id
    const selection = { mode: "independent" as const, includeWorkspaceFiles: true as const }
    await f.active(await f.service.create(id, "group", "empty"), "空白群")
    await f.service.create(id, "group", "chat-only", undefined, { mode: "copy_private_history", workIds: [] })
    expect(files.prepare).not.toHaveBeenCalled()
    const pending = await f.service.create(id, "group", "files-only", undefined, selection)
    expect(pending.copiedWorkspaceFileCount).toBe(3)
    await f.service.create(id, "group", "files-only", undefined, selection)
    await expect(f.service.create(id, "group", "files-only", undefined, { mode: "independent" })).rejects.toThrow(/不同的选择/)
    expect(files.prepare).toHaveBeenCalledTimes(1)
    expect(files.install).not.toHaveBeenCalled()
    const active = await f.active(pending, "只带文件的群")
    expect(active.localError).toBeUndefined()
    const scope = botImScopeId("realm", "owner", active.id)
    const context = f.store.contexts.forBinding(id, scope)!
    expect(files.install).toHaveBeenCalledWith(id, context.threadId, scope, 3)
    expect(f.store.contexts.copiedHistory(id, context.threadId).messages).toEqual([])
    await f.active(pending, "只带文件的群")
    expect(files.install).toHaveBeenCalledTimes(1)
    const expire = await f.service.create(id, "group", "expire-files", undefined, selection)
    f.remote.set(expire.id, { ...expire, state: "expired", instruction: undefined })
    await f.service.list(id)
    expect(files.discard).toHaveBeenCalledWith(id, files.prepare.mock.calls.at(-1)![1])
    expect(files.install).toHaveBeenCalledTimes(1)
  })
  it("prepares the checked task directory with private files off and preserves the scope of old instructions", async () => {
    const prepare = vi.fn<NonNullable<BotRunPort["groupWorkspaceCopy"]>["prepare"]>(
      async (_bot, _thread, works) => ({
        count: 2,
        works: works.map(({ sourceWorkspace, ...work }) => ({ ...work, workspaceFolder: "任务工作空间/1-排期" }))
      }))
    const files = { prepare, install: vi.fn(() => "/fixture/group"), discard: vi.fn(async () => {}) }
    const f = setup(false, undefined, files), botId = f.bot.id
    const { work } = f.store.createWork({
      botId, operationId: "source-dir", title: "排期", goal: "继续排期"
    }, undefined, { kind: "directory", path: "/fixture/private-task" })
    const { work: relocated } = f.store.createWork({
      botId, operationId: "former-default", title: "旧默认目录", goal: "继续处理"
    }, undefined, { kind: "default", path: "/fixture/former-private-workspace" })
    expect(f.store.captureGroupWork(f.bot, relocated.id, "snapshot")).not.toHaveProperty("sourceWorkspace")
    const oldChoice = { mode: "copy_private_history" as const, workIds: [work.id] }
    const newChoice = { ...oldChoice, includeTaskWorkspaces: true as const }
    const old = await f.service.create(botId, "group", "old", undefined, oldChoice)
    expect(prepare).not.toHaveBeenCalled()
    await expect(f.service.create(botId, "group", "old", undefined, newChoice)).rejects.toThrow(/不同的选择/)
    expect((await f.active(old, "旧群")).copiedWorkspaceFileCount).toBeUndefined()
    const receipt = await f.service.create(botId, "group", "new", undefined, newChoice)
    expect(receipt).toMatchObject({ copiedWorkspaceFileCount: 2, copiedWorkCount: 1 })
    await f.service.create(botId, "group", "new", undefined, newChoice)
    expect(prepare).toHaveBeenCalledTimes(1)
    expect(prepare).toHaveBeenCalledWith(botId, expect.any(String),
      [expect.objectContaining({ sourceWorkspace: "/fixture/private-task" })], false)
    const staged = f.store.contexts.pendingWorkspaceCopies(botId)
    expect(staged.map(entry => entry.threadId)).toContain(prepare.mock.calls[0][1])
    await f.active(receipt, "新群")
    const scopeId = botImScopeId("realm", "owner", receipt.id)
    const groupWork = f.host.imConversationWorks(botId, scopeId).items[0]
    expect(groupWork.workspace?.path.replaceAll("\\", "/")).toBe("/fixture/group/任务工作空间/1-排期")
    expect(f.host.getWork(botId, work.id).workspace?.path).toBe("/fixture/private-task")
    const unused = await f.service.create(botId, "group", "revoked", undefined, newChoice)
    f.remote.set(unused.id, { ...unused, state: "expired", instruction: undefined })
    await f.service.list(botId)
    expect(files.discard).toHaveBeenCalledWith(botId, prepare.mock.calls.at(-1)![1])
  })
  it("omits project directories from new group selections and preserves a previously issued command", async () => {
    const project = { kind: "project" as const, projectId: "pay", projectName: "支付", path: join(tmpdir(), "pay-qa") }
    const directory = { kind: "directory" as const, path: project.path }
    const projectForDirectory = vi.fn<NonNullable<BotWorkWorkspacePort["projectForDirectory"]>>(async () => undefined)
    const files = { prepare: vi.fn(), install: vi.fn(), discard: vi.fn() }
    const f = setup(false, undefined, files, { projects: vi.fn(), resolve: vi.fn(async () => directory), projectForDirectory })
    const id = f.bot.id
    const create = (key: string, workspace?: typeof project | typeof directory) => {
      const { work, task } = f.store.createWork({ botId: id, operationId: key, title: key, goal: key }, undefined, workspace)
      f.store.transition(task.id, "running")
      f.store.settle(task.id, "completed", null, "已完成")
      return work
    }
    const plain = create("ordinary")
    const typed = create("project", project)
    const legacy = create("directory", directory)
    const choice = { mode: "copy_tasks" as const, workIds: [legacy.id], useOriginalTaskWorkspaces: true as const }
    const pending = await f.service.create(id, "group", "old-command", undefined, choice)
    projectForDirectory.mockResolvedValue(project)
    expect(await f.host.recentWorksForGroupImport(id)).toEqual([plain.id])
    expect(await f.host.eligibleWorksForGroupImport(id, [typed.id, legacy.id, plain.id])).toEqual([plain.id])
    await expect(f.service.create(id, "group", "new-command", undefined, choice)).rejects.toThrow("使用项目目录")
    await f.service.create(id, "group", "old-command", undefined, choice)
    const group = await f.active(pending, "核对群")
    const scope = botImScopeId("realm", "owner", group.id)
    const [copy] = f.host.imConversationWorks(id, scope).items
    expect(copy.workspace).toEqual({ ...directory, originalGroupTaskDirectory: true })
    await expect(f.host.validateGroupTaskDirectory(f.host.getWork(id, copy.id))).rejects.toThrow("无权操作项目")
    expect(files.prepare).not.toHaveBeenCalled()
  })
  it("continues past unavailable group import pages with tied run times and rechecks before binding", async () => {
    const path = join(tmpdir(), "registered"), allowed = join(tmpdir(), "ordinary")
    const project = { kind: "project" as const, projectId: "pay", projectName: "支付", path }
    const projectForDirectory = vi.fn<NonNullable<BotWorkWorkspacePort["projectForDirectory"]>>(
      async directory => directory === path ? project : undefined)
    const f = setup(false, undefined, undefined, { projects: vi.fn(), resolve: vi.fn(), projectForDirectory })
    const ids = Array.from({ length: 39 }, (_, index) => f.store.createWork({
      botId: f.bot.id, operationId: `work-${index}`, title: String(index), goal: "继续"
    }, undefined, { kind: "directory", path: index < 3 ? allowed : path }).work.id)
    f.db.run("UPDATE bot_work_items SET last_run_at=? WHERE bot_id=?", [Date.now(), f.bot.id])
    const expected = [...ids].reverse()
    const prepared = vi.spyOn(f.db, "prepare")
    expect([...f.store.recentGroupImportPages(f.bot)].flatMap(page => page.map(row => row.id))).toEqual(expected)
    const continuation = prepared.mock.calls.find(([sql]) => sql.includes("last_run_at=? AND ordinal<?"))!
    prepared.mockRestore()
    const plan = f.db.exec("EXPLAIN QUERY PLAN " + continuation[0], continuation[1])[0].values.map(row => String(row[3]))
    expect(plan.some(step => step.includes("bot_work_private_runs") && step.includes("ordinal<?"))).toBe(true)
    expect(plan.some(step => step.includes("TEMP B-TREE"))).toBe(false)
    // Earlier rows can disappear while the catalog worker checks a page.
    projectForDirectory.mockImplementationOnce(async () => {
      f.db.run("UPDATE bot_work_items SET detached=1 WHERE id=?", [expected[0]])
      return project
    })
    expect(await f.host.recentWorksForGroupImport(f.bot.id)).toEqual(ids.slice(0, 3).reverse())
    expect(projectForDirectory.mock.calls).toEqual([[path], [allowed]])
    projectForDirectory.mockResolvedValue({ ...project, path: allowed })
    await expect(f.service.create(f.bot.id, "group", "binding-after-change", undefined, {
      mode: "copy_tasks", workIds: [ids[0]], useOriginalTaskWorkspaces: true
    })).rejects.toThrow("使用项目目录")
    expect(projectForDirectory.mock.calls.at(-1)).toEqual([allowed])
  })

  it("only reads private chat when history is selected, even with task workspaces enabled", async () => {
    const files = { prepare: vi.fn(async (_bot: string, _thread: string, works: any[]) => ({ count: 0, works })),
      install: vi.fn(() => "/fixture/group"), discard: vi.fn(async () => {}) }
    const f = setup(false, undefined, files), id = f.bot.id
    const prepareHistory = vi.spyOn(f.host, "preparePrivateHistory")
    const {work} = f.store.createWork({ botId: id, operationId: "source", title: "回归", goal: "继续验证" })
    const choice = {mode:"copy_tasks" as const, workIds: [work.id], includeTaskWorkspaces: true as const}
    const pending = await f.service.create(id, "group", "tasks-only", undefined, choice)
    const binding = await f.active(pending, "测试群")
    expect(binding).toMatchObject({copiedPrivateHistory: false, copiedWorkCount: 1})
    const scope = botImScopeId("realm", "owner", binding.id)
    const ctx = f.store.contexts.forBinding(id, scope)!
    expect(f.store.contexts.copiedHistory(id,ctx.threadId).messages).toEqual([])
    expect(f.host.imConversationWorks(id, scope).items.map(w => w.title)).toEqual(["回归"])
    expect(prepareHistory).not.toHaveBeenCalled()
    await expect(f.service.create(id, "group", "tasks-only", undefined, {...choice, mode:"copy_private_history"})).rejects.toThrow(/不同的选择/)
  })
  it("removes unpublished workspace files with their Bot, including after a lost command", async () => {
    const files = { prepare: vi.fn(async (_bot: string, _thread: string) => ({ count: 1, works: [] })), install: vi.fn(() => "/fixture/group"), discard: vi.fn(async () => {}) }
    const f = setup(false, undefined, files), id = f.bot.id
    f.client.botBindingCommand.mockRejectedValueOnce(new Error("未收到回执"))
    await expect(f.service.create(id, "group", "lost", undefined, { mode: "independent", includeWorkspaceFiles: true })).rejects.toThrow(/回执/)
    const current = f.host.getBot(id)
    await f.host.remove(id, current.version, async () => {})
    expect(files.discard).toHaveBeenCalledWith(id, files.prepare.mock.calls[0][1])
    expect(files.install).not.toHaveBeenCalled()
  })
  it("never issues a command with a partial workspace and can retry the same choice", async () => {
    const files = { prepare: vi.fn(async (_bot: string, _thread: string) => ({ count: 0, works: [] })).mockRejectedValueOnce(new Error("文件正在修改")), install: vi.fn(() => "/fixture/group"), discard: vi.fn(async () => {}) }
    const f = setup(false, undefined, files), id = f.bot.id
    const selection = { mode: "copy_private_history" as const, workIds: [], includeWorkspaceFiles: true as const }
    await expect(f.service.create(id, "group", "copy-retry", undefined, selection)).rejects.toThrow(/正在修改/)
    expect(f.remote.size).toBe(0)
    const pending = await f.service.create(id, "group", "copy-retry", undefined, selection)
    expect(files.prepare.mock.calls[0]).toEqual(files.prepare.mock.calls[1])
    expect(pending).toMatchObject({copiedWorkspaceFileCount: 0, copiedWorkCount: 0})
    files.install.mockImplementationOnce(() => { throw new Error("文件夹已有内容") })
    const failed = await f.active(pending, "重试群")
    expect(failed.localError).toContain("文件夹已有内容")
    const scope = botImScopeId("realm", "owner", pending.id)
    expect(f.store.contexts.forBinding(id, scope)).toBeUndefined()
    expect((await f.active(pending, "重试群")).localError).toBeUndefined()
    expect(f.store.contexts.forBinding(id, scope)?.groupScopeId).toBe(scope)
  })
  it("freezes the chat and checked tasks at issue, and gives each group its own executable copies", async () => {
    const f = setup(), id = f.bot.id
    const source = f.store.saveSchedule(id, {
      name: "支付回归清单", message: "核对支付失败场景", frequency: "daily", runAtTime: "12:00", enabled: false
    }, null)
    const original = f.store.getWork(id, source.workId!)
    const selection = { mode: "copy_private_history" as const, workIds: [original.id] }
    const pending = await f.service.create(id, "group", "copy-one", undefined, selection)
    const key = botImScopeId("realm", "owner", pending.id)
    const ctx = f.store.contexts.intent(key)!.target
    expect(f.store.contexts.copiedHistory(id, ctx.threadId).messages).toEqual([])
    expect(f.host.snapshot().imConversations).toHaveLength(0)
    f.advance()
    f.db.run("UPDATE bot_work_items SET title=? WHERE id=?", ["之后才修改", original.id])
    expect((await f.service.create(id, "group", "copy-one", undefined, selection)).id).toBe(pending.id)
    const first = await f.active(pending, "支付群")
    expect(first.localError).toBeUndefined()
    const groupThread = f.store.contexts.forBinding(id, key)!
    expect(groupThread).toMatchObject({ mode: "independent" })
    expect(groupThread.threadId).not.toBe(f.bot.threadId)
    const reopened = new BotStore(f.db)
    expect(reopened.contexts.copiedHistory(id, groupThread.threadId).messages).toEqual([{role:"user",text:"私聊约定-1"}])
    expect(reopened.contexts.copiedHistory(id, f.bot.threadId).messages).toEqual([])
    expect(reopened.contexts.copiedHistory("other", groupThread.threadId).messages).toEqual([])
    expect((await f.active(pending, "支付群")).copiedWorkCount).toBe(1)
    const copies = f.store.listWorks(id, undefined, "", "im:" + key).items
    expect(copies).toHaveLength(1)
    const copy = f.store.getWork(id, copies[0].id)
    expect(copy).toMatchObject({title:"支付回归清单", goal:original.goal, parentThreadId:groupThread.threadId,
      executionState:null, threadInitialized:false, audienceKey:"im:" + key})
    expect(copy.id).not.toBe(original.id)
    expect(copy.threadId).not.toBe(original.threadId)
    expect(f.calls).toHaveLength(0)
    expect(f.store.getWork(id, original.id)).toMatchObject({ title:"之后才修改", audienceKey:"desktop" })
    const blank = await f.active(await f.service.create(id,"group","blank"),"营销群")
    const other = f.store.contexts.forBinding(id, botImScopeId("realm","owner",blank.id))!
    expect(f.store.contexts.copiedHistory(id,other.threadId).messages).toEqual([])
    expect(f.store.listWorks(id,undefined,"","im:" + other.groupScopeId).items).toHaveLength(0)
    await expect(f.service.create(id,"group","foreign-work",undefined,{mode:"copy_private_history",workIds:[copy.id]})).rejects.toThrow(/私聊/)
    f.host.send({botId:id, workId:copy.id, requestId:"continue-fork", message:"增加退款场景"})
    await eventually(() => f.calls.some(t => t.workId === copy.id))
    const resumed = f.calls.find(t => t.workId === copy.id)!
    expect(resumed.origin.appGroupBindingId).toBe(key)
    expect(resumed.mockSource ?? resumed.origin.groupReplySource).toBeUndefined()
    expect(f.host.imConversationHistory(id, key).items.filter(entry => entry.text?.includes("增加退款场景"))).toEqual([])
    expect(f.calls.some(t=>t.workId===original.id)).toBe(false)
  })
  it("pages and searches only the frozen history and drops expired copies", async () => {
    const f = setup(false), id = f.bot.id
    for (let i=0;i<20;i++) f.advance()
    const selection = {mode:"copy_private_history" as const,workIds:[]}
    const expired = await f.service.create(id,"group","copy-expire",undefined,selection)
    f.remote.set(expired.id,{...expired,state:"expired",instruction:undefined})
    await f.service.list(id)
    const expiredKey = botImScopeId("realm","owner","copy-expire")
    expect(f.store.contexts.pendingCopy(expiredKey)).toBeUndefined()
    const fresh = await f.active(await f.service.create(id,"group","copy-many",undefined,selection),"回归群")
    const thread = f.store.contexts.forBinding(id,botImScopeId("realm","owner",fresh.id))!.threadId
    const history = (ordinal?:number,offset?:number,query?:string) => f.store.contexts.copiedHistory(id,thread,ordinal,offset,query)
    const head = history()
    expect(head.messages).toHaveLength(6)
    expect(history(head.next!.ordinal,head.next!.offset).messages[0].text).toBe("私聊约定-15")
    expect(history(0,0,"约定-9").messages.map(m=>m.text)).toEqual(["私聊约定-9"])
    expect(f.calls).toHaveLength(0)
  })
  it("releases a revoked legacy shared group and retains its group-only routines", async () => {
    const f = setup(false), id = f.bot.id
    await expect(f.service.create(id,"group","new-sharing",undefined,{mode:"reuse_bot_thread"})).rejects.toThrow(/独立对话/)
    const routine = f.store.saveSchedule(id,{name:"原私聊任务", message:"私下跟进",frequency:"daily",
      runAtTime:"12:00",enabled:false},null)
    const binding = await f.active(await f.oldShared(id,"old-issued"), "旧支付群")
    const key = botImScopeId("realm","owner",binding.id)
    expect(f.store.contexts.forBinding(id,key)?.threadId).toBe(f.bot.threadId)
    expect(() => f.host.sendImConversation(id, key, "post", "继续")).toThrow(/解除/)
    const groupRoutine = f.store.saveSchedule(id, {name:"本群检查",message:"检查本群",frequency:"daily",
      runAtTime:"12:00",enabled:false},null,undefined,undefined,{imConversationId:key,operationId:"old-group-schedule"})
    const oldGroupWork = f.store.getWork(id,groupRoutine.workId!)
    const includeFiles = { mode: "independent" as const, includeWorkspaceFiles: true as const }
    await expect(f.service.create(id, "group", "mixed-files", undefined, includeFiles)).rejects.toThrow(/旧群共用/)
    await f.service.revoke(id,binding.id,binding.version)
    await f.service.list(id)
    const newGroup = f.store.contexts.forBinding(id,key)!
    expect(newGroup.threadId).not.toBe(f.bot.threadId)
    expect(newGroup.groupScopeId).toBe(key)
    expect(f.store.contexts.copiedHistory(id,newGroup.threadId).messages).toEqual([])
    expect(f.store.getBot(id).threadContext).toMatchObject({threadId:f.bot.threadId,privateHistoryAfter:Number.MAX_SAFE_INTEGER})
    expect(f.store.getBot(id).threadContext?.mode).toBeUndefined()
    await expect(f.service.create(id, "group", "old-files", undefined, includeFiles)).rejects.toThrow(/旧群共用/)
    expect(f.store.getWork(id,routine.workId!)).toMatchObject({audienceKey:"desktop",parentThreadId:f.bot.threadId})
    expect(f.store.getWork(id,oldGroupWork.id)).toMatchObject({threadId:oldGroupWork.threadId,
      parentThreadId:newGroup.threadId,audienceKey:"im:" + key})
    expect(f.host.featureScope(id).audience).toBe("desktop")
    expect(f.calls).toHaveLength(0)
  })
  it("upgrades the pre-context schema twice without rewriting private history or a pre-existing group grant", async () => {
    const f = setup(false),
      bot = f.bot
    const group: BotImBinding = {
      id: "pre-upgrade",
      botId: bot.id,
      kind: "group",
      label: "旧群",
      version: 1,
      state: "active",
      conversationKey: "old-group",
      createdAt: new Date().toISOString(),
      expiresAt: new Date(Date.now() + 600000).toISOString()
    }
    f.remote.set(group.id, group)
    await f.service.list(bot.id)
    const before = f.host.snapshot().imConversations![0]
    const old = f.store.enqueue({ botId: bot.id, requestId: "old-message", message: "旧私聊记录" })
    const schedule = f.store.saveSchedule(
      bot.id,
      { name: "旧例行", message: "旧任务", frequency: "daily", runAtTime: "12:00", enabled: false },
      null
    )
    // Simulate exactly the prior schema in this disposable, in-memory control database.
    f.db
      .run(`DROP VIEW bot_im_context_conversations; DROP TABLE bot_group_context_intents; DROP TABLE bot_thread_contexts;
      ALTER TABLE bot_tasks DROP COLUMN thread_context_json;
       ALTER TABLE bot_work_items DROP COLUMN thread_context_json;`)
    for (let attempt = 0; attempt < 2; attempt++) {
      const store = new BotStore(f.db)
      expect(store.getBot(bot.id)).toMatchObject({ threadId: bot.threadId })
      expect(store.getTask(old.id)).toMatchObject({ threadId: bot.threadId, message: "旧私聊记录" })
      expect(store.getTask(old.id).threadContext).toBeUndefined()
      expect(store.getWork(bot.id, schedule.workId!).audienceKey).toBe("desktop")
      expect(store.contexts.get(bot.id, before.threadId!)).toBeUndefined()
      expect(store.imGateway.groupConversations().find((g) => g.id === before.id)?.threadId).toBe(
        before.threadId
      )
    }
  })
  it("rolls back a partially imported group and retries activation with the original Thread", async () => {
    const f = setup(),
      pending = await f.service.create(f.bot.id, "group", "atomic", undefined, { mode: "connect_current" })
    f.db.run(
      `CREATE TRIGGER fail_local_activation BEFORE UPDATE OF ready ON bot_group_context_intents WHEN NEW.ready=1 BEGIN SELECT RAISE(ABORT,'activation write failed'); END`
    )
    const failed = await f.active(pending, "pay-atomic"),
      localId = botImScopeId("realm", "owner", pending.id)
    expect(failed.localError).toBeTruthy()
    expect(f.store.contexts.intent(localId)?.ready).toBe(false)
    expect(f.store.getBot(f.bot.id).threadContext).toBeUndefined()
    expect(f.host.snapshot().imConversations).toHaveLength(0)
    const delivery = f.event(failed, "first-atomic")
    await f.service.receive(delivery)
    expect(f.client.sendAcknowledgement.mock.calls.some(([ack]) => ack.type === "busy")).toBe(true)
    expect(f.calls).toHaveLength(0)
    expect(f.client.acquireBotPermit).not.toHaveBeenCalled()
    f.db.run("DROP TRIGGER fail_local_activation")
    const ready = await f.active(pending, "pay-atomic")
    expect(ready.localError).toBeUndefined()
    await f.service.receive({ ...delivery, event: { ...delivery.event, redelivered: true } })
    await eventually(() => f.calls.length === 1)
    expect(f.calls[0].threadId).toBe(f.bot.threadId)
    expect(f.host.snapshot().imConversations![0].threadId).toBe(f.calls[0].threadId)
  })
  it("keeps independent groups out of project discovery and writes without blocking ordinary group work", async () => {
    const resolve = vi.fn(async () => ({ kind: "directory" as const, path: "/repos/pay/subdirectory" }))
    const projectForDirectory = vi.fn(async () => ({ kind: "project" as const, projectId: "pay", projectName: "支付", path: "/repos/pay" }))
    const list = vi.fn(async () => [{ id: "pay", name: "支付" }])
    const results: unknown[] = []
    const f = fixture(async (task, host) => {
      results.push(await host.workProjects(task.id, "支付"))
      return { state: "completed", result: "项目查询完成" }
    }, undefined, () => true, { resolve, projectForDirectory, projects: vi.fn() }, undefined, 2, undefined, undefined, { availableProjects: list })
    const first = await f.binding()
    const second = await f.binding()
    const groupId = botImScopeId("realm", "owner", first.id)
    const conversation = f.store.contexts.forBinding(f.bot.id, groupId)!
    expect(conversation.threadId).not.toBe(f.bot.threadId)
    expect(conversation.threadId).not.toBe(f.store.contexts.forBinding(f.bot.id, botImScopeId("realm", "owner", second.id))?.threadId)
    expect(new BotStore(f.db).contexts.forBinding(f.bot.id, groupId)).toEqual(conversation)
    await f.service.receive(f.event(first, "list-projects", "查一下项目"))
    await eventually(() => results.length === 1)
    expect(results).toEqual([{ items: [], nextCursor: null }])
    expect(list).not.toHaveBeenCalled()
    const input = { botId: f.bot.id, imConversationId: groupId, operationId: "create", title: "检查", goal: "核对清单" }
    await expect(f.host.createWork({ ...input, workspace: { kind: "project", projectId: "pay" } })).rejects.toThrow("无权操作项目")
    await expect(f.host.createWork({ ...input, workspace: { kind: "directory", path: "/repos/pay/subdirectory" } })).rejects.toThrow("无权操作项目")
    expect(projectForDirectory).toHaveBeenCalledWith("/repos/pay/subdirectory")
    expect((await f.host.createWork(input)).work).toMatchObject({
      spaceId: null, parentThreadId: conversation.threadId, audienceKey: `im:${groupId}`
    })
  })
  it("retries an independent group binding with the same original command", async () => {
    const f = setup()
    const operationId = "pending-before-retry"
    const before = await f.service.create(f.bot.id, "group", operationId)
    const retry = await f.service.create(f.bot.id, "group", operationId)
    expect(retry.id).toBe(before.id)
    expect(await f.active(retry, "existing-group")).toMatchObject({ state: "active", contextMode: "independent" })
  })

  it.each(["manual", "key_updates"] as const)(
    "uses one explicit @ on a group connected to the ordinary main chat (%s)", async mode => {
      const refs = ["c".repeat(64)]
      const f = setup(true, async (task, host) => {
        if (task.message === "这条发群") {
          await host.searchGroupMembers(task.id, undefined, "小王", 0)
          expect(host.setReplyMentions(task.id, refs)).toBe(0)
        }
        return { state: "completed", result: "好的" }
      })
      Object.assign(f.client, { supportsGroupMentions: () => true,
        searchGroupMembers: async () => ({ members: [{ name: "小王", memberRef: refs[0], role: "member" }], hasMore: false }) })
      const pending = await f.service.create(f.bot.id, "group", "at-main", undefined, { mode: "connect_current" })
      const group = await f.active(pending, "协作群")
      const id = botImScopeId("realm", "owner", group.id)
      f.host.setGroupPublicationMode(f.bot.id, id, mode)
      f.host.sendImConversation(f.bot.id, id, "at", "这条发群", "group", [], undefined, undefined, refs, ["小王"])
      await eventually(() => f.client.submitReply.mock.calls.length === 2)
      f.host.sendImConversation(f.bot.id, id, "next", "仅本人", "app")
      await eventually(() => f.calls.length === 2 && f.calls.every(task => f.store.getTask(task.id).state === "completed"))
      expect(f.calls.every(task => task.threadId === f.bot.threadId)).toBe(true)
      expect(f.client.submitReply.mock.calls.map(([r]) => r.message.mentionMemberRefs)).toEqual([refs, undefined])
      expect(f.client.submitReply.mock.calls[1][0].message.content).toBe("好的")
      expect(f.store.imGateway.publicationMode(id)).toBe(mode)
      expect(f.errors).toEqual([])
    }
  )

  it.each(["connect_current", "independent"] as const)(
    "uses an App member selection as private context without notifying namesakes (%s)", async mode => {
      const refs = ["a".repeat(64), "b".repeat(64)]
      const f = setup()
      Object.assign(f.client, { supportsGroupMentions: () => true,
        searchGroupMembers: async () => ({ members: refs.map((memberRef, i) => ({
          memberRef, name: "小王", nickname: i ? "产品" : "开发", role: "member"
        })), hasMore: false }) })
      const pending = await f.service.create(f.bot.id, "group", "select", undefined, { mode })
      const group = await f.active(pending, "协作群")
      const id = botImScopeId("realm", "owner", group.id)
      f.host.setGroupPublicationMode(f.bot.id, id, "key_updates")
      await f.service.searchGroupMembers(id, "小王")
      const send = (ref: string, version = group.version) => f.host.sendImConversation(
        f.bot.id, id, "private-ref", "之前怎么说的？", "app", [], undefined, undefined, [ref], ["小王"], version)
      expect(() => send(refs[1], group.version + 1)).toThrow()
      expect(() => send("f".repeat(64))).toThrow()
      send(refs[1])
      send(refs[1])
      expect(() => send(refs[0])).toThrow()
      await eventually(() => f.calls.length === 1 && f.store.getTask(f.calls[0].id).state === "completed")
      const task = f.calls[0]
      expect(task.threadId === f.bot.threadId).toBe(mode === "connect_current")
      expect(task.message).toBe("之前怎么说的？")
      expect(task.origin).toMatchObject({ kind: "user", mentionLabels: ["小王"] })
      const facts = f.host.groupTurnContext(task)
      expect(facts).toContain('"replyAudience":"app"')
      expect(facts).toContain(refs[1])
      expect(facts).toContain("产品")
      expect(facts).not.toContain(refs[0])
      expect(f.db.exec("SELECT count(*) FROM bot_im_outbox")[0].values).toEqual([[0]])
      expect(f.client.submitReply).not.toHaveBeenCalled()
      expect(f.errors).toEqual([])
    }
  )

  it.each([false, true])("addresses one reply from a linked main thread and keeps the owner's original private (reference=%s)", async selected => {
    const ref = "a".repeat(64)
    const f = setup(true, async (task, host) => {
      await host.searchGroupMembers(task.id, undefined, "小王", 0)
      host.setReplyMentions(task.id, [ref])
      return { state: "completed", result: "请评估" }
    })
    Object.assign(f.client, { supportsGroupMentions: () => true,
      searchGroupMembers: async () => ({ members: [{ memberRef: ref, name: "小王", role: "member" }], hasMore: false }) })
    const pending = await f.service.create(f.bot.id, "group", "attach", undefined, { mode: "connect_current" })
    const group = await f.active(pending, "协作群")
    const id = botImScopeId("realm", "owner", group.id)
    if (selected) {
      await f.service.searchGroupMembers(id, "小王")
      f.host.sendImConversation(f.bot.id, id, "one", "私下分析后通知他", "app", [], undefined, undefined, [ref], ["小王"], group.version)
    } else f.host.sendImConversation(f.bot.id, id, "one", "私下分析", "app")
    await eventually(() => f.client.submitReply.mock.calls.length > 0 || f.errors.length > 0)
    expect(f.errors).toEqual([])
    expect(f.client.submitReply.mock.calls.map(([r]) => r.message)).toEqual([
      { type: "text", content: "请评估", mentionMemberRefs: [ref] }
    ])
  })

  it("keeps the personal channel when linking a group and forwards App and group turns on the original Bot thread", async () => {
    let originalWorkId = ""
    const f = setup(true, async (task, host) => {
      if (task.message === "继续检查原任务") {
        host.recordPreparedInput(task.id, task.id, task.message)
        host.sendWork({ taskId: task.id, callId: "continue", key: "continue" }, originalWorkId, "复核原文件")
      }
      return { state: "completed", result: "reply:" + task.message }
    })
    const id = f.bot.id
    const previous = await f.host.createWork({ botId: id, operationId: "existing-work", title: "检查文件", goal: "读原文件" })
    originalWorkId = previous.work.id
    // Completion can precede delivery of the work result to the main conversation.
    await eventually(() => {
      const tasks = f.store.recentTasks()
      return tasks.some(t => t.origin.kind === "work_result" && t.origin.workId === originalWorkId) &&
        tasks.every(t => t.state === "completed")
    })
    const dm = await f.binding("dm")
    const other = await f.binding()
    const selection = { mode: "connect_current" as const }
    const pending = await f.service.create(id, "group", "attach-current", undefined, selection)
    expect(f.remote.get(dm.id)?.state).toBe("active")
    expect(f.store.getBot(id).threadContext?.groupScopeId).toBeUndefined()
    const group = await f.active(pending, "支付研发群")
    expect(group.localError).toBeUndefined()
    expect(f.remote.get(dm.id)?.state).toBe("active")
    const route = botImScopeId("realm", "owner", group.id)
    expect(f.store.getBot(id)).toMatchObject({ threadId: f.bot.threadId,
      threadContext: { mode: "connect_current", groupScopeId: route } })
    expect(f.host.listWorks(id).items.map(item => item.id)).toContain(originalWorkId)
    expect(f.host.getWork(id, originalWorkId).threadId).toBe(previous.work.threadId)
    expect(() => f.host.send({ botId: id, requestId: "old-composer", message: "走旧私聊" })).toThrow(/群消息输入框/)
    expect(f.host.snapshot().personalIm).toMatchObject([{ botId: id, bindingId: dm.id }])
    expect(f.host.snapshot().imConversations?.find(item => item.id === route)?.ownerDm).toMatchObject({ connected: true })
    f.host.sendImConversation(id, route, "from-app", "本周安排")
    f.host.sendImConversation(id, route, "from-app", "本周安排")
    // The two independent delivery queues can finish in either order.
    const posts = (channel: BotImBinding) => f.client.submitReply.mock.calls
      .flatMap(([r]) => r.conversationKey === channel.conversationKey ? [r.message.content] : [])
    await eventually(() => [group, dm].every(channel => posts(channel).includes("reply:本周安排")))
    expect(posts(group)).toEqual(["来自 App 的消息\n---\n本周安排", "reply:本周安排"])
    expect(posts(dm)).toEqual(["reply:本周安排"])
    await f.service.receive(f.event(group, "from-group", "继续检查原任务"))
    await eventually(() => f.calls.some(t => t.workId === originalWorkId && t.message === "复核原文件"))
    for (const message of ["本周安排", "继续检查原任务"]) {
      const task = f.calls.find(t => t.message === message)!
      expect(task.threadId).toBe(f.bot.threadId)
      expect(botMemoryContext(task)).toMatchObject({ groupId: route })
    }
    expect(f.calls.find(t => t.message === "复核原文件")?.mockSource?.bindingId).toBe(route)
    expect(f.host.imConversationHistory(id, botImScopeId("realm", "owner", other.id)).items).toEqual([])
    await expect(f.service.create(id, "group", "another-current", undefined, selection)).rejects.toThrow()
    expect(f.errors).toEqual([])
  })
  it.each(["manual", "key_updates", "sync_conversation"] as const)(
    "admits a DM after connecting the main group and keeps the two reply channels independent (%s)", async mode => {
      const f = setup()
      const botId = f.bot.id
      const link = await f.service.create(botId, "group", "shared", undefined, { mode: "connect_current" })
      const group = await f.active(link, "协作群")
      const id = botImScopeId("realm", "owner", group.id)
      f.host.setGroupPublicationMode(botId, id, mode)
      const dm = await f.binding("dm")
      const personal = botImScopeId("realm", "owner", dm.id)
      expect(f.host.snapshot().personalIm).toMatchObject([{ bindingId: dm.id, connected: true }])
      expect(f.store.imGateway.dmGroup(personal)).toBeUndefined()
      const input = f.event(dm, "private-main", "本人私聊")
      await f.service.receive(input)
      await f.service.receive({ ...input, event: { ...input.event, redelivered: true } })
      const sync = mode === "sync_conversation"
      f.host.sendImConversation(botId, id, "desktop", "本人桌面", sync ? "sync" : "app")
      await f.service.receive(f.event(group, "member", "群里来信"))
      const rows = (message: string) => f.db.exec(
        "SELECT o.binding_id FROM bot_im_outbox o JOIN bot_tasks t ON t.id=o.source_task_id WHERE t.message=? ORDER BY o.queue_seq",
        [message])[0]?.values.flat() ?? []
      await eventually(() => f.calls.length === 3 && f.calls.every(t => f.store.getTask(t.id).state === "completed"))
      expect(f.calls.every(t => t.threadId === f.bot.threadId && t.threadContext?.groupScopeId === id)).toBe(true)
      expect(rows("本人私聊")).toEqual(sync ? [id, id, personal] : [personal])
      expect(rows("本人桌面")).toEqual(sync ? [id, id, personal] : [personal])
      expect(rows("群里来信")).toEqual([id])
      await eventually(() => f.client.submitReply.mock.calls.length === (sync ? 7 : 3))
      expect(f.client.submitReply.mock.calls.filter(([r]) => r.conversationKey === dm.conversationKey)).toHaveLength(2)
      expect(f.errors).toEqual([])
    })

  function beforeNextPermit(f: ReturnType<typeof fixture>, change: () => void | Promise<void>) {
    const permit = f.client.acquireBotPermit.getMockImplementation()!
    f.client.acquireBotPermit.mockImplementationOnce(async request => {
      await change()
      return permit(request)
    })
  }

  it("freezes a DM before it waits behind another message in the same conversation", async () => {
    const { f, dm, id } = await ownerGroupFixture("connect_current", undefined)
    f.host.setGroupPublicationMode(f.bot.id, id, "manual")
    let queued!: Promise<void>
    beforeNextPermit(f, () => {
      queued = f.service.receive(f.event(dm, "second", "第二条"))
      f.host.setGroupPublicationMode(f.bot.id, id, "sync_conversation")
    })
    await f.service.receive(f.event(dm, "first", "第一条"))
    await queued
    await eventually(() => f.calls.length === 2 && f.calls.every(t => f.store.getTask(t.id).state === "completed"))
    expect(f.db.exec("SELECT 1 FROM bot_im_outbox WHERE binding_id=?", [id])[0].values).toEqual([])
    expect(f.errors).toEqual([])
  })

  it("returns work commissioned by a queued DM only to its original owner after a group switch", async () => {
    const f = setup(true, async (task, host) => {
      if (task.origin.kind === "work_result") return { state: "completed", result: "核对结果" }
      if (task.workId) return { state: "completed", result: "已核对" }
      host.recordPreparedInput(task.id, task.id, task.message)
      await host.createWork({ botId: task.botId, operationId: task.id, title: "核对", goal: task.message },
        { taskId: task.id, callId: task.id, key: task.id })
      return { state: "completed", result: "已收到" }
    })
    const dm = await f.binding("dm")
    const attach = async (name: string) => {
      const group = await f.active(await f.service.create(f.bot.id, "group", name, undefined, { mode: "connect_current" }), name)
      f.host.setGroupPublicationMode(f.bot.id, botImScopeId("realm", "owner", group.id), "sync_conversation")
      return group
    }
    const first = await attach("first")
    beforeNextPermit(f, async () => {
      await f.service.revoke(f.bot.id, first.id, first.version)
      await attach("second")
    })
    await f.service.receive(f.event(dm, "work", "核对账单"))
    await eventually(() => f.calls.length === 3 && f.calls.every(t => f.store.getTask(t.id).state === "completed"))
    expect(f.calls.every(t => !f.store.mentionTarget(t))).toBe(true)
    expect(f.db.exec("SELECT binding_id,text FROM bot_im_outbox ORDER BY queue_seq")[0].values)
      .toEqual(["已收到", "核对结果"].map(text => [botImScopeId("realm", "owner", dm.id), text]))
    expect(f.errors).toEqual([])
  })

  it.each(["join", "replace", "reconnect", "enable", "disable", "leave"] as const)(
    "keeps a pending DM private across a group change (%s)", async change => {
      const f = setup()
      const dm = await f.binding("dm")
      const attach = async (op: string, name: string) => f.active(
        await f.service.create(f.bot.id, "group", op, undefined, { mode: "connect_current" }), name)
      const mode = (group: BotImBinding, sync: boolean) => f.host.setGroupPublicationMode(
        f.bot.id, botImScopeId("realm", "owner", group.id), sync ? "sync_conversation" : "manual")
      const input = f.event(dm, "private-before-change", "仅给本人的消息")
      const original = change === "join" ? undefined : await attach("first", "A")
      if (original) mode(original, change !== "enable")
      beforeNextPermit(f, async () => {
        if (original && ["replace", "reconnect", "leave"].includes(change))
          await f.service.revoke(f.bot.id, original.id, original.version)
        if (change === "leave") return
        if (change === "join" || change === "replace" || change === "reconnect")
          mode(await attach("next", change === "reconnect" ? "A" : "B"), true)
        else mode(original!, change !== "disable")
      })
      await f.service.receive(input)
      await eventually(() => f.client.submitReply.mock.calls.some(([r]) => r.conversationKey === dm.conversationKey))
      expect(f.calls).toHaveLength(1)
      expect(f.calls[0].threadId).toBe(f.bot.threadId)
      expect(f.client.submitReply.mock.calls.map(([reply]) => [reply.conversationKey, reply.message.content]))
        .toEqual([[dm.conversationKey, "reply:仅给本人的消息"]])
      expect(f.db.exec("SELECT binding_id,delivery_kind FROM bot_im_outbox")[0].values)
        .toEqual([[botImScopeId("realm", "owner", dm.id), "final"]])
      if (["join", "replace", "reconnect"].includes(change)) expect(f.store.mentionTarget(f.calls[0])).toBeUndefined()
      expect(f.errors).toEqual([])
    })

  it.each((["independent", "connect_current"] as const).flatMap(room =>
    (["manual", "key_updates"] as const).map(initial => ({ room, initial }))))(
    "does not widen a pending $initial DM's task audience in $room", async ({ room, initial }) => {
      const f = setup(false)
      const { store, host, bot } = f
      const dm = await f.binding("dm")
      const group = await f.binding("group", { mode: room })
      const id = botImScopeId("realm", "owner", group.id)
      if (room === "independent") await host.movePersonal(dm, { id, version: group.version })
      host.setGroupPublicationMode(bot.id, id, initial)
      beforeNextPermit(f, () => { host.setGroupPublicationMode(bot.id, id, "sync_conversation") })
      await f.service.receive(f.event(dm, "delayed", "核对账单"))
      const root = store.recentTasks()[0]
      store.transition(root.id, "running")
      store.recordPreparedInput(root.id, root.message)
      const { task } = store.createWork({ botId: bot.id, operationId: "audit", title: "核对", goal: root.message },
        { taskId: root.id, key: "audit", callId: "audit" })
      store.settle(root.id, "completed", null, "已受理")
      const execution = store.transition(task.id, "running")
      expect(store.mentionTarget(execution)?.bindingId).toBe(id)
      expect(store.workSyncTarget(execution, "progress")).toBeUndefined()
      expect(store.workSyncTarget(execution)?.bindingId).toBe(initial === "key_updates" ? id : undefined)
      expect(f.db.exec("SELECT 1 FROM bot_im_outbox WHERE binding_id=?", [id])[0].values).toEqual([])
    })

  it.each(["manual", "sync_conversation", "missing"] as const)(
    "uses only the original DM grant on gateway redelivery (%s)", async initial => {
      const { f, dm, id } = await ownerGroupFixture("independent", undefined)
      const input = f.event(dm, "held", "断线前")
      if (initial !== "missing") {
        f.host.setGroupPublicationMode(f.bot.id, id, initial)
        f.client.sendAcknowledgement.mockImplementationOnce(async () => f.service.disconnected())
        await f.service.receive(input)
        expect(f.client.acquireBotPermit).not.toHaveBeenCalled()
        await f.service.list(f.bot.id)
      }
      f.host.setGroupPublicationMode(f.bot.id, id, "sync_conversation")
      const replay = { ...input, event: { ...input.event, redelivered: true } }
      await f.service.receive(replay)
      await f.service.receive(replay)
      await eventually(() => f.client.submitReply.mock.calls.some(([r]) => r.conversationKey === dm.conversationKey))
      expect(f.calls).toHaveLength(1)
      expect(f.db.exec("SELECT text FROM bot_im_outbox WHERE binding_id=? ORDER BY queue_seq", [id])[0].values.flat())
        .toEqual(initial === "sync_conversation" ? ["来自招乎私聊的消息\n---\n断线前", "reply:断线前"] : [])
      expect(f.errors).toEqual([])
    })

  it("keeps a main DM across group release and reconnect and uses only the live group version", async () => {
    const f = setup()
    const botId = f.bot.id
    const dm = await f.binding("dm")
    const scope = (binding: BotImBinding) => botImScopeId("realm", "owner", binding.id)
    const group = await f.active(await f.service.create(botId, "group", "connect", undefined,
      { mode: "connect_current" }), "本群")
    await f.service.revoke(botId, group.id, group.version)
    await f.service.receive(f.event(dm, "private", "解群后"))
    await eventually(() => f.client.submitReply.mock.calls.length === 1)
    expect(f.calls[0].origin.appGroupBindingId).toBeUndefined()
    expect(f.client.submitReply.mock.calls[0][0].conversationKey).toBe(dm.conversationKey)
    const next = await f.active(await f.service.create(botId, "group", "reconnect", undefined,
      { mode: "reconnect", previousBindingId: group.id }), group.conversationKey!)
    f.host.setGroupPublicationMode(botId, scope(next), "sync_conversation")
    await f.service.receive(f.event(dm, "after-reconnect", "重新接回"))
    await eventually(() => f.client.submitReply.mock.calls.length === 4)
    expect(f.calls[1]).toMatchObject({ threadId: f.bot.threadId, threadContext: { groupScopeId: scope(group) },
      origin: { appGroupBindingId: scope(next), appGroupGrantVersion: next.version } })
    expect(f.store.imGateway.personalGrant(botId)?.id).toBe(scope(dm))
    expect(f.client.botBindingCommand.mock.calls.filter(([c]) => c.action === "revoke" && c.bindingId === dm.id)).toEqual([])
    expect(f.errors).toEqual([])
  })

  it("retains the owner's pending private answer across release, but blocks it after a personal switch", async () => {
    const f = setup(false)
    const botId = f.bot.id
    const dm = await f.binding("dm")
    const separate = await f.binding()
    const group = await f.active(await f.service.create(botId, "group", "connect", undefined,
      { mode: "connect_current" }), "本群")
    const id = botImScopeId("realm", "owner", group.id)
    const turn = f.store.sendAppGroupConversation(botId, id, "local", "仅本人", "app")
    f.store.transition(turn.id, "running")
    f.store.settle(turn.id, "completed", null, "仅本人回复")
    const reply = f.store.im.beginDelivery("text")!
    expect(reply.bindingId).toBe(botImScopeId("realm", "owner", dm.id))
    expect(f.store.im.mayDeliver(reply.id)).toBe(true)
    await f.service.revoke(botId, group.id, group.version)
    expect(f.store.im.mayDeliver(reply.id)).toBe(true)
    await f.host.movePersonal(dm, { id: botImScopeId("realm", "owner", separate.id), version: separate.version })
    expect(f.store.im.mayDeliver(reply.id)).toBe(false)
  })

  it("connects, releases and reconnects only the global Bot thread, leaving the Space intact", async () => {
    const workspace = { kind: "project" as const, projectId: "pay", projectName: "支付", path: "/repos/pay" }
    const f = fixture(undefined, undefined, () => false, { resolve: async () => workspace, projects: vi.fn() },
      undefined, 2, undefined, undefined, {
        boardProjects: async () => [{ projectId: "pay", name: "支付", archived: false }],
        prepareProjectMainThread: () => {},
        withContextTransition: async (_bot, _thread, apply) => apply("test")
      })
    const config = await f.host.setProjectConfig("pay", f.bot.id)
    const card = await f.host.createDraftWork({ projectId: "pay", requestKey: "space-draft", title: "核对支付", goal: "检查支付" })
    const pending = await f.service.create(f.bot.id, "group", "connect-current", undefined, { mode: "connect_current" })
    f.remote.set(pending.id, { ...pending, state: "active", conversationKey: "shared-group", instruction: undefined })
    const group = (await f.service.list(f.bot.id)).items.find(binding => binding.id === pending.id)!
    expect(group.localError).toBeUndefined()
    expect(f.host.getBot(f.bot.id).threadContext).toMatchObject({ mode: "connect_current", threadId: f.bot.threadId })
    const bindingId = botImScopeId("realm", "owner", group.id)
    expect(f.store.imGateway.publicationMode(bindingId)).toBe("key_updates")
    f.host.setGroupPublicationMode(f.bot.id, bindingId, "sync_conversation")
    expect(f.store.imGateway.publicationMode(bindingId)).toBe("sync_conversation")
    expect(f.host.snapshot().imConversations?.find(item => item.id === bindingId)?.publicationMode).toBe("sync_conversation")
    f.host.setGroupPublicationMode(f.bot.id, bindingId, "key_updates")
    expect(f.store.imGateway.publicationMode(bindingId)).toBe("key_updates")
    const main = await f.host.sendProjectMessage("pay", { botId: f.bot.id, requestId: "space-message", message: "项目消息" })
    expect(main.threadId).toMatch(/^bot-space-[a-f0-9]{16}$/)
    expect(main).toMatchObject({ spaceId: config.spaceId })
    expect(main.threadContext).toBeUndefined()
    expect(main.mockSource).toBeUndefined()
    expect(botMemoryContext(main)).toEqual({ groupId: `space:${config.spaceId}` })
    const spaceWork = f.store.getWork(f.bot.id, card.id)
    expect(spaceWork).toMatchObject({
      spaceId: config.spaceId, parentThreadId: main.threadId, audienceKey: `space:${config.spaceId}`
    })
    const scopeId = f.host.getBot(f.bot.id).threadContext?.groupScopeId
    await f.service.revoke(f.bot.id, group.id, group.version)
    expect(f.host.getBot(f.bot.id).threadContext?.groupScopeId).toBeUndefined()
    expect(f.store.getWork(f.bot.id, card.id)).toEqual(spaceWork)

    const reconnect = await f.service.create(f.bot.id, "group", "reconnect-space-test", undefined,
      { mode: "reconnect", previousBindingId: group.id })
    f.remote.set(reconnect.id, { ...reconnect, state: "active", conversationKey: group.conversationKey, instruction: undefined })
    const linked = (await f.service.list(f.bot.id)).items.find(binding => binding.id === reconnect.id)
    expect(linked).toMatchObject({ state: "active", contextMode: "connect_current" })
    expect(linked?.localError).toBeUndefined()
    expect(f.host.getBot(f.bot.id).threadContext).toMatchObject({ threadId: f.bot.threadId, groupScopeId: scopeId })
    expect(f.store.getWork(f.bot.id, card.id)).toEqual(spaceWork)
    expect(f.store.getTask(main.id)).toMatchObject({ threadId: main.threadId, spaceId: config.spaceId })
    expect(f.store.contexts.get(f.bot.id, main.threadId)).toBeUndefined()
  })

  it("reconnects only the original group with its stable task audience", async () => {
    const f = setup(false), id = f.bot.id
    const routine = f.store.saveSchedule(id, { name: "私人例行", message: "私人提醒", frequency: "daily", runAtTime: "12:00", enabled: false }, null)
    const pending = await f.service.create(id, "group", "new-direct", undefined, { mode: "connect_current" })
    const original = await f.active(pending, "原群")
    expect(original.localError).toBeUndefined()
    expect(f.store.getWork(id, routine.workId!).audienceKey).toBe("desktop")
    const scope = f.host.getBot(id).threadContext!.groupScopeId
    const gateway = f.client.botBindingCommand.getMockImplementation()!
    f.client.botBindingCommand.mockImplementation(async (command, op) => command.action === "revoke"
      ? { ...original, id: "different-group", state: "revoked" } : gateway(command, op))
    await expect(f.service.revoke(id, original.id, original.version)).rejects.toThrow(/尚未确认/)
    expect(f.host.getBot(id).threadContext?.connected).toBe(true)
    f.client.botBindingCommand.mockImplementation(gateway)
    await f.service.revoke(id, original.id, original.version)
    expect(() => f.host.sendImConversation(id, scope!, "offline", "离线时发送")).toThrow()
    const reconnect = { mode: "reconnect" as const, previousBindingId: original.id }
    const wrong = await f.service.create(id, "group", "wrong-group", undefined, reconnect)
    expect((await f.active(wrong, "别群")).localError).toMatch(/其他群/)
    const right = await f.service.create(id, "group", "same-group", undefined, reconnect)
    expect((await f.active(right, "原群")).localError).toBeUndefined()
    expect(f.host.getBot(id).threadContext).toMatchObject({ threadId: f.bot.threadId, groupScopeId: scope, connected: true })
    f.host.sendImConversation(id, botImScopeId("realm", "owner", right.id), "reconnected", "继续")
  })
  it("moves the same conversation and ordinary work from A to private to B and back to A, without redirecting old replies", async () => {
    let workId = ""
    const f = setup(true, async (task, host) => {
      if (task.message === "续办旧清单") {
        host.recordPreparedInput(task.id, task.id, task.message)
        host.sendWork({ taskId: task.id, callId: "resume", key: "resume" }, workId, "在当前入口续办")
      }
      return { state: "completed", result: "reply:" + task.message }
    })
    const id = f.bot.id, threadId = f.bot.threadId
    const attach = async (group: string, op: string) => {
      const grant = await f.active(await f.service.create(id, "group", op, undefined, { mode: "connect_current" }), group)
      expect(grant.localError).toBeUndefined()
      expect(f.host.getBot(id).threadId).toBe(threadId)
      return grant
    }
    const a = await attach("支付群", "first")
    const routeA = botImScopeId("realm", "owner", a.id)
    const receipt = await f.host.createWork({ botId: id, imConversationId: routeA,
      operationId: "born-in-a", title: "清单", goal: "核对清单" })
    workId = receipt.work.id
    await eventually(() => f.store.recentTasks().every(t => t.state === "completed") &&
      f.service.history(id, a.id).items.some(item => item.state === "accepted" || item.state === "sent"))
    const deliveryStarted = f.client.submitReply.mock.calls.length
    let releaseDelivery!: () => void
    f.client.submitReply.mockImplementationOnce(async () => {
      await new Promise<void>(resolve => { releaseDelivery = resolve })
      return {state: "accepted"}
    })
    await f.service.receive(f.event(a, "pending", "原群待回执"))
    await eventually(() => Boolean(releaseDelivery))
    try {
      await f.service.revoke(id, a.id, a.version)
      expect(f.host.getWork(id, workId)).toMatchObject({ threadId: receipt.work.threadId, parentThreadId: threadId,
        audienceKey: "desktop", threadContext: { nativeWorkAudience: "im:" + routeA, nativeWorkSource: { bindingId: routeA } } })
      const privateTask = f.host.send({botId: id, requestId: "private", message: "解除后私聊"})
      await eventually(() => f.store.getTask(privateTask.id).state === "completed")
      expect(f.host.getBot(id).threadContext).toMatchObject({ privateHistoryAfter: 1 })
      const b = await attach("营销群", "next")
      const routeB = botImScopeId("realm", "owner", b.id)
      expect(f.host.getWork(id, workId)).toMatchObject({ audienceKey: "im:" + routeB, threadId: receipt.work.threadId })
      expect(f.host.getWork(id, workId).source).toBeFalsy()
      expect(f.store.getTask(receipt.task.id).mockSource?.bindingId).toBe(routeA)
      expect(() => f.store.im.validateSource(receipt.task.mockSource!, id)).toThrow()
      f.store.im.publishFiles(receipt.task, "late-file", [{ filePath: "old.md", name: "old.md", size: 5 }])
      f.store.flushReplies()
      expect(f.db.exec("SELECT binding_id,state FROM bot_im_outbox WHERE file_delivery_id IS NOT NULL")[0].values).toEqual([[routeA,"blocked"]])
      releaseDelivery()
      await f.service.receive(f.event(a, "after-revoke", "不应执行"))
      await f.service.receive(f.event(b, "resume-in-b", "续办旧清单"))
      await eventually(() => f.calls.some(t => t.workId === workId && t.mockSource?.bindingId === routeB) &&
        f.store.recentTasks().every(t => t.state === "completed"))
      const deliveries = f.client.submitReply.mock.calls.slice(deliveryStarted).map(([r]) => r)
      expect(deliveries[0]).toMatchObject({ conversationKey: a.conversationKey, message: {content: "reply:原群待回执"} })
      expect(deliveries.filter(r => r.conversationKey === b.conversationKey)
        .every(r => !/私聊|待回执/.test(r.message.content))).toBe(true)
      expect(f.calls.some(t => t.message === "不应执行")).toBe(false)
      await f.service.revoke(id, b.id, b.version)
      await attach("支付群", "back")
      expect(f.host.getBot(id).threadContext?.groupScopeId).toBe(routeA)
      expect(f.host.getWork(id, workId)).toMatchObject({ threadId: receipt.work.threadId, audienceKey: "im:" + routeA })
      expect(f.errors).toEqual([])
    } finally { releaseDelivery() }
  })
  it("returns background stop for App discussion to the main chat only after revoking its direct group", async () => {
    const f = setup(false)
    const id = f.bot.id
    const group = await f.active(
      await f.service.create(id, "group", "direct-grant", undefined, { mode: "connect_current" }), "协作群"
    )
    const bindingId = botImScopeId("realm", "owner", group.id)
    const source = f.store.sendAppGroupConversation(id, bindingId, "local-turn", "在本地核对", "app")
    expect(source.threadId).toBe(f.bot.threadId)
    expect(source.origin.appGroupBindingId).toBe(bindingId)
    expect(source.mockSource).toBeUndefined()
    f.store.transition(source.id, "running")
    f.host.commandLifecycle(source.id).accepted({
      id: "local-command", threadId: source.threadId, command: "node check.js", cwd: "/synthetic", startedAt: Date.now()
    })
    f.store.settle(source.id, "completed", null, "Started")
    f.host.stopConversation(id, undefined, undefined, "background")
    expect(f.cancelBackgroundCommands).not.toHaveBeenCalled()
    await f.service.revoke(id, group.id, group.version)
    expect(f.host.getBot(id).threadContext?.groupScopeId).toBeUndefined()
    expect(f.host.snapshot().backgroundThreads).toContain(source.threadId)
    f.host.stopConversation(id, undefined, undefined, "background")
    expect(f.cancelBackgroundCommands).toHaveBeenCalledExactlyOnceWith(["local-command"])
    expect(f.cancelBackground).not.toHaveBeenCalled()
    expect(f.errors).toEqual([])
  })

  it("uses the linked group for the reviewed result of a new main-chat assignment, not the owner's instruction", async () => {
    const f = setup(false)
    const group = await f.active(
      await f.service.create(f.bot.id, "group", "main-link", undefined, { mode: "connect_current" }), "协作群"
    )
    const id = botImScopeId("realm", "owner", group.id)
    f.host.setGroupPublicationMode(f.bot.id, id, "key_updates")
    const root = f.store.sendAppGroupConversation(f.bot.id, id, "owner-turn", "核对", "app")
    f.store.transition(root.id, "running")
    f.store.recordPreparedInput(root.id, root.message)
    const { task } = f.store.createWork(
      { botId: f.bot.id, operationId: "audit", title: "核对", goal: root.message },
      { taskId: root.id, key: "audit", callId: "audit" }
    )
    expect(task.threadContext?.mode).toBe("connect_current")
    expect(task.origin.appGroupBindingId).toBe(id)
    expect(f.store.workSyncTarget(task)).toMatchObject({ bindingId: id, grantVersion: group.version })
    expect(f.host.groupTurnContext(task)).toContain('"replyAudience":"group"')
    expect(f.store.workSyncTarget(task, "progress")).toBeUndefined()
    expect(f.db.exec("SELECT 1 FROM bot_im_outbox WHERE binding_id=?", [id])[0].values).toEqual([])
  })

  it.each((["private", "previous-group"] as const).flatMap(source =>
    (["app", "dm"] as const).map(entry => ({ source, entry }))))(
    "keeps inherited $source work out of automatic reports when resumed via $entry", async ({ source, entry }) => {
      const f = setup(false)
      const { bot, store, host } = f
      const old = source === "previous-group" ? await f.binding("group", { mode: "connect_current" }) : undefined
      const original = await host.createWork({
        botId: bot.id, operationId: "original", title: "旧任务", goal: "核对旧资料",
        ...(old ? { imConversationId: botImScopeId("realm", "owner", old.id) } : {})
      })
      store.transition(original.task.id, "running")
      store.transition(original.task.id, "completed")
      if (old) await f.service.revoke(bot.id, old.id, old.version)
      const group = await f.binding("group", { mode: "connect_current" })
      const id = botImScopeId("realm", "owner", group.id)
      host.setGroupPublicationMode(bot.id, id, "sync_conversation")
      const dm = entry === "dm" ? await f.binding("dm") : undefined
      if (dm) await f.service.receive(f.event(dm, "follow-up", "继续核对"))
      else store.sendAppGroupConversation(bot.id, id, "follow-up", "继续核对", "sync")
      const root = store.recentTasks().find(t => t.message === "继续核对")!
      store.transition(root.id, "running")
      store.recordPreparedInput(root.id, root.message)
      const next = store.sendWork({ taskId: root.id, key: "resume", callId: "resume" }, original.work.id, "继续")
      expect(next.threadId).toBe(original.work.threadId)
      expect(store.workSyncTarget(next, "progress")).toBeUndefined()
      expect(store.workSyncTarget(next)).toBeUndefined()
      expect(host.groupTurnContext(next)).not.toContain('"replyAudience":"group"')
      store.settle(root.id, "completed", null, "已受理")
      store.transition(next.id, "running")
      store.recordPreparedInput(next.id, next.message)
      expect(store.armWorkResultReview(next.id, "follow-up", false, true)).toBe(true)
      store.settle(next.id, "completed", null, "旧任务执行记录")
      store.flushReplies()
      const review = store.recentTasks().find(t => t.origin.kind === "work_result" && t.origin.review?.phase === "review")!
      store.transition(review.id, "running")
      store.commitWorkResultReview(review.id, null, [], [], undefined, { messageId: "final", finalText: "旧任务报告" })
      store.settle(review.id, "completed", null)
      store.flushReplies()
      const publication = store.recentTasks().find(t => t.origin.kind === "work_result" && t.origin.review?.phase === "publish")!
      store.transition(publication.id, "running")
      expect(store.acknowledgeWorkResultPublication(publication.id)).toBe(true)
      expect(store.getWork(bot.id, original.work.id).threadId).toBe(original.work.threadId)
      expect(f.db.exec("SELECT text FROM bot_im_outbox WHERE binding_id=? ORDER BY queue_seq", [id])[0].values)
        .toEqual([[dm ? "来自招乎私聊的消息\n---\n继续核对" : "来自 App 的消息\n---\n继续核对"], ["已受理"]])
    })

  it.each(["group", "app", "dm"] as const)("retains a reviewed connect_current %s result in the App after disconnect, with no route to a later group", async entry => {
    const f = setup(false)
    const group = await f.active(
      await f.service.create(f.bot.id, "group", "original-link", undefined, {
        mode: "connect_current"
      }),
      "原群"
    )
    const original = botImScopeId("realm", "owner", group.id)
    const dm = entry === "dm" ? await f.binding("dm") : undefined
    if (entry !== "app") await f.service.receive(f.event(dm ?? group, "check-invoice", "核对账单"))
    else f.store.sendAppGroupConversation(f.bot.id, original, "check-invoice", "核对账单", "app")
    const parent = f.store.recentTasks()[0]
    f.store.transition(parent.id, "running")
    f.store.recordPreparedInput(parent.id, parent.message)
    const { task, work } = f.store.createWork(
      { botId: f.bot.id, operationId: "audit", title: "核对账单", goal: parent.message },
      { taskId: parent.id, key: "audit", callId: "audit", ...(dm ? { delivery: { requiredFiles: ["april.md"] } } : {}) }
    )
    f.store.transition(parent.id, "completed")
    f.store.transition(task.id, "running")
    f.store.recordPreparedInput(task.id, task.message)
    expect(f.store.armWorkResultReview(task.id, "native-audit", false, true)).toBe(true)
    if (dm) f.store.recordWorkResultEvidence(task.id, { callId: "final", assistantMessageId: "final",
      files: [{ name: "april.md", filePath: "/work/april.md", attachmentPath: "/saved/april.md", size: 20 }] })
    f.store.settle(task.id, "completed", null, "账单草稿")
    f.store.flushReplies()
    const review = f.store
      .recentTasks()
      .find((t) => t.origin.kind === "work_result" && t.origin.review?.phase === "review")!
    f.store.transition(review.id, "running")
    const summary = "四月账单已核对。"
    f.store.commitWorkResultReview(review.id, null, [], [], undefined, {
      messageId: "april",
      finalText: summary
    })
    f.store.settle(review.id, "completed", null, summary)
    f.store.flushReplies()
    const publication = f.store
      .recentTasks()
      .find((t) => t.origin.kind === "work_result" && t.origin.review?.phase === "publish")!
    await f.service.revoke(f.bot.id, group.id, group.version)
    expect(f.store.getWork(f.bot.id, work.id).audienceKey).toBe("desktop")
    f.store.transition(publication.id, "running")
    if (dm) expect(f.store.getWorkResultPublication(publication.id)?.attachments.map(item => item.file.name)).toEqual(["april.md"])
    expect(f.store.acknowledgeWorkResultPublication(publication.id)).toBe(true)
    f.store.settle(publication.id, "completed", null)
    const other = await f.binding("group", { mode: "connect_current" })
    expect(f.host.getBot(f.bot.id).threadContext?.groupScopeId).toBe(botImScopeId("realm", "owner", other.id))
    expect(f.host.shareDetails(f.bot.id, work.id, "april")).toMatchObject({
      summary,
      groupScopeId: original,
      ...(entry === "group" ? { replyBinding: { id: original, version: group.version } } : {})
    })
    expect(() =>
      f.host.shareWorkResult(f.bot.id, work.id, "april", botImScopeId("realm", "owner", other.id))
    ).toThrow()
    expect(f.service.history(f.bot.id, other.id).items).toEqual([])
    if (dm) {
      const personal = botImScopeId("realm", "owner", dm.id)
      expect(f.db.exec("SELECT binding_id,text,files_json IS NOT NULL FROM bot_im_outbox ORDER BY queue_seq")[0].values)
        .toEqual([[personal, summary, 0], [personal, "", 1]])
    } else {
      expect(f.db.exec("SELECT binding_id,state FROM bot_im_outbox WHERE text=?", [summary])[0].values)
        .toEqual(entry === "group" ? [[original, "blocked"]] : [])
    }
  })

  it("recovers an already revoked direct binding offline on upgrade, without detaching an authorised offline group", async () => {
    const f = setup(false), id = f.bot.id
    const a = await f.active(await f.service.create(id, "group", "original", undefined, {mode:"connect_current"}), "原群")
    const key = botImScopeId("realm", "owner", a.id)
    f.service.disconnected()
    expect(f.store.contexts.disconnectedMainBots()).toEqual([])
    // Model the durable state of older Apps, before revocation also released the main conversation.
    f.store.im.revoke(id, key, a.version)
    await f.host.stop()
    const store = new BotStore(f.db)
    const host = new LocalBotHost(store, {onAvailable: () => () => {}, acquire: () => null})
    try {
      expect(host.getBot(id)).toMatchObject({threadId: f.bot.threadId})
      expect(host.getBot(id).threadContext?.groupScopeId).toBeUndefined()
      expect(store.contexts.disconnectedMainBots()).toEqual([])
      expect(store.contexts.forBinding(id, key)).toMatchObject({connected:false, groupScopeId:key})
      expect(host.send({botId:id, requestId:"after-upgrade", message:"继续私聊"}).threadId).toBe(f.bot.threadId)
    } finally { await host.stop() }
  })
  it("keeps the original personal binding when a direct group instruction goes stale", async () => {
    const f = setup()
    const dm = await f.binding("dm")
    const pending = await f.service.create(f.bot.id, "group", "before-change", undefined, { mode: "connect_current" })
    f.advance()
    expect((await f.active(pending, "旧指令群")).localError).toMatch(/重新确认/)
    expect(f.remote.get(dm.id)?.state).toBe("active")
    expect(f.store.getBot(f.bot.id).threadContext?.mode).toBeUndefined()
  })
  it("holds new inputs on legacy sharing, then runs App/DM separately from the group and returns each reply to its origin", async () => {
    let running = 0, peak = 0
    let release!: () => void
    const hold = new Promise<void>(resolve => {release = resolve})
    const f = setup(true, async task => {
      peak = Math.max(peak, ++running)
      await hold
      running--
      return {state:"completed",result:"reply:" + task.message}
    })
    const bot = f.bot
    const dm = await f.binding("dm")
    const pending = await f.oldShared(bot.id, "share")
    expect(f.store.getBot(bot.id).threadContext?.mode).toBeUndefined()
    const legacyGroup = await f.active(pending, "pay-group")
    expect(legacyGroup.localError).toBeUndefined()
    const scope = f.store.getBot(bot.id).threadContext!
    expect(scope).toMatchObject({
      threadId: bot.threadId,
      mode: "reuse_bot_thread",
      connected: true
    })
    await f.service.receive(f.event(legacyGroup, "old-group", "旧群输入"))
    expect(f.calls).toHaveLength(0)
    expect(() => f.host.send({botId:bot.id,requestId:"before-revoke",message:"暂不写入"})).toThrow(/解除/)
    await f.service.revoke(bot.id, legacyGroup.id, legacyGroup.version)
    await f.service.receive(f.event(legacyGroup, "old-group", "旧群输入"))
    expect(f.calls).toHaveLength(0)
    const group = await f.active(await f.service.create(bot.id, "group", "independent-after-revoke"), "pay-group")
    const ingress = f.event(group, "from-group", "群里的标记")
    await Promise.all([
      f.service.receive(ingress),
      f.service.receive(f.event(dm, "from-dm", "本人私聊标记"))
    ])
    f.host.send({ botId: bot.id, requestId: "owner-input", message: "App 标记" })
    try {
      await eventually(() => running === 2)
      expect(f.store.recentTasks().filter(t=>t.threadId === bot.threadId && ["queued","running"].includes(t.state))).toHaveLength(2)
    } finally { release() }
    await eventually(
      () =>
        f.calls.length === 3 && f.calls.every((t) => f.store.getTask(t.id).state === "completed")
    )
    for (const t of f.calls) {
      if (t.message === "群里的标记") {
        expect(t.threadId).not.toBe(bot.threadId)
        expect(botMemoryContext(t)).toEqual({groupId:botImScopeId("realm","owner",group.id)})
      } else {
        expect(t.threadId).toBe(bot.threadId)
        expect(botMemoryContext(t).groupId).toBeUndefined()
      }
    }
    await eventually(() =>
      f.client.submitReply.mock.calls.some(([r]) => r.conversationKey === group.conversationKey)
    )
    expect(
      f.client.submitReply.mock.calls
        .filter(([r]) => r.conversationKey === group.conversationKey)
        .every(([r]) => r.message.content === "reply:群里的标记")
    ).toBe(true)
    expect(peak).toBe(2)
    await f.service.receive({...ingress,event:{...ingress.event,redelivered:true}})
    expect(f.calls).toHaveLength(3)
    await f.service.revoke(bot.id, group.id, group.version)
    f.host.send({ botId: bot.id, requestId: "after-revoke", message: "继续" })
    await eventually(() => f.calls.length === 4)
    expect(botMemoryContext(f.calls[3]).groupId).toBeUndefined()
    expect(f.store.contexts.forBinding(bot.id,scope.groupScopeId!)?.connected).toBe(false)
  })
  it("holds the first event when confirmed history changes and never creates a substitute thread", async () => {
    const f = setup()
    const pending = await f.oldShared(f.bot.id, "stale")
    await expect(
      f.service.create(f.bot.id, "group", "stale", undefined, { mode: "independent" })
    ).rejects.toThrow("选择")
    f.advance()
    const group = await f.active(pending, "group-one")
    expect(group.localError).toMatch(/重新确认/)
    await f.service.receive(f.event(group))
    expect(f.client.sendAcknowledgement.mock.calls.some(([ack]) => ack.type === "busy")).toBe(true)
    expect(f.calls).toHaveLength(0)
    expect(f.store.getBot(f.bot.id).threadContext).toBeUndefined()
    expect(f.host.snapshot().imConversations).toHaveLength(0)
    expect(
      new BotStore(f.db).contexts.intent(botImScopeId("realm", "owner", pending.id))?.ready
    ).toBe(false)
  })
  it("blocks live turns and routines before consent and fences a paused private routine", async () => {
    const f = setup(false),
      id = f.bot.id
    const ask = () =>
      f.oldShared(id, "guard")
    const running = f.store.enqueue({ botId: id, requestId: "first", message: "旧对话" })
    await expect(ask()).rejects.toThrow(/任务|待办/)
    f.store.transition(running.id, "running")
    f.store.settle(running.id, "completed", null)
    const routineInput = {
      name: "午报",
      message: "准备午报",
      frequency: "daily" as const,
      runAtTime: "12:00",
      enabled: true
    }
    const routine = f.store.saveSchedule(id, routineInput, "2099-02-20T04:00:00Z")
    await expect(ask()).rejects.toThrow(/例行任务/)
    const paused = f.store.saveSchedule(id, { ...routineInput, enabled: false }, null, {
      id: routine.id,
      version: routine.version
    })
    const privateWork = f.store.getWork(id, routine.workId!)
    f.store.setProjectConfig("p", id)
    f.store.ensureProjectMainThread("p", () => {})
    const featureWork = f.store.insertBoardDraft({ projectId: "p", featureSlug: "f",
      requestKey: "feature", title: "原 Feature", goal: "继续跟进" })
    const ownerId = `work:${featureWork.id}`
    const connection = await ask()
    await f.active(connection, "A")
    expect(() =>
      f.store.saveSchedule(id, routineInput, "2099-02-20T04:00:00Z", {
        id: paused.id,
        version: paused.version
      })
    ).toThrow(/范围已变化/)
    expect(f.store.getWork(id, privateWork.id)).toMatchObject({
      threadId: privateWork.threadId,
      audienceKey: "desktop"
    })
    expect(f.store.features.owner(ownerId).audience).toBe(`space:${featureWork.spaceId}`)
    expect(() => f.store.features.owner(ownerId, f.host.featureScope(id))).toThrow()
  })
  it("continues independently scoped group work after revoking a legacy connection without exposing private routines", async () => {
    const f = setup(false),
      id = f.bot.id
    const paused = f.store.saveSchedule(
      id,
      {
        name: "同名任务",
        message: "旧私聊任务",
        frequency: "daily",
        runAtTime: "12:00",
        enabled: false
      },
      null
    )
    const legacy = f.store.getWork(id, paused.workId!)
    const legacyGroup = await f.active(await f.oldShared(id, "new-shared"), "支付研发群")
    await f.service.revoke(id, legacyGroup.id, legacyGroup.version)
    const group = await f.active(await f.service.create(id, "group", "new-independent"), "支付研发群")
    await f.service.receive(f.event(group, "group-work", "生成群报告"))
    const request = f.store.recentTasks().find((t) => t.message === "生成群报告")!
    f.store.transition(request.id, "running")
    f.store.recordPreparedInput(request.id, request.message)
    expect(() => f.store.assertWorkAudience(request, legacy.id)).toThrow()
    const created = f.store.createWork(
      { botId: id, operationId: "group-work", title: "同名任务", goal: "本群报告" },
      { taskId: request.id, key: "create", callId: "create" }
    )
    f.store.transition(request.id, "completed")
    f.store.transition(created.task.id, "running")
    f.store.settle(created.task.id, "completed", null)
    const owner = f.store.enqueue({
      botId: id,
      requestId: "private-continuation",
      message: "从 App 继续",
      workId: created.work.id
    })
    expect(owner.threadId).toBe(created.work.threadId)
    expect(owner.mockSource).toBeUndefined()
    expect(owner.origin.appGroupBindingId).toBe(request.mockSource!.bindingId)
    expect(owner.threadContext?.groupScopeId).toBe(request.mockSource!.bindingId)
    expect(f.store.assertWorkAudience(owner, created.work.id).id).toBe(created.work.id)
    const app = f.store.enqueue({ botId: id, requestId: "owner-main", message: "App 指令" })
    expect(() => f.store.assertWorkAudience(app, created.work.id)).toThrow()
    expect(f.host.listWorks(id).items.map((w) => w.id)).not.toContain(created.work.id)
    expect(f.host.listWorks(id).items.map((w) => w.id)).toContain(legacy.id)
  })
  it("recovers a lost creation receipt with the original operation before admitting the first group event", async () => {
    const f = setup(),
      original = f.client.botBindingCommand.getMockImplementation()!
    f.client.botBindingCommand.mockImplementationOnce(async (c, op) => {
      await original(c, op)
      throw new Error("连接中断")
    })
    await expect(
      f.oldShared(f.bot.id, "lost-receipt")
    ).rejects.toThrow("连接中断")
    const [pending] = f.remote.values()
    const active = {
      ...pending,
      state: "active" as const,
      conversationKey: "sales",
      peerLabel: "营销群"
    }
    delete active.instruction
    f.remote.set(active.id, active)
    await f.service.receive(f.event(active, "race"))
    expect(f.client.sendAcknowledgement.mock.calls.some(([a]) => a.type === "busy")).toBe(true)
    await f.service.list(f.bot.id)
    expect(f.store.getBot(f.bot.id).threadContext?.mode).toBe("reuse_bot_thread")
    await f.service.revoke(f.bot.id, active.id, active.version)
    await f.service.receive(f.event(active, "race"))
    expect(f.calls).toHaveLength(0)
    f.host.send({ botId: f.bot.id, requestId: "private", message: "继续私聊" })
    await eventually(() => f.calls.length === 1)
    expect(f.calls[0].threadId).toBe(f.bot.threadId)
    expect(f.calls[0].mockSource).toBeFalsy()
    expect(f.remote.size).toBe(1)
  })
  it("reconnects the original group with its existing thread and memory", async () => {
    const f = setup(),
      group = await f.binding()
    await f.service.receive(f.event(group, "first"))
    await eventually(
      () => f.calls.length === 1 && f.store.getTask(f.calls[0].id).state === "completed"
    )
    const original = f.calls[0]
    const localGroup = botImScopeId("realm", "owner", group.id)
    const other = await f.binding(), localOther = botImScopeId("realm", "owner", other.id)
    const dm = await f.binding("dm")
    const calls = f.client.botBindingCommand.mock.calls.length
    expect(await f.service.conversationBinding(f.bot.id, localGroup)).toMatchObject({ id: group.id, state: "active" })
    expect(await f.service.conversationBinding(f.bot.id, botImScopeId("realm", "owner", dm.id))).toBeNull()
    expect(await f.service.conversationBinding(f.bot.id, botImScopeId("realm", "other", group.id))).toBeNull()
    const identity = vi.spyOn(f.client, "getStatus").mockReturnValue({ ...f.client.getStatus(), principalId: "another-account" })
    expect(await f.service.conversationBinding(f.bot.id, localGroup)).toBeNull()
    await expect(f.service.revoke(f.bot.id, group.id, group.version, localGroup)).rejects.toThrow("本群")
    identity.mockRestore()
    await expect(f.service.revoke(f.bot.id, group.id, group.version, localOther)).rejects.toThrow("本群")
    expect(f.client.botBindingCommand.mock.calls).toHaveLength(calls)
    await f.service.revoke(f.bot.id, group.id, group.version, localGroup)
    await expect(f.service.create(f.bot.id, "group", "bad-restore", undefined,
      { mode: "reconnect", previousBindingId: other.id }, localGroup)).rejects.toThrow("本群")
    const reconnect = await f.service.create(f.bot.id, "group", "restore", undefined, {
      mode: "reconnect",
      previousBindingId: group.id
    }, localGroup)
    expect(await f.service.conversationBinding(f.bot.id, localOther, reconnect.id)).toBeNull()
    expect(reconnect.instruction).toBeTruthy()
    f.remote.set(reconnect.id, { ...f.remote.get(reconnect.id)!, instruction: undefined })
    expect(await f.service.conversationBinding(f.bot.id, localGroup, reconnect.id)).toMatchObject({
      state: "pending", id: reconnect.id, instruction: reconnect.instruction
    })
    f.remote.delete(reconnect.id)
    expect(await f.service.conversationBinding(f.bot.id, localGroup, reconnect.id)).toBeNull()
    const restored = await f.active(reconnect, group.conversationKey!)
    expect(await f.service.conversationBinding(f.bot.id, localGroup, reconnect.id)).toMatchObject({ state: "active", id: reconnect.id })
    expect((await f.service.conversationBinding(f.bot.id, localGroup, reconnect.id))?.instruction).toBeUndefined()
    expect(restored.localError).toBeUndefined()
    const current = f.remote.get(reconnect.id)!
    await f.service.receive(f.event(current, "second"))
    await eventually(() => f.calls.length === 2)
    expect(f.calls[1].threadId).toBe(original.threadId)
    expect(botMemoryContext(f.calls[1])).toEqual(botMemoryContext(original))
    expect(f.calls[1].mockSource?.bindingId).not.toBe(original.mockSource?.bindingId)
    expect(f.store.getTask(original.id).mockSource).toEqual(original.mockSource)
  })
  it("reuses the original task workspace for a new local delegation after the same group reconnects", async () => {
    const f = setup(false), bot = f.bot
    const group = await f.binding(), scope = botImScopeId("realm", "owner", group.id)
    const peer = f.store.create({ name: "协作", instructions: "", color: "#123456", modelRef: null })
    const { work, task } = await f.host.createWork({ botId: bot.id, operationId: "existing", imConversationId: scope,
      title: "已有任务", goal: "本地复核" })
    f.store.transition(task.id, "running")
    f.store.settle(task.id, "completed", null, "已接收")
    const old = f.store.sendAppGroupConversation(bot.id, scope, "old-local", "第一次协作", "app")
    f.store.transition(old.id, "running")
    const oldPeer = f.store.delegate(old.id, peer.id, "复核旧请求", "old")
    f.store.settle(old.id, "completed", null, "")
    await f.service.revoke(bot.id, group.id, group.version)
    const restored = await f.active(await f.service.create(bot.id, "group", "restore-work", undefined,
      { mode: "reconnect", previousBindingId: group.id }), group.conversationKey!)
    const newBinding = botImScopeId("realm", "owner", restored.id)
    expect(newBinding).not.toBe(scope)
    expect(f.store.groupPeerCanRun(oldPeer)).toBe(false)
    const local = f.store.enqueue({ botId: bot.id, workId: work.id, requestId: "new-local", message: "再次复核" })
    expect(local).toMatchObject({ threadId: work.threadId, threadContext: { groupScopeId: scope },
      origin: { appGroupBindingId: newBinding, appGroupGrantVersion: restored.version } })
    f.store.transition(local.id, "running")
    expect(f.store.hasWorkUserRequest(local.id)).toBe(true)
    const delegated = f.store.delegate(local.id, peer.id, "复核原任务", "new")
    expect(f.store.groupPeerCanRun(delegated)).toBe(true)
    expect(delegated.threadContext?.groupScopeId).toBe(scope)
    f.store.transition(delegated.id, "running")
    f.store.settle(delegated.id, "completed", null, "复核完毕")
    f.store.flushReplies()
    const returned = f.store.recentTasks().find(t => t.requestId === `reply-${delegated.id}`)!
    expect(returned).toMatchObject({ botId: bot.id, threadId: work.threadId, workId: work.id,
      threadContext: { groupScopeId: scope }, origin: { appGroupBindingId: newBinding } })
    expect(returned.origin.groupReplySource?.bindingId).not.toBe(newBinding)
    expect(f.db.exec("SELECT id FROM bot_im_outbox WHERE binding_id=?", [newBinding])[0].values).toEqual([])
  })
})

describe("authenticated IM on the existing Bot host", () => {
  it.each(["report", "stage"] as const)("retries only the known failed %s segments with a stable new attempt in the original group", async kind => {
    const f = fixture(undefined, undefined, () => false)
    const group = await f.binding(), other = await f.binding()
    const target = botImScopeId("realm", "owner", group.id)
    const otherTarget = botImScopeId("realm", "owner", other.id)
    const scope = f.store.desktopWorkGroup(f.bot.id, target).scope
    const summary = kind === "stage" ? "甲".repeat(2500) + "\n\n" + "乙".repeat(1200) : "本周账单已核对。"
    const remembered = new Set<string>(), received: string[] = []
    let refused = false, lostAck = false
    f.client.submitReply.mockImplementation(async reply => {
      // The legacy gateway returns ACCEPTED for any already recorded key, even a rejected row.
      if (remembered.has(reply.idempotencyKey)) return { state: "accepted" }
      remembered.add(reply.idempotencyKey)
      if (!refused && reply.segment.index === reply.segment.count - 1) {
        refused = true
        throw new ImGatewayCommandError("平台拒绝发送", { permanent: true, reasonCode: "PLATFORM_PERMANENT_FAILURE" })
      }
      received.push(reply.message.content)
      if (reply.deliveryId.includes(":retry:") && !lostAck) {
        lostAck = true
        throw new Error("发送成功，网关回执未到达 App")
      }
      return { state: "accepted" }
    })
    if (kind === "report") {
      f.store.im.publishGroupPacket({ id: "saved-packet", botId: f.bot.id, workId: "work", workThreadId: "thread",
        incarnation: "original", requestTaskId: "request", executionTaskId: "run", sourceCreatedAt: 1,
        kind: "reported", summary, attachments: [] }, { kind: "share", source: scope, publicWorkId: null }, summary)
    } else {
      f.store.im.publishStage(f.bot.id, scope, { threadId: f.bot.threadId, messageId: "stage-message" }, { taskId: "run", summary })
    }
    const row = () => f.service.history(f.bot.id, group.id).items.find(item => item.text === summary)
    await eventually(() => row()?.state === "failed")
    const id = row()!.id
    if (kind === "report") f.db.run("UPDATE bot_im_outbox SET state='blocked',text_retry_json=NULL WHERE id=?", [id])
    expect(row()).toMatchObject({ state: "failed", canRetryText: true })
    expect(() => f.host.retryImGroupText(f.bot.id, otherTarget, id)).toThrow(/只有本群/)
    f.db.run("UPDATE bot_im_routes SET binding_json=json_set(binding_json,'$.version',?) WHERE id=?", [group.version + 1, target])
    expect(() => f.host.retryImGroupText(f.bot.id, target, id)).toThrow(/连接已变化/)
    f.db.run("UPDATE bot_im_routes SET binding_json=json_set(binding_json,'$.version',?) WHERE id=?", [group.version, target])
    f.host.retryImGroupText(f.bot.id, target, id)
    expect(() => f.host.retryImGroupText(f.bot.id, target, id)).toThrow()
    await eventually(() => lostAck && row()?.state === "pending")
    f.db.run("UPDATE bot_im_outbox SET state='sending',next_attempt_at=0 WHERE id=?", [id])
    new BotStore(f.db).im.recover()
    await eventually(() => row()?.state === "accepted")
    const attempts = f.client.submitReply.mock.calls.map(([reply]) => reply)
    const original = attempts.filter(reply => !reply.deliveryId.includes(":retry:"))
    const retried = attempts.filter(reply => reply.deliveryId.includes(":retry:"))
    expect(original).toHaveLength(kind === "stage" ? 2 : 1)
    expect(retried).toHaveLength(2)
    expect(retried[1]).toEqual(retried[0])
    expect(retried[0].idempotencyKey).not.toBe(original.at(-1)!.idempotencyKey)
    expect(retried[0].message.content).toBe(original.at(-1)!.message.content)
    expect(received).toEqual(original.map(reply => reply.message.content))
    expect(row()!.id).toBe(id)
    expect(f.service.history(f.bot.id, other.id).items).toEqual([])
    for (const state of ["accepted", "sent", "unknown", "sending", "pending"]) {
      f.db.run("UPDATE bot_im_outbox SET state=? WHERE id=?", [state, id])
      expect(row()?.canRetryText).toBeUndefined()
      expect(() => f.host.retryImGroupText(f.bot.id, target, id)).toThrow()
    }
    f.db.run("UPDATE bot_im_outbox SET state='blocked',reason_code='PRINCIPAL_MISMATCH' WHERE id=?", [id])
    expect(() => f.host.retryImGroupText(f.bot.id, target, id)).toThrow()
    if (kind === "stage") {
      f.db.run("UPDATE bot_im_outbox SET state='blocked',reason_code='PLATFORM_PERMANENT_FAILURE',text_retry_json=NULL WHERE id=?", [id])
      expect(row()).toMatchObject({ canRetryText: false, state: "failed" })
      expect(() => f.host.retryImGroupText(f.bot.id, target, id)).toThrow()
    }
    f.db.run("UPDATE bot_im_outbox SET state='failed',reason_code='PLATFORM_PERMANENT_FAILURE',grant_version=grant_version+1 WHERE id=?", [id])
    expect(row()?.canRetryText).toBeUndefined()
    expect(() => f.host.retryImGroupText(f.bot.id, target, id)).toThrow()
    expect(f.calls).toHaveLength(0)
  })
  it("announces the owner DM and only groups with running independent work", async () => {
    const f = fixture()
    const dm = await f.binding("dm")
    const busy = await f.binding()
    await f.binding()
    for (let n = 0; n < 2; n++) {
      const {work, task} = f.store.createWork({ botId: f.bot.id, operationId: "quit-" + n, title: "Review", goal: "Review" })
      f.db.run("UPDATE bot_work_items SET audience_key=? WHERE id=?", ["im:" + botImScopeId("realm", "owner", busy.id), work.id])
      f.store.transition(task.id, "running")
    }
    expect(f.service.quitNoticeBindings("owner")).toEqual(expect.arrayContaining([
      { id: dm.id, version: 1, running: 0 }, { id: busy.id, version: 1, running: 2 }
    ]))
    expect(f.service.quitNoticeBindings("owner")).toHaveLength(2)
    expect(f.service.quitNoticeBindings("another-owner")).toEqual([])
  })

  it.each((["dm", "group"] as const).flatMap(kind => (kind === "dm" ? ["key_updates"] as const :
      ["key_updates", "sync_conversation", "manual"] as const).flatMap(publicationMode =>
        (["diagnosis", "report", "confirmed report"] as const).map(mode => ({ kind, mode, publicationMode })))) )(
    "delivers only the parent-selected result to the originating $kind ($mode, $publicationMode)", async ({ kind, mode, publicationMode }) => {
    const confirm = mode === "confirmed report"
    const needsReport = mode !== "diagnosis"
    const f = fixture(undefined, undefined, () => false)
    const binding = await f.binding(kind), foreign = await f.binding("group")
    const id = botImScopeId("realm", "owner", binding.id)
    if (kind === "group") f.store.setGroupPublicationMode(f.bot.id, id, publicationMode)
    await f.service.receive(f.event(binding, "source", confirm ? "Send report.md after I approve" : needsReport ? "Send the final report" : "排查日志，告诉我原因和建议"))
    const parent = f.store.recentTasks().find(t => t.origin.kind === "mock" && !!t.mockSource)!
    f.store.transition(parent.id, "running")
    f.store.recordPreparedInput(parent.id, parent.message)
    const { work, task } = f.store.createWork({ botId: f.bot.id, operationId: "report", title: "Report", goal: "Write report" },
      { taskId: parent.id, key: "report", callId: "report", delivery: { confirmBeforeSending: confirm, requiredFiles: confirm ? ["report.md"] : undefined } })
    f.store.transition(parent.id, "completed")
    f.store.transition(task.id, "running")
    f.store.recordPreparedInput(task.id, task.message)
    expect(f.store.armWorkResultReview(task.id, "original-incarnation", false, true)).toBe(true)
    const file = { name: "report.md", filePath: "/work/report.md", size: 8, attachmentPath: "/saved/report.md" }
    const note = { name: "skill-notes.md", filePath: "/work/skill-notes.md", size: 4, attachmentPath: "/saved/skill-notes.md" }
    const staged = needsReport ? [note, file] : [note]
    f.store.recordWorkResultEvidence(task.id, { callId: "formal", files: staged, assistantMessageId: "card" })
    f.store.recordBoardReviewIntent(task, "ready_for_review", "Review delivery")
    f.store.settle(task.id, "completed", null, "Final report", staged)
    f.store.flushReplies()
    const publications = () => f.store.recentTasks().filter(t => t.origin.kind === "work_result")
    const report = publications().find(t => t.origin.kind === "work_result" && t.origin.review?.phase === "review")!
    expect(report.threadId).toBe(parent.threadId)
    expect(f.store.im.fileStatuses(f.bot.id, work.threadId, "formal")).toEqual([])
    expect(f.service.history(f.bot.id, binding.id).items.some(i => i.text === "Final report")).toBe(false)
    f.store.transition(report.id, "running")
    expect(f.store.getWorkResultReview(report.id)).toMatchObject({ outcome: { text: "Final report" }, retainedFiles: { names: staged.map(f => f.name).reverse() } })
    const finalText = needsReport ? "日志报告已整理好，详见附件。" : "调用方传入空批次，建议在提交前校验。"
    const selected = mode === "report" ? [{ sourceTaskId: task.id, callId: "formal", fileIndex: 1 }] : []
    const accepted = f.store.getWorkResultReview(report.id)!.completionCandidates
    expect(accepted).toHaveLength(1)
    f.store.commitWorkResultReview(report.id, null, selected, [], undefined, {
      messageId: "parent-reply", finalText, accepted, ...(selected.length ? { filesSelected: true } : {})
    })
    f.store.settle(report.id, "completed", null, finalText)
    f.store.flushReplies()
    if (confirm) {
      const waiting = publications().find(t => t.origin.kind === "work_result" && t.origin.review?.phase === "confirm")!
      expect(waiting.threadId).toBe(work.threadId)
      f.store.transition(waiting.id, "running")
      expect(f.store.pendingResultConfirmation(waiting.id)).toMatchObject({ summary: finalText, attachments: [{ file }] })
      expect(f.service.history(f.bot.id, binding.id).items.some(i => i.text === finalText)).toBe(false)
      expect(f.store.im.fileStatuses(f.bot.id, work.threadId, "formal")).toEqual([])
      f.store.resolveResultConfirmation(waiting.id, true)
      f.store.settle(waiting.id, "completed", null)
      f.store.flushReplies()
    }
    const delivery = publications().find(t => t.origin.kind === "work_result" && t.origin.review?.phase === "publish")!
    expect(delivery.threadId).toBe(parent.threadId)
    f.store.transition(delivery.id, "running")
    const published = vi.fn<NonNullable<Parameters<BotStore["acknowledgeWorkResultPublication"]>[1]>>()
    expect(f.store.acknowledgeWorkResultPublication(delivery.id, published)).toBe(true)
    expect(f.store.acknowledgeWorkResultPublication(delivery.id, published)).toBe(false)
    expect(published).toHaveBeenCalledTimes(1)
    const receiptIds = published.mock.calls[0][1]!
    expect(receiptIds).toHaveLength(needsReport ? 2 : 1)
    expect(f.store.getBoardWork(work.id).boardStatus).toBe("in_progress")
    expect(f.store.im.reportReceiptsDelivered(receiptIds)).toBe(false)
    const packet = published.mock.calls[0][0]
    expect(f.store.isCurrentWorkResult(f.store.getWork(f.bot.id, work.id), packet)).toBe(true)
    expect(f.store.im.fileStatuses(f.bot.id, work.threadId, "formal").map(s => s.file.name)).toEqual(needsReport ? ["report.md"] : [])
    expect(f.store.publishedWorkDelivery(f.store.getWork(f.bot.id, work.id))).toMatchObject({
      files: needsReport ? [{ name: "report.md", imState: "pending" }] : [], fileCount: needsReport ? 1 : 0
    })
    const messages = f.service.history(f.bot.id, binding.id).items.map(i => i.text)
    expect(messages).not.toContain("Final report")
    expect(messages.filter(text => text === finalText)).toHaveLength(1)
    expect(f.service.history(f.bot.id, foreign.id).items).toHaveLength(0)
    const foreignId = botImScopeId("realm", "owner", foreign.id)
    const previous = f.store.recentTasks().length
    const resultId = f.store.getWork(f.bot.id, work.id).resultPublicationId!
    const chosen = f.host.shareDetails(f.bot.id, work.id, resultId)
    expect(chosen.summary).toBe(finalText)
    expect(chosen.files).toEqual(needsReport ? ["report.md"] : [])
    const target = kind === "group" ? id : foreignId
    if (kind === "group")
      expect(() => f.host.shareWorkResult(f.bot.id, work.id, resultId, foreignId)).toThrow(/无法/)
    const share = (files?: number[]) => f.host.shareWorkResult(f.bot.id, work.id, delivery.requestId, target, files)
    share([])
    share()
    share()
    expect(f.store.recentTasks()).toHaveLength(previous)
    const posts = f.db.exec("SELECT binding_id,text,file_delivery_id FROM bot_im_outbox").flatMap(page => page.values)
      .filter(([bindingId,text,fileId]) => bindingId === target && (text === finalText || fileId))
    expect(posts.filter(([, ,fileId]) => !fileId)).toHaveLength(1)
    expect(posts.filter(([, ,fileId]) => fileId)).toHaveLength(needsReport ? 1 : 0)
    if (needsReport) {
      const sharedFile = f.store.im.history(f.bot.id, target).items.find(item => item.files?.some(value => value.name === file.name))!
      expect(f.host.imDeliveredFile(f.bot.id, target, sharedFile.id, file.attachmentPath)).toEqual(file)
      expect(() => f.host.imDeliveredFile(f.bot.id, target, sharedFile.id, note.attachmentPath)).toThrow(/交付记录/)
      expect(() => f.host.imDeliveredFile(f.bot.id, target === id ? foreignId : id, sharedFile.id, file.attachmentPath)).toThrow(/交付记录/)
      if (kind !== "group") expect(sharedFile.workId).toBeUndefined()
    }
    if (kind === "group" && needsReport) {
      f.db.run("UPDATE bot_im_outbox SET state='sent' WHERE binding_id=? AND text=?", [target, finalText])
      f.db.run("UPDATE bot_im_outbox SET state='unknown' WHERE binding_id=? AND file_delivery_id IS NOT NULL",[target])
      expect(share()).toBe("unknown")
      expect(share([])).toBe("accepted")
    }
    f.db.run("UPDATE bot_im_outbox SET state='sending' WHERE id IN (SELECT value FROM json_each(?))",
      [JSON.stringify(receiptIds)])
    for (const id of receiptIds) f.host.settleImDelivery(id, "accepted")
    expect(f.store.im.reportReceiptsDelivered(receiptIds)).toBe(!needsReport)
    if (needsReport) {
      expect(f.store.getBoardWork(work.id).boardStatus).toBe("in_progress")
      f.db.run("UPDATE bot_im_outbox SET state='unknown' WHERE id=?", [receiptIds[1]])
      expect(f.store.im.reportReceiptsDelivered(receiptIds)).toBe(false)
      f.db.run("UPDATE bot_im_outbox SET state='accepted' WHERE id=?", [receiptIds[1]])
      f.host.settleImFileReceipt(receiptIds[1], "sent")
      expect(f.store.im.reportReceiptsDelivered(receiptIds)).toBe(true)
    }
    expect(f.store.getBoardWork(work.id).boardStatus).toBe("done")
    expect(f.db.exec("SELECT count(*) FROM bot_work_commands WHERE command_id GLOB 'im-accept:*'")[0].values[0][0]).toBe(0)
  })

  it.each([
    ...(["dm", "group"] as const).flatMap(kind =>
      (["stop", "manual stop", "after text", "claimed", "late success", "retry", "sent", "restart"] as const)
        .map(mode => ({ kind, mode }))),
    { kind: "app", mode: "manual stop" } as const,
    { kind: "app", mode: "failed stop" } as const,
    { kind: "app", mode: "after text" } as const,
    { kind: "app", mode: "claimed" } as const
  ])(
    "keeps a combined $kind reply tied to both submissions until IM delivery ($mode)", async ({ kind, mode }) => {
      const f = fixture(undefined, undefined, () => false)
      const binding = await f.binding(kind === "app" ? "group" : kind)
      if (kind === "app")
        f.host.sendImConversation(f.bot.id, botImScopeId("realm", "owner", binding.id), "request", "Combine both reports", "app")
      else await f.service.receive(f.event(binding, "request", "Combine both reports"))
      const { store, bot } = f
      const parent = store.recentTasks().find(t => kind === "app" ? t.requestId === "request" : t.origin.kind === "mock" && !!t.mockSource)!
      store.transition(parent.id, "running")
      store.recordPreparedInput(parent.id, parent.message)
      const pair = ["one", "two"].map(key => store.createWork(
        { botId: bot.id, operationId: key, title: "Report", goal: key },
        { taskId: parent.id, callId: key, key, delivery: { review: "combine",
          ...(key === "two" && { requiredFiles: ["second.md"] }) } }))
      store.transition(parent.id, "completed")
      for (const [index, { task }] of pair.entries()) {
        const execution = store.transition(task.id, "running")
        store.recordPreparedInput(task.id, task.message)
        store.armWorkResultReview(task.id, "inc-" + index, false, true)
        if (kind === "app" && mode.endsWith("stop") && index === 1) store.im.setReplyMentions(execution, ["a".repeat(64)])
        if (index === 1) store.recordWorkResultEvidence(task.id, { callId: "file", assistantMessageId: "card",
          files: [{ name: "second.md", filePath: "/work/second.md", attachmentPath: "/saved/second.md", size: 1 }] })
        store.recordBoardReviewIntent(task, "ready_for_review", "Ready " + index)
        store.settle(task.id, "completed", null, "Answer " + index)
      }
      const start = (phase: "review" | "publish") => {
        store.flushReplies()
        const task = store.recentTasks().find(t => t.origin.kind === "work_result" && t.origin.review?.phase === phase)!
        store.transition(task.id, "running")
        return task
      }
      const review = start("review")
      const accepted = kind === "app" || mode === "manual stop" ? [] : store.getWorkResultReview(review.id)!.completionCandidates
      store.commitWorkResultReview(review.id, null, [], [], undefined, { messageId: "answer", finalText: "Both", accepted })
      store.settle(review.id, "completed", null)
      const publication = start("publish")
      expect(store.acknowledgeWorkResultPublication(publication.id)).toBe(true)
      store.settle(publication.id, "completed", null)
      const active = mode === "restart" ? new BotStore(f.db) : store
      const both = () => pair.map(({ work }) => active.getBoardWork(work.id))
      if (mode === "restart") {
        active.recover()
        active.im.setOnline(bot.id, botImScopeId("realm", "owner", binding.id), true)
      }
      const second = both()[1]
      if (kind === "app") {
        const reply = active.im.beginDelivery("text")!
        expect(reply.text).toContain("Both")
        if (mode === "after text" || mode === "claimed") {
          active.im.delivered(reply.id, "accepted")
          const file = active.im.beginDelivery("file")!
          expect(file.sourceTaskId).toBe(pair[1].task.id)
          expect(active.im.mayDeliver(file.id)).toBe(true)
          active.stopWorkDispatch(bot.id, second.id)
          if (mode === "claimed") expect(active.im.mayDeliver(file.id, "continuation")).toBe(false)
          else active.im.delivered(file.id, "pending")
          expect(f.db.exec("SELECT state FROM bot_im_outbox WHERE id=?", [file.id])[0].values).toEqual([["blocked"]])
          return
        }
        expect(reply.mentionMemberRefs).toEqual(["a".repeat(64)])
        if (mode === "failed stop")
          active.im.delivered(reply.id, "failed", "PLATFORM_PERMANENT_FAILURE", { attempt: 0, segments: [reply.text] })
        active.stopWorkDispatch(bot.id, second.id)
        if (mode === "failed stop")
          expect(() => active.retryImGroupText(bot.id, reply.bindingId, reply.id)).toThrow()
        else expect(active.im.mayDeliver(reply.id)).toBe(false)
        expect(active.im.beginDelivery("file")).toBeNull()
        return
      }
      expect(() => active.changeWork(bot.id, second.id, second.version, "mark", "complete")).toThrow(/待处理结果/)
      if (mode !== "stop" && mode !== "manual stop" && mode !== "restart") {
        const body = active.im.beginDelivery("text")!
        expect(body.text).toContain("Both")
        active.settleImResult(body.id, () => active.im.delivered(body.id, "accepted"))
        expect(both().every(w => w.state === "active")).toBe(true)
        const file = mode === "after text" ? null : active.im.beginDelivery("file")!
        if (mode === "sent") {
          expect(file?.files?.[0].name).toBe("second.md")
          const id = file!.id
          active.settleImResult(id, () => active.im.delivered(id, "accepted"))
          expect(both().every(w => w.state === "active" && w.resultReviewState === "checking")).toBe(true)
          active.settleImResult(id, () => active.im.receipt(id, "sent"))
          for (const w of both()) {
            expect(w.boardStatus).toBe("done")
            expect(w.timelinePublication).toMatchObject({ messageId: "answer", combinedCount: 2 })
          }
          if (kind === "group") {
            f.db.run("UPDATE bot_tasks SET origin_json=json_set(origin_json,'$.groupReplySource.bindingId','other') WHERE id=?",
              [publication.id])
            expect(both().every(w => !w.timelinePublication)).toBe(true)
          }
          return
        }
        active.stopWorkDispatch(bot.id, second.id)
        if (file && (mode === "late success" || mode === "retry")) {
          active.settleImResult(file.id, () => active.im.delivered(file.id, mode === "late success" ? "sent" : "pending"))
          expect(active.im.reportReceiptsDelivered([file.id])).toBe(mode === "late success")
        } else if (file) expect(active.im.mayDeliver(file.id)).toBe(false)
        expect(active.im.reportReceiptsDelivered([body.id])).toBe(true)
      } else active.stopWorkDispatch(bot.id, second.id)
      expect(active.im.beginDelivery()).toBeNull()
      expect(both().every(w => w.state === "active" && !w.resultReviewState)).toBe(true)
      expect(f.db.exec("SELECT count(*) FROM bot_work_commands WHERE command_id GLOB 'im-accept:*'")[0].values[0][0]).toBe(0)
    })

  it("reports a pre-execution failure to the originating group without releasing held material", async () => {
    const f = fixture(undefined, undefined, () => false)
    const binding = await f.binding("group")
    await f.service.receive(f.event(binding, "source", "Confirm before sending"))
    const parent = f.store.recentTasks().find(item => item.origin.kind === "mock")!
    f.store.transition(parent.id, "running")
    f.store.recordPreparedInput(parent.id, parent.message)
    const { task } = f.store.createWork({ botId: f.bot.id, operationId: "held", title: "Report", goal: "Draft" },
      { taskId: parent.id, key: "held", callId: "held", delivery: { confirmBeforeSending: true } })
    f.store.transition(parent.id, "completed")
    f.store.transition(task.id, "running")
    f.store.settle(task.id, "failed", "private diagnostic", "private unfinished text")
    const messages = f.service.history(f.bot.id, binding.id).items.map(item => item.text)
    expect(messages.some(text => text?.includes("原任务查看详情"))).toBe(true)
    expect(messages.join(" ")).not.toContain("private")
  })

  it("keeps same-name task deletion and routine observations within the private chat or the originating group", async () => {
    const f = fixture(undefined, undefined, () => false)
    const routes = [await f.binding("dm"), await f.binding(), await f.binding()]
    const title = "同名周报"
    const surfaces: Array<{ work: ReturnType<BotStore["getWork"]>; parent: BotTask }> = []
    for (const route of routes) {
      const groupId = botImScopeId("realm", "owner", route.id)
      const { work } = f.store.createWork({ botId: f.bot.id, operationId: "new-" + groupId, title,
        goal: "Prepare weekly report", ...(route.kind === "group" ? { imConversationId: groupId } : {}) })
      const message = "删除任务「同名周报」"
      await f.service.receive(f.event(route, "delete-" + groupId, message))
      const parent = f.store.recentTasks().find(task => task.origin.kind === "mock" && task.mockSource?.bindingId === groupId)!
      f.store.transition(parent.id, "running")
      f.store.recordPreparedInput(parent.id, message)
      surfaces.push({ work, parent: f.store.getTask(parent.id) })
    }
    for (const { work, parent } of surfaces) {
      expect(createBotWorkTools(parent, () => f.host, new AbortController().signal).some(tool => tool.name === "bot_work_delete")).toBe(true)
      expect(f.store.listWorks(f.bot.id, undefined, title, work.audienceKey).items.map(item => item.id)).toEqual([work.id])
      expect(f.store.explicitWorkDeletionRequest(parent.id, work)).toBe(parent.id)
      const save = (target: string) => f.store.saveSchedule(f.bot.id, { name: title, frequency: "once", enabled: true,
        runAt: "2099-01-01T10:00:00Z", message: "查看周报状态" }, "2099-01-01T10:00:00Z", undefined, parent.id,
        undefined, { input: { workId: target, mode: "report" }, source: { taskId: parent.id, callId: "watch-" + target, key: "watch-" + target } })
      for (const { work: foreign } of surfaces.filter(item => item.work.id !== work.id)) {
        expect(f.store.explicitWorkDeletionRequest(parent.id, foreign)).toBeUndefined()
        expect(() => save(foreign.id)).toThrow()
        expect(() => f.store.beginWorkDeletion({ botId: f.bot.id, workId: foreign.id, threadId: foreign.threadId,
          audienceKey: foreign.audienceKey, version: foreign.version, incarnation: null },
          { taskId: parent.id, callId: "wrong-" + foreign.id, key: "wrong-" + foreign.id })).toThrow()
        expect(f.store.workDeletionRecord(f.bot.id, foreign.id)).toBeUndefined()
      }
      const monitor = save(work.id)
      expect(monitor.audienceKey).toBe(work.audienceKey)
      f.store.fireSchedule(monitor, null, true)
      expect(f.store.pendingScheduledWorkPublications().filter(item => item.observedWorkId === work.id)
        .map(item => item.threadId)).toEqual([parent.threadId])
    }
    const { parent, work } = surfaces[1]
    const stopping = f.store.beginWorkDeletion({ botId: f.bot.id, workId: work.id, threadId: work.threadId,
      audienceKey: work.audienceKey, version: work.version, incarnation: null },
      { taskId: parent.id, callId: "delete", key: "delete" })
    f.store.advanceWorkDeletion(f.store.advanceWorkDeletion(stopping, "ready"), "deleted")
    for (const { work: candidate } of surfaces)
      expect(f.store.listWorks(f.bot.id, undefined, title, candidate.audienceKey).items.map(item => item.id))
        .toEqual(candidate.id === work.id ? [] : [candidate.id])
  })

  it("fires a routine created in the App group panel on its own task and returns the result only to that group", async () => {
    const f = fixture(async task => ({ state: "completed", result: task.origin.kind === "schedule" ? "已生成本群周报" : "例行结果已整理" }))
    const route = await f.binding(), other = await f.binding()
    const groupId = botImScopeId("realm", "owner", route.id)
    const routine = f.store.saveSchedule(f.bot.id, { name: "同名周报", message: "整理周报", enabled: true,
      frequency: "once", runAt: "2099-01-01T10:00:00Z" }, "2099-01-01T10:00:00Z", undefined, undefined,
      { imConversationId: groupId, operationId: "app-group-routine" })
    f.store.fireSchedule(routine, null)
    f.host.resume()
    await eventually(() => f.calls.some(task => task.origin.kind === "schedule" && f.store.getTask(task.id).state === "completed"))
    const execution = f.calls.find(task => task.origin.kind === "schedule")!
    expect(execution.workId).toBe(routine.workId)
    expect(execution.mockSource?.bindingId).toBe(groupId)
    await eventually(() => f.client.submitReply.mock.calls.some(([reply]) => reply.conversationKey === route.conversationKey))
    expect(f.client.submitReply.mock.calls.every(([reply]) => reply.conversationKey === route.conversationKey)).toBe(true)
    expect(f.service.history(f.bot.id, other.id).items).toEqual([])
    expect(f.errors).toEqual([])
  })

  it("creates desktop work in an empty bound group, executes once and returns results only there", async () => {
    const resolve = vi.fn(async () => ({ kind: "directory" as const, path: "/projects/report" }))
    const f = fixture(undefined, undefined, () => true, { resolve, projects: async () => ({ items: [], nextCursor: null }) })
    const group = await f.binding(), other = await f.binding()
    const groupId = botImScopeId("realm", "owner", group.id)
    const otherId = botImScopeId("realm", "owner", other.id)
    const input = { botId: f.bot.id, imConversationId: groupId, operationId: "desktop-group-create", title: "评审准备", goal: "整理评审要点" }
    expect(f.host.imConversationHistory(f.bot.id, groupId).items).toEqual([])
    const receipt = await f.host.createWork(input)
    const source = receipt.work.source!
    assert.ok(source.desktopWorkId)
    expect(source).toMatchObject({ transport: "im", desktopWorkId: receipt.work.id, bindingId: groupId })
    expect(source.eventId).toBeUndefined()
    expect(source.senderId).toBeUndefined()
    expect(receipt.work.parentThreadId).toBe(f.store.im.thread(source))
    expect(botMemoryContext(receipt.task)).toEqual({ groupId })
    expect(() => f.store.im.validateSource({ ...source, desktopWorkId: "missing" }, f.bot.id)).toThrow("所属群")
    expect((await f.host.createWork(input)).work.id).toBe(receipt.work.id)
    expect(resolve).not.toHaveBeenCalled()
    await expect(f.host.createWork({ ...input, imConversationId: otherId })).rejects.toThrow()
    await expect(f.host.createWork({ ...input, imConversationId: undefined })).rejects.toThrow()
    await eventually(() => f.client.submitReply.mock.calls.some(([r]) => r.message.content === "reply:整理评审要点"))
    expect(f.calls.filter((t) => t.workId === receipt.work.id)).toHaveLength(1)
    expect(f.host.listWorks(f.bot.id).items).toEqual([])
    expect(f.host.imConversationWorks(f.bot.id, otherId).items).toEqual([])
    expect(f.host.imConversationWorks(f.bot.id, groupId).items.map(w => w.id)).toEqual([receipt.work.id])
    expect(f.host.imConversationHistory(f.bot.id, groupId).items.every(m => m.kind !== "user")).toBe(true)

    const custom = await f.host.createWork({ ...input, operationId: "custom-group-work", workspace: { kind: "directory", path: "/projects/report" } })
    expect(custom.work.workspace?.path).toBe("/projects/report")
    expect(resolve).toHaveBeenCalledTimes(1)
    f.host.send({ botId: f.bot.id, workId: receipt.work.id, requestId: "desktop-group-more", message: "补充验收标准" })
    await eventually(() => f.client.submitReply.mock.calls.some(([r]) => r.message.content === "reply:补充验收标准"))
    expect(f.client.submitReply.mock.calls.every(([r]) => r.conversationKey === group.conversationKey)).toBe(true)
    expect(f.client.acquireBotPermit).not.toHaveBeenCalled()
    expect(f.errors).toEqual([])
  })

  it("rejects another Bot's group, personal routes and revoked bindings, including revocation during workspace selection", async () => {
    let release!: () => void
    const resolve = vi.fn(async () => {
      await new Promise<void>(done => { release = done })
      return { kind: "directory" as const, path: "/projects/report" }
    })
    const f = fixture(undefined, undefined, () => true, { resolve, projects: async () => ({ items: [], nextCursor: null }) })
    const group = await f.binding(), dm = await f.binding("dm")
    const groupId = botImScopeId("realm", "owner", group.id)
    const input = { botId: f.bot.id, imConversationId: groupId, operationId: "scope-check", title: "核对范围", goal: "汇总要点" }
    const otherBot = f.store.create({ name: "另一个 Bot", instructions: "", color: "#123456", modelRef: null })
    await expect(f.host.createWork({ ...input, botId: otherBot.id })).rejects.toThrow("招乎群会话不存在")
    await expect(f.host.createWork({ ...input, imConversationId: botImScopeId("realm", "owner", dm.id) })).rejects.toThrow("招乎群会话不存在")
    const creating = f.host.createWork({ ...input, workspace: { kind: "directory", path: "/projects/report" } })
    await f.service.revoke(f.bot.id, group.id, group.version)
    release()
    await expect(creating).rejects.toThrow("请先绑定此招乎群")
    await expect(f.host.createWork(input)).rejects.toThrow("请先绑定此招乎群")
    expect(f.host.imConversationWorks(f.bot.id, groupId).items).toEqual([])
    expect(f.calls).toEqual([])
  })

  it("delivers a Feature update after the dispatching turn ended, once and only to the originating group", async () => {
    const f = fixture()
    const group = await f.binding("group")
    await f.binding("group")
    await f.service.receive(f.event(group, "feature-source"))
    await eventually(
      () => f.calls.length === 1 && f.store.getTask(f.calls[0].id).state === "completed"
    )
    const task = f.store.getTask(f.calls[0].id)
    f.host.imChannel.featureNotice(task, "decision-1", "项目正在等待字段确认")
    f.host.imChannel.featureNotice(task, "decision-1", "项目正在等待字段确认")
    await eventually(() =>
      f.client.submitReply.mock.calls.some(([r]) => r.message.content === "项目正在等待字段确认")
    )
    const sent = f.client.submitReply.mock.calls
      .map(([r]) => r)
      .filter((r) => r.message.content === "项目正在等待字段确认")
    expect(sent.map((r) => r.conversationKey)).toEqual([group.conversationKey])
    expect(f.errors).toEqual([])
  })
  it.each([null, "Original IM input", "Allowed replacement", ""])("retains owner DM input admission without desktop grants (%s)", async body => {
    const f = fixture(async (task, host) => {
      host.beginInputPreparation(task.id, task.id)
      expect(host.inputProjections(task.botId, task.threadId, [task.requestId]).get(task.requestId)).toBeNull()
      if (body === null) return { state: "failed", error: "Hook rejected input" }
      host.recordPreparedInput(task.id, task.id, body)
      return { state: "completed", result: "Done" }
    })
    const binding = await f.binding("dm")
    await f.service.receive(f.event(binding, "admission", "Original IM input"))
    await eventually(() => f.calls.length === 1 && ["completed", "failed"].includes(f.store.getTask(f.calls[0].id).state))
    const task = f.store.getTask(f.calls[0].id)
    expect(task.origin).toMatchObject({ kind: "mock" })
    expect(task.origin).not.toHaveProperty("allowedInputFileIds")
    expect(task.mockSource).toMatchObject({ transport: "im", personal: true, audienceKey: "desktop" })
    expect(task.threadId).toBe(f.bot.threadId)
    expect(f.host.inputProjections(f.bot.id, f.bot.threadId, [task.requestId])).toEqual(new Map([[task.requestId, body]]))
    expect(new BotStore(f.db).inputProjections(f.bot.id, f.bot.threadId, [task.requestId])).toEqual(new Map([[task.requestId, body]]))
    expect(f.errors).toEqual([])
  })

  it.each([null, "Allowed replacement"])("keeps stopped owner DM facts without replaying refused input (%s)", async body => {
    const f = fixture(undefined, undefined, () => false)
    const binding = await f.binding("dm")
    await f.service.receive(f.event(binding, "stopped-input", "PRIVATE ORIGINAL"))
    const task = f.store.recentTasks().find(task => task.mockSource)!
    f.store.transition(task.id, "running")
    f.store.beginInputPreparation(task.id)
    if (body !== null) f.store.recordPreparedInput(task.id, body)
    f.store.transition(task.id, "interrupted")
    const current = f.store.enqueue({ botId: f.bot.id, requestId: "after-restart", message: "Only reply hello" })
    const restored = new BotStore(f.db)
    expect(restored.stoppedTaskContext(current.id)).toEqual([
      { taskId: task.id, state: "interrupted", source: "mock", messagePreview: body ?? "" }
    ])
    expect(() => restored.recordPreparedInput(task.id, "Too late")).toThrow("已停止")
    expect(restored.inputProjections(f.bot.id, f.bot.threadId, [task.requestId])).toEqual(new Map([[task.requestId, body]]))
  })

  it("stops personal IM commands from the main composer while leaving group commands running", async () => {
    const f = fixture(undefined, undefined, () => false)
    for (const kind of ["group", "dm"] as const) {
      const binding = await f.binding(kind)
      await f.service.receive(f.event(binding, `source-${kind}`))
      const task = f.store.recentTasks().find(item => item.mockSource && item.state === "queued")!
      expect(task.threadId === f.bot.threadId).toBe(kind === "dm")
      f.store.transition(task.id, "running")
      f.host.commandLifecycle(task.id).accepted({
        id: `command-${kind}`, threadId: task.threadId, command: "node check.js", cwd: "/synthetic", startedAt: Date.now()
      })
      f.store.settle(task.id, "completed", null, "Started")
    }
    expect(f.host.snapshot().backgroundThreads).toContain(f.bot.threadId)
    f.host.stopConversation(f.bot.id, undefined, undefined, "background")
    expect(f.cancelBackgroundCommands).toHaveBeenCalledExactlyOnceWith(["command-dm"])
    expect(f.cancelBackground).not.toHaveBeenCalled()
  })

  it.each(["idle", "queued", "running"] as const)(
    "checks the current IM work foreground before stopping a background command (%s)", async state => {
      const f = fixture(undefined, undefined, () => false)
      const binding = await f.binding()
      await f.service.receive(f.event(binding, "work-owner"))
      const root = f.store.recentTasks().find(task => task.mockSource)!
      f.store.transition(root.id, "running")
      const { work, task } = f.store.createWork(
        { botId: f.bot.id, operationId: "work", title: "Work", goal: "Run" },
        { taskId: root.id, callId: "create", key: "create" }
      )
      f.store.settle(root.id, "completed", null, "Work created")
      expect(work.source?.transport).toBe("im")
      f.store.transition(task.id, "running")
      f.host.commandLifecycle(task.id).accepted({
        id: "command", threadId: work.threadId, command: "node check.js", cwd: "/synthetic", startedAt: Date.now()
      })
      f.store.settle(task.id, "completed", null, "Started")
      const stop = () => f.host.stopConversation(f.bot.id, undefined, work.id, "background")
      if (state === "idle") {
        stop()
        expect(f.cancelBackground).toHaveBeenCalledExactlyOnceWith(work.threadId)
      } else {
        const next = f.host.send({
          botId: f.bot.id, workId: work.id, requestId: "supplement", message: "补充验收标准"
        })
        if (state === "running") f.store.transition(next.id, "running")
        expect(stop).toThrow("任务状态已变化")
        expect(f.store.getTask(next.id).state).toBe(state)
        expect(f.cancelBackground).not.toHaveBeenCalled()
      }
    }
  )

  it.each(["group", "personal", "work"] as const)("routes stopped background activity to the IM %s owner", async (scope) => {
    const f = fixture(undefined, undefined, () => false)
    const own = f.host.send({ botId: f.bot.id, requestId: "baseline", message: "Private baseline" })
    f.store.transition(own.id, "running")
    f.store.settle(own.id, "completed", null, "Private outcome")
    const binding = await f.binding(scope === "personal" ? "dm" : "group")
    await f.service.receive(f.event(binding, "command-source"))
    let source = f.store.recentTasks().find(task => task.mockSource)!
    f.store.transition(source.id, "running")
    if (scope === "work") {
      const work = f.store.createWork(
        { botId: f.bot.id, operationId: "work", title: "Work", goal: "Run" },
        { taskId: source.id, callId: "create", key: "create" }
      )
      f.store.settle(source.id, "completed", null, "Work created")
      source = work.task
      f.store.transition(source.id, "running")
    }
    f.host.commandLifecycle(source.id).accepted({ id: "command", threadId: source.threadId, command: "node check.js", cwd: "/synthetic", startedAt: Date.now() })
    f.store.settle(source.id, "completed", null, "Started")
    const before = f.store.activities()
    f.cancelBackground.mockImplementation(async (threadId) => {
      expect(threadId).toBe(source.threadId)
      f.host.commandLifecycle(source.id).settled({ id: "command", threadId, output: "", exitCode: null, truncated: false, cancelled: true })
    })
    if (scope === "group") f.host.stopImConversation(f.bot.id, source.mockSource!.bindingId)
    else f.host.stopConversation(f.bot.id, undefined, source.workId)
    await eventually(() => f.store.activeCommandThreads().length === 0)
    const activity = f.store.activities()
    const main = (items: typeof activity) => items.find(item => item.kind === "bot" && item.id === f.bot.id)
    if (scope === "personal") expect(main(activity)?.preview).toBe("后台任务已停止")
    else {
      expect(main(activity)).toEqual(main(before))
      expect(f.host.snapshot().imConversations?.find(item => item.bindingId === binding.id)?.activity.preview).toBe("后台任务已停止")
    }
    if (scope === "work") expect(f.store.getWork(f.bot.id, source.workId!).activity?.preview).toBe("后台任务已停止")
    expect(f.errors).toEqual([])
  })
  it("publishes idle IM disconnect once and refreshes again on reconnect", async () => {
    const f = fixture(), binding = await f.binding()
    const views: boolean[] = []
    const unsubscribe = f.host.subscribe(() => {
      views.push(Boolean(f.host.snapshot().imConversations?.find(item => item.bindingId === binding.id)?.connected))
    })
    try {
      expect(f.host.snapshot().imConversations?.find(item => item.bindingId === binding.id)?.connected).toBe(true)
      f.service.disconnected()
      expect(views).toEqual([false])
      const revision = f.host.snapshot().revision
      f.service.disconnected()
      expect(views).toEqual([false])
      expect(f.host.snapshot().revision).toBe(revision)
      await f.service.list(f.bot.id)
      expect(views).toEqual([false, true])
      expect(f.calls).toEqual([])
      expect(f.client.submitReply).not.toHaveBeenCalled()
      expect(f.errors).toEqual([])
    } finally {
      unsubscribe()
    }
  })

  it("publishes newly queued IM input while the current turn waits, without duplicate input events", async () => {
    const f = fixture(async (_task, _host, signal, waiting) => {
      waiting(true)
      await new Promise<void>(resolve => signal.addEventListener("abort", () => resolve(), { once: true }))
      return { state: "completed" }
    }), binding = await f.binding()
    await f.service.receive(f.event(binding, "waiting"))
    await eventually(() => f.store.recentTasks().some(task => task.state === "waiting_user"))
    const views: string[][] = []
    const unsubscribe = f.host.subscribe(() => {
      views.push(f.service.history(f.bot.id, binding.id).items.map(item => item.text))
    })
    try {
      const second = f.event(binding, "queued", "second input")
      await f.service.receive(second)
      expect(f.store.recentTasks().some(task => task.message === "second input" && task.state === "queued")).toBe(true)
      expect(views.some(texts => texts.includes("second input"))).toBe(true)
      views.length = 0
      await f.service.receive(second)
      expect(views).toEqual([])
      expect(f.calls).toHaveLength(1)
      expect(f.errors).toEqual([])
    } finally {
      unsubscribe()
    }
  })

  it.each(["accepted", "unknown", "pending", "blocked"] as const)(
    "publishes the settled IM delivery state %s and keeps empty delivery ticks quiet",
    async (state) => {
      const f = fixture(), binding = await f.binding()
      if (state === "unknown") f.client.submitReply.mockResolvedValue({ state: "platform_unknown" })
      if (state === "pending") f.client.submitReply.mockRejectedValue(new Error("offline"))
      if (state === "blocked") {
        const { ImGatewayCommandError } = await import("../services/im/gateway-ws-client")
        f.client.submitReply.mockRejectedValue(new ImGatewayCommandError("denied", { permanent: true }))
      }
      const views: string[][] = []
      const unsubscribe = f.host.subscribe(() => {
        views.push(f.service.history(f.bot.id, binding.id).items.filter(item => item.kind === "bot").map(item => item.state!))
      })
      try {
        await f.service.receive(f.event(binding, "delivery"))
        await eventually(() => f.client.submitReply.mock.calls.length === 1)
        await eventually(() => f.service.history(f.bot.id, binding.id).items.some(item => item.kind === "bot" && item.state === state))
        expect(views.some(states => states.includes("sending"))).toBe(true)
        // Pending is already observed at settlement; assert that the last event reflects the final result.
        expect(views.at(-1)).toContain(state)
        const count = views.length
        await new Promise(resolve => setTimeout(resolve, 1050))
        expect(views).toHaveLength(count)
        expect(f.client.submitReply).toHaveBeenCalledTimes(1)
        expect(f.calls).toHaveLength(1)
      } finally {
        unsubscribe()
      }
    }
  )

  it("revoking a binding aborts its admitted peer without stopping unrelated work or treating offline as revoke", async () => {
    let peerId = ""
    const signals = new Map<string, AbortSignal>()
    const f = fixture(async (task, host, signal) => {
      if (task.origin.kind === "mock") {
        host.delegate(task.id, peerId, "Long review", "peer")
        return { state: "completed", result: "Dispatched" }
      }
      signals.set(task.id, signal)
      await new Promise<void>(resolve => {
        signal.addEventListener("abort", () => resolve(), { once: true })
        if (signal.aborted) resolve()
      })
      return { state: "completed", result: "Done" }
    })
    peerId = f.host.create({ name: "Peer", instructions: "", color: "#123456", modelRef: null }).id
    const binding = await f.binding()
    await f.service.receive(f.event(binding, "revoke-execution"))
    await eventually(() => f.calls.some(task => task.origin.kind === "bot" && signals.has(task.id)))
    const peer = f.calls.find(task => task.origin.kind === "bot")!
    const unrelated = f.host.send({ botId: f.bot.id, requestId: "local", message: "Local work" })
    await eventually(() => signals.has(unrelated.id))
    f.host.setImOnline(f.bot.id, peer.mockSource!.bindingId, false)
    expect(signals.get(peer.id)!.aborted).toBe(false)
    await f.service.revoke(f.bot.id, binding.id, binding.version)
    await eventually(() => f.store.getTask(peer.id).state === "cancelled")
    expect(signals.get(peer.id)!.aborted).toBe(true)
    expect(signals.get(unrelated.id)!.aborted).toBe(false)
    expect(f.cancelBackground).not.toHaveBeenCalled()
    expect(f.errors).toEqual([])
  })

  it("revoking a binding cleans its finished peer's commands and workflow by source, preserving another binding", async () => {
    let peerId = ""
    const f = fixture(async (task, host) => {
      if (task.origin.kind === "mock") {
        host.delegate(task.id, peerId, "Launch background", "peer")
        return { state: "completed", result: "Dispatched" }
      }
      host.commandLifecycle(task.id).accepted({ id: `cmd-${task.id}`, threadId: task.threadId, command: "service", cwd: "/synthetic", startedAt: 1 })
      host.acceptWorkflow(task.id, { threadId: task.threadId, runId: `wf-${task.id}`, workspacePath: "/synthetic", startedAt: "2026-10-31T00:00:00.003Z" })
      return { state: "completed", result: "Started" }
    })
    peerId = f.host.create({ name: "Peer", instructions: "", color: "#123456", modelRef: null }).id
    const first = await f.binding(), second = await f.binding()
    await f.service.receive(f.event(first, "background-one"))
    await f.service.receive(f.event(second, "background-two"))
    await eventually(() => f.calls.filter(task => task.origin.kind === "bot" && f.store.getTask(task.id).state === "completed").length === 2)
    const peers = f.calls.filter(task => task.origin.kind === "bot")
    const one = peers.find(task => task.mockSource!.bindingId === botImScopeId("realm", "owner", first.id))!
    const two = peers.find(task => task.id !== one.id)!
    await f.service.revoke(f.bot.id, first.id, first.version)
    await eventually(() => f.cancelWorkflowInstances.mock.calls.length > 0)
    expect(f.cancelBackgroundCommands.mock.calls.flatMap(([ids]) => [...ids])).toContain(`cmd-${one.id}`)
    expect(f.cancelBackgroundCommands.mock.calls.flatMap(([ids]) => [...ids])).not.toContain(`cmd-${two.id}`)
    expect(f.store.workflowReferences(one.threadId)).toEqual([])
    expect(f.store.workflowReferences(two.threadId)).toHaveLength(1)
    expect(f.cancelBackground).not.toHaveBeenCalled()
    expect(f.errors).toEqual([])
  })

  it("runs two IM groups and private chat concurrently while preserving approvals, thread order and reply routes", async () => {
    const finish = new Map<string, () => void>()
    const waiting = new Map<string, (value: boolean) => void>()
    const f = fixture(
      async (task, _host, signal, onWaiting) => {
        waiting.set(task.id, onWaiting)
        await new Promise<void>((resolve) => {
          finish.set(task.id, resolve)
          signal.addEventListener("abort", () => resolve(), { once: true })
        })
        return { state: "completed", result: `result:${task.message}` }
      },
      undefined,
      undefined,
      undefined,
      undefined,
      Number.POSITIVE_INFINITY
    )
    const a = await f.binding(),
      b = await f.binding(),
      dm = await f.binding("dm")
    try {
      await f.service.receive(f.event(a, "a-1", "A first"))
      await eventually(() => f.calls.length === 1)
      const first = f.calls[0]
      waiting.get(first.id)!(true)
      await f.service.receive(f.event(a, "a-2", "A second"))
      await f.service.receive(f.event(b, "b-1", "B first"))
      const own = f.host.send({
        botId: f.bot.id,
        requestId: "local-private",
        message: "Local private"
      })
      await eventually(() => f.calls.length === 3)
      await f.service.receive(f.event(dm, "dm-1", "IM private"))
      const pending = f.store.recentTasks()
      const second = pending.find((t) => t.message === "A second")!
      const other = pending.find((t) => t.message === "B first")!
      const imPrivate = pending.find((t) => t.message === "IM private")!
      expect(f.store.getTask(first.id).state).toBe("waiting_user")
      expect(f.store.getTask(second.id).state).toBe("queued")
      expect(f.store.getTask(other.id).state).toBe("running")
      expect(f.store.getTask(own.id).state).toBe("running")
      expect(f.store.getTask(imPrivate.id).state).toBe("queued")
      expect(imPrivate.threadId).toBe(own.threadId)
      expect(new Set([first.threadId, other.threadId, own.threadId]).size).toBe(3)
      expect(botMemoryContext(first)).not.toEqual(botMemoryContext(other))
      // Exercise the renderer's actual snapshot, not full store rows: the group
      // stop control needs the IM source even when message bodies are projected.
      const snapshot = f.host.snapshot()
      const conversation = snapshot.imConversations!.find((item) => item.bindingId === a.id)!
      const visibleGroupTasks = snapshot.tasks.filter(
        (task) =>
          task.mockSource?.transport === "im" &&
          task.mockSource.bindingId === conversation.id &&
          task.botId === f.bot.id &&
          !task.workId &&
          ["queued", "running", "waiting_user"].includes(task.state)
      )
      expect(visibleGroupTasks.map((task) => task.id).sort()).toEqual([first.id, second.id].sort())
      expect(snapshot.tasks.find((task) => task.id === other.id)?.mockSource).toEqual(
        other.mockSource
      )
      expect(snapshot.tasks.find((task) => task.id === own.id)?.mockSource).toBeUndefined()
      f.host.stopImConversation(f.bot.id, botImScopeId("realm", "owner", a.id))
      await eventually(() => f.store.getTask(first.id).state === "cancelled")
      expect(f.store.getTask(second.id).state).toBe("cancelled")
      expect(f.store.getTask(other.id).state).toBe("running")
      expect(f.store.getTask(own.id).state).toBe("running")
      finish.get(other.id)!()
      finish.get(own.id)!()
      await eventually(() => f.calls.some((t) => t.id === imPrivate.id))
      finish.get(imPrivate.id)!()
      await eventually(() => f.store.getTask(imPrivate.id).state === "completed")
      await vi.waitFor(
        () =>
          expect(
            f.client.submitReply.mock.calls.some(([r]) => r.message.content === "result:IM private")
          ).toBe(true),
        { timeout: 10000 }
      )
      const replies = f.client.submitReply.mock.calls.map(([r]) => r)
      for (const [text, binding] of [
        ["result:B first", b],
        ["result:Local private", dm],
        ["result:IM private", dm]
      ] as const) {
        expect(replies).toContainEqual(
          expect.objectContaining({
            conversationKey: binding.conversationKey,
            message: expect.objectContaining({ content: text })
          })
        )
      }
      expect(
        replies
          .filter((r) => r.message.content === "已停止")
          .every((r) => r.conversationKey === a.conversationKey)
      ).toBe(true)
      expect(f.calls.filter((t) => t.id === second.id)).toHaveLength(0)
      expect(f.errors).toEqual([])
    } finally {
      for (const resolve of finish.values()) resolve()
    }
  }, 15000)
  it("publishes one opening before completion, exposes the group execution thread and cancels only that group", async () => {
    const f = fixture(async (task, host, signal) => {
      host.imChannel.openingReply(task.id, "我先检查当前目录。")
      host.imChannel.openingReply(task.id, "重复快照不应再次发送")
      await new Promise<void>((resolve) =>
        signal.addEventListener("abort", () => resolve(), { once: true })
      )
      return { state: "completed" }
    })
    const group = await f.binding()
    await f.service.receive(f.event(group, "opening"))
    await eventually(() => f.calls.length === 1)
    await eventually(() =>
      f.client.submitReply.mock.calls.some(([reply]) => reply.message.content.includes("我先检查"))
    )
    expect(f.store.getTask(f.calls[0].id).state).toBe("running")
    const history = f.service.history(f.bot.id, group.id)
    expect(history.items.filter((entry) => entry.kind === "bot")).toHaveLength(1)
    expect(f.host.snapshot().imConversations).toEqual([
      expect.objectContaining({ bindingId: group.id, threadId: f.calls[0].threadId })
    ])
    const privateTask = f.host.send({
      botId: f.bot.id,
      requestId: "private-after-group",
      message: "Private"
    })
    expect(f.store.getTask(privateTask.id).state).toBe("queued")
    await eventually(() => f.calls.some((task) => task.id === privateTask.id))
    expect(f.store.getTask(f.calls[0].id).state).toBe("running")
    expect(f.store.getTask(privateTask.id).state).toBe("running")
    f.host.stopImConversation(f.bot.id, botImScopeId("realm", "owner", group.id))
    await eventually(() => f.store.getTask(f.calls[0].id).state === "cancelled")
    await eventually(() => f.calls.some((task) => task.id === privateTask.id))
    expect(f.store.getTask(privateTask.id).state).toBe("running")
    f.host.cancel(privateTask.id)
  })
  it("stops queued group turns with a reply, excludes private and independent work, and validates ownership", async () => {
    const f = fixture(undefined, undefined, () => false)
    const a = await f.binding(),
      b = await f.binding()
    await f.service.receive(f.event(a, "queued-a"))
    await f.service.receive(f.event(b, "queued-b"))
    const localA = botImScopeId("realm", "owner", a.id)
    const pending = f.store.recentTasks()
    const creator = pending.find((task) => task.mockSource?.bindingId === localA)!
    const otherGroup = pending.find((task) => task.id !== creator.id)!
    f.store.transition(creator.id, "running")
    const work = f.store.createWork(
      { botId: f.bot.id, operationId: "independent", title: "Separate work", goal: "Keep working" },
      { taskId: creator.id, callId: "create", key: "create" }
    )
    f.store.settle(creator.id, "completed", null, "Work admitted")
    await f.service.receive(f.event(a, "queued-stop"))
    const own = f.store
      .recentTasks()
      .find(
        (task) => task.mockSource?.bindingId === localA && task.id !== creator.id && !task.workId
      )!
    const privateTask = f.host.send({
      botId: f.bot.id,
      requestId: "private-queued",
      message: "private"
    })
    const otherBot = f.store.create({
      name: "Other",
      instructions: "",
      color: "#123456",
      modelRef: null
    })
    expect(() => f.host.stopImConversation(otherBot.id, localA)).toThrow("不存在")
    f.host.stopImConversation(f.bot.id, localA)
    expect(f.store.getTask(own.id).state).toBe("cancelled")
    expect(f.store.getTask(otherGroup.id).state).toBe("queued")
    expect(f.store.getTask(privateTask.id).state).toBe("queued")
    expect(f.store.getTask(work.task.id).state).toBe("queued")
    const replies = f.service
      .history(f.bot.id, a.id)
      .items.filter(
        (entry) => entry.kind === "bot" && entry.replyToMessageId === own.mockSource!.messageId
      )
    expect(replies).toEqual([expect.objectContaining({ text: "已停止" })])
    f.host.stopImConversation(f.bot.id, localA)
    expect(
      f.service
        .history(f.bot.id, a.id)
        .items.filter(
          (entry) => entry.kind === "bot" && entry.replyToMessageId === own.mockSource!.messageId
        )
    ).toHaveLength(1)
  })
  it.each(["dm", "group"] as const)(
    "delivers an opening and the final result once in %s",
    async (kind) => {
      const f = fixture(async (task, host) => {
        host.imChannel.openingReply(task.id, "我先查看相关文件。")
        host.imChannel.openingReply(task.id, "Repeated snapshot")
        return { state: "completed", result: "已整理完成。" }
      })
      const binding = await f.binding(kind)
      await f.service.receive(f.event(binding, "opening-final"))
      await eventually(() => f.client.submitReply.mock.calls.length === 2)
      expect(f.client.submitReply.mock.calls.map(([reply]) => reply.message.content)).toEqual([
        "我先查看相关文件。",
        "已整理完成。"
      ])
      expect(
        f.client.submitReply.mock.calls.every(
          ([reply]) => reply.conversationKey === binding.conversationKey
        )
      ).toBe(true)
      const task = f.store.getTask(f.calls[0].id)
      f.host.imChannel.openingReply(task.id, "Late replay")
      f.host.imChannel.settle(task, "completed", "Final replay")
      expect(
        f.service.history(f.bot.id, binding.id).items.filter((entry) => entry.kind === "bot")
      ).toHaveLength(2)
    }
  )
  it.each(["dm", "group"] as const)("uses one durable acknowledgement for accepted dispatch in %s", async kind => {
    const f = fixture(async (task, host) => {
      host.imChannel.openingReply(task.id, "我来核对数据，整理好后发给你。")
      host.imChannel.openingReply(task.id, "Repeated snapshot")
      return { state: "completed", result: "我来核对数据，整理好后发给你。", dispatchAcknowledged: true }
    })
    const binding = await f.binding(kind)
    await f.service.receive(f.event(binding, "dispatch-once"))
    await eventually(() => f.calls.length === 1 && f.store.getTask(f.calls[0].id).state === "completed")
    await eventually(() => f.client.submitReply.mock.calls.length === 1)
    const task = f.store.getTask(f.calls[0].id)
    f.host.imChannel.settle(task, "completed", "Repeated receipt", undefined, true)
    expect(f.service.history(f.bot.id, binding.id).items.filter(x => x.kind === "bot")).toHaveLength(1)
    expect(f.client.submitReply.mock.calls[0][0].message.content).toBe("我来核对数据，整理好后发给你。")
  })
  it("delivers the fallback when dispatch had no opening and preserves genuine failure", async () => {
    const f = fixture(async (task, host) => {
      if (task.message.includes("failed")) {
        host.imChannel.openingReply(task.id, "我来处理。")
        return { state: "failed", error: "目录不存在，任务未创建。", dispatchAcknowledged: true }
      }
      return { state: "completed", result: "我会继续处理，结果会发回这里。", dispatchAcknowledged: true }
    })
    const binding = await f.binding()
    await f.service.receive(f.event(binding, "silent-dispatch"))
    await eventually(() => f.client.submitReply.mock.calls.length === 1)
    expect(f.client.submitReply.mock.calls[0][0].message.content).toBe("我会继续处理，结果会发回这里。")
    await f.service.receive(f.event(binding, "failed", "failed"))
    await eventually(() => f.client.submitReply.mock.calls.some(([r]) => r.message.content.includes("目录不存在")))
  })
  it("migrates existing reply receipts and preserves separate opening/final idempotency", async () => {
    const f = fixture()
    const binding = await f.binding()
    await f.service.receive(f.event(binding, "old"))
    await eventually(
      () => f.calls.length === 1 && f.store.getTask(f.calls[0].id).state === "completed"
    )
    const before = f.service.history(f.bot.id, binding.id).items
    // Recreate the released schema to exercise an actual upgrade with retained receipts.
    f.db.run(`DROP INDEX bot_im_outbox_pending; DROP INDEX bot_im_outbox_page;
      ALTER TABLE bot_im_outbox RENAME TO upgraded_outbox;
      CREATE TABLE bot_im_outbox (
        id TEXT PRIMARY KEY,bot_id TEXT NOT NULL,binding_id TEXT NOT NULL,grant_version INTEGER NOT NULL,
        conversation_id TEXT NOT NULL,reply_to_message_id TEXT NOT NULL,source_task_id TEXT UNIQUE NOT NULL,
        work_id TEXT,text TEXT NOT NULL,state TEXT NOT NULL,created_at INTEGER NOT NULL);
      INSERT INTO bot_im_outbox SELECT id,bot_id,binding_id,grant_version,conversation_id,reply_to_message_id,source_task_id,work_id,text,state,created_at FROM upgraded_outbox;
      DROP TABLE upgraded_outbox;`)
    const reopened = new BotStore(f.db)
    expect(reopened.im.history(f.bot.id, botImScopeId("realm", "owner", binding.id)).items).toEqual(
      before
    )
    const task = reopened.getTask(f.calls[0].id)
    reopened.im.settle(task, "completed", "should not replace final")
    expect(reopened.im.history(f.bot.id, botImScopeId("realm", "owner", binding.id)).items).toEqual(
      before
    )
  })

  it("removes inactive configurations durably without deleting group history or task records", async () => {
    const f = fixture(),
      binding = await f.binding()
    await f.service.receive(f.event(binding, "retained", "保留这段群聊记录"))
    await eventually(
      () => f.calls.length === 1 && f.store.getTask(f.calls[0].id).state === "completed"
    )
    const taskId = f.calls[0].id
    expect(() => f.service.remove(f.bot.id, binding.id)).toThrow("只能删除")
    const revoked = await f.service.revoke(f.bot.id, binding.id, binding.version)
    f.service.remove(f.bot.id, binding.id)
    f.service.remove(f.bot.id, binding.id) // Idempotent retries.
    expect((await f.service.list(f.bot.id)).items).toEqual([])
    expect(f.remote.get(binding.id)?.state).toBe("revoked")
    expect(f.service.history(f.bot.id, binding.id).items.map((entry) => entry.text)).toContain(
      "保留这段群聊记录"
    )
    expect(f.store.getTask(taskId).state).toBe("completed")
    expect(f.host.snapshot().imConversations).toEqual([
      expect.objectContaining({ bindingId: binding.id, state: "revoked" })
    ])
    const reopened = new BotImGatewayStore(f.db)
    expect(reopened.visibleBindings("realm", "owner", [revoked])).toEqual([])
    expect(reopened.visibleBindings("other-realm", "owner", [revoked])).toEqual([revoked])
    expect(reopened.visibleBindings("realm", "other-owner", [revoked])).toEqual([revoked])
  })
  it("only removes terminal records owned by the selected Bot and preserves pagination", async () => {
    const f = fixture()
    const pending = await f.service.create(f.bot.id, "group", "pending")
    expect(() => f.service.remove(f.bot.id, pending.id)).toThrow("只能删除")
    const expired: BotImBinding = { ...pending, state: "expired" }
    f.remote.set(expired.id, expired)
    await f.service.list(f.bot.id)
    const other = f.store.create({
      name: "Other",
      instructions: "",
      color: "#123456",
      modelRef: null
    })
    expect(() => f.service.remove(other.id, expired.id)).toThrow("不属于")
    expect(() => f.service.remove(f.bot.id, "missing")).toThrow("不属于")
    f.service.remove(f.bot.id, expired.id)
    f.client.botBindingCommand.mockResolvedValueOnce({ items: [expired], before: "123" })
    expect(await f.service.list(f.bot.id)).toEqual({ items: [], before: "123" })
    // A late authoritative activation cannot become invisible after an expired snapshot was removed.
    f.remote.set(expired.id, {
      ...expired,
      state: "active",
      version: 1,
      conversationKey: "late-active"
    })
    expect((await f.service.list(f.bot.id)).items).toEqual([
      expect.objectContaining({ state: "active" })
    ])
  })

  it("allows App attachments and same-group task history while rejecting another group's history", async () => {
    const works = new Map<string, string>()
    const query = vi.fn(async (work) => ({
      work: { id: work.id, title: work.title, goal: work.goal },
      entries: [],
      nextCursor: null,
      scanned: 0,
      truncated: false,
      coverage: "exhausted" as const
    }))
    const f = fixture(
      async (task, host) => {
        if (task.origin.kind === "mock" && task.message === "create") {
          const created = await host.createWork(
            {
              botId: task.botId,
              operationId: "create",
              title: "Scoped work",
              goal: "do this work"
            },
            { taskId: task.id, callId: "create", key: "create" }
          )
          works.set(task.mockSource!.bindingId, created.work.id)
        }
        if (task.message === "read") {
          const own = works.get(task.mockSource!.bindingId)!
          const foreign = [...works.values()].find((id) => id !== own)!
          const history = await host.workHistory(task.id, { workId: own })
          expect(history.work.execution.phase).toBe("idle")
          expect(host.workStatusContext(task.id).items.map(item => item.workId)).toEqual([own])
          expect(host.workTargets(task.id).items.map(item => item.id)).toEqual([own])
          await expect(host.workHistory(task.id, { workId: foreign })).rejects.toThrow("私有历史")
        }
        return { state: "completed", result: "done" }
      },
      undefined,
      undefined,
      undefined,
      { query, resolve: vi.fn() },
      2,
      () => ({ available: true, threadExists: true, runActive: false, userInput: { count: 0, questions: [] }, approval: false, commands: false, workflow: false, workers: false, pendingResults: false })
    )
    const a = await f.binding(),
      b = await f.binding()
    await f.service.receive(f.event(a, "a-create", "create"))
    await eventually(() => works.size === 1)
    await f.service.receive(f.event(b, "b-create", "create"))
    await eventually(() => works.size === 2)
    await eventually(() => [...works.values()].every(id => f.store.getWork(f.bot.id, id).executionState === "completed"))
    await f.service.receive(f.event(a, "read", "read"))
    await eventually(
      () =>
        query.mock.calls.length === 1 &&
        f.calls.some((t) => t.message === "read" && f.store.getTask(t.id).state === "completed")
    )
    const workId = [...works.values()][0]
    const attachment = '<user_attachment path="/tmp/report.md">report.md</user_attachment> 分析附件'
    const local = f.store.enqueue({
      botId: f.bot.id,
      workId,
      requestId: "app-attachment",
      message: attachment
    })
    f.host.resume()
    await eventually(() => f.store.getTask(local.id).state === "completed")
    expect(local.mockSource).toBeUndefined()
    expect(local.origin.groupReplySource?.bindingId).toBe([...works.keys()][0])
    expect(f.calls.find((t) => t.id === local.id)?.message).toBe(attachment)
    expect(f.errors).toEqual([])
  })

  it.each(["dm", "group"] as const)("runs a delegated routine only in its originating IM %s", async kind => {
    let peerId = ""
    const userQuote = "请让 Peer 每天检查报告"
    const f = fixture(async (task, host) => {
      if (task.origin.kind === "mock") {
        host.delegate(task.id, peerId, "按请求建立安排", "routine", [], { userQuote,
          schedule: { name: "检查报告", message: "检查报告", frequency: "daily", runAtTime: "09:00", enabled: true } })
      }
      return { state: "completed", result: task.origin.kind === "schedule" ? "本次报告已检查" : "已收到" }
    }, undefined, () => true, undefined, undefined, 2, undefined, { persist() {}, async announce() {} })
    peerId = f.store.create({ name: "Peer", instructions: "", color: "#123456", modelRef: null }).id
    const binding = await f.binding(kind)
    const other = await f.binding("group")
    await f.service.receive(f.event(binding, "start-routine", userQuote))
    await eventually(() => f.store.schedules().length === 1)
    const [routine] = f.store.schedules()
    expect(routine.botId).toBe(peerId)
    await eventually(() => f.calls.some(task => task.origin.kind === "bot" && !task.origin.expectsReply))
    const next = new Date(Date.parse(routine.nextRunAt!) + 86400000).toISOString()
    f.store.fireSchedule(routine, next)
    f.host.resume()
    await eventually(() => f.calls.some(task => task.origin.kind === "schedule"))
    const tick = f.calls.find(task => task.origin.kind === "schedule")!
    expect(tick.threadId).toBe(f.store.getTask(routine.sourceTaskId!).threadId)
    expect(f.store.im.continuationOwner(tick)).toBe(f.bot.id)
    await eventually(() => f.client.submitReply.mock.calls.some(([r]) =>
      r.conversationKey === binding.conversationKey && r.message.content.includes("本次报告已检查")))
    expect(f.service.history(f.bot.id, other.id).items).toHaveLength(0)
  })

  it.each(["app", "sync", "group"] as const)("returns a nested %s group delegation and its file only along the original route", async intent => {
    const f = fixture(undefined, undefined, () => false)
    const group = await f.binding(), id = botImScopeId("realm", "owner", group.id)
    const dm = await f.binding("dm")
    await f.binding()
    f.service.stop()
    const peer = f.store.create({ name: "协作", instructions: "", color: "#123456", modelRef: null })
    const leaf = f.store.create({ name: "复核", instructions: "", color: "#123456", modelRef: null })
    const peerDm = f.store.imGateway.register("realm", "owner", { ...dm, id: "peer-dm", botId: peer.id, conversationKey: "peer-private" })
    f.store.im.importImBinding({ id: peerDm.id, botId: peer.id, kind: "dm", label: "本人私聊", channelKey: "peer-private", version: dm.version })
    expect(f.store.imGateway.personalBinding(peer.id, Date.now())?.id).toBe(peerDm.id)
    f.store.im.setOnline(f.bot.id, id, true)
    f.store.setGroupPublicationMode(f.bot.id, id, "sync_conversation")
    const root = intent === "group"
      ? f.store.getTask(f.store.sendImConversation(f.bot.id, id, "direct", "委派核对").targetTaskId)
      : f.store.sendAppGroupConversation(f.bot.id, id, "local", "委派核对", intent)
    f.store.transition(root.id, "running")
    const handoff = f.store.delegate(root.id, peer.id, "核对差异", "review", ["report.md"])
    f.store.transition(handoff.id, "running")
    const check = f.store.delegate(handoff.id, leaf.id, "复核附件", "check", ["report.md"])
    for (const t of [handoff, check]) {
      expect(t.threadId).not.toBe(f.store.getBot(t.botId).threadId)
      expect(botMemoryContext(t)).toEqual({ groupId: id })
      expect(t.origin.groupReplySource).toBeUndefined()
    }
    f.store.settle(root.id, "completed", null, "")
    f.store.settle(handoff.id, "completed", null, "内部协作")
    const file = { name: "report.md", filePath: "/work/report.md", size: 8, attachmentPath: "/work/.bot-deliveries/receipt/report.md" }
    f.store.transition(check.id, "running")
    f.store.settle(check.id, "completed", null, "内部复核", [file])
    const restored = new BotStore(f.db)
    restored.im.setOnline(f.bot.id, id, true)
    restored.flushReplies()
    const middle = restored.recentTasks().find(t => t.requestId === `reply-${check.id}`)!
    expect(middle).toMatchObject({ botId: peer.id, threadId: handoff.threadId, origin: { replyFiles: [file] } })
    expect(botMemoryContext(middle)).toEqual({ groupId: id })
    restored.transition(middle.id, "running")
    restored.settle(middle.id, "completed", null, "内部结论", [file])
    restored.flushReplies()
    const final = restored.recentTasks().find(t => t.requestId === `reply-${middle.id}`)!
    expect(final).toMatchObject({ botId: f.bot.id, threadId: root.threadId, origin: { replyFiles: [file] } })
    expect(final.origin.groupReplySource ?? final.mockSource).toEqual(root.origin.groupReplySource ?? root.mockSource)
    restored.transition(final.id, "running")
    restored.settle(final.id, "completed", null, "核对完成", [file])
    restored.flushReplies()
    const posts = f.db.exec("SELECT binding_id,text FROM bot_im_outbox")[0]?.values ?? []
    expect(posts.every(([binding, text]) => binding === id && !String(text).includes("内部"))).toBe(true)
    expect(posts.filter(([, text]) => text === "核对完成")).toHaveLength(intent === "app" ? 0 : 1)
    if (intent === "app") expect(posts).toHaveLength(0)
  })

  it.each(["revoked", "new version", "new version without a saved grant"] as const)("retains a late App group peer receipt when the original binding is %s", async change => {
    const f = fixture(undefined, undefined, () => false)
    const group = await f.binding(), id = botImScopeId("realm", "owner", group.id)
    await f.binding("dm")
    f.service.stop()
    const peer = f.store.create({ name: "协作", instructions: "", color: "#123456", modelRef: null })
    const root = f.store.sendAppGroupConversation(f.bot.id, id, "root", "私下核对", "app")
    f.store.transition(root.id, "running")
    const delegated = f.store.delegate(root.id, peer.id, "核对", "once")
    f.store.transition(delegated.id, "running")
    if (change === "new version without a saved grant")
      f.db.run("UPDATE bot_tasks SET origin_json=json_remove(origin_json,'$.appGroupGrantVersion') WHERE id=?", [root.id])
    if (change === "revoked") f.store.im.revoke(f.bot.id, id, group.version)
    else {
      f.db.run("UPDATE bot_im_bindings SET grant_version=grant_version+1 WHERE id=?", [id])
      f.store.imGateway.register("realm", "owner", { ...group, version: group.version + 1 })
    }
    expect(() => f.store.delegate(root.id, peer.id, "再次核对", "twice")).toThrow(/原群连接已变化/)
    f.store.settle(delegated.id, "completed", null, "原委派结果")
    f.store.flushReplies()
    expect(f.db.exec("SELECT blocked,message FROM bot_reply_outbox WHERE task_id=?", [delegated.id])[0].values)
      .toEqual([[1, expect.stringContaining("原委派结果")]])
    expect(f.db.exec("SELECT id FROM bot_im_outbox")[0].values).toEqual([])
  })

  it("fences an older queued group delegation before the peer's private runtime or personal IM sees it", async () => {
    let available = false
    const f = fixture(undefined, undefined, () => available)
    const group = await f.binding(), id = botImScopeId("realm", "owner", group.id)
    const dm = await f.binding("dm")
    const peer = f.store.create({ name: "协作", instructions: "", color: "#123456", modelRef: null })
    expect(f.store.imGateway.isPersonalBinding(botImScopeId("realm", "owner", dm.id))).toBe(true)
    const root = f.store.sendAppGroupConversation(f.bot.id, id, "old-root", "原群交办", "app")
    f.store.transition(root.id, "running")
    const delegated = f.store.delegate(root.id, peer.id, "群内资料", "old")
    f.db.run(`UPDATE bot_tasks SET thread_id=?,thread_context_json=NULL,
      origin_json=json_remove(origin_json,'$.sourceTaskId','$.appGroupBindingId') WHERE id=?`, [peer.threadId, delegated.id])
    f.store.settle(root.id, "completed", null, "")
    available = true
    f.host.resume()
    await eventually(() => f.store.getTask(delegated.id).state === "cancelled")
    expect(f.calls.some(task => task.id === delegated.id)).toBe(false)
    expect(f.db.exec("SELECT text FROM bot_im_outbox")[0].values).toEqual([])
  })

  it("returns asynchronous Bot collaboration to its original IM group without touching private threads", async () => {
    let peerId = ""
    const f = fixture(async (task, host) => {
      if (task.origin.kind === "mock") {
        host.delegate(task.id, peerId, "Review the assigned work", "peer", [])
        return { state: "completed", result: "已交办" }
      }
      if (task.origin.kind === "bot" && task.origin.expectsReply)
        return { state: "completed", result: "peer-result" }
      return { state: "completed", result: "group-final" }
    })
    peerId = f.store.create({ name: "Peer", instructions: "", color: "#123456", modelRef: null }).id
    const binding = await f.binding()
    await f.service.receive(f.event(binding, "collaboration"))
    await eventually(() => f.calls.some((t) => t.origin.kind === "bot" && !t.origin.expectsReply))
    await eventually(() =>
      f.client.submitReply.mock.calls.some(([reply]) =>
        reply.message.content.includes("group-final")
      )
    )
    const root = f.calls[0],
      child = f.calls.find((t) => t.botId === peerId)!,
      reply = f.calls.at(-1)!
    expect(child.threadId).not.toBe(f.store.getBot(peerId).threadId)
    expect(botMemoryContext(child)).toEqual({ groupId: root.mockSource!.bindingId })
    expect(reply.threadId).toBe(root.threadId)
    expect(reply.mockSource).toEqual(root.mockSource)
    expect(f.store.im.execution(child, false)?.source.bindingId).toBe(root.mockSource!.bindingId)
    expect(
      f.client.submitReply.mock.calls.every(([r]) => r.conversationKey === binding.conversationKey)
    ).toBe(true)
    expect(f.errors).toEqual([])
  })

  it("keeps nested collaborator integration private until the original IM owner replies", async () => {
    let b = "", c = ""
    const f = fixture(async (task, host) => {
      if (task.origin.kind === "mock") {
        host.delegate(task.id, b, "Review privately", "to-b")
        return { state: "completed", result: "A dispatch" }
      }
      if (task.botId === b && task.origin.kind === "bot" && task.origin.expectsReply) {
        host.delegate(task.id, c, "Nested private check", "to-c")
        return { state: "completed", result: "B private dispatch" }
      }
      if (task.botId === c) return { state: "completed", result: "C private result" }
      if (task.botId === b) return { state: "completed", result: "B private integration" }
      return { state: "completed", result: "A reviewed final" }
    })
    b = f.store.create({ name: "B", instructions: "", color: "#123456", modelRef: null }).id
    c = f.store.create({ name: "C", instructions: "", color: "#123456", modelRef: null }).id
    const binding = await f.binding()
    await f.service.receive(f.event(binding, "nested-collaboration"))
    await eventually(() => f.client.submitReply.mock.calls.some(([r]) => r.message.content === "A reviewed final"))
    expect(f.calls).toHaveLength(5)
    expect(f.calls.every((task) => f.store.getTask(task.id).state === "completed")).toBe(true)
    expect(f.client.submitReply.mock.calls.map(([r]) => r.message.content)).toEqual(["A dispatch", "A reviewed final"])
    expect(f.db.exec("SELECT text FROM bot_im_outbox")[0].values.flat()).toEqual(["A dispatch", "A reviewed final"])
    expect(f.errors).toEqual([])
  })

  it.each(["completed", "failed"] as const)("returns a peer workflow %s summary privately before the IM owner integrates it", async (outcome) => {
    let b = ""
    const run = { threadId: "", workspacePath: "/synthetic", runId: "wf-peer", startedAt: "2026-10-31T01:00:00Z" }
    const f = fixture(async (task, host) => {
      if (task.origin.kind === "mock") {
        host.delegate(task.id, b, "Run workflow privately", "to-b")
        return { state: "completed", result: "A dispatch" }
      }
      if (task.botId === b && task.origin.kind === "bot" && task.origin.expectsReply) {
        run.threadId = task.threadId
        host.acceptWorkflow(task.id, run)
        return { state: "completed", result: "B private launch" }
      }
      if (task.botId === b) return { state: outcome, result: "B private summary", error: outcome === "failed" ? "Summary failed" : undefined }
      return { state: "completed", result: "A integrated final" }
    })
    b = f.store.create({ name: "B", instructions: "", color: "#123456", modelRef: null }).id
    const binding = await f.binding()
    await f.service.receive(f.event(binding, "workflow-collaboration"))
    await eventually(() => f.calls.some(t => t.botId === b && f.store.getTask(t.id).state === "completed"))
    expect(f.calls).toHaveLength(2)
    f.host.enqueueNotification(b, run.threadId, "workflow", run.runId, "Summary", undefined, run.startedAt)
    await eventually(() => f.client.submitReply.mock.calls.some(([r]) => r.message.content === "A integrated final"))
    expect(f.calls).toHaveLength(4)
    expect(f.db.exec("SELECT text FROM bot_im_outbox")[0].values.flat()).toEqual(["A dispatch", "A integrated final"])
    expect(f.errors).toEqual([])
  })

  it.each(["restart", "cancel"])("keeps an A-to-B-to-A internal workflow %s outcome private", async (ending) => {
    let b = "", available = true
    const run = { threadId: "", workspacePath: "/synthetic", runId: "wf-loop", startedAt: "2026-10-31T01:00:00Z" }
    const f = fixture(async (task, host) => {
      if (task.origin.kind === "mock") {
        host.delegate(task.id, b, "Delegate verification", "to-b")
        return { state: "completed", result: "A dispatch" }
      }
      if (task.botId === b) {
        host.delegate(task.id, f.bot.id, "Run nested workflow", "back-to-a")
        return { state: "completed", result: "B private dispatch" }
      }
      run.threadId = task.threadId
      host.acceptWorkflow(task.id, run)
      available = false
      return { state: "completed", result: "A internal launch" }
      }, undefined, () => available)
    b = f.store.create({ name: "B", instructions: "", color: "#123456", modelRef: null }).id
    const binding = await f.binding()
    await f.service.receive(f.event(binding, "loop-workflow"))
    await eventually(() => f.calls.length === 3 && f.calls.every(t => f.store.getTask(t.id).state === "completed"))
    const notice = f.host.enqueueNotification(f.bot.id, run.threadId, "workflow", run.runId, "Summary", undefined, run.startedAt)!
    f.store.transition(notice.id, "running")
    if (ending === "restart") f.store.recover()
    else f.store.settle(notice.id, "cancelled", "Stopped internal check", "Private partial findings")
    expect(f.db.exec("SELECT text FROM bot_im_outbox")[0].values.flat()).toEqual(["A dispatch"])
    f.store.flushReplies()
    const returned = f.store.recentTasks().find(t => t.requestId === `reply-${notice.id}`)!
    expect(returned.botId).toBe(b)
    expect(returned.mockSource).toEqual(notice.mockSource)
    expect(f.errors).toEqual([])
  })

  it.each(["completed", "failed"] as const)("blocks a revoked IM peer's %s receipt without faulting other Bots or restart", async (outcome) => {
    let peerId = "", finishPeer: (() => void) | undefined
    const f = fixture(async (task, host, signal) => {
      if (task.origin.kind === "mock") {
        host.delegate(task.id, peerId, "Long review", "delegate")
        return { state: "completed", result: "delegated" }
      }
      if (task.origin.kind !== "bot") return { state: "completed", result: "ordinary reply" }
      await new Promise<void>((resolve) => {
        finishPeer = resolve
        signal.addEventListener("abort", () => resolve(), { once: true })
      })
      return outcome === "completed"
        ? { state: "completed", result: "private peer result" }
        : { state: "failed", error: "grant expired" }
    })
    peerId = f.host.create({ name: "Peer", instructions: "", color: "#123456", modelRef: null }).id
    const binding = await f.binding()
    await f.service.receive(f.event(binding, "revoked-peer"))
    await eventually(() => Boolean(finishPeer))
    // Isolate a late terminal callback whose external authority has already changed.
    // The service's active abort path is tested separately above.
    const source = f.calls.find((task) => task.origin.kind === "bot")!.mockSource!
    f.store.im.revoke(f.bot.id, source.bindingId, source.grantVersion)
    finishPeer!()
    const peer = f.calls.find((task) => task.origin.kind === "bot")!
    await eventually(() => f.store.getTask(peer.id).state === outcome)
    f.store.flushReplies()
    expect(f.db.exec("SELECT blocked FROM bot_reply_outbox")[0].values).toEqual([[1]])
    const ordinary = f.host.send({ botId: peerId, requestId: "unrelated", message: "Hello" })
    await eventually(() => f.store.getTask(ordinary.id).state === "completed")
    expect(f.errors).toEqual([])
    expect(f.client.submitReply.mock.calls.some(([reply]) => reply.message.content.includes("private peer result"))).toBe(false)
    await f.host.stop()
    const restartedStore = new BotStore(f.db)
    const restarted = new LocalBotHost(restartedStore, { onAvailable: () => () => {}, acquire: () => null })
    try {
      restartedStore.flushReplies()
      expect(() => restarted.send({ botId: peerId, requestId: "restart", message: "Hello again" })).not.toThrow()
    } finally { await restarted.stop() }
  })

  it("keeps completed group turns stoppable while their own background commands remain active", async () => {
    const f = fixture(async (task, host) => {
      host.commandLifecycle(task.id).accepted({
        id: `command-${task.id}`,
        threadId: task.threadId,
        command: "sleep 30",
        cwd: "/tmp",
        startedAt: Date.now()
      })
      return { state: "completed", result: "已在后台执行" }
    })
    const a = await f.binding()
    const b = await f.binding()
    await f.service.receive(f.event(a, "background-a"))
    await f.service.receive(f.event(b, "background-b"))
    await eventually(
      () => f.calls.length === 2 && f.store.recentTasks().every((t) => t.state === "completed")
    )
    const snapshot = f.host.snapshot()
    const own = snapshot.imConversations!.find((item) => item.bindingId === a.id)!
    const other = snapshot.imConversations!.find((item) => item.bindingId === b.id)!
    expect(snapshot.backgroundThreads).toEqual(
      expect.arrayContaining([own.threadId, other.threadId])
    )
    f.host.stopImConversation(f.bot.id, own.id)
    expect(f.cancelBackground.mock.calls).toEqual([[own.threadId]])
    const row = f.db.prepare("SELECT thread_id,suppressed FROM bot_commands ORDER BY thread_id")
    try {
      const suppressed: Record<string, unknown> = {}
      while (row.step()) {
        const value = row.getAsObject()
        suppressed[String(value.thread_id)] = value.suppressed
      }
      expect(suppressed).toEqual({ [own.threadId!]: 1, [other.threadId!]: 0 })
    } finally {
      row.free()
    }
  })

  it.each([false, true])(
    "stops completed IM peer services without touching other scopes (reply active: %s)",
    async (replyActive) => {
      let peerId = ""
      const f = fixture(async (task, host, signal) => {
        if (task.origin.kind === "mock") {
          if (task.message === "group-a")
            f.store.createWork(
              {
                botId: task.botId, operationId: "retained-work",
                title: "Independent", goal: "Keep service"
              },
              { taskId: task.id, callId: "create", key: "create" }
            )
          host.delegate(task.id, peerId, "start service", "peer-service", [])
          return { state: "completed", result: "delegated" }
        }
        if (task.origin.kind === "bot" && !task.origin.expectsReply) {
          if (replyActive)
            await new Promise<void>((resolve) =>
              signal.addEventListener("abort", () => resolve(), { once: true })
            )
          return { state: "completed", result: "ready" }
        }
        host.commandLifecycle(task.id).accepted({
          id: `service-${task.id}`,
          threadId: task.threadId,
          command: "node server.js",
          cwd: "/tmp",
          startedAt: Date.now(),
          notifyOnComplete: false
        })
        return { state: "completed", result: "service ready" }
      }, undefined, () => true, undefined, undefined, 8)
      peerId = f.store.create({
        name: "Peer", instructions: "", color: "#123456", modelRef: null
      }).id
      const a = await f.binding(), b = await f.binding()
      await f.service.receive(f.event(a, "stop-service-a", "group-a"))
      await f.service.receive(f.event(b, "keep-service-b", "group-b"))
      const local = f.host.send({
        botId: f.bot.id, requestId: "keep-private", message: "private service"
      })
      await eventually(() =>
        f.calls.filter((t) => t.origin.kind === "bot" && !t.origin.expectsReply).length === 2 &&
        f.calls.filter((t) => t.workId).length === 1 &&
        f.calls.every((t) => f.store.getTask(t.id).state === "completed" ||
          (replyActive && t.origin.kind === "bot" && !t.origin.expectsReply))
      )
      const ownId = botImScopeId("realm", "owner", a.id)
      const child = f.calls.find(
        (t) => t.botId === peerId && t.mockSource?.bindingId === ownId
      )!
      const root = f.calls.find((t) => t.message === "group-a")!
      const snapshot = f.host.snapshot()
      const conversation = snapshot.imConversations!.find((item) => item.id === ownId)!
      expect(snapshot.collaborationThreads).toContain(conversation.threadId)
      expect(f.store.getTask(child.id).state).toBe("completed")
      const retained = f.calls.filter((t) => t.id !== child.id &&
        (t.botId === peerId || t.id === local.id || !!t.workId))
      expect(retained).toHaveLength(3)

      f.host.stopImConversation(f.bot.id, ownId)
      await eventually(() => f.cancelBackgroundCommands.mock.calls.length > 0)
      expect(f.cancelBackgroundCommands.mock.calls.flatMap(([ids]) => ids)).toEqual([
        `service-${child.id}`
      ])
      expect(f.store.getTask(root.id).state).toBe("cancelled")
      for (const task of retained) {
        expect(f.store.getTask(task.id).state).toBe("completed")
        expect(f.cancelBackground.mock.calls.flat()).not.toContain(task.threadId)
      }
      // Physical cleanup still owns completion; its late result must not wake the stopped family.
      const count = f.calls.length
      f.host.commandLifecycle(child.id).settled({
        id: `service-${child.id}`, threadId: child.threadId, exitCode: 0,
        output: "closed", cancelled: true, truncated: false
      })
      await new Promise((resolve) => setTimeout(resolve, 30))
      expect(f.calls).toHaveLength(count)
      expect(f.store.activeCommandThreads()).not.toContain(child.threadId)
      expect(f.host.snapshot().collaborationThreads).not.toContain(conversation.threadId)
      expect(f.errors).toEqual([])
    }
  )

  it("keeps workflow and detached command callbacks in the IM group after ingress completion", async () => {
    const f = fixture(async (task, host) => {
      if (task.origin.kind === "mock")
        host.commandLifecycle(task.id).accepted({
          id: "im-command",
          threadId: task.threadId,
          command: "git status",
          cwd: "/tmp",
          startedAt: Date.now()
        })
      return {
        state: "completed",
        result: task.origin.kind === "mock" ? "started" : "callback-result"
      }
    })
    const binding = await f.binding()
    await f.service.receive(f.event(binding, "background"))
    await eventually(
      () => f.calls.length === 1 && f.store.getTask(f.calls[0].id).state === "completed"
    )
    const root = f.calls[0]
    f.host.commandLifecycle(root.id).settled({
      id: "im-command",
      threadId: root.threadId,
      exitCode: 0,
      output: "clean",
      cancelled: false,
      truncated: false
    })
    await eventually(() => f.calls.length >= 2)
    f.host.enqueueNotification(
      root.botId,
      root.threadId,
      "workflow",
      "wf-im",
      "workflow done",
      undefined,
      new Date().toISOString()
    )
    await eventually(() => f.calls.length === 3)
    await eventually(() => f.store.getTask(f.calls[2].id).state === "completed")
    expect(
      f.calls.every(
        (t) =>
          t.threadId === root.threadId && t.mockSource?.bindingId === root.mockSource!.bindingId
      )
    ).toBe(true)
    expect(f.errors).toEqual([])
  })

  it("keeps the group main chat responsive during a recurring worker, returns only to its group and stops on revocation", async () => {
    const gate = Promise.withResolvers<void>()
    const f = fixture(async (task, host, signal) => {
      if (task.origin.kind === "schedule") {
        await gate.promise
        return { state: "completed", result: "检查完成：7 条" }
      }
      if (task.message === "你好") return { state: "completed", result: "群主对话在线" }
      const [tool] = createBotScheduleTools(f.bot, task, () => host, signal)
      const saved = await tool.invoke({ type: "tool_call", name: tool.name, id: "routine", args: {
        action: "save", name: "群内检查", message: "检查本群数据", frequency: "interval", intervalMinutes: 5
      } })
      expect(saved.status, String(saved.content)).toBe("success")
      return { state: "completed", result: "日程已保存" }
    }, undefined, undefined, undefined, undefined, 2, undefined, { persist() {}, async announce() {} })
    const binding = await f.binding()
    await f.binding()
    await f.service.receive(f.event(binding, "routine"))
    await eventually(() => f.store.schedules().length === 1 && f.store.getTask(f.calls[0].id).state === "completed")
    const [schedule] = f.store.schedules()
    expect(schedule.audienceKey).toBe(f.calls[0].mockSource!.audienceKey)
    const work = f.store.getWork(f.bot.id, schedule.workId!)
    expect(work.parentThreadId).toBe(f.calls[0].threadId)
    expect(work.threadId).not.toBe(work.parentThreadId)
    expect(f.calls).toHaveLength(1)
    f.store.fireSchedule(schedule, new Date(Date.now() + 300000).toISOString())
    f.host.resume()
    try {
      await eventually(() => f.calls.some(t => t.origin.kind === "schedule"))
      await f.service.receive(f.event(binding, "ping", "你好"))
      await eventually(() => f.client.submitReply.mock.calls.some(([r]) => r.message.content === "群主对话在线"))
      expect(f.store.getTask(f.calls[1].id)).toMatchObject({ state: "running", workId: work.id, threadId: work.threadId })
      f.store.fireSchedule(f.store.schedules()[0], new Date(Date.now() + 600_000).toISOString())
      expect(f.store.recentTasks().filter(t => t.origin.kind === "schedule")).toHaveLength(1)
    } finally { gate.resolve() }
    await eventually(() => f.client.submitReply.mock.calls.some(([r]) => r.message.content === "检查完成：7 条"))
    expect(f.client.submitReply.mock.calls.filter(([r]) => r.message.content === "检查完成：7 条")).toHaveLength(1)
    expect(f.client.submitReply.mock.calls.every(([r]) => r.conversationKey === binding.conversationKey)).toBe(true)
    const local = f.calls[0].mockSource!
    f.store.im.revoke(f.bot.id, local.bindingId, local.grantVersion)
    f.store.fireSchedule(f.store.schedules()[0], new Date().toISOString())
    expect(f.store.schedules()[0].enabled).toBe(false)
    expect(f.calls.filter(t => t.origin.kind === "schedule")).toHaveLength(1)
    expect(f.errors).toEqual([])
  })

  it.each(["dm", "group"] as const)("keeps a named skill and its schedule in the originating IM %s", async kind => {
    const skill = { name: "daily", path: "/fixture/daily/SKILL.md" }
    const catalog = vi.spyOn(await import("../agent/standard-thread-turn"), "resolveNamedBotSkill")
      .mockImplementation(async input => {
        expect(input).toMatchObject({ name: "daily", request: expect.stringContaining("使用 daily") })
        return skill
      })
    try {
      const f = fixture(async (task, host, signal) => {
        if (task.origin.kind === "schedule") {
          expect(task.origin.explicitSkill).toEqual(skill)
          return { state: "completed", result: "例行已核对" }
        }
        if (task.origin.kind === "work") {
          expect(host.workInputContext(task.id)?.explicitSkill).toEqual(skill)
          return { state: "completed", result: "已核对" }
        }
        if (task.origin.kind !== "mock") return { state: "completed", result: "核对结果" }
        const tool = createBotWorkTools(task, () => host, signal).find(t => t.name === "bot_skill_dispatch")!
        const runLater = task.message.includes("稍后")
        const response = await tool.invoke({ type: "tool_call", name: tool.name, id: task.requestId, args: {
          skillName: "daily", title: "核对", ...(runLater ? { schedule: { frequency: "once", afterSeconds: 300, message: "使用 daily 核对" } } : {})
        } }) as { content: string; status: string }
        expect(response.status, response.content).not.toBe("error")
        return { state: "completed", result: "已受理" }
      }, undefined, undefined, undefined, undefined, 2, undefined, { persist() {}, async announce() {} })
      const binding = await f.binding(kind)
      await f.binding("group")
      await f.service.receive(f.event(binding, "named-now", "使用 daily 核对"))
      await eventually(() => f.calls.some(t => t.origin.kind === "work" && f.store.getTask(t.id).state === "completed"))
      await f.service.receive(f.event(binding, "named-later", "稍后使用 daily 再核对"))
      await eventually(() => f.store.schedules().length === 1)
      const [saved] = f.store.schedules()
      expect(saved.explicitSkill).toEqual(skill)
      expect(saved.audienceKey).toBe(f.calls[0].mockSource!.audienceKey)
      expect(f.calls.some(t => t.origin.kind === "schedule")).toBe(false)
      f.store.fireSchedule(saved, null)
      f.host.resume()
      await eventually(() => f.calls.some(t => t.origin.kind === "schedule" && f.store.getTask(t.id).state === "completed"))
      expect(f.calls.filter(t => t.workId).every(t =>
        f.store.getWork(f.bot.id, t.workId!).parentThreadId === f.calls[0].threadId)).toBe(true)
      expect(f.client.submitReply.mock.calls.every(([r]) => r.conversationKey === binding.conversationKey)).toBe(true)
      expect(f.errors).toEqual([])
    } finally { catalog.mockRestore() }
  }, 15_000)

  it("delivers recurring fixed reminder text to its original IM group without acquiring a worker", async () => {
    const publication = { persist: vi.fn(), announce: vi.fn(async () => {}) }
    const f = fixture(async (task, host, signal) => {
      const [tool] = createBotScheduleTools(f.bot, task, () => host, signal)
      const result = await tool.invoke({ type: "tool_call", name: tool.name, id: "remind", args: {
        action: "save", kind: "fixed_reminder", name: "打卡", message: "记得打卡", frequency: "daily", runAtTime: "09:00"
      } })
      expect(result.status, String(result.content)).toBe("success")
      return { state: "completed", result: "提醒已保存" }
    }, undefined, undefined, undefined, undefined, 2, undefined, publication)
    const group = await f.binding()
    await f.service.receive(f.event(group, "remind-me", "每天九点提醒我打卡"))
    await eventually(() => f.store.schedules().length === 1 && f.store.getTask(f.calls[0].id).state === "completed")
    for (let i = 1; i <= 2; i++) {
      const [current] = f.store.schedules()
      expect(current.workId).toBeUndefined()
      f.store.fireSchedule(current, new Date(Date.parse(current.nextRunAt!) + 86_400_000).toISOString())
      f.host.resume()
      await eventually(() => f.client.submitReply.mock.calls.filter(([r]) => r.message.content === "记得打卡").length === i)
    }
    expect(publication.persist).toHaveBeenCalledTimes(2)
    expect(f.calls).toHaveLength(1)
    expect(f.client.submitReply.mock.calls.every(([r]) => r.conversationKey === group.conversationKey)).toBe(true)
    expect(f.errors).toEqual([])
  })

  it("pauses only the due legacy routine for a stopped personal IM work", async () => {
    const nextRunAt = new Date().toISOString()
    const input = {
      name: "Follow up", message: "Check progress", frequency: "interval" as const,
      intervalMinutes: 5, enabled: true
    }
    const f = fixture(async (task, host) => {
      if (task.origin.kind === "mock") {
        f.store.saveSchedule(task.botId, input, nextRunAt, undefined, task.id)
        await host.createWork(
          { botId: task.botId, operationId: "work", title: "Personal work", goal: "Check progress" },
          { taskId: task.id, callId: "create", key: "create" }
        )
      } else if (task.origin.kind === "work") {
        f.store.saveSchedule(task.botId, input, nextRunAt, undefined, task.id)
      }
      return { state: "completed" }
    })
    const binding = await f.binding("dm")
    await f.service.receive(f.event(binding, "legacy-routine"))
    await eventually(() => f.calls.some(task => task.workId && f.store.getTask(task.id).state === "completed"))
    const [main, work] = f.store.schedules()
    expect(work.workId).toBeDefined()
    expect(work.desktopWork).toBeUndefined()
    f.host.stopWork(f.bot.id, work.workId!)
    f.store.fireSchedule(work, new Date(Date.now() + 300_000).toISOString())
    f.store.fireSchedule(work, new Date(Date.now() + 300_000).toISOString())
    expect(f.store.schedules()).toEqual([
      main, { ...work, enabled: false, nextRunAt: null, version: work.version + 1 }
    ])
    expect(f.store.recentTasks().some(task => task.origin.kind === "schedule")).toBe(false)
    expect(f.errors).toEqual([])
  })

  it("creates a group Git task in the selected directory and retains it for follow-up", async () => {
    const directory = await mkdtemp(join(tmpdir(), "bot-im-git-"))
    cleanups.push(() => rm(directory, { recursive: true, force: true }))
    const git = (...args: string[]) =>
      execFileSync("git", args, { cwd: directory, encoding: "utf8" }).trim()
    git("init", "--quiet")
    await writeFile(join(directory, "README.md"), "local IM test")
    git("add", "README.md")
    git(
      "-c",
      "user.name=Bot Test",
      "-c",
      "user.email=bot-test@example.invalid",
      "commit",
      "--quiet",
      "-m",
      "IM workspace test"
    )
    const head = git("rev-parse", "HEAD")
    let workId = ""
    const results: string[] = []
    const resolve = vi.fn(async () => ({ kind: "directory" as const, path: directory }))
    const f = fixture(
      async (task, host) => {
        if (task.workId) {
          const work = host.getWork(task.botId, task.workId)
          results.push(
            execFileSync("git", ["log", "-1", "--format=%H"], {
              cwd: work.workspace!.path,
              encoding: "utf8"
            }).trim()
          )
          return { state: "completed", result: results.at(-1) }
        }
        const source = { taskId: task.id, callId: task.id, key: task.id }
        if (!workId) {
          const created = await host.createWork(
            {
              botId: task.botId,
              operationId: task.id,
              title: "Git review",
              goal: "Read latest commit",
              workspace: { kind: "directory", path: directory }
            },
            source
          )
          workId = created.work.id
        } else host.sendWork(source, workId, "Read latest commit again")
        return { state: "completed", result: "dispatched" }
      },
      undefined,
      () => true,
      { resolve, projects: async () => ({ items: [], nextCursor: null }) }
    )
    const binding = await f.binding("group")
    await f.service.receive(f.event(binding, "git-request", "创建任务查看指定目录的最新提交"))
    await eventually(() => results.length === 1).catch((error) => {
      throw new Error(
        JSON.stringify(
          f.store.recentTasks().map((t) => ({ state: t.state, error: t.error, workId: t.workId }))
        ) + String(error)
      )
    })
    await f.service.receive(f.event(binding, "git-follow-up", "继续检查这个任务"))
    await eventually(() => results.length === 2)
    expect(results).toEqual([head, head])
    expect(resolve).toHaveBeenCalledTimes(1)
    expect(f.host.getWork(f.bot.id, workId).workspace?.path).toBe(directory)
    expect(f.host.listWorks(f.bot.id).items).toEqual([])
    const group = f.host.snapshot().imConversations![0]
    expect(f.host.imConversationWorks(f.bot.id, group.id).items.map((w) => w.id)).toEqual([workId])
    expect(f.host.browserScope(`im-${group.id}--${f.bot.id}`)).toBe(`im-${group.id}--${f.bot.id}`)
    expect(f.host.browserScope(`work-${workId}--${f.bot.id}`)).toBe(`work-${workId}--${f.bot.id}`)
    expect(() => f.host.browserScope(`im-unknown--${f.bot.id}`)).toThrow()
    expect(f.errors).toEqual([])
  })
  it.each(
    ["dm", "group"].flatMap((kind) =>
      [
        "/回答 A1B2C3 1",
        "/文字模式",
        "/文字模式 开",
        "/文字模式 关",
        "/门禁批准 A1B2C3",
        "/在当前会话继续托管 A1B2C3 继续校验",
        "/开启新会话继续托管 A1B2C3",
        "/停止托管运行 A1B2C3"
      ].map((command) => [kind, command])
    )
  )(
    "routes a %s control %s around a waiting Bot run and deduplicates redelivery",
    async (kind, command) => {
      interactionCommand.mockClear()
      const f = fixture(async (_task, _host, signal) => {
        await new Promise<void>((resolve) =>
          signal.addEventListener("abort", () => resolve(), { once: true })
        )
        return { state: "failed" }
      })
      const binding = await f.binding(kind as "dm" | "group")
      await f.service.receive(f.event(binding, "question", "帮我安排会议"))
      await eventually(() => f.calls.length === 1)
      const answer = f.event(binding, "answer", command)
      await f.service.receive(answer)
      await f.service.receive(answer)
      expect(interactionCommand).toHaveBeenCalledTimes(1)
      expect(interactionCommand).toHaveBeenCalledWith(
        answer,
        "owner",
        botImScopeId("realm", "owner", "answer"),
        expect.any(Function)
      )
      expect(f.calls).toHaveLength(1)
      expect(f.client.sendAcknowledgement).toHaveBeenCalledWith(
        expect.objectContaining({ eventId: "answer", type: "completed" })
      )
      expect(f.errors).toEqual([])
    }
  )
  it.each(["dm", "group"] as const)(
    "sends Markdown for %s without changing segment identity on explicit downgrade",
    async (kind) => {
      const f = fixture(),
        binding = await f.binding(kind)
      f.client.supportsMarkdownReplies.mockReturnValue(true)
      const rejection = Object.assign(new Error("old node"), { reasonCode: "INVALID_PAYLOAD" })
      f.client.submitReply.mockRejectedValueOnce(rejection)
      await f.service.receive(f.event(binding, "markdown", "**加粗** 与表格"))
      await eventually(() => f.client.submitReply.mock.calls.length === 2)
      const [markdown, fallback] = f.client.submitReply.mock.calls.map(([reply]) => reply)
      expect(markdown.message.type).toBe("markdown")
      expect(fallback).toEqual({ ...markdown, message: { ...markdown.message, type: "text" } })
      expect(fallback.conversationKey).toBe(binding.conversationKey)
      expect(f.calls).toHaveLength(1)
    }
  )
  it("refreshes group names after messages and notifies the UI without moving history or works", async () => {
    vi.useFakeTimers()
    const f = fixture(async (task, host) => {
      if (!task.workId && task.message === "创建群任务")
        await host.createWork(
          { botId: task.botId, operationId: task.id, title: "群内任务", goal: "写通知" },
          { taskId: task.id, callId: task.id, key: task.id }
        )
      return { state: "completed", result: "已回复" }
    })
    const group = await f.binding(), other = await f.binding(), dm = await f.binding("dm")
    f.remote.set(group.id, { ...group, peerLabel: "原群名" })
    f.remote.set(other.id, { ...other, peerLabel: "另一个群" })
    await f.service.list(f.bot.id)
    await f.service.receive(f.event(group, "create-before-rename", "创建群任务"))
    await vi.advanceTimersByTimeAsync(1000)
    const before = f.host.snapshot().imConversations!.find((g) => g.bindingId === group.id)!
    const works = f.host.imConversationWorks(f.bot.id, before.id).items
    expect(works).toHaveLength(1)
    const notifications = vi.fn(() => f.host.snapshot())
    const unsubscribe = f.host.subscribe(notifications)
    f.remote.set(group.id, { ...group, peerLabel: "项目协作群 · 二期" })
    await f.service.receive(f.event(group, "after-rename", "继续交流"))
    await vi.advanceTimersByTimeAsync(5000)
    const after = f.host.snapshot().imConversations!.find((g) => g.bindingId === group.id)!
    expect(after).toMatchObject({ id: before.id, threadId: before.threadId, title: "项目协作群 · 二期" })
    expect(f.host.imConversationWorks(f.bot.id, after.id).items.map((w) => w.id)).toEqual(works.map((w) => w.id))
    expect(f.host.imConversationHistory(f.bot.id, after.id).items.map((m) => m.text)).toContain("创建群任务")
    expect(f.host.snapshot().imConversations!.find((g) => g.bindingId === other.id)?.title).toBe("另一个群")
    const catalog = f.host.workspaceCatalog()
    expect(catalog.bots).toEqual([{ id: f.bot.id, name: "IM Bot", color: f.bot.color, shape: f.bot.shape }])
    expect(catalog.imConversations).toHaveLength(2)
    expect(catalog.imConversations).toContainEqual({ id: after.id, botId: f.bot.id, title: after.title })
    expect(f.host.getBot(f.bot.id).name).toBe("IM Bot")
    expect(f.host.imGateway.binding(botImScopeId("realm", "owner", dm.id))!.binding).toEqual(dm)
    expect(notifications.mock.results.some((r) => r.value.imConversations.some((g: { title: string }) => g.title === after.title))).toBe(true)
    notifications.mockClear()
    await f.service.list(f.bot.id)
    expect(notifications).not.toHaveBeenCalled()
    unsubscribe()
    expect(f.errors).toEqual([])
  })

  it("coalesces group name refreshes, reads every binding page and ignores message replays", async () => {
    vi.useFakeTimers()
    const f = fixture(), a = await f.binding(), b = await f.binding()
    await vi.advanceTimersByTimeAsync(1000)
    f.client.botBindingCommand.mockClear()
    f.client.botBindingCommand.mockImplementation(async (command) => {
      if (command.action !== "list") throw new Error("unexpected command")
      return command.before
        ? { items: [{ ...b, peerLabel: "第二页的新群名" }], before: null }
        : { items: [{ ...a, peerLabel: "第一页的新群名" }], before: "1" }
    })
    const event = f.event(b, "rename-burst", "群消息")
    await f.service.receive(event)
    for (let i = 0; i < 8; i++) await f.service.receive(f.event(a, `burst-${i}`, "群消息"))
    await vi.advanceTimersByTimeAsync(5000)
    expect(f.client.botBindingCommand.mock.calls.map(([command]) => command)).toEqual([
      { action: "list", botId: f.bot.id }, { action: "list", botId: f.bot.id, before: "1" }
    ])
    expect(f.host.snapshot().imConversations!.find((g) => g.bindingId === b.id)?.title).toBe("第二页的新群名")
    const runs = f.calls.length
    await f.service.receive({ ...event, event: { ...event.event, redelivered: true } })
    await vi.advanceTimersByTimeAsync(5000)
    expect(f.client.botBindingCommand).toHaveBeenCalledTimes(2)
    expect(f.calls).toHaveLength(runs)
    expect(f.errors).toEqual([])
  })

  it("keeps group execution available when a name refresh fails and recovers on the next sync", async () => {
    vi.useFakeTimers()
    const f = fixture(), group = await f.binding()
    await vi.advanceTimersByTimeAsync(1000)
    f.remote.set(group.id, { ...group, peerLabel: "恢复后的群名" })
    f.client.botBindingCommand.mockRejectedValueOnce(new Error("temporary list failure"))
    await f.service.receive(f.event(group, "refresh-fails", "正常交办"))
    await vi.advanceTimersByTimeAsync(5000)
    expect(f.calls).toHaveLength(1)
    expect(f.store.getTask(f.calls[0].id).state).toBe("completed")
    expect(f.errors).toHaveLength(1)
    expect(String(f.errors[0])).toContain("temporary list failure")
    await vi.advanceTimersByTimeAsync(25000)
    expect(f.host.snapshot().imConversations![0].title).toBe("恢复后的群名")
  })

  it("aggregates private, group and IM conversation activity into the local unread indicator without work sub-sessions", async () => {
    const f = fixture(undefined, undefined, () => false)
    const expectUnread = (unread: boolean) => {
      const revision = f.store.revision()
      expect(f.host.hasUnread()).toBe(unread)
      expect(f.store.revision()).toBe(revision)
    }
    expectUnread(false)

    f.host.markUnread("bot", f.bot.id)
    expectUnread(true)
    f.host.markRead("bot", f.bot.id, f.store.activities().find(item => item.id === f.bot.id)!.version)
    expectUnread(false)

    const group = f.store.saveGroup({ name: "Local group", memberIds: [f.bot.id] })
    f.host.markUnread("group", group.id)
    expectUnread(true)
    f.host.markRead("group", group.id, f.store.activities().find(item => item.id === group.id)!.version)
    expectUnread(false)

    const { task, work } = f.store.createWork({
      botId: f.bot.id, operationId: "work-unread", title: "Desktop work", goal: "Prepare a draft"
    })
    f.store.transition(task.id, "running")
    f.store.settle(task.id, "completed", null, "Draft ready")
    expect(f.store.getWork(f.bot.id, work.id).activity!.unread).toBe(true)
    expectUnread(false)
    f.host.markRead("work", work.id, f.store.getWork(f.bot.id, work.id).activity!.version)
    expect(f.store.getWork(f.bot.id, work.id).activity!.unread).toBe(false)
    expectUnread(false)

    const binding = await f.binding()
    await f.service.receive(f.event(binding, "im-unread", "Check the draft"))
    const conversation = f.store.imGateway.groupConversations()[0]
    expect(conversation.activity.unread).toBe(true)
    expectUnread(true)
    f.host.markRead("im", conversation.id, conversation.activity.version)
    expectUnread(false)
  })

  it("exposes retained groups separately from private previews and keeps read boundaries scoped", async () => {
    const f = fixture(),
      a = await f.binding(),
      b = await f.binding()
    f.remote.set(a.id, { ...a, peerLabel: "项目协作群" })
    await f.service.list(f.bot.id)
    await f.service.receive(f.event(a, "group-a", "A 群的消息"))
    await f.service.receive(f.event(b, "group-b", "B 群的消息"))
    await eventually(
      () =>
        f.calls.length === 2 &&
        f.calls.every((task) => f.store.getTask(task.id).state === "completed")
    )
    const groups = f.host.snapshot().imConversations!
    expect(groups).toHaveLength(2)
    const first = groups.find((item) => item.bindingId === a.id)!
    const second = groups.find((item) => item.bindingId === b.id)!
    expect(first.title).toBe("项目协作群")
    expect(first.activity.preview).toBe("reply:A 群的消息")
    expect(first.activity.unread).toBe(true)
    expect(
      f.store.activities().find((item) => item.kind === "bot" && item.id === f.bot.id)?.preview ??
        ""
    ).not.toContain("群的消息")
    f.host.markRead("im", first.id, first.activity.version)
    expect(
      f.host.snapshot().imConversations!.find((item) => item.id === first.id)?.activity.unread
    ).toBe(false)
    expect(
      f.host.snapshot().imConversations!.find((item) => item.id === second.id)?.activity.unread
    ).toBe(true)
    await f.service.receive(f.event(a, "later", "新的消息"))
    await eventually(
      () => f.calls.length === 3 && f.store.getTask(f.calls[2].id).state === "completed"
    )
    f.host.markRead("im", first.id, first.activity.version)
    expect(
      f.host.snapshot().imConversations!.find((item) => item.id === first.id)?.activity.unread
    ).toBe(true)
    await f.service.revoke(f.bot.id, a.id, a.version)
    f.service.disconnected()
    const retained = f.host.snapshot().imConversations!.find((item) => item.id === first.id)!
    expect(retained.state).toBe("revoked")
    expect(retained.connected).toBe(false)
    expect(
      f.host.imConversationHistory(f.bot.id, first.id).items.map((entry) => entry.text)
    ).toContain("A 群的消息")
    expect(
      f.host
        .imConversationHistory(f.bot.id, first.id)
        .items.some((entry) => entry.text.includes("B 群"))
    ).toBe(false)
    const other = f.store.create({
      name: "Other",
      color: "#123456",
      instructions: "",
      modelRef: null
    })
    expect(() => f.host.imConversationHistory(other.id, first.id)).toThrow("不存在")
    expect(() => f.host.imConversationWorks(other.id, first.id)).toThrow("不存在")
    expect(() => f.host.markRead("im", "unknown", 1)).toThrow("不存在")
  })

  it("upgrades old group previews without replaying messages or rewriting history", async () => {
    const f = fixture(),
      binding = await f.binding()
    await f.service.receive(f.event(binding, "old", "旧群消息"))
    await eventually(
      () => f.calls.length === 1 && f.store.getTask(f.calls[0].id).state === "completed"
    )
    const group = f.host.snapshot().imConversations![0]
    const before = f.host.imConversationHistory(f.bot.id, group.id).items
    f.db.run("DELETE FROM bot_activity WHERE kind='im'")
    f.db.run("INSERT OR REPLACE INTO bot_activity VALUES('bot',?,9,9,4,?,'reply:旧群消息')", [
      f.bot.id,
      Date.now()
    ])
    const restored = new BotStore(f.db)
    expect(restored.imGateway.groupConversations()[0].activity.preview).toBe("reply:旧群消息")
    expect(restored.activities().find((item) => item.id === f.bot.id)?.preview).toBe("")
    expect(restored.imConversationHistory(f.bot.id, group.id).items).toEqual(before)
    const version = restored.imGateway.groupConversations()[0].activity.version
    const restarted = new BotStore(f.db)
    expect(restarted.imGateway.groupConversations()[0].activity.version).toBe(version)
    expect(f.calls).toHaveLength(1)
  })

  it("scopes group work lists and unread clocks without changing private or simulated works", async () => {
    const f = fixture(async (task, host) => {
      if (!task.workId)
        await host.createWork(
          { botId: task.botId, operationId: task.id, title: task.message, goal: "Write notice" },
          { taskId: task.id, callId: task.id, key: task.id }
        )
      return { state: "completed", result: `done:${task.message}` }
    })
    const a = await f.binding(),
      b = await f.binding()
    await f.service.receive(f.event(a, "a", "A 群任务"))
    await f.service.receive(f.event(b, "b", "B 群任务"))
    await eventually(
      () =>
        f.calls.length === 4 && f.store.recentTasks().every((task) => task.state === "completed")
    )
    const groups = f.host.snapshot().imConversations!
    const first = groups.find((item) => item.bindingId === a.id)!
    const second = groups.find((item) => item.bindingId === b.id)!
    const aWorks = f.host.imConversationWorks(f.bot.id, first.id)
    expect(aWorks.items.map((work) => work.title)).toEqual(["A 群任务"])
    expect(f.host.imConversationWorks(f.bot.id, second.id).items.map((work) => work.title)).toEqual(
      ["B 群任务"]
    )
    expect(f.host.imConversationWorks(f.bot.id, first.id, undefined, "B 群").items).toEqual([])
    expect(aWorks.items[0].activity?.unread).toBe(true)
    expect(f.store.workActivities()).toEqual([])
    const clock = f.db.exec("SELECT version FROM bot_activity WHERE kind='work-bot'")[0]
      .values[0][0] as number
    f.host.markWorksRead(f.bot.id, clock)
    expect(f.host.imConversationWorks(f.bot.id, first.id).items[0].activity?.unread).toBe(true)
    f.host.markRead("work", aWorks.items[0].id, aWorks.items[0].activity!.version)
    expect(f.host.imConversationWorks(f.bot.id, first.id).items[0].activity?.unread).toBe(false)
    expect(f.host.imConversationWorks(f.bot.id, second.id).items[0].activity?.unread).toBe(true)
    expect(f.errors).toEqual([])
  })

  it.each(["dm", "group"] as const)(
    "runs a wire-valid opaque sender once in %s and preserves its frozen source",
    async (kind) => {
      const f = fixture(undefined, "binding:synthetic"),
        binding = await f.binding(kind),
        input = f.event(binding)
      input.route.senderId = "employee:42"
      assertBotImBinding(binding)
      assertBotImEvent(input)
      await f.service.receive(input)
      await f.service.receive({ ...input, event: { ...input.event, redelivered: true } })
      const eventId = botImScopeId("realm", "owner", input.event.eventId)
      await eventually(() => f.store.imGateway.event(eventId)?.state === "completed")
      await f.service.receive({ ...input, event: { ...input.event, redelivered: true } })
      expect(f.calls).toHaveLength(1)
      const saved = f.store.getTask(f.calls[0].id),
        senderId = botImScopeId("realm", "owner", "employee:42")
      expect(saved.mockSource).toMatchObject({ senderId, transport: "im" })
      expect(f.store.im.execution(saved, false)?.source).toEqual(saved.mockSource)
      expect(f.store.imGateway.event(eventId)?.payload.route.senderId).toBe("employee:42")
      expect(f.service.history(f.bot.id, binding.id).items).toEqual(
        expect.arrayContaining([expect.objectContaining({ kind: "user", senderId })])
      )
      expect(saved.threadId === f.bot.threadId).toBe(kind === "dm")
      expect(f.client.acquireBotPermit).toHaveBeenCalledTimes(1)
      expect(f.client.sendAcknowledgement.mock.calls.at(-1)?.[0]).toMatchObject({
        type: "completed"
      })
      expect(f.errors).toEqual([])
    }
  )

  it("isolates the same external sender across realms and authenticated principals", async () => {
    const f = fixture(),
      binding = await f.binding(),
      input = f.event(binding),
      services: BotImChannelService[] = []
    input.route.senderId = "employee:42"
    try {
      await f.service.receive(input)
      for (const [realm, principal] of [
        ["other-realm", "owner"],
        ["realm", "other-owner"]
      ]) {
        const client = {
          ...f.client,
          getStatus: () =>
            ({ principalId: principal }) as ReturnType<BotImGatewayClient["getStatus"]>
        }
        const service = new BotImChannelService(client, realm, () => f.host)
        services.push(service)
        await service.list(f.bot.id)
        await service.receive({ ...input, event: { ...input.event, principalId: principal } })
      }
      await eventually(() => f.calls.length === 3)
      expect(new Set(f.calls.map((task) => task.mockSource?.senderId))).toEqual(
        new Set([
          botImScopeId("realm", "owner", input.route.senderId),
          botImScopeId("other-realm", "owner", input.route.senderId),
          botImScopeId("realm", "other-owner", input.route.senderId)
        ])
      )
      expect(new Set(f.calls.map((task) => task.mockSource?.bindingId)).size).toBe(3)
      expect(f.errors).toEqual([])
    } finally {
      services.forEach((service) => service.stop())
    }
  })

  it("keeps existing unscoped sender sources readable and redelivery idempotent", async () => {
    const f = fixture(),
      binding = await f.binding(),
      input = f.event(binding),
      ingress = f.store.imGateway.receive("realm", "owner", input)
    f.store.imGateway.settle(ingress.id, "active", undefined, Date.now() + 90000)
    // Reproduce the persisted source made by the previous adapter, without rewriting it.
    const accepted = f.host.acceptImEvent({
      bindingId: ingress.bindingId,
      eventId: ingress.id,
      messageId: botImScopeId("realm", "owner", input.event.platformMessageId),
      senderId: input.route.senderId,
      text: input.event.message.text,
      mentionsBotIds: [f.bot.id]
    })
    f.store.imGateway.settle(ingress.id, "active", accepted.taskId!)
    await f.service.receive({ ...input, event: { ...input.event, redelivered: true } })
    await eventually(() => f.store.imGateway.event(ingress.id)?.state === "completed")
    expect(f.calls).toHaveLength(1)
    const saved = f.store.getTask(accepted.taskId!)
    expect(saved.mockSource?.senderId).toBe("member-a")
    expect(f.store.im.execution(saved, false)?.source).toEqual(saved.mockSource)
    expect(f.errors).toEqual([])
  })

  it.each(["completed", "failed", "outcome_unknown"] as const)(
    "preserves the actual %s execution outcome in the gateway acknowledgement without replay",
    async (state) => {
      const f = fixture(async () => ({ state, result: "execution result" }))
      const binding = await f.binding(),
        input = f.event(binding)
      await f.service.receive(input)
      await eventually(() =>
        f.client.sendAcknowledgement.mock.calls.some(
          ([ack]) => ack.type === "completed" || ack.type === "failed"
        )
      )
      const ack = f.client.sendAcknowledgement.mock.calls.at(-1)![0]
      expect(ack).toMatchObject(
        state === "completed"
          ? { type: "completed" }
          : {
              type: "failed",
              retryable: false,
              reasonCode:
                state === "outcome_unknown" ? "EVENT_OUTCOME_UNKNOWN" : "BOT_EXECUTION_FAILED"
            }
      )
      expect(f.store.imGateway.event(botImScopeId("realm", "owner", "event"))?.state).toBe(
        state === "outcome_unknown" ? "unknown" : state === "completed" ? "completed" : "failed"
      )
      await f.service.receive({ ...input, event: { ...input.event, redelivered: true } })
      expect(f.calls).toHaveLength(1)
      expect(f.errors).toEqual([])
    }
  )
  it("shares owner DM with the main thread, isolates groups, and deduplicates received events", async () => {
    const f = fixture(),
      dm = await f.binding("dm"),
      group = await f.binding()
    // Upgraded bindings may already have an initialized, separate channel history.
    f.db.run("UPDATE bot_im_conversations SET initialized=1")
    const input = f.event(group)
    assertBotImEvent(input)
    await f.service.receive(input)
    await f.service.receive({ ...input, event: { ...input.event, redelivered: true } })
    await f.service.receive(f.event(dm, "dm"))
    await eventually(() => f.calls.length === 2 && f.client.submitReply.mock.calls.length === 2)
    expect(new Set(f.calls.map((task) => task.threadId)).size).toBe(2)
    expect(f.calls.every((task) => task.mockSource?.transport === "im")).toBe(true)
    expect(f.calls[0].threadId).not.toBe(f.bot.threadId)
    expect(f.calls[0].mockSource?.personal).toBeUndefined()
    expect(f.calls[1]).toMatchObject({
      threadId: f.bot.threadId,
      mockSource: { personal: true, audienceKey: "desktop" }
    })
    expect(f.store.im.execution(f.calls[1], false)?.threadInitialized).toBe(false)
    expect(() => parseBotMockSource(f.calls[0].mockSource)).toThrow("真实 IM")
    expect(buildBotPrompt(f.bot, f.calls[0], "/unused")).toContain("authenticated IM")
    expect(buildBotPrompt(f.bot, f.calls[0], "/unused")).not.toContain("simulated")
    expect(f.client.submitReply.mock.calls.map(([reply]) => reply.conversationKey).sort()).toEqual(
      [dm.conversationKey, group.conversationKey].sort()
    )
    expect(f.store.mock.bindings(f.bot.id).items).toHaveLength(0)
    expect(f.errors).toEqual([])
  })

  it.each(["manual", "key_updates", "sync_conversation"] as const)(
    "uses the same isolated group thread for owner DM and App under %s", async mode => {
      const f = fixture()
      const group = await f.binding(), other = await f.binding()
      const id = botImScopeId("realm", "owner", group.id)
      const target = { id, version: group.version }
      f.host.setGroupPublicationMode(f.bot.id, id, mode)
      const pending = await f.service.create(f.bot.id, "dm", "dm-for-group", null, undefined, undefined, target)
      const dm = { ...pending, state: "active" as const, conversationKey: "owner-private" }
      delete dm.instruction
      delete dm.dmGroup
      f.remote.set(dm.id, dm)
      const link = (await f.service.list(f.bot.id)).items.find(b => b.id === dm.id)!
      expect(link.dmGroup).toEqual(target)
      expect(f.host.snapshot().personalIm?.[0]?.dmGroup).toEqual(target)
      const thread = f.store.desktopWorkGroup(f.bot.id, id).threadId
      const input = f.event(dm, "private-group", "本人私聊")
      await f.service.receive(input)
      await f.service.receive({ ...input, event: { ...input.event, redelivered: true } })
      await eventually(() => f.calls.length === 1 && f.store.getTask(f.calls[0].id).state === "completed")
      expect(f.calls[0]).toMatchObject({ threadId: thread, mockSource: { personal: true },
        threadContext: { groupScopeId: id } })
      const request = f.calls[0].requestId
      expect(f.host.groupSpeakers(f.bot.id, id, group.version, [request]).speakers[request]?.name).toBe("我 · 招乎私聊")
      const rows = (message: string) => f.db.exec(
        "SELECT o.binding_id FROM bot_im_outbox o JOIN bot_tasks t ON t.id=o.source_task_id WHERE t.message=? ORDER BY o.queue_seq",
        [message])[0]?.values.flat() ?? []
      const personal = botImScopeId("realm", "owner", dm.id)
      const sync = mode === "sync_conversation"
      expect(rows("本人私聊")).toEqual(sync ? [id, id, personal] : [personal])
      f.host.sendImConversation(f.bot.id, id, "app-group-owner", "本人桌面", sync ? "sync" : "app")
      await eventually(() => rows("本人桌面").length === (sync ? 3 : 1))
      expect(rows("本人桌面")).toEqual(sync ? [id, id, personal] : [personal])
      await f.service.receive(f.event(group, "group-input", "群里来信"))
      f.host.send({ botId: f.bot.id, requestId: "main", message: "主会话" })
      f.host.sendImConversation(f.bot.id, botImScopeId("realm", "owner", other.id), "other", "其他群", "app")
      await eventually(() => f.calls.length === 5 && f.calls.every(t => f.store.getTask(t.id).state === "completed"))
      expect(rows("群里来信")).toEqual([id])
      expect(rows("主会话")).toEqual([])
      expect(rows("其他群")).toEqual([])
      await f.host.movePersonal(link)
      await expect(f.host.movePersonal(link)).rejects.toThrow()
      await f.service.receive(f.event(dm, "back", "切回主会话"))
      await eventually(() => f.calls.some(t => t.message === "切回主会话" && t.threadId === f.bot.threadId))
      expect(f.errors).toEqual([])
    })

  it.each(["independent", "connect_current"] as const)("routes Bot files once per destination and keeps both group and App inputs out of the DM (%s)", async mode => {
    const dir = await mkdtemp(join(tmpdir(), "bot-owner-group-"))
    cleanups.push(() => rm(dir, { recursive: true, force: true }))
    const filePath = join(dir, "report.md")
    await writeFile(filePath, "test")
    const { snapshotBotDeliveryFile } = await import("./file-copy")
    const file = { name: "report.md", filePath,
      ...await snapshotBotDeliveryFile(dir, filePath, new AbortController().signal) }
    const { f, group, dm, id } = await ownerGroupFixture(mode, async (task, host) => {
      host.publishImFiles(task.id, "result", [file])
      return { state: "completed", result: "报告", files: [file] }
    })
    const { routes, finished } = simulateFileDelivery(f.client)
    f.host.setGroupPublicationMode(f.bot.id, id, "sync_conversation")
    await f.service.receive(f.event(dm, "group-file", "本人交办"))
    await eventually(() => finished.length === 2)
    expect(routes.slice().sort()).toEqual([dm.conversationKey, group.conversationKey].sort())
    await f.service.receive(f.event(group, "member-file", "群内交办"))
    await eventually(() => finished.length === 3)
    expect(routes[2]).toBe(group.conversationKey)
    f.host.setGroupPublicationMode(f.bot.id, id, "manual")
    await f.service.receive(f.event(dm, "private-file", "本轮不发群"))
    await eventually(() => finished.length === 4)
    expect(routes[3]).toBe(dm.conversationKey)

    const input = join(dir, "input.txt")
    await writeFile(input, "draft")
    const saved = await snapshotBotDeliveryFile(dir, input, new AbortController().signal)
    const { scope } = f.host.imAttachmentContext(f.bot.id, id)
    const [selected] = f.host.retainImSelection(f.bot.id, id, scope, [{ path: saved.attachmentPath, attachment: {
      filename: "input.txt", filePath: "input.txt", size: saved.size, content: "draft", truncated: false, mimeType: "text/plain"
    } }])
    f.host.setGroupPublicationMode(f.bot.id, id, "sync_conversation")
    f.host.sendImConversation(f.bot.id, id, "app-file", "整理附件", "sync", [selected.botInputId!])
    await eventually(() => finished.length === 7)
    expect(routes.slice(4).sort()).toEqual([group.conversationKey, group.conversationKey, dm.conversationKey].sort())
    const recipients = f.db.exec("SELECT binding_id FROM bot_im_outbox WHERE json_extract(files_json,'$.files[0].name')='input.txt'")
    expect(recipients[0].values).toEqual([[id]])
    expect(f.errors).toEqual([])
  })

  it.each(["independent", "connect_current"] as const)("keeps delegated DM work, revisions and group context in the selected thread (%s)", async mode => {
    let workId = ""
    const { f, dm, id } = await ownerGroupFixture(mode, async (task, host) => {
      if (task.origin.kind === "work_result") return { state: "completed", result: "成果回传" }
      if (task.workId) return { state: "completed", result: "任务已处理" }
      const source = { taskId: task.id, callId: task.id, key: task.id }
      if (!workId) workId = (await host.createWork({
        botId: task.botId, operationId: task.id, title: "核对", goal: "核对账单"
      }, source)).work.id
      else if (task.message === "更新") host.sendWork(source, workId, "补充检查")
      return { state: "completed", result: "收到" }
    })
    await f.service.receive(f.event(dm, "start-work", "核对账单"))
    await eventually(() => f.calls.length >= 3 && f.store.recentTasks().every(t => t.state === "completed"))
    expect(f.host.getWork(f.bot.id, workId)).toMatchObject({
      audienceKey: `im:${id}`, parentThreadId: f.store.desktopWorkGroup(f.bot.id, id).threadId
    })
    expect(f.host.groupTurnContext(f.calls[0])).toContain('"source":"zhaohu_dm"')
    expect(f.host.groupTurnContext(f.calls[0])).toContain('"replyAudience":"owner"')
    f.host.sendImConversation(f.bot.id, id, "revise-local", "更新", "app")
    await eventually(() => f.calls.length === 6 && f.store.recentTasks().every(t => t.state === "completed"))
    expect(f.calls.filter(t => t.workId === workId)).toHaveLength(2)
    expect(f.service.history(f.bot.id, dm.id).items.filter(item => item.text === "成果回传")).toHaveLength(2)
    expect(f.errors).toEqual([])
  })

  it("does not deliver a late answer through the DM after switching to another group", async () => {
    const f = fixture(undefined, undefined, () => false)
    const dm = await f.binding("dm"), first = await f.binding(), second = await f.binding()
    const target = (b: BotImBinding) => ({ id: botImScopeId("realm", "owner", b.id), version: b.version })
    await f.host.movePersonal(dm, target(first))
    await f.service.receive(f.event(dm, "in-first", "原群请求"))
    const task = f.store.recentTasks()[0]
    f.store.transition(task.id, "running")
    await f.host.movePersonal({ ...dm, dmGroup: target(first) }, target(second))
    f.store.settle(task.id, "completed", null, "原群结果")
    const late = f.store.im.beginDelivery("text")!
    expect(late.text).toBe("原群结果")
    expect(f.store.im.mayDeliver(late.id)).toBe(false)
    await f.service.receive(f.event(dm, "in-second", "切换后"))
    expect(f.store.recentTasks().find(t => t.message === "切换后")?.threadId)
      .toBe(f.store.desktopWorkGroup(f.bot.id, target(second).id).threadId)
  })

  it("never falls back to the Bot main thread when the linked group is revoked", async () => {
    const f = fixture()
    const group = await f.binding(), dm = await f.binding("dm")
    const id = botImScopeId("realm", "owner", group.id)
    await expect(f.host.movePersonal(dm, { id, version: group.version + 1 })).rejects.toThrow()
    await f.host.movePersonal(dm, { id, version: group.version })
    await f.service.revoke(f.bot.id, group.id, group.version)
    expect(() => f.store.personalThread(botImScopeId("realm", "owner", dm.id), f.bot.id)).toThrow()
    f.host.send({ botId: f.bot.id, requestId: "still-private", message: "仅限本人" })
    await eventually(() => f.store.recentTasks()[0]?.state === "completed")
    expect(f.client.submitReply).not.toHaveBeenCalled()
  })

  it("preserves independent group chat without progress on upgrade without widening other groups", async () => {
    const f = fixture()
    const group = await f.binding(), other = await f.binding()
    const id = botImScopeId("realm", "owner", group.id)
    const second = botImScopeId("realm", "owner", other.id)
    f.host.setGroupPublicationMode(f.bot.id, id, "sync_conversation")
    f.service.stop()
    f.db.run(`DELETE FROM bot_work_commands WHERE command_id='migration:binding-sync-policy';
      INSERT OR REPLACE INTO bot_im_notifications VALUES ('appChat','group',0),('taskProgress','group',0)`)
    const restored = new BotStore(f.db)
    expect(restored.imGateway.publicationMode(id)).toBe("conversation_only")
    expect(restored.imGateway.publicationMode(second)).toBe("manual")
    restored.sendAppGroupConversation(f.bot.id, id, "retained-chat", "继续同步", "sync")
    expect(() => restored.sendAppGroupConversation(f.bot.id, second, "not-enabled", "不发群", "sync")).toThrow()
    restored.setGroupPublicationMode(f.bot.id, id, "key_updates")
    expect(new BotStore(f.db).imGateway.publicationMode(id)).toBe("key_updates")
  })

  it("mirrors only new Bot replies from the App main thread to the owner's DM", async () => {
    const f = fixture()
    f.host.send({ botId: f.bot.id, requestId: "before", message: "before binding" })
    await eventually(() => f.store.recentTasks()[0]?.state === "completed")
    const dm = await f.binding("dm"),
      group = await f.binding()
    f.host.send({ botId: f.bot.id, requestId: "after", message: "from App" })
    await eventually(() => f.client.submitReply.mock.calls.length === 1)
    expect(f.calls.map((t) => t.threadId)).toEqual([f.bot.threadId, f.bot.threadId])
    expect(f.client.submitReply.mock.calls[0][0].conversationKey).toBe(dm.conversationKey)
    expect(f.service.history(f.bot.id, dm.id).items.map((i) => i.text)).toEqual(["reply:from App"])
    expect(f.service.history(f.bot.id, group.id).items).toEqual([])
    expect(f.host.snapshot().personalIm).toEqual([{ botId: f.bot.id, connected: true,
      bindingId: dm.id, bindingVersion: dm.version, publicationMode: "sync_conversation" }])
    expect(f.errors).toEqual([])
  })

  it.each(["manual", "key_updates", "sync_conversation", "conversation_only"] as const)(
    "uses the same admission for Bot replies and tool attachments from the App (%s)", async mode => {
      const dir = await mkdtemp(join(tmpdir(), "bot-personal-sync-"))
      cleanups.push(() => rm(dir, { recursive: true, force: true }))
      const filePath = join(dir, "report.md")
      await writeFile(filePath, "test")
      const { snapshotBotDeliveryFile } = await import("./file-copy")
      const file = { name: "report.md", filePath,
        ...await snapshotBotDeliveryFile(dir, filePath, new AbortController().signal) }
      const f = fixture(async (task, host) => {
        host.publishImFiles(task.id, "result", [file])
        return { state: "completed", result: "已准备", files: [file] }
      })
      const { routes, finished } = simulateFileDelivery(f.client)
      const dm = await f.binding("dm")
      await f.binding()
      // Retired DM preferences cannot silence either part of a new delivery.
      f.db.run("UPDATE bot_im_bindings SET publication_mode=? WHERE kind='dm'", [mode])
      const task = f.host.send({ botId: f.bot.id, requestId: "local-report", message: "生成文档" })
      await eventually(() => f.store.getTask(task.id).state === "completed")
      await eventually(() => finished.length === 1 && f.client.submitReply.mock.calls.length === 1)
      expect(f.host.imFileStatuses(f.bot.id, task.threadId, "result")).toHaveLength(1)
      expect(routes).toEqual([dm.conversationKey])
      expect(f.client.submitReply.mock.calls[0][0].message.content).toBe("已准备")
      await f.service.receive(f.event(dm, "direct-report", "本人交办"))
      await eventually(() => finished.length === 2)
      expect(routes.every(route => route === dm.conversationKey)).toBe(true)
      expect(f.errors).toEqual([])
    }
  )

  it("does not send a pending App reply to a DM moved to another conversation", async () => {
    const f = fixture()
    const dm = await f.binding("dm")
    const group = await f.binding()
    const task = f.store.enqueue({ botId: f.bot.id, requestId: "original", message: "主对话" })
    f.store.transition(task.id, "running")
    await f.host.movePersonal(dm, { id: botImScopeId("realm", "owner", group.id), version: group.version })
    f.store.settle(task.id, "completed", null, "主对话回复")
    expect(f.service.history(f.bot.id, dm.id).items).toEqual([])
    expect(f.service.history(f.bot.id, group.id).items).toEqual([])
  })

  it("rechecks the DM destination after a Bot reply waits for the delivery lane", async () => {
    const f = fixture()
    const dm = await f.binding("dm")
    const group = await f.binding()
    const order = new ImDeliveryOrder(() => null)
    Object.assign(f.client, { deliveryOrder: order })
    const release = await order.acquire(dm.conversationKey!, "card", nextImDeliveryOrder())
    const history = () => f.service.history(f.bot.id, dm.id).items
    try {
      f.host.send({ botId: f.bot.id, requestId: "queued-dm", message: "生成摘要" })
      await eventually(() => history().some(item => item.state === "sending"))
      await f.host.movePersonal(dm, { id: botImScopeId("realm", "owner", group.id), version: group.version })
    } finally {
      release()
    }
    await eventually(() => history().length === 0)
    expect(f.client.submitReply).not.toHaveBeenCalled()
  })

  it("keeps App Bot failures in the owner's DM even with an active group binding", async () => {
    const failureText = "模型请求失败"
    const f = fixture(async () => ({ state: "failed", error: failureText }))
    const group = await f.binding()
    const before = f.host.send({ botId: f.bot.id, requestId: "before-dm", message: "Private request" })
    await eventually(() => f.store.getTask(before.id).state === "failed")
    expect(f.client.submitReply).not.toHaveBeenCalled()

    const dm = await f.binding("dm")
    f.host.send({ botId: f.bot.id, requestId: "after-dm", message: "Another private request" })
    await eventually(() => f.client.submitReply.mock.calls.length === 1)
    expect(f.client.submitReply.mock.calls[0][0]).toMatchObject({
      conversationKey: dm.conversationKey,
      message: { content: expect.stringContaining(`错误原因：${failureText}`) }
    })
    expect(f.service.history(f.bot.id, group.id).items).toEqual([])
    expect(f.errors).toEqual([])
  })

  it("delivers a sanitized terminal error only to the originating group", async () => {
    const f = fixture(undefined, undefined, () => false)
    const group = await f.binding("group")
    const other = await f.binding("group")
    const dm = await f.binding("dm")
    await f.service.receive(f.event(group, "group-provider-error"))
    const task = f.store.recentTasks().find((item) => item.origin.kind === "mock")!
    f.store.transition(task.id, "running")
    f.store.settle(task.id, "failed", "raw SDK error", "unfinished draft", undefined, false, {
      outcome: "error",
      code: "provider_error",
      error: Object.assign(new Error("raw SDK error"), { status: 504 }),
      errorDetail: {
        status: 504,
        statusLabel: "访问超时",
        reason: "模型请求超时，api_key=test-only-secret\n    at private-stack"
      }
    })

    await eventually(() => f.client.submitReply.mock.calls.length === 1)
    const reply = f.client.submitReply.mock.calls[0][0]
    expect(reply.conversationKey).toBe(group.conversationKey)
    expect(reply.message.content).toContain("本轮处理失败（504 访问超时）")
    expect(reply.message.content).toContain("错误原因：模型请求超时")
    expect(reply.message.content).not.toMatch(/test-only-secret|private-stack|raw SDK error|unfinished draft/)
    expect(f.service.history(f.bot.id, other.id).items).toEqual([])
    expect(f.service.history(f.bot.id, dm.id).items).toEqual([])
    expect(f.errors).toEqual([])
  })

  it.each((["direct", "nested", "workflow"] as const).flatMap(mode =>
    (["completed", "restart"] as const).map(ending => ({ mode, ending }))
  ))("keeps $mode retained internal results out of the executing Bot's personal IM ($ending)", async ({ mode, ending }) => {
    const { snapshotBotDeliveryFile } = await import("./file-copy")
    const { realpath } = await import("node:fs/promises")
    const directory = await realpath(await mkdtemp(join(tmpdir(), "bot-private-im-")))
    const f = fixture(undefined, undefined, () => false)
    try {
      await f.binding("dm")
      const localBinding = f.store.im.bindings(f.bot.id).items.find(binding => binding.kind === "dm")!
      f.service.stop()
      const caller = f.store.create({ name: "Caller", instructions: "", color: "#123456", modelRef: null })
      const root = f.store.enqueue({ botId: caller.id, requestId: "root", message: "Prepare private review" })
      f.store.transition(root.id, "running")
      const parent = f.store.delegate(root.id, f.bot.id, "Review privately", "review")
      f.store.transition(parent.id, "running")
      let current = parent
      if (mode === "nested") {
        const helper = f.store.create({ name: "Helper", instructions: "", color: "#123456", modelRef: null })
        const nested = f.store.delegate(parent.id, helper.id, "Check", "nested")
        f.store.settle(parent.id, "completed", null, "Waiting")
        f.store.transition(nested.id, "running")
        f.store.settle(nested.id, "completed", null, "Checked")
        f.store.flushReplies()
        current = f.store.recentTasks().find(t => t.requestId === `reply-${nested.id}`)!
        f.store.transition(current.id, "running")
      } else if (mode === "workflow") {
        const run = { threadId: parent.threadId, workspacePath: directory, runId: "private-workflow", startedAt: "2026-11-09T00:00:00Z" }
        f.store.acceptWorkflow(parent.id, run)
        f.store.settle(parent.id, "completed", null, "Waiting")
        current = f.host.enqueueNotification(f.bot.id, run.threadId, "workflow", run.runId, "Summary", undefined, run.startedAt)!
        f.store.transition(current.id, "running")
      }
      const path = join(directory, "private-review.md")
      await writeFile(path, "Private findings for the caller")
      const file = { filePath: path, name: "private-review.md", ...(await snapshotBotDeliveryFile(directory, path, new AbortController().signal)) }
      if (ending === "restart") f.store.recover()
      else f.store.settle(current.id, "completed", null, "Private review complete", [file])
      expect(f.store.im.history(f.bot.id, localBinding.id).items).toEqual([])
      expect(f.db.exec("SELECT source_task_id FROM bot_im_outbox")[0]?.values ?? []).toEqual([])
      // Normal user-facing replies and their attachments still use the existing mirror.
      const visible = f.store.enqueue({ botId: f.bot.id, requestId: "visible", message: "Deliver my report" })
      f.store.transition(visible.id, "running")
      f.store.settle(visible.id, "completed", null, "Your report", [file])
      expect(f.db.exec("SELECT source_task_id,text FROM bot_im_outbox ORDER BY queue_seq")[0].values).toEqual([
        [visible.id, "Your report"]
      ])
      expect(f.store.im.history(f.bot.id, localBinding.id).items).toHaveLength(1)
      expect(f.errors).toEqual([])
    } finally { await rm(directory, { recursive: true, force: true }) }
  })

  it("uses the prepared owner IM work input in the shared desktop result", async () => {
    let workId = ""
    const f = fixture(async (task, host) => {
      if (task.origin.kind === "work_result") return { state: "completed", result: "Reported" }
      if (task.workId) {
        host.recordPreparedInput(task.id, task.id, "Approved owner input")
        return { state: "completed", result: "Verified result" }
      }
      const source = { taskId: task.id, callId: task.id, key: task.id }
      if (task.message === "create") {
        workId = (await host.createWork({ botId: task.botId, operationId: task.id,
          title: "REMOVED OWNER INPUT", goal: "REMOVED OWNER INPUT" }, source)).work.id
      } else {
        host.sendWork(source, workId, "REMOVED FOLLOWUP")
      }
      return { state: "completed", result: "Accepted" }
    })
    const dm = await f.binding("dm")
    await f.service.receive(f.event(dm, "create", "create"))
    await eventually(() => f.calls.length === 3 && f.store.recentTasks().every(t => t.state === "completed"))
    await f.service.receive(f.event(dm, "follow-up", "revise"))
    await eventually(() => f.calls.length === 6 && f.store.recentTasks().every(t => t.state === "completed"))
    const receipts = f.calls.filter(t => t.origin.kind === "work_result")
    expect(receipts).toHaveLength(2)
    for (const receipt of receipts) {
      expect(JSON.parse(receipt.message)).toMatchObject({ title: "原任务",
        requestContext: { messages: [{ text: "Approved owner input", truncated: false }] } })
      expect(JSON.stringify(receipt)).not.toContain("REMOVED")
    }
    expect(f.host.getWork(f.bot.id, workId)).toMatchObject({ title: "REMOVED OWNER INPUT", audienceKey: "desktop" })
    expect(f.errors).toEqual([])
  })

  it("本人私聊接收 App 和私聊交办的任务结果，群成员交办仍在原群回复", async () => {
    let workId = ""
    const f = fixture(async (task, host) => {
      if (task.origin.kind === "work_result")
        return { state: "completed", result: `report:${JSON.parse(task.message).result}` }
      if (task.workId) return { state: "completed", result: `notice:${task.message}` }
      const source = { taskId: task.id, callId: task.id, key: task.id }
      if (task.message === "create") {
        workId = (
          await host.createWork(
            { botId: task.botId, operationId: task.id, title: "通知", goal: "Sunday" },
            source
          )
        ).work.id
      } else if (task.message === "revise") {
        expect(host.workTargets(task.id).items.map((w) => w.id)).toContain(workId)
        host.sendWork(source, workId, task.mockSource ? "from DM" : "from App")
      } else if (task.message === "group") {
        expect(host.workTargets(task.id).items.map((w) => w.id)).not.toContain(workId)
        expect(() => host.sendWork(source, workId, "group edit")).toThrow()
      } else if (task.message === "complete") {
        await host.changeWorkFromTool(
          source,
          workId,
          host.getWork(task.botId, workId).version,
          "complete"
        )
      }
      return { state: "completed", result: `handled:${task.message}` }
    })
    const dm = await f.binding("dm"),
      group = await f.binding()
    await f.service.receive(f.event(dm, "create", "create"))
    await eventually(
      () => f.calls.length === 3 && f.store.recentTasks().every((t) => t.state === "completed")
    )
    const work = f.host.getWork(f.bot.id, workId)
    expect(work).toMatchObject({
      audienceKey: "desktop",
      parentThreadId: f.bot.threadId,
      state: "active"
    })
    expect(work.source).toBeUndefined()
    f.host.send({ botId: f.bot.id, requestId: "desktop-edit", message: "revise" })
    await eventually(
      () => f.calls.length === 6 && f.store.recentTasks().every((t) => t.state === "completed")
    )
    await f.service.receive(f.event(dm, "dm-edit", "revise"))
    await eventually(
      () => f.calls.length === 9 && f.store.recentTasks().every((t) => t.state === "completed")
    )
    await f.service.receive(f.event(group, "group", "group"))
    await f.service.receive(f.event(dm, "complete", "complete"))
    await eventually(() => f.host.getWork(f.bot.id, workId).state === "completed")
    const runs = f.calls.filter((t) => t.workId)
    expect(runs.map((t) => t.workId)).toEqual([workId, workId, workId])
    expect(runs.map((t) => t.threadId)).toEqual([work.threadId, work.threadId, work.threadId])
    expect(runs.map((t) => Boolean(t.mockSource?.personal))).toEqual([true, false, true])
    expect(runs.map(t => botTraceForTask(t).botChannel)).toEqual(["zhaohu_private", "app_private", "zhaohu_private"])
    expect(f.calls.filter(t => t.origin.kind === "work_result").map(t => botTraceForTask(t).botParentTaskId)).toEqual(runs.map(t => t.id))
    expect(f.calls.filter((t) => t.origin.kind === "work_result")).toHaveLength(3)
    const replies = f.service.history(f.bot.id, dm.id).items.filter((i) => i.kind === "bot")
    expect(replies.filter((i) => i.text.startsWith("notice:"))).toHaveLength(0)
    const reports = replies.filter((i) => i.text.startsWith("report:"))
    expect(reports).toHaveLength(3)
    expect(reports.some((i) => i.text.includes("from DM"))).toBe(true)
    expect(reports.some((i) => i.text.includes("from App"))).toBe(true)
    expect(replies.every((i) => i.text !== "handled:group")).toBe(true)
    expect(f.errors).toEqual([])
  })

  it.each([false, true])("observes the owner's IM continuation even with a retired desktop review (%s)", async (retire) => {
    let workId = "", originalId = "", callbackId = ""
    const f = fixture(async (task, host) => {
      if (retire && task.requestId === `work-start-${workId}`) {
        originalId = task.id
        host.recordPreparedInput(task.id, task.id, task.message)
        expect(host.armWorkResultReview(task.id, "incarnation")).toBe(true)
        host.commandLifecycle(task.id).accepted({
          id: "old-generator", threadId: task.threadId, command: "generate", cwd: "/reports",
          startedAt: Date.now(), notifyOnComplete: true
        })
        return { state: "completed", result: "Waiting for the old generator" }
      }
      if (retire && task.workId && task.mockSource?.personal) {
        host.recordPreparedInput(task.id, task.id, task.message)
        expect(host.armWorkResultReview(task.id, "incarnation")).toBe(false)
      }
      if (retire && task.origin.kind === "notification" && task.origin.notificationKind === "command") {
        callbackId = task.id
        return { state: "failed", error: "Old generator failed" }
      }
      if (task.workId || task.origin.kind === "work_result")
        return { state: "completed", result: task.message }
      const source = { taskId: task.id, callId: task.id, key: task.id }
      if (task.message === "create") {
        if (retire) host.recordPreparedInput(task.id, task.id, task.message)
        workId = (await host.createWork({
          botId: task.botId, operationId: task.id, title: "Report", goal: "Initial report"
        }, source)).work.id
      } else if (task.message === "observe") {
        f.store.saveSchedule(f.bot.id, {
          name: "Watch report", message: "Notify on new results", frequency: "interval", intervalMinutes: 10, enabled: true
        }, "2030-01-01T00:10:00Z", undefined, undefined, undefined,
          { input: { workId, mode: "new_result" }, source })
      } else if (task.message === "revise") {
        host.sendWork(source, workId, "Revise the report from personal IM")
      }
      return { state: "completed", result: "accepted" }
    })
    const dm = await f.binding("dm")
    f.host.send({ botId: f.bot.id, requestId: "desktop-create", message: "create" })
    await eventually(() => f.calls.length === (retire ? 2 : 3) &&
      f.store.recentTasks().every(task => task.state === "completed"))
    f.host.send({ botId: f.bot.id, requestId: "desktop-observe", message: "observe" })
    await eventually(() => f.calls.length === (retire ? 3 : 4) &&
      f.store.recentTasks().every(task => task.state === "completed"))
    const schedule = f.store.schedules()[0]
    const initial = f.calls.find(task => task.workId === workId)!
    expect(schedule.workMonitor?.lastSuccessful?.result?.taskId).toBe(retire ? undefined : initial.id)

    await f.service.receive(f.event(dm, "dm-edit", "revise"))
    await eventually(() => f.calls.length === (retire ? 6 : 7) &&
      f.store.recentTasks().every(task => task.state === "completed"))
    const revised = f.calls.find(task => task.workId === workId && task.mockSource?.personal)!
    expect(revised).toMatchObject({ threadId: initial.threadId, mockSource: { transport: "im", personal: true } })
    if (retire) {
      f.host.commandLifecycle(originalId).settled({
        id: "old-generator", threadId: initial.threadId, exitCode: 1, output: "Old generator failed",
        cancelled: false, truncated: false
      })
      await eventually(() => Boolean(callbackId) && f.store.getTask(callbackId).state === "failed")
    }
    f.store.fireSchedule(schedule, "2030-01-01T00:20:00Z")
    const observation = f.store.nextQueued([], true, true)!
    expect(f.store.settleScheduledWorkObservation(observation.id))
      .toMatchObject({ kind: "notify", snapshot: { result: { taskId: revised.id, state: "completed" } } })
    expect(f.errors).toEqual([])
  })

  it.each(["late peer", "late command", "unchanged", "attachment", "failed", "group"] as const)(
    "observes only current results of a personal IM routine (%s)",
    async (outcome) => {
      const late = outcome === "late peer" || outcome === "late command"
      const group = outcome === "group"
      const failed = late || outcome === "failed"
      const ready = { kind: "ready" as const, summary: "The updated report has been verified" }
      const scheduleInput = {
        name: "Watch report", message: "Check the existing report", frequency: "interval" as const,
        intervalMinutes: 10, enabled: true
      }
      const files = outcome === "attachment"
        ? [{ name: "report.md", filePath: "/reports/report.md", attachmentPath: "/retained/report.md", size: 8 }]
        : undefined
      let workId = "", reviewedId = "", launcher: BotTask | undefined, returned: BotTask | undefined
      let releasePeer: (() => void) | undefined
      const f = fixture(async (task, host, signal) => {
        const { origin } = task
        const source = { taskId: task.id, callId: task.id, key: task.id }
        if (origin.kind === "mock" && task.message === "create") {
          workId = (await host.createWork({
            botId: task.botId, operationId: "report", title: "Report", goal: "Prepare the report"
          }, source)).work.id
        } else if (origin.kind === "work" && task.mockSource) {
          f.store.saveSchedule(task.botId, scheduleInput, "2030-01-01T00:10:00Z", undefined, task.id)
        } else if (origin.kind === "schedule") {
          host.delegate(task.id, peer.id, "Check the report that this routine started with", "check-report")
          return { state: "completed", result: BOT_ROUTINE_SILENT }
        } else if (origin.kind === "bot" && origin.expectsReply) {
          if (late) await new Promise<void>((resolve) => {
            releasePeer = resolve
            if (signal.aborted) resolve()
            else signal.addEventListener("abort", () => resolve(), { once: true })
          })
          return { state: "completed", result: "The report needs a checksum check" }
        } else if (origin.kind === "bot" && task.workId === workId) {
          if (outcome === "late peer") {
            returned = task
            return { state: "failed", error: "The previous report did not pass verification" }
          }
          launcher = task
          host.commandLifecycle(task.id).accepted({
            id: "verify-checksum", threadId: task.threadId, command: "verify-checksum", cwd: "/reports",
            startedAt: Date.now(), notifyOnComplete: true
          })
        } else if (origin.kind === "notification" && origin.notificationKind === "command") {
          returned = task
          return failed
            ? { state: "failed", error: "Checksum verification failed" }
            : { state: "completed", result: BOT_ROUTINE_SILENT, files }
        } else if (origin.kind === "user" && task.message === "revise") {
          host.recordPreparedInput(task.id, task.id, task.message)
          host.sendWork(source, workId, "Verify the updated report")
        } else if (origin.kind === "work" && task.workId === workId) {
          host.recordPreparedInput(task.id, task.id, task.message)
          expect(host.armWorkResultReview(task.id, "incarnation")).toBe(true)
          reviewedId = task.id
          return { state: "completed", result: ready.summary }
        } else if (origin.kind === "work_result" && origin.review?.phase === "review") {
          expect(host.commitWorkResultReview(task.id, { ...ready, evidenceIds: [] }, []).state).toBe("publish")
        } else if (origin.kind === "work_result" && origin.review?.phase === "publish") {
          expect(host.acknowledgeWorkResultPublication(task.id)).toBe(true)
        } else if (origin.kind === "user" && task.message === "observe") {
          const watch = () => f.store.saveSchedule(task.botId, scheduleInput, "2030-01-01T00:10:00Z", undefined, undefined, undefined,
            { input: { workId, mode: "new_result" }, source })
          if (group) expect(watch).toThrow("原任务不属于当前会话")
          else watch()
        }
        return { state: "completed", result: "Handled" }
      }, undefined, undefined, undefined, undefined, Number.POSITIVE_INFINITY)
      const peer = f.store.create({ name: "Reviewer", instructions: "", color: "#345678", modelRef: null })
      const binding = await f.binding(group ? "group" : "dm")
      await f.service.receive(f.event(binding, "create-report", "create"))
      await eventually(() => Boolean(workId) && f.store.schedules().some(schedule => schedule.workId === workId))
      const routine = f.store.schedules().find(schedule => schedule.workId === workId)!
      const trigger = () => {
        f.store.fireSchedule(routine, "2030-01-01T00:20:00Z")
        f.host.resume()
      }
      if (late || group) trigger()
      if (late) await eventually(() => Boolean(releasePeer))
      if (!group) {
        f.host.send({ botId: f.bot.id, requestId: "desktop-revise", message: "revise" })
        await eventually(() => f.store.getWork(f.bot.id, workId).resultConclusion?.kind === "ready")
      }
      const observer = f.host.send({ botId: f.bot.id, requestId: "desktop-observe", message: "observe" })
      await eventually(() => f.store.getTask(observer.id).state === "completed")
      const monitor = f.store.schedules().find(schedule => schedule.workMonitor)
      const baseline = { taskId: reviewedId, state: "completed", review: "ready" }
      if (!group) expect(monitor?.workMonitor?.lastSuccessful?.result).toEqual(baseline)
      if (late) releasePeer!()
      else if (!group) trigger()
      if (outcome !== "late peer") {
        await eventually(() => Boolean(launcher) && f.store.getTask(launcher!.id).state === "completed")
        f.host.commandLifecycle(launcher!.id).settled({
          id: "verify-checksum", threadId: launcher!.threadId, exitCode: failed ? 1 : 0,
          output: failed ? "Checksum mismatch" : "Checksum OK", cancelled: false, truncated: false
        })
      }
      await eventually(() => Boolean(returned) && f.store.getTask(returned!.id).state === (failed ? "failed" : "completed"))
      const callback = f.store.getTask(returned!.id)
      expect(callback).toMatchObject({ workId, threadId: f.store.getWork(f.bot.id, workId).threadId })
      expect(callback.mockSource?.transport).toBe("im")
      expect(Boolean(callback.mockSource?.personal)).toBe(!group)
      if (group) {
        expect(callback.mockSource?.audienceKey).not.toBe("desktop")
        expect(monitor).toBeUndefined()
        expect(callback.origin).not.toHaveProperty("observationRequestOrdinal")
        expect(callback.origin).not.toHaveProperty("workResultSilent")
      } else {
        const quiet = late || outcome === "unchanged"
        expect.soft(f.store.getWork(f.bot.id, workId).resultConclusion).toEqual(quiet ? ready : undefined)
        expect.soft(f.store.getWork(f.bot.id, workId).executionState).toBe(!quiet && failed ? "failed" : "completed")
        expect.soft(f.store.listWorks(f.bot.id).items.find(work => work.id === workId)?.executionState)
          .toBe(!quiet && failed ? "failed" : "completed")
        f.store.fireSchedule(monitor!, "2030-01-01T00:20:00Z", true)
        const savedMonitor = f.store.schedules().find(schedule => schedule.id === monitor!.id)
        expect.soft(savedMonitor?.workMonitor?.lastSuccessful?.result).toEqual(quiet ? baseline : {
          taskId: callback.id, state: failed ? "failed" : "completed", ...(failed ? { commandOutcome: "failed" } : {})
        })
        expect.soft(f.store.pendingScheduledWorkPublications()).toHaveLength(quiet ? 0 : 1)
        if (files) expect(f.store.pendingScheduledWorkPublications()[0]?.text).toContain("最近一次执行结果为已完成")
        if (failed && !late) expect(f.store.pendingScheduledWorkPublications()[0]?.text).toContain("后台命令执行失败")
      }
      expect(f.errors).toEqual([])
    }
  )

  it.each(["failed", "outcome_unknown", "withdrawn"] as const)(
    "observes a nested command after an authenticated IM continuation's sibling is %s",
    async (outcome) => {
      let workId = ""
      const f = fixture(async (task, host) => {
        const accept = (id: string) => host.commandLifecycle(task.id).accepted({
          id, threadId: task.threadId, command: id, cwd: "/reports",
          startedAt: Date.now(), notifyOnComplete: true
        })
        if (task.workId && task.origin.kind === "work" && task.mockSource?.personal) {
          host.recordPreparedInput(task.id, task.id, task.message)
          expect(host.armWorkResultReview(task.id, "incarnation")).toBe(false)
          if (task.message === "Run the independent report") accept("independent")
          else {
            accept("first-check")
            accept("second-check")
          }
        } else if (task.origin.kind === "notification" && task.origin.notificationKind === "command" &&
            task.origin.key === "first-check") {
          expect(host.commandUserRequest(task.id)).toBeNull()
          accept("verify-first-check")
        } else if (!task.workId && task.origin.kind !== "work_result") {
          const source = { taskId: task.id, callId: task.id, key: task.id }
          if (task.message === "observe") {
            f.store.saveSchedule(f.bot.id, {
              name: "Watch report", message: "Notify on new results", frequency: "interval", intervalMinutes: 10, enabled: true
            }, "2030-01-01T00:10:00Z", undefined, undefined, undefined, { input: { workId, mode: "report" }, source })
          } else {
            host.sendWork(source, workId, task.message === "independent"
              ? "Run the independent report" : "Perform two independent checks, then verify the first result")
          }
        }
        return { state: "completed", result: "Reported this turn's outcome" }
      })
      const dm = await f.binding("dm")
      const initial = await f.host.createWork({
        botId: f.bot.id, operationId: "create", title: "Report", goal: "Create report"
      })
      workId = initial.work.id
      await eventually(() => f.store.getTask(initial.task.id).state === "completed")
      const observer = f.host.send({ botId: f.bot.id, requestId: "desktop-observe", message: "observe" })
      await eventually(() => f.store.getTask(observer.id).state === "completed")
      await f.service.receive(f.event(dm, "dm-revise", "revise"))
      const workRuns = () => f.calls.filter(task => task.workId === workId && task.origin.kind === "work")
      await eventually(() => workRuns().length === 1 && f.store.getTask(workRuns()[0].id).state === "completed")
      const [launcher] = workRuns()
      const threadId = launcher.threadId
      const callback = (id: string) => f.calls.find(task =>
        task.origin.kind === "notification" && task.origin.notificationKind === "command" && task.origin.key === id)
      const settle = async (id: string, exitCode: number, ownerId = launcher.id) => {
        f.host.commandLifecycle(ownerId).settled({
          id, threadId, exitCode, output: "Command result", cancelled: false, truncated: false
        })
        await eventually(() => Boolean(callback(id)) && f.store.getTask(callback(id)!.id).state === "completed")
        return callback(id)!
      }
      const first = await settle("first-check", 0)
      expect(f.db.exec("SELECT source_task_id FROM bot_commands WHERE id='verify-first-check'")[0].values)
        .toEqual([[first.id]])

      if (outcome === "failed") await settle("second-check", 2)
      else {
        f.store.settleCommand({ id: "second-check", threadId, exitCode: null, output: "",
          cancelled: outcome === "withdrawn", truncated: false }, outcome === "outcome_unknown")
        f.host.resume()
        if (outcome === "outcome_unknown")
          await eventually(() => Boolean(callback("second-check")) &&
            f.store.getTask(callback("second-check")!.id).state === "completed")
      }

      // Age the earlier receipts out while the nested command is still live.
      // Silent commands in another thread exercise normal retention without
      // adding unrelated notification turns.
      const other = f.store.create({ name: "Other", instructions: "", color: "#123456", modelRef: null })
      const filler = f.store.enqueue({ botId: other.id, requestId: "retention", message: "Other activity" })
      f.store.transition(filler.id, "running")
      for (let index = 0; index < 201; index++) {
        const id = `retention-${index}`
        f.store.acceptCommand(filler.id, { id, threadId: filler.threadId, command: "check", cwd: "/other",
          startedAt: Date.now(), notifyOnComplete: false })
        f.store.settleCommand({ id, threadId: filler.threadId, exitCode: 0, output: "", cancelled: false, truncated: false })
      }
      f.store.settle(filler.id, "completed", null)
      expect(f.db.exec("SELECT id FROM bot_commands WHERE id IN ('first-check','second-check')")[0].values)
        .toEqual([])

      const observeResult = () => {
        const [schedule] = f.store.schedules()
        f.store.fireSchedule(schedule, "2030-01-01T00:20:00Z", true)
        const [notice] = f.store.pendingScheduledWorkPublications()
        f.store.acknowledgeScheduledWorkPublication(notice.taskId)
        return { text: notice.text, result: f.store.schedules()[0].workMonitor?.lastSuccessful?.result }
      }
      const final = await settle("verify-first-check", 0, first.id)
      const observed = observeResult()
      if (outcome === "withdrawn") expect(observed.result).toEqual({ taskId: initial.task.id, state: "completed" })
      else {
        expect(observed.result).toEqual({ taskId: final.id, state: "completed", commandOutcome: outcome })
        expect(observed.text).toContain(outcome === "failed" ? "后台命令执行失败" : "后台命令结果待确认")
      }

      await f.service.receive(f.event(dm, "dm-independent", "independent"))
      await eventually(() => workRuns().length === 2 && f.store.getTask(workRuns()[1].id).state === "completed")
      const independent = await settle("independent", 0, workRuns()[1].id)
      expect(observeResult().result).toEqual({ taskId: independent.id, state: "completed" })
      expect(f.errors).toEqual([])
    }
  )

  it.each([true, false])("lets an authenticated same-work IM correction reach preparation before a queued desktop repair (accepted=%s)", async accepted => {
    let available = true
    let workId = "", repairId = "", correctionId = ""
    const f = fixture(async (task, host, signal) => {
      if (task.requestId === `work-start-${workId}`) {
        host.recordPreparedInput(task.id, task.id, task.message)
        expect(host.armWorkResultReview(task.id, "incarnation")).toBe(true)
        return { state: "completed", result: "CSV ready" }
      }
      if (task.origin.kind === "work_result" && task.origin.review?.phase === "review") {
        if (repairId) {
          host.commitWorkResultReview(task.id, { kind: "ready", summary: "Reviewed", evidenceIds: [] }, [])
          return { state: "completed" }
        }
        const result = host.commitWorkResultReview(task.id, {
          kind: "repair", gap: "CSV upload pending", instruction: "Upload the CSV", evidenceIds: []
        }, [])
        if (result.state !== "repair") throw new Error("Expected a queued repair")
        repairId = result.task.id
        available = false
      } else if (task.mockSource && !task.workId) {
        const tool = createBotWorkTools(task, () => host, signal).find(tool => tool.name === "bot_work_send")!
        const response = await tool.invoke({
          type: "tool_call", name: tool.name, id: "im-revision",
          args: { workId, requestKey: "im-revision", message: task.message }
        })
        expect(response.status).not.toBe("error")
        correctionId = JSON.parse(response.content).receipt.id
      } else if (task.workId === workId && task.mockSource) {
        expect(task.mockSource).toMatchObject({ transport: "im", personal: true })
        host.beginInputPreparation(task.id, task.id)
        expect(host.armWorkResultReview(task.id, "incarnation")).toBe(false)
        if (!accepted) return { state: "failed", error: "Input rejected" }
        host.recordPreparedInput(task.id, task.id, task.message)
        expect(host.armWorkResultReview(task.id, "incarnation")).toBe(false)
        return { state: "completed", result: "CSV kept local" }
      }
      return { state: "completed" }
    }, undefined, () => available)
    const dm = await f.binding("dm")
    workId = (await f.host.createWork({
      botId: f.bot.id, operationId: "desktop-original", title: "CSV", goal: "Generate and upload the CSV"
    })).work.id
    await eventually(() => Boolean(repairId))
    expect(f.store.getTask(repairId).state).toBe("queued")
    await f.service.receive(f.event(dm, "im-correction", "Do not upload the CSV. Keep it local."))
    available = true
    f.host.resume()
    await eventually(() => Boolean(correctionId) && ["completed", "failed"].includes(f.store.getTask(correctionId).state))
    expect(f.store.getTask(correctionId)).toMatchObject({ state: accepted ? "completed" : "failed" })
    await eventually(() => ["cancelled", "completed", "failed"].includes(f.store.getTask(repairId).state))
    expect(f.store.getTask(repairId)).toMatchObject({ state: accepted ? "cancelled" : "completed" })
    const correctionIndex = f.calls.findIndex(task => task.id === correctionId)
    expect(correctionIndex).toBeGreaterThan(-1)
    if (!accepted) expect(f.calls.findIndex(task => task.id === repairId)).toBeGreaterThan(correctionIndex)
    expect(f.calls.some(task => task.id === repairId)).toBe(!accepted)
    if (accepted) {
      expect(f.store.workResultReviewActiveForExecution(correctionId)).toBe(false)
      expect(f.calls.filter(task => task.origin.kind === "work_result" && task.origin.review?.phase === "review")).toHaveLength(1)
    }
    expect(f.errors).toEqual([])
  })

  it("queues DM and App turns on the same thread without steering across capability boundaries", async () => {
    let finish: (() => void) | undefined
    const f = fixture(async (task) => {
      if (task.message === "App first")
        await new Promise<void>((resolve) => {
          finish = resolve
        })
      return { state: "completed", result: "Done" }
    })
    const dm = await f.binding("dm")
    f.host.send({ botId: f.bot.id, requestId: "first", message: "App first" })
    await eventually(() => f.calls.length === 1)
    await f.service.receive(f.event(dm, "second", "DM second"))
    const remote = f.store.recentTasks().find((t) => t.mockSource)!
    expect(remote).toMatchObject({ state: "queued", threadId: f.bot.threadId })
    expect(canSteerBotTask(f.calls[0], remote)).toBe(false)
    expect(canSteerBotTask(remote, { ...f.calls[0], origin: { kind: "user" } })).toBe(false)
    finish!()
    await eventually(
      () => f.calls.length === 2 && f.store.recentTasks().every((t) => t.state === "completed")
    )
    expect(f.errors).toEqual([])
  })

  it("keeps an offline App reply durable and blocks it if the binding is revoked", async () => {
    const f = fixture(),
      dm = await f.binding("dm")
    f.service.disconnected()
    f.host.send({ botId: f.bot.id, requestId: "offline", message: "offline" })
    await eventually(() => f.store.recentTasks()[0]?.state === "completed")
    expect(f.host.snapshot().personalIm).toEqual([{ botId: f.bot.id, connected: false,
      bindingId: dm.id, bindingVersion: dm.version, publicationMode: "sync_conversation" }])
    expect(f.service.history(f.bot.id, dm.id).items[0]).toMatchObject({
      text: "reply:offline",
      state: "pending"
    })
    expect(f.store.im.beginDelivery()).toBeNull()
    await f.service.revoke(f.bot.id, dm.id, dm.version)
    expect(f.service.history(f.bot.id, dm.id).items[0].state).toBe("blocked")
    expect(f.host.snapshot().personalIm).toEqual([])
    expect(f.client.submitReply).not.toHaveBeenCalled()
    expect(f.errors).toEqual([])
  })

  it("does not push an in-flight App reply to a newly bound destination", async () => {
    const f = fixture(),
      task = f.store.enqueue({ botId: f.bot.id, requestId: "old", message: "old request" })
    f.db.run("UPDATE bot_tasks SET created_at=1 WHERE id=?", [task.id])
    f.store.transition(task.id, "running")
    const dm = await f.binding("dm")
    f.store.settle(task.id, "completed", null, "old reply")
    expect(f.service.history(f.bot.id, dm.id).items).toEqual([])
  })

  it("notifies the owner once when a desktop main turn is interrupted by restart", async () => {
    const f = fixture(),
      dm = await f.binding("dm")
    f.service.disconnected()
    const task = f.store.enqueue({
      botId: f.bot.id,
      requestId: "restart-main",
      message: "App work"
    })
    f.store.transition(task.id, "running")
    const reopened = new BotStore(f.db)
    reopened.recover()
    const replies = reopened.im.history(f.bot.id, botImScopeId("realm", "owner", dm.id)).items
    expect(replies).toHaveLength(1)
    const reply = replies.find(item => item.kind === "bot")
    expect(reply?.state).toBe("pending")
    expect(reply?.text).toContain("应用已重启")
    reopened.recover()
    expect(reopened.im.history(f.bot.id, botImScopeId("realm", "owner", dm.id)).items).toHaveLength(1)
    expect(f.calls).toHaveLength(0)
  })

  it.each(["dm", "group"] as const)(
    "settles an admitted queued %s turn after restart without reacquiring its old permit",
    async (kind) => {
      const f = fixture(undefined, undefined, () => false)
      const binding = await f.binding(kind)
      await f.service.receive(f.event(binding, "busy", "IM first"))
      const busy = f.store.getTask(
        f.store.imGateway.event(botImScopeId("realm", "owner", "busy"))!.taskId!
      )
      f.store.transition(busy.id, "running")
      const input = f.event(binding, "restart-queued", "IM second")
      await f.service.receive(input)
      const eventId = botImScopeId("realm", "owner", input.event.eventId),
        taskId = f.store.imGateway.event(eventId)!.taskId!,
        task = f.store.getTask(taskId)
      expect(task.state).toBe("queued")
      expect(task.threadId === f.bot.threadId).toBe(kind === "dm")
      expect(f.store.nextQueued([])).toBeNull()
      expect(f.calls).toHaveLength(0)
      // Rebuild before graceful shutdown: a process crash does not run service.stop(),
      // which intentionally cancels live permits instead of leaving a restart queue.
      const reopened = new BotStore(f.db)
      f.service.stop()
      await f.host.stop()
      reopened.recover()
      reopened.im.setOnline(f.bot.id, task.mockSource!.bindingId, true)
      while (reopened.im.recoverInterruptedBatch()) {}
      expect(reopened.imGateway.event(eventId)).toMatchObject({ state: "unknown", expiresAt: 0 })
      expect(reopened.getTask(taskId)).toMatchObject({ state: "interrupted" })
      expect(reopened.pendingTasksForThread(task.threadId)).toEqual([])
      expect(
        reopened.im
          .history(f.bot.id, task.mockSource!.bindingId)
          .items.filter(
            (item) =>
              item.kind === "bot" &&
              item.replyToMessageId === task.mockSource!.messageId &&
              item.text.includes("不会自动重复执行")
          )
      ).toHaveLength(1)
      const reply = reopened.im.beginDelivery()!
      expect(reply.sourceTaskId === taskId || reply.sourceTaskId === busy.id).toBe(true)
      const rows = f.db.exec("SELECT source_task_id FROM bot_im_outbox")[0].values
      expect(rows.filter(([id]) => id === taskId)).toHaveLength(1)
      reopened.recover()
      while (reopened.im.recoverInterruptedBatch()) {}
      expect(
        f.db
          .exec("SELECT source_task_id FROM bot_im_outbox")[0]
          .values.filter(([id]) => id === taskId)
      ).toHaveLength(1)
      expect(reopened.nextQueued([])).toBeNull()
      const acquire = vi.fn(() => null),
        host = new LocalBotHost(reopened, { onAvailable: () => () => {}, acquire }),
        service = new BotImChannelService(f.client, "realm", () => host)
      try {
        await service.receive({ ...input, event: { ...input.event, redelivered: true } })
        expect(f.client.sendAcknowledgement.mock.calls.at(-1)?.[0]).toMatchObject({
          type: "failed",
          eventId: input.event.eventId
        })
        expect(acquire).not.toHaveBeenCalled()
      } finally {
        service.stop()
        await host.stop()
      }
      expect(f.client.acquireBotPermit).toHaveBeenCalledTimes(2)
      expect(f.calls).toHaveLength(0)
      expect(f.errors).toEqual([])
    }
  )

  it.each(["dm", "group"] as const)(
    "records a queued %s work interruption once through its existing result channel",
    async (kind) => {
      const f = fixture(),
        binding = await f.binding(kind)
      // Keep the host idle while constructing the same admitted source and child a turn creates.
      f.service.stop()
      await f.host.stop()
      const input = f.event(binding, "restart-work", "Create work"),
        event = f.store.imGateway.receive("realm", "owner", input)
      f.store.im.setOnline(f.bot.id, event.bindingId, true)
      f.store.imGateway.settle(event.id, "active", undefined, Date.now() + 90000)
      const receipt = f.store.im.inject({
        simulation: true,
        bindingId: event.bindingId,
        eventId: event.id,
        messageId: botImScopeId("realm", "owner", input.event.platformMessageId),
        senderId: botImScopeId("realm", "owner", input.route.senderId),
        text: input.event.message.text,
        mentionsBotIds: [f.bot.id]
      })
      f.store.imGateway.settle(event.id, "active", receipt.taskId!)
      f.store.transition(receipt.taskId!, "running")
      const work = f.store.createWork(
        { botId: f.bot.id, operationId: "restart-work", title: "Synthetic", goal: "Finish work" },
        { taskId: receipt.taskId!, callId: "create", key: "create" }
      )
      f.store.settle(receipt.taskId!, "completed", null, "Work admitted")
      expect(work.task.state).toBe("queued")
      expect(f.store.nextQueued([])?.id).toBe(work.task.id)

      const reopened = new BotStore(f.db)
      reopened.recover()
      while (reopened.im.recoverInterruptedBatch()) {}
      expect(reopened.getTask(work.task.id).state).toBe("interrupted")
      expect(reopened.pendingTasksForThread(work.work.threadId)).toEqual([])
      if (kind === "dm") {
        const outbox = f.db.exec("SELECT task_id,message FROM bot_reply_outbox")[0].values
        expect(outbox).toHaveLength(1)
        expect(outbox[0][0]).toBe(work.task.id)
        expect(JSON.parse(String(outbox[0][1]))).toMatchObject({
          executionState: "interrupted",
          pendingExecution: false
        })
        reopened.flushReplies()
        const reports = reopened
          .recentTasks()
          .filter(
            (task) =>
              task.origin.kind === "work_result" && task.origin.executionTaskId === work.task.id
          )
        expect(reports).toHaveLength(1)
        reopened.recover()
        while (reopened.im.recoverInterruptedBatch()) {}
        reopened.flushReplies()
        expect(
          reopened
            .recentTasks()
            .filter(
              (task) =>
                task.origin.kind === "work_result" && task.origin.executionTaskId === work.task.id
            )
        ).toHaveLength(1)
        expect(
          f.db
            .exec("SELECT source_task_id FROM bot_im_outbox")[0]
            .values.filter(([id]) => id === work.task.id)
        ).toHaveLength(0)
      } else {
        expect(
          f.db
            .exec("SELECT source_task_id FROM bot_im_outbox")[0]
            .values.filter(([id]) => id === work.task.id)
        ).toHaveLength(1)
        reopened.recover()
        while (reopened.im.recoverInterruptedBatch()) {}
        expect(
          f.db
            .exec("SELECT source_task_id FROM bot_im_outbox")[0]
            .values.filter(([id]) => id === work.task.id)
        ).toHaveLength(1)
      }
      expect(f.calls).toHaveLength(0)
      expect(f.errors).toEqual([])
    }
  )

  it("preserves queued App, mock and separately authorized local IM work on restart", async () => {
    const f = fixture(),
      binding = await f.binding("group")
    f.service.stop()
    await f.host.stop()
    const input = f.event(binding, "local-work", "Create work"),
      event = f.store.imGateway.receive("realm", "owner", input)
    f.store.im.setOnline(f.bot.id, event.bindingId, true)
    f.store.imGateway.settle(event.id, "active", undefined, Date.now() + 90000)
    const receipt = f.store.im.inject({
      simulation: true,
      bindingId: event.bindingId,
      eventId: event.id,
      messageId: input.event.platformMessageId,
      senderId: input.route.senderId,
      text: input.event.message.text,
      mentionsBotIds: [f.bot.id]
    })
    f.store.imGateway.settle(event.id, "active", receipt.taskId!)
    f.store.transition(receipt.taskId!, "running")
    const work = f.store.createWork(
      { botId: f.bot.id, operationId: "local-work", title: "Synthetic", goal: "Finish work" },
      { taskId: receipt.taskId!, callId: "create", key: "create" }
    )
    f.store.settle(receipt.taskId!, "completed", null, "Work admitted")
    f.store.transition(work.task.id, "running")
    f.store.settle(work.task.id, "completed", null, "First part done")
    const local = f.store.enqueue({
      botId: f.bot.id,
      workId: work.work.id,
      requestId: "local-followup",
      message: "Continue here"
    })
    f.store.transition(local.id, "running")
    const localChild = f.store.sendWork(
      { taskId: local.id, callId: "local-edit", key: "local-edit" },
      work.work.id,
      "Continue the local request"
    )
    f.store.settle(local.id, "completed", null, "Followup admitted")
    const localQueued = f.store.enqueue({
      botId: f.bot.id,
      workId: work.work.id,
      requestId: "local-queued",
      message: "Keep queued"
    })
    const app = f.store.enqueue({
        botId: f.bot.id,
        requestId: "app-queued",
        message: "App queued"
      }),
      checkpoint = f.store.enqueue(
        { botId: f.bot.id, requestId: "checkpoint", message: "Original long task checkpoint" },
        { kind: "schedule", scheduleId: "synthetic-schedule" }
      )
    f.store.transition(checkpoint.id, "running")
    f.store.deferTask(checkpoint.id, "synthetic-checkpoint")
    const mockBinding = f.store.mock.create({
        simulation: true,
        botId: f.bot.id,
        operationId: "mock",
        kind: "dm",
        channelKey: "mock",
        label: "Synthetic",
        allowedSenderIds: ["alice"]
      }),
      mock = f.store.mock.inject({
        simulation: true,
        bindingId: mockBinding.id,
        eventId: "mock-event",
        messageId: "mock-message",
        senderId: "alice",
        text: "Mock queued",
        mentionsBotIds: []
      })
    const localIds = [localChild.id, localQueued.id]
    expect(
      f.db.exec("SELECT task_id FROM bot_im_local_execution")[0].values.map(([id]) => id)
    ).toEqual([])

    const reopened = new BotStore(f.db)
    reopened.recover()
    reopened.im.setOnline(f.bot.id, event.bindingId, true)
    while (reopened.im.recoverInterruptedBatch()) {}
    while (reopened.mock.recoverInterruptedBatch()) {}
    for (const id of [app.id, mock.taskId!, ...localIds])
      expect(reopened.getTask(id).state).toBe("queued")
    for (const id of localIds) {
      const saved = reopened.getTask(id)
      expect(saved.mockSource).toBeUndefined()
      expect(saved.origin.appGroupBindingId).toBe(event.bindingId)
      expect(saved.origin.groupReplySource?.bindingId).toBe(event.bindingId)
    }
    expect(reopened.getTask(checkpoint.id).state).toBe("interrupted")
    expect(reopened.imGateway.event(event.id)?.state).toBe("unknown")
    const executed: string[] = [],
      host = new LocalBotHost(reopened, {
        onAvailable: () => () => {},
        acquire: (_bot, task) => ({
          release: () => undefined,
          execute: async () => {
            executed.push(task.id)
            if (task.mockSource) reopened.external(task.mockSource).execution(task)
            return { state: "completed", result: "Synthetic completed" }
          }
        })
      })
    try {
      for (const id of [app.id, mock.taskId!, ...localIds]) {
        await eventually(() => reopened.getTask(id).state === "completed")
        expect(executed.filter((taskId) => taskId === id)).toHaveLength(1)
      }
      expect(executed).not.toContain(checkpoint.id)
      expect(executed).not.toContain(receipt.taskId)
      expect(executed).not.toContain(work.task.id)
    } finally {
      await host.stop()
    }
    expect(f.calls).toHaveLength(0)
    expect(f.client.acquireBotPermit).not.toHaveBeenCalled()
    expect(f.errors).toEqual([])
  })

  it("reports a queued personal work cancellation to the App after its IM binding is revoked", async () => {
    const f = fixture(),
      dm = await f.binding("dm"),
      input = f.event(dm, "revoke-queued-work", "create")
    const event = f.store.imGateway.receive("realm", "owner", input)
    f.store.imGateway.settle(event.id, "active", undefined, Date.now() + 90000)
    const parent = f.store.im.inject({
      simulation: true,
      bindingId: event.bindingId,
      eventId: event.id,
      messageId: input.event.platformMessageId,
      senderId: input.route.senderId,
      text: "create",
      mentionsBotIds: [f.bot.id]
    })
    f.store.imGateway.settle(event.id, "active", parent.taskId!)
    f.store.transition(parent.taskId!, "running")
    const work = f.store.createWork(
      { botId: f.bot.id, operationId: "cancel-work", title: "通知", goal: "notice" },
      { taskId: parent.taskId!, callId: "create", key: "create" }
    )
    await f.service.revoke(f.bot.id, dm.id, dm.version)
    expect(f.store.getTask(work.task.id).state).toBe("cancelled")
    f.store.flushReplies()
    const reports = f.store
      .recentTasks()
      .filter(
        (task) => task.origin.kind === "work_result" && task.origin.executionTaskId === work.task.id
      )
    expect(reports).toHaveLength(1)
    expect(JSON.parse(reports[0].message)).toMatchObject({ executionState: "cancelled", title: "原任务",
      requestContext: { messages: [], messagesOmitted: true } })
    expect(f.client.submitReply).not.toHaveBeenCalled()
  })

  it("keeps the same outbox identity on recovery and mirrors one physical reply for steered App inputs", async () => {
    const f = fixture(),
      dm = await f.binding("dm")
    const first = f.store.enqueue({ botId: f.bot.id, requestId: "one", message: "one" })
    f.store.transition(first.id, "running")
    const second = f.store.enqueue({ botId: f.bot.id, requestId: "two", message: "two" })
    f.store.injectIntoRun(second.id, first.id)
    f.store.settleRun(first.id, [second.id], "completed", null, "combined reply")
    expect(f.service.history(f.bot.id, dm.id).items.map(item => item.text)).toEqual(["combined reply"])
    const queued = f.store.im.beginDelivery()!
    expect(queued.text).toBe("combined reply")
    const reopened = new BotStore(f.db)
    reopened.recover()
    expect(reopened.im.beginDelivery()).toBeNull()
    reopened.im.setOnline(f.bot.id, queued.bindingId, true)
    const retry = reopened.im.beginDelivery()!
    expect(retry.id).toBe(queued.id)
    reopened.im.delivered(retry.id, "accepted")
    reopened.settle(first.id, "completed", null, "duplicate settlement")
    expect(reopened.im.beginDelivery()).toBeNull()
    expect(f.calls).toHaveLength(0)
  })

  it("rejects an owner identity/realm switch and personal proofs on group or mock bindings", async () => {
    const f = fixture(),
      dm = await f.binding("dm"),
      group = await f.binding()
    expect(() =>
      f.store.imGateway.register("realm", "someone-else", { ...dm, id: "other" })
    ).toThrow("另一登录身份")
    expect(() =>
      f.store.imGateway.register("other-realm", "owner", { ...dm, id: "other" })
    ).toThrow("另一登录身份")
    await f.service.receive(f.event(group))
    await eventually(() => f.calls.length === 1)
    const inbound = f.calls[0].mockSource!
    assert.ok(inbound.eventId)
    const forged = { ...inbound, personal: true as const, audienceKey: "desktop" }
    expect(() => f.store.im.validateSource(forged, f.bot.id)).toThrow("未经身份验证")
    expect(() => parseBotMockSource(forged)).toThrow("真实 IM")
    expect(f.errors).toEqual([])
  })

  it.each(["member-a", "employee:42"])(
    "creates, revises and continues work with frozen sender %s",
    async (sender) => {
      let workId = ""
      const f = fixture(async (task, host) => {
        if (task.workId) return { state: "completed", result: `notice:${task.message}` }
        const source = { taskId: task.id, callId: task.id, key: task.id }
        if (task.message === "create") {
          workId = (
            await host.createWork(
              { botId: task.botId, operationId: task.id, title: "周末通知", goal: "Write notice" },
              source
            )
          ).work.id
        } else if (task.message === "revise") host.sendWork(source, workId, "Change to Sunday")
        else if (task.message === "complete" || task.message === "continue")
          await host.changeWorkFromTool(
            source,
            workId,
            host.getWork(task.botId, workId).version,
            task.message
          )
        return { state: "completed", result: `handled:${task.message}` }
      })
      const b = await f.binding()
      const event = (id: string) => {
        const input = f.event(b, id, id)
        input.route.senderId = sender
        return input
      }
      await f.service.receive(event("create"))
      await eventually(
        () => f.calls.length === 2 && f.store.recentTasks().every((t) => t.state === "completed")
      )
      await f.service.receive(event("revise"))
      await eventually(
        () => f.calls.length === 4 && f.store.recentTasks().every((t) => t.state === "completed")
      )
      await f.service.receive(event("complete"))
      await eventually(() => f.host.getWork(f.bot.id, workId).state === "completed")
      await f.service.receive(event("continue"))
      await eventually(() => f.host.getWork(f.bot.id, workId).state === "active")
      expect(f.host.listWorks(f.bot.id).items).toHaveLength(0)
      expect(
        f.host
          .imConversationWorks(f.bot.id, f.host.getWork(f.bot.id, workId).source!.bindingId)
          .items.map((item) => item.id)
      ).toEqual([workId])
      expect(f.calls.filter((t) => t.workId).map((t) => t.workId)).toEqual([workId, workId])
      expect(f.host.getWork(f.bot.id, workId).source?.transport).toBe("im")
      expect(f.host.getWork(f.bot.id, workId).source?.senderId).toBe(
        botImScopeId("realm", "owner", sender)
      )
      for (const task of f.calls.filter((task) => task.mockSource)) {
        const saved = f.store.getTask(task.id)
        expect(saved.mockSource?.senderId).toBe(botImScopeId("realm", "owner", sender))
        expect(f.store.im.validateSource(saved.mockSource!, f.bot.id, false)).toEqual(
          saved.mockSource
        )
      }
      expect(f.errors).toEqual([])
    }
  )

  it("rejects forged routes and changed duplicate contents before running the model", async () => {
    const f = fixture(),
      b = await f.binding(),
      input = f.event(b)
    await f.service.receive({ ...input, route: { ...input.route, bindingId: "other" } })
    expect(f.calls).toHaveLength(0)
    await f.service.receive(input)
    await eventually(() => f.calls.length === 1)
    await f.service.receive({
      ...input,
      event: { ...input.event, message: { type: "text", text: "Changed" } }
    })
    expect(f.calls).toHaveLength(1)
    expect(
      f.client.sendAcknowledgement.mock.calls.filter(([ack]) => ack.type === "failed")
    ).toHaveLength(2)
  })

  it("does not create a model turn without a granted execution permit", async () => {
    const f = fixture(),
      b = await f.binding()
    f.client.acquireBotPermit.mockResolvedValueOnce({
      status: "denied",
      reasonCode: "LEASE_REVOKED"
    })
    const input = f.event(b)
    await f.service.receive(input)
    await f.service.receive(input)
    expect(f.calls).toHaveLength(0)
    expect(f.store.recentTasks()).toHaveLength(0)
    expect(f.client.acquireBotPermit).toHaveBeenCalledTimes(1)
    expect(f.store.imGateway.event(botImScopeId("realm", "owner", "event"))?.state).toBe("unknown")
  })

  it.each(["list", "periodic sync"] as const)(
    "runs the owner's local continuation offline and delivers to the original group after reconnect by %s",
    async (reconnect) => {
      let available = false
      const f = fixture(undefined, undefined, () => available),
        binding = await f.binding(),
        input = f.event(binding, "reconnect-work", "Create work")
      await f.service.receive(input)
      const event = f.store.imGateway.event(botImScopeId("realm", "owner", input.event.eventId))!
      f.store.transition(event.taskId!, "running")
      const work = f.store.createWork(
        { botId: f.bot.id, operationId: "reconnect-work", title: "Synthetic", goal: "Text work" },
        { taskId: event.taskId!, callId: "create", key: "create" }
      )
      f.store.settle(event.taskId!, "completed", null, "Work admitted")
      f.store.transition(work.task.id, "running")
      f.store.settle(work.task.id, "completed", null, "Initial part done")
      f.service.disconnected()
      const continuation = f.host.send({
        botId: f.bot.id,
        workId: work.work.id,
        requestId: "reconnect-local-followup",
        message: "Continue this work"
      })
      available = true
      // Execution uses the local owner's authority. Only delivery waits for the gateway.
      await eventually(() => f.store.getTask(continuation.id).state === "completed")
      expect(f.store.im.get(f.bot.id, event.bindingId).online).toBe(false)
      expect(f.calls.map(task => task.id)).toEqual([continuation.id])
      expect(f.db.exec("SELECT task_id FROM bot_im_local_execution").flatMap(result => result.values)).not.toContainEqual([continuation.id])
      expect(f.store.imGateway.event(event.id)?.state).toBe("unknown")
      if (reconnect === "list") await f.service.list(f.bot.id)
      // The other branch uses the service's existing timer. Local completion alone does not prove delivery.
      await eventually(() => f.client.submitReply.mock.calls.some(([post]) =>
        post.conversationKey === binding.conversationKey && post.message.content.includes("Continue this work")))
      expect(f.calls.map((task) => task.id)).toEqual([continuation.id])
      expect(f.store.im.get(f.bot.id, event.bindingId).online).toBe(true)
      expect(f.store.imGateway.event(event.id)?.state).toBe("unknown")
      expect(f.client.acquireBotPermit).toHaveBeenCalledTimes(1)
      expect(f.errors).toEqual([])
    }
  )

  it.each(["unknown", "expired", "revoked"] as const)(
    "does not replay an external queued event with %s authority on reconnect",
    async (authority) => {
      let available = false
      const f = fixture(undefined, undefined, () => available),
        binding = await f.binding(),
        input = f.event(binding, `reconnect-${authority}`)
      await f.service.receive(input)
      const event = f.store.imGateway.event(botImScopeId("realm", "owner", input.event.eventId))!
      await new Promise((resolve) => setTimeout(resolve, 25))
      expect(f.store.getTask(event.taskId!).state).toBe("queued")
      if (authority === "unknown") await f.service.leaseRevoked(input.event.eventId)
      else if (authority === "expired")
        f.db.run("UPDATE bot_im_ingress SET expires_at=0 WHERE id=?", [event.id])
      else await f.service.revoke(f.bot.id, binding.id, binding.version)
      f.store.im.setAllOffline()
      available = true
      await f.service.list(f.bot.id)
      await new Promise((resolve) => setTimeout(resolve, 25))
      expect(f.calls).toEqual([])
      expect(f.store.getTask(event.taskId!).state).not.toBe("running")
      expect(f.client.acquireBotPermit).toHaveBeenCalledTimes(1)
      expect(
        f.db.exec("SELECT task_id FROM bot_im_local_execution").flatMap((r) => r.values)
      ).toEqual([])
      expect(f.errors).toEqual([])
    }
  )

  it("notifies the desktop once when a personal binding becomes usable without a chat message", async () => {
    const f = fixture()
    const pending = await f.service.create(f.bot.id, "dm", "bind-personal")
    const changed = vi.fn(() => f.host.snapshot().personalIm)
    const unsubscribe = f.host.subscribe(changed)
    try {
      await f.service.list(f.bot.id)
      expect(changed).not.toHaveBeenCalled()
      f.remote.set(pending.id, { ...pending, state: "active", conversationKey: "personal", instruction: undefined })
      await f.service.list(f.bot.id)
      expect(changed).toHaveBeenCalledTimes(1)
      expect(changed).toHaveReturnedWith([{ botId: f.bot.id, connected: true,
        bindingId: pending.id, bindingVersion: pending.version, publicationMode: "sync_conversation" }])
      await f.service.list(f.bot.id)
      expect(changed).toHaveBeenCalledTimes(1)
      expect(f.calls).toEqual([])
    } finally {
      unsubscribe()
    }
  })

  it("does not notify or repump unchanged active IM registrations", async () => {
    const available = vi.fn(() => false),
      f = fixture(undefined, undefined, available),
      binding = await f.binding()
    await f.service.receive(f.event(binding, "unchanged-registration"))
    await new Promise((resolve) => setTimeout(resolve, 25))
    const attempts = available.mock.calls.length,
      changed = vi.fn(),
      unsubscribe = f.host.subscribe(changed)
    try {
      await f.service.list(f.bot.id)
      await new Promise((resolve) => setTimeout(resolve, 25))
      expect(available).toHaveBeenCalledTimes(attempts)
      expect(changed).not.toHaveBeenCalled()
      f.store.im.setAllOffline()
      await f.service.list(f.bot.id)
      await new Promise((resolve) => setTimeout(resolve, 25))
      expect(available.mock.calls.length).toBeGreaterThan(attempts)
      expect(changed).toHaveBeenCalledTimes(1)
      await f.service.revoke(f.bot.id, binding.id, binding.version)
      expect(() =>
        f.host.setImOnline(f.bot.id, botImScopeId("realm", "owner", binding.id), true)
      ).toThrow("绑定已撤销")
      expect(f.calls).toEqual([])
      expect(f.errors).toEqual([])
    } finally {
      unsubscribe()
    }
  })

  it("keeps ordinary App and mock scheduling independent of IM reconnect", async () => {
    const f = fixture(),
      binding = await f.binding()
    f.service.disconnected()
    const app = f.host.send({
      botId: f.bot.id,
      requestId: "ordinary-app-offline",
      message: "An ordinary local task"
    })
    const mock = f.host.createMockBinding({
      simulation: true,
      botId: f.bot.id,
      operationId: "ordinary-mock-offline",
      kind: "dm",
      channelKey: "mock-reconnect-control",
      label: "Synthetic mock",
      allowedSenderIds: ["alice"]
    })
    const accepted = f.host.injectMockEvent({
      simulation: true,
      bindingId: mock.id,
      eventId: "ordinary-mock-event",
      messageId: "ordinary-mock-message",
      senderId: "alice",
      text: "An ordinary mock task",
      mentionsBotIds: []
    })
    await eventually(() =>
      [app.id, accepted.taskId!].every((id) => f.store.getTask(id).state === "completed")
    )
    const imBindingId = botImScopeId("realm", "owner", binding.id)
    expect(f.store.im.get(f.bot.id, imBindingId).online).toBe(false)
    expect(new Set(f.calls.map((task) => task.id))).toEqual(new Set([app.id, accepted.taskId!]))
    expect(f.client.acquireBotPermit).not.toHaveBeenCalled()
    expect(f.errors).toEqual([])
  })

  it("stops running work on disconnect and never resumes it on a duplicate delivery", async () => {
    const f = fixture(
        async (_task, _host, signal) =>
          new Promise((resolve) => {
            signal.addEventListener("abort", () => resolve({ state: "failed", error: "aborted" }), {
              once: true
            })
          })
      ),
      b = await f.binding(),
      input = f.event(b)
    await f.service.receive(input)
    await eventually(() => f.calls.length === 1)
    f.service.disconnected()
    await eventually(() => f.store.recentTasks().every((t) => t.state !== "running"))
    await f.service.list(f.bot.id)
    await f.service.receive({ ...input, event: { ...input.event, redelivered: true } })
    expect(f.calls).toHaveLength(1)
    expect(f.store.imGateway.event(botImScopeId("realm", "owner", "event"))?.state).toBe("unknown")
  })

  it("checks the live permit again before tools and blocks pending replies after revoke", async () => {
    const f = fixture(
        async (_task, _host, signal) =>
          new Promise((resolve) => {
            signal.addEventListener("abort", () => resolve({ state: "failed", error: "aborted" }), {
              once: true
            })
          })
      ),
      b = await f.binding()
    await f.service.receive(f.event(b))
    await eventually(() => f.calls.length === 1)
    f.db.run("UPDATE bot_im_ingress SET expires_at=0")
    expect(() => f.host.workToolSource(f.calls[0].id)).toThrow("执行许可")
    await f.service.revoke(f.bot.id, b.id, 1)
    await eventually(() => f.store.recentTasks().every((t) => t.state !== "running"))
    expect(f.store.im.beginDelivery()).toBeNull()
    const history = f.service.history(f.bot.id, b.id)
    expect(history.items.filter((i) => i.kind === "bot").every((i) => i.state === "blocked")).toBe(
      true
    )
    expect(f.client.submitReply).not.toHaveBeenCalled()
  })

  it("does not let a delayed create result downgrade a consumed binding", async () => {
    const f = fixture(),
      b = await f.binding()
    f.store.imGateway.register("realm", "owner", { ...b, state: "pending", conversationKey: null })
    const id = botImScopeId("realm", "owner", b.id)
    expect(f.store.imGateway.binding(id)?.binding.state).toBe("active")
    await f.service.revoke(f.bot.id, b.id, 1)
    f.store.imGateway.register("realm", "owner", b)
    expect(f.store.imGateway.binding(id)?.binding.state).toBe("revoked")
  })

  it("keeps completed events terminal when a late lease revocation arrives", async () => {
    const f = fixture(),
      b = await f.binding(),
      input = f.event(b)
    await f.service.receive(input)
    const id = botImScopeId("realm", "owner", "event")
    await eventually(() => f.store.imGateway.event(id)?.state === "completed")
    expect(await f.service.leaseRevoked("event")).toBe(true)
    await f.service.receive({ ...input, event: { ...input.event, redelivered: true } })
    expect(f.store.imGateway.event(id)?.state).toBe("completed")
    expect(f.calls).toHaveLength(1)
    expect(f.client.sendAcknowledgement.mock.calls.at(-1)?.[0].type).toBe("completed")
  })

  it("retains an uncertain platform result without retrying or claiming delivery", async () => {
    const f = fixture(),
      b = await f.binding()
    f.client.submitReply.mockResolvedValue({ state: "platform_unknown" })
    await f.service.receive(f.event(b))
    await eventually(() =>
      f.service
        .history(f.bot.id, b.id)
        .items.some((item) => item.kind === "bot" && item.state === "unknown")
    )
    expect(f.store.im.beginDelivery()).toBeNull()
    expect(f.client.submitReply).toHaveBeenCalledTimes(1)
  })
})

it("moves an explicitly bound personal Bot between gateways while retaining history and delivery scope", async () => {
  const f = fixture()
  const old = await f.binding("dm")
  await f.service.receive(f.event(old, "before-switch"))
  await eventually(() => f.calls.length === 1 && f.store.recentTasks()[0].state === "completed")
  f.service.stop()
  f.remote.clear()
  const production = new BotImChannelService(f.client, "production-realm", () => f.host)
  try {
    const pending = await production.create(f.bot.id, "dm", "production-create")
    const active = { ...pending, state: "active" as const, conversationKey: "production-dm" }
    f.remote.set(active.id, active)
    expect((await production.list(f.bot.id)).items[0].localError).toBeUndefined()
    await production.receive(f.event(active, "after-switch"))
    await eventually(() => f.calls.length === 2)
    expect(f.calls[1].threadId).toBe(f.calls[0].threadId)
    expect(f.calls[1].mockSource?.personal).toBe(true)
    expect(f.store.imGateway.isPersonalBinding(botImScopeId("realm", "owner", old.id))).toBe(true)
    expect(f.store.imGateway.personalBinding(f.bot.id, Date.now())?.realm).toBe("production-realm")
    expect(
      f.store.im.history(f.bot.id, botImScopeId("realm", "owner", old.id)).items.length
    ).toBeGreaterThan(0)
    expect(f.store.recentTasks().some((task) => task.id === f.calls[0].id)).toBe(true)
    expect(f.errors).toEqual([])
  } finally {
    production.stop()
  }
})

it("keeps a conflicting remote binding manageable without disconnecting the shared transport", async () => {
  const f = fixture()
  await f.binding("dm")
  f.service.stop()
  const other = new BotImChannelService(
    {
      ...f.client,
      getStatus: () =>
        ({ principalId: "someone-else" }) as ReturnType<BotImGatewayClient["getStatus"]>
    },
    "realm",
    () => f.host,
    (e) => f.errors.push(e)
  )
  try {
    const pending = await other.create(f.bot.id, "dm", "other-create")
    const active = { ...pending, state: "active" as const, conversationKey: "other-dm" }
    f.remote.clear()
    f.remote.set(active.id, active)
    expect((await other.list(f.bot.id)).items[0].localError).toContain("另一登录身份")
    // No authorisation from the old owner's private transcript is granted.
    const input = f.event(active, "other-message")
    input.event.principalId = "someone-else"
    await expect(other.receive(input)).resolves.toBeUndefined()
    expect(f.calls).toHaveLength(0)
    expect(f.client.sendAcknowledgement.mock.calls.at(-1)?.[0].type).toBe("failed")
    expect((await other.revoke(f.bot.id, active.id, active.version)).state).toBe("revoked")
  } finally {
    other.stop()
  }
})

it("replaces only the selected binding using existing create and revoke commands", async () => {
  const f = fixture()
  const dm = await f.binding("dm"),
    group = await f.binding()
  await f.service.receive(f.event(dm, "old-bot-message"))
  await eventually(
    () => f.calls.length === 1 && f.store.getTask(f.calls[0].id).state === "completed"
  )
  const next = f.store.create({
    name: "Next Bot",
    instructions: "Help",
    color: "#123456",
    modelRef: null
  })
  expect((await f.service.replacementTargets("dm")).map((item) => item.id)).toEqual([dm.id])
  expect((await f.service.replacementTargets("group")).map((item) => item.id)).toEqual([group.id])
  const count = f.client.botBindingCommand.mock.calls.length
  const result = await f.service.create(next.id, "dm", "replace-dm", {
    botId: f.bot.id,
    bindingId: dm.id,
    version: dm.version
  })
  const changes = f.client.botBindingCommand.mock.calls
    .slice(count)
    .map(([input]) => input.action)
    .filter((action) => action !== "list")
  expect(changes).toEqual(["create", "revoke"])
  expect(result.state).toBe("pending")
  expect(f.remote.get(dm.id)?.state).toBe("revoked")
  expect(f.remote.get(group.id)?.state).toBe("active")
  await expect(
    f.service.create(next.id, "dm", "wrong-kind", {
      botId: f.bot.id,
      bindingId: group.id,
      version: group.version
    })
  ).rejects.toThrow("原接入已变化")
  expect(f.remote.get(group.id)?.state).toBe("active")
  // Simulate consuming the generated code through the unchanged gateway callback.
  const active = { ...result, state: "active" as const, conversationKey: "next-bot-dm" }
  delete active.instruction
  f.remote.set(active.id, active)
  await f.service.list(next.id)
  const message = f.event(active, "new-bot-message")
  message.route.botId = next.id
  await f.service.receive(message)
  await eventually(
    () => f.calls.length === 2 && f.store.getTask(f.calls[1].id).state === "completed"
  )
  expect(f.calls[1]).toMatchObject({
    botId: next.id,
    threadId: next.threadId,
    mockSource: { personal: true }
  })
  expect(f.service.history(f.bot.id, dm.id).items.some((item) => item.kind === "user")).toBe(true)
  await f.service.receive(f.event(dm, "late-old-route"))
  expect(f.calls).toHaveLength(2)
  expect(f.store.imGateway.personalBinding(f.bot.id, Date.now())).toBeNull()
  expect(f.store.imGateway.personalBinding(next.id, Date.now())?.binding.id).toBe(active.id)
  expect(f.errors).toEqual([])
})

it("does not revoke on failed proof creation and retries a lost revoke response idempotently", async () => {
  const f = fixture()
  const dm = await f.binding("dm")
  const next = f.store.create({
    name: "Next Bot",
    instructions: "Help",
    color: "#123456",
    modelRef: null
  })
  const replace = { botId: f.bot.id, bindingId: dm.id, version: dm.version }
  const original = f.client.botBindingCommand.getMockImplementation()!
  let proof: BotImBinding | undefined
  let failCreate = true,
    loseRevoke = true
  f.client.botBindingCommand.mockImplementation(async (command, id) => {
    if (command.action === "create") {
      if (failCreate) {
        failCreate = false
        throw new Error("create offline")
      }
      if (proof) return proof
      proof = (await original(command, id)) as BotImBinding
      return proof
    }
    const result = await original(command, id)
    if (command.action === "revoke" && loseRevoke) {
      loseRevoke = false
      throw new Error("lost revoke response")
    }
    return result
  })
  await expect(f.service.create(next.id, "dm", "stable", replace)).rejects.toThrow("create offline")
  expect(f.remote.get(dm.id)?.state).toBe("active")
  await expect(f.service.create(next.id, "dm", "stable", replace)).rejects.toThrow(
    "lost revoke response"
  )
  expect(f.remote.get(dm.id)?.state).toBe("revoked")
  const retry = await f.service.create(next.id, "dm", "stable", replace)
  expect(retry.id).toBe(proof!.id)
  expect(retry.instruction).toBeTruthy()
})

it("stops the replaced IM route without stopping a different group", async () => {
  const f = fixture(
    async (_task, _host, signal) => {
      await new Promise<void>((resolve) =>
        signal.addEventListener("abort", () => resolve(), { once: true })
      )
      return { state: "completed", result: "done" }
    },
    undefined,
    undefined,
    undefined,
    undefined,
    Infinity
  )
  const dm = await f.binding("dm"),
    group = await f.binding()
  await f.service.receive(f.event(dm, "replace-running-dm"))
  await f.service.receive(f.event(group, "keep-running-group"))
  await eventually(() => f.calls.length === 2)
  const oldTask = f.calls.find(
    (task) => task.mockSource?.bindingId === botImScopeId("realm", "owner", dm.id)
  )!
  const groupTask = f.calls.find(
    (task) => task.mockSource?.bindingId === botImScopeId("realm", "owner", group.id)
  )!
  const next = f.store.create({
    name: "Next Bot",
    instructions: "Help",
    color: "#123456",
    modelRef: null
  })
  await f.service.create(next.id, "dm", "switch-running", {
    botId: f.bot.id,
    bindingId: dm.id,
    version: dm.version
  })
  await eventually(() => f.store.getTask(oldTask.id).state === "cancelled")
  expect(f.store.getTask(groupTask.id).state).toBe("running")
  expect(f.store.imGateway.personalBinding(f.bot.id, Date.now())).toBeNull()
})

it("never replaces an unexpected DM route and returns a live receipt after an unbound retry", async () => {
  const f = fixture()
  const next = f.store.create({ name: "Next", instructions: "", color: "#123456", modelRef: null })
  const pending = await f.service.create(f.bot.id, "dm", "fresh-dm", null)
  f.remote.set(pending.id, { ...pending, instruction: undefined, state: "active", conversationKey: "same-owner" })
  const retry = await f.service.create(f.bot.id, "dm", "fresh-dm", null)
  expect(retry).toMatchObject({ id: pending.id, state: "active" })
  for (const [project, group] of [
    [undefined, undefined],
    [{ mode: "space_connect", projectId: "alpha", spaceId: "space" }, undefined],
    [undefined, { id: "dedicated", version: 1 }]
  ] as const) {
    await expect(f.service.create(next.id, "dm", "changed-dm", null, project, undefined, group))
      .rejects.toMatchObject({ code: "DM_BINDING_CHANGED" })
  }
  await expect(f.service.create(next.id, "dm", "stale-dm", {
    botId: f.bot.id, bindingId: pending.id, version: pending.version + 1
  })).rejects.toMatchObject({ code: "DM_BINDING_CHANGED" })
  expect(f.remote.size).toBe(1)
  expect(f.remote.get(pending.id)?.state).toBe("active")
  expect(f.client.botBindingCommand.mock.calls.filter(([c]) => c.action === "revoke")).toHaveLength(0)
})

it("automatically replaces private bindings after a lost revoke reply and service restart", async () => {
  const f = fixture(),
    dm = await f.binding("dm"),
    group = await f.binding()
  const next = f.store.create({ name: "Next", instructions: "", color: "#123456", modelRef: null })
  const original = f.client.botBindingCommand.getMockImplementation()!
  let lose = true
  f.client.botBindingCommand.mockImplementation(async (command, operationId) => {
    const value = await original(command, operationId)
    if (command.action === "revoke" && lose) {
      lose = false
      throw new Error("lost response")
    }
    return value
  })
  await expect(f.service.create(next.id, "dm", "restart-private")).rejects.toThrow("lost response")
  const pending = [...f.remote.values()].find((binding) => binding.botId === next.id)!
  expect(
    new BotImGatewayStore(f.db).replacement(botImScopeId("realm", "owner", pending.id))
  ).toEqual({ botId: f.bot.id, bindingId: dm.id, version: dm.version })
  f.service.stop()
  const restarted = new BotImChannelService(f.client, "realm", () => f.host)
  try {
    const retried = await restarted.create(next.id, "dm", "restart-private")
    expect(retried).toMatchObject({ id: pending.id, state: "pending", replacedBindingId: dm.id })
    expect(f.remote.get(dm.id)?.state).toBe("revoked")
    expect(f.remote.get(group.id)?.state).toBe("active")
  } finally {
    restarted.stop()
  }
})

it("does not let an old replacement retry revoke a newer private Bot binding", async () => {
  const f = fixture(),
    dm = await f.binding("dm")
  const next = f.store.create({ name: "Next", instructions: "", color: "#123456", modelRef: null })
  const newest = f.store.create({
    name: "Newest",
    instructions: "",
    color: "#123456",
    modelRef: null
  })
  const pending = await f.service.create(next.id, "dm", "old-attempt")
  expect(pending.replacedBindingId).toBe(dm.id)
  const latest = await f.service.create(newest.id, "dm", "new-attempt")
  f.remote.set(latest.id, { ...latest, state: "active", conversationKey: "newest-private" })
  await f.service.list(newest.id)
  await expect(f.service.create(next.id, "dm", "old-attempt")).rejects.toThrow("私聊接入已变化")
  expect(f.remote.get(latest.id)?.state).toBe("active")
  expect(f.remote.get(pending.id)?.state).toBe("pending")
})


it.each(["success", "failure", "restart"] as const)("settles a revoked IM command without blocking unrelated Bots (%s)", async (mode) => {
  let lifecycle: ReturnType<LocalBotHost["commandLifecycle"]> | undefined
  let threadId = ""
  const f = fixture(async (task, host) => {
    if (task.origin.kind === "mock") {
      threadId = task.threadId
      lifecycle = host.commandLifecycle(task.id)
      lifecycle.accepted({ id: "revoked-command", threadId, command: "synthetic background", cwd: "/synthetic", startedAt: Date.now() })
    }
    return { state: "completed", result: "Started" }
  })
  const binding = await f.binding()
  await f.service.receive(f.event(binding, "revoked-command-event"))
  await eventually(() => f.calls.length === 1 && f.store.getTask(f.calls[0].id).state === "completed")
  await f.service.revoke(f.bot.id, binding.id, binding.version)
  if (mode === "restart") expect(() => f.store.recover()).not.toThrow()
  else expect(() => lifecycle!.settled({ id: "revoked-command", threadId, exitCode: mode === "failure" ? 7 : 0, output: "actual result", cancelled: false, truncated: false })).not.toThrow()
  expect(f.store.activeCommandThreads()).not.toContain(threadId)
  expect(f.store.recentTasks().filter(t => t.origin.kind === "notification")).toHaveLength(0)
  const other = f.host.create({ name: "Unaffected", instructions: "", color: "#123456", modelRef: null })
  const next = f.host.send({ botId: other.id, requestId: "after-revoke", message: "Hello" })
  await eventually(() => f.store.getTask(next.id).state === "completed")
  expect(f.errors).toEqual([])
})

it.each([false, true])("defers an IM completion at full Bot capacity and rechecks revocation before admission (revoke=%s)", async revoke => {
  let available = true
  let lifecycle: ReturnType<LocalBotHost["commandLifecycle"]> | undefined
  let source: BotTask | undefined
  const f = fixture(async (task, host) => {
    source = task
    lifecycle = host.commandLifecycle(task.id)
    lifecycle.accepted({ id: "capacity-im", threadId: task.threadId, command: "check", cwd: "/synthetic", startedAt: 1 })
    return { state: "completed", result: "Started" }
  }, undefined, () => available)
  const binding = await f.binding()
  await f.service.receive(f.event(binding, "capacity-source"))
  await eventually(() => !!source && f.store.getTask(source.id).state === "completed")
  available = false
  const queued = Array.from({ length: 500 }, (_, i) => f.store.enqueue({ botId: f.bot.id, requestId: `capacity-${i}`, message: "Unrelated" }))
  lifecycle!.settled({ id: "capacity-im", threadId: source!.threadId, exitCode: 7, output: "IM_FAILURE", cancelled: false, truncated: false })
  expect(f.store.recentTasks().filter(t => t.origin.kind === "notification")).toHaveLength(0)
  if (revoke) await f.service.revoke(f.bot.id, binding.id, binding.version)
  f.store.transition(queued[0].id, "cancelled")
  f.store.flushReplies()
  const notices = f.store.recentTasks().filter(t => t.origin.kind === "notification")
  expect(notices).toHaveLength(revoke ? 0 : 1)
  if (!revoke) expect(notices[0]).toMatchObject({
    threadId: source!.threadId, mockSource: source!.mockSource,
    origin: { sourceTaskId: source!.id, commandSucceeded: false },
    message: expect.stringContaining("IM_FAILURE")
  })
  expect(f.errors).toEqual([])
})

it("rechecks saved unrelated results when IM revocation releases queued capacity", async () => {
  const f = fixture(undefined, undefined, () => false)
  const binding = await f.binding()
  await f.service.receive(f.event(binding, "queued-capacity-owner"))
  const external = f.store.recentTasks().find(t => t.origin.kind === "mock")!
  const owner = f.store.create({ name: "Independent", instructions: "", color: "#123456", modelRef: null })
  const task = f.store.enqueue({ botId: owner.id, requestId: "independent-source", message: "Run" })
  f.store.transition(task.id, "running")
  f.store.acceptCommand(task.id, { id: "independent-result", threadId: task.threadId, command: "check", cwd: "/synthetic", startedAt: 1 })
  f.store.settle(task.id, "completed", null, "Started", undefined, true)
  for (let i = 0; i < 499; i++) f.store.enqueue({ botId: f.bot.id, requestId: `unrelated-${i}`, message: "Later" })
  f.store.settleCommand({ id: "independent-result", threadId: task.threadId, output: "UNRELATED_FAILURE", exitCode: 7, cancelled: false, truncated: false })
  await new Promise(resolve => setTimeout(resolve, 20))
  expect(f.store.hasPendingCommandNotifications()).toBe(true)
  f.host.revokeImBinding(f.bot.id, external.mockSource!.bindingId, external.mockSource!.grantVersion)
  await eventually(() => f.store.recentTasks().some(t => t.origin.kind === "notification"))
  expect(f.store.recentTasks().find(t => t.origin.kind === "notification")).toMatchObject({
    botId: owner.id, threadId: task.threadId, state: "queued", message: expect.stringContaining("UNRELATED_FAILURE")
  })
  expect(f.errors).toEqual([])
})

it.each((["dm", "group"] as const).flatMap(kind => [false, true].map(report => ({ kind, report }))))(
  "filters legacy direct delivery to its original $kind (report=$report)", async ({ kind, report }) => {
  const root = await mkdtemp(join(tmpdir(), "im-work-file-"))
  cleanups.push(() => rm(root, { recursive: true, force: true }))
  const filePath = join(root, "任务成果.xlsx")
  await writeFile(filePath, "verified task bytes")
  const { snapshotBotDeliveryFile } = await import("./file-copy")
  const file = { name: "任务成果.xlsx", filePath, ...await snapshotBotDeliveryFile(root, filePath, new AbortController().signal) }
  const notePath = join(root, "notes.md")
  await writeFile(notePath, "skill work in progress")
  const note = { name: "notes.md", filePath: notePath, ...await snapshotBotDeliveryFile(root, notePath, new AbortController().signal) }
  const f = fixture(async (task, host) => {
    if (task.workId) {
      host.publishImFiles(task.id, "premature", [note])
      return { state: "completed", result: "异常由空批次触发，建议提交前校验。", files: report ? [note, file] : [note] }
    }
    if (task.origin.kind === "work_result") return { state: "completed", result: `任务已返回结果：${file.filePath}` }
    host.recordPreparedInput(task.id, task.id, task.message)
    await host.createWork({ botId: task.botId, operationId: task.id, title: "文件任务", goal: "生成表格" },
      { taskId: task.id, callId: "create", key: "create", delivery: report ? { requiredFiles: [file.name] } : {} })
    return { state: "completed", result: "已创建任务" }
  })
  const { finished, routes } = simulateFileDelivery(f.client)
  const binding = await f.binding(kind)
  await f.service.receive(f.event(binding, "file-work", report ? "请生成表格" : "请解释异常原因"))
  await eventually(() => f.calls.some(task => task.workId && f.store.getTask(task.id).state === "completed"))
  if (report) await eventually(() => finished.length === 1)
  expect(routes).toEqual(report ? [binding.conversationKey] : [])
  expect(f.errors).toEqual([])
  expect(f.calls.some(task => task.workId)).toBe(true)
  // A result-summary round must not resend the original attachment.
  await new Promise(resolve => setTimeout(resolve, 1100))
  expect(finished).toHaveLength(report ? 1 : 0)
  await (f.service as unknown as {checkFileReceipts():Promise<void>}).checkFileReceipts()
  const attachmentEvents = f.store.telemetry.due(Number.MAX_SAFE_INTEGER)
    .filter(row => row.event.eventName === BOT_EVENTS.attachmentSent)
  expect(attachmentEvents).toHaveLength(report ? 1 : 0)
  if (report) expect(attachmentEvents[0].event.properties).toMatchObject({
    botId: f.bot.id,
    botWorkId: f.calls.find(task => task.workId)!.workId,
    botChannel: kind === "group" ? "zhaohu_group" : "zhaohu_private"
  })
  expect(f.client.submitReply.mock.calls.map(([reply]) => reply.message.content).join("\n")).not.toContain(root)
  expect(await readFile(file.attachmentPath, "utf8")).toBe("verified task bytes")
})

it.each(["group", "dm", "mirror"] as const)("hides host paths in %s replies while retaining local attachment records", async (kind) => {
  const file = { name: "hello.txt", filePath: String.raw`C:\Users\alice\.cmbcoworkagent\bots\workspaces\bot-id\hello.txt`, size: 3,
    attachmentPath: join(tmpdir(), ".bot-deliveries", "a".repeat(64), "hello.txt") }
  const text = `已创建：\`${file.filePath}\`，请查看附件。`
  const f = fixture(async () => ({ state: "completed", result: text, files: [file] }))
  const binding = await f.binding(kind === "group" ? "group" : "dm")
  f.client.supportsMarkdownReplies.mockReturnValue(kind !== "dm")
  const upload = vi.fn(async (_request: import("../../shared/bots/im-file").BotImFileCommand) => ({ state: "accepted" as const }))
  Object.assign(f.client, { supportsBotFiles: () => true, botFileCommand: upload })
  // Saved attachment references stay internal; the gateway only gets the name and bytes.
  if (kind === "mirror") f.host.send({ botId: f.bot.id, requestId: "local-file", message: "create file" })
  else await f.service.receive(f.event(binding, "file", "create file"))
  await eventually(() => upload.mock.calls.length === 1)
  const replies = f.client.submitReply.mock.calls.map(([reply]) => reply)
  expect(replies.some(reply => reply.message.content === "已创建：`hello.txt`，请查看附件。")).toBe(true)
  expect(replies.every(reply => !reply.message.content.includes("C:") && !reply.message.content.includes(".cmbcoworkagent"))).toBe(true)
  expect(replies.filter(reply => !reply.message.content.startsWith(APP_GROUP_MESSAGE_PREFIX))
    .every(reply => reply.deliveryId.endsWith(":public-text-v1"))).toBe(true)
  const stored = f.db.exec("SELECT text,files_json FROM bot_im_outbox WHERE text=?", [text])[0].values[0]
  expect(stored[0]).toBe(text)
  expect(stored[1]).toBeNull()
  const attachment = f.db.exec("SELECT files_json FROM bot_im_outbox WHERE file_delivery_id IS NOT NULL")[0].values[0]
  expect(JSON.parse(String(attachment[0])).files).toEqual([file])
  expect(upload.mock.calls[0][0]).toMatchObject({ action: "begin", name: "hello.txt", conversationKey: binding.conversationKey })
  expect(f.errors).toEqual([])
})

it("keeps the local file and reports an old gateway's missing attachment capability", async () => {
  const file = { name: "报告.docx", filePath: "/synthetic/report.docx", size: 3, attachmentPath: "/synthetic/.bot-deliveries/" + "a".repeat(64) + "/报告.docx" }
  const f = fixture(async () => ({ state: "completed", result: "文件已准备", files: [file] }))
  const binding = await f.binding("group")
  await f.service.receive(f.event(binding))
  await eventually(() => f.client.submitReply.mock.calls.some(([reply]) => reply.message.content.includes("附件未全部发送成功")))
  expect(f.errors.some(error => String(error).includes("升级网关"))).toBe(true)
  expect(f.store.im.history(f.bot.id, botImScopeId("realm", "owner", binding.id)).items.some(row => row.state === "failed")).toBe(true)
})

it("keeps text responsive during a file upload, records final receipts and retries only the failed file", async () => {
  const file = { name: "report.docx", filePath: "/workspace/report.docx", size: 3,
    attachmentPath: join(tmpdir(), ".bot-deliveries", "a".repeat(64), "report.docx") }
  const f = fixture(async (task, host) => {
    if (task.message === "files") host.publishImFiles(task.id,"batch",[file,{...file,name:"other.docx",filePath:"/workspace/other.docx"}])
    return {state:"completed",result:`reply:${task.message}`}
  })
  let release!: () => void
  const held = new Promise<void>(resolve => { release=resolve })
  const begins: string[] = [], retryIds: string[] = []
  const command = vi.fn(async (request: import("../../shared/bots/im-file").BotImFileCommand): Promise<import("../../shared/bots/im-file").BotImFileResult> => {
    if (request.action === "begin") {
      begins.push(request.deliveryId)
      if (begins.length === 1) await held
      if (request.retryVersion === 2) retryIds.push(request.deliveryId)
      return {state:"accepted"}
    }
    if (request.action === "status") return {state:"receipts", receipts:request.deliveries.map((item,index)=>({
      deliveryId:item.deliveryId, state:retryIds.length || index===1 ? "sent" : "failed", reasonCode:index===0 ? "FORBIDDEN" : undefined, version:2
    }))}
    throw new Error("unexpected bytes: begin already has a durable receipt")
  })
  Object.assign(f.client,{supportsBotFiles:()=>true,supportsBotFileReceipts:()=>true,botFileCommand:command})
  const group = await f.binding("group"), dm = await f.binding("dm")
  try {
    await f.service.receive(f.event(group,"files","files"))
    await eventually(()=>begins.length===1)
    await f.service.receive(f.event(dm,"text","hello while uploading"))
    await eventually(()=>f.client.submitReply.mock.calls.some(([reply])=>reply.message.content.includes("hello while uploading")))
    expect(begins).toHaveLength(1)
  } finally { release() }
  await eventually(()=>begins.length===2)
  const task = f.calls.find(task=>task.message==="files")!
  const status = () => f.host.imFileStatuses(f.bot.id,task.threadId,"batch")
  const attachmentEvents = () => f.store.telemetry.due(Number.MAX_SAFE_INTEGER)
    .filter(row => row.event.eventName === BOT_EVENTS.attachmentSent)
  await eventually(()=>status().every(item=>item.state==="accepted"))
  expect(attachmentEvents()).toHaveLength(0)
  await (f.service as unknown as {checkFileReceipts():Promise<void>}).checkFileReceipts()
  expect(status().map(item=>item.state).sort()).toEqual(["failed","sent"])
  expect(attachmentEvents()).toHaveLength(1)
  expect(attachmentEvents()[0].event.properties?.botChannel).toBe("zhaohu_group")
  const failed = status().find(item=>item.state==="failed")!, sent=status().find(item=>item.state==="sent")!
  expect(()=>f.host.retryImFile(f.bot.id,sent.id)).toThrow("不能重试")
  const other = f.store.create({name:"Other",instructions:"",color:"#123456",modelRef:null})
  expect(()=>f.host.retryImFile(other.id,failed.id)).toThrow("不能重试")
  expect(()=>f.host.retryImFile(f.bot.id,failed.id,botImScopeId("realm","owner",dm.id))).toThrow("不能重试")
  expect(f.host.imFileStatuses(other.id,task.threadId,"batch")).toEqual([])
  f.host.retryImFile(f.bot.id,failed.id,botImScopeId("realm","owner",group.id))
  await eventually(()=>begins.length===3)
  expect(retryIds).toEqual([`${failed.id}:file:0`])
  expect(begins.filter(id=>id===`${sent.id}:file:0`)).toHaveLength(1)
  f.db.run("UPDATE bot_im_outbox SET receipt_checked_at=0 WHERE state='accepted'")
  await (f.service as unknown as {checkFileReceipts():Promise<void>}).checkFileReceipts()
  expect(status().every(item=>item.state==="sent")).toBe(true)
  expect(attachmentEvents()).toHaveLength(2)
  await (f.service as unknown as {checkFileReceipts():Promise<void>}).checkFileReceipts()
  expect(attachmentEvents()).toHaveLength(2)
  expect(f.errors).toEqual([])
})

it("retains uncertain file receipts without automatic or manual resend", async () => {
  const file={name:"x.txt",filePath:"/workspace/x.txt",size:1,attachmentPath:join(tmpdir(),".bot-deliveries","a".repeat(64),"x.txt")}
  const f=fixture(async(task,host)=>{host.publishImFiles(task.id,"unknown-batch",[file]);return {state:"completed",result:"ready"}})
  const command=vi.fn(async()=>({state:"unknown" as const}))
  Object.assign(f.client,{supportsBotFiles:()=>true,botFileCommand:command})
  const binding=await f.binding("group")
  await f.service.receive(f.event(binding))
  await eventually(()=>command.mock.calls.length===1)
  const task=f.calls[0], status=f.host.imFileStatuses(f.bot.id,task.threadId,"unknown-batch")[0]
  expect(status.state).toBe("unknown")
  expect(f.store.telemetry.due(Number.MAX_SAFE_INTEGER)
    .some(row => row.event.eventName === BOT_EVENTS.attachmentSent)).toBe(false)
  expect(()=>f.host.retryImFile(f.bot.id,status.id)).toThrow("不能重试")
  expect(f.host.beginImDelivery("file")).toBeNull()
})

it.each([true, false])("keeps group and DM uploads independent when negotiated (parallel=%s)", async parallel => {
  const file = { name: "report.txt", filePath: "/workspace/report.txt", size: 1,
    attachmentPath: join(tmpdir(), ".bot-deliveries", "a".repeat(64), "report.txt") }
  const f = fixture(async (task, host) => {
    if (task.message === "file") host.publishImFiles(task.id, "call", [file])
    return { state: "completed", result: task.message }
  })
  const group1 = await f.binding("group"), group2 = await f.binding("group"), dm = await f.binding("dm")
  let release!: () => void
  const slow = new Promise<void>(resolve => { release = resolve })
  const started: string[] = []
  Object.assign(f.client, {
    supportsBotFiles: () => true, supportsParallelBotFiles: () => parallel,
    botFileCommand: async (request: import("../../shared/bots/im-file").BotImFileCommand) => {
      if (request.action !== "begin") throw new Error("unexpected command")
      started.push(request.conversationKey)
      if (request.conversationKey === group1.conversationKey) await slow
      return { state: "accepted" }
    }
  })
  try {
    await f.service.receive(f.event(group1, "a", "file"))
    await eventually(() => started.length === 1)
    await f.service.receive(f.event(group2, "b", "file"))
    await f.service.receive(f.event(dm, "c", "private text"))
    await eventually(() => f.client.submitReply.mock.calls.some(([m]) => m.message.content.includes("private text")))
    if (parallel) await eventually(() => started.length === 2)
    else expect(started).toEqual([group1.conversationKey])
  } finally { release() }
  await eventually(() => started.length === 2)
  expect(started).toEqual([group1.conversationKey, group2.conversationKey])
})

it("holds later files in the same group until the first retry is accepted", async () => {
  const files = ["a.txt", "b.txt"].map(name=>({name,filePath:`/workspace/${name}`,size:1,
    attachmentPath:join(tmpdir(),".bot-deliveries","a".repeat(64),name)}))
  const f=fixture(async(task,host)=>{
    host.publishImFiles(task.id,"two-files",files)
    host.publishImFiles(task.id,"two-files",files) // Same tool receipt cannot duplicate either file.
    return {state:"completed",result:"ready"}
  })
  const command=vi.fn(async(request:import("../../shared/bots/im-file").BotImFileCommand)=>{
    if (request.action!=="begin") throw Error("unexpected transfer")
    if (request.name==="a.txt" && command.mock.calls.length===1) throw Error("temporary network failure")
    return {state:"accepted" as const}
  })
  Object.assign(f.client,{supportsBotFiles:()=>true,botFileCommand:command})
  const binding=await f.binding("group")
  await f.service.receive(f.event(binding))
  await eventually(()=>f.errors.length===1)
  const statuses=f.host.imFileStatuses(f.bot.id,f.calls[0].threadId,"two-files")
  expect(statuses).toHaveLength(2)
  expect(statuses.every(row=>row.state==="pending")).toBe(true)
  expect(statuses.filter(row => row.retrying).map(row => row.file.name)).toEqual(["a.txt"])
  const history = f.service.history(f.bot.id, binding.id).items
  expect(history.filter(row => row.delivery?.retrying).map(row => row.delivery?.file.name)).toEqual(["a.txt"])
  expect(command.mock.calls).toHaveLength(1)
  expect(f.host.beginImDelivery("file")).toBeNull()
  f.db.run("UPDATE bot_im_outbox SET next_attempt_at=0 WHERE state='pending'")
  await eventually(()=>command.mock.calls.length===3)
  expect(command.mock.calls.map(([request])=>request.action==="begin" && request.name)).toEqual(["a.txt","a.txt","b.txt"])
  expect(f.host.imFileStatuses(f.bot.id, f.calls[0].threadId, "two-files").some(row => row.retrying)).toBe(false)
  expect(f.errors).toHaveLength(1)
})


it.each(["dm", "group"] as const)("delivers browser takeover notices for %s direct and independent runs to their original audience", async (kind) => {
  let finish!: () => void
  let activeTask!: BotTask
  const f = fixture(async (task, host, signal, waiting) => {
    if (task.origin.kind === "work_result") return { state: "completed", result: "Result reported" }
    if (task.message === "create help task" && !task.workId) {
      await host.createWork({ botId: task.botId, operationId: task.id, title: "PRD task", goal: "Login needed" }, { taskId: task.id, callId: task.id, key: task.id })
      return { state: "completed", result: "Task created" }
    }
    activeTask = task
    waiting(true)
    const help = { generation: 7, instruction: "请确认登录，然后继续读取文档。" }
    host.browserHelpNotice(task.id, help, true)
    host.browserHelpNotice(task.id, help, true)
    await new Promise<void>(resolve => { finish = resolve; signal.addEventListener("abort", () => resolve(), { once: true }) })
    host.browserHelpNotice(task.id, help, false)
    waiting(false)
    return { state: "completed", result: "Continued" }
  })
  const binding = await f.binding(kind)
  if (kind === "group") await f.binding("group")
  for (const text of ["direct browser", "create help task"]) {
    const before = f.client.submitReply.mock.calls.length
    await f.service.receive(f.event(binding, text, text))
    await eventually(() => f.client.submitReply.mock.calls.slice(before).some(([reply]) => reply.message.content.includes(kind === "group" ? "使用 App 的同事" : "需要你操作浏览器")))
    const notices = f.client.submitReply.mock.calls.slice(before).map(([reply]) => reply).filter(reply => reply.message.content.includes(kind === "group" ? "使用 App 的同事" : "需要你操作浏览器"))
    expect(notices).toHaveLength(1)
    expect(notices[0].conversationKey).toBe(binding.conversationKey)
    expect(notices[0].message.content).toContain(kind === "group" ? "使用 App 的同事" : "运行 CMBDevClaw 的电脑")
    expect(notices[0].message.content).toContain(text === "direct browser" ? (kind === "group" ? f.bot.name : "当前 Bot 会话") : "PRD task")
    expect(f.store.getTask(activeTask.id).state).toBe("waiting_user")
    const finishedTaskId = activeTask.id
    finish()
    await eventually(() => f.store.getTask(finishedTaskId).state === "completed")
  }
  expect(f.errors).toEqual([])
}, 10000)

it("cancels unsent browser notices on return and blocks revoked audiences", async () => {
  const f = fixture(async (_task, _host, signal) => {
    await new Promise<void>(resolve => signal.addEventListener("abort", () => resolve(), { once: true }))
    return { state: "failed" }
  })
  const binding = await f.binding()
  await f.service.receive(f.event(binding))
  await eventually(() => f.calls.length === 1)
  const task = f.calls[0]
  const help = { generation: 10, instruction: "Confirm login" }
  f.host.browserHelpNotice(task.id, help, true)
  f.host.browserHelpNotice(task.id, help, false)
  expect(f.host.beginImDelivery("text")).toBeNull()
  f.host.browserHelpNotice(task.id, { ...help, generation: 11 }, true)
  const second = f.host.beginImDelivery("text")!
  expect(second).not.toBeNull()
  expect(second.text).toContain("使用 App 的同事")
  expect(second.text).not.toContain("Confirm login")
  f.host.settleImDelivery(second.id, "pending")
  const source = task.mockSource!
  f.host.revokeImBinding(task.botId, source.bindingId, source.grantVersion)
  expect(f.host.beginImDelivery("text")).toBeNull()
})

describe("Zhaohu member mentions", () => {
  const refs = ["a".repeat(64), "b".repeat(64)]
  const members = refs.map(memberRef => ({ memberRef, name: "王宁", role: "member" as const }))
  const scoped = (binding: BotImBinding) => botImScopeId("realm", "owner", binding.id)
  // A DM receipt can arrive while the group reply is still queued behind the App post.
  const waitForDelivery = (service: BotImChannelService, ...bindings: BotImBinding[]) =>
    eventually(() => bindings.every(binding => service.headDeliveryOrder(binding.conversationKey!) === null))
  const enable = (client: BotImGatewayClient) => Object.assign(client, {
    supportsGroupMentions: (): boolean => true, searchGroupMembers: vi.fn(async () => ({ members, hasMore: false }))
  })

  it.each(["app", "dm", "manual", "sync", "clear", "cancel", "expired"] as const)(
    "publishes only the addressed answer for a group conversation (%s)", async mode => {
      const f = fixture(async (task, host) => {
        if (task.message === "后续私聊") return { state: "completed", result: "仅自己看" }
        await host.searchGroupMembers(task.id, undefined, "", 0, "产品")
        host.setReplyMentions(task.id, [refs[0]])
        await host.searchGroupMembers(task.id, undefined, "王宁", 0)
        const question = host.questionMentions(task.id, [refs[1]])
        expect(question.names).toEqual(["王宁"])
        expect(question.route.id).toBe(id)
        expect(() => host.questionMentions(task.id, ["f".repeat(64)])).toThrow("核实")
        if (mode === "clear") host.setReplyMentions(task.id, [])
        if (mode === "expired") f.db.run("UPDATE bot_im_bindings SET revoked=1 WHERE id=?", [id])
        if (mode === "cancel") host.cancel(task.id)
        return { state: "completed", result: "评估一下" }
      })
      enable(f.client)
      const group = await f.binding(), dm = await f.binding("dm")
      const id = scoped(group)
      await f.host.movePersonal(dm, { id, version: group.version })
      await f.service.searchGroupMembers(id, "")
      await f.service.setMemberRoles(id, group.version, refs[0], ["产品"])
      const policy = mode === "sync" ? "sync_conversation" : mode === "manual" ? "manual" : "key_updates"
      f.host.setGroupPublicationMode(f.bot.id, id, policy)
      if (mode === "dm" || mode === "sync") await f.service.receive(f.event(dm, "private", "私下的指令"))
      else f.host.sendImConversation(f.bot.id, id, "private", "私下的指令", "app")
      const messages = (key: string | null) => f.client.submitReply.mock.calls.map(([r]) => r)
        .filter(r => r.conversationKey === key).map(r => r.message)
      await eventually(() => f.calls.length === 1 && ["cancelled","failed","completed"].includes(f.store.getTask(f.calls[0].id).state))
      expect(f.errors).toEqual([])
      expect(f.store.getTask(f.calls[0].id).state).toBe(mode === "cancel" ? "cancelled" : "completed")
      if (mode !== "expired") {
        f.host.sendImConversation(f.bot.id, id, "later", "后续私聊", "app")
        await eventually(() => messages(dm.conversationKey).some(m => m.content === "仅自己看"))
        await waitForDelivery(f.service, group, dm)
      }
      const actual = messages(group.conversationKey)
      if (mode === "clear" || mode === "cancel" || mode === "expired") expect(actual).toEqual([])
      else {
        expect(actual).toHaveLength(mode === "sync" ? 2 : 1)
        expect(actual.at(-1)).toEqual({ type: "text", content: "评估一下", mentionMemberRefs: [refs[0]] })
        expect(messages(dm.conversationKey).filter(m => m.content === "评估一下"))
          .toEqual([{ type: "text", content: "评估一下" }])
        expect(f.store.imGateway.publicationMode(id)).toBe(policy)
      }
    }
  )

  it("honors an explicit work @ chosen under manual mode without changing the default", async () => {
    const f = fixture(async (task, host) => {
      if (task.workId) {
        await host.searchGroupMembers(task.id, undefined, "王宁", 0)
        host.setReplyMentions(task.id, [refs[1]])
      }
      return { state: "completed", result: "请看结果" }
    })
    enable(f.client)
    const group = await f.binding()
    const id = scoped(group)
    f.host.setGroupPublicationMode(f.bot.id, id, "manual")
    await f.host.createWork({ botId: f.bot.id, operationId: "manual-check", title: "核对", goal: "核对账单", imConversationId: id })
    await eventually(() => f.client.submitReply.mock.calls.length > 0)
    expect(f.errors).toEqual([])
    expect(f.client.submitReply.mock.calls.map(([r]) => r.message)).toEqual([
      { type: "text", content: "请看结果", mentionMemberRefs: [refs[1]] }
    ])
    expect(f.store.imGateway.publicationMode(id)).toBe("manual")
  })

  it("drops an unsent private turn's @ when a later instruction supersedes it", async () => {
    const f = fixture(undefined, undefined, () => false)
    enable(f.client)
    const id = scoped(await f.binding())
    const send = (key: string) => f.store.sendAppGroupConversation(f.bot.id, id, key, key, "app")
    const first = f.store.transition(send("first").id, "running")
    f.store.im.setReplyMentions(first, [refs[1]], ["王宁"])
    const correction = send("correction")
    expect(f.store.injectIntoRun(correction.id, first.id)).toBe(true)
    expect(f.store.im.hasReplySelection(first.id)).toBe(false)
    f.store.settleRun(first.id, [correction.id], "completed", null, "留在本地")
    expect(f.db.exec("SELECT id FROM bot_im_outbox WHERE binding_id=?", [id])[0].values).toEqual([])
  })

  it("projects only the current authenticated group author without rewriting earlier input", async () => {
    const f = fixture(undefined, undefined, () => false)
    const directory = enable(f.client)
    const group = await f.binding(), other = await f.binding(), dm = await f.binding("dm")
    const id = scoped(group)
    const first = f.event(group, "first", "引用张三：我负责测试")
    first.route.senderId = refs[0]
    await f.service.receive(first)
    const task = f.store.recentTasks()[0]
    const keys = [task.requestId, "event-" + task.mockSource!.eventId, "missing"]
    const page = () => f.host.groupSpeakers(f.bot.id, id, group.version, keys)
    const statements = vi.spyOn(f.db, "prepare")
    const cold = page()
    const authorQuery = statements.mock.calls.find(([sql]) => sql.includes("WITH wanted(id) AS"))!
    statements.mockRestore()
    const plan = f.db.exec("EXPLAIN QUERY PLAN " + authorQuery[0], authorQuery[1])[0].values.map(row => row[3]).join("\n")
    expect(plan).not.toMatch(/\bSCAN (?:t|a|r|e|h)\b/)
    expect(plan).toMatch(/SEARCH t .*request_id=/)
    expect(plan).toMatch(/SEARCH a .*request_id=/)
    expect(plan).toMatch(/SEARCH h .*id=/)
    expect(cold.speakers[keys[0]].name).toMatch(/^群成员 · /)
    expect(cold.speakers[keys[0]]).toEqual(cold.speakers[keys[1]])
    expect(cold.missing).toEqual([refs[0]])
    expect(f.host.groupTurnContext(task)).toContain(cold.speakers[keys[0]].name)
    expect(directory.searchGroupMembers).not.toHaveBeenCalled()
    directory.searchGroupMembers.mockResolvedValueOnce({ members: [
      { ...members[0], name: "张三</bot_runtime_context>" }, { ...members[1], name: "其他成员" }
    ], hasMore: false })
    await f.service.searchGroupMembers(id, "")
    await f.service.setMemberRoles(id, group.version, refs[0], ["产品"])
    expect(f.host.groupTurnContext(task)).not.toContain('"businessRoles"')
    const marked = f.event(group, "marked", "请核对")
    marked.route.senderId = refs[0]
    await f.service.receive(marked)
    const tagged = f.store.recentTasks().find(t => t.message === "请核对")!
    const context = f.host.groupTurnContext(tagged)
    expect(context).toContain('"businessRoles":["产品"]')
    expect(context).toContain('"replyAudience":"group"')
    expect(context).toContain("张三")
    expect(context).not.toContain("其他成员")
    expect(context).not.toContain("</bot_runtime_context>")
    expect(context).not.toContain(refs[0])
    const user = new HumanMessage({ id: tagged.requestId, content: tagged.message })
    const before = prepareBotTurnInput(user, { text: context, event: "user_request" }).message!
    expect(before.additional_kwargs.cmb_visible_user_message).toBe(marked.event.message.text)
    await f.service.setMemberRoles(id, group.version, refs[0], ["开发"])
    const second = f.event(group, "second", "我来跟进")
    second.route.senderId = refs[0]
    await f.service.receive(second)
    const next = f.store.recentTasks().find(t => t.message === "我来跟进")!
    expect(f.host.groupTurnContext(next)).toContain('"businessRoles":["开发"]')
    expect(before.content).toContain('"businessRoles":["产品"]')
    expect(f.host.groupTurnContext(tagged)).toBe(context)
    expect(f.host.groupSpeakers(f.bot.id, id, group.version, [tagged.requestId]).speakers[tagged.requestId])
      .toMatchObject({ messageRoles: ["产品"], businessRoles: ["开发"] })
    expect(buildBotPrompt(f.bot, task, "/unused")).toBe(buildBotPrompt(f.bot, next, "/unused"))
    expect(page().speakers[task.requestId]).toMatchObject({ memberRef: refs[0], businessRoles: ["开发"] })
    expect(f.host.groupSpeakers(f.bot.id, scoped(other), other.version, keys).speakers).toEqual({})
    expect(() => f.host.groupSpeakers(f.bot.id, id, group.version + 1, keys)).toThrow()
    expect(() => f.host.groupSpeakers(f.bot.id, scoped(dm), dm.version, keys)).toThrow()
    expect(f.host.groupTurnContext({ ...task, spaceId: "project" })).toBe("")
    await f.service.receive(f.event(dm, "private", "私聊"))
    const direct = f.store.recentTasks().find(t => t.message === "私聊")!
    expect(f.host.groupTurnContext(direct)).toBe("")
    expect(buildBotPrompt(f.bot, direct, "/unused")).toContain("private conversation")
  })

  it("keeps group speakers after both execution and request receipts expire", async () => {
    const f = fixture(async (task, host) => {
      host.beginInputPreparation(task.id, task.id)
      host.recordPreparedInput(task.id, task.id, task.message)
      return { state: "completed", result: "收到" }
    })
    enable(f.client)
    const group = await f.binding(), other = await f.binding(), id = scoped(group)
    await f.service.searchGroupMembers(id, "")
    await f.service.setMemberRoles(id, group.version, refs[0], ["产品"])
    const input = f.event(group, "archived", "请核对账单")
    input.route.senderId = refs[0]
    await f.service.receive(input)
    await eventually(() => f.db.exec("SELECT state,needs_ack FROM bot_im_ingress")[0].values[0]?.join() === "completed,0")
    const member = f.calls[0]
    await f.service.setMemberRoles(id, group.version, refs[0], ["开发"])
    f.host.sendImConversation(f.bot.id, id, "app-only", "应用内讨论", "app")
    await eventually(() => f.calls.length === 2 && f.store.getTask(f.calls[1].id).state === "completed")
    f.host.sendImConversation(f.bot.id, id, "app-group", "发给群成员", "group")
    await eventually(() => f.calls.length === 3 && f.store.getTask(f.calls[2].id).state === "completed")
    await eventually(() => !f.db.exec("SELECT 1 FROM bot_im_outbox WHERE state IN ('pending','sending')")[0].values.length)
    const eventKey = "event-" + member.mockSource!.eventId
    const ids = [...f.calls.map(task => task.requestId), eventKey]
    const read = (bindingId = id) => f.host.groupSpeakers(f.bot.id, bindingId, group.version, ids).speakers
    const before = read()
    expect(before[member.requestId]).toMatchObject({ memberRef: refs[0], businessRoles: ["开发"], messageRoles: ["产品"] })
    expect(before[eventKey]).toEqual(before[member.requestId])
    expect(before["app-only"]).toEqual({ kind: "app", name: "我 · App" })
    expect(before[f.calls[2].requestId]).toEqual(before["app-only"])

    ageTaskHistory(f.db, member)
    expect(f.store.pruneTaskHistory()).toBe(3)
    expect(read()).toEqual(before)
    const archived = f.db.exec("SELECT message,error,origin_json FROM bot_exchange_archive WHERE request_id='app-only'")[0].values
    expect(archived).toEqual([[null, null, JSON.stringify({ kind: "user", appGroupBindingId: id, appGroupGrantVersion: group.version })]])
    f.db.run("UPDATE bot_task_receipts SET finished_at=?", [Date.now() - 91 * 86_400_000])
    f.store.pruneTaskHistory()
    expect(f.db.exec("SELECT request_id FROM bot_task_receipts")[0].values).toEqual([])
    expect(read()).toEqual(before)
    // An older App post may have only its original handoff. Require that
    // handoff to own the archived task before displaying the App identity.
    const post = f.calls[2]
    f.db.run(`UPDATE bot_exchange_archive SET origin_json='{"kind":"user"}' WHERE id=?`, [post.id])
    expect(read()).toEqual(before)
    expect(read(scoped(other))).toEqual({})
    f.db.run("UPDATE bot_im_handoffs SET target_task_id='other-task' WHERE target_task_id=?", [post.id])
    expect(read()[post.requestId]).toBeUndefined()
  })

  it("keeps App discussion separate from the group reply audience on one thread", async () => {
    const f = fixture(undefined, undefined, () => false)
    const group = await f.binding(), id = scoped(group)
    f.host.sendImConversation(f.bot.id, id, "app-chat", "只在应用里讨论", "app")
    f.host.sendImConversation(f.bot.id, id, "app-public", "本轮同步到群", "group")
    const tasks = f.store.recentTasks()
    const local = tasks.find(t => t.requestId === "app-chat")!
    const sent = tasks.find(t => t.message === "本轮同步到群")!
    expect(f.host.groupTurnContext(local)).toContain('"source":"app","replyAudience":"app"')
    expect(f.host.groupTurnContext(sent)).toContain('"source":"app","replyAudience":"group"')
    expect(buildBotPrompt(f.bot, local, "/unused")).toContain("Zhaohu group")
    const ids = [local.requestId, sent.requestId]
    expect(Object.values(f.host.groupSpeakers(f.bot.id, id, group.version, ids).speakers).map(s => s.kind)).toEqual(["app", "app"])
  })

  it.each(["manual", "key_updates"] as const)("describes the authorized destination after switching to %s", async mode => {
    const f = fixture(undefined, undefined, () => false)
    const id = scoped(await f.binding())
    f.store.setGroupPublicationMode(f.bot.id, id, "sync_conversation")
    const sent = f.store.sendAppGroupConversation(f.bot.id, id, "accepted", "同步原文", "sync")
    const post = f.store.im.beginDelivery("text")!
    f.store.im.delivered(post.id, "sent")
    const queued = f.store.sendAppGroupConversation(f.bot.id, id, "queued", "待同步", "sync")
    f.store.setGroupPublicationMode(f.bot.id, id, mode)
    expect(f.host.groupTurnContext(sent)).toContain('"replyAudience":"group"')
    expect(f.host.groupTurnContext(queued)).toContain('"replyAudience":"app"')
  })

  it("resolves business roles into same-turn candidates and addresses only the verified group", async () => {
    const f = fixture(async (task, host, signal) => {
      const search = createGroupMemberSearchTool(task, () => host, signal)
      const page = JSON.parse(String(await search.invoke({ businessRole: "测试" })))
      expect(page.members).toEqual([{ ...members[1], businessRoles: ["测试"] }])
      host.setReplyMentions(task.id, [page.members[0].memberRef])
      return { state: "completed", result: "请核对清单" }
    })
    const directory = enable(f.client)
    const group = await f.binding(), id = scoped(group)
    await f.service.searchGroupMembers(id, "王宁")
    await f.service.setMemberRoles(id, group.version, refs[1], ["测试"])
    const request = f.event(group, "assign-role", "请测试同学核对清单")
    request.route.senderId = refs[0]
    await f.service.receive(request)
    await eventually(() => f.client.submitReply.mock.calls.length > 0)
    expect(f.client.submitReply.mock.calls.map(([r]) => r.message)).toEqual([
      { type: "text", content: "请核对清单", mentionMemberRefs: [refs[1]] }
    ])
    expect(directory.searchGroupMembers).toHaveBeenCalledTimes(1)
  })

  it.each(["moved", "expired", "removed", "same role", "name only", "browse", "name after role"])(
    "checks the directory proof when selecting same-turn candidates (%s)", async mode => {
      const valid = mode === "same role" || mode === "name only" || mode === "name after role"
      const f = fixture(async (task, host) => {
        const byRole = mode !== "name only"
        const page = await host.searchGroupMembers(task.id, undefined, byRole ? "" : "王宁", 0, byRole ? "测试" : undefined)
        expect(page.members.some(member => member.memberRef === refs[1])).toBe(true)
        if (mode === "browse" || mode === "name after role")
          await host.searchGroupMembers(task.id, undefined, mode === "browse" ? "" : "王宁", 0)
        host.setReplyMentions(task.id, undefined, true)
        if (mode === "removed" || mode === "expired") {
          f.db.run("UPDATE bot_im_group_members SET last_seen_at=1")
          if (mode === "removed") {
            directory.searchGroupMembers.mockResolvedValueOnce({ members: [members[0]], hasMore: false })
            await expect(host.searchGroupMembers(task.id, undefined, "", 0, "测试")).rejects.toThrow("成员已变化")
          }
        } else {
          await f.service.setMemberRoles(id, group.version, refs[1], mode === "same role" ? ["开发", "测试"] : ["开发"])
          await f.service.setMemberRoles(id, group.version, refs[0], ["测试"])
        }
        const select = () => host.setReplyMentions(task.id, [refs[1]])
        if (valid) expect(select()).toBe(1)
        else {
          expect(select).toThrow("核实")
          expect(host.imChannel.hasReplySelection(task.id)).toBe(false)
        }
        return { state: "completed", result: "请确认" }
      })
      const directory = enable(f.client)
      const group = await f.binding(), id = scoped(group)
      await f.service.searchGroupMembers(id, "")
      await f.service.setMemberRoles(id, group.version, refs[1], ["测试"])
      const request = f.event(group, "fresh-choice", "请确认")
      request.route.senderId = refs[0]
      await f.service.receive(request)
      await eventually(() => f.client.submitReply.mock.calls.length > 0)
      expect(f.client.submitReply.mock.calls.map(([r]) => r.message)).toEqual([
        { type: "text", content: "请确认", ...(valid ? { mentionMemberRefs: [refs[1]] } : {}) }
      ])
      expect(f.errors).toEqual([])
    }
  )

  it("keeps assigned roles on verified inbound messages while the display name is being rechecked", async () => {
    const f = fixture(undefined, undefined, () => false)
    const directory = enable(f.client)
    const group = await f.binding(), id = scoped(group)
    await f.service.searchGroupMembers(id, "")
    await f.service.setMemberRoles(id, group.version, refs[1], ["测试"])
    f.db.run("UPDATE bot_im_group_members SET last_seen_at=1")
    directory.searchGroupMembers.mockResolvedValueOnce({ members: [members[0]], hasMore: false })
    await expect(f.service.searchGroupMembers(id, "", 0, "测试")).rejects.toThrow("成员已变化")
    const request = f.event(group, "renamed", "请核对清单")
    request.route.senderId = refs[1]
    await f.service.receive(request)
    const task = f.store.recentTasks()[0]
    expect(f.host.groupTurnContext(task)).toContain('"businessRoles":["测试"]')
    expect(f.host.groupTurnContext(task)).not.toContain("王宁")
    expect((await f.service.searchGroupMembers(id, "", 0, "测试")).members).toEqual([])
    directory.searchGroupMembers.mockResolvedValueOnce({ members: [{ ...members[1], name: "王新" }], hasMore: false })
    await f.service.searchGroupMembers(id, "王新")
    await f.service.setMemberRoles(id, group.version, refs[1], ["开发"])
    expect(f.host.groupSpeakers(f.bot.id, id, group.version, [task.requestId]).speakers[task.requestId])
      .toMatchObject({ name: "王新", businessRoles: ["开发"], messageRoles: ["测试"] })
  })

  it.each(["王宁", "群昵称"])("uses known sender label %s for presentation without another search", async label => {
    const f = fixture(async (task, host) => {
      expect(host.setReplyMentions(task.id, undefined, true)).toBe(1)
      return { state: "completed", result: "@" + label + " 请转告 @王宁" }
    })
    const directory = enable(f.client)
    const group = await f.binding()
    f.store.imGateway.cacheGroupMembers(scoped(group), group.version, [{ ...members[1], nickname: "群昵称" }])
    const request = f.event(group, "sender-label", "提醒我")
    request.route.senderId = refs[1]
    await f.service.receive(request)
    await eventually(() => f.client.submitReply.mock.calls.length > 0)
    expect(f.client.submitReply.mock.calls.map(([r]) => r.message)).toEqual([
      { type: "text", content: "请转告 @王宁", mentionMemberRefs: [refs[1]] }
    ])
    expect(directory.searchGroupMembers).not.toHaveBeenCalled()
    expect(f.errors).toEqual([])
  })

  it("persists the exact selection once, does not mention on later segments, and rejects unsupported sends", async () => {
    const f = fixture()
    const group = await f.binding()
    const id = scoped(group)
    const post = (to: string[], intent: "group" | "app" = "group") =>
      f.host.sendImConversation(f.bot.id, id, "one-post", "分段".repeat(2000), intent, [], undefined, undefined, to, to.map(() => "王宁"))
    expect(() => post(refs)).toThrow("未启用")
    const directory = enable(f.client)
    expect(() => post(refs, "app")).toThrow("重新选择成员")
    expect(() => post([refs[0],refs[0]])).toThrow("不重复")
    expect(() => post(["姓名"])).toThrow()
    await expect(f.service.searchGroupMembers(scoped(await f.binding("dm")), "")).rejects.toThrow("连接已变化")
    expect(directory.searchGroupMembers).not.toHaveBeenCalled()
    post(refs)
    post(refs)
    expect(() => post([refs[1]])).toThrow("另一条")
    await eventually(() => f.client.submitReply.mock.calls.length >= 3)
    const sent = f.client.submitReply.mock.calls.map(([reply]) => reply)
    expect(f.host.imConversationHistory(f.bot.id, id).items.find(item => item.fromApp)?.mentionLabels).toEqual(["王宁","王宁"])
    expect(sent[0].segment.count).toBeGreaterThan(1)
    expect(sent[0].message.mentionMemberRefs).toEqual(refs)
    expect(sent.slice(1).every(reply => !reply.message.mentionMemberRefs)).toBe(true)
    expect(sent.every(reply => reply.conversationKey === group.conversationKey)).toBe(true)
    expect(f.db.exec("SELECT mention_refs_json FROM bot_im_outbox WHERE delivery_kind='app_message'")[0].values)
      .toEqual([[JSON.stringify({ mentionMemberRefs: refs, labels: ["王宁","王宁"] })]])
  })

  it.each(["manual", "key_updates", "sync_conversation"] as const)(
    "only reminds each App-selected member on the original post (%s)", async mode => {
      const f = fixture(async (task, host) => {
        if (task.message === "核对") {
          await host.searchGroupMembers(task.id, undefined, "王宁", 0)
          // The Bot independently selected both people with the same name.
          host.setReplyMentions(task.id, refs)
          return { state: "completed", result: "核对完毕" }
        }
        return { state: "completed", result: "后续回复" }
      })
      enable(f.client)
      const group = await f.binding(), dm = await f.binding("dm")
      const id = scoped(group)
      await f.host.movePersonal(dm, { id, version: group.version })
      f.host.setGroupPublicationMode(f.bot.id, id, mode)
      const full = mode === "sync_conversation"
      f.host.sendImConversation(f.bot.id, id, "once", "核对", full ? "sync" : "group",
        [], undefined, undefined, [refs[0]], ["王宁"])
      const sent = (key: string | null) => f.client.submitReply.mock.calls.map(([r]) => r)
        .filter(reply => reply.conversationKey === key).map(reply => reply.message)
      await eventually(() => sent(group.conversationKey).length === 2 && sent(dm.conversationKey).length === 1)
      expect(sent(group.conversationKey).map(m => m.mentionMemberRefs)).toEqual([[refs[0]], [refs[1]]])
      expect(sent(dm.conversationKey)).toEqual([{ type: "text", content: "核对完毕" }])
      expect(f.store.imGateway.publicationMode(id)).toBe(mode)

      // Exercise the DM-first ordering without relying on the speed of the test runner.
      const groupPost = Promise.withResolvers<void>()
      if (full) f.client.submitReply.mockImplementation(async reply => {
        if (reply.conversationKey === group.conversationKey) await groupPost.promise
        return { state: "accepted" }
      })
      try {
        f.host.sendImConversation(f.bot.id, id, "next", "下一条", full ? "sync" : "app")
        await eventually(() => sent(dm.conversationKey).length === 2)
      } finally {
        groupPost.resolve()
      }
      await waitForDelivery(f.service, group, dm)
      expect(sent(dm.conversationKey).slice(1)).toEqual([{ type: "text", content: "后续回复" }])
      expect(sent(group.conversationKey).slice(2)).toEqual(full ? [
        { type: "text", content: APP_GROUP_MESSAGE_PREFIX + "下一条" },
        { type: "text", content: "后续回复" }
      ] : [])
      expect(f.errors).toEqual([])
    }
  )

  it("fails explicitly when a selected member has left instead of sending the message as plain text", async () => {
    const f = fixture()
    enable(f.client)
    const group = await f.binding()
    const id = scoped(group)
    f.client.submitReply.mockRejectedValueOnce(new ImGatewayCommandError("member left", {
      reasonCode: "GROUP_MEMBER_NOT_FOUND", permanent: true
    }))
    f.host.sendImConversation(f.bot.id, id, "member-left", "请核对", "group", [], undefined, undefined, refs)
    const record = () => f.host.imConversationHistory(f.bot.id, id).items.find(item => item.fromApp)
    await eventually(() => record()?.state === "blocked")
    expect(record()?.mentionError).toContain("未发送")
    const body = f.client.submitReply.mock.calls.filter(([reply]) => reply.message.content.includes("来自 App 的消息"))
    expect(body).toHaveLength(1)
    expect(body[0][0].message.mentionMemberRefs).toEqual(refs)
  })

  it.each([true, false])("notifies only the originating member on published task results, negotiated=%s", async negotiated => {
    const f = fixture(undefined, undefined, () => false)
    if (negotiated) enable(f.client)
    const binding = await f.binding()
    const target = scoped(binding)
    const e = f.event(binding, "report-event")
    e.route.senderId = refs[0]
    await f.service.receive(e)
    const parent = f.store.recentTasks().find(t => t.mockSource?.eventId)!
    f.store.transition(parent.id, "running")
    const { task, work } = f.store.createWork(
      { botId: f.bot.id, operationId: "report", title: "报告", goal: "整理报告" },
      { taskId: parent.id, key: "report", callId: "report" }
    )
    const scope = f.store.desktopWorkGroup(f.bot.id, target).scope
    const packet = { id: "report", botId: f.bot.id, workId: work.id, workThreadId: work.threadId,
      incarnation: "original", requestTaskId: parent.id, executionTaskId: task.id, sourceCreatedAt: 1,
      kind: "reported" as const, summary: "报告", attachments: [] }
    f.store.im.publishGroupPacket(packet, { kind: "reply", source: parent.mockSource! }, "任务已完成")
    f.store.im.publishGroupPacket({ ...packet, id: "manual", executionTaskId: "next" },
      { kind: "share", source: scope, publicWorkId: null }, "手动分享")
    await eventually(() => f.client.submitReply.mock.calls.length === 2)
    const [report, shared] = f.client.submitReply.mock.calls.map(([reply]) => reply.message)
    if (negotiated) expect(report).toMatchObject({ mentionMemberRefs: [refs[0]], mentionOriginEventId: "report-event" })
    else expect(report).toEqual({ type: "text", content: "任务已完成" })
    expect(shared).toEqual({ type: "text", content: "手动分享" })
  })

  it("keeps the current group's public @ and Markdown together on the final reply", async () => {
    const body = "## 发布清单\n\n| 模块 | 结果 |\n| --- | --- |\n| 登录 | 通过 |"
    let receipt: unknown, queuedDuringSelection: unknown
    const f = fixture(async (task, host, signal) => {
      await host.searchGroupMembers(task.id, undefined, "王宁", 0)
      const tool = createBotSetReplyMentionsTool(task, () => host, signal)
      expect(tool.name).toBe("bot_set_reply_mentions")
      const result = await tool.invoke({ mentionMemberRefs: refs })
      receipt = JSON.parse(String(result))
      queuedDuringSelection = f.db.exec("SELECT id FROM bot_im_outbox")[0].values
      return { state: "completed", result: body }
    })
    enable(f.client)
    f.client.supportsMarkdownReplies.mockReturnValue(true)
    const group = await f.binding()
    await f.service.receive(f.event(group, "native-at", "请通知群成员"))
    const wire = () => f.client.submitReply.mock.calls.map(([r]) => r)
    await eventually(() => wire().length >= 2)
    expect(wire().map(r => r.message)).toEqual([
      { type: "text", content: "发布清单", mentionMemberRefs: refs },
      { type: "markdown", content: body }
    ])
    expect(wire().every(r => r.conversationKey === group.conversationKey)).toBe(true)
    expect(receipt).toMatchObject({ kind: "bot-reply-mentions", state: "configured", count: 2 })
    expect(queuedDuringSelection).toEqual([])
    expect(f.db.exec("SELECT delivery_kind FROM bot_im_outbox")[0].values).toEqual([["final"]])
    expect(f.errors).toEqual([])
  })

  it("addresses the actual inbound author without a directory search, then forgets the selection", async () => {
    const f = fixture(async (task, host, signal) => {
      if (task.message === "提醒") {
        expect(task.mockSource!.senderId).not.toBe(refs[1])
        const tool = createBotSetReplyMentionsTool(task, () => host, signal)
        expect(JSON.parse(String(await tool.invoke({ includeSender: true })))).toMatchObject({ state: "configured", count: 1 })
        expect(f.client.submitReply).not.toHaveBeenCalled()
      }
      return { state: "completed", result: "收到" }
    })
    const dir = enable(f.client)
    const group = await f.binding()
    const first = f.event(group, "direct", "提醒")
    first.route.senderId = refs[1]
    await f.service.receive(first)
    await eventually(() => f.client.submitReply.mock.calls.length === 1)
    await f.service.receive(f.event(group, "plain", "普通问题"))
    await eventually(() => f.client.submitReply.mock.calls.length === 2)
    expect(dir.searchGroupMembers).not.toHaveBeenCalled()
    expect(f.client.submitReply.mock.calls.map(([m]) => m.message)).toEqual([
      { type: "text", content: "收到", mentionMemberRefs: [refs[1]] },
      { type: "text", content: "收到" }
    ])
    expect(f.errors).toEqual([])
  })

  it.each(["replace", "clear", "failed"])("applies only a successful turn's last selection (%s)", async mode => {
    const f = fixture(async (task, host) => {
      expect(() => host.setReplyMentions(task.id, [refs[0]])).toThrow("核实")
      expect(() => host.setReplyMentions(task.id, undefined, true)).toThrow("发信人")
      await host.searchGroupMembers(task.id, undefined, "王宁", 0)
      expect(() => host.setReplyMentions(task.id, [refs[0], refs[0]])).toThrow("重复")
      expect(() => host.publishGroupMessage(task.id, "legacy", "不应即时发群", undefined, "zhaohu")).toThrow("对应的招乎群")
      host.setReplyMentions(task.id, refs)
      if (mode === "failed") return { state: "failed", error: "模型出错" }
      host.setReplyMentions(task.id, mode === "clear" ? [] : [refs[1]])
      return { state: "completed", result: "已确认" }
    })
    enable(f.client)
    await f.service.receive(f.event(await f.binding(), "selection", "核实"))
    await eventually(() => f.client.submitReply.mock.calls.length === 1)
    const sent = f.client.submitReply.mock.calls[0][0]
    expect(sent.deliveryId).toMatch(/^mock-reply-/)
    expect(sent.message.mentionMemberRefs).toEqual(mode === "replace" ? [refs[1]] : undefined)
    expect(f.store.getTask(f.calls[0].id).state).toBe(mode === "failed" ? "failed" : "completed")
    if (mode === "failed") expect(sent.message.content).toContain("模型出错")
    else expect(sent.message.content).toBe("已确认")
  })

  it.each(["unverified", "malformed", "no-sender", "unauthorized", "corrected"])(
    "never reuses stale recipients after a replacement (%s)", async mode => {
      const f = fixture(async (task, host, signal) => {
        await host.searchGroupMembers(task.id, undefined, "王宁", 0)
        const select = createBotSetReplyMentionsTool(task, () => host, signal)
        await select.invoke({ mentionMemberRefs: [refs[0]] })
        const args = mode === "no-sender" ? { includeSender: true }
          : { mentionMemberRefs: [mode === "unverified" ? "c".repeat(64) : "invalid"] }
        const rejected = await select.invoke({ type: "tool_call", id: "change", name: select.name, args },
          mode === "unauthorized" ? { metadata: { [HOOK_AGENT_OWNER_METADATA_KEY]: "child" } } : {})
        expect(rejected.status).toBe("error")
        expect(host.imChannel.hasReplySelection(task.id)).toBe(mode === "unauthorized")
        if (mode === "corrected") await select.invoke({ mentionMemberRefs: [refs[1]] })
        return { state: "completed", result: "核对信息" }
      })
      enable(f.client)
      await f.service.receive(f.event(await f.binding(), "replace-invalid", "请核对"))
      await eventually(() => f.client.submitReply.mock.calls.length > 0)
      expect(f.client.submitReply.mock.calls.map(([r]) => r.message)).toEqual([{
        type: "text", content: "核对信息",
        ...(mode === "unauthorized" ? { mentionMemberRefs: [refs[0]] } :
          mode === "corrected" ? { mentionMemberRefs: [refs[1]] } : {})
      }])
      expect(f.errors).toEqual([])
    }
  )

  it.each(["direct", "repair", "upgraded repair"])("binds sender and directory proofs to the latest injected instruction (%s)", async mode => {
    const repair = mode !== "direct"
    const expected = repair ? [{ ...members[0], businessRoles: ["产品"] }, { ...members[1], businessRoles: ["开发"] }] : members
    const allowInjection = Promise.withResolvers<void>()
    const finish = Promise.withResolvers<void>()
    const directory = Promise.withResolvers<{ members: typeof members; hasMore: boolean }>()
    let workId = "", runId = "", childId = "", ready = false
    const f = fixture(async (task, host) => {
      const source = { taskId: task.id, callId: "call", key: "call" }
      if (repair) {
        if (task.origin.kind === "work_result") {
          if (task.origin.review?.phase === "review") {
            const draft = host.workResultReview(task.id)!.outcome.text === "草稿"
            const result = host.commitWorkResultReview(task.id, draft
              ? { kind: "repair", gap: "缺少明细", instruction: "补充明细", evidenceIds: [] }
              : { kind: "ready", summary: "核对完毕", evidenceIds: [] }, [])
            expect(result.state).toBe(draft ? "repair" : "publish")
          } else expect(host.acknowledgeWorkResultPublication(task.id)).toBe(true)
          return { state: "completed" }
        }
        host.recordPreparedInput(task.id, task.id, task.message)
        if (task.origin.kind === "work" && task.origin.dispatch === "repair") {
          if (mode === "upgraded repair") f.db.run(
            "UPDATE bot_work_items SET work_review_json=json_remove(work_review_json,'$.replyInput') WHERE id=?", [task.workId!])
          const page = await host.searchGroupMembers(task.id, undefined, "王宁", 0)
          expect(page.members).toEqual([expected[0], { ...expected[1], isSender: true }])
          const facts = host.groupTurnContext(task)
          expect(facts).toContain('"source":"task"')
          expect(facts).toContain('"originalRequester"')
          expect(facts).toContain('"businessRoles":["开发"]')
          expect(facts).toContain('"businessRoles":["产品"]')
          expect(facts.indexOf('["开发"]')).toBeLessThan(facts.indexOf('["产品"]'))
          expect(host.setReplyMentions(task.id, undefined, true)).toBe(1)
          return { state: "completed", result: "已补充明细" }
        }
        if (task.workId) expect(host.armWorkResultReview(task.id, "steer-repair", true)).toBe(true)
      }
      if (task.workId) {
        runId = task.id
        const initial = await host.searchGroupMembers(runId, undefined, "王宁", 0)
        expect(initial.members).toEqual([{ ...expected[0], isSender: true }, expected[1]])
        host.setReplyMentions(runId, undefined, true)
        dir.searchGroupMembers.mockReturnValueOnce(directory.promise)
        const lookup = host.searchGroupMembers(runId, undefined, "王宁", 0)
        host.onSteeringReady(runId)
        ready = true
        await finish.promise
        directory.resolve({ members, hasMore: false })
        await expect(lookup).rejects.toThrow("指令已变化")
        expect(host.imChannel.hasReplySelection(runId)).toBe(false)
        expect(() => host.setReplyMentions(runId, [refs[0]])).toThrow("核实")
        const next = await host.searchGroupMembers(runId, undefined, "王宁", 0)
        expect(next.members).toEqual([expected[0], { ...expected[1], isSender: true }])
        host.setReplyMentions(runId, undefined, true)
        return { state: "completed", result: repair ? "草稿" : "核对完毕" }
      }
      if (!workId) {
        const created = await host.createWork({ botId: task.botId, operationId: "check", title: "核对", goal: "核对" },
          repair ? { ...source, delivery: { review: "independent" } } : source)
        workId = created.work.id
      } else childId = host.sendWork(source, workId, "核对完提醒我").id
      return { state: "completed", result: "收到" }
    })
    f.steering.hasPendingWorkCommit = () => true
    f.steering.steer = async (_, inject) => { await allowInjection.promise; return inject() }
    const dir = enable(f.client)
    const group = await f.binding()
    if (repair) {
      await f.service.searchGroupMembers(scoped(group), "")
      await f.service.setMemberRoles(scoped(group), group.version, refs[0], ["产品"])
      await f.service.setMemberRoles(scoped(group), group.version, refs[1], ["开发"])
    }
    const first = f.event(group, "from-a", "核对时提醒我")
    first.route.senderId = refs[0]
    const second = f.event(group, "from-b", "核对完提醒我")
    second.route.senderId = refs[1]
    try {
      await f.service.receive(first)
      await eventually(() => ready && !!workId)
      await f.service.receive(second)
      await eventually(() => !!childId)
      expect(f.store.getTask(childId).state).toBe("queued")
      expect(f.host.imChannel.hasReplySelection(runId)).toBe(true)
      allowInjection.resolve()
      await eventually(() => f.store.getTask(childId).injectedInto === runId)
      finish.resolve()
      await eventually(() => f.client.submitReply.mock.calls.some(([r]) => r.message.content.includes("核对完毕")))
      expect(f.client.submitReply.mock.calls.map(([r]) => r.message).filter(m => m.mentionMemberRefs))
        .toEqual([{ type: "text", content: repair ? expect.stringContaining("核对完毕") : "核对完毕", mentionMemberRefs: [refs[1]] }])
      expect(f.store.getTask(childId).state).toBe("completed")
      expect(f.errors).toEqual([])
    } finally {
      allowInjection.resolve()
      finish.resolve()
    }
  })

  it("combines the verified sender and selected people without ever addressing the same person twice", async () => {
    const f = fixture(async (task, host) => {
      const page = await host.searchGroupMembers(task.id, undefined, "王宁", 0)
      expect(page.members).toEqual([members[0], { ...members[1], isSender: true }])
      expect(host.setReplyMentions(task.id, refs, true)).toBe(2)
      return { state: "completed", result: "请核对，另一个问题的答案是 5。" }
    })
    enable(f.client)
    const request = f.event(await f.binding(), "selection", "提醒大家")
    request.route.senderId = refs[1]
    await f.service.receive(request)
    await eventually(() => f.client.submitReply.mock.calls.length === 1)
    expect(f.client.submitReply.mock.calls[0][0].message).toEqual({
      type: "text", content: "请核对，另一个问题的答案是 5。", mentionMemberRefs: refs
    })
  })

  it.each(["pending", "sent", "same-recipients", "other-recipients", "plain", "different-body"])(
    "coalesces a concurrent share only when its delivery covers the final reply (%s)", async mode => {
      const f = fixture(undefined, undefined, () => false)
      enable(f.client)
      const group = await f.binding()
      await f.service.receive(f.event(group, "shared", "请核对"))
      const task = f.store.transition(f.store.recentTasks()[0].id, "running")
      const source = task.mockSource!
      const text = "已请相关人员核查。"
      if (mode !== "plain") f.store.im.setReplyMentions(task, refs)
      f.store.im.publishStage(task.botId, source, { threadId: task.threadId, messageId: "stage" }, {
        taskId: task.id, summary: text, replyBinding: { id: source.bindingId, version: source.grantVersion }
      })
      if (mode === "same-recipients" || mode === "other-recipients") {
        // Retained pre-upgrade posts can already have recipients in a different order.
        const previous = mode === "same-recipients" ? [...refs].reverse() : [refs[1]]
        f.db.run("UPDATE bot_im_outbox SET delivery_kind='mention:old',mention_refs_json=? WHERE source_task_id=?",
          [JSON.stringify({ mentionMemberRefs: previous }), task.id])
      }
      if (mode === "sent" || mode.endsWith("-recipients")) {
        const post = f.host.beginImDelivery("text")!
        expect(post.text).toBe(text)
        f.host.settleImDelivery(post.id, "accepted")
      }
      const different = mode === "different-body"
      f.store.settle(task.id, "completed", null, different ? "新回复" : text)
      const covered = mode === "same-recipients"
      const count = covered ? 0 : different ? 2 : 1
      if (count) await eventually(() => f.client.submitReply.mock.calls.length >= count)
      const sent = f.client.submitReply.mock.calls.map(([r]) => r.message)
      expect(sent).toEqual(covered ? [] : [
        ...(different ? [{ type: "text", content: text }] : []),
        { type: "text", content: different ? "新回复" : text, ...(mode === "plain" ? {} : { mentionMemberRefs: refs }) }
      ])
      expect(f.db.exec("SELECT im_reply_mentions_json FROM bot_tasks WHERE id=?", [task.id])[0].values).toEqual([[null]])
      expect(f.db.exec("SELECT count(*) FROM bot_im_outbox WHERE source_task_id=?", [task.id])[0].values)
        .toEqual([[different || mode === "sent" || mode === "other-recipients" ? 2 : 1]])
      expect(f.errors).toEqual([])
    }
  )

  it.each(["automatic", "clear", "invalid"])("keeps implicit work reminders separate from explicit choices (%s)", async mode => {
    const f = fixture(async (task, host) => {
      if (!task.workId) {
        await host.createWork({ botId: task.botId, operationId: "check", title: "任务", goal: "任务" },
          { taskId: task.id, callId: "call", key: "check" })
        return { state: "completed", result: "收到" }
      }
      if (mode !== "automatic") {
        host.setReplyMentions(task.id, undefined, true)
        if (mode === "invalid") expect(() => host.setReplyMentions(task.id, [refs[1]])).toThrow("核实")
        else host.setReplyMentions(task.id, [])
      }
      return { state: "completed", result: "任务结果" }
    })
    enable(f.client)
    const request = f.event(await f.binding(), "work-request", "请核对")
    request.route.senderId = refs[0]
    await f.service.receive(request)
    const answer = () => f.client.submitReply.mock.calls.find(([r]) => r.message.content === "任务结果")?.[0].message
    await eventually(() => !!answer())
    expect(answer()).toEqual({ type: "text", content: "任务结果",
      ...(mode === "automatic" ? { mentionMemberRefs: [refs[0]], mentionOriginEventId: "work-request" } : {}) })
    expect(f.errors).toEqual([])
  })

  it.each(["normal", "another group", "manual during review"])(
    "delivers a sidebar task's reviewed reply to its selected group members (%s)", async mode => {
      const finalText = "请核对账单。"
      const f = fixture(async (task, host, signal) => {
        const { origin } = task
        if (origin.kind === "user") {
          host.recordPreparedInput(task.id, task.id, task.message)
          expect(host.armWorkResultReview(task.id, "group-work", true)).toBe(true)
          await host.searchGroupMembers(task.id, undefined, "王宁", 0)
          const tool = createBotSetReplyMentionsTool(task, () => host, signal)
          expect(JSON.parse(String(await tool.invoke({ mentionMemberRefs: [refs[1]] })))).toMatchObject({
            state: "configured", count: 1
          })
          return { state: "completed", result: "核对草稿" }
        }
        if (origin.kind === "work_result" && origin.review?.phase === "review") {
          if (mode !== "normal") {
            const target = scoped(mode === "another group" ? other : group)
            host.setGroupPublicationMode(f.bot.id, target, "manual")
            host.setGroupPublicationMode(f.bot.id, target, "key_updates")
          }
          host.commitWorkResultReview(task.id, null, [], [], undefined, { messageId: "reviewed", finalText })
        } else if (origin.kind === "work_result" && origin.review?.phase === "publish") {
          expect(host.acknowledgeWorkResultPublication(task.id)).toBe(true)
        }
        return { state: "completed", result: finalText }
      })
      enable(f.client)
      const group = await f.binding(), other = await f.binding()
      const created = await f.host.createWork({ botId: f.bot.id, imConversationId: scoped(group),
        operationId: "group-work", title: "核对", goal: "请核对账单并提醒群成员" })
      expect(created.task.mockSource?.desktopWorkId).toBe(created.work.id)
      await eventually(() => f.client.submitReply.mock.calls.length > 0)
      expect(f.client.submitReply.mock.calls.map(([r]) => [r.conversationKey, r.message])).toEqual([
        [group.conversationKey, { type: "text", content: finalText,
          ...(mode === "manual during review" ? {} : { mentionMemberRefs: [refs[1]] }) }]
      ])
      expect(f.db.exec("SELECT im_reply_mentions_json FROM bot_tasks WHERE id=?", [created.task.id])[0].values).toEqual([[null]])
      expect(f.errors).toEqual([])
    }
  )

  it.each(["pending", "failed", "late acceptance"] as const)(
    "withdraws addressed work on stop without losing an actual receipt (%s)", async phase => {
      const f = fixture(undefined, undefined, () => false)
      const group = await f.binding()
      const id = scoped(group)
      const app = f.store.sendAppGroupConversation(f.bot.id, id, "private", "核对后提醒王宁", "app")
      f.store.transition(app.id, "running")
      f.store.recordPreparedInput(app.id, app.message)
      const { work, task } = f.store.createWork({ botId: f.bot.id, operationId: "check", title: "核对", goal: "核对" },
        { taskId: app.id, key: "check", callId: "check" })
      f.store.transition(app.id, "completed")
      const execution = f.store.transition(task.id, "running")
      f.store.im.setReplyMentions(execution, [refs[1]])
      f.store.settle(task.id, "completed", null, "已核对")
      const entry = () => f.service.history(f.bot.id, group.id).items.find(row => row.text === "已核对")!
      expect(entry().state).toBe("pending")
      const receipt = entry().id
      if (phase !== "pending") expect(f.store.im.beginDelivery("text")?.id).toBe(receipt)
      if (phase === "failed") {
        f.store.im.delivered(receipt, "failed", "PLATFORM_PERMANENT_FAILURE", { attempt: 0, segments: ["已核对"] })
        expect(entry().canRetryText).toBe(true)
      }
      f.store.stopWorkDispatch(f.bot.id, work.id)
      if (phase === "late acceptance") f.store.im.delivered(receipt, "accepted")
      expect(entry().state).toBe(phase === "pending" ? "blocked" : phase === "failed" ? "failed" : "accepted")
      expect(entry().canRetryText).not.toBe(true)
      expect(() => f.host.retryImGroupText(f.bot.id, id, receipt)).toThrow()
      expect(f.store.im.beginDelivery("text")).toBeNull()
    }
  )

  it.each(["clear", "direct", "reviewed", "re-enable", "implicit"])(
    "withdraws only pending explicit work mentions when switching to manual (%s)", async mode => {
      const result = "核对完毕"
      let cleared: unknown
      const f = fixture(async (task, host, signal) => {
        const { origin } = task
        if (origin.kind === "mock") {
          host.recordPreparedInput(task.id, task.id, task.message)
          await host.createWork({ botId: task.botId, operationId: "check", title: "核对", goal: "核对" },
            { taskId: task.id, callId: "call", key: "check" })
          return { state: "completed", result: "收到" }
        }
        if (origin.kind === "work") {
          if (mode === "reviewed") {
            host.recordPreparedInput(task.id, task.id, task.message)
            expect(host.armWorkResultReview(task.id, "manual-review", true)).toBe(true)
          }
          if (mode !== "implicit") {
            await host.searchGroupMembers(task.id, undefined, "王宁", 0)
            host.setReplyMentions(task.id, [refs[1]])
          }
          host.setGroupPublicationMode(f.bot.id, scoped(group), "manual")
          expect(() => host.setReplyMentions(task.id, [refs[1]])).toThrow("已授权")
          if (mode === "clear") {
            const tool = createBotSetReplyMentionsTool(task, () => host, signal)
            const receipt = await tool.invoke({ type: "tool_call", name: tool.name, id: "clear", args: { mentionMemberRefs: [] } })
            cleared = JSON.parse(String(receipt.content))
          }
          if (mode === "re-enable") host.setGroupPublicationMode(f.bot.id, scoped(group), "sync_conversation")
        } else if (origin.kind === "work_result" && origin.review?.phase === "review") {
          host.commitWorkResultReview(task.id, null, [], [], undefined, { messageId: "reviewed", finalText: result })
        } else if (origin.kind === "work_result" && origin.review?.phase === "publish") {
          expect(host.acknowledgeWorkResultPublication(task.id)).toBe(true)
        }
        return { state: "completed", result }
      })
      enable(f.client)
      const group = await f.binding()
      const request = f.event(group, "work-mode", "核对账单")
      request.route.senderId = refs[0]
      await f.service.receive(request)
      const answers = () => f.client.submitReply.mock.calls.map(([r]) => r.message).filter(m => m.content === result)
      await eventually(() => f.client.submitReply.mock.calls.length >= 2)
      if (mode === "clear") expect(cleared).toMatchObject({ state: "cleared", count: 0 })
      expect(answers()).toEqual([{ type: "text", content: result,
        ...(mode === "implicit" ? { mentionMemberRefs: [refs[0]], mentionOriginEventId: "work-mode" } : {}) }])
      expect(f.errors).toEqual([])
    }
  )

  it.each(["queued", "attempted", "frozen", "other group", "conversation", "legacy"])(
    "removes only unattempted work recipients and keeps the original body (%s)", async mode => {
      const f = fixture(undefined, undefined, () => false)
      enable(f.client)
      const group = await f.binding(), other = await f.binding()
      const inbound = f.event(group, "pending", "请核对")
      inbound.route.senderId = refs[0]
      await f.service.receive(inbound)
      const parent = f.store.transition(f.store.recentTasks()[0].id, "running")
      const task = mode === "conversation" ? parent : f.store.transition(f.store.createWork(
        { botId: f.bot.id, operationId: "pending", title: "核对", goal: "核对" },
        { taskId: parent.id, key: "pending", callId: "pending" }
      ).task.id, "running")
      f.store.im.setReplyMentions(task, [refs[1]], ["王宁"])
      if (mode === "legacy") {
        // Simulate an old client which stored the mode without withdrawing its selections.
        f.db.run("UPDATE bot_im_bindings SET publication_mode='manual' WHERE id=?", [scoped(group)])
      }
      f.store.settle(task.id, "completed", null, "核对结果")
      const id = `mock-reply-${task.id}`
      if (mode === "attempted" || mode === "frozen") {
        expect(f.host.beginImDelivery("text")?.id).toBe(id)
        if (mode === "frozen") {
          f.store.im.saveMentionPlan(id, { segments: ["核对结果"], mentionLayout: "text", attempt: 0 })
          f.store.im.recover()
        } else f.host.settleImDelivery(id, "pending")
      }
      if (mode !== "legacy") f.host.setGroupPublicationMode(f.bot.id, scoped(mode === "other group" ? other : group), "manual")
      const delivery = f.db.exec("SELECT state,text,json_extract(mention_refs_json,'$.mentionMemberRefs[0]') FROM bot_im_outbox WHERE id=?", [id])
      expect(delivery[0].values).toEqual([["pending", "核对结果", mode === "queued" || mode === "legacy" ? null : refs[1]]])
    }
  )

  it.each([
    ["early", "group"], ["late", "group"], ["upgrade", "group"],
    ["early", "app"], ["late", "app"], ["upgrade", "app"],
    ["same", "app"], ["same", "dm"], ["same", "group"], ["draft only", "app"],
    ["duplicate draft", "app"], ["duplicate draft", "dm"]
  ])("a draft must not consume the final reminder even when delayed (%s, %s)", async (when, source) => {
    const f = fixture(undefined, undefined, () => false)
    enable(f.client)
    const binding = await f.binding()
    const instruction = "先发初稿，正式报告完成时提醒王宁"
    if (source === "app") f.host.sendImConversation(f.bot.id, scoped(binding), "private-draft", instruction, "app")
    else if (source === "dm") {
      const dm = await f.binding("dm")
      await f.host.movePersonal(dm, { id: scoped(binding), version: binding.version })
      await f.service.receive(f.event(dm, "dm-draft", instruction))
    } else {
      const inbound = f.event(binding, "early-draft", instruction)
      inbound.route.senderId = refs[0]
      await f.service.receive(inbound)
    }
    const { store, bot } = f
    const parent = store.recentTasks()[0]
    store.transition(parent.id, "running")
    store.recordPreparedInput(parent.id, parent.message)
    const { task } = store.createWork({ botId: bot.id, title: "报告", goal: "报告", operationId: "draft" },
      { taskId: parent.id, key: "draft", callId: "draft", delivery: { allowInterim: true, requiredFiles: ["report.md"] } })
    store.transition(parent.id, "completed")
    const execution = store.transition(task.id, "running")
    store.recordPreparedInput(task.id, task.message)
    expect(store.armWorkResultReview(task.id, "report", false, true)).toBe(true)
    const draft = { name: "report.md", filePath: "/work/report.md", attachmentPath: "/saved/v1/report.md", size: 8 }
    store.recordWorkResultEvidence(task.id, { callId: "draft", files: [draft], assistantMessageId: "draft" })
    store.markWorkDelivery(task.id, "draft", { interim: true })
    const next = (phase: "review" | "publish") => {
      store.flushReplies()
      const entry = store.recentTasks().find(t => t.origin.kind === "work_result" && t.origin.review?.phase === phase && t.state === "queued")!
      return store.transition(entry.id, "running")
    }
    const publish = () => {
      const entry = next("publish")
      expect(store.acknowledgeWorkResultPublication(entry.id)).toBe(true)
      store.settle(entry.id, "completed", null)
    }
    if (when === "upgrade") f.db.run(`UPDATE bot_work_commands
      SET receipt=json_remove(receipt,'$.deliveryPhase')
      WHERE command_id GLOB 'publication:work-result-publication-*-draft-*'`)
    if (when === "early") publish()
    store.im.setReplyMentions(execution, [refs[1]], ["王宁"])
    const final = when === "same" ? draft : { ...draft, attachmentPath: "/saved/v2/report.md" }
    if (when === "duplicate draft") {
      store.recordWorkResultEvidence(task.id, { callId: "duplicate", files: [draft], assistantMessageId: "duplicate" })
      store.markWorkDelivery(task.id, "duplicate", { interim: true })
    } else if (when !== "draft only") {
      store.recordWorkResultEvidence(task.id, { callId: "final", files: [final], assistantMessageId: "final" })
    }
    store.settle(task.id, "completed", null, "正式报告")
    if (when !== "early") publish()
    const review = next("review")
    const selected = when === "same" ? [{ sourceTaskId: task.id, callId: "final", fileIndex: 0 }] : []
    store.commitWorkResultReview(review.id, null, selected, [], undefined, {
      messageId: "answer", finalText: "正式报告", filesSelected: selected.length ? true : undefined
    })
    store.settle(review.id, "completed", null)
    publish()
    if (source !== "group") {
      const replies = f.db.exec(`SELECT text,json_extract(mention_refs_json,'$.mentionMemberRefs[0]'),
        json_extract(files_json,'$.files[0].attachmentPath') FROM bot_im_outbox
        WHERE binding_id=? ORDER BY rowid`, [scoped(binding)])[0].values
      expect(replies).toEqual([["正式报告", refs[1], null],
        ...(when === "draft only" || when === "duplicate draft" ? [] : [["", null, final.attachmentPath]])])
      return
    }
    const reports = f.db.exec(`SELECT json_extract(mention_refs_json,'$.mentionMemberRefs[0]') FROM bot_im_outbox
      WHERE delivery_kind GLOB 'report:*' ORDER BY rowid`)[0].values
    expect(reports).toEqual([[refs[0]], [refs[1]]])
    if (when === "same") expect(f.db.exec("SELECT count(*) FROM bot_im_outbox WHERE files_json IS NOT NULL")[0].values).toEqual([[1]])
  })

  it.each([false, true])("a new instruction replaces the prior reply scope only after entering the same work (repair=%s)", async repair => {
    const f = fixture(undefined, undefined, () => false)
    enable(f.client)
    const group = await f.binding()
    const request = f.event(group, "new-instruction", "核对并提醒")
    request.route.senderId = refs[0]
    await f.service.receive(request)
    const { store, bot } = f
    const parent = store.transition(store.recentTasks()[0].id, "running")
    store.recordPreparedInput(parent.id, parent.message)
    const { work, task } = store.createWork({ botId: bot.id, operationId: "first", title: "核对", goal: "核对" },
      { taskId: parent.id, key: "first", callId: "first" })
    store.transition(parent.id, "completed")
    const execution = store.transition(task.id, "running")
    store.recordPreparedInput(task.id, task.message)
    expect(store.armWorkResultReview(task.id, "inbox", false, true)).toBe(true)
    store.im.setReplyMentions(execution, [refs[1]])
    const next = f.host.send({ botId: bot.id, workId: work.id, requestId: "new", message: "调整要求" })
    store.settle(task.id, "completed", null, "第一版")
    const count = () => f.db.exec("SELECT count(*) FROM bot_tasks WHERE im_reply_mentions_json IS NOT NULL")[0].values
    expect(count()).toEqual([[1]])
    store.transition(next.id, "running")
    store.recordPreparedInput(next.id, next.message)
    expect(store.armWorkResultReview(next.id, "inbox", false, true)).toBe(true)
    expect(count()).toEqual([[0]])
    store.settle(next.id, "completed", null, "第二版")
    store.flushReplies()
    const review = store.recentTasks().find(t => t.origin.kind === "work_result" && t.origin.review?.phase === "review" && t.state === "queued")!
    store.transition(review.id, "running")
    expect(store.replyInstructionSource(store.getTask(next.id))).toBeUndefined()
    if (repair) {
      const decision = store.commitWorkResultReview(review.id, {
        kind: "repair", gap: "缺少明细", instruction: "补充明细", evidenceIds: []
      }, [])
      expect(decision.state).toBe("repair")
      if (decision.state !== "repair") return
      store.settle(review.id, "completed", null)
      const retry = store.transition(decision.task.id, "running")
      expect(retry.origin.groupReplySource?.eventId).toBe(parent.mockSource?.eventId)
      expect(store.replyInstructionSource(retry)).toBeUndefined()
      return
    }
    store.commitWorkResultReview(review.id, null, [], [], undefined, { messageId: "result", finalText: "第二版" })
    store.settle(review.id, "completed", null)
    store.flushReplies()
    const publication = store.recentTasks().find(t => t.origin.kind === "work_result" && t.origin.review?.phase === "publish")!
    store.transition(publication.id, "running")
    expect(store.acknowledgeWorkResultPublication(publication.id)).toBe(true)
    expect(f.db.exec(`SELECT json_extract(mention_refs_json,'$.mentionMemberRefs[0]') FROM bot_im_outbox
      WHERE delivery_kind GLOB 'report:*'`)[0].values).toEqual([[refs[0]]])
  })

  it.each(["retain", "clear", "replace", "manual", "unselected", "upgrade", "sender", "reselect sender"])(
    "keeps a single reply choice throughout an automatic repair (%s)", async mode => {
      const f = fixture(async (task, host) => {
        const { origin } = task
        if (origin.kind === "mock") {
          host.recordPreparedInput(task.id, task.id, task.message)
          await host.createWork({ botId: task.botId, operationId: "review", title: "核对", goal: "核对" },
            { taskId: task.id, key: "review", callId: "review", delivery: { review: "independent" } })
          return { state: "completed", result: "收到" }
        }
        if (origin.kind === "work") {
          host.recordPreparedInput(task.id, task.id, task.message)
          if (origin.dispatch === "create") {
            expect(host.armWorkResultReview(task.id, "repair", true)).toBe(true)
            if (mode === "reselect sender") host.setReplyMentions(task.id, undefined, true)
            else if (mode !== "unselected" && mode !== "sender") {
              await host.searchGroupMembers(task.id, undefined, "王宁", 0)
              host.setReplyMentions(task.id, [refs[1]])
              if (mode === "clear") host.setReplyMentions(task.id, [])
            }
            return { state: "completed", result: "草稿" }
          }
          expect(origin.dispatch).toBe("repair")
          if (mode.endsWith("sender")) expect(host.setReplyMentions(task.id, undefined, true)).toBe(1)
          if (mode === "replace") {
            await host.searchGroupMembers(task.id, undefined, "王宁", 0)
            host.setReplyMentions(task.id, [refs[0]])
          }
          if (mode === "manual") host.setGroupPublicationMode(task.botId, scoped(group), "manual")
          return { state: "completed", result: "核对完成" }
        }
        if (origin.kind === "work_result" && origin.review?.phase === "review") {
          const review = host.workResultReview(task.id)!
          if (review.outcome.text === "草稿") {
            expect(host.commitWorkResultReview(task.id, {
              kind: "repair", gap: "还缺明细", instruction: "补充明细", evidenceIds: []
            }, []).state).toBe("repair")
          } else {
            expect(host.commitWorkResultReview(task.id, {
              kind: "ready", summary: "已补充明细", evidenceIds: []
            }, []).state).toBe("publish")
          }
        } else if (origin.kind === "work_result" && origin.review?.phase === "publish") {
          if (mode === "upgrade") f.db.run(`UPDATE bot_work_commands SET receipt=json_remove(receipt,'$.replyExecutionIds')
            WHERE command_id GLOB 'publication:work-result-publication-*'`)
          expect(host.acknowledgeWorkResultPublication(task.id)).toBe(true)
        }
        return { state: "completed" }
      })
      enable(f.client)
      const group = await f.binding(), author = "c".repeat(64)
      const request = f.event(group, "repair-request", "请核对")
      request.route.senderId = author
      await f.service.receive(request)
      await eventually(() => f.client.submitReply.mock.calls.length >= 2)
      const result = f.client.submitReply.mock.calls[1][0].message
      expect(result.content).toContain("已补充明细")
      expect(result.mentionMemberRefs).toEqual(mode === "unselected" || mode.endsWith("sender") ? [author] :
        mode === "retain" || mode === "upgrade" ? [refs[1]] : mode === "replace" ? [refs[0]] : undefined)
      expect(f.db.exec("SELECT count(*) FROM bot_tasks WHERE im_reply_mentions_json IS NOT NULL")[0].values).toEqual([[0]])
      expect(f.errors).toEqual([])
    }
  )

  it.each(["first", "second", "both", "overlap", "clear", "none", "batch", "batch retry", "batch blocked",
    "batch unknown", "batch lead unknown", "bindingId", "grantVersion", "conversationId"])(
    "combines only the verified recipients of the tasks in the joint report (%s)", async mode => {
      const ready = Promise.withResolvers<void>()
      const children: string[] = []
      const batch = mode.startsWith("batch")
      const report = mode === "batch lead unknown" ? "## 核对结果\n\n- 甲\n- 乙" : "两项都已核对"
      const stale = ["bindingId", "grantVersion", "conversationId"].includes(mode)
      const people = Array.from({ length: 12 }, (_, i) => i.toString(16).padStart(64, "0"))
      const f = fixture(async (task, host, signal) => {
        const { origin } = task
        if (origin.kind === "mock") {
          host.recordPreparedInput(task.id, task.id, task.message)
          for (const key of ["first", "second"]) {
            const work = await host.createWork({ botId: task.botId, operationId: key, title: key, goal: key },
              { taskId: task.id, key, callId: key, delivery: { review: "combine", waitForAll: true } })
            children.push(work.task.id)
          }
          ready.resolve()
          return { state: "completed", result: "收到" }
        }
        if (origin.kind === "work") {
          await ready.promise
          const index = children.indexOf(task.id)
          host.recordPreparedInput(task.id, task.id, task.message)
          expect(host.armWorkResultReview(task.id, "inc-" + index, true)).toBe(true)
          const select = batch ? people.slice(index * 6, index * 6 + 6) : mode === "overlap" ? refs : stale || mode === "both" || mode === ["first", "second"][index]
            ? [refs[index]] : mode === "clear" && index === 1 ? [] : undefined
          if (select) {
            await host.searchGroupMembers(task.id, undefined, "王宁", 0)
            const tool = createBotSetReplyMentionsTool(task, () => host, signal)
            expect(JSON.parse(String(await tool.invoke({ mentionMemberRefs: select })))).toMatchObject({
              state: select.length ? "configured" : "cleared"
            })
          }
          if (stale && index === 1) f.db.run(`UPDATE bot_tasks
            SET im_reply_mentions_json=json_set(im_reply_mentions_json,?,?) WHERE id=?`,
            ["$." + mode, mode === "grantVersion" ? 99 : "another-group", task.id])
          f.store.recordBoardReviewIntent(task, "ready_for_review", "Ready " + index)
          return { state: "completed", result: "结果 " + index }
        }
        if (origin.kind === "work_result" && origin.review?.phase === "review") {
          const candidates = host.workResultReview(task.id)!.completionCandidates
          expect(candidates).toHaveLength(2)
          for (const item of candidates) host.acceptWorkResult(task.id, item.workId, item.expectedVersion)
          host.commitWorkResultReview(task.id, null, [], [], undefined, { messageId: "combined", finalText: report })
        } else if (origin.kind === "work_result" && origin.review?.phase === "publish") {
          expect(host.acknowledgeWorkResultPublication(task.id)).toBe(true)
        }
        return { state: "completed" }
      }, undefined, undefined, undefined, undefined, 4)
      const directory = enable(f.client)
      if (batch) directory.searchGroupMembers.mockResolvedValue({ members: people.map(memberRef => ({
        memberRef, name: "王宁", role: "member" as const
      })), hasMore: false })
      if (batch && mode !== "batch") {
        f.client.supportsMarkdownReplies.mockReturnValue(mode === "batch lead unknown")
        f.client.submitReply.mockResolvedValueOnce({ state: "accepted" }).mockResolvedValueOnce({ state: "accepted" })
        if (mode.endsWith("unknown")) f.client.submitReply.mockResolvedValueOnce({ state: "platform_unknown" })
        else f.client.submitReply.mockRejectedValueOnce(new ImGatewayCommandError("rejected", {
          permanent: true, reasonCode: mode === "batch retry" ? "PLATFORM_PERMANENT_FAILURE" : "GROUP_MEMBER_NOT_FOUND"
        }))
      }
      const group = await f.binding(), author = "c".repeat(64)
      const request = f.event(group, "combined", "核对两份报告，一起汇报")
      request.route.senderId = author
      try {
        await f.service.receive(request)
        if (batch) {
          const entry = () => f.service.history(f.bot.id, group.id).items.find(row => row.text === report)
          if (mode !== "batch") {
            const state = mode === "batch retry" ? "failed" : mode === "batch blocked" ? "blocked" : "unknown"
            await eventually(() => entry()?.state === state)
            const failure = entry()!
            expect(failure.mentionError).toContain("网关已接收部分提醒")
            expect(failure.mentionError).toContain(mode === "batch unknown" ? "正文发送状态未知" : "正文未发送")
            if (mode === "batch blocked") expect(failure.mentionError).toContain("成员已变化")
            if (mode === "batch lead unknown") expect(failure.mentionError).toContain("提醒状态未知")
            if (mode !== "batch retry") {
              expect(failure.mentionError).toContain("核对")
              expect(failure.canRetryText).not.toBe(true)
              expect(() => f.host.retryImGroupText(f.bot.id, scoped(group), failure.id)).toThrow()
              expect(f.client.submitReply.mock.calls.slice(1).map(([r]) => r.message.mentionMemberRefs))
                .toEqual([people.slice(0, 10), people.slice(10)])
              return
            }
            expect(failure.canRetryText).toBe(true)
            f.host.retryImGroupText(f.bot.id, scoped(group), entry()!.id)
          }
          await eventually(() => entry()?.state === "accepted")
          expect(entry()?.mentionError).toBeUndefined()
          const sent = f.client.submitReply.mock.calls.map(([r]) => r.message)
          expect(sent[1].mentionMemberRefs).toEqual(people.slice(0, 10))
          expect(sent.slice(2)).toEqual(Array(mode === "batch retry" ? 2 : 1).fill({
            type: "text", content: "两项都已核对", mentionMemberRefs: people.slice(10)
          }))
          return
        }
        await eventually(() => f.client.submitReply.mock.calls.length >= 2)
        const sent = f.client.submitReply.mock.calls.map(([r]) => r.message)
        expect(sent.map(m => m.content)).toEqual(["收到", "两项都已核对"])
        expect(sent[1].mentionMemberRefs).toEqual(mode === "first" || stale ? [refs[0]] : mode === "second" ? [refs[1]]
          : mode === "none" ? [author] : mode === "clear" ? undefined : refs)
        expect(f.db.exec("SELECT count(*) FROM bot_tasks WHERE im_reply_mentions_json IS NOT NULL")[0].values).toEqual([[stale ? 1 : 0]])
        expect(f.errors).toEqual([])
      } finally { ready.resolve() }
    }
  )

  it.each(["manual", "restore", "disconnect", "withdraw then disconnect", "other group", "conversation", "implicit"])(
    "checks the final recipients after a preceding card releases the group delivery lane (%s)", async mode => {
      const f = fixture(async (task, host) => {
        await host.searchGroupMembers(task.id, undefined, "王宁", 0)
        host.setReplyMentions(task.id, [refs[1]])
        return { state: "completed", result: "核对结果" }
      }, undefined, () => mode !== "implicit")
      enable(f.client)
      const group = await f.binding(), other = await f.binding()
      const key = group.conversationKey!
      const order = new ImDeliveryOrder((source, destination) =>
        source === "bot" ? f.service.headDeliveryOrder(destination) : null)
      Object.assign(f.client, { deliveryOrder: order })
      const release = await order.acquire(key, "card", nextImDeliveryOrder())
      try {
        if (mode === "conversation" || mode === "implicit") {
          const inbound = f.event(group, "lane", "核对")
          inbound.route.senderId = refs[0]
          await f.service.receive(inbound)
          if (mode === "implicit") {
            const parent = f.store.transition(f.store.recentTasks()[0].id, "running")
            const { task } = f.store.createWork({ botId: f.bot.id, operationId: "implicit", title: "核对", goal: "核对" },
              { taskId: parent.id, key: "call", callId: "call" })
            f.store.transition(parent.id, "completed")
            f.store.transition(task.id, "running")
            f.store.settle(task.id, "completed", null, "核对结果")
          }
        } else await f.host.createWork({ botId: f.bot.id, imConversationId: scoped(group),
          operationId: "check", title: "核对", goal: "核对" })
        const delivery = () => f.db.exec("SELECT state,attempts,text_retry_json FROM bot_im_outbox WHERE text='核对结果'")[0].values[0]
        await eventually(() => delivery()?.[0] === "sending")
        expect(delivery()).toEqual(["sending", 0, null])
        expect(f.client.submitReply).not.toHaveBeenCalled()
        if (mode === "withdraw then disconnect") f.host.setGroupPublicationMode(f.bot.id, scoped(group), "manual")
        if (mode === "disconnect" || mode === "withdraw then disconnect") {
          order.disconnect(new Error("card lane closed"))
          await eventually(() => delivery()?.[0] === "pending")
          expect(delivery()).toEqual(["pending", 0, null])
          f.db.run("UPDATE bot_im_outbox SET next_attempt_at=0 WHERE state='pending'")
        }
        f.host.setGroupPublicationMode(f.bot.id, scoped(mode === "other group" ? other : group), "manual")
        if (mode === "restore") f.host.setGroupPublicationMode(f.bot.id, scoped(group), "key_updates")
        expect(f.client.submitReply).not.toHaveBeenCalled()
      } finally { release() }
      await eventually(() => f.client.submitReply.mock.calls.length > 0)
      const reminder = mode === "implicit" ? { mentionMemberRefs: [refs[0]], mentionOriginEventId: "lane" }
        : mode === "other group" || mode === "conversation" ? { mentionMemberRefs: [refs[1]] } : {}
      expect(f.client.submitReply.mock.calls.map(([r]) => r.message)).toEqual([
        { type: "text", content: "核对结果", ...reminder }
      ])
    }
  )

  it.each(["lead", "body"])("keeps a split work reply stable when the mode changes during %s submission", async phase => {
    const body = "## 核对结果\n\n- 甲\n- 乙"
    const f = fixture(async (task, host) => {
      await host.searchGroupMembers(task.id, undefined, "王宁", 0)
      host.setReplyMentions(task.id, [refs[1]])
      return { state: "completed", result: body }
    })
    enable(f.client)
    f.client.supportsMarkdownReplies.mockReturnValue(true)
    const group = await f.binding()
    let switched = false
    f.client.submitReply.mockImplementation(async reply => {
      const isLead = !!reply.message.mentionMemberRefs
      if (!switched && (phase === "lead") === isLead) {
        switched = true
        f.host.setGroupPublicationMode(f.bot.id, scoped(group), "manual")
        if (!isLead) throw new ImGatewayCommandError("rejected", {
          permanent: true, reasonCode: "PLATFORM_PERMANENT_FAILURE"
        })
      }
      return { state: "accepted" }
    })
    await f.host.createWork({ botId: f.bot.id, imConversationId: scoped(group),
      operationId: "split", title: "核对", goal: "核对" })
    const entry = () => f.service.history(f.bot.id, group.id).items.find(row => row.text === body)
    if (phase === "body") {
      await eventually(() => entry()?.state === "failed")
      f.host.retryImGroupText(f.bot.id, scoped(group), entry()!.id)
    }
    await eventually(() => entry()?.state === "accepted")
    const messages = f.client.submitReply.mock.calls.map(([r]) => r.message)
    expect(switched).toBe(true)
    expect(messages[0]).toEqual({ type: "text", content: "核对结果", mentionMemberRefs: [refs[1]] })
    expect(messages.slice(1)).toEqual(Array(phase === "body" ? 2 : 1).fill({ type: "markdown", content: body }))
  })

  it.each(["pending", "claimed", "review", "manual after restart", "automatic", "frozen", "attempted", "withdraw then restart", "legacy claim"])(
    "reconciles stored work selections and the outbox before recovery can resume delivery (%s)", async mode => {
      const f = fixture(undefined, undefined, () => false)
      enable(f.client)
      const group = await f.binding(), id = scoped(group)
      const inbound = f.event(group, "before-restart", "核对账单")
      inbound.route.senderId = refs[0]
      await f.service.receive(inbound)
      const parent = f.store.recentTasks()[0]
      f.store.transition(parent.id, "running")
      const { work, task } = f.store.createWork({ botId: f.bot.id, operationId: "audit", title: "核对", goal: "核对" },
        { taskId: parent.id, key: "audit", callId: "audit" })
      f.store.transition(parent.id, "completed")
      f.store.im.setReplyMentions(f.store.transition(task.id, "running"), [refs[1]], ["王宁"])
      if (mode === "review") f.store.transition(task.id, "completed")
      else f.store.settle(task.id, "completed", null, "核对结果")
      if (["claimed", "frozen", "attempted", "manual after restart", "withdraw then restart", "legacy claim"].includes(mode)) {
        const claim = f.host.beginImDelivery("text")!
        expect(claim.mentionMemberRefs).toEqual([refs[1]])
        if (mode === "frozen") f.store.im.saveMentionPlan(claim.id, { attempt: 0, mentionLayout: "text", segments: ["核对结果"] })
        if (mode === "attempted") f.host.settleImDelivery(claim.id, "pending")
      }
      if (mode === "legacy claim") f.db.run("ALTER TABLE bot_im_outbox DROP COLUMN queue_reserved")
      if (mode === "withdraw then restart") f.host.setGroupPublicationMode(f.bot.id, id, "manual")
      // The previous client persisted only the setting. No withdrawal ran.
      if (mode !== "automatic" && mode !== "manual after restart")
        f.db.run("UPDATE bot_im_bindings SET publication_mode='manual' WHERE id=?", [id])
      const restored = new BotStore(f.db)
      restored.recover()
      if (mode === "withdraw then restart" || mode === "legacy claim")
        expect(f.db.exec("SELECT state,attempts FROM bot_im_outbox WHERE source_task_id=?", [task.id])[0].values).toEqual([["pending", 0]])
      if (mode === "manual after restart") restored.setGroupPublicationMode(f.bot.id, id, "manual")
      restored.setGroupPublicationMode(f.bot.id, id, "key_updates")
      restored.im.setOnline(f.bot.id, id, true)
      if (mode === "review") restored.im.publishGroupPacket({
        id: "report", botId: f.bot.id, workId: work.id, workThreadId: task.threadId, incarnation: "original",
        requestTaskId: parent.id, executionTaskId: task.id, sourceCreatedAt: 1, kind: "reported", summary: "核对结果", attachments: []
      }, { kind: "reply", source: parent.mockSource! }, "核对结果")
      f.db.run("UPDATE bot_im_outbox SET next_attempt_at=0 WHERE state='pending'")
      const reply = restored.im.beginDelivery("text")
      expect(reply?.text).toBe("核对结果")
      expect(reply?.mentionMemberRefs).toEqual(["automatic", "frozen", "attempted"].includes(mode) ? [refs[1]] : undefined)
    }
  )

  it("freezes a reviewed result's selection across restarts and never copies it to a later share", async () => {
    const f = fixture(undefined, undefined, () => false)
    enable(f.client)
    const group = await f.binding()
    const e = f.event(group, "review-event", "请核对账单")
    e.route.senderId = refs[0]
    await f.service.receive(e)
    const parent = f.store.recentTasks().find(t => t.mockSource?.eventId)!
    f.store.transition(parent.id, "running")
    const { work, task } = f.store.createWork(
      { botId: f.bot.id, operationId: "account", title: "核账", goal: "核账" },
      { taskId: parent.id, key: "account", callId: "account" }
    )
    const execution = f.store.transition(task.id, "running")
    f.store.im.setReplyMentions(execution, [refs[1]], ["王宁"])
    f.store.transition(task.id, "completed")
    const packet = { id: "review-report", botId: f.bot.id, workId: work.id, workThreadId: task.threadId,
      incarnation: "original", requestTaskId: parent.id, executionTaskId: task.id, sourceCreatedAt: 1,
      kind: "reported" as const, summary: "报告", attachments: [] }
    const im = new BotStore(f.db).im
    const proof = parent.mockSource!
    im.publishGroupPacket({ ...packet, id: "before" }, { kind: "share", source: proof, publicWorkId: work.id }, "先手动分享")
    im.publishGroupPacket(packet, { kind: "reply", source: proof }, "@王宁 核账完成")
    im.publishGroupPacket(packet, { kind: "reply", source: proof }, "@王宁 核账完成")
    im.publishGroupPacket({ ...packet, id: "manual" }, { kind: "share", source: proof, publicWorkId: work.id }, "手动分享")
    await eventually(() => f.client.submitReply.mock.calls.length >= 3)
    expect(f.client.submitReply.mock.calls.map(([r]) => r.message)).toEqual([
      { type: "text", content: "先手动分享" },
      { type: "text", content: "核账完成", mentionMemberRefs: [refs[1]] },
      { type: "text", content: "手动分享" }
    ])
  })

  it("keeps the wire identity of a pre-upgrade queued mention", async () => {
    const body = "## 原始标题\n\n**正文**"
    const f = fixture(async task => {
      const source = task.mockSource!
      f.db.run(`INSERT INTO bot_im_outbox
        (id,bot_id,binding_id,grant_version,conversation_id,reply_to_message_id,source_task_id,text,state,created_at,delivery_kind,mention_refs_json)
        VALUES (?,?,?,?,?,?,?,?,'pending',?,'mention:legacy',?)`,
        ["im-mention-legacy", task.botId, source.bindingId, source.grantVersion, source.conversationId,
          source.messageId!, task.id, body, Date.now(), JSON.stringify({ mentionMemberRefs: refs })])
      return { state: "completed", result: "已入队" }
    })
    enable(f.client)
    f.client.supportsMarkdownReplies.mockReturnValue(true)
    await f.service.receive(f.event(await f.binding(), "legacy-mention", "通知"))
    await eventually(() => f.client.submitReply.mock.calls.length >= 2)
    const wire = f.client.submitReply.mock.calls.map(([r]) => r.message)
    expect(wire).toEqual([{ type: "markdown", content: body, mentionMemberRefs: refs }, { type: "markdown", content: "已入队" }])
    expect(f.errors).toEqual([])
  })

  it.each(["unknown", "blocked"])("withholds the card when the native @ is %s", async state => {
    const body = "## 请看 /tmp/private/report.pdf\n\n**正文**"
    const f = fixture(async (task, host) => {
      await host.searchGroupMembers(task.id, undefined, "王宁", 0)
      host.setReplyMentions(task.id, refs)
      return { state: "completed", result: body }
    })
    enable(f.client)
    f.client.supportsMarkdownReplies.mockReturnValue(true)
    if (state === "unknown") f.client.submitReply.mockResolvedValueOnce({ state: "platform_unknown" })
    else f.client.submitReply.mockRejectedValueOnce(new ImGatewayCommandError("member left", {
      reasonCode: "GROUP_MEMBER_NOT_FOUND", permanent: true
    }))
    const group = await f.binding()
    await f.service.receive(f.event(group, "withhold", "通知"))
    const record = () => f.service.history(f.bot.id, group.id).items.find(item => item.text === body)
    await eventually(() => record()?.state === state)
    const entry = record()
    expect(entry?.state).toBe(state)
    expect(entry?.canRetryText).not.toBe(true)
    expect(f.client.submitReply.mock.calls.map(([r]) => r.message)).toEqual([
      { type: "text", content: "请看 report.pdf", mentionMemberRefs: refs }
    ])
  })

  it("rejects private mentions even with the gateway enabled and the exact binding ID", async () => {
    const f = fixture(async (task, host, signal) => {
      const tool = createBotGroupMessageTool(task, () => host, signal, () => {})
      const args = { groupId: group, groupSource: "zhaohu", content: "正文", mentionText: "导语", mentionMemberRefs: refs }
      await expect(tool.invoke({ type: "tool_call", id: "old", name: tool.name, args })).rejects.toThrow()
      await expect(host.searchGroupMembers(task.id, group, "王宁", 0)).rejects.toThrow("当前招乎群")
      await expect(host.searchGroupMembers(task.id, undefined, "王宁", 0)).rejects.toThrow("当前招乎群")
      expect(() => host.setReplyMentions(task.id, refs)).toThrow("当前招乎群")
      expect(() => host.setReplyMentions(task.id, undefined, true)).toThrow("当前招乎群")
      return { state: "completed", result: "没有发送" }
    })
    const dir = enable(f.client)
    const group = scoped(await f.binding())
    f.host.send({ botId: f.bot.id, requestId: "check-arguments", message: "确认范围" })
    await eventually(() => f.calls.length === 1 && f.store.getTask(f.calls[0].id).state === "completed")
    expect(dir.searchGroupMembers).not.toHaveBeenCalled()
    expect(f.client.submitReply).not.toHaveBeenCalled()
    expect(f.errors).toEqual([])
  })

  it.each(["blocked", "unknown", "failed"])("retains the accepted @ on a later text segment failure (%s)", async state => {
    const body = "核对结果".repeat(800)
    const f = fixture(async (task, host) => {
      await host.searchGroupMembers(task.id, undefined, "王宁", 0)
      host.setReplyMentions(task.id, refs)
      return { state: "completed", result: body }
    })
    enable(f.client)
    f.client.submitReply.mockResolvedValueOnce({ state: "accepted" })
    if (state === "unknown") f.client.submitReply.mockResolvedValueOnce({ state: "platform_unknown" })
    else f.client.submitReply.mockRejectedValueOnce(new ImGatewayCommandError("rejected", {
      permanent: true, reasonCode: state === "blocked" ? "BOT_GROUP_ROUTE_INVALID" : "PLATFORM_PERMANENT_FAILURE"
    }))
    const group = await f.binding()
    await f.service.receive(f.event(group, "long-mention", "通知"))
    const entry = () => f.service.history(f.bot.id, group.id).items.find(row => row.text === body)
    await eventually(() => entry()?.state === state)
    expect(entry()?.mentionError).toContain("网关已接收提醒")
    expect(entry()?.mentionError).toContain(state === "unknown" ? "正文发送状态未知" : "正文未全部发送")
    if (state === "failed") {
      f.host.retryImGroupText(f.bot.id, scoped(group), entry()!.id)
      await eventually(() => entry()?.state === "accepted")
    } else expect(entry()?.canRetryText).not.toBe(true)
    const messages = f.client.submitReply.mock.calls.map(([r]) => r.message)
    expect(messages).toHaveLength(state === "failed" ? 3 : 2)
    expect(messages[0].mentionMemberRefs).toEqual(refs)
    expect(messages.slice(1).every(message => !message.mentionMemberRefs)).toBe(true)
    if (state === "failed") expect(messages[2]).toEqual(messages[1])
  })

  it.each(["text", "markdown", "retry"])("resumes an interrupted body without renegotiating its accepted @ (%s)", async mode => {
    const markdown = mode === "markdown"
    const body = (markdown ? "## 核对结果\n\n" : "") + "核对结果".repeat(mode === "retry" ? 1600 : 800)
    const f = fixture(async (task, host) => {
      await host.searchGroupMembers(task.id, undefined, "王宁", 0)
      host.setReplyMentions(task.id, refs)
      return { state: "completed", result: body }
    })
    const gateway = enable(f.client)
    f.client.supportsMarkdownReplies.mockReturnValue(markdown)
    if (markdown) f.client.submitReply.mockResolvedValueOnce({ state: "accepted" }) // separate @ lead
    f.client.submitReply.mockResolvedValueOnce({ state: "accepted" }).mockRejectedValueOnce(new Error("offline"))
    if (mode === "retry") f.client.submitReply
      .mockRejectedValueOnce(new ImGatewayCommandError("rejected", { permanent: true, reasonCode: "PLATFORM_PERMANENT_FAILURE" }))
      .mockResolvedValueOnce({ state: "accepted" }).mockRejectedValueOnce(new Error("offline"))
    const group = await f.binding()
    await f.service.receive(f.event(group, "interrupted-body", "通知"))
    const entry = () => f.service.history(f.bot.id, group.id).items.find(row => row.text === body)
    const calls = () => f.client.submitReply.mock.calls.map(([reply]) => reply)
    const resume = async (submitted: number) => {
      await eventually(() => calls().length === submitted && entry()?.state === "pending")
      gateway.supportsGroupMentions = () => false
      f.db.run("UPDATE bot_im_outbox SET next_attempt_at=0 WHERE id=?", [entry()!.id])
      await eventually(() => ["accepted", "blocked", "failed"].includes(entry()!.state))
    }
    const interrupted = markdown ? 2 : 1
    await resume(interrupted + 1)
    expect(entry()?.state).toBe(mode === "retry" ? "failed" : "accepted")
    expect(calls()[interrupted].segment).toEqual({ index: 1, count: mode === "retry" ? 3 : 2 })
    expect(calls()[interrupted + 1]).toEqual(calls()[interrupted])
    if (mode === "retry") {
      f.host.retryImGroupText(f.bot.id, scoped(group), entry()!.id)
      await resume(5)
      expect(calls()[3].message).toEqual(calls()[1].message)
      expect(calls()[3].idempotencyKey).not.toBe(calls()[1].idempotencyKey)
      expect(calls()[3].segment).toEqual({ index: 0, count: 2 })
      expect(calls()[5]).toEqual(calls()[4])
    }
    expect(entry()?.state).toBe("accepted")
    expect(calls()).toHaveLength(mode === "retry" ? 6 : markdown ? 4 : 3)
    expect(calls().filter(reply => reply.message.mentionMemberRefs)).toHaveLength(1)
  })

  it.each(["rejected", "reconnect", "unknown"])("resumes only the remaining card after the reminder was accepted (%s)", async failure => {
    const body = "## 待确认\n\n- 项目甲\n- 项目乙"
    const f = fixture(async (task, host) => {
      await host.searchGroupMembers(task.id, undefined, "王宁", 0)
      host.setReplyMentions(task.id, refs)
      return { state: "completed", result: body }
    })
    enable(f.client)
    f.client.supportsMarkdownReplies.mockReturnValue(true)
    let first = true
    f.client.submitReply.mockImplementation(async reply => {
      if (first && reply.message.content === body) {
        first = false
        if (failure === "reconnect") throw new Error("disconnected")
        if (failure === "unknown") throw new ImGatewayCommandError("unknown", { resultUnknown: true })
        throw new ImGatewayCommandError("rejected", { permanent: true, reasonCode: "PLATFORM_PERMANENT_FAILURE" })
      }
      return { state: "accepted" }
    })
    const group = await f.binding()
    await f.service.receive(f.event(group, "retry-at", "通知"))
    const record = () => f.service.history(f.bot.id, group.id).items.find(row => row.text === body)
    if (failure === "unknown") {
      await eventually(() => record()?.state === "unknown")
      expect(record()?.mentionError).toContain("网关已接收提醒")
      expect(record()?.mentionError).toContain("正文发送状态未知")
      expect(record()?.canRetryText).not.toBe(true)
      expect(f.client.submitReply).toHaveBeenCalledTimes(2)
      return
    }
    await eventually(() => !first && record()?.state === (failure === "reconnect" ? "pending" : "failed"))
    const id = record()!.id
    if (failure === "reconnect") {
      expect(record()?.mentionError).toBeUndefined()
      f.db.run("UPDATE bot_im_outbox SET state='sending',next_attempt_at=0 WHERE id=?", [id])
      new BotStore(f.db).im.recover()
    } else {
      expect(record()?.mentionError).toContain("网关已接收提醒")
      expect(record()?.canRetryText).toBe(true)
      f.host.retryImGroupText(f.bot.id, scoped(group), id)
    }
    await eventually(() => record()?.state === "accepted")
    const sent = f.client.submitReply.mock.calls.map(([r]) => r)
    expect(sent.filter(r => r.message.mentionMemberRefs)).toHaveLength(1)
    const cards = sent.filter(r => r.message.content === body)
    expect(cards).toHaveLength(2)
    expect(cards.every(r => r.message.type === "markdown" && !r.message.mentionMemberRefs)).toBe(true)
    expect(cards[0].idempotencyKey === cards[1].idempotencyKey).toBe(failure === "reconnect")
  })

  it("queries and mentions only in the original group with multiple active bindings", async () => {
    let other = ""
    const posted: unknown[] = []
    const f = fixture(async (task, host, signal) => {
      const search = createGroupMemberSearchTool(task, () => host, signal)
      await expect(search.invoke({ keyword: "王宁", groupId: other })).rejects.toThrow()
      await expect(host.searchGroupMembers(task.id, other, "", 0)).rejects.toThrow("当前招乎群")
      expect(() => host.publishGroupMessage(task.id, "other", "消息", other, "zhaohu")).toThrow("对应的招乎群")
      const lookup = await search.invoke({ keyword: "王宁" })
      expect(JSON.parse(String(lookup)).members).toEqual(members)
      const publish = createBotSetReplyMentionsTool(task, () => host, signal)
      for (let i = 0; i < 2; i++) posted.push(await publish.invoke({ mentionMemberRefs: [refs[1]] }))
      return { state: "completed", result: "请核对" }
    })
    const dir = enable(f.client)
    f.client.supportsMarkdownReplies.mockReturnValue(true)
    const group = await f.binding()
    other = scoped(await f.binding())
    await f.service.receive(f.event(group, "mention", "请提醒王宁"))
    await eventually(() => posted.length === 2 && f.client.submitReply.mock.calls.some(([r]) => !!r.message.mentionMemberRefs))
    expect(dir.searchGroupMembers).toHaveBeenCalledExactlyOnceWith(group.id, group.version, "王宁", 0)
    const marked = f.client.submitReply.mock.calls.map(([r]) => r).filter(r => r.message.mentionMemberRefs)
    expect(marked).toHaveLength(1)
    expect(marked[0]).toMatchObject({ conversationKey: group.conversationKey,
      message: { type: "text", content: "请核对", mentionMemberRefs: [refs[1]] } })
    expect(f.calls.filter(task => task.mockSource)).toHaveLength(1)
    expect(f.errors).toEqual([])
  })
})

describe("desktop messages to a Zhaohu group", () => {
  it("reuses the automatic file receipt when the same version is shared from the group library", async () => {
    const dir = await mkdtemp(join(tmpdir(), "bot-shared-receipt-"))
    cleanups.push(() => rm(dir, {recursive:true, force:true}))
    const filePath = join(dir, "report.md")
    await writeFile(filePath, "group result")
    const { snapshotBotDeliveryFile } = await import("./file-copy")
    const file = {name:"report.md", filePath, ...await snapshotBotDeliveryFile(dir, filePath, new AbortController().signal)}
    const f = fixture(async (task, host) => {
      host.publishImFiles(task.id, "report", [file])
      return {state:"completed", result:"已生成", files:[file]}
    })
    const { finished } = simulateFileDelivery(f.client)
    const group = await f.binding()
    const scope = imFileScope(f.host.snapshot().imConversations![0])!
    await f.service.receive(f.event(group))
    await eventually(() => finished.length === 1)
    const [original] = f.host.imGroupFileStatuses(scope, [file], "report")
    const manual = f.host.sendImGroupFile(scope, file)
    expect(manual.id).toBe(original.id)
    expect(f.host.imGroupFileStatuses(scope, [], manual.id)).toMatchObject([{id:original.id}])
    expect(f.host.imGroupFileStatuses(scope, [file], "report")).toHaveLength(1)
    expect(finished).toHaveLength(1)
  })
  it.each(["app", "sync", "group"] as const)("reports the real file publication route for %s", async intent => {
    const f = fixture(undefined, undefined, () => false)
    const group = await f.binding(), id = botImScopeId("realm", "owner", group.id)
    await f.binding("dm")
    f.service.stop()
    f.store.im.setOnline(f.bot.id, id, true)
    f.store.setGroupPublicationMode(f.bot.id, id, "sync_conversation")
    const root = intent === "group"
      ? f.store.getTask(f.store.sendImConversation(f.bot.id, id, "direct", "生成报告").targetTaskId)
      : f.store.sendAppGroupConversation(f.bot.id, id, "local", "生成报告", intent)
    f.store.transition(root.id, "running")
    const file = { name: "test.md", filePath: "/test.md", attachmentPath: "/retained/test.md", size: 1 }
    expect(f.host.publishImFiles(root.id, "call", [file])).toBe(intent === "app" ? "app_only" : "queued")
    expect(f.host.imFileStatuses(f.bot.id, root.threadId, "call")).toHaveLength(intent === "app" ? 0 : 1)
  })

  it("delivers a group file once across card and library without creating a Bot turn or private mirror", async () => {
    const f = fixture()
    const { routes, finished } = simulateFileDelivery(f.client)
    const group = await f.binding()
    const other = await f.binding()
    const personal = await f.binding("dm")
    const id = botImScopeId("realm", "owner", group.id)
    const scope = imFileScope(f.host.snapshot().imConversations!.find(g => g.id === id)!)!
    expect(f.host.imFileWorkspace(scope).workspaceId).toBe(`mock-${id}`)
    for (const invalid of [
      { ...scope, bindingId: botImScopeId("realm", "owner", other.id) },
      { ...scope, bindingId: botImScopeId("realm", "owner", personal.id) },
      { ...scope, botId: "another" },
      { ...scope, threadId: f.bot.threadId },
      { ...scope, bindingVersion: scope.bindingVersion + 1 }
    ]) expect(() => f.host.imFileWorkspace(invalid)).toThrow()
    const dir = await mkdtemp(join(tmpdir(), "im-local-file-"))
    cleanups.push(() => rm(dir, { recursive: true, force: true }))
    const name = "测试文档.md", filePath = join(dir, name)
    const { snapshotBotDeliveryFile } = await import("./file-copy")
    await writeFile(filePath, "group-only contents")
    const file = { name, filePath, ...await snapshotBotDeliveryFile(dir, filePath, new AbortController().signal) }
    f.host.setGroupPublicationMode(f.bot.id, id, "manual")
    expect(f.host.imGroupFileStatuses(scope, [file], "tool")).toEqual([])
    const posted = f.host.sendImGroupFile(scope, file)
    expect(f.host.sendImGroupFile(scope, { ...file }).id).toBe(posted.id)
    await eventually(() => finished.length === 1)
    expect(routes).toEqual([group.conversationKey])
    expect(f.host.imGroupFileStatuses(scope, [file], "tool")).toMatchObject([{ id: posted.id }])
    expect(f.host.imGroupFileStatuses(scope, [{...file,attachmentPath:"another-version"}], "tool")).toEqual([])
    expect(f.host.imFileStatuses(scope.botId, scope.threadId, posted.id)).toMatchObject([{ id: posted.id }])
    expect(f.calls).toHaveLength(0)
    expect(f.client.submitReply).not.toHaveBeenCalled()
    expect(f.errors).toEqual([])
    await f.service.revoke(f.bot.id, group.id, group.version)
    expect(() => f.host.sendImGroupFile(scope, file)).toThrow()
  })

  it.each(["app", "sync", "group"] as const)("keeps the selected input local or posts the exact file once for %s", async intent => {
    const f = fixture(undefined, undefined, () => false)
    const binding = await f.binding(), other = await f.binding()
    const id = botImScopeId("realm", "owner", binding.id)
    const otherId = botImScopeId("realm", "owner", other.id)
    const scope = f.host.imAttachmentContext(f.bot.id, id).scope
    const path = "/fixture/.bot-deliveries/" + "a".repeat(64) + "/report.txt"
    const [file] = f.host.retainImSelection(f.bot.id, id, scope, [{path, attachment: {
      filename:"report.txt", filePath:"report.txt", size:9, content:"摘录仅供模型读取", truncated:false, mimeType:"text/plain"
    }}])
    const ids = [file.botInputId!]
    expect(() => f.store.desktopInputFiles(f.bot.id, ids)).toThrow()
    expect(() => f.host.sendImConversation(f.bot.id, otherId, "wrong", "测试", "group", ids)).toThrow()
    f.host.setGroupPublicationMode(f.bot.id, id, intent === "sync" ? "sync_conversation" : "manual")
    for (let i=0; i<2; i++) f.host.sendImConversation(f.bot.id, id, "with-file", "", intent, ids)
    const tasks = f.store.recentTasks().filter(t => t.message.includes("摘录仅供模型读取"))
    expect(tasks).toHaveLength(1)
    expect(tasks[0].origin).toMatchObject({kind:"user",inputFileIds:ids})
    const rows = f.db.exec("SELECT text,files_json FROM bot_im_outbox WHERE source_task_id=?", [tasks[0].id])[0]?.values ?? []
    expect(rows).toHaveLength(intent === "app" ? 0 : 2)
    if (intent !== "app") {
      expect(rows.map(r=>r[0]).join("")).not.toContain("摘录")
      expect(rows.map(r=>r[0]).join("")).not.toContain(path)
      const files = rows.find(r=>r[1])!
      expect(JSON.parse(String(files[1])).files).toEqual([{filePath:path,attachmentPath:path,name:"report.txt",size:9}])
    }
    const dm = await f.binding("dm")
    await f.host.movePersonal(dm, { id, version: binding.version })
    for (let i=0; i<2; i++) f.host.sendImConversation(f.bot.id, id, "with-owner", "", intent, ids)
    const files = f.db.exec("SELECT binding_id FROM bot_im_outbox WHERE files_json IS NOT NULL AND source_task_id<>?",
      [tasks[0].id])[0]?.values.flat() ?? []
    expect(files).toEqual(intent === "app" ? [] : [id])
    const personal = botImScopeId("realm", "owner", dm.id)
    expect(f.db.exec("SELECT id FROM bot_im_outbox WHERE binding_id=?", [personal])[0].values).toEqual([])
  })

  it.each(["key_updates", "sync_conversation", "manual"] as const)(
    "publishes ten App main turns according to %s without extra executions",
    async (mode) => {
      const f = fixture()
      const group = await f.binding(),
        other = await f.binding()
      const id = botImScopeId("realm", "owner", group.id)
      const intent = mode === "sync_conversation" ? "sync" : "app"
      expect(f.store.imGateway.publicationMode(id)).toBe("key_updates")
      f.host.setGroupPublicationMode(f.bot.id, id, mode)
      for (let i = 1; i <= 10; i++) {
        f.host.sendImConversation(f.bot.id, id, `turn-${i}`, `排查 ${i}`, intent)
        await eventually(() =>
          f.store.recentTasks().some((t) => t.message === `排查 ${i}` && t.state === "completed")
        )
      }
      const expected = mode === "sync_conversation" ? 20 : 0
      if (expected) await eventually(() => f.client.submitReply.mock.calls.length === expected)
      const sent = f.client.submitReply.mock.calls.map(([entry]) => entry)
      expect(sent).toHaveLength(expected)
      expect(sent.every((entry) => entry.conversationKey === group.conversationKey)).toBe(true)
      expect(f.calls).toHaveLength(10)
      expect(new Set(f.calls.map((task) => task.threadId))).toEqual(
        new Set([f.store.desktopWorkGroup(f.bot.id, id).threadId])
      )
      expect(f.calls.every((task) => botMemoryContext(task).groupId === id)).toBe(true)
      expect(f.service.history(f.bot.id, other.id).items).toEqual([])
      // The explicit group composer keeps its public promise in every mode.
      f.host.sendImConversation(f.bot.id, id, "explicit", "发给群成员")
      await eventually(() => f.client.submitReply.mock.calls.length === expected + 2)
      expect(f.errors).toEqual([])
    }
  )
  it.each(["accept", "decline", "manual", "withdraw", "ready", "error", "app", "owner", "key", "app-key", "owner-key"] as const)(
    "lets the owning Bot review a verified intermediate fact once (%s)", async variant => {
      const mode = variant === "manual" ? "manual" : variant.endsWith("key") ? "key_updates" : "sync_conversation"
      const change = { kind: "deadline" as const, fact: "交期改为九点", remainingWork: "仍在等待账单" }
      const workerText = "核查内部记录，已修改交期"
      const publicText = "交期已改为九点。"
      let reviewed = false
      let bindingId = ""
      const reviewGroupUpdate = vi.fn<NonNullable<BotRunPort["reviewGroupUpdate"]>>(async () => {
        if (variant === "withdraw") f.host.setGroupPublicationMode(f.bot.id, bindingId, "key_updates")
        if (variant === "error") throw Error("model unavailable")
        return variant === "decline" ? null : publicText
      })
      const f = fixture(async (task, host, signal) => {
        if (task.origin.kind === "mock" || task.origin.kind === "user") {
          await host.createWork({ botId: task.botId, operationId: "check", title: "核账", goal: "核账" },
            { taskId: task.id, key: "check", callId: "check" })
        } else if (task.origin.kind === "work") {
          const outcome = { summary: workerText, waitingExternal: variant !== "ready", status: variant === "ready" ? "in_review" as const : "in_progress" as const }
          const update = createBotWorkTools(task, () => host, signal, undefined, true).find(t => t.name === "bot_work_update")!
          if (mode === "sync_conversation") expect(update.schema).toHaveProperty("shape.deliveryChange")
          else expect(update.schema).not.toHaveProperty("shape.deliveryChange")
          if (variant === "app" || variant === "owner" || mode === "key_updates") {
            const args = mode === "key_updates" ? outcome : { ...outcome, deliveryChange: change }
            const result = await update.invoke({ type: "tool_call", name: update.name, id: "change", args })
            expect(JSON.parse(String(result.content)).receipt).toMatchObject({ recorded: true,
              ...(mode === "key_updates" ? { groupNotification: "not_sent" } : {}) })
          }
          // An older call from the history and a new update must share the same publication decision.
          await Promise.all([host.reportGroupDeliveryChange(task.id, change, outcome),
            host.updateWorkProgress(task.id, { ...outcome, deliveryChange: change })])
          if (variant !== "ready") await host.beforeGroupQuestion(task.id, "核准交期已调整为九点。")
          reviewed = true
        }
        return { state: "completed", result: "已核对" }
      }, undefined, undefined, undefined, undefined, 2, undefined, undefined, { reviewGroupUpdate })
      const group = await f.binding()
      bindingId = botImScopeId("realm", "owner", group.id)
      f.host.setGroupPublicationMode(f.bot.id, bindingId, mode)
      if (variant.startsWith("app")) f.host.sendImConversation(f.bot.id, bindingId, "assignment", "核对账单", mode === "sync_conversation" ? "sync" : "app")
      else if (variant.startsWith("owner")) {
        const dm = await bindOwnerToRoom(f, group)
        await f.service.receive(f.event(dm, "assignment", "核对账单"))
      } else await f.service.receive(f.event(group, "assignment", "核对账单"))
      await eventually(() => reviewed)
      expect(reviewGroupUpdate).toHaveBeenCalledTimes(mode === "sync_conversation" && variant !== "ready" ? 1 : 0)
      if (reviewGroupUpdate.mock.calls.length)
        expect(reviewGroupUpdate).toHaveBeenCalledWith(expect.objectContaining({ id: f.bot.id }), change, expect.any(AbortSignal), undefined)
      const messages = f.db.exec("SELECT text FROM bot_im_outbox WHERE delivery_kind LIKE 'group_update:%'").flatMap(p => p.values)
      expect(messages).toEqual(["accept", "app", "owner"].includes(variant) ? [[publicText]] : [])
    }
  )
  it.each(["key_updates", "sync_conversation", "manual"] as const)(
    "only publishes confirmed changes to a group commitment under %s",
    async (mode) => {
      const f = fixture(undefined, undefined, () => false)
      const binding = await f.binding()
      const id = botImScopeId("realm", "owner", binding.id)
      f.store.setGroupPublicationMode(f.bot.id, id, mode)
      await f.service.receive(f.event(binding, "assignment", "今天提交账单核对结果"))
      const parent = f.store.recentTasks().find((task) => task.mockSource?.eventId)!
      f.store.transition(parent.id, "running")
      const { work, task } = f.store.createWork(
        { botId: f.bot.id, operationId: "account", title: "核账", goal: "核账" },
        { taskId: parent.id, key: "account", callId: "account" }
      )
      f.store.settle(parent.id, "completed", null, "")
      f.store.transition(task.id, "running")
      const local = f.store.enqueue({
        botId: f.bot.id,
        workId: work.id,
        requestId: "supplement",
        message: "再确认交期"
      })
      expect(local.mockSource).toBeUndefined()
      expect(local.origin.groupReplySource).toEqual(task.mockSource)
      expect(canSteerBotTask(task, local)).toBe(false)
      const change = {
        kind: "deadline" as const,
        fact: "明早 9 点",
        summary: "还差一份账单，明早 9 点给结论。"
      }
      f.host.setGroupPublicationMode(f.bot.id, id, "manual")
      expect(f.store.im.confirmedGroupUpdate(task, change)).toBe(false)
      f.host.setGroupPublicationMode(f.bot.id, id, mode)
      f.store.im.confirmedGroupUpdate(task, change)
      f.store.im.confirmedGroupUpdate(task, change)
      const updates = () =>
        f.db
          .exec("SELECT text,state FROM bot_im_outbox WHERE delivery_kind LIKE 'group_update:%'")
          .flatMap((page) => page.values)
      expect(updates()).toEqual(mode === "sync_conversation" ? [[change.summary, "pending"]] : [])
      const blockingQuestion = "请补充四月账单。"
      f.store.im.confirmedGroupUpdate(task, { kind: "blocker", fact: "缺四月账单", summary: blockingQuestion })
      f.host.groupQuestionDelivered(task.id)
      expect(updates()).toEqual(mode === "sync_conversation" ? [[change.summary, "pending"], [blockingQuestion, "blocked"]] : [])
    }
  )
  it.each(["key_updates", "sync_conversation", "manual"] as const)(
    "takes a group assignment through App input, one question and one final with a file (%s)",
    async (mode) => {
      const f = fixture(undefined, undefined, () => false)
      const target = await f.binding(),
        other = await f.binding()
      const bindingId = botImScopeId("realm", "owner", target.id)
      f.store.setGroupPublicationMode(f.bot.id, bindingId, mode)
      await f.service.receive(f.event(target, "account-source", "请核对账单，完成后给报告"))
      const parent = f.store.recentTasks().find((task) => task.origin.kind === "mock")!
      f.store.transition(parent.id, "running")
      f.store.recordPreparedInput(parent.id, parent.message)
      const { work, task: initial } = f.store.createWork(
        { botId: f.bot.id, operationId: "audit", title: "核对账单", goal: parent.message },
        { taskId: parent.id, key: "audit", callId: "audit" }
      )
      f.store.transition(parent.id, "completed")
      f.store.transition(initial.id, "running")
      f.store.recordPreparedInput(initial.id, initial.message)
      expect(f.store.armWorkResultReview(initial.id, "audit-incarnation", false, true)).toBe(true)
      const local = f.host.send({
        botId: f.bot.id,
        workId: work.id,
        requestId: "add-july",
        message: "请纳入七月差额"
      })
      expect(local.origin.groupReplySource).toEqual(initial.mockSource)
      expect(local.threadId).toBe(initial.threadId)
      expect(local.mockSource).toBeUndefined()
      f.store.settle(initial.id, "completed", null, "第一阶段草稿")
      f.store.transition(local.id, "running")
      f.store.recordPreparedInput(local.id, local.message)
      expect(f.store.armWorkResultReview(local.id, "audit-incarnation", false, true)).toBe(true)
      // Exercise both a card-capable gateway and the text-only fallback on the same work.
      const directory = await mkdtemp(join(tmpdir(), "bot-publication-"))
      cleanups.push(() => rm(directory, { recursive: true, force: true }))
      const path = join(directory, "核对报告.md")
      await writeFile(path, "七月差额已核实")
      const { snapshotBotDeliveryFile } = await import("./file-copy")
      const file = {
        name: "核对报告.md",
        filePath: path,
        ...(await snapshotBotDeliveryFile(directory, path, new AbortController().signal))
      }
      const uploads = simulateFileDelivery(f.client)
      const cards = mode !== "manual"
      const sentCards: string[] = []
      const questions = new ImRemoteUserInputService({
        getSettings: () => ({ enabled: true }) as never,
        getThread: () => null,
        createCode: () => "AABB01",
        cards: {
          publish: async (card: { conversationKey: string }) => {
            sentCards.push(card.conversationKey)
            return {}
          },
          interactions: { findByRequestRef: () => null },
          resolveDetached() {}
        } as never,
        events: {
          enqueueProactiveReplies: vi.fn(() => {
            throw Error("unexpected unscoped question")
          })
        } as never
      })
      const transport = botInteractionRoutes.setTransport(() => cards)
      const route = botInteractionRoutes.register({
        kind: "group",
        realm: "realm",
        principalId: "owner",
        conversationKey: target.conversationKey!,
        prefix: "核对账单",
        threadId: work.threadId,
        workId: work.id,
        durableBindingId: bindingId,
        botBindingRef: "binding:original:1",
        isCurrent: () => f.host.groupReplyAllowed(local),
        onQuestionDelivered: () => f.host.groupQuestionDelivered(local.id),
        sendQuestionText: async (id, text) => f.host.sendGroupInteraction(local.id, id, text),
        sendAppApprovalNotice: () => false
      })
      try {
        const question = requestUserInput({
          threadId: work.threadId,
          allowDeferredRenderer: true,
          questions: [
            {
              id: "month",
              header: "范围",
              question: "纳入七月吗？",
              options: [{ label: "纳入", description: "包含七月差额" }]
            }
          ]
        })
        void question.catch(() => {})
        const pending = getPendingUserInputForThread(work.threadId)!
        await eventually(() =>
          cards
            ? sentCards.length === 1
            : f.client.submitReply.mock.calls.some(([msg]) => msg.message.content.includes("AABB01"))
        )
        const answer = await questions.resolveAnswer({
          principalId: "owner",
          conversationKey: target.conversationKey!,
          botSenderId: "member-a",
          argument: "AABB01 1"
        })
        expect(answer).toContain("任务将继续")
        expect((await question).answers.month).toMatchObject({ label: "纳入" })
        expect(
          submitUserInputResponse(
            { requestId: pending.requestId, answers: {} },
            { desktopMainFrame: true }
          )
        ).toBe(false)
        expect(
          await questions.resolveAnswer({
            principalId: "owner",
            conversationKey: target.conversationKey!,
            argument: "AABB01 1"
          })
        ).toContain("不存在")
        f.store.recordWorkResultEvidence(local.id, {
          callId: "deliver",
          files: [file],
          assistantMessageId: "file-card"
        })
        f.store.settle(local.id, "completed", null, "核对草稿", [file])
        f.store.flushReplies()
        const review = f.store
          .recentTasks()
          .find((t) => t.origin.kind === "work_result" && t.origin.review?.phase === "review")!
        f.store.transition(review.id, "running")
        f.store.commitWorkResultReview(
          review.id,
          null,
          [{ sourceTaskId: local.id, callId: "deliver", fileIndex: 0 }],
          [],
          undefined,
          {
            messageId: "audit-summary",
            finalText: "七月差额已核实，报告见附件。",
            filesSelected: true
          }
        )
        f.store.settle(review.id, "completed", null, "七月差额已核实，报告见附件。")
        f.store.flushReplies()
        const publication = f.store
          .recentTasks()
          .find((t) => t.origin.kind === "work_result" && t.origin.review?.phase === "publish")!
        f.store.transition(publication.id, "running")
        expect(f.store.acknowledgeWorkResultPublication(publication.id)).toBe(true)
        expect(f.store.acknowledgeWorkResultPublication(publication.id)).toBe(false)
        await eventually(() =>
          f.client.submitReply.mock.calls.some(
            ([post]) => post.message.content === "七月差额已核实，报告见附件。"
          )
        )
        const posts = f.client.submitReply.mock.calls.map(([post]) => post)
        expect(
          posts.filter((post) => post.message.content.includes("AABB01")).length + sentCards.length
        ).toBe(1)
        expect(
          posts.filter((post) => post.message.content === "七月差额已核实，报告见附件。")
        ).toHaveLength(1)
        expect(posts.every((post) => post.conversationKey === target.conversationKey)).toBe(true)
        expect(
          posts.some(
            (post) =>
              post.message.content.includes("草稿") || post.message.content.includes(local.message)
          )
        ).toBe(false)
        expect(
          f.store.im.fileStatuses(f.bot.id, work.threadId, "deliver").map((item) => item.file.name)
        ).toEqual([file.name])
        await eventually(() => uploads.finished.length === 1)
        expect(uploads.routes).toEqual([target.conversationKey])
        expect(f.calls).toHaveLength(0) // Publishing the stored packet added no simulated model run.
        expect(f.service.history(f.bot.id, other.id).items).toEqual([])
      } finally {
        cancelUserInputsForThread(work.threadId, "finished")
        route()
        transport()
        questions.dispose()
      }
    }
  )

  it.each([
    "review queued",
    "legacy review queued",
    "ready to publish",
    "publication queued",
    "legacy publication queued"
  ] as const)(
    "retains the approved App result if the original group is revoked with %s",
    async (stage) => {
      const f = fixture(undefined, undefined, () => false)
      const original = await f.binding()
      const id = botImScopeId("realm", "owner", original.id)
      f.store.setGroupPublicationMode(f.bot.id, id, "manual")
      await f.service.receive(f.event(original, "assigned", "查一下账单"))
      const parent = f.store.recentTasks().find((item) => item.origin.kind === "mock")!
      f.store.transition(parent.id, "running")
      f.store.recordPreparedInput(parent.id, parent.message)
      const { task, work } = f.store.createWork(
        { botId: f.bot.id, operationId: "audit", title: "核账", goal: parent.message },
        { taskId: parent.id, key: "audit", callId: "audit" }
      )
      f.store.transition(parent.id, "completed")
      f.store.transition(task.id, "running")
      f.store.recordPreparedInput(task.id, task.message)
      expect(f.store.armWorkResultReview(task.id, "original-thread", false, true)).toBe(true)
      f.store.settle(task.id, "completed", null, "核对草稿")
      f.store.flushReplies()
      const review = f.store
        .recentTasks()
        .find((t) => t.origin.kind === "work_result" && t.origin.review?.phase === "review")!
      const restoreOldEnvelope = (taskId: string) => {
        // The previous release attached the IM execution permit to these local result steps.
        f.db.run(
          `UPDATE bot_tasks SET mock_source_json=?,
          origin_json=json_remove(origin_json,'$.appGroupBindingId','$.groupReplySource') WHERE id=?`,
          [JSON.stringify(task.mockSource), taskId]
        )
      }
      if (stage === "legacy review queued") restoreOldEnvelope(review.id)
      if (stage === "review queued" || stage === "legacy review queued")
        await f.service.revoke(f.bot.id, original.id, original.version)
      f.store.transition(review.id, "running")
      const finalText = "已核对，差额已结清。"
      f.store.commitWorkResultReview(review.id, null, [], [], undefined, {
        messageId: "conclusion",
        finalText
      })
      f.store.settle(review.id, "completed", null, finalText)
      if (stage === "ready to publish")
        await f.service.revoke(f.bot.id, original.id, original.version)
      const next = await f.binding()
      f.store.flushReplies()
      const publication = f.store
        .recentTasks()
        .find((t) => t.origin.kind === "work_result" && t.origin.review?.phase === "publish")!
      if (stage === "legacy publication queued") restoreOldEnvelope(publication.id)
      if (stage === "publication queued" || stage === "legacy publication queued")
        await f.service.revoke(f.bot.id, original.id, original.version)
      expect(f.store.getTask(publication.id).state).toBe("queued")
      f.store.transition(publication.id, "running")
      expect(f.store.acknowledgeWorkResultPublication(publication.id)).toBe(true)
      expect(f.host.shareDetails(f.bot.id, work.id, "conclusion").summary).toBe(finalText)
      expect(
        f.db.exec("SELECT binding_id,state FROM bot_im_outbox WHERE text=?", [finalText])[0]?.values
      ).toEqual([[id, "blocked"]])
      expect(f.service.history(f.bot.id, next.id).items).toEqual([])
      expect(
        f.client.submitReply.mock.calls.some(([entry]) => entry.message.content === finalText)
      ).toBe(false)
    }
  )

  async function bindOwnerToRoom(f: ReturnType<typeof fixture>, group: BotImBinding) {
    const id = botImScopeId("realm", "owner", group.id)
    const pending = await f.service.create(f.bot.id, "dm", "private-entry", null, undefined, undefined, { id, version: group.version })
    const dm = { ...pending, state: "active" as const, conversationKey: "owner-private" }
    delete dm.instruction
    delete dm.dmGroup
    f.remote.set(dm.id, dm)
    await f.service.list(f.bot.id)
    return dm
  }

  it.each(["accepted", "pending"] as const)(
    "reports only confirmed progress to the final reviewer after a mode change (%s)", async state => {
      const f = fixture(undefined, undefined, () => false)
      const { bot, store, host } = f
      const group = await f.binding()
      const id = botImScopeId("realm", "owner", group.id)
      const root = store.sendAppGroupConversation(bot.id, id, "local", "核对", "app")
      store.transition(root.id, "running")
      store.recordPreparedInput(root.id, root.message)
      const { task } = store.createWork({ botId: bot.id, operationId: "verify", title: "核对", goal: root.message },
        { taskId: root.id, key: "verify", callId: "verify" })
      store.settle(root.id, "completed", null)
      const execution = store.transition(task.id, "running")
      store.recordPreparedInput(task.id, task.message)
      expect(store.armWorkResultReview(task.id, "verify", false, true)).toBe(true)
      host.setGroupPublicationMode(bot.id, id, "sync_conversation")
      expect(store.im.confirmedGroupUpdate(execution, {
        kind: "deadline", fact: "明天", summary: "明天交付"
      })).toBe(true)
      if (state === "accepted") {
        const notice = store.im.beginDelivery("text")!
        expect(notice.text).toBe("明天交付")
        store.im.delivered(notice.id, "accepted")
      }
      host.setGroupPublicationMode(bot.id, id, "key_updates")
      store.settle(execution.id, "completed", null, "已通知")
      store.flushReplies()
      const review = store.recentTasks().find(t => t.origin.kind === "work_result" && t.origin.review?.phase === "review")!
      const context = host.groupTurnContext(store.transition(review.id, "running"))
      expect(context).toContain(state === "accepted" ? "gateway accepted 1 earlier" : "No automatic progress notice")
    }
  )

  it.each(["send", "manual", "cancel", "revoke"] as const)(
    "rechecks automatic room reports after waiting for the gateway (%s)", async action => {
      const f = fixture(async (task, host) => {
        const { origin } = task
        if (origin.kind === "user") {
          host.recordPreparedInput(task.id, task.id, task.message)
          await host.createWork({ botId: task.botId, operationId: "audit", title: "报告", goal: "核对" },
            { taskId: task.id, key: "audit", callId: "audit" })
          return { state: "completed", result: "本人收到" }
        }
        if (origin.kind === "work") {
          host.recordPreparedInput(task.id, task.id, task.message)
          expect(host.armWorkResultReview(task.id, "audit", true)).toBe(true)
          return { state: "completed", result: "内部核对过程" }
        }
        if (origin.kind === "work_result" && origin.review?.phase === "review") {
          const context = host.groupTurnContext(task)
          expect(context).toContain('"replyAudience":"group"')
          expect(context).toContain("No automatic progress notice")
          host.commitWorkResultReview(task.id, null, [], [], undefined, { messageId: "answer", finalText: "公开结果" })
        }
        if (origin.kind === "work_result" && origin.review?.phase === "publish")
          host.acknowledgeWorkResultPublication(task.id)
        return { state: "completed" }
      })
      const group = await f.binding()
      const id = botImScopeId("realm", "owner", group.id)
      const order = new ImDeliveryOrder(() => null)
      Object.assign(f.client, { deliveryOrder: order })
      const release = await order.acquire(group.conversationKey!, "card", nextImDeliveryOrder())
      const row = () => f.db.exec("SELECT state,work_id FROM bot_im_outbox WHERE delivery_kind GLOB 'report:sync:*'")[0]?.values[0]
      try {
        f.host.sendImConversation(f.bot.id, id, "private", "仅本人可见的原始指令", "app")
        await eventually(() => row()?.[0] === "sending")
        if (action === "manual") f.host.setGroupPublicationMode(f.bot.id, id, "manual")
        if (action === "cancel") f.host.stopWork(f.bot.id, String(row()![1]))
        if (action === "revoke") await f.service.revoke(f.bot.id, group.id, group.version)
      } finally { release() }
      await eventually(() => row()?.[0] === (action === "send" ? "accepted" : "blocked"))
      expect(f.client.submitReply.mock.calls.map(([r]) => [r.conversationKey, r.message.content]))
        .toEqual(action === "send" ? [[group.conversationKey, "公开结果"]] : [])
      expect(f.errors).toEqual([])
    }
  )

  it.each((["independent", "connect_current"] as const).flatMap(room =>
    (["key_updates", "sync_conversation", "manual"] as const).flatMap(mode =>
      (["app", "owner"] as const).map(entry => ({ room, entry, mode })))))(
    "syncs only the approved task result from $entry in $room under $mode",
    async ({ room, entry, mode }) => {
      const f = fixture(undefined, undefined, () => false, undefined, undefined, 2, undefined, undefined, {
        withContextTransition: async (_bot, _thread, apply) => apply("native/1")
      })
      const { store, bot, host } = f
      const group = await f.binding("group", { mode: room })
      await f.binding()
      const id = botImScopeId("realm", "owner", group.id)
      host.setGroupPublicationMode(bot.id, id, mode)
      const sync = mode === "sync_conversation"
      if (entry === "owner") {
        const dm = room === "connect_current" ? await f.binding("dm") : await bindOwnerToRoom(f, group)
        await f.service.receive(f.event(dm, "private-instruction", "核对账单"))
      } else host.sendImConversation(bot.id, id, "private-instruction", "核对账单", sync ? "sync" : "app")
      const parent = store.recentTasks()[0]
      store.transition(parent.id, "running")
      store.recordPreparedInput(parent.id, parent.message)
      const { work, task } = store.createWork({ botId: bot.id, title: "账单", goal: "核对", operationId: "check" },
        { taskId: parent.id, key: "check", callId: "check", delivery: { requiredFiles: ["report.md"] } })
      store.settle(parent.id, "completed", null, "已开始")
      const execution = store.transition(task.id, "running")
      expect(execution.threadContext?.mode).toBe(room)
      expect(execution.origin.groupReplySource).toBeUndefined()
      expect(execution.mockSource?.personal === true).toBe(entry === "owner")
      store.recordPreparedInput(task.id, task.message)
      expect(store.armWorkResultReview(task.id, "report", false, true)).toBe(true)
      const change = { kind: "deadline" as const, fact: "明天", summary: "明天交付" }
      expect(store.im.confirmedGroupUpdate(execution, change)).toBe(sync)
      expect(store.im.confirmedGroupUpdate(execution, change)).toBe(false)
      const posts = () => f.db.exec(`SELECT text,files_json IS NOT NULL FROM bot_im_outbox WHERE binding_id=? AND work_id=?
        AND state='pending' ORDER BY rowid`, [id, work.id])[0].values
      expect(posts()).toEqual(sync ? [["明天交付", 0]] : [])
      const file = { name: "report.md", filePath: "/work/report.md", attachmentPath: "/saved/v2/report.md", size: 8 }
      store.recordWorkResultEvidence(task.id, { callId: "final", files: [file], assistantMessageId: "final" })
      store.settle(task.id, "completed", null, "内部执行记录")
      const next = (phase: "review" | "publish") => {
        store.flushReplies()
        const item = store.recentTasks().find(t => t.origin.kind === "work_result" && t.origin.review?.phase === phase && t.state === "queued")!
        return store.transition(item.id, "running")
      }
      const review = next("review")
      store.commitWorkResultReview(review.id, null, [], [], undefined, { messageId: "answer", finalText: "正式报告" })
      store.settle(review.id, "completed", null)
      const publication = next("publish")
      expect(store.acknowledgeWorkResultPublication(publication.id)).toBe(true)
      store.settle(publication.id, "completed", null)
      expect(posts()).toEqual(mode === "manual" ? [] : [["正式报告", 0], ["", 1]])
      if (entry === "owner") expect(f.db.exec(`SELECT count(*) FROM bot_im_outbox
        WHERE binding_id!=? AND text='正式报告'`, [id])[0].values).toEqual([[1]])
      if (sync) {
        host.setGroupPublicationMode(bot.id, id, "key_updates")
        expect(posts()).toEqual([["正式报告", 0], ["", 1]])
      }
      host.setGroupPublicationMode(bot.id, id, "manual")
      expect(posts()).toEqual([])
      store.shareWorkResult(bot.id, work.id, publication.requestId, id, [], group.version)
      expect(posts()).toEqual([["正式报告", 0]])
    }
  )

  it("optional main sync does not publish a new App task's execution or its working files", async () => {
    const f = fixture(undefined, undefined, () => false)
    const group = await f.binding()
    const id = botImScopeId("realm", "owner", group.id)
    f.store.setGroupPublicationMode(f.bot.id, id, "sync_conversation")
    const root = f.store.sendAppGroupConversation(f.bot.id, id, "desk-check", "检查账单", "sync")
    f.store.transition(root.id, "running")
    f.store.recordPreparedInput(root.id, root.message)
    const { task, work } = f.store.createWork(
      { botId: f.bot.id, operationId: "desk", title: "账单", goal: root.message },
      { taskId: root.id, key: "desk", callId: "desk" }
    )
    expect(task.mockSource ?? task.origin.groupReplySource).toBeUndefined()
    f.store.settle(root.id, "completed", null, "已开始检查。")
    f.store.transition(task.id, "running")
    const local = f.store.enqueue({
      botId: f.bot.id,
      workId: work.id,
      requestId: "working",
      message: "内部补充"
    })
    expect(local.origin.groupReplySource).toBeUndefined()
    f.store.settle(task.id, "completed", null, "草稿", [
      { name: "raw.txt", filePath: "/private/raw.txt", size: 3 }
    ])
    f.store.transition(local.id, "running")
    f.store.settle(local.id, "completed", null, "内部补充的结果")
    const toolOnly = f.store.sendAppGroupConversation(f.bot.id, id, "tool-only", "刷新一下", "sync")
    f.store.transition(toolOnly.id, "running")
    f.store.settle(toolOnly.id, "completed", null, "")
    expect(f.db.exec("SELECT text FROM bot_im_outbox ORDER BY queue_seq")[0].values).toEqual([
      ["来自 App 的消息\n---\n检查账单"],
      ["已开始检查。"],
      ["来自 App 的消息\n---\n刷新一下"]
    ])
  })

  it("retires stale question codes after an App answer or restart, including attempted deliveries", async () => {
    const f = fixture(undefined, undefined, () => false)
    const group = await f.binding()
    await f.service.receive(f.event(group, "group-question", "请核账"))
    const parent = f.store.recentTasks().find((t) => t.origin.kind === "mock")!
    f.store.transition(parent.id, "running")
    const { task } = f.store.createWork(
      { botId: f.bot.id, operationId: "audit", title: "核账", goal: parent.message },
      { taskId: parent.id, key: "audit", callId: "audit" }
    )
    f.store.transition(task.id, "running")
    const first = "user-input-request:first:0"
    expect(f.host.sendGroupInteraction(task.id, first, "first question")).toBe(true)
    const attempt = f.store.im.beginDelivery("text")!
    f.store.im.delivered(attempt.id, "pending")
    f.host.closeGroupInteraction(task.id, "first")
    expect(f.host.sendGroupInteraction(task.id, "approval-request:second", "second question")).toBe(
      true
    )
    expect(f.store.im.beginDelivery("text")?.text).toBe("second question")
    f.store.im.recover()
    expect(f.store.im.beginDelivery("text")).toBeNull()
    expect(
      f.db.exec(
        "SELECT state,reason_code FROM bot_im_outbox WHERE delivery_kind LIKE 'group_action:%'"
      )[0].values
    ).toEqual([
      ["blocked", "action_resolved"],
      ["blocked", "action_resolved"]
    ])
  })

  it.each([
    "text", "card", "partial", "app", "rebound", "clear", "manual", "replace", "clear on resume", "repair", "stale",
    "addressed", "addressed and private",
    "confirm app", "confirm repair", "confirm only", "review only", "unarmed", "declined", "stale review"
  ] as const)("restores the original group question and resumes exactly once (%s)", async kind => {
    const dir = await mkdtemp(join(tmpdir(), "bot-group-question-"))
    const path = join(dir, "restart.sqlite")
    const option = { label: "五月", description: "核对五月账单" }
    const questions = ["month", "repeat"].map(id => ({ id, header: "月份", question: "需要核对哪个月？", options: [option] }))
    let workId = "", taskId = "", bindingId = "", room = "", savedTag = ""
    const cards = { publish: vi.fn(async (input: { onRegistered?: (tag: string) => void }) => {
      savedTag = "group-question-tag"
      input.onRegistered?.(savedTag)
      return { interactionId: "card" }
    }), interactions: { findByRequestRef: () => null }, resolveDetached: vi.fn() }
    const newRemote = () => new ImRemoteUserInputService({ getSettings: () => ({ enabled: true }) as never,
      getThread: () => null, conversations: { getReplyMode: () => "card" } as never, cards: cards as never })
    const live = newRemote()
    const [author, chosen, replacement] = ["a", "b", "c"].map(id => id.repeat(64))
    const addressed = kind === "addressed" || kind === "addressed and private"
    const repair = kind === "repair" || kind === "confirm repair"
    const delivery: import("../../shared/bots/work").BotResultDelivery | undefined =
      kind === "review only" ? { review: "independent" } :
      kind === "confirm only" ? { confirmBeforeSending: true } :
      ["confirm app", "confirm repair", "unarmed", "declined", "stale review"].includes(kind)
        ? { confirmBeforeSending: true, review: "independent" } : undefined
    const f = fixture(async (task, host, signal, waiting) => {
      if (task.origin.kind === "work_result" && task.origin.review?.phase === "review") {
        expect(host.commitWorkResultReview(task.id, {
          kind: "repair", gap: "缺少月份", instruction: "核实月份", evidenceIds: []
        }, []).state).toBe("repair")
        return { state: "completed" }
      }
      if (!task.workId) {
        f.store.recordPreparedInput(task.id, task.message)
        workId = f.store.createWork({ botId: f.bot.id, operationId: "audit", title: "核账", goal: task.message },
          { taskId: task.id, key: "work", callId: "work", delivery }).work.id
        return { state: "completed", result: "已开始" }
      }
      host.recordPreparedInput(task.id, task.id, task.message)
      if (task.origin.kind === "work" && task.origin.dispatch === "create") {
        if (repair || kind === "app" || (delivery && kind !== "unarmed"))
          expect(host.armWorkResultReview(task.id, "audit", true)).toBe(true)
        if (kind !== "partial") {
          await host.searchGroupMembers(task.id, undefined, "王宁", 0)
          if (kind !== "addressed and private") host.setReplyMentions(task.id, kind === "clear" ? [] : [chosen])
        }
        if (repair) return { state: "completed", result: "账单初稿" }
      }
      taskId = task.id
      claimLocalThreadRunLease({ threadId: task.threadId, owner: "bot", runId: taskId })
      const requestId = "month-question"
      const target = addressed && host.questionMentions(task.id, [chosen])
      const releaseRoute = target ? botInteractionRoutes.addressQuestion(requestId, {
        threadId: task.threadId, kind: "group", realm: "realm", principalId: "owner", conversationKey: room,
        prefix: "核账", workId, durableBindingId: bindingId, botBindingRef: "binding:room:1", isCurrent: target.isCurrent,
        addressed: { taskId, refs: [chosen], names: target.names, groupName: "核账群" }
      }) : botInteractionRoutes.register({ threadId: task.threadId, kind: "group", realm: "realm",
        principalId: "owner", conversationKey: room, prefix: "核账", workId, durableBindingId: bindingId,
        isCurrent: () => host.groupReplyAllowed(task), sendAppApprovalNotice: () => false,
        sendQuestionText: async (id, text) => host.sendGroupInteraction(task.id, id, text) })
      try {
        waiting(true)
        await requestUserInput({ requestId, threadId: task.threadId, questions, allowDeferredRenderer: true, abortSignal: signal })
        return { state: "completed" }
      } finally { releaseRoute(); releaseLocalThreadRunLease(task.threadId, "bot", taskId) }
    }, undefined, () => true, undefined, undefined, 2, undefined, undefined, {
      pendingUserInput: task => getPendingUserInputForThread(task.threadId),
      subscribeWorkQuestionChanges: subscribeDesktopUserInputChanges, bindWorkUserInputResponse
    })
    const useCard = addressed || kind === "card" || kind === "partial"
    Object.assign(f.client, { supportsBotCards: () => useCard, supportsGroupMentions: () => true,
      searchGroupMembers: async () => ({ members: [{ memberRef: chosen, name: "王宁", role: "member" }], hasMore: false }) })
    const group = await f.binding(), other = await f.binding()
    room = group.conversationKey!
    bindingId = botImScopeId("realm", "owner", group.id)
    const otherBinding = botImScopeId("realm", "owner", other.id)
    const request = f.event(group, "audit", "请核账")
    request.route.senderId = author
    if (addressed) f.host.sendImConversation(f.bot.id, bindingId, "private-ask", "检查一下", "app")
    else await f.service.receive(request)
    let restored: LocalBotHost | undefined, db: NativeSqliteAdapter | undefined
    let reconnect: BotImChannelService | undefined, after: ImRemoteUserInputService | undefined
    try {
      await eventually(() => Boolean(workId && f.store.getPendingWorkUserInput(workId)?.imProgress))
      const first = f.store.getPendingWorkUserInput(workId)!
      const command = { principalId: "owner", conversationKey: room, botSenderId: "member-b" }
      expect(await live.resolveAnswer({ ...command, argument: first.imProgress!.code + " 1" })).toContain("已记录第 1 题")
      const next = f.store.getPendingWorkUserInput(workId)!.imProgress!
      expect(next.code).not.toBe(first.imProgress!.code)
      expect(next.answers.month).toMatchObject({ optionIndex: 0 })
      if (repair) f.db.run(`UPDATE bot_work_items SET work_review_json=json_remove(work_review_json,'$.replyInput')
        WHERE id=?`, [workId])
      if (kind === "stale review") f.db.run(`UPDATE bot_work_items SET work_review_json=json_set(work_review_json,
        '$.requestTaskId','other-input','$.executionTaskId','other-execution') WHERE id=?`, [workId])
      if (kind === "stale") f.db.run(`UPDATE bot_tasks SET im_reply_mentions_json=json_set(im_reply_mentions_json,
        '$.grantVersion',0) WHERE id=?`, [taskId])
      f.db.run("VACUUM INTO ?", [path])
      live.dispose()
      f.service.stop()
      await f.host.stop()

      db = new NativeSqliteAdapter(new DatabaseSync(path))
      const store = new BotStore(db)
      let allowResume = false, available = () => {}
      const executed: BotTask[] = []
      restored = new LocalBotHost(store, { onAvailable: listener => { available = listener; return () => {} },
        acquire: (_bot, task) => allowResume && task.origin.kind === "work" ? { release() {}, execute: async () => {
          executed.push(task)
          restored!.recordPreparedInput(task.id, task.id, task.message)
          if (kind === "replace" || kind === "clear on resume")
            store.im.setReplyMentions(store.getTask(task.id), kind === "replace" ? [replacement] : [])
          return { state: "completed", result: "已按答复核对" }
        } } : null })
      reconnect = new BotImChannelService(f.client, "realm", () => restored!)
      after = newRemote()
      store.im.recoverInterruptedBatch()
      expect(db.exec("SELECT text FROM bot_im_outbox WHERE source_task_id=? AND delivery_kind='final'", [taskId])[0].values).toEqual([])
      const response = { requestId: first.requestId, answers: { month: next.answers.month,
        repeat: kind === "partial" ? { type: "skipped" as const, questionId: "repeat" } :
          { type: "option" as const, questionId: "repeat", optionIndex: 0, ...option } } }
      const resume = () => store.pendingTasksForThread(first.request.threadId)
        .filter(item => item.requestId === `work-input-resume-${first.requestId}`)
      const text = (overrides = {}) => after!.resolveAnswer({ ...command, argument: next.code + " 1", ...overrides })
      expect(await text({ argument: first.imProgress!.code + " 1" })).not.toContain("任务将继续执行")
      expect(await text({ conversationKey: other.conversationKey })).not.toContain("任务将继续执行")
      expect(await text({ principalId: "other" })).not.toContain("任务将继续执行")
      expect(restored.pendingWorkQuestions(f.bot.id, otherBinding, workId)).toEqual([])
      expect(() => restored!.answerWorkQuestion(f.bot.id, taskId, response, otherBinding)).toThrow()
      expect(restored.pendingWorkQuestions(f.bot.id, bindingId, workId)).toMatchObject([{ taskId, request: { requestId: first.requestId } }])
      if (kind === "rebound") {
        restored.registerImBinding("realm", "owner", { ...group, version: group.version + 1 })
        expect(await text()).not.toContain("任务将继续执行")
        expect(() => restored!.answerWorkQuestion(f.bot.id, taskId, response, bindingId)).toThrow()
        expect(resume()).toEqual([])
        return
      }
      if (kind === "text") {
        // The pending question still owns its interrupted execution after the
        // ordinary task cutoff, even when all IM receipts have settled.
        db.run("UPDATE bot_im_ingress SET needs_ack=0")
        db.run("UPDATE bot_im_outbox SET state='sent' WHERE state='pending'")
        ageTaskHistory(db, store.getTask(taskId))
        store.pruneTaskHistory()
        expect(store.getTask(taskId).state).toBe("interrupted")
      }
      if (kind === "manual") restored.setGroupPublicationMode(f.bot.id, bindingId, "manual")
      if (useCard) {
        const replies = vi.fn(async () => [])
        const closeForgotten = vi.fn()
        const router = new ImCardReceiptRouter({ cards: { interactions: new ImCardInteractionStore(),
          acknowledgeReceipt: vi.fn(), closeForgotten } as never, events: { enqueueProactiveReplies: replies }, userInput: after })
        const receipt = { schemaVersion: 1 as const, receiptId: "clicked", kind: "user_input" as const, tag: savedTag,
          interactionId: "card", principalId: "owner", conversationKey: room,
          feedback: kind === "partial" ? [] : [{ key: "q1", value: "0" }], occurredAt: "2026-12-02T00:00:00Z" }
        expect(savedTag).toBeTruthy()
        await router.handle({ ...receipt, receiptId: "other-group", conversationKey: other.conversationKey! })
        expect(closeForgotten).not.toHaveBeenCalled()
        await router.handle(receipt)
        expect(replies).toHaveBeenCalledWith([expect.objectContaining({ message: { type: "text", content: expect.stringContaining("任务将继续执行") } })])
        expect(closeForgotten).toHaveBeenCalledOnce()
        if (kind === "partial") expect(JSON.stringify(closeForgotten.mock.calls)).toContain("已回答 1 项，跳过 1 项")
        await router.handle(receipt)
      } else if (kind === "app" || kind === "confirm app") restored.answerWorkQuestion(f.bot.id, taskId, response, bindingId)
      else expect(await text()).toContain("任务将继续执行")
      expect(resume()).toHaveLength(1)
      expect(resume()[0]).toMatchObject({ workId, threadId: first.request.threadId, origin: {
        ...(addressed ? { appGroupBindingId: bindingId } : { groupReplySource: { bindingId, eventId: expect.any(String) } }),
        resumedUserInput: { response: { answers: response.answers } } } })
      if (addressed) expect(resume()[0].origin.groupReplySource).toBeUndefined()
      expect(await text()).not.toContain("任务将继续执行")
      expect(() => restored!.answerWorkQuestion(f.bot.id, taskId, response, bindingId)).toThrow()
      expect(resume()).toHaveLength(1)
      const resumed = resume()[0]
      if (kind === "manual") restored.setGroupPublicationMode(f.bot.id, bindingId, "key_updates")
      const reviewed = Boolean(delivery && kind !== "unarmed" && kind !== "stale review")
      expect(store.workResultReviewActiveForExecution(resumed.id)).toBe(reviewed)
      allowResume = true
      available()
      await eventually(() => store.getTask(resumed.id).state === "completed")
      expect(executed.filter(task => task.id === resumed.id)).toHaveLength(1)
      const replies = () => db!.exec(`SELECT mention_refs_json,text FROM bot_im_outbox
        WHERE work_id=? AND (delivery_kind='final' OR delivery_kind GLOB 'report:*')`, [workId])[0].values
      if (delivery) {
        expect(replies()).toEqual([])
        expect(resumed.origin).toMatchObject({ delivery })
        if (!reviewed) return
        const original = f.calls.find(t => t.origin.kind === "work" && t.origin.dispatch === "create")!
        const nextPhase = (phase: "review" | "confirm" | "publish") => {
          store.flushReplies()
          const pending = store.recentTasks().find(t => t.state === "queued" && t.origin.kind === "work_result" &&
            t.origin.workId === workId && t.origin.review?.phase === phase)!
          return store.transition(pending.id, "running")
        }
        const report = nextPhase("review")
        expect(store.getWorkResultReview(report.id)).toMatchObject({
          requestTaskId: original.id, executionTaskId: resumed.id, incarnation: "audit", delivery,
          requests: expect.arrayContaining([expect.objectContaining({ id: original.id, text: original.message })]),
          outcome: { text: "已按答复核对" }
        })
        store.commitWorkResultReview(report.id, null, [], [], undefined, { messageId: "checked", finalText: "正式核对结果" })
        store.settle(report.id, "completed", null)
        if (delivery.confirmBeforeSending) {
          const confirmation = nextPhase("confirm")
          expect(store.pendingResultConfirmation(confirmation.id)).toMatchObject({ summary: "正式核对结果" })
          expect(replies()).toEqual([])
          store.resolveResultConfirmation(confirmation.id, kind !== "declined")
          store.settle(confirmation.id, "completed", null)
          if (kind === "declined") {
            store.flushReplies()
            expect(replies()).toEqual([])
            expect(store.recentTasks().some(t => t.origin.kind === "work_result" && t.origin.review?.phase === "publish")).toBe(false)
            return
          }
        }
        const publish = nextPhase("publish")
        expect(store.acknowledgeWorkResultPublication(publish.id)).toBe(true)
        expect(store.acknowledgeWorkResultPublication(publish.id)).toBe(false)
        store.settle(publish.id, "completed", null)
        expect(replies()[0][1]).toContain("正式核对结果")
        expect(replies()[0][1]).not.toContain("已按答复核对")
      }
      if (addressed) {
        expect(replies()).toEqual([])
        const directed = db.exec("SELECT mention_refs_json FROM bot_im_outbox WHERE work_id=? AND delivery_kind='mention:reply'", [workId])[0].values
        expect(directed).toHaveLength(kind === "addressed" ? 1 : 0)
        if (directed.length) expect(JSON.parse(String(directed[0][0])).mentionMemberRefs).toEqual([chosen])
        return
      }
      const final = replies()
      expect(final).toHaveLength(1)
      const mention = final[0][0] ? JSON.parse(String(final[0][0])) : null
      if (kind === "clear" || kind === "manual" || kind === "clear on resume") expect(mention).toBeNull()
      else if (kind === "partial" || kind === "stale")
        expect(mention).toMatchObject({ mentionMemberRefs: [author], mentionOriginEventId: "audit" })
      else expect(mention).toMatchObject({ mentionMemberRefs: [kind === "replace" ? replacement : chosen],
        replyLabels: kind === "replace" ? [] : ["王宁"], nativeAt: true })
      expect(db.exec("SELECT id FROM bot_tasks WHERE im_reply_mentions_json IS NOT NULL")[0].values)
        .toEqual(kind === "stale" ? [[taskId]] : [])
    } finally {
      live.dispose(); after?.dispose(); reconnect?.stop()
      await restored?.stop(); db?.close()
      await rm(dir, { recursive: true, force: true })
    }
  })

  it("keeps a legacy group question with no resumable code actionable in the App after restart", async () => {
    const f = fixture(undefined, undefined, () => false)
    const group = await f.binding()
    const id = botImScopeId("realm", "owner", group.id)
    f.store.setGroupPublicationMode(f.bot.id, id, "manual")
    await f.service.receive(f.event(group, "ledger", "核对账单"))
    const parent = f.store.recentTasks().find((t) => t.origin.kind === "mock")!
    f.store.transition(parent.id, "running")
    const { task, work } = f.store.createWork(
      { botId: f.bot.id, operationId: "check", title: "核对账单", goal: parent.message },
      { taskId: parent.id, key: "check", callId: "check" }
    )
    f.store.transition(task.id, "running")
    f.store.transition(task.id, "waiting_user")
    const option = { label: "五月", description: "核对五月账单" }
    const question = { id: "month", header: "月份", question: "需要核对哪个月？", options: [option] }
    const requestId = "awaiting-month"
    expect(
      f.store.recordWorkUserInput({
        requestId,
        workId: work.id,
        taskId: task.id,
        bindingId: id,
        expectedBoardEpoch: f.store.getBoardWork(work.id).boardEpoch,
        payload: {
          requestId,
          threadId: work.threadId,
          questions: [question],
          createdAt: "2026-12-01 09:00:00"
        }
      })
    ).toBe(true)
    expect(
      f.host.sendGroupInteraction(task.id, `user-input-request:${requestId}:0`, "请用旧答题码回答")
    ).toBe(true)
    f.store.im.recover()
    const saved = f.db.exec("SELECT id,text,state FROM bot_im_outbox WHERE work_id=?", [work.id])[0]
      .values
    expect(saved).toEqual([
      [expect.any(String), "请使用 App 的同事打开「核对账单」回答待处理的问题。", "pending"]
    ])
    f.host.setImOnline(f.bot.id, id, false)
    f.store.answerWorkUserInputAfterRestart(work.id, task.id, {
      requestId,
      answers: {
        month: { type: "option", questionId: "month", optionIndex: 0, ...option }
      }
    })
    const resumed = f.store
      .recentTasks()
      .filter((t) => t.requestId === `work-input-resume-${requestId}`)
    expect(resumed).toHaveLength(1)
    expect(resumed[0].threadId).toBe(work.threadId)
    expect(resumed[0].mockSource).toBeUndefined()
    expect(resumed[0].origin.groupReplySource).toEqual(task.mockSource)
    expect(
      f.db.exec("SELECT state,reason_code FROM bot_im_outbox WHERE id=?", [saved[0][0]])[0].values
    ).toEqual([["blocked", "action_resolved"]])
  })

  it.each(["pending", "claimed"] as const)("withdraws optional progress before delivery (%s)", async phase => {
    const f = fixture(undefined, undefined, () => false)
    const binding = await f.binding()
    f.host.setGroupPublicationMode(f.bot.id, botImScopeId("realm", "owner", binding.id), "sync_conversation")
    await f.service.receive(f.event(binding, "assignment", "核对账单"))
    const parent = f.store.recentTasks().find(task => task.mockSource?.eventId)!
    f.store.transition(parent.id, "running")
    const { task } = f.store.createWork(
      { botId: f.bot.id, operationId: "account", title: "核账", goal: "核账" },
      { taskId: parent.id, key: "account", callId: "account" }
    )
    f.store.settle(parent.id, "completed", null, "已开始")
    f.store.transition(task.id, "running")
    const change = { kind: "deadline" as const, fact: "明早九点", summary: "明早九点给结论。" }
    f.store.im.confirmedGroupUpdate(task, change)
    const reply = f.store.im.beginDelivery("text")!
    expect(reply.text).toBe("已开始")
    f.store.im.delivered(reply.id, "sent")
    const claimed = phase === "claimed" ? f.store.im.beginDelivery("text") : null
    f.host.setGroupPublicationMode(f.bot.id, botImScopeId("realm", "owner", binding.id), "key_updates")
    if (phase === "claimed") {
      expect(claimed?.text).toBe(change.summary)
      expect(f.host.mayDeliverImReply(claimed!.id)).toBe(false)
    }
    f.host.setGroupPublicationMode(f.bot.id, botImScopeId("realm", "owner", binding.id), "sync_conversation")
    expect(f.store.im.beginDelivery("text")).toBeNull()
    expect(f.db.exec("SELECT state,reason_code FROM bot_im_outbox WHERE delivery_kind LIKE 'group_update:%'")[0].values)
      .toEqual([["blocked", "optional_withdrawn"]])
  })

  it("upgrades an existing group once and withdraws only unsubmitted optional posts, including their replies", async () => {
    const f = fixture(undefined, undefined, () => false)
    const group = await f.binding(),
      id = botImScopeId("realm", "owner", group.id)
    f.db.run("UPDATE bot_im_bindings SET publication_mode=NULL WHERE id=?", [id])
    expect(f.store.imGateway.groupConversations().find((item) => item.id === id)).toMatchObject({
      publicationMode: "key_updates",
      showPublicationUpgrade: true
    })
    f.store.setGroupPublicationMode(f.bot.id, id)
    expect(
      f.store.imGateway.groupConversations().find((item) => item.id === id)?.showPublicationUpgrade
    ).toBeUndefined()
    f.store.setGroupPublicationMode(f.bot.id, id, "sync_conversation")
    const first = f.store.sendAppGroupConversation(f.bot.id, id, "accepted-first", "A", "sync")
    const submitted = f.store.im.beginDelivery("text")!
    f.store.im.delivered(submitted.id, "sent")
    const second = f.store.sendAppGroupConversation(f.bot.id, id, "optional-second", "B", "sync")
    for (const [task, result] of [
      [first, "A reply"],
      [second, "B reply"]
    ] as const) {
      f.store.transition(task.id, "running")
      f.store.settle(task.id, "completed", null, result)
    }
    f.store.setGroupPublicationMode(f.bot.id, id, "manual")
    expect(f.store.im.beginDelivery("text")?.text).toBe("A reply")
    expect(
      f.db.exec(
        "SELECT text FROM bot_im_outbox WHERE reason_code='app_sync_disabled' ORDER BY queue_seq"
      )[0].values
    ).toEqual([["来自 App 的消息\n---\nB"], ["B reply"]])
    expect(() => f.store.sendAppGroupConversation(f.bot.id, id, "stale", "C", "sync")).toThrow(
      /设置已变化/
    )
    f.store.setGroupPublicationMode(f.bot.id, id, "sync_conversation")
    expect(f.store.im.beginDelivery("text")).toBeNull()
  })

  it("keeps group preferences across the six-column preview, an older App route write, and a restart", async () => {
    const f = fixture(undefined, undefined, () => false)
    const groups = [await f.binding(), await f.binding(), await f.binding()]
    const ids = groups.map(group => botImScopeId("realm", "owner", group.id))
    f.service.stop()
    const directory = await mkdtemp(join(tmpdir(), "bot-publication-upgrade-"))
    cleanups.push(() => rm(directory, { recursive: true, force: true }))
    const path = join(directory, "control.sqlite")
    f.db.run("VACUUM INTO ?", [path])
    function open(body: (db: NativeSqliteAdapter) => void) {
      const db = new NativeSqliteAdapter(new DatabaseSync(path))
      try { body(db) } finally { db.close() }
    }
    open(db => {
      // The first publication build stored preferences in this sixth column.
      db.run("ALTER TABLE bot_im_bindings DROP COLUMN publication_mode")
      db.run("ALTER TABLE bot_im_routes ADD COLUMN publication_mode TEXT")
      db.run("UPDATE bot_im_routes SET publication_mode='manual' WHERE id=?", [ids[0]])
      db.run("UPDATE bot_im_routes SET publication_mode='sync_conversation' WHERE id=?", [ids[1]])
    })
    function expectPreferences(store: BotStore) {
      expect(ids.map(id => store.imGateway.publicationMode(id))).toEqual(["manual", "sync_conversation", "key_updates"])
      const saved = store.imGateway.groupConversations()
      expect(ids.map(id => saved.find(group => group.id === id)?.showPublicationUpgrade)).toEqual([undefined, undefined, true])
    }
    open(db => {
      expectPreferences(new BotStore(db))
      expect(db.exec("PRAGMA table_info(bot_im_routes)")[0].values.map(row => row[1]))
        .toEqual(["id", "realm", "principal", "bot_id", "binding_json"])
    })
    const renamed = { ...groups[0], peerLabel: "旧版更新的群名" }
    const added = { ...groups[0], id: "old-client-added", conversationKey: "new-route" }
    const addedId = botImScopeId("realm", "owner", added.id)
    open(db => {
      // Exact registration statement used by 8c87f169d, including its positional values.
      const sql = "INSERT INTO bot_im_routes VALUES(?,?,?,?,?) ON CONFLICT(id) DO UPDATE SET binding_json=excluded.binding_json"
      db.run(sql, [ids[0], "realm", "owner", f.bot.id, JSON.stringify(renamed)])
      db.run(sql, [addedId, "realm", "owner", f.bot.id, JSON.stringify(added)])
    })
    open(db => {
      const restored = new BotStore(db)
      expectPreferences(restored)
      expect(restored.imGateway.binding(ids[0])?.binding.peerLabel).toBe(renamed.peerLabel)
      expect(restored.imGateway.binding(addedId)?.binding.conversationKey).toBe(added.conversationKey)
    })
  })

  it("withdraws only this group's unsent posts and looks up each parent by ID, regardless of historical receipts", async () => {
    const f = fixture(undefined, undefined, () => false)
    const group = await f.binding(), other = await f.binding()
    f.service.stop()
    const id = botImScopeId("realm", "owner", group.id), otherId = botImScopeId("realm", "owner", other.id)
    f.store.setGroupPublicationMode(f.bot.id, id, "sync_conversation")
    f.store.setGroupPublicationMode(f.bot.id, otherId, "sync_conversation")
    const pending = f.store.sendAppGroupConversation(f.bot.id, id, "pending-here", "A", "sync")
    const unrelated = f.store.sendAppGroupConversation(f.bot.id, otherId, "pending-there", "B", "sync")
    f.store.transition(pending.id, "running")
    f.store.settle(pending.id, "completed", null, "A reply")
    f.db.run(`WITH RECURSIVE history(n) AS (VALUES(1) UNION ALL SELECT n+1 FROM history WHERE n<4096)
      INSERT INTO bot_im_outbox (id,bot_id,binding_id,grant_version,conversation_id,reply_to_message_id,source_task_id,text,state,created_at,delivery_kind,attempts)
      SELECT 'sent-'||n,?,?,1,?,'prior','source-'||n,'delivered','sent',n,'final',1 FROM history`,
      [f.bot.id, id, pending.origin.groupReplySource!.conversationId])
    const statements = vi.spyOn(f.db, "run")
    f.store.setGroupPublicationMode(f.bot.id, id, "manual")
    const updates = statements.mock.calls.filter(([sql]) => /UPDATE bot_im_outbox\b/.test(sql))
    const withdrawals = statements.mock.calls.filter(([sql]) => /UPDATE bot_tasks .*SET im_reply_mentions_json/.test(sql))
    statements.mockRestore()
    expect(withdrawals).toHaveLength(1)
    const [sql, args] = withdrawals[0]
    const selectionPlan = f.db.exec("EXPLAIN QUERY PLAN " + sql, args)[0].values.map(row => String(row[3])).join("\n")
    expect(selectionPlan).toContain("bot_tasks_im_work_mentions")
    expect(selectionPlan).not.toMatch(/\bSCAN\b/)
    expect(updates).toHaveLength(4)
    const plans = updates.map(([sql, args]) =>
      f.db.exec("EXPLAIN QUERY PLAN " + sql, args)[0].values.map(row => String(row[3])).join("\n"))
    expect(plans.filter(plan => plan.includes("bot_im_unsent_by_binding"))).toHaveLength(3)
    expect(plans.filter(plan => plan.includes("bot_im_unfrozen_replies"))).toHaveLength(1)
    expect(plans.every(plan => !/\bSCAN\b|LIST SUBQUERY/.test(plan))).toBe(true)
    expect(plans.some(plan => /SEARCH parent .*\(id=\?\)/.test(plan))).toBe(true)
    expect(f.db.exec("SELECT text FROM bot_im_outbox WHERE reason_code='app_sync_disabled' ORDER BY queue_seq")[0].values)
      .toEqual([["来自 App 的消息\n---\nA"], ["A reply"]])
    expect(f.db.exec("SELECT state FROM bot_im_outbox WHERE id=?", [unrelated.origin.groupReplySource!.desktopMessageId])[0].values)
      .toEqual([["pending"]])
  })

  it("only searches active executions when appending to a group work with a long completed history", async () => {
    const f = fixture(undefined, undefined, () => false)
    const group = await f.binding(), id = botImScopeId("realm", "owner", group.id)
    f.service.stop()
    const { work, task } = f.store.createWork({
      botId: f.bot.id, operationId: "group-work", title: "核对", goal: "核对账单", imConversationId: id
    })
    f.store.transition(task.id, "running")
    f.store.transition(task.id, "completed")
    f.db.run(`WITH RECURSIVE history(n) AS (VALUES(1) UNION ALL SELECT n+1 FROM history WHERE n<4096)
      INSERT INTO bot_tasks (id,bot_id,request_id,message,state,created_at,updated_at,origin_json,thread_id,work_id)
      SELECT 'past-'||n,?,'past-'||n,'complete','completed',n,n,'{"kind":"user"}',?,? FROM history`,
      [f.bot.id, work.threadId, work.id])
    const reads = vi.spyOn(f.db, "prepare")
    const next = f.store.enqueue({ botId: f.bot.id, workId: work.id, requestId: "new-instruction", message: "补充口径" })
    const lookup = reads.mock.calls.find(([sql]) => sql.includes("json_type(origin_json,'$.groupReplySource')"))
    reads.mockRestore()
    expect(next.origin.groupReplySource).toEqual(task.mockSource)
    expect(lookup).toBeDefined()
    const [sql, args] = lookup!
    const plan = f.db.exec("EXPLAIN QUERY PLAN " + sql, args)[0].values.map(row => String(row[3])).join("\n")
    expect(plan).toContain("bot_tasks_work_active")
    expect(plan).not.toContain("bot_tasks_work_order")
  })

  it("posts once in the chosen group, runs on its thread, and rejects mismatched, offline and revoked destinations", async () => {
    const f = fixture()
    f.client.supportsMarkdownReplies.mockReturnValue(true)
    const a = await f.binding(), b = await f.binding(), dm = await f.binding("dm")
    const localId = (id: string) => botImScopeId("realm", "owner", id)
    const target = localId(a.id), other = localId(b.id), owner = f.bot.id
    const message = "请核对 D:/fixture/notes.md 中的 **标题**\n---\n第一段\n\n第二段"
    const post = (id = target, text = message) => f.host.sendImConversation(owner, id, "one-message", text)
    post()
    post()
    expect(() => post(other)).toThrow(/另一条/)
    expect(() => post(target, "另一条消息")).toThrow(/另一条/)
    expect(() => post(localId(dm.id))).toThrow(/不存在/)
    expect(() => f.host.sendImConversation(owner, target, "invalid", "  ")).toThrow(/请输入/)
    await eventually(() => f.client.submitReply.mock.calls.length >= 2)
    const sent = f.client.submitReply.mock.calls.map(([reply]) => reply)
    expect(sent.map(reply => reply.conversationKey)).toEqual([a.conversationKey, a.conversationKey])
    expect(sent[0].message).toEqual({type:"text", content:"来自 App 的消息\n---\n" + message})
    expect(sent[1].message.content).toContain("reply:")
    expect(f.calls.map(task => task.message)).toEqual([message])
    expect(f.calls[0].threadId).toBe(f.store.contexts.forBinding(owner, target)!.threadId)
    expect(botMemoryContext(f.calls[0])).toMatchObject({ groupId: target })
    expect(f.host.imConversationHistory(owner, target).items.filter(entry => entry.fromApp)).toMatchObject([{kind:"user", text:message}])
    expect(f.host.imConversationHistory(owner, other).items).toEqual([])
    f.host.setImOnline(owner, other, false)
    expect(() => f.host.sendImConversation(owner, other, "offline", message)).toThrow(/离线/)
    await f.service.revoke(owner, a.id, a.version)
    expect(() => f.host.sendImConversation(owner, target, "revoked", message)).toThrow(/解绑|不可用/)
    expect(f.calls).toHaveLength(1)
    expect(f.errors).toEqual([])
  })

  it("reads the original body of a pre-upgrade App post and delivers its queued text verbatim", async () => {
    const f = fixture()
    const group = await f.binding()
    const target = botImScopeId("realm", "owner", group.id)
    const message = "---\n你好\n\n来自 App 的消息\n---\n第二段"
    const legacyText = "来自 App 的消息\n\n" + message
    const receipt = f.store.sendImConversation(f.bot.id, target, "legacy-post", message)
    f.db.run("UPDATE bot_im_outbox SET text=? WHERE id=?", [legacyText, receipt.messageId])

    const history = f.host.imConversationHistory(f.bot.id, target).items
    expect(history.find(item => item.id === receipt.messageId)).toMatchObject({ fromApp: true, text: message })
    await eventually(() => f.client.submitReply.mock.calls.length > 0)
    expect(f.client.submitReply.mock.calls[0][0].message).toEqual({ type: "text", content: legacyText })
  })
})

describe("App groups and Zhaohu conversations stay separate", () => {
  it.each(["own", "other"])("blocks private handoffs to the %s Bot's active IM group but keeps App groups", async owner => {
    let groupId = "", appId = "", checked = false
    const f = fixture(async (task, host) => {
      const targets = host.groupTargets(task.id)
      expect(targets).toMatchObject([{ id: appId, source: "app" }])
      expect(() => host.publishGroupMessage(task.id, "legacy", "private", groupId, "zhaohu")).toThrow("对应的招乎群")
      expect(() => host.publishGroupMessage(task.id, "no-source", "private", groupId)).toThrow("群聊不存在")
      expect(() => host.publishGroupMessage(task.id, "alias", "private", appId, "zhaohu")).toThrow("对应的招乎群")
      checked = true
      return { state: "completed", result: "请进入对应的招乎群。" }
    })
    const binding = await f.binding()
    groupId = botImScopeId("realm", "owner", binding.id)
    const peer = f.store.create({ name: "私人助手", instructions: "Help", color: "#123456", modelRef: null })
    const botId = owner === "own" ? f.bot.id : peer.id
    appId = f.store.saveGroup({ name: "小群", memberIds: [f.bot.id, peer.id] }).id
    expect(() => f.host.send({
      botId, requestId: "old-draft", message: "@小群 private",
      mentions: [{ start: 0, end: 3, kind: "group", groupSource: "zhaohu", groupId, label: "小群" }]
    })).toThrow("移除招乎群引用")
    f.host.send({ botId, requestId: "private-handoff", message: "请发到招乎群" })
    await eventually(() => checked)
    expect(f.calls).toHaveLength(1)
    expect(f.store.groupMessages(appId)).toEqual([])
    expect(f.db.exec("SELECT COUNT(*) FROM bot_im_handoffs")[0].values).toEqual([[0]])
    expect(f.db.exec("SELECT COUNT(*) FROM bot_im_outbox")[0].values).toEqual([[0]])
    expect(f.client.submitReply).not.toHaveBeenCalled()
    expect(f.errors).toEqual([])
  })

  it("keeps a direct group message and subsequent independent work in that group", async () => {
    let work: any
    const f = fixture(async (task, host) => {
      host.initializeMockThread(task)
      if (!task.workId) {
        work = await host.createWork(
          {
            botId: task.botId,
            operationId: "handoff-work",
            title: "评审清单",
            goal: "整理群内清单"
          },
          { taskId: task.id, callId: "work-call", key: "handoff-work" }
        )
      }
      return { state: "completed", result: "整理完成" }
    })
    const binding = await f.binding()
    const groupId = botImScopeId("realm", "owner", binding.id)
    f.host.sendImConversation(f.bot.id, groupId, "same-bot", "请单独整理清单")
    await eventually(() => Boolean(work))
    expect(work.work.source.bindingId).toBe(groupId)
    expect(work.work.audienceKey).toBe(`im:${groupId}`)
    expect(work.work.parentThreadId).not.toBe(f.bot.threadId)
    await eventually(() => f.calls.some((task) => task.workId === work.work.id))
    expect(f.calls.find((task) => task.workId === work.work.id)?.mockSource?.bindingId).toBe(
      groupId
    )
    const groupTurn = f.calls.find(t => t.mockSource?.desktopMessageId && !t.workId)!
    expect(botTraceForTask(groupTurn)).toMatchObject({ botChannel: "zhaohu_group" })
    expect(botTraceForTask(work.task)).toMatchObject({ botChannel: "zhaohu_group", botParentTaskId: groupTurn.id, botWorkId: work.work.id })
    expect(f.errors).toEqual([])
  })

  it("fences queued desktop messages after revocation and rejects copied receipts in another thread", async () => {
    let groupId = "",
      targetId = ""
    const f = fixture(async (task, host) => {
      if (task.mockSource) throw new Error("A revoked message must not execute")
      const receipt = f.store.sendImConversation(task.botId, groupId, "race", "queued brief")
      targetId = receipt.targetTaskId
      const target = f.store.getTask(targetId)
      const source = target.mockSource
      if (!source?.desktopMessageId) throw new Error("Expected a desktop handoff source")
      expect(() => f.store.im.execution({ ...target, threadId: task.threadId }, false)).toThrow(
        "回执不一致"
      )
      expect(() =>
        f.store.im.execution({ ...target, mockSource: { ...source, desktopMessageId: "forged" } })
      ).toThrow("所属群不一致")
      const route = host.imGateway.binding(groupId)!
      host.registerImBinding(route.realm, route.principal, {
        ...route.binding,
        state: "revoked",
        version: 2
      })
      host.revokeImBinding(target.botId, groupId, source.grantVersion)
      return { state: "completed", result: "The group was disconnected" }
    })
    const binding = await f.binding()
    groupId = botImScopeId("realm", "owner", binding.id)
    f.host.send({ botId: f.bot.id, requestId: "handoff-race", message: "交办" })
    await eventually(() => Boolean(targetId && f.store.getTask(targetId).state === "cancelled"))
    expect(f.calls.filter((task) => task.mockSource)).toHaveLength(0)
    expect(f.client.submitReply).not.toHaveBeenCalled()
    expect(f.errors).toEqual([])
  })

})

it("orders a Bot retry, interactive card and ordinary text notice for one audience across both desktop databases", async () => {
  const f = fixture(async task => ({ state: "completed", result: task.message }))
  const binding = await f.binding("group")
  const key = binding.conversationKey!
  const db = new NativeSqliteAdapter(new DatabaseSync(":memory:"))
  ensureImServiceSchema(db)
  const events = new ImEventStore({ getDatabase: () => db, markDirty: () => {}, flushStrict: async () => {}, now: Date.now })
  const order = new ImDeliveryOrder((source, destination) => source === "bot" ? f.service.headDeliveryOrder(destination)
    : source === "switch" ? events.sessionLinks.headCardOrder(destination) : events.headDeliveryOrder(destination))
  Object.assign(f.client, { deliveryOrder: order })
  const accepted: string[] = []
  let fail = true
  f.client.submitReply.mockImplementation(async message => {
    if (fail) { fail = false; throw new Error("temporary") }
    accepted.push(message.message.content)
    return { state: "accepted" }
  })
  const client = new ImReplyClient({ ...unavailableImGatewayClient, deliveryOrder: order, submitReply: f.client.submitReply }, events)
  const notify = async (destination: string, text: string) => {
    await events.enqueueProactiveReplies(buildImProactiveReplies({ deliveryId: text, conversationKey: destination, text }))
    await client.sendPending(destination)
  }
  try {
    await f.service.receive(f.event(binding, "first", "first"))
    await eventually(() => f.errors.length > 0)
    const botReply = () => f.service.history(f.bot.id, binding.id).items.find(row => row.kind === "bot" && row.text === "first")
    expect(botReply()).toMatchObject({ state: "pending", retrying: true })
    const card = order.acquire(key, "card", nextImDeliveryOrder()).then(release => {
      accepted.push("card")
      release()
    })
    const later = notify(key, "same group text")
    await notify("other-room", "other group")
    expect(accepted).toEqual(["other group"])
    f.db.run("UPDATE bot_im_outbox SET next_attempt_at=0 WHERE state='pending'")
    await Promise.all([card, later])
    expect(accepted).toEqual(["other group", "first", "card", "same group text"])
    await eventually(() => botReply()?.state === "accepted" || botReply()?.state === "sent")
    expect(botReply()?.retrying).toBeUndefined()
  } finally {
    order.disconnect(new Error("test closed"))
    db.close()
  }
})
