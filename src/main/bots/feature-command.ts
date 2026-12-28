import { randomUUID } from "node:crypto"
import { BotError, botTaskAudience, isSpaceGroupRequest, type BotTask } from "../../shared/bots/contracts"
import {
  DEFAULT_FEATURE_GOAL,
  type BotBoardControlFeatureInput,
  type BotBoardStartWorkInput,
  type BotBoardWorkItem
} from "../../shared/bots/work"
import { featureStartBlockedReason } from "../../shared/bots/feature"
import type { ManagedRunSchedule } from "../../shared/managed-run-schedule"
import { managedRunScheduler } from "../harness-board/managed-run-scheduler"
import type { ManagedRunModelSelection } from "../../shared/managed-run-model"
import { featureSchedule, checkFeatureInput, hasDecision, readFeatureControl, runningFeature, stopFeatureTarget } from "./feature-control"
import { steerFeatureTurn } from "./feature-steering"
import { withCurrentHarnessFeature } from "../harness-board/feature-catalog-lifecycle"
import { HARNESS_SOURCE } from "../../shared/harness-board-types"
import type { LocalBotHost } from "./host"
import { workFeatureOwnerId, type FeatureOperation, type FeatureScope } from "./feature-store"
import {
  desktopFeatureCatalog,
  imFeatureBindingService
} from "../services/im/feature-binding-service"
import {
  startManagedRun,
  validateManagedRunStart,
  stopManagedRun,
  withIdleManagedFeature
} from "../harness-board/auto-mode-controller"
import {
  prepareManagedAgentRun,
  startPreparedManagedAgentRun
} from "../harness-board/auto-mode-action-executor"
import { hasPendingHumanGateForThread } from "../harness-board/human-gate-service"
import { cancelActiveAgentRun, hasActiveTopLevelAgentRun } from "../agent/agent-run-service"
import { getLocalThreadRunLease } from "../agent/thread-run-lease"
import { approvalDecisionBroker } from "../agent/approval-decision-broker"
import { hasPendingApprovalForRuntimeThread } from "../agent/runtime"
import { summarizePendingUserInputForRuntimeThread } from "../services/user-input"
import { createThreadService } from "../services/thread-service"
import { decodeCursor, encodeCursor, historyScope } from "./history-cursor"
import { notifyRemoteThreadChanged } from "../agent/renderer-stream-mirror"
import { prepareBotFeatureSessionMessage } from "./feature-skill"
import {
  addFeatureSession,
  buildFeatureSnapshotSync,
  notifyDiscardedFeatureInput,
  projectFeatureThread,
  boardFeatureTaskId,
  checkFeatureThread,
  featureDelivery,
  executionOwner,
  listAccessibleFeatureThreads,
  readFeatureSnapshotFull,
  readPublicFeatureThread,
  refreshFeatureStage
} from "./feature-service"

export type FeatureCommand =
  | { action: "list"; projectId?: string; activeOnly?: boolean; offset?: number }
  | { action: "read"; projectId?: string; slug: string; threadId?: string; cursor?: string }
  | {
      action: "start" | "send" | "stop" | "schedule" | "cancel_schedule"
      scheduledAt?: string
      scheduleId?: string
      projectId?: string
      slug: string
      requestKey: string
      message?: string
      threadId?: string
      modelSelection?: ManagedRunModelSelection
    }

function isThreadRunning(host: LocalBotHost, threadId: string): boolean {
  if (host.featureTurns.phase(threadId)) return true
  if (typeof hasActiveTopLevelAgentRun === "function" && hasActiveTopLevelAgentRun(threadId)) return true
  return Boolean(getLocalThreadRunLease(threadId))
}

function threadHasAttention(threadId: string): boolean {
  if (summarizePendingUserInputForRuntimeThread(threadId).count > 0) return true
  if (typeof hasPendingApprovalForRuntimeThread === "function" && hasPendingApprovalForRuntimeThread(threadId))
    return true
  if (approvalDecisionBroker.list(threadId).length > 0) return true
  if (typeof hasPendingHumanGateForThread === "function" && hasPendingHumanGateForThread(threadId))
    return true
  return false
}

