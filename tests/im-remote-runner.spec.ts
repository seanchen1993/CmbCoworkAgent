import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import { join, resolve } from "node:path"
import initSqlJs from "sql.js"
import type {
  RemoteImAckV1,
  RemoteImEventV1,
  RemoteImReplyV1
} from "../src/shared/im-gateway-contract"
import { ImRemoteCapabilityGuard } from "../src/main/services/im/capability-guard"
import {
  ImConversationStateStore,
  type ImTargetSnapshot
} from "../src/main/services/im/conversation-state"
import { ImEventStore } from "../src/main/services/im/event-store"
import type {
  ImExecutionPermitResult,
  ImGatewayClientPort,
  ImReplySubmissionResult
} from "../src/main/services/im/gateway-client"
import type { ImPersistenceDependencies } from "../src/main/services/im/persistence"
import { ImReplyClient } from "../src/main/services/im/reply-client"
import {
  ImRemoteRunner,
  createImInboxRemotePolicy,
  resolveImInboxDeliveryContextForRuntime
} from "../src/main/services/im/remote-runner"
import { ImConversationTurnQueue } from "../src/main/services/im/conversation-turn-queue"
import { ImRemoteGrantStore } from "../src/main/services/im/remote-grant-store"
import { ensureImServiceSchema } from "../src/main/services/im/schema"
import {
  claimLocalThreadRunLease,
  getLocalThreadRunLease,
  releaseLocalThreadRunLease,
  type LocalThreadRunOwner
} from "../src/main/agent/thread-run-lease"
import type { ThreadRow } from "../src/main/db"

interface Context {
  database: Awaited<ReturnType<typeof initSqlJs>>["Database"]["prototype"]
  conversations: ImConversationStateStore
  events: ImEventStore
  grants: ImRemoteGrantStore
  clock: { now: number }
}

const target: ImTargetSnapshot = {
  kind: "inbox",
  targetId: "target-inbox",
  threadId: "thread-inbox",
  workspacePath: "/managed/inbox"
}

const featureTarget: Extract<ImTargetSnapshot, { kind: "feature" }> = {
  kind: "feature",
  targetId: "target-feature",
  threadId: "thread-feature",
  workspacePath: "/managed/feature",
  bindingId: "binding-feature",
  grantId: "grant-feature",
  grantVersion: 1,
  projectId: "project-1",
  projectName: "统一机器人",
  featureSlug: "approval-flow",
  featureTitle: "审批流程"
}

function eventFixture(index: number): RemoteImEventV1 {
  return {
    schemaVersion: 1,
    eventId: `event-${index}`,
    platformMessageId: `platform-${index}`,
    principalId: "principal-1",
    conversationKey: "conversation-1",
    conversationSeq: index,
    message: { type: "text", text: `message-${index}` },
    occurredAt: `2026-07-23T08:00:${String(index).padStart(2, "0")}.000Z`,
    lease: { id: `lease-${index}`, expiresAt: "2026-07-23T09:00:00.000Z" }
  }
}

async function createContext(): Promise<Context> {
  const SQL = await initSqlJs()
  const database = new SQL.Database()
  ensureImServiceSchema(database)
  const clock = { now: Date.parse("2026-07-23T08:00:00.000Z") }
  const dependencies: ImPersistenceDependencies = {
    getDatabase: () => database,
    markDirty: () => undefined,
    flushStrict: async () => undefined,
    now: () => clock.now
  }
  const conversations = new ImConversationStateStore(dependencies)
  const events = new ImEventStore(dependencies)
  const grants = new ImRemoteGrantStore(dependencies, () => "grant-feature")
  await conversations.ensureConversation({
    conversationKey: "conversation-1",
    principalId: "principal-1"
  })
  await conversations.registerTarget("conversation-1", target, { activate: true })
  return { database: database as never, conversations, events, grants, clock }
}

async function queueEvent(context: Context, index: number) {
  const remote = eventFixture(index)
  await context.events.receiveEvent(remote, target)
  return context.events.queueEvent(remote.eventId)
}

async function queueFeatureEvent(context: Context, index: number) {
  await context.grants.enableFeatureGrant({
    principalId: "principal-1",
    projectId: featureTarget.projectId,
    featureSlug: featureTarget.featureSlug,
    projectName: featureTarget.projectName ?? "Project",
    featureTitle: featureTarget.featureTitle ?? "Feature"
  })
  await context.conversations.registerTarget("conversation-1", featureTarget, { activate: true })
  const remote = eventFixture(index)
  await context.events.receiveEvent(remote, featureTarget)
  return context.events.queueEvent(remote.eventId)
}

async function waitFor(
  predicate: () => boolean,
  message: string,
  timeoutMs = 2_000
): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (!predicate()) {
    if (Date.now() >= deadline) throw new Error(message)
    await new Promise<void>((resolve) => setTimeout(resolve, 5))
  }
}

