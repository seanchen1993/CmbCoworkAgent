import { botTraceForTask } from "./trace-attribution"
import { botImCardRoute } from "../../shared/bots/im-channel"
import { createHash } from "node:crypto"
import { join } from "node:path"
import type { ManagedRunSummary, ManagedRunIdentity } from "../../shared/harness-board-types"
import { MANAGED_RUN_STATUS_LABELS } from "../../shared/harness-board-types"
import type { BotFeatureDetail, BotFeatureSession } from "../../shared/bots/feature"
import { botTaskAudience, type BotTask } from "../../shared/bots/contracts"
import type { LocalBotHost } from "./host"
import type { FeatureOwner, FeatureReceipt } from "./feature-store"
import { getLocalBotHost } from "./local-service"
import {
  getFeatureThreadSummaries,
  getThreadCore,
  upsertThreadMessages,
  type ThreadSummaryRow
} from "../db"
import { captureThreadIncarnation } from "../services/thread-incarnation"
import { managedRunStore } from "../harness-board/managed-run-store"
import { requireIdleManagedSession } from "../harness-board/managed-run-existing-session"
import { readHarnessFeatureMetadata } from "../harness-board/service"
import { hasPendingHumanGateForThread } from "../harness-board/human-gate-service"
import { harnessNotifications } from "../harness-board/notifications"
import { projectHarnessNotification } from "../../shared/harness-notifications"
import { isNotificationPendingForTarget } from "../../shared/app-notifications"
import { onNotificationChanged, notificationService } from "../services/notification-service"
import {
  summarizePendingUserInputForRuntimeThread,
  subscribePendingUserInput,
  subscribeRemovedUserInput
} from "../services/user-input"
import { approvalDecisionBroker } from "../agent/approval-decision-broker"
import { imRemoteApprovalService } from "../services/im/remote-approval-service"
import { hasPendingApprovalForRuntimeThread } from "../agent/runtime"
import { getLocalThreadRunLease } from "../agent/thread-run-lease"
import {
  readThreadBackgroundActivity,
  type ThreadBackgroundActivity
} from "../agent/thread-background-activity"
import {
  startAgentRun,
  hasActiveTopLevelAgentRun,
  type AgentRunDelivery,
  type AgentRunExecutionContext,
  type AgentRunRequest,
  type AgentRunTerminal
} from "../agent/agent-run-service"
import {
  botInteractionRoutes,
  botFeatureDecisionRoutes,
  type BotInteractionRoute
} from "../services/im/bot-interaction-route"
import { imRemoteAccessService } from "../services/im/remote-access-service"
import { notifyRemoteThreadChanged } from "../agent/renderer-stream-mirror"
import { createBotDeliveryTools } from "./tools"
import { splitBotInlineReasoning } from "../../shared/bots/inline-reasoning"
import { botImReplyText } from "../services/im/bot-reply-text"
import { formatImExecutionFailure } from "../services/im/execution-failure-reply"
import { extractErrorDetail, isRetryableApiError } from "../agent/failover"
import { botDirectory } from "./paths"
import { getCmbCoworkAgentDataRoot } from "../app-data-root"
import {
  desktopFeatureCatalog,
  imFeatureBindingService
} from "../services/im/feature-binding-service"
export { featureDelivery } from "./feature-window"