function selectAutoTargetThreadId(
  host: LocalBotHost,
  projectId: string,
  slug: string,
  ownerId: string
): string | undefined {
  const owner = host.featureStore.owner(ownerId)
  const threads = listAccessibleFeatureThreads(host, projectId, slug, owner)
  if (!threads.length) return undefined
  const running = threads.find((thread) => isThreadRunning(host, thread.row.thread_id))
  if (running) return running.row.thread_id
  const waiting = threads.find((thread) => threadHasAttention(thread.row.thread_id))
  if (waiting) return waiting.row.thread_id
  return threads[0].row.thread_id
}

export async function executeFeatureAction(params: {
  host: LocalBotHost
  work: BotBoardWorkItem
  scope: FeatureScope
  taskId: string
  task?: BotTask
  catalog: typeof desktopFeatureCatalog | typeof imFeatureBindingService
  authorize: () => void
  action: Exclude<FeatureOperation, "cancel_schedule">
  workspacePath?: string
  scheduledAt?: string
  scheduledStartId?: string
  requestKey: string
  message?: string
  threadId?: string
  runId?: string
  modelSelection?: ManagedRunModelSelection
  steerOnly?: boolean
  projectCommand?: { args: unknown; expectedRunId?: string; incarnation?: string; managedRunId?: string }
}) {
  const { host, work, scope, taskId, task, catalog, authorize } = params
  const store = host.featureStore
  const projectId = work.projectId!
  const slug = work.featureSlug!
  const goal = work.goal?.trim()
  const followupGoal = !params.scheduledStartId && goal && goal !== DEFAULT_FEATURE_GOAL ? goal : undefined
  const checkProject = () => host.assertProjectWritable(scope, projectId)
  checkProject()
  const ownerId = workFeatureOwnerId(work.id)
  const stopping = params.action === "stop" || params.action === "interrupt"
  const checkDispatch = () => {
    const live = host.workFeatureOwner(work.id)
    if (
      !stopping &&
      (!live || live.boardStatus === "cancelled" || live.dispatchStopped)
    )
      throw new BotError("CONFLICT", "特性卡已取消或暂停派发")
  }
  let workspace = work.workspace?.path ?? ""
  const owner = stopping
    ? store.owner(ownerId, scope)
    : await withCurrentHarnessFeature(
        projectId,
        slug,
        () => catalog.validateFeature(projectId, slug, params.workspacePath),
        (feature) => {
          authorize()
          checkProject()
          if (!feature.valid) throw new Error(feature.message)
          workspace = feature.workspacePath
          return {
            ...store.owner(ownerId, scope),
            projectName: feature.project.name,
            title: feature.feature.title
          }
        }
      )
  const project = params.projectCommand
  const readOwnerDetail = () => project ? undefined : readFeatureSnapshotFull(host, owner.projectId, owner.slug, owner.workId)
  const selected = params.threadId ? checkFeatureThread(host, owner, params.threadId, !!project) : undefined
  if (project && selected?.incarnation !== project.incarnation) throw new Error("原项目会话已被替换")
  const verifySelected = () => {
    checkProject()
    checkDispatch()
    store.owner(owner.id, scope)
    if (
      params.threadId &&
      checkFeatureThread(host, owner, params.threadId, !!project).incarnation !== selected?.incarnation
    )
      throw new Error("原项目会话已被替换")
  }
  if (project) {
    authorize()
    verifySelected()
    if (params.action === "continue" && params.threadId) {
      checkFeatureInput(host, projectId, slug, params.threadId, project.managedRunId)
      if (getLocalThreadRunLease(params.threadId)?.runId !== project.expectedRunId)
        throw new Error("原会话轮次已变化，补充未发送")
    }
  }
  const { fresh, receipt } = store.begin(owner, taskId, params.requestKey, params.action, project?.args ?? [
    params.threadId ?? null,
    params.message ?? null,
    params.runId ?? null,
    params.modelSelection ?? null,
    params.workspacePath, params.scheduledAt, params.scheduledStartId
  ])
  if (!fresh) {
    if (receipt.error) throw new Error(receipt.error)
    return { operation: receipt, feature: await readOwnerDetail() }
  }
  const featureId = owner.slug
  try {
    verifySelected()
    if (params.action === "manage" || params.action === "schedule") {
      if (!project || params.scheduledStartId) {
        const snapshot = await readFeatureSnapshotFull(host, projectId, slug, work.id, true)
        authorize()
        verifySelected()
        const blocked = featureStartBlockedReason(snapshot, params.scheduledStartId ? undefined : featureSchedule(projectId, slug))
        if (blocked) throw new Error(blocked)
      }
      const start = {
        projectId,
        featureId,
        workspacePath: params.scheduledStartId ? workspace : (selected?.workspace ?? workspace),
        modelSelection: params.modelSelection ?? "default",
        initialUserMessage: followupGoal
          ? [params.message, "跟进要求：" + followupGoal].filter(Boolean).join("\n\n")
          : params.message,
        existingThreadId: params.threadId
      }
      if (params.action === "schedule") {
        if (!params.scheduledAt) throw new Error("请选择预约时间")
        validateManagedRunStart(start)
        managedRunScheduler.create({ ...start, scheduledAt: params.scheduledAt }, new Date(), receipt.id)
        store.finish(receipt.id)
        return { operation: store.receipt(receipt.id) }
      }
      const run = await startManagedRun(
        { ...start, scheduledStartId: params.scheduledStartId, delivery: featureDelivery() },
        {
          operationId: receipt.id,
          authorize: () => {
            authorize()
            verifySelected()
            const snapshot = buildFeatureSnapshotSync(host, projectId, slug)
            const blocked = featureStartBlockedReason(snapshot)
            if (blocked) throw new Error(blocked)
          },
          created: (createdRun) => {
            if (params.threadId) addFeatureSession(host, owner, params.threadId, undefined, !!project)
            store.active(receipt.id, undefined, createdRun.runId)
          }
        }
      )
      if (project && run.status === "running" && run.currentSession?.threadId)
        store.recordStartSession(receipt.id, run.runId, run.currentSession.threadId)
      // The initial inspection can finish without launching a turn. Its change event is asynchronous.
      if (project && (run.status === "completed" || run.status === "cancelled"))
        store.finish(receipt.id, undefined, run.status === "cancelled" ? "stopped" : undefined)
      if (params.scheduledStartId) return { operation: store.receipt(receipt.id), run }
      if (run.status === "failed" || run.status === "corrupt")
        throw new Error(run.failureReason || "托管启动失败")
    } else if (params.action === "stop") {
      const runningRunId = runningFeature(projectId, featureId)?.runId
      const latestOwnedRunId = store.latestRun(owner.id)
      const targetRunId = params.runId
        ? params.runId === latestOwnedRunId || params.runId === runningRunId
          ? params.runId
          : undefined
        : runningRunId ?? latestOwnedRunId
      if (!targetRunId)
        throw new Error(
          params.runId ? "请指定本对话跟进的托管运行" : "当前没有运行中的托管任务"
        )
      if (!(await stopManagedRun({ projectId, featureId, runId: targetRunId })))
        throw new Error("该次托管已结束")
      store.finish(receipt.id)
    } else if (params.action === "interrupt") {
      let targetThreadId = params.threadId
      if (!targetThreadId) {
        const runningRun = runningFeature(projectId, featureId)
        if (runningRun?.currentSession?.threadId && isThreadRunning(host, runningRun.currentSession.threadId)) {
          targetThreadId = runningRun.currentSession.threadId
        } else {
          const threads = listAccessibleFeatureThreads(host, projectId, featureId, owner)
          targetThreadId = threads.find((thread) => isThreadRunning(host, thread.row.thread_id))?.row.thread_id
        }
      }
      if (!targetThreadId) {
        throw new Error("当前没有正在运行的项目会话可停止")
      }
      const interruptedOwned = host.featureTurns.interrupt(owner.id, targetThreadId)
      const interruptedNative =
        !interruptedOwned &&
        typeof cancelActiveAgentRun === "function" &&
        cancelActiveAgentRun(targetThreadId)
      if (!interruptedOwned && !interruptedNative)
        throw new Error("所选会话没有正在进行的执行轮次")
      store.finish(receipt.id)
    } else {
      const rawMessage = params.message?.trim()
      if (params.action === "continue" && !rawMessage)
        throw new Error("请提供要交给项目会话的内容")
      if (params.action === "continue" && !params.threadId)
        throw new Error("请选择要继续的项目会话")
      if (params.action === "continue" && params.threadId && rawMessage) {
        const steered = await steerFeatureTurn({
          host,
          owner,
          threadId: params.threadId,
          operationId: receipt.id,
          message: rawMessage,
          bindingId: task?.mockSource?.bindingId,
          verify: () => {
            verifySelected()
            if (project) checkFeatureInput(host, projectId, slug, params.threadId!, project.managedRunId)
          },
          projectInput: project?.expectedRunId ? {
            runId: project.expectedRunId,
            discarded: () => notifyDiscardedFeatureInput(host, receipt.id)
          } : undefined
        })
        if (steered) {
          host.featureChanged(owner)
          return {
            operation: store.receipt(receipt.id),
            accepted: "current_run" as const,
            feature: await readOwnerDetail()
          }
        }
        if (params.steerOnly) {
          throw new BotError("CONFLICT", "当前托管会话未处于运行中，请先处理当前卡点或停止托管")
        }
      }
      await withIdleManagedFeature(projectId, featureId, async () => {
        authorize()
        verifySelected()
        const delivery = featureDelivery()
        let threadId = params.threadId
        let preparedMessage: { modelMessage: string; displayMessage: string; userMessageId: string }
        if (params.action === "session") {
          if (threadId) throw new Error("新建会话无需指定已有会话")
          preparedMessage = await prepareBotFeatureSessionMessage(projectId, featureId, rawMessage, followupGoal)
          authorize()
          verifySelected()
          const titleSource = rawMessage || preparedMessage.displayMessage
          const thread = await createThreadService({
            harnessFeature: { projectId, slug: featureId, source: HARNESS_SOURCE },
            botFeatureFollowId: owner.id,
            title: titleSource.split("\n")[0].slice(0, 80)
          })
          threadId = thread.thread_id
          addFeatureSession(host, owner, threadId)
          notifyRemoteThreadChanged()
        } else {
          if (!rawMessage) throw new Error("请提供要交给项目会话的内容")
          preparedMessage = {
            modelMessage: rawMessage,
            displayMessage: rawMessage,
            userMessageId: randomUUID()
          }
        }
        if (!threadId) throw new Error("请选择项目会话")
        authorize()
        verifySelected()
        const prepared = prepareManagedAgentRun(threadId, preparedMessage, delivery)
        store.active(receipt.id, threadId)
        prepared.request.managedExecution = false
        await startPreparedManagedAgentRun(prepared, undefined, receipt.id)
      })
    }
    host.featureChanged(owner)
    return { operation: store.receipt(receipt.id), feature: await readOwnerDetail() }
  } catch (error) {
    store.finish(receipt.id, error instanceof Error ? error.message : "Feature 操作失败")
    host.featureChanged(owner)
    throw error
  }
}