class TestGateway implements ImGatewayClientPort {
  readonly acknowledgements: RemoteImAckV1[] = []
  readonly replies: RemoteImReplyV1[] = []
  authenticated = true
  denyRenewal = false

  isAuthenticated(): boolean {
    return this.authenticated
  }

  async sendAcknowledgement(ack: RemoteImAckV1): Promise<void> {
    this.acknowledgements.push(ack)
  }

  permitAcquisitions = 0

  async acquireExecutionPermit(event: { leaseId: string }): Promise<ImExecutionPermitResult> {
    this.permitAcquisitions += 1
    return {
      status: "granted",
      leaseId: event.leaseId,
      expiresAt: "2026-07-23T09:00:00.000Z"
    }
  }

  async renewExecutionPermit(event: { leaseId: string }): Promise<ImExecutionPermitResult> {
    return this.denyRenewal
      ? { status: "denied", reasonCode: "LEASE_REVOKED" }
      : {
          status: "granted",
          leaseId: event.leaseId,
          expiresAt: "2026-07-23T09:00:00.000Z"
        }
  }

  async submitReply(reply: RemoteImReplyV1): Promise<ImReplySubmissionResult> {
    this.replies.push(reply)
    return { state: "accepted", platformReplyId: `platform-reply-${this.replies.length}` }
  }
}

function testThreadRow(): ThreadRow {
  return {
    thread_id: target.threadId,
    created_at: Date.now(),
    updated_at: Date.now(),
    status: "idle",
    title: "远程收件箱",
    thread_values: null,
    metadata: JSON.stringify({
      workspacePath: target.workspacePath,
      targetKind: "inbox",
      agentMode: "normal",
      memoryEnabled: false,
      imDeliveryContext: {
        provider: "zhaohu",
        principalId: "principal-1",
        conversationKey: "conversation-1",
        targetId: target.targetId
      }
    })
  }
}

function capabilityGuard(context: Context, getThread = testThreadRow): ImRemoteCapabilityGuard {
  return new ImRemoteCapabilityGuard({
    conversationState: context.conversations,
    getThread,
    getGoal: () => null,
    coordinator: {
      hasRunningWorkersForThread: () => false,
      hasNotifications: () => false,
      hasTerminalWorkerAwaitingNotificationForThread: () => false
    },
    workflow: { isBusyForThread: () => false },
    hasPendingApproval: () => false,
    hasPendingUserInput: () => false,
    grants: context.grants
  })
}

function featureCapabilityGuard(context: Context): ImRemoteCapabilityGuard {
  const thread: ThreadRow = {
    thread_id: featureTarget.threadId,
    created_at: Date.now(),
    updated_at: Date.now(),
    status: "idle",
    title: "远程 Feature",
    thread_values: null,
    metadata: JSON.stringify({
      workspacePath: featureTarget.workspacePath,
      agentMode: "normal",
      harnessFeature: {
        projectId: featureTarget.projectId,
        slug: featureTarget.featureSlug,
        source: "harness"
      },
      imDeliveryContext: {
        provider: "zhaohu",
        principalId: "principal-1",
        conversationKey: "conversation-1",
        targetId: featureTarget.targetId,
        bindingId: featureTarget.bindingId
      }
    })
  }
  return new ImRemoteCapabilityGuard({
    conversationState: context.conversations,
    getThread: () => thread,
    getGoal: () => null,
    coordinator: {
      hasRunningWorkersForThread: () => false,
      hasNotifications: () => false,
      hasTerminalWorkerAwaitingNotificationForThread: () => false
    },
    workflow: { isBusyForThread: () => false },
    hasPendingApproval: () => false,
    hasPendingUserInput: () => false,
    grants: context.grants,
    validateFeatureTarget: async () => ({
      valid: true,
      project: { id: featureTarget.projectId, name: featureTarget.projectName ?? "Project" },
      feature: {
        projectId: featureTarget.projectId,
        slug: featureTarget.featureSlug,
        title: featureTarget.featureTitle ?? "Feature",
        status: "in_progress"
      },
      workspacePath: featureTarget.workspacePath
    })
  })
}