function projectThread(owner: FeatureOwner, row: ThreadSummaryRow | null) {
  if (!row) throw new Error("原项目会话已删除")
  const meta = JSON.parse(row.metadata || "{}")
  const feature = readHarnessFeatureMetadata(meta)
  if (
    feature?.projectId !== owner.projectId ||
    feature.slug !== owner.slug ||
    meta.botId ||
    meta.botHostId ||
    meta.botWorkId ||
    meta.botGroupId ||
    meta.botMockBindingId ||
    meta.harnessProjectSession ||
    !meta.workspacePath
  )
    throw new Error("所选会话不属于此 Feature")
  return {
    row,
    feature,
    channelOwned: !!(meta.imDeliveryContext || meta.remoteImContext || meta.remoteThread),
    followId: meta.botFeatureFollowId as string | undefined,
    workspace: String(meta.workspacePath),
    incarnation: JSON.stringify(captureThreadIncarnation(row))
  }
}
type ProjectThread = ReturnType<typeof projectThread>
function verifySessionAccess(
  owner: FeatureOwner,
  thread: ProjectThread,
  claim: { followId: string; incarnation: string } | undefined,
  channelGrantState: string | null
) {
  if (
    (channelGrantState && channelGrantState !== "revoked") ||
    (!claim && (channelGrantState || thread.channelOwned))
  )
    throw new Error("该项目会话属于单独授权的招乎渠道")
  if ((claim && claim.followId !== owner.id) || (thread.followId && thread.followId !== owner.id))
    throw new Error("该项目会话属于其他对话")
  if (claim && claim.incarnation !== thread.incarnation) throw new Error("原项目会话已被替换")
  if (!claim && (thread.feature.runId || thread.followId)) throw new Error("该会话不属于当前交办")
  return thread
}
export function checkFeatureThread(host: LocalBotHost, owner: FeatureOwner, threadId: string) {
  host.featureStore.owner(owner.id)
  const grant = imRemoteAccessService.getThreadGrant(threadId)
  return verifySessionAccess(
    owner,
    projectThread(owner, getThreadCore(threadId)),
    host.featureStore.sessionClaims([threadId]).get(threadId),
    grant?.state ?? null
  )
}
export function addFeatureSession(
  host: LocalBotHost,
  owner: FeatureOwner,
  threadId: string,
  nodeId?: string
) {
  const thread = projectThread(owner, getThreadCore(threadId))
  const grant = imRemoteAccessService.getThreadGrant(threadId)
  if (grant && grant.state !== "revoked") throw new Error("该项目会话已授权给其他招乎渠道")
  if (thread.followId && thread.followId !== owner.id) throw new Error("该项目会话属于其他对话")
  host.featureStore.addSession(owner, threadId, thread.incarnation, nodeId)
  host.featureChanged(owner)
}
export async function linkExistingFeatureSession(
  host: LocalBotHost,
  owner: FeatureOwner,
  threadId: string
) {
  const group = owner.audience !== "desktop"
  const bot = host.getBot(owner.botId)
  if (
    bot.archived ||
    bot.deleting ||
    (group && host.imGateway.binding(owner.audience.slice(3))?.binding.state !== "active")
  )
    throw new Error("Bot 或群绑定当前不可用")
  const catalog = group ? imFeatureBindingService : desktopFeatureCatalog
  const entry = await catalog.validateFeature(owner.projectId, owner.slug)
  if (!entry.valid) throw new Error(entry.message)
  const current = host.getBot(owner.botId)
  if (
    current.archived ||
    current.deleting ||
    (group && host.imGateway.binding(owner.audience.slice(3))?.binding.state !== "active")
  )
    throw new Error("交办来源已失效")
  const thread = checkFeatureThread(host, owner, threadId)
  if (hasActiveTopLevelAgentRun(threadId) || thread.feature.runId)
    throw new Error("请选择空闲且未绑定其他托管或招乎渠道的项目会话")
  addFeatureSession(host, owner, threadId)
}
function sessionStatus(
  host: LocalBotHost,
  thread: ProjectThread,
  background: ThreadBackgroundActivity | undefined,
  nodeId?: string
): BotFeatureSession {
  const threadId = thread.row.thread_id
  const questions = summarizePendingUserInputForRuntimeThread(threadId)
  const live = host.featureTurns.phase(threadId)
  const phase =
    questions.count || live === "question"
      ? "question"
      : hasPendingHumanGateForThread(threadId)
        ? "decision"
        : live === "approval" || hasPendingApprovalForRuntimeThread(threadId)
          ? "approval"
          : live === "running" ||
              hasActiveTopLevelAgentRun(threadId) ||
              getLocalThreadRunLease(threadId) ||
              (background && background.phase !== "idle")
            ? "running"
            : !background
              ? "unknown"
              : thread.row.status === "error"
                ? "failed"
                : thread.row.status === "interrupted"
                  ? "interrupted"
                  : "idle"
  return {
    threadId,
    title: thread.row.title || "项目会话",
    phase,
    nodeId,
    ...(phase === "running" && background && background.phase !== "idle"
      ? { activity: background.label }
      : {}),
    ...(questions.count ? { questions: questions.questions } : {})
  }
}
export async function featureDetail(
  host: LocalBotHost,
  owner: FeatureOwner
): Promise<BotFeatureDetail> {
  host.featureStore.owner(owner.id)
  const { id, projectId, slug } = owner
  const rows = getFeatureThreadSummaries(projectId, slug)
  const claims = host.featureStore.sessionClaims(rows.map((row) => row.thread_id))
  const candidates: ProjectThread[] = []
  for (const row of rows) {
    try {
      candidates.push(
        verifySessionAccess(
          owner,
          projectThread(owner, row),
          claims.get(row.thread_id),
          row.channelGrantState
        )
      )
    } catch {
      // Do not inspect another conversation's runtime or workspace.
    }
  }
  const activities = new Map<
    string,
    { thread: ProjectThread; activity?: ThreadBackgroundActivity }
  >()
  // Bound local index I/O even for Features with many historical sessions. Never read messages.
  for (let start = 0; start < candidates.length; start += 4) {
    await Promise.all(
      candidates.slice(start, start + 4).map(async (thread) => {
        let activity: ThreadBackgroundActivity | undefined
        try {
          activity = await readThreadBackgroundActivity(thread.row.thread_id, thread.workspace)
        } catch {
          // Unknown is not idle: a temporarily unreadable index must not imply termination.
        }
        activities.set(thread.row.thread_id, { thread, activity })
      })
    )
  }
  // Recheck ownership/incarnation and live waits after the asynchronous inspection.
  host.featureStore.owner(owner.id)
  const currentRows = getFeatureThreadSummaries(projectId, slug)
  const currentClaims = host.featureStore.sessionClaims(currentRows.map((row) => row.thread_id))
  const runId = host.featureStore.latestRun(id)
  const run = runId ? nativeRun(owner, runId) : null
  const decisionId =
    run?.status === "running" && runId
      ? host.featureStore.operationForRun(runId)?.decisionId
      : undefined
  const decision = decisionId ? harnessNotifications.get(decisionId) : undefined
  const pending =
    decision?.status === "pending" &&
    decision.runId === runId &&
    decision.projectId === projectId &&
    decision.featureId === slug
      ? decision
      : undefined
  const sessions: BotFeatureSession[] = []
  const listed = new Set<string>()
  for (const row of currentRows) {
    const claim = currentClaims.get(row.thread_id)
    let thread: ProjectThread
    try {
      thread = verifySessionAccess(owner, projectThread(owner, row), claim, row.channelGrantState)
    } catch {
      continue
    }
    const observed = activities.get(row.thread_id)
    const background =
      observed?.thread.incarnation === thread.incarnation &&
      observed.thread.workspace === thread.workspace
        ? observed.activity
        : undefined
    sessions.push(sessionStatus(host, thread, background, thread.feature.nodeId ?? claim?.nodeId))
    listed.add(row.thread_id)
  }
  for (const own of host.featureStore.sessions(id)) {
    if (!listed.has(own.threadId))
      sessions.push({
        threadId: own.threadId,
        title: "会话不可用",
        phase: "unavailable",
        nodeId: own.nodeId
      })
  }
  const task = host.featureTasks(owner, { followId: id })[0].task
  const livePhase = (["question", "decision", "approval", "running", "unknown"] as const).find(
    (phase) => sessions.some((s) => s.phase === phase)
  )
  return {
    ...task,
    ...(task.state === "active" && livePhase
      ? {
          phase: livePhase === "running" && task.phase === "managed" ? "managed" : livePhase,
          attentionThreadId: ["question", "decision", "approval"].includes(livePhase)
            ? sessions.find((s) => s.phase === livePhase)?.threadId
            : undefined
        }
      : {}),
    sessions,
    ...(runId
      ? {
          run: {
            runId,
            status: run?.status ?? "corrupt",
            nodeId: run?.decisionBaseline?.nodeId,
            currentThreadId: sessions.find((s) => s.threadId === run?.currentSession?.threadId)
              ?.threadId,
            decision: run?.failureReason || run?.lastDecision?.summary,
            retryAt: run?.nextRetryAt,
            ...(pending ? { waitingForDecision: pending.message } : {})
          }
        }
      : {})
  }
}
function nativeRun(owner: FeatureOwner, runId: string) {
  try {
    return managedRunStore.getRun({ projectId: owner.projectId, featureId: owner.slug, runId })
      .snapshot
  } catch {
    return null
  }
}
function executionOwner(host: LocalBotHost, op: FeatureReceipt) {
  const owner = host.featureStore.owner(op.followId)
  const task = host.featureTask(op.taskId)
  const bot = host.getBot(owner.botId)
  if (
    bot.archived ||
    bot.deleting ||
    task.botId !== owner.botId ||
    botTaskAudience(task) !== owner.audience
  )
    throw new Error("原交办会话已失效")
  if (task.mockSource) {
    if (task.mockSource.transport !== "im") throw new Error("无效的渠道来源")
    host.imChannel.validateSource(task.mockSource, owner.botId)
    if (host.imGateway.binding(task.mockSource.bindingId)?.binding.state !== "active")
      throw new Error("原招乎绑定已解除")
  } else if (task.spaceId) {
    if (task.workId) {
      const work = host.getWork(owner.botId, task.workId)
      if (
        work.spaceId !== task.spaceId ||
        work.threadId !== task.threadId ||
        work.state !== "active" ||
        work.deletionPending ||
        (work.conversation && work.conversation.state !== "bound")
      )
        throw new Error("原任务会话已失效")
    } else if (host.projectConfigForThread(task.threadId, owner.botId)?.spaceId !== task.spaceId) {
      throw new Error("原交办不属于此项目主对话")
    }
  } else if (task.threadId !== bot.threadId) throw new Error("原交办不属于此 Bot 主对话")
  return { owner, task }
}
export function bindManagedFeatureSession(
  input: ManagedRunIdentity & { nodeId: string },
  threadId: string,
  operationId: string
) {
  const host = getLocalBotHost(),
    op = host.featureStore.receipt(operationId)
  const { owner } = executionOwner(host, op)
  if (
    op.action !== "manage" ||
    op.state !== "active" ||
    op.runId !== input.runId ||
    owner.projectId !== input.projectId ||
    owner.slug !== input.featureId
  )
    throw new Error("此托管运行不属于原 Feature 交办")
  const thread = projectThread(owner, getThreadCore(threadId))
  if (thread.feature.runId !== input.runId) checkFeatureThread(host, owner, threadId)
  addFeatureSession(host, owner, threadId, input.nodeId)
}
function notice(
  host: LocalBotHost,
  owner: FeatureOwner,
  task: BotTask,
  key: string,
  text: string,
  workspace?: string
) {
  const id = createHash("sha256")
    .update(JSON.stringify([owner.id, key]))
    .digest("hex")
  const body = `【${owner.title}】${text}`.slice(0, 30000)
  const publicText = botImReplyText(body, [], workspace ? [workspace] : [])
  host.imChannel.featureNotice(task, id, publicText)
  if (getThreadCore(task.threadId))
    upsertThreadMessages(task.threadId, [
      {
        id: `feature-${id}`,
        role: "assistant",
        content: task.mockSource && !task.mockSource.personal ? publicText : body,
        created_at: new Date()
      }
    ])
  host.featureChanged(owner)
  notifyRemoteThreadChanged()
}
export function publishFeatureRun(run: ManagedRunSummary) {
  if (!run.botOperationId) return
  const host = getLocalBotHost(),
    op = host.featureStore.findReceipt(run.botOperationId)
  if (!op || op.runId !== run.runId || op.state !== "active") return
  let source: ReturnType<typeof executionOwner>
  try {
    source = executionOwner(host, op)
  } catch (error) {
    host.featureStore.finish(op.id, error instanceof Error ? error.message : "来源已失效")
    return
  }
  const { owner, task } = source
  if (owner.projectId !== run.projectId || owner.slug !== run.featureId) return
  if (run.status === "running") {
    host.featureChanged(owner)
    return
  }
  const message =
    MANAGED_RUN_STATUS_LABELS[run.status] + (run.failureReason ? "。" + run.failureReason : "")
  notice(host, owner, task, [run.runId, run.status].join("/"), message, run.workspacePath)
  host.featureStore.finish(
    op.id,
    run.status === "failed" || run.status === "corrupt" ? message : undefined,
    run.status === "cancelled" ? "stopped" : undefined
  )
}
function featureImBinding(host: LocalBotHost, task: BotTask) {
  if (task.mockSource) return host.imGateway.binding(task.mockSource.bindingId)
  return task.spaceId ? undefined : host.imGateway.personalBinding(task.botId, task.createdAt)
}