function commandCatalog(task?: BotTask) {
  return task && (task.mockSource || isSpaceGroupRequest(task) || task.threadContext?.groupScopeId)
    ? imFeatureBindingService
    : desktopFeatureCatalog
}

export async function startScheduledBotFeature(schedule: ManagedRunSchedule) {
  const { getLocalBotHost } = await import("./local-service")
  const host = getLocalBotHost()
  if (!schedule.botOperationId) throw new Error("缺少 Bot 托管预约来源")
  const source = host.featureStore.receipt(schedule.botOperationId)
  const { owner, task, work } = executionOwner(host, source)
  if (source.action !== "schedule" || source.state !== "finished" ||
      owner.projectId !== schedule.projectId || owner.slug !== schedule.featureId)
    throw new Error("托管预约与原特性不匹配")
  const threadId = schedule.existingThreadId
  const result = await executeFeatureAction({
    host, work, scope: owner, taskId: source.taskId, task,
    catalog: commandCatalog(task),
    authorize: () => { executionOwner(host, source) },
    // The scheduler claims each launch. Rescheduling a failed launch keeps the same scheduleId.
    action: "manage", requestKey: randomUUID(), scheduledStartId: schedule.scheduleId,
    workspacePath: schedule.workspacePath, message: schedule.initialUserMessage,
    modelSelection: schedule.modelSelection, threadId,
    projectCommand: task ? {
      args: [schedule.scheduleId],
      incarnation: threadId ? projectFeatureThread(host, owner.projectId, owner.slug, threadId).incarnation : undefined
    } : undefined
  })
  if (!result.run) throw new Error("预约托管未启动，请检查特性状态")
  return result.run
}