async function testSuccessfulRunAndDurableOutbox(): Promise<void> {
  const context = await createContext()
  const gateway = new TestGateway()
  let executions = 0
  const runner = new ImRemoteRunner({
    gateway,
    eventStore: context.events,
    capabilityGuard: capabilityGuard(context),
    replyClient: new ImReplyClient(gateway, context.events, () => context.clock.now),
    setThreadLifecycle: async () => undefined,
    createRunId: () => "run-1",
    executeTurn: async ({ event }) => {
      executions += 1
      assert.equal(context.events.getEvent(event.eventId)?.state, "executing")
      assert.equal(getLocalThreadRunLease(target.threadId)?.owner, "im")
      return "完成回复"
    }
  })
  try {
    const queued = await queueEvent(context, 1)
    assert.equal(await runner.invoke(queued, new AbortController().signal), "completed")
    assert.equal(executions, 1)
    assert.equal(context.events.getEvent(queued.eventId)?.state, "completed")
    assert.equal(context.events.listOutbox("sent").length, 1)
    // The Agent's answer is queued as Markdown, with the prefix in a paragraph
    // of its own — and still goes out as text on a gateway that never agreed.
    assert.equal(context.events.listOutbox("sent")[0].contentFormat, "markdown")
    assert.equal(gateway.replies[0].message.type, "text")
    assert.equal(gateway.replies[0].message.content, "【默认聊天】\n\n完成回复")
    assert.equal(gateway.acknowledgements.at(-1)?.type, "completed")
    assert.equal(getLocalThreadRunLease(target.threadId), undefined)
  } finally {
    context.database.close()
  }
}

async function testFailedRunReturnsSafeDetailWithoutEventCode(): Promise<void> {
  const context = await createContext()
  const gateway = new TestGateway()
  const runner = new ImRemoteRunner({
    gateway,
    eventStore: context.events,
    capabilityGuard: capabilityGuard(context),
    replyClient: new ImReplyClient(gateway, context.events, () => context.clock.now),
    setThreadLifecycle: async () => undefined,
    createRunId: () => "run-1",
    executeTurn: async () => {
      throw Object.assign(new Error("模型返回 504"), {
        status: 504,
        error: { message: '服务响应超时。 {"request":"test-only-payload"}' }
      })
    }
  })
  try {
    const queued = await queueEvent(context, 1)
    assert.equal(await runner.invoke(queued, new AbortController().signal), "failed")
    const reply = gateway.replies[0]
    assert.equal(gateway.replies.length, 1)
    assert.equal(reply.conversationKey, queued.conversationKey)
    assert.match(reply.message.content, /本轮处理失败（504 访问超时）/u)
    assert.match(reply.message.content, /错误原因：服务响应超时。/u)
    assert.match(reply.message.content, /可稍后重新发送消息。$/u)
    assert.doesNotMatch(reply.message.content, /事件短码|[A-F0-9]{8}|test-only-payload/u)
    assert.equal(context.events.getEvent(queued.eventId)?.retryable, true)
  } finally {
    context.database.close()
  }
}

async function testForeignOwnerDefersWithoutRuntime(): Promise<void> {
  const context = await createContext()
  const gateway = new TestGateway()
  let executions = 0
  const runner = new ImRemoteRunner({
    gateway,
    eventStore: context.events,
    capabilityGuard: capabilityGuard(context),
    replyClient: new ImReplyClient(gateway, context.events),
    setThreadLifecycle: async () => undefined,
    createRunId: () => "run-im",
    executeTurn: async () => {
      executions += 1
      return "should not run"
    }
  })
  claimLocalThreadRunLease({ threadId: target.threadId, owner: "desktop", runId: "desktop-run" })
  try {
    const queued = await queueEvent(context, 1)
    assert.equal(await runner.invoke(queued, new AbortController().signal), "deferred_thread_busy")
    assert.equal(executions, 0)
    assert.equal(context.events.getEvent(queued.eventId)?.state, "queued")
  } finally {
    releaseLocalThreadRunLease(target.threadId, "desktop", "desktop-run")
    context.database.close()
  }
}

async function runForeignOwnerReleaseWakeScenario(
  owner: Extract<LocalThreadRunOwner, "desktop" | "scheduler">
): Promise<void> {
  const context = await createContext()
  const gateway = new TestGateway()
  let executions = 0
  const runner = new ImRemoteRunner({
    gateway,
    eventStore: context.events,
    capabilityGuard: capabilityGuard(context),
    replyClient: new ImReplyClient(gateway, context.events, () => context.clock.now),
    setThreadLifecycle: async () => undefined,
    createRunId: () => `im-after-${owner}`,
    executeTurn: async () => {
      executions += 1
      return `${owner} released`
    }
  })
  const queue = new ImConversationTurnQueue(async (event, signal) => {
    await runner.invoke(event, signal)
  }, context.events)
  const foreignRunId = `${owner}-run`
  assert(
    claimLocalThreadRunLease({ threadId: target.threadId, owner, runId: foreignRunId }).acquired
  )
  try {
    const queued = await queueEvent(context, 1)
    await queue.notify(queued.conversationKey)
    assert.equal(context.events.getEvent(queued.eventId)?.state, "queued")
    assert.equal(executions, 0)
    // A permit cannot be handed back and nothing renews one before the run
    // starts, so a Thread that is already busy must not spend one. It used to:
    // the permit was acquired first and then abandoned when the claim failed,
    // and it had expired by the time the desktop released the Thread minutes
    // later — leaving the retry to ask for a permit while carrying a dead one.
    assert.equal(
      gateway.permitAcquisitions,
      0,
      "a busy Thread must not consume an execution permit it cannot use"
    )

    assert(releaseLocalThreadRunLease(target.threadId, owner, foreignRunId))
    await waitFor(
      () => context.events.getEvent(queued.eventId)?.state === "completed",
      `${owner} lease release did not wake the queued IM event`
    )

    assert.equal(executions, 1)
    // And the run that finally happens uses a permit acquired for it, not one
    // taken minutes earlier on an attempt that never ran.
    assert.equal(gateway.permitAcquisitions, 1)
    assert.equal(gateway.replies.at(-1)?.message.content, `【默认聊天】\n\n${owner} released`)
  } finally {
    await queue.stop()
    releaseLocalThreadRunLease(target.threadId, owner, foreignRunId)
    context.database.close()
  }
}

