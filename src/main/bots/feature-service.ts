import type { BotBoardWorkItem, BotWorkFeatureAttention, BotWorkFeatureSnapshot } from "../../shared/bots/work"
import { botTraceForTask } from "./trace-attribution"
import { botImCardRoute } from "../../shared/bots/im-channel"
import { createHash } from "node:crypto"
import { join } from "node:path"
import type { ManagedRunSchedule } from "../../shared/managed-run-schedule"
import type { ManagedRunSummary, ManagedRunIdentity } from "../../shared/harness-board-types"
import { MANAGED_RUN_STATUS_LABELS } from "../../shared/harness-board-types"
import type { BotFeatureSession } from "../../shared/bots/feature"
import { botTaskAudience, type BotTask } from "../../shared/bots/contracts"
import type { LocalBotHost } from "./host"
import { workFeatureOwnerId, type FeatureOwner, type FeatureReceipt } from "./feature-store"
import { currentLocalBotHost, getLocalBotHost } from "./local-service"
import {
  getFeatureThreadSummaries,
  getThreadCore,
  upsertThreadMessages,
  type ThreadSummaryRow
} from "../db"
import { captureThreadIncarnation } from "../services/thread-incarnation"
import type { BotStopSource } from "../harness-board/auto-mode-controller"
import { managedRunStore } from "../harness-board/managed-run-store"
import { requireIdleManagedSession } from "../harness-board/managed-run-existing-session"
import { inspectHarnessManagedFeatureStatus, readHarnessFeatureMetadata, resolveHarnessFeatureCurrentStage } from "../harness-board/service"
import { hasPendingHumanGateForThread } from "../harness-board/human-gate-service"
import { harnessNotifications } from "../harness-board/notifications"
import { projectHarnessNotification } from "../../shared/harness-notifications"
import { isNotificationPendingForTarget } from "../../shared/app-notifications"
import { botAttentionTarget } from "../../shared/bots/channel-policy"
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
  liveThreadBackgroundActivity,
  readThreadBackgroundActivity,
  type ThreadBackgroundActivity
} from "../agent/thread-background-activity"
import {
  startAgentRun,
  hasActiveTopLevelAgentRun,
  inspectAgentRunControls,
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

export const BOARD_FEATURE_TASK_PREFIX = "board:"
export function boardFeatureTaskId(operationId: string): string {
  return `${BOARD_FEATURE_TASK_PREFIX}${operationId}`
}
export function isBoardFeatureTaskId(taskId: string): boolean {
  return taskId.startsWith(BOARD_FEATURE_TASK_PREFIX)
}

function projectThread(owner: { projectId: string; slug: string }, row: ThreadSummaryRow | null) {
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
  owner: FeatureOwner | undefined,
  thread: ProjectThread,
  claim: { followId: string; incarnation: string } | undefined,
  channelGrantState: string | null,
  projectAccess = false
) {
  if (claim && claim.incarnation !== thread.incarnation) throw new Error("原项目会话已被替换")
  if (projectAccess) return thread
  if (
    (channelGrantState && channelGrantState !== "revoked") ||
    (!claim && (channelGrantState || thread.channelOwned))
  )
    throw new Error("该项目会话属于单独授权的招乎渠道")
  if ((claim && claim.followId !== owner?.id) || (thread.followId && thread.followId !== owner?.id))
    throw new Error("该项目会话属于其他对话")
  return thread
}
export function listAccessibleFeatureThreads(
  host: LocalBotHost,
  projectId: string,
  slug: string,
  owner?: FeatureOwner
): ProjectThread[] {
  const identity = { projectId, slug }
  const rows = getFeatureThreadSummaries(projectId, slug)
  const claims = host.featureStore.sessionClaims(rows.map((row) => row.thread_id))
  const threads: ProjectThread[] = []
  for (const row of rows) {
    try {
      threads.push(
        verifySessionAccess(
          owner,
          projectThread(identity, row),
          claims.get(row.thread_id),
          row.channelGrantState
        )
      )
    } catch {
      // Skip threads belonging to another conversation or channel grant.
    }
  }
  return threads
}
export function projectFeatureThread(host: LocalBotHost, projectId: string, slug: string, threadId: string) {
  const thread = projectThread({ projectId, slug }, getThreadCore(threadId))
  return verifySessionAccess(undefined, thread, host.featureStore.sessionClaims([threadId]).get(threadId), null, true)
}

export function checkFeatureThread(host: LocalBotHost, owner: FeatureOwner, threadId: string, projectAccess = false) {
  host.featureStore.owner(owner.id)
  if (projectAccess) return projectFeatureThread(host, owner.projectId, owner.slug, threadId)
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
  nodeId?: string,
  projectAccess = false
) {
  const thread = projectThread(owner, getThreadCore(threadId))
  const grant = imRemoteAccessService.getThreadGrant(threadId)
  // A project command may use a session without changing an existing delivery or ownership claim.
  if (projectAccess) {
    const claim = host.featureStore.sessionClaims([threadId]).get(threadId)
    verifySessionAccess(owner, thread, claim, grant?.state ?? null, true)
    if ((claim && claim.followId !== owner.id) || (thread.followId && thread.followId !== owner.id) ||
        grant || thread.channelOwned) return
  }
  if (grant && grant.state !== "revoked") throw new Error("该项目会话已授权给其他招乎渠道")
  if (thread.followId && thread.followId !== owner.id) throw new Error("该项目会话属于其他对话")
  host.featureStore.addSession(owner, threadId, thread.incarnation, nodeId)
  host.featureChanged(owner)
}
export function readPublicFeatureThread(host: LocalBotHost, projectId: string, slug: string, threadId: string) {
  return verifySessionAccess(undefined, projectThread({ projectId, slug }, getThreadCore(threadId)),
    host.featureStore.sessionClaims([threadId]).get(threadId), imRemoteAccessService.getThreadGrant(threadId)?.state ?? null)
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
    workspacePath: thread.workspace,
    phase,
    nodeId,
    ...(typeof thread.row.updated_at === "number" ? { updatedAt: thread.row.updated_at } : {}),
    ...(phase === "running" && background && background.phase !== "idle"
      ? { activity: background.label }
      : {}),
    ...(questions.count ? { questions: questions.questions } : {})
  }
}
async function readFeatureSessions(
  host: LocalBotHost, projectId: string, slug: string, owner?: FeatureOwner, projectAccess = false
): Promise<BotFeatureSession[]> {
  const identity = { projectId, slug }
  const rows = getFeatureThreadSummaries(projectId, slug)
  const claims = host.featureStore.sessionClaims(rows.map((row) => row.thread_id))
  const candidates: ProjectThread[] = []
  for (const row of rows) {
    try {
      candidates.push(
        verifySessionAccess(
          owner,
          projectThread(identity, row),
          claims.get(row.thread_id),
          row.channelGrantState, projectAccess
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
          activity = await readThreadBackgroundActivity(thread.row.thread_id, thread.workspace, undefined, true, projectAccess)
        } catch {
          // Unknown is not idle: a temporarily unreadable index must not imply termination.
        }
        activities.set(thread.row.thread_id, { thread, activity })
      })
    )
  }
  // Recheck ownership/incarnation and live waits after the asynchronous inspection.
  if (owner) host.featureStore.owner(owner.id)
  const currentRows = getFeatureThreadSummaries(projectId, slug)
  const currentClaims = host.featureStore.sessionClaims(currentRows.map((row) => row.thread_id))
  const sessions: BotFeatureSession[] = []
  const listed = new Set<string>()
  for (const row of currentRows) {
    const claim = currentClaims.get(row.thread_id)
    let thread: ProjectThread
    try {
      thread = verifySessionAccess(owner, projectThread(identity, row), claim, row.channelGrantState, projectAccess)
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
  for (const own of owner && !projectAccess ? host.featureStore.sessions(owner.id) : []) {
    if (!listed.has(own.threadId))
      sessions.push({
        threadId: own.threadId,
        title: "会话不可用",
        phase: "unavailable",
        nodeId: own.nodeId
      })
  }
  return sessions
}
const featureRuns = new WeakMap<LocalBotHost, Map<string, ManagedRunSummary | null>>()
function setFeatureRun(host: LocalBotHost, projectId: string, slug: string, run: ManagedRunSummary | null) {
  let runs = featureRuns.get(host)
  if (!runs) featureRuns.set(host, runs = new Map())
  runs.set(featureKey(projectId, slug), run)
}
const featureKey = (projectId: string, slug: string) => JSON.stringify([projectId, slug])

export function buildFeatureSnapshotSync(
  host: LocalBotHost, projectId: string, slug: string
): BotWorkFeatureSnapshot {
  const run = featureRuns.get(host)?.get(featureKey(projectId, slug))
  const stage = host.featureStages.get(featureKey(projectId, slug))
  const attentions: BotWorkFeatureAttention[] = []
  let sessionRunning = false
  for (const note of harnessNotifications.pending()) {
    if (note.projectId !== projectId || note.featureId !== slug || note.status !== "pending") continue
    if (note.type !== "human_gate" && note.type !== "biz_retry") continue
    attentions.push({ kind: note.type, label: note.type === "human_gate" ? "待项目确认" : "待选择重试方式",
      detail: note.message, threadId: note.sourceThreadId, notificationId: note.notificationId })
  }
  for (const { thread_id: threadId } of getFeatureThreadSummaries(projectId, slug)) {
    const phase = host.featureTurns.phase(threadId)
    if (
      !sessionRunning &&
      (phase === "running" ||
        hasActiveTopLevelAgentRun(threadId) ||
        getLocalThreadRunLease(threadId) ||
        liveThreadBackgroundActivity(threadId) ||
        inspectAgentRunControls(threadId).backgroundShell)
    )
      sessionRunning = true
    if (hasPendingHumanGateForThread(threadId) && !attentions.some(item => item.kind === "human_gate" && item.threadId === threadId))
      attentions.push({ kind: "human_gate", label: "待项目确认", threadId })
    const approvals = approvalDecisionBroker.list(threadId)
    for (const { request } of approvals) {
      const commit = request.operation === "git_commit"
      const detail = (commit ? request.suggestedCommitMessage : request.command || request.filePath) || request.reason
      attentions.push({ kind: "approval", label: commit ? "待确认 Git 提交" : "待审批",
        detail: detail?.trim().slice(0, 240), threadId })
    }
    if (!approvals.length && !attentions.some(item => item.kind === "human_gate" && item.threadId === threadId) &&
        (phase === "approval" || hasPendingApprovalForRuntimeThread(threadId)))
      attentions.push({ kind: "approval", label: "待审批", threadId })
    if (phase === "question" || summarizePendingUserInputForRuntimeThread(threadId).count)
      attentions.push({ kind: "question", label: "待回答", threadId })
  }
  if (run?.status === "failed" || run?.status === "corrupt")
    attentions.push({ kind: "failed", label: "托管失败", detail: run.failureReason, threadId: run.currentSession?.threadId })
  return {
    projectId, slug, ...stage, updatedAt: stage?.updatedAt ?? 0, attentions, sessionRunning,
    managedRun: run ? { runId: run.runId, status: run.status, nodeId: run.decisionBaseline?.nodeId,
      currentThreadId: run.currentSession?.threadId, summary: run.failureReason ?? run.lastDecision?.summary } : null
  }
}

const stageReads = new WeakMap<LocalBotHost, Map<string, Promise<void>>>()
export function refreshFeatureStage(host: LocalBotHost, projectId: string, slug: string, observeCompletion = false): Promise<void> {
  const key = featureKey(projectId, slug)
  let pending = stageReads.get(host)
  if (!pending) stageReads.set(host, pending = new Map())
  const existing = pending.get(key)
  if (existing) return observeCompletion ? existing.then(() => refreshFeatureStage(host, projectId, slug, true)) : existing
  const read = (async () => {
    const knownRun = featureRuns.get(host)?.get(key)
    const run = managedRunStore.findRunningRun?.(projectId, slug)?.snapshot ?? managedRunStore.getLatestRun(projectId, slug)
    setFeatureRun(host, projectId, slug, run)
    if (knownRun !== run && (knownRun?.runId !== run?.runId || knownRun?.status !== run?.status))
      host.featureBoardChanged()
    const [stage, status] = await Promise.all([
      resolveHarnessFeatureCurrentStage(projectId, slug, { watch: true }),
      inspectHarnessManagedFeatureStatus(projectId, slug).catch(() => null)
    ])
    if (!stage && !status) return
    const previous = host.featureStages.get(key)
    // A run inspection may still report the final node after its directory was archived.
    const nativeStatus = previous?.featureStatus === "archived" ? "archived" : status?.featureStatus
    const featureStatus: BotWorkFeatureSnapshot["featureStatus"] = nativeStatus === "not_started" ? "todo" :
      nativeStatus === "done" || nativeStatus === "archived" || nativeStatus === "error"
        ? nativeStatus : nativeStatus && nativeStatus !== "unknown" ? "in_progress" : previous?.featureStatus
    const current = {
      stageName: stage?.name ?? null, stageStatus: stage?.status ?? null,
      featureStatus, updatedAt: Date.now()
    }
    host.syncFeatureProgress(projectId, slug, nativeStatus, observeCompletion ? "event" : "snapshot")
    if (previous?.stageName === current.stageName && previous?.stageStatus === current.stageStatus &&
        previous?.featureStatus === current.featureStatus) return
    host.featureStages.set(key, current)
    host.featureBoardChanged()
  })().finally(() => pending.delete(key))
  pending.set(key, read)
  return read
}

export async function readFeatureSnapshotFull(host: LocalBotHost, projectId: string, slug: string, workId?: string, projectAccess = false) {
  const owner = workId ? host.featureStore.owner(workFeatureOwnerId(workId)) : undefined
  const [, sessions] = await Promise.all([refreshFeatureStage(host, projectId, slug), readFeatureSessions(host, projectId, slug, owner, projectAccess)])
  return { ...buildFeatureSnapshotSync(host, projectId, slug), title: owner?.title, sessions }
}

function projectOperation(owner: FeatureOwner, op: FeatureReceipt) {
  return Boolean(owner.spaceId && !isBoardFeatureTaskId(op.taskId))
}

function nativeRun(owner: FeatureOwner, runId: string) {
  try {
    return managedRunStore.getRun({ projectId: owner.projectId, featureId: owner.slug, runId })
      .snapshot
  } catch {
    return null
  }
}
interface ExecutionOwnerContext {
  owner: FeatureOwner
  task?: BotTask
  work: BotBoardWorkItem
  replyThreadId: string
}
export function executionOwner(host: LocalBotHost, op: FeatureReceipt): ExecutionOwnerContext {
  const owner = host.featureStore.owner(op.followId)
  const bot = host.getBot(owner.botId)
  if (bot.archived || bot.deleting)
    throw new Error("原交办会话已失效")
  const work = host.workFeatureOwner(owner.workId)
  if (!work || (work.conversation && work.conversation.state !== "bound"))
    throw new Error("原任务会话已失效")
  host.assertProjectWritable(owner, owner.projectId)
  if (isBoardFeatureTaskId(op.taskId)) {
    const config = host.getProjectConfig(owner.projectId)
    const replyThreadId = config?.mainThreadId ?? work.parentThreadId
    return { owner, task: undefined, work, replyThreadId }
  }
  const task = host.featureTask(op.taskId)
  if (
    task.botId !== owner.botId ||
    botTaskAudience(task) !== owner.audience ||
    work.spaceId !== task.spaceId
  )
    throw new Error("原交办会话已失效")
  const isProjectMainTask = !task.workId && Boolean(task.spaceId) && task.threadId === work.parentThreadId
  const isLegacyWorkTask = task.workId === owner.workId && work.threadId === task.threadId
  if (!isProjectMainTask && !isLegacyWorkTask)
    throw new Error("原任务会话已失效")
  if (task.mockSource && task.mockSource.transport !== "im") throw new Error("无效的渠道来源")
  const replyThreadId = isProjectMainTask
    ? task.threadId
    : getThreadCore(task.threadId)
      ? task.threadId
      : work.parentThreadId
  return { owner, task, work, replyThreadId }
}

// Validate incoming instructions before accepting them. Managed runs already
// passed this check at creation and belong to the project across stage changes.
function requireCommandSource(host: LocalBotHost, task?: BotTask) {
  if (!task?.mockSource) return
  host.imChannel.validateSource(task.mockSource, task.botId)
  if (host.imGateway.binding(task.mockSource.bindingId)?.binding.state !== "active")
    throw new Error("原招乎绑定已解除")
}

function featureWorkDispatchStopped(host: LocalBotHost, workId: string): boolean {
  const work = host.workFeatureOwner(workId)
  return !work || work.dispatchStopped || work.boardStatus === "cancelled"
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
  if (thread.feature.runId !== input.runId) checkFeatureThread(host, owner, threadId, projectOperation(owner, op))
  addFeatureSession(host, owner, threadId, input.nodeId, projectOperation(owner, op))
}
function notice(
  host: LocalBotHost,
  source: ExecutionOwnerContext,
  kind: "attention" | "featureProgress" | "featureReply" | "app",
  key: string,
  text: string,
  options: { workspace?: string; stopSource?: BotStopSource; attentionBindingId?: string } = {}
) {
  const { workspace, stopSource, attentionBindingId } = options
  const { owner, task, work, replyThreadId } = source
  if (featureWorkDispatchStopped(host, owner.workId)) return
  const id = createHash("sha256")
    .update(JSON.stringify([owner.id, key]))
    .digest("hex")
  const body = `【${owner.title}】${text}`.slice(0, 30000)
  const publicText = botImReplyText(body, [], workspace ? [workspace] : [])
  const channels =
    kind === "attention"
      ? { group: true, dm: true }
      : kind === "app"
        ? undefined
        : host.getImNotificationSettings()[kind]
  // The originating Bot replies from the stop receipt. Keep other audiences informed.
  const origin = task?.mockSource ?? task?.origin.groupReplySource
  if (
    task &&
    (!attentionBindingId || task.mockSource?.bindingId === attentionBindingId) &&
    channels?.[origin && !origin.personal ? "group" : "dm"] &&
    (!task.mockSource ||
      (task.mockSource.bindingId !== stopSource?.bindingId && featureImBinding(host, source)))
  ) {
    host.imChannel.featureNotice(task, id, publicText)
  }
  if (
    (!task || (task.spaceId && !task.mockSource) || (attentionBindingId && task.mockSource?.bindingId !== attentionBindingId)) &&
    work.spaceId &&
    channels &&
    typeof host.spaceImTargets === "function"
  ) {
    for (const route of host.spaceImTargets(work.spaceId, owner.botId)) {
      if (attentionBindingId && route.id !== attentionBindingId) continue
      if (!channels[route.binding.kind] || route.id === stopSource?.bindingId) continue
      const payload =
        route.binding.kind === "dm"
          ? `[${host.projectName?.(owner.projectId) ?? owner.projectName}] ${publicText}`
          : publicText
      host.imChannel.featureSpaceNotice?.(
        owner.botId,
        route.id,
        id,
        payload,
        owner.workId,
        replyThreadId
      )
    }
  }
  if (replyThreadId && replyThreadId !== stopSource?.threadId && getThreadCore(replyThreadId))
    upsertThreadMessages(replyThreadId, [
      {
        id: `feature-${id}`,
        role: "assistant",
        content: task?.mockSource && !task.mockSource.personal ? publicText : body,
        created_at: new Date()
      }
    ])
  host.featureChanged(owner)
  notifyRemoteThreadChanged()
}
export function notifyDiscardedFeatureInput(host: LocalBotHost, operationId: string) {
  const op = host.featureStore.receipt(operationId)
  const source = executionOwner(host, op)
  if (source.task?.mockSource && !featureImBinding(host, source)) return
  notice(host, source, "attention", operationId + "/discarded", "补充要求未送达原执行轮次，请核对当前会话。")
}

export function publishFeatureScheduleFailure(schedule: ManagedRunSchedule) {
  if (!schedule.botOperationId || (schedule.status !== "failed" && schedule.status !== "missed")) return
  const host = getLocalBotHost()
  const op = host.featureStore.findReceipt(schedule.botOperationId)
  if (!op || op.action !== "schedule" || op.state !== "finished") return
  const source = executionOwner(host, op)
  if (source.owner.projectId !== schedule.projectId || source.owner.slug !== schedule.featureId) return
  const label = schedule.status === "missed" ? "已错过托管预约" : "预约托管启动失败"
  notice(host, source, "featureProgress", [schedule.scheduleId, schedule.scheduledAt, schedule.status].join("/"),
    label + (schedule.failureReason ? "。" + schedule.failureReason : ""), { workspace: schedule.workspacePath })
}

export function publishFeatureRun(run: ManagedRunSummary, stopSource?: BotStopSource) {
  const host = currentLocalBotHost()
  if (!host) return
  setFeatureRun(host, run.projectId, run.featureId, run)
  host.featureBoardChanged()
  if (host.hasLinkedFeatureWork(run.projectId, run.featureId))
    void refreshFeatureStage(host, run.projectId, run.featureId, run.status === "completed").catch(console.warn)
  if (!run.botOperationId) return
  const op = host.featureStore.findReceipt(run.botOperationId)
  if (!op || op.runId !== run.runId || op.state !== "active") return
  let source: ExecutionOwnerContext
  try {
    source = executionOwner(host, op)
  } catch (error) {
    host.featureStore.finish(op.id, error instanceof Error ? error.message : "来源已失效")
    return
  }
  const { owner } = source
  if (owner.projectId !== run.projectId || owner.slug !== run.featureId) return
  if (run.status === "running") {
    host.featureChanged(owner)
    return
  }
  const message =
    MANAGED_RUN_STATUS_LABELS[run.status] + (run.failureReason ? "。" + run.failureReason : "")
  // The feature card publishes completion once the project confirms the final stage.
  const kind = run.status === "completed" && source.work.spaceId ? "app" : "featureProgress"
  notice(
    host,
    source,
    kind,
    [run.runId, run.status].join("/"),
    message,
    { workspace: run.workspacePath, stopSource: run.status === "cancelled" ? stopSource : undefined }
  )
  host.featureStore.finish(
    op.id,
    run.status === "failed" || run.status === "corrupt" ? message : undefined,
    run.status === "cancelled" ? "stopped" : undefined
  )
}
function featureImBinding(
  host: LocalBotHost,
  source: ExecutionOwnerContext,
  purpose: "reply" | "question" = "reply",
  pinnedId?: string
) {
  const { owner, task, work } = source
  if (work.spaceId) {
    const targets = host.spaceImTargets(work.spaceId, owner.botId)
    if (purpose === "question") {
      if (pinnedId) return targets.find(route => route.id === pinnedId)
      const preferred = host.getImNotificationSettings().attention
      return botAttentionTarget(targets, preferred)
    }
    const origin = task?.mockSource
    if (!origin) return targets[0]
    return targets.find(route => route.id === origin.bindingId && route.binding.version === origin.grantVersion)
  }
  if (task?.mockSource) return host.imGateway.binding(task.mockSource.bindingId)
  return task && !task.spaceId ? host.imGateway.personalBinding(task.botId, task.createdAt) : undefined
}

function featureCardEvent(host: LocalBotHost, source: BotTask["mockSource"], target: NonNullable<ReturnType<typeof featureImBinding>>) {
  // The inbound event only grants access to the exact binding that received it.
  if (source?.eventId && source.bindingId === target.id && source.grantVersion === target.binding.version)
    return host.imGateway.event(source.eventId)
  return undefined
}

function featureDecisionRoute(
  host: LocalBotHost,
  op: FeatureReceipt,
  decisionId: string,
  threadId: string
): BotInteractionRoute | undefined {
  const source = executionOwner(host, op)
  const { owner, task } = source
  const thread = checkFeatureThread(host, owner, threadId, projectOperation(owner, op))
  const registered = featureImBinding(host, source, "question")
  if (!registered?.binding.conversationKey) return
  const event = featureCardEvent(host, task?.mockSource, registered)
  const isCurrent = () => {
    const currentOp = host.featureStore.findReceipt(op.id)
    if (
      featureWorkDispatchStopped(host, owner.workId) ||
      currentOp?.state !== "active" ||
      currentOp.runId !== op.runId ||
      !isNotificationPendingForTarget(notificationService.get(decisionId), "im")
    )
      return false
    const binding = featureImBinding(host, executionOwner(host, currentOp), "question", registered.id)
    if (
      binding?.id !== registered.id || binding.binding.state !== "active" ||
      binding.binding.version !== registered.binding.version
    )
      return false
    const current = checkFeatureThread(host, owner, threadId, projectOperation(owner, op))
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
            source,
            "attention",
            decisionId,
            "托管正在等待你选择下一步。招乎提示发送失败，请在 App 的项目模式中处理。",
            { attentionBindingId: registered.id }
          )
      }
    }
  }
}
let observingDecisions = false
export function observeDecisions() {
  if (observingDecisions) return
  observingDecisions = true
  onNotificationChanged((value, change) => {
    const decisionId = value.notificationId
    if (!isNotificationPendingForTarget(value, "im")) botFeatureDecisionRoutes.remove(decisionId)
    if (change !== "created" && change !== "ended") return
    const note = projectHarnessNotification(value)
    if (!note) return
    const host = currentLocalBotHost()
    if (!host) return
    host.featureBoardChanged()
    const active = host.featureTurns.operation(note.sourceThreadId)
    const op = note.runId
      ? host.featureStore.operationForRun(note.runId)
      : active
        ? host.featureStore.findReceipt(active)
        : undefined
    if (!op) return
    const pending = change === "created" && note.status === "pending"
    const botRetry = pending && note.type === "biz_retry" && isNotificationPendingForTarget(note, "im")
    // Keep the decision local if the originating Bot or its thread is no longer available.
    if (botRetry) botFeatureDecisionRoutes.register(note.notificationId, undefined)
    if (op.state !== "active") return
    let source: ReturnType<typeof executionOwner>, thread: ProjectThread
    try {
      source = executionOwner(host, op)
      if (source.owner.projectId !== note.projectId || source.owner.slug !== note.featureId) return
      thread = checkFeatureThread(host, source.owner, note.sourceThreadId, projectOperation(source.owner, op))
    } catch {
      return
    }
    const { owner, task } = source
    host.featureStore.setDecision(op, note.notificationId, note.sourceThreadId, pending)
    if (botRetry) {
      const route = featureDecisionRoute(host, op, note.notificationId, note.sourceThreadId)
      if (route) botFeatureDecisionRoutes.register(note.notificationId, route)
    }
    const remoteGate =
      note.type === "human_gate"
        ? botInteractionRoutes.forQuestion(note.sourceThreadId)?.featureGate
        : botFeatureDecisionRoutes.get(note.notificationId)?.featureGate
    if (pending && !remoteGate && (!task?.mockSource || isNotificationPendingForTarget(note, "im")))
      notice(
        host,
        source,
        "attention",
        note.notificationId,
        `${note.type === "human_gate" ? "项目阶段等待确认" : "托管遇到问题，等待选择下一步"}。${note.message}\n请在 App 的项目模式中处理。`,
        { workspace: thread.workspace, attentionBindingId: featureImBinding(host, source, "question")?.id }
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
      const source = executionOwner(host, op)
      if (!op.runId) requireCommandSource(host, source.task)
      const reason = "应用已重启，本轮项目交办已中断。请核对项目会话后继续。"
      notice(host, source, "featureProgress", op.id + "/interrupted", reason)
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
  const ownerCtx = executionOwner(host, op)
  const { owner, task, work, replyThreadId } = ownerCtx
  observeDecisions()
  const threadId = request.threadId
  const thread = checkFeatureThread(host, owner, threadId, projectOperation(owner, op))
  if (op.runId ? thread.feature.runId !== op.runId : op.threadId !== threadId)
    throw new Error("Feature 会话执行归属已变化")
  const valid = await (
    task?.mockSource && !op.runId ? imFeatureBindingService : desktopFeatureCatalog
  ).validateFeature(owner.projectId, owner.slug, thread.workspace)
  if (!valid.valid) throw new Error(valid.message)
  if (op.action === "continue")
    await requireIdleManagedSession({ projectId: owner.projectId, featureId: owner.slug, threadId })
  const verify = () => {
    const currentOwner = executionOwner(host, op)
    const current = checkFeatureThread(host, owner, threadId, projectOperation(owner, op))
    if (current.incarnation !== thread.incarnation || current.workspace !== thread.workspace)
      throw new Error("项目会话或工作区已变化，请重新选择")
    if (op.runId && current.feature.runId !== op.runId) throw new Error("托管会话归属已变化")
    return currentOwner
  }
  if (op.runId && featureWorkDispatchStopped(host, owner.workId))
    throw new Error("看板任务已停止派发")
  const currentOwner = verify()
  if (!op.runId) requireCommandSource(host, task)
  if (store.receipt(op.id).state !== "active") throw new Error("原 Feature 操作已结束")
  const registered = featureImBinding(host, currentOwner)
  const source = task?.mockSource
  const root = botDirectory(
    join(getCmbCoworkAgentDataRoot(), "bots"),
    "workspaces",
    source && !source.personal ? `mock-${source.bindingId}` : owner.botId
  )
  const turn = host.featureTurns.begin(owner, threadId, op.id)
  const signal = base?.signal ? AbortSignal.any([turn.signal, base.signal]) : turn.signal
  const interactionRoute = (
    target: ReturnType<typeof featureImBinding>, purpose: "reply" | "question"
  ): BotInteractionRoute | undefined => {
    if (!target?.binding.conversationKey) return
    const event = featureCardEvent(host, source, target)
    const isCurrent = () => {
      if (signal.aborted || featureWorkDispatchStopped(host, owner.workId)) return false
      const current = featureImBinding(host, verify(), purpose, target.id)
      return current?.id === target.id && current.binding.state === "active" &&
        current.binding.version === target.binding.version
    }
    return {
      threadId,
      featureBindingId: target.id,
      spaceId: work.spaceId ?? undefined,
      realm: target.realm,
      principalId: target.principal,
      kind: target.binding.kind,
      conversationKey: target.binding.conversationKey,
      prefix: `【${owner.title}】`,
      ...botImCardRoute(target.binding, event?.payload.event.eventId),
      senderId: event?.payload.route.senderId,
      senderName: () => event && target.binding.kind === "group"
        ? host.imGateway.groupMember(target.id, target.binding.version, event.payload.route.senderId)?.name
        : undefined,
      isCurrent,
      onQuestionUndeliverable: (requestId) => {
        if (!isCurrent()) return
        notice(
          host,
          verify(),
          "attention",
          "question/" + requestId,
          "项目会话正在等你回答。请在 App 中打开这项任务继续。",
          { attentionBindingId: target.id }
        )
      },
      featureGate: source || work.spaceId ? {
        projectId: owner.projectId,
        slug: owner.slug,
        projectName: owner.projectName,
        featureName: owner.title,
        threadTitle: thread.row.title || "项目会话",
        publicText: (value) => botImReplyText(value, [], [thread.workspace]),
        onUndeliverable: (gateId) => {
          if (isCurrent()) notice(host, verify(), "attention", gateId, "项目阶段等待确认。请在 App 的项目模式中处理。", { attentionBindingId: target.id })
        }
      } : undefined
    }
  }
  const forQuestion = () => interactionRoute(featureImBinding(host, verify(), "question"), "question")
  const release = botInteractionRoutes.registerThread(threadId, {
    route: interactionRoute(registered, "reply"),
    forQuestion
  })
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
      const route = forQuestion()
      if (route && !botInteractionRoutes.available(route)) route.onQuestionUndeliverable?.(input.requestId)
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
          ownerCtx,
          "attention",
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
    release()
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
      ...(task ? { botTrace: botTraceForTask(task) } : {}),
      signal,
      allowDeferredUserInputRenderer: true,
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
            const current = verify()
            if (featureWorkDispatchStopped(host, owner.workId)) throw new Error("看板任务已停止派发")
            const copies = files.map((file) => ({ ...file, filePath: file.attachmentPath! }))
            const key = createHash("sha256")
              .update(JSON.stringify([op.id, threadId, callId]))
              .digest("hex")
            if (task && (!source || featureImBinding(host, current)))
              host.imChannel.publishFiles(task, key, copies)
            const created_at = new Date()
            if (replyThreadId && getThreadCore(replyThreadId)) {
              upsertThreadMessages(replyThreadId, [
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
            }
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
      const current = verify()
      // A cancelled managed run has its own terminal notice or Bot stop receipt.
      if (cancelled && op.runId && store.receipt(op.id).terminalPhase === "stopped") return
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
        current,
        "featureReply",
        `${op.id}/${request.userMessageId}/result`,
        reply,
        { workspace: thread.workspace }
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