export function assertBoardFeatureCommentAllowed(
  work: Pick<BotBoardWorkItem, "projectId" | "featureSlug">,
  targetThreadId?: string
): void {
  if (!work.projectId || !work.featureSlug) return
  const runningRun = runningFeature(work.projectId, work.featureSlug)
  if (!runningRun) return
  const currentThreadId = runningRun.currentSession?.threadId
  if (targetThreadId && targetThreadId !== currentThreadId) {
    throw new BotError("CONFLICT", "托管运行中仅可纠偏当前托管会话，请先停止托管")
  }
  if (!currentThreadId) {
    throw new BotError("CONFLICT", "当前托管运行尚未就绪可执行会话，请稍后重试")
  }
}

export async function startBoardFeatureWork(
  host: LocalBotHost,
  work: BotBoardWorkItem,
  input: BotBoardStartWorkInput
): Promise<void> {
  if (!work.projectId || !work.featureSlug) return
  const { projectId, featureSlug: slug } = work
  const scope: FeatureScope = { botId: work.botId, audience: work.audienceKey }
  const ownerId = workFeatureOwnerId(work.id)
  const owner = host.featureStore.owner(ownerId, scope)
  const runningRun = runningFeature(projectId, slug)
  const runningSession =
    !!runningRun ||
    listAccessibleFeatureThreads(host, projectId, slug, owner).some((thread) =>
      isThreadRunning(host, thread.row.thread_id)
    )
  if (runningSession) {
    await refreshFeatureStage(host, projectId, slug).catch(() => {})
    host.featureChanged(owner)
    return
  }
  const featureStart = input.featureStart ?? { mode: "manage" as const, modelSelection: "default" as const }
  await executeFeatureAction({
    host,
    work,
    scope,
    taskId: boardFeatureTaskId(input.operationId),
    catalog: desktopFeatureCatalog,
    authorize: () => {},
    action: featureStart.mode === "manage" && featureStart.scheduledAt ? "schedule" : featureStart.mode,
    workspacePath: featureStart.workspacePath,
    scheduledAt: featureStart.scheduledAt,
    threadId: featureStart.mode === "manage" ? featureStart.threadId : undefined,
    requestKey: input.operationId,
    modelSelection: featureStart.mode === "manage" ? (featureStart.modelSelection ?? "default") : undefined,
    message: featureStart.message
  })
}