async function testDesktopAndSchedulerReleaseWakeDeferredEvents(): Promise<void> {
  await runForeignOwnerReleaseWakeScenario("desktop")
  await runForeignOwnerReleaseWakeScenario("scheduler")
}

async function testLeaseReleaseDuringDeferredPumpIsNotLost(): Promise<void> {
  const context = await createContext()
  const gateway = new TestGateway()
  let executions = 0
  let releasedInsideHandler = false
  const runner = new ImRemoteRunner({
    gateway,
    eventStore: context.events,
    capabilityGuard: capabilityGuard(context),
    replyClient: new ImReplyClient(gateway, context.events, () => context.clock.now),
    setThreadLifecycle: async () => undefined,
    createRunId: () => "im-after-racing-release",
    executeTurn: async () => {
      executions += 1
      return "race recovered"
    }
  })
  const queue = new ImConversationTurnQueue(async (event, signal) => {
    const disposition = await runner.invoke(event, signal)
    if (disposition === "deferred_thread_busy" && !releasedInsideHandler) {
      releasedInsideHandler = true
      assert(releaseLocalThreadRunLease(target.threadId, "desktop", "racing-desktop-run"))
      // Let the release callback call notify() while this pump is still active.
      await new Promise<void>((resolve) => queueMicrotask(resolve))
    }
  }, context.events)
  assert(
    claimLocalThreadRunLease({
      threadId: target.threadId,
      owner: "desktop",
      runId: "racing-desktop-run"
    }).acquired
  )
  try {
    const queued = await queueEvent(context, 1)
    await queue.notify(queued.conversationKey)
    await waitFor(
      () => context.events.getEvent(queued.eventId)?.state === "completed",
      "release notification was lost while the deferred pump was unwinding"
    )
    assert.equal(releasedInsideHandler, true)
    assert.equal(executions, 1)
  } finally {
    await queue.stop()
    releaseLocalThreadRunLease(target.threadId, "desktop", "racing-desktop-run")
    context.database.close()
  }
}

async function testPermitRevocationBecomesOutcomeUnknown(): Promise<void> {
  const context = await createContext()
  const gateway = new TestGateway()
  gateway.denyRenewal = true
  const runner = new ImRemoteRunner({
    gateway,
    eventStore: context.events,
    capabilityGuard: capabilityGuard(context),
    replyClient: new ImReplyClient(gateway, context.events, () => context.clock.now),
    setThreadLifecycle: async () => undefined,
    permitRenewIntervalMs: 5,
    createRunId: () => "run-revoked",
    executeTurn: ({ signal }) =>
      new Promise<string>((_resolve, reject) => {
        signal.addEventListener("abort", () => reject(signal.reason), { once: true })
      })
  })
  try {
    const queued = await queueEvent(context, 1)
    assert.equal(await runner.invoke(queued, new AbortController().signal), "outcome_unknown")
    const terminal = context.events.getEvent(queued.eventId)
    assert.equal(terminal?.state, "outcome_unknown")
    assert.equal(terminal?.reasonCode, "LEASE_REVOKED")
    assert(gateway.replies[0].message.content.includes("事件短码"))
  } finally {
    context.database.close()
  }
}