function featureDecisionRoute(
  host: LocalBotHost,
  op: FeatureReceipt,
  decisionId: string,
  threadId: string
): BotInteractionRoute | undefined {
  const { owner, task } = executionOwner(host, op)
  const thread = checkFeatureThread(host, owner, threadId)
  const registered = featureImBinding(host, task)
  const event = task.mockSource?.eventId ? host.imGateway.event(task.mockSource.eventId) : undefined
  if (!registered?.binding.conversationKey)
    return
  const isCurrent = () => {
    const currentOp = host.featureStore.findReceipt(op.id)
    if (
      currentOp?.state !== "active" ||
      currentOp.runId !== op.runId ||
      !isNotificationPendingForTarget(notificationService.get(decisionId), "im")
    )
      return false
    executionOwner(host, currentOp)
    const binding = host.imGateway.binding(registered.id)
    if (
      binding?.binding.state !== "active" ||
      binding.binding.version !== registered.binding.version
    )
      return false
    const current = checkFeatureThread(host, owner, threadId)
    return (
      current.incarnation === thread.incarnation &&
      current.workspace === thread.workspace &&
      current.feature.runId === op.runId
    )
  }
  return {
    threadId,
    realm: registered.realm,
    principalId: registered.principal,
    kind: registered.binding.kind,
    conversationKey: registered.binding.conversationKey,
    prefix: `【${owner.title}】`,
    ...botImCardRoute(registered.binding, event?.payload.event.eventId),
    senderId: event?.payload.route.senderId,
    isCurrent,
    featureGate: {
      projectId: owner.projectId,
      slug: owner.slug,
      projectName: owner.projectName,
      featureName: owner.title,
      threadTitle: thread.row.title || "项目会话",
      publicText: (value) => botImReplyText(value, [], [thread.workspace]),
      onUndeliverable: () => {
        if (isCurrent())
          notice(
            host,
            owner,
            task,
            decisionId,
            "托管正在等待你选择下一步。招乎提示发送失败，请在 App 的项目模式中处理。"
          )
      }
    }
  }
}
let observingDecisions = false
function observeDecisions() {
  if (observingDecisions) return
  observingDecisions = true
  onNotificationChanged((value, change) => {
    const decisionId = value.notificationId
    if (!isNotificationPendingForTarget(value, "im")) botFeatureDecisionRoutes.remove(decisionId)
    if (change !== "created" && change !== "ended") return
    const note = projectHarnessNotification(value)
    if (!note) return
    const host = getLocalBotHost()
    const active = host.featureTurns.operation(note.sourceThreadId)
    const op = note.runId
      ? host.featureStore.operationForRun(note.runId)
      : active
        ? host.featureStore.findReceipt(active)
        : undefined
    if (!op || op.state !== "active") return
    const { owner, task } = executionOwner(host, op)
    if (owner.projectId !== note.projectId || owner.slug !== note.featureId) return
    const thread = checkFeatureThread(host, owner, note.sourceThreadId)
    const pending = change === "created" && note.status === "pending"
    host.featureStore.setDecision(op, note.notificationId, note.sourceThreadId, pending)
    if (pending && note.type === "biz_retry" && isNotificationPendingForTarget(note, "im")) {
      const route = featureDecisionRoute(host, op, note.notificationId, note.sourceThreadId)
      if (route) botFeatureDecisionRoutes.register(note.notificationId, route)
    }
    const remoteGate =
      note.type === "human_gate"
        ? botInteractionRoutes.get(note.sourceThreadId)?.featureGate
        : botFeatureDecisionRoutes.get(note.notificationId)?.featureGate
    if (pending && !remoteGate && (!task.mockSource || isNotificationPendingForTarget(note, "im")))
      notice(
        host,
        owner,
        task,
        note.notificationId,
        `${note.type === "human_gate" ? "项目阶段等待确认" : "托管遇到问题，等待选择下一步"}。${note.message}\n请在 App 的项目模式中处理。`,
        thread.workspace
      )
    else host.featureChanged(owner)
  })
}
export function recoverFeatureOperations(host: LocalBotHost, operations: FeatureReceipt[]) {
  for (const initial of operations) {
    const op = host.featureStore.findReceipt(initial.id)
    if (!op || (op.state !== "active" && op.state !== "starting")) continue
    try {
      if (op.runId) {
        const { owner } = executionOwner(host, op)
        const run = nativeRun(owner, op.runId)
        if (run?.botOperationId === op.id) {
          observeDecisions()
          if (run.status !== "running") publishFeatureRun(run)
          else if (op.decisionId && harnessNotifications.get(op.decisionId)?.status !== "pending")
            host.featureStore.setDecision(op, op.decisionId, "", false)
          continue
        }
      }
      const { owner, task } = executionOwner(host, op)
      const reason = "应用已重启，本轮项目交办已中断。请核对项目会话后继续。"
      notice(host, owner, task, op.id + "/interrupted", reason)
      host.featureStore.finish(op.id, reason)
    } catch (error) {
      host.featureStore.finish(op.id, error instanceof Error ? error.message : "来源已失效")
    }
  }
}
/** Applies only to a turn explicitly submitted on behalf of this follow. Later desktop turns stay local. */
export async function startFeatureTurn(
  operationId: string,
  request: AgentRunRequest,
  delivery: AgentRunDelivery,
  base?: AgentRunExecutionContext,
  startStream?: () => void
) {
  const host = getLocalBotHost(),
    store = host.featureStore,
    op = store.receipt(operationId)
  if (op.state !== "active") throw new Error("原 Feature 操作已结束")
  const { owner, task } = executionOwner(host, op)
  observeDecisions()
  const threadId = request.threadId
  const thread = checkFeatureThread(host, owner, threadId)
  if (op.runId ? thread.feature.runId !== op.runId : op.threadId !== threadId)
    throw new Error("Feature 会话执行归属已变化")
  const valid = await (
    task.mockSource ? imFeatureBindingService : desktopFeatureCatalog
  ).validateFeature(owner.projectId, owner.slug, thread.workspace)
  if (!valid.valid) throw new Error(valid.message)
  if (op.action === "continue")
    await requireIdleManagedSession({ projectId: owner.projectId, featureId: owner.slug, threadId })
  const verify = () => {
    executionOwner(host, op)
    const current = checkFeatureThread(host, owner, threadId)
    if (current.incarnation !== thread.incarnation || current.workspace !== thread.workspace)
      throw new Error("项目会话或工作区已变化，请重新选择")
    if (op.runId && current.feature.runId !== op.runId) throw new Error("托管会话归属已变化")
  }
  verify()
  if (store.receipt(op.id).state !== "active") throw new Error("原 Feature 操作已结束")
  const registered = featureImBinding(host, task)
  const source = task.mockSource
  const event = source?.eventId ? host.imGateway.event(source.eventId) : undefined
  const root = botDirectory(
    join(getCmbCoworkAgentDataRoot(), "bots"),
    "workspaces",
    source && !source.personal ? `mock-${source.bindingId}` : owner.botId
  )
  const turn = host.featureTurns.begin(owner, threadId, op.id, source?.bindingId)
  const signal = base?.signal ? AbortSignal.any([turn.signal, base.signal]) : turn.signal
  const routeIsCurrent = () => {
    if (signal.aborted || !registered) return false
    const current = host.imGateway.binding(registered.id)
    if (
      current?.binding.state !== "active" ||
      current.binding.version !== registered.binding.version
    )
      return false
    verify()
    return true
  }
  const questionDesktopNotice = (requestId: string) => {
    if (registered?.binding.kind !== "group" || !routeIsCurrent()) return
    notice(
      host,
      owner,
      task,
      "question/" + requestId,
      "项目会话正在等你回答。请在 App 中打开这项任务继续。"
    )
  }
  const release = registered?.binding.conversationKey
    ? botInteractionRoutes.register({
        threadId,
        realm: registered.realm,
        principalId: registered.principal,
        kind: registered.binding.kind,
        conversationKey: registered.binding.conversationKey,
        prefix: `【${owner.title}】`,
        ...botImCardRoute(registered.binding, event?.payload.event.eventId),
        senderId: event?.payload.route.senderId,
        onQuestionUndeliverable: questionDesktopNotice,
        ...(source
          ? {
              featureGate: {
                projectId: owner.projectId,
                slug: owner.slug,
                projectName: owner.projectName,
                featureName: owner.title,
                threadTitle: thread.row.title || "项目会话",
                publicText: (value: string) => botImReplyText(value, [], [thread.workspace]),
                onUndeliverable: (gateId: string) => {
                  if (routeIsCurrent())
                    notice(
                      host,
                      owner,
                      task,
                      gateId,
                      "项目阶段等待确认。请在 App 的项目模式中处理。"
                    )
                }
              }
            }
          : {}),
        isCurrent: routeIsCurrent
      })
    : undefined
  const questions = new Set<string>()
  const approvals = new Set<string>()
  const owns = (id: string) =>
    !signal.aborted && (id === threadId || id.startsWith(threadId + "__"))
  const updatePhase = () => {
    host.featureTurns.setPhase(
      threadId,
      op.id,
      questions.size ? "question" : approvals.size ? "approval" : "running"
    )
    host.featureChanged(owner)
  }
  const subscriptions = [
    subscribePendingUserInput((input) => {
      if (!owns(input.threadId)) return
      questions.add(input.requestId)
      updatePhase()
      if (!botInteractionRoutes.get(input.threadId)) questionDesktopNotice(input.requestId)
    }),
    subscribeRemovedUserInput((id) => {
      if (questions.delete(id)) updatePhase()
    }),
    approvalDecisionBroker.subscribePending(({ runtimeThreadId, request: approval }) => {
      if (!owns(runtimeThreadId)) return
      approvals.add(approval.id)
      updatePhase()
      if (
        registered?.binding.kind === "group" &&
        !imRemoteApprovalService.canPublish(runtimeThreadId)
      ) {
        verify()
        notice(
          host,
          owner,
          task,
          "approval/" + approval.id,
          "项目会话正在等待本机操作审批。请在 App 的群内任务中打开对应的项目会话，确认后会继续执行。"
        )
      }
    }),
    approvalDecisionBroker.subscribeRemoved((id) => {
      if (approvals.delete(id)) updatePhase()
    })
  ]
  const cleanup = () => {
    for (const unsubscribe of subscriptions) unsubscribe()
    turn.release()
    release?.()
  }
  let terminal: AgentRunTerminal | undefined,
    finalText = "",
    cancelled = false
  let handle: Awaited<ReturnType<typeof startAgentRun>>
  try {
    // Only claim an existing ordinary session once local checks have passed, before
    // the first group message is persisted in the project's transcript.
    if (op.action === "continue") addFeatureSession(host, owner, threadId)
    startStream?.()
    handle = await startAgentRun(request, delivery, {
      ...base,
      source: "desktop",
      botTrace: botTraceForTask(task),
      signal,
      ...(registered ? { allowDeferredUserInputRenderer: true } : {}),
      ...(source && !source.personal
        ? {
            remotePolicy: {
              ...base?.remotePolicy,
              sharedTaskContext: true,
              disableMessageControls: true
            }
          }
        : {}),
      verifyResolvedThread: (resolved) => {
        try {
          verify()
          if (resolved.workspacePath !== thread.workspace) return "Feature 会话工作区已变化"
          return base?.verifyResolvedThread?.(resolved) ?? null
        } catch (error) {
          return error instanceof Error ? error.message : "Feature 授权已失效"
        }
      },
      additionalTools: [
        ...(base?.additionalTools ?? []),
        ...createBotDeliveryTools(
          thread.workspace,
          signal,
          (files, callId) => {
            verify()
            const copies = files.map((file) => ({ ...file, filePath: file.attachmentPath! }))
            const key = createHash("sha256")
              .update(JSON.stringify([op.id, threadId, callId]))
              .digest("hex")
            host.imChannel.publishFiles(task, key, copies)
            const created_at = new Date()
            upsertThreadMessages(task.threadId, [
              {
                id: `feature-files-${key}`,
                role: "assistant",
                content: "",
                created_at,
                tool_calls: [
                  { id: key, name: "bot_deliver_files", args: { files: copies.map((f) => f.name) } }
                ]
              },
              {
                id: `feature-receipt-${key}`,
                role: "tool",
                name: "bot_deliver_files",
                tool_call_id: key,
                content: JSON.stringify({ kind: "bot-file-delivery", files: copies }),
                created_at
              }
            ])
            host.featureChanged(owner)
            notifyRemoteThreadChanged()
          },
          undefined,
          false,
          root
        )
      ],
      onFinalAssistant: async (output) => {
        finalText = splitBotInlineReasoning(output.finalText).body.trim()
        await base?.onFinalAssistant?.(output)
      },
      onRunTerminated: (t) => {
        terminal = t
        base?.onRunTerminated?.(t)
      },
      onRunCancelled: () => {
        cancelled = true
        base?.onRunCancelled?.()
      }
    })
  } catch (error) {
    cleanup()
    throw error
  }
  const settle = (failure?: unknown) => {
    try {
      verify()
      const error = cancelled
        ? "本轮会话已停止"
        : failure instanceof Error
          ? failure.message
          : terminal?.outcome !== "success"
            ? terminal?.message || "本轮未正常结束"
            : undefined
      let reply = error || finalText || "本轮会话已结束。"
      if (!cancelled && terminal?.code === "prompt_blocked") {
        reply = "输入检查未通过，本轮未执行。"
      } else if (error && !cancelled) {
        const cause = terminal?.error ?? failure ?? error
        reply = formatImExecutionFailure(
          terminal?.errorDetail ?? extractErrorDetail(cause),
          isRetryableApiError(cause) ? "可以稍后重试，详情请在 App 查看。" : undefined,
          thread.workspace
        )
      }
      notice(
        host,
        owner,
        task,
        `${op.id}/${request.userMessageId}/result`,
        reply,
        thread.workspace
      )
      if (!op.runId) store.finish(op.id, error, cancelled ? "stopped" : undefined)
    } catch (error) {
      if (!op.runId) store.finish(op.id, error instanceof Error ? error.message : "来源已失效")
    } finally {
      cleanup()
      host.featureChanged(owner)
    }
  }
  void handle.completion.then(() => settle(), settle)
  return handle
}