export async function commentBoardFeatureWork(
  host: LocalBotHost,
  work: BotBoardWorkItem,
  input: { operationId: string; message: string; targetThreadId?: string }
): Promise<void> {
  if (!work.projectId || !work.featureSlug) return
  const { projectId, featureSlug: slug } = work
  const scope: FeatureScope = { botId: work.botId, audience: work.audienceKey }
  const ownerId = workFeatureOwnerId(work.id)
  const runningRun = runningFeature(projectId, slug)
  if (runningRun) {
    const currentThreadId = runningRun.currentSession?.threadId
    if (input.targetThreadId && input.targetThreadId !== currentThreadId) {
      throw new BotError("CONFLICT", "托管运行中仅可纠偏当前托管会话，请先停止托管")
    }
    if (!currentThreadId) {
      throw new BotError("CONFLICT", "当前托管运行尚未就绪可执行会话，请稍后重试")
    }
    await executeFeatureAction({
      host,
      work,
      scope,
      taskId: boardFeatureTaskId(input.operationId),
      catalog: desktopFeatureCatalog,
      authorize: () => {},
      action: "continue",
      requestKey: input.operationId,
      threadId: currentThreadId,
      message: input.message,
      steerOnly: true
    })
    return
  }
  const createNew = input.targetThreadId === "__new__"
  const targetThreadId = createNew
    ? undefined
    : input.targetThreadId ?? selectAutoTargetThreadId(host, projectId, slug, ownerId)
  await executeFeatureAction({
    host,
    work,
    scope,
    taskId: boardFeatureTaskId(input.operationId),
    catalog: desktopFeatureCatalog,
    authorize: () => {},
    action: targetThreadId ? "continue" : "session",
    requestKey: input.operationId,
    threadId: targetThreadId,
    message: input.message
  })
}