async function testFeatureDesktopWaitPersistsAndRevalidatesBeforeResume(): Promise<void> {
  const context = await createContext()
  const gateway = new TestGateway()
  const runner = new ImRemoteRunner({
    gateway,
    eventStore: context.events,
    conversationState: context.conversations,
    capabilityGuard: featureCapabilityGuard(context),
    replyClient: new ImReplyClient(gateway, context.events, () => context.clock.now),
    setThreadLifecycle: async () => undefined,
    createRunId: () => "run-feature-wait",
    executeTurn: async ({ event, interactionWaitHooks }) => {
      assert(interactionWaitHooks)
      await interactionWaitHooks.onWaitStart({
        id: "approval-1",
        kind: "approval",
        threadId: featureTarget.threadId
      })
      assert.equal(context.events.getEvent(event.eventId)?.state, "waiting_desktop")
      assert.equal(gateway.acknowledgements.at(-1)?.type, "waiting_desktop")
      assert(gateway.replies.at(-1)?.message.content.includes("等待桌面确认"))
      assert(gateway.replies.at(-1)?.message.content.includes("【Feature：统一机器人 / 审批流程】"))
      await interactionWaitHooks.onWaitEnd({
        id: "approval-1",
        kind: "approval",
        threadId: featureTarget.threadId
      })
      assert.equal(context.events.getEvent(event.eventId)?.state, "executing")
      await context.conversations.setActiveTarget("conversation-1", target.targetId)
      return "审批后完成"
    }
  })
  try {
    const queued = await queueFeatureEvent(context, 1)
    assert.equal(await runner.invoke(queued, new AbortController().signal), "completed")
    assert.deepEqual(
      gateway.acknowledgements.map((ack) => ack.type),
      ["waiting_desktop", "completed"]
    )
    assert.equal(context.events.getEvent(queued.eventId)?.state, "completed")
    const finalReply = gateway.replies.at(-1)?.message.content ?? ""
    assert(finalReply.includes("【项目模式会话返回】（非当前绑定会话）"))
    assert(finalReply.includes("项目：【统一机器人】"))
    assert(finalReply.includes("特性：【审批流程】"))
    assert(finalReply.includes("当前阶段：未知"))
    assert(finalReply.includes("阶段状态：未知"))
    assert(finalReply.includes("审批后完成"))
  } finally {
    context.database.close()
  }
}

async function testTheLastReplyOfADetachedTurnShowsTheWayBack(): Promise<void> {
  const context = await createContext()
  try {
  // The mark says the target is not the bound one; on its own it does not say
  // under this message goes wherever the person is bound now, not to the
  // session that produced it. The way back must be in the message, and it must
  // be the name already printed there — /会话 numbering expires in five
  // minutes, so a number would be stale by the time anyone read it.
  const runner = readFileSync(
    join(resolve(__dirname, ".."), "src/main/services/im/remote-runner.ts"),
    "utf8"
  )
  const sourceTarget = { ...target, kind: "thread", title: "接口排障", grantId: "grant-1", grantVersion: 1 } as ImTargetSnapshot
  let boundSnapshot: ImTargetSnapshot = { ...target, targetId: "another-target", threadId: "another-thread" }
  const instance = new ImRemoteRunner({
    eventStore: context.events,
    getThread: () => ({ ...testThreadRow(), title: "接口排障", metadata: "{}" }),
    conversationState: { getSelectedTarget: () => ({ snapshot: boundSnapshot }) } as never
  })
  const prefixes = instance as unknown as {
    terminalPrefixForEvent(event: unknown): string
    targetPrefixForEvent(event: unknown): string
  }
  const event = { eventId: "switch-guidance", principalId: "principal-1", conversationKey: "conversation-1", targetSnapshot: sourceTarget }
  const terminal = prefixes.terminalPrefixForEvent(event)
  assert.match(terminal, /先单独发送：\/切换 @[23456789ABCDEFGHJKLMNPQRSTUVWXYZ]{8}/u)
  const code = terminal.match(/\/切换 @([23456789ABCDEFGHJKLMNPQRSTUVWXYZ]{8})/u)![1]
  assert.equal(context.events.sessionLinks.get(code)?.thread_id, sourceTarget.threadId)
  assert(terminal.includes("切换成功后再发送你的问题"), terminal)
  assert(!prefixes.targetPrefixForEvent(event).includes("先单独发送"), "pending notices keep their existing actions")
  boundSnapshot = { ...sourceTarget, targetId: "rebound-same-thread" }
  assert(!prefixes.terminalPrefixForEvent(event).includes("非当前绑定会话"), "rebinding the same thread is not another session")
  assert(
    !/\/绑定\s*<?\d/u.test(terminal),
    "a number here would point at a selection context that has expired"
  )

  // Mid-turn notices keep the plain prefix: the turn is not over, and those
  // messages are already long.
  const waitNotice = runner.slice(
    runner.indexOf("onWaitStart: async (interaction) => {"),
    runner.indexOf("onWaitEnd: async (interaction) => {")
  )
  assert(
    waitNotice.includes("prefix: this.targetPrefixForEvent(") &&
      !waitNotice.includes("prefix: this.terminalPrefixForEvent("),
    "a waiting notice must not carry the switch-back line"
  )

  // Every terminal reply does carry it; buildImEventReplies is only used for
  // those, so none may fall back to the plain prefix.
  assert(
    !/buildImEventReplies\(\{[^}]*targetPrefixForEvent/su.test(runner),
    "a terminal reply that kept the plain prefix would silently lose the way back"
  )
  } finally { context.database.close() }
}

function testEnteringAWaitArmsNoTimer(): void {
  // The behavioural test below can only prove that a wait survives the seconds
  // it is willing to sit there. It cannot prove the absence of a deadline —
  // and a reintroduced one would be minutes long, so it would sail past.
  //
  // This reads the only place a wait deadline could live. onWaitStart is where
  // both kinds of wait are set up; if no timer is created there, none exists.
  const runner = readFileSync(
    join(resolve(__dirname, ".."), "src/main/services/im/remote-runner.ts"),
    "utf8"
  )
  const waitSetup = runner.slice(
    runner.indexOf("onWaitStart: async (interaction) => {"),
    runner.indexOf("onWaitEnd: async (interaction) => {")
  )
  assert(waitSetup.length > 0, "onWaitStart/onWaitEnd must still bracket the wait setup")
  assert(
    !waitSetup.includes("setTimeout("),
    "entering a desktop wait must arm no timer: a question or approval sent to Zhaohu waits " +
      "as long as the desktop would, and cancelling the run also kills the short code the " +
      "person was sent"
  )
}

async function testWaitStartsDuringPreviousRenewal(): Promise<void> {
  for (const revoked of [false, true]) {
    const context = await createContext()
    const gateway = new TestGateway()
    const port: ImGatewayClientPort = gateway
    const renew = gateway.renewExecutionPermit.bind(gateway)
    let release!: () => void
    const pending = new Promise<void>(resolve => { release = resolve })
    let started = false, recovered = 0
    port.renewExecutionPermit = async (event, wait) => {
      if (wait) {
        recovered++
        return renew(event)
      }
      started = true
      await pending
      return { status: "denied", reasonCode: revoked ? "LEASE_REVOKED" : "DESKTOP_OFFLINE" }
    }
    const runner = new ImRemoteRunner({
      gateway, eventStore: context.events, conversationState: context.conversations,
      capabilityGuard: capabilityGuard(context), permitRenewIntervalMs: 10,
      replyClient: new ImReplyClient(gateway, context.events, () => context.clock.now),
      setThreadLifecycle: async () => undefined,
      executeTurn: async ({ interactionWaitHooks: hooks }) => {
        assert(hooks)
        await waitFor(() => started, "initial renewal")
        const question = { id: "q", kind: "user_input" as const, threadId: target.threadId }
        hooks.onBotWaitBatch?.(true)
        await hooks.onWaitStart(question)
        release()
        await hooks.onWaitEnd(question)
        return "已确认"
      }
    })
    try {
      const queued = await queueEvent(context, 1)
      assert.equal(await runner.invoke(queued, new AbortController().signal), revoked ? "outcome_unknown" : "completed")
      assert.equal(recovered, revoked ? 0 : 1)
    } finally {
      release()
      context.database.close()
    }
  }
}

async function testRecoverableWaitSharesRenewalWithAnswer(): Promise<void> {
  for (const mode of ["thread", "feature", "inbox"] as const) {
    for (const kind of ["approval", "user_input"] as const) {
      const context = await createContext()
      const gateway = new TestGateway()
      const event = eventFixture(1)
      let guard = capabilityGuard(context)
      const queued = await (async () => {
        if (mode === "feature") {
          guard = featureCapabilityGuard(context)
          return queueFeatureEvent(context, 1)
        }
        if (mode === "inbox") return queueEvent(context, 1)
        const route = { principalId: event.principalId, conversationKey: event.conversationKey }
        const { grantId, grantVersion } = await context.grants.enableThreadGrant({
          route, threadId: "ordinary", title: "普通会话"
        })
        const snapshot = {
          threadId: "ordinary", kind: "thread" as const, workspacePath: process.cwd(),
          grantId, grantVersion, title: "普通会话", targetId: "ordinary"
        }
        guard = capabilityGuard(context, () => ({
          ...testThreadRow(), thread_id: snapshot.threadId, metadata: JSON.stringify({ workspacePath: snapshot.workspacePath, agentMode: "normal" })
        }))
        await context.conversations.registerTarget(route.conversationKey, snapshot, { activate: true })
        await context.events.receiveEvent(event, snapshot)
        return context.events.queueEvent(event.eventId)
      })()
      let key: string | undefined
      let renewals = 0, resumes = 0
      let restored!: () => void
      const offline = new Promise<void>(resolve => { restored = resolve })
      const acquire = gateway.acquireExecutionPermit.bind(gateway)
      const renew = gateway.renewExecutionPermit.bind(gateway)
      const port: ImGatewayClientPort = gateway
      port.acquireExecutionPermit = async (event, proof) => {
        key = proof
        return acquire(event)
      }
      port.renewExecutionPermit = async (event, wait) => {
        assert(wait && key && wait.key === key && !wait.signal.aborted)
        assert.equal(event.state, "waiting_desktop")
        renewals++
        await offline
        return renew(event)
      }
      const runner = new ImRemoteRunner({
        gateway: port, eventStore: context.events, conversationState: context.conversations,
        capabilityGuard: guard, permitRenewIntervalMs: 10, getThread: testThreadRow,
        replyClient: new ImReplyClient(gateway, context.events, () => context.clock.now),
        setThreadLifecycle: async () => undefined,
        executeTurn: async ({ interactionWaitHooks: hooks, signal }) => {
          assert(hooks)
          const interaction = { id: "question-1", kind, threadId: queued.targetSnapshot!.threadId }
          hooks.onBotWaitBatch?.(true)
          await hooks.onWaitStart(interaction)
          await waitFor(() => renewals === 1, "waiting renewal never started")
          const answer = hooks.onWaitEnd(interaction)
          await new Promise(resolve => setTimeout(resolve, 30))
          assert.equal(context.events.getEvent(event.eventId)?.state, "waiting_desktop")
          assert.equal(renewals, 1)
          assert(!signal.aborted)
          restored()
          await answer
          assert.equal(context.events.getEvent(event.eventId)?.state, "executing")
          resumes++
          return "继续完成"
        }
      })
      try {
        assert.equal(await runner.invoke(queued, new AbortController().signal), "completed", mode + " " + kind)
        assert.equal(resumes, 1)
        assert.equal(gateway.permitAcquisitions, 1)
        assert.equal(renewals, 1)
        assert.equal(gateway.acknowledgements.at(-1)?.type, "completed")
      } finally {
        restored()
        context.database.close()
      }
    }
  }
}

async function testNoDesktopWaitIsCancelledByAClock(): Promise<void> {
  // Neither kind of wait has a deadline, and both are checked here because the
  // two used to differ and the reason they must not is the same.
  //
  // The desktop sets no answer deadline: an approval is never auto-rejected
  // (APPROVAL_TIMEOUT_MS is null), and a question only expires when the model
  // or a Harness project asks for it per request. Arriving over IM is not a
  // reason to be stricter — the person is on a phone, away from the desk,
  // exactly when a deadline they cannot meet does the most damage: the run is
  // cancelled and the short code they were sent dies with it.
  for (const kind of ["approval", "user_input"] as const) {
    const context = await createContext()
    const gateway = new TestGateway()
    const runner = new ImRemoteRunner({
      gateway,
      eventStore: context.events,
      conversationState: context.conversations,
      capabilityGuard: featureCapabilityGuard(context),
      replyClient: new ImReplyClient(gateway, context.events, () => context.clock.now),
      setThreadLifecycle: async () => undefined,
      createRunId: () => `run-feature-${kind}-wait`,
      executeTurn: async ({ event, interactionWaitHooks, signal }) => {
        assert(interactionWaitHooks)
        await interactionWaitHooks.onWaitStart({
          id: `wait-${kind}`,
          kind,
          threadId: featureTarget.threadId
        })
        const notice = gateway.replies.at(-1)?.message.content ?? ""
        assert(
          !/\d+\s*分钟/u.test(notice),
          `a ${kind} notice must not promise a window nothing enforces: ${notice}`
        )
        await new Promise((resolve) => setTimeout(resolve, 80))
        assert(!signal.aborted, `a ${kind} wait must not be aborted by elapsed time`)
        assert.equal(context.events.getEvent(event.eventId)?.state, "waiting_desktop")
        await interactionWaitHooks.onWaitEnd({
          id: `wait-${kind}`,
          kind,
          threadId: featureTarget.threadId
        })
        return "等到回应后完成"
      }
    })
    try {
      const queued = await queueFeatureEvent(context, 1)
      assert.equal(await runner.invoke(queued, new AbortController().signal), "completed")
      const terminal = context.events.getEvent(queued.eventId)
      assert.equal(terminal?.state, "completed")
      assert.notEqual(terminal?.reasonCode, "REMOTE_INTERACTION_TIMEOUT")
      assert(gateway.replies.at(-1)?.message.content.includes("等到回应后完成"))
    } finally {
      context.database.close()
    }
  }
}

function testInboxPolicyKeepsSchedulerButCutsRemoteRisks(): void {
  const policy = createImInboxRemotePolicy()
  assert.equal(policy.disableScheduler, undefined)
  assert.equal(policy.disableMcpTools, true)
  assert.equal(policy.disableRequestUserInput, true)
  assert.equal(policy.disableSubagents, true)
  assert(policy.blockedToolNames?.includes("execute"))
  assert(!policy.blockedToolNames?.includes("manage_scheduler"))

  const interactivePolicy = createImInboxRemotePolicy({ allowRequestUserInput: true })
  assert.equal(
    interactivePolicy.disableRequestUserInput,
    undefined,
    "ordinary IM inbox turns may ask structured questions while scheduler runs stay non-interactive"
  )
}

function testInboxSchedulerDeliveryContextIsExplicitAndStrict(): void {
  const metadata = {
    targetKind: "inbox",
    imDeliveryContext: {
      provider: "zhaohu",
      principalId: "principal-1",
      conversationKey: "conversation-1"
    }
  }
  assert.deepEqual(
    resolveImInboxDeliveryContextForRuntime({
      threadId: "inbox-thread",
      targetKind: "inbox",
      metadata
    }),
    {
      provider: "zhaohu",
      principalId: "principal-1",
      conversationKey: "conversation-1",
      inboxThreadId: "inbox-thread"
    }
  )
  assert.equal(
    resolveImInboxDeliveryContextForRuntime({
      threadId: "feature-thread",
      targetKind: "feature",
      metadata
    }),
    undefined,
    "Feature runtimes never receive inbox scheduler delivery"
  )
  assert.equal(
    resolveImInboxDeliveryContextForRuntime({
      threadId: "inbox-thread",
      targetKind: "inbox",
      metadata: {
        ...metadata,
        imDeliveryContext: { ...metadata.imDeliveryContext, principalId: "" }
      }
    }),
    undefined,
    "missing enterprise identity is rejected"
  )
}

const tests: Array<[string, () => void | Promise<void>]> = [
  ["testSuccessfulRunAndDurableOutbox", testSuccessfulRunAndDurableOutbox],
  [
    "testFailedRunReturnsSafeDetailWithoutEventCode",
    testFailedRunReturnsSafeDetailWithoutEventCode
  ],
  ["testForeignOwnerDefersWithoutRuntime", testForeignOwnerDefersWithoutRuntime],
  [
    "testDesktopAndSchedulerReleaseWakeDeferredEvents",
    testDesktopAndSchedulerReleaseWakeDeferredEvents
  ],
  ["testLeaseReleaseDuringDeferredPumpIsNotLost", testLeaseReleaseDuringDeferredPumpIsNotLost],
  ["testPermitRevocationBecomesOutcomeUnknown", testPermitRevocationBecomesOutcomeUnknown],
  [
    "testFeatureDesktopWaitPersistsAndRevalidatesBeforeResume",
    testFeatureDesktopWaitPersistsAndRevalidatesBeforeResume
  ],
  [
    "testTheLastReplyOfADetachedTurnShowsTheWayBack",
    testTheLastReplyOfADetachedTurnShowsTheWayBack
  ],
  ["testEnteringAWaitArmsNoTimer", testEnteringAWaitArmsNoTimer],
  ["testWaitStartsDuringPreviousRenewal", testWaitStartsDuringPreviousRenewal],
  ["testRecoverableWaitSharesRenewalWithAnswer", testRecoverableWaitSharesRenewalWithAnswer],
  ["testNoDesktopWaitIsCancelledByAClock", testNoDesktopWaitIsCancelledByAClock],
  [
    "testInboxPolicyKeepsSchedulerButCutsRemoteRisks",
    testInboxPolicyKeepsSchedulerButCutsRemoteRisks
  ],
  [
    "testInboxSchedulerDeliveryContextIsExplicitAndStrict",
    testInboxSchedulerDeliveryContextIsExplicitAndStrict
  ]
]

async function testDesignTargetUsesItsOwnLane(): Promise<void> {
  const context = await createContext()
  try {
    const workspaceRevision = 2
    const design = { kind: "thread", subjectKind: "design", threadId: target.threadId,
      targetId: "design-target", title: "Design", workspaceRevision,
      grantId: "design-grant", grantVersion: 1, workspacePath: target.workspacePath } as const
    await context.conversations.registerTarget("conversation-1", design, { activate: true })
    const incoming = eventFixture(1)
    await context.events.receiveEvent(incoming, design)
    const event = await context.events.queueEvent(incoming.eventId)
    const gateway = new TestGateway()
    const runner = new ImRemoteRunner({
      gateway, eventStore: context.events, conversationState: context.conversations,
      readDesignSession: () => ({ busy: true, workspaceRevision, workspacePath: design.workspacePath,
        title: design.title, artifactRevision: 0, hasPendingApproval: false })
    })
    assert.equal(await runner.invoke(event, new AbortController().signal), "deferred_thread_busy")
    assert.equal(context.events.getEvent(event.eventId)?.targetSnapshot?.targetId, design.targetId)
  } finally {
    context.database.close()
  }
}

async function main(): Promise<void> {
  await testDesignTargetUsesItsOwnLane()
  console.log("PASS testDesignTargetUsesItsOwnLane")
  for (const [name, test] of tests) {
    await test()
    console.log(`PASS ${name}`)
  }
  console.log("im-remote-runner.spec.ts passed")
}

main().catch((error) => {
  console.error(error)
  process.exitCode = 1
})