export async function controlBoardFeatureWork(
  host: LocalBotHost,
  work: BotBoardWorkItem,
  input: BotBoardControlFeatureInput
): Promise<void> {
  if (!work.projectId || !work.featureSlug) {
    throw new BotError("CONFLICT", "仅特性卡支持此操作")
  }
  const scope: FeatureScope = { botId: work.botId, audience: work.audienceKey }
  await executeFeatureAction({
    host,
    work,
    scope,
    taskId: boardFeatureTaskId(input.operationId),
    catalog: desktopFeatureCatalog,
    authorize: () => {},
    action: input.action === "manage" && input.scheduledAt ? "schedule" : input.action,
    workspacePath: input.workspacePath,
    scheduledAt: input.scheduledAt,
    requestKey: input.operationId,
    modelSelection: input.action === "manage" ? (input.modelSelection ?? "default") : undefined,
    threadId: input.threadId,
    message: input.message
  })
}

async function readFeatureHistory(threadId: string, incarnation: string, cursor?: string) {
  const scope = historyScope(["feature", threadId, incarnation])
  const before = decodeCursor(cursor, scope)
  const { readThreadMessagesPageInWorker } = await import("../thread-message-hydration/client")
  const { botHistoryMessageBody } = await import("./work-history")
  const messages: { role: string; text: string; truncated?: boolean }[] = []
  let [beforeOrdinal, beforeMessageId] = before ?? []
  // Tool-only pages should not hide the conversation. Bound scanning even on very long runs.
  for (let i = 0; i < 4 && messages.length < 12; i++) {
    const page = await readThreadMessagesPageInWorker(threadId, {
      beforeOrdinal, beforeMessageId, limit: 12 - messages.length, byteBudget: 24_000
    })
    const visible = page.messages.flatMap(message => {
      const body = botHistoryMessageBody(message)
      if (!body) return []
      const truncated = body.truncated || body.text.length > 2000 || page.truncatedMessageIds?.includes(message.id)
      return [{ role: message.role, text: body.text.slice(0, 2000), ...(truncated ? { truncated } : {}) }]
    })
    messages.unshift(...visible)
    if (!page.hasMore || page.beforeOrdinal === null || !page.beforeMessageId)
      return { threadId, messages, nextCursor: null }
    beforeOrdinal = page.beforeOrdinal
    beforeMessageId = page.beforeMessageId
  }
  return { threadId, messages, nextCursor: encodeCursor(scope, beforeOrdinal ?? null, beforeMessageId ?? null, true) }
}

export async function runBotFeatureCommand(
  host: LocalBotHost,
  taskId: string,
  input: FeatureCommand
) {
  const authorize = () => host.featureToolTask(taskId)
  const task = authorize()
  const store = host.featureStore
  const scope = { botId: task.botId, audience: botTaskAudience(task) }
  const catalog = commandCatalog(task)
  const projectId = input.projectId ?? (task.spaceId ? host.projectChoices(scope)?.[0] : undefined)
  if (!projectId) throw new BotError("INVALID_INPUT", "请指定项目")
  const readable = () => {
    authorize()
    host.assertProjectReadable(scope, projectId)
  }
  host.assertProjectReadable(scope, projectId)
  if (input.action === "list") {
    const features = await catalog.listRemoteFeatures(projectId, { strict: true })
    readable()
    const items = features.map(({ slug, title }) => {
      const snapshot = buildFeatureSnapshotSync(host, projectId, slug)
      const run = runningFeature(projectId, slug)
      const previous = snapshot.managedRun?.status !== "running" ? snapshot.managedRun : null
      return { projectId, slug, title, status: snapshot.featureStatus ?? null,
        stage: { name: snapshot.stageName ?? null, status: snapshot.stageStatus ?? null },
        management: { status: run ? "running" : previous?.status ?? "none" },
        schedule: featureSchedule(projectId, slug, true),
        hasRunningSession: !!snapshot.sessionRunning, hasPendingAttention: hasDecision(snapshot.attentions) }
    })
    const filtered = input.activeOnly
      ? items.filter(item => item.management.status === "running" || item.schedule || item.hasRunningSession || item.hasPendingAttention)
      : items
    const offset = input.offset ?? 0
    return { items: filtered.slice(offset, offset + 30), nextOffset: offset + 30 < filtered.length ? offset + 30 : undefined }
  }
  const { slug } = input
  const work = host.featureWork(projectId, slug)
  const owner = work && work.boardStatus !== "cancelled" && work.botId === scope.botId && work.audienceKey === scope.audience
    ? store.owner(workFeatureOwnerId(work.id), scope) : undefined
  if (input.action === "read") {
    const access = await catalog.featureAccess(projectId, slug)
    readable()
    if (!access.valid) throw new BotError("CONFLICT", access.message)
    const { threadId, cursor } = input
    if (threadId) {
      const checkThread = () => {
        readable()
        if (task.spaceId) return projectFeatureThread(host, projectId, slug, threadId)
        if (owner) return checkFeatureThread(host, owner, threadId)
        return readPublicFeatureThread(host, projectId, slug, threadId)
      }
      const { incarnation } = checkThread()
      const history = await readFeatureHistory(threadId, incarnation, cursor)
      if (checkThread().incarnation !== incarnation) throw new Error("原项目会话已被替换")
      return history
    }
    if (cursor) throw new BotError("INVALID_INPUT", "查看更早消息需要指定 threadId")
    const writable = !!task.spaceId && !task.workId && host.getProjectConfig(projectId)?.defaultBotId === task.botId
    const detail = await readFeatureControl(host, projectId, slug, owner?.workId, !!task.spaceId, writable)
    readable()
    detail.title = access.feature.title
    return detail
  }

  if (!task.spaceId || task.workId)
    throw new BotError("CONFLICT", "请在对应项目的主对话或任务看板中执行 Feature 操控")
  const writable = () => {
    authorize()
    host.assertProjectWritable(scope, projectId)
  }
  writable()
  const launching = input.action === "start" || input.action === "schedule"
  if (!input.requestKey?.trim() || !slug.trim() ||
      (!launching && !["send", "stop", "cancel_schedule"].includes(input.action)) ||
      (input.action === "send" && !input.message?.trim()) ||
      ((input.action === "stop" || input.action === "cancel_schedule") && input.message !== undefined) ||
      (!launching && input.modelSelection !== undefined) ||
      (input.action === "cancel_schedule" && input.threadId !== undefined) ||
      (input.action === "schedule" ? !input.scheduledAt : input.scheduledAt !== undefined) ||
      (input.action === "cancel_schedule" ? !input.scheduleId : input.scheduleId !== undefined))
    throw new BotError("INVALID_INPUT", "请检查特性操作参数")
  const action = input.action === "start" ? "manage" : input.action === "send" ? "continue"
    : input.action === "stop" ? (input.threadId ? "interrupt" : "stop") : input.action
  const args = [projectId, slug, input.action, input.threadId, input.message, input.modelSelection]
  if (input.action === "schedule") args.push(input.scheduledAt)
  if (input.action === "cancel_schedule") args.push(input.scheduleId)
  const stops = host.featureTurns.stops.get(taskId)
  const cached = stops?.get(input.requestKey)
  if (cached) {
    if (cached.input !== JSON.stringify(args)) throw new Error("此请求标识已用于其他 Feature 操作")
    return cached.result
  }
  const accepted = (record: ReturnType<typeof store.receipt>) => {
    if (record.state === "failed" || record.error) throw new Error(record.error || "该次操作失败")
    if (record.state === "starting") return { action: input.action, accepted: false, state: "starting" }
    if (input.action === "start" && record.state === "finished") {
      const state = record.terminalPhase === "stopped" ? "stopped" : "completed"
      return { action: input.action, projectId, slug, accepted: false, state }
    }
    const result = { action: input.action, projectId, slug, accepted: true }
    if (input.action === "cancel_schedule") return { ...result, outcome: "schedule_cancelled" }
    if (input.action === "schedule") {
      const schedule = managedRunScheduler.get(projectId, slug)
      if (schedule?.botOperationId !== record.id)
        return { ...result, accepted: false, state: "expired" }
      return {
        ...result,
        accepted: schedule.status === "pending",
        state: schedule.status,
        scheduledAt: schedule.scheduledAt,
        scheduleId: schedule.scheduleId
      }
    }
    if (input.action === "start") {
      if (!record.threadId) return result
      return {
        ...result,
        threadId: record.threadId,
        sessionMode: record.threadId === input.threadId ? "existing" : "new"
      }
    }
    return {
      ...result,
      threadId: record.threadId ?? input.threadId,
      deliveryState: record.state === "finished" ? "injected" : "queued"
    }
  }
  if (store.findReceipt(store.requestId(taskId, input.requestKey))) {
    if (!owner) throw new Error("原操作归属已变化")
    const { receipt } = store.begin(owner, taskId, input.requestKey, action, args)
    if (input.action === "stop") return {
      action: "stop", projectId, slug, outcome: "unverified", verifiedIdle: false, remainingActivity: "已处理过该请求，请重新查询"
    }
    return accepted(receipt)
  }
  if (input.action === "stop") {
    if (input.threadId) projectFeatureThread(host, projectId, slug, input.threadId)
    const receipt = owner && store.begin(owner, taskId, input.requestKey, action, args).receipt
    const result = stopFeatureTarget(host, projectId, slug, input.threadId, writable, {
      threadId: task.threadId, bindingId: task.mockSource?.bindingId
    }).then(value => {
      if (receipt) store.finish(receipt.id)
      return value
    }, error => {
      if (receipt) store.finish(receipt.id, error instanceof Error ? error.message : "停止失败")
      throw error
    })
    const requests = stops ?? new Map()
    requests.set(input.requestKey, { input: JSON.stringify(args), result })
    host.featureTurns.stops.set(taskId, requests)
    return result
  }

  const access = await catalog.featureAccess(projectId, slug)
  writable()
  if (!access.valid) throw new BotError("CONFLICT", access.message)
  if (action === "cancel_schedule") {
    if (!owner) throw new Error("未找到关联的特性卡")
    const { receipt } = store.begin(owner, taskId, input.requestKey, action, args)
    try {
      managedRunScheduler.cancel({ projectId, featureId: slug, scheduleId: input.scheduleId! })
      store.finish(receipt.id)
      return accepted(store.receipt(receipt.id))
    } catch (error) {
      store.finish(receipt.id, error instanceof Error ? error.message : "取消预约失败")
      throw error
    }
  }
  const detail = await readFeatureControl(host, projectId, slug, owner?.workId, true, true)
  writable()
  const selected = input.threadId ? detail.sessions.find(s => s.threadId === input.threadId) : undefined
  if (input.threadId && !selected) throw new Error("所选会话不属于此 Feature 或已被替换")
  if (!(selected ?? detail).availableActions.includes(input.action))
    throw new Error(launching ? detail.startBlockedReason ?? "请先取消已有预约，再重新预约"
      : hasDecision(detail.attentions) ? "请先处理人工待办" : "目标会话当前无法接收补充要求")
  const threadId = input.threadId ?? (input.action === "send" ? detail.sessions.find(s => s.managed)?.threadId : undefined)
  const expectedRunId = threadId && input.action === "send" ? getLocalThreadRunLease(threadId)?.runId : undefined
  if (input.action === "send" && !expectedRunId) throw new Error("目标轮次已结束，补充未发送")
  const managedRunId = input.action === "send" ? runningFeature(projectId, slug)?.runId : undefined
  if (input.action === "send" && (detail.management.status === "running") !== !!managedRunId) throw new Error("托管状态已变化，请重新查看")
  const incarnation = threadId ? projectFeatureThread(host, projectId, slug, threadId).incarnation : undefined
  const linked = work ?? await host.ensureFeatureWorkForDirectControl(projectId, slug, access.feature.title)
  writable()
  const result = await executeFeatureAction({
    host, work: linked, scope, taskId, task, catalog, authorize: writable,
    action, requestKey: input.requestKey, message: input.message, threadId, modelSelection: input.modelSelection,
    scheduledAt: input.scheduledAt,
    steerOnly: true, projectCommand: { args, expectedRunId, incarnation, managedRunId }
  })
  return accepted(result.operation)
}
