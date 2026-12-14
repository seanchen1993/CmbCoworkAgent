import { randomUUID } from "node:crypto"
import { BotError, botTaskAudience, isSpaceGroupRequest, type BotTask } from "../../shared/bots/contracts"
import {
  DEFAULT_FEATURE_GOAL,
  type BotBoardControlFeatureInput,
  type BotBoardStartWorkInput,
  type BotBoardWorkItem
} from "../../shared/bots/work"
import type { ManagedRunModelSelection } from "../../shared/managed-run-model"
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
  stopManagedRun,
  withIdleManagedFeature
} from "../harness-board/auto-mode-controller"
import { managedRunStore } from "../harness-board/managed-run-store"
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
import { splitBotInlineReasoning } from "../../shared/bots/inline-reasoning"
import { notifyRemoteThreadChanged } from "../agent/renderer-stream-mirror"
import { prepareBotFeatureSessionMessage } from "./feature-skill"
import {
  addFeatureSession,
  boardFeatureTaskId,
  checkFeatureThread,
  featureDelivery,
  listAccessibleFeatureThreads,
  readFeatureSnapshotFull,
  readPublicFeatureThread,
  refreshFeatureStage
} from "./feature-service"

export type FeatureCommand =
  | { action: "list"; projectId?: string; query?: string; offset?: number }
  | { action: "read"; projectId: string; slug: string; threadId?: string }
  | {
      action: FeatureOperation
      projectId: string
      slug: string
      requestKey: string
      message?: string
      threadId?: string
      runId?: string
      modelSelection?: ManagedRunModelSelection
    }

function findRunningManagedRun(projectId: string, featureId: string) {
  const active = managedRunStore.findRunningRun?.(projectId, featureId)
  return active?.snapshot?.status === "running" ? active.snapshot : null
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

async function executeFeatureAction(params: {
  host: LocalBotHost
  work: BotBoardWorkItem
  scope: FeatureScope
  taskId: string
  task?: BotTask
  catalog: typeof desktopFeatureCatalog | typeof imFeatureBindingService
  authorize: () => void
  action: FeatureOperation
  requestKey: string
  message?: string
  threadId?: string
  runId?: string
  modelSelection?: ManagedRunModelSelection
  steerOnly?: boolean
  readOwnerDetail?: () => Promise<unknown>
}) {
  const { host, work, scope, taskId, task, catalog, authorize } = params
  const store = host.featureStore
  const projectId = work.projectId!
  const slug = work.featureSlug!
  const goal = work.goal?.trim()
  const followupGoal = goal && goal !== DEFAULT_FEATURE_GOAL ? goal : undefined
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
        () => catalog.validateFeature(projectId, slug),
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
  const readOwnerDetail =
    params.readOwnerDetail ?? (() => readFeatureSnapshotFull(host, owner.projectId, owner.slug, owner.workId))
  const selected = params.threadId ? checkFeatureThread(host, owner, params.threadId) : undefined
  const verifySelected = () => {
    checkProject()
    checkDispatch()
    store.owner(owner.id, scope)
    if (
      params.threadId &&
      checkFeatureThread(host, owner, params.threadId).incarnation !== selected?.incarnation
    )
      throw new Error("原项目会话已被替换")
  }
  const { fresh, receipt } = store.begin(owner, taskId, params.requestKey, params.action, [
    params.threadId ?? null,
    params.message ?? null,
    params.runId ?? null,
    params.modelSelection ?? null
  ])
  if (!fresh) {
    if (receipt.error) throw new Error(receipt.error)
    return { operation: receipt, feature: await readOwnerDetail() }
  }
  const featureId = owner.slug
  try {
    verifySelected()
    if (params.action === "manage") {
      const run = await startManagedRun(
        {
          projectId,
          featureId,
          workspacePath: workspace,
          modelSelection: params.modelSelection ?? "default",
          initialUserMessage: followupGoal
            ? [params.message, "跟进要求：" + followupGoal].filter(Boolean).join("\n\n")
            : params.message,
          existingThreadId: params.threadId,
          delivery: featureDelivery()
        },
        {
          operationId: receipt.id,
          authorize: () => {
            authorize()
            verifySelected()
          },
          created: (createdRun) => {
            if (params.threadId) addFeatureSession(host, owner, params.threadId)
            store.active(receipt.id, undefined, createdRun.runId)
          }
        }
      )
      if (run.status === "failed" || run.status === "corrupt")
        throw new Error(run.failureReason || "托管启动失败")
    } else if (params.action === "stop") {
      const runningRunId = findRunningManagedRun(projectId, featureId)?.runId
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
        const runningRun = findRunningManagedRun(projectId, featureId)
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
          verify: verifySelected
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

export function assertBoardFeatureCommentAllowed(
  work: Pick<BotBoardWorkItem, "projectId" | "featureSlug">,
  targetThreadId?: string
): void {
  if (!work.projectId || !work.featureSlug) return
  const runningRun = findRunningManagedRun(work.projectId, work.featureSlug)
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
  const runningRun = findRunningManagedRun(projectId, slug)
  const runningSession =
    runningRun !== null ||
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
    action: featureStart.mode,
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
  const runningRun = findRunningManagedRun(projectId, slug)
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
    action: input.action,
    requestKey: input.operationId,
    modelSelection: input.action === "manage" ? (input.modelSelection ?? "default") : undefined,
    threadId: input.threadId,
    message: input.message
  })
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
  const isGroup =
    isSpaceGroupRequest(task) ||
    Boolean((task.mockSource && !task.mockSource.personal) || task.threadContext?.groupScopeId)
  const catalog = task.mockSource || isGroup ? imFeatureBindingService : desktopFeatureCatalog
  const readDetail = async (projectId: string, slug: string, workId?: string) => {
    const detail = await readFeatureSnapshotFull(host, projectId, slug, workId)
    authorize()
    host.assertProjectReadable(scope, projectId)
    if (!isGroup) return detail
    return {
      ...detail,
      attentions: detail.attentions.map(({ kind, label }) => ({ kind, label })),
      managedRun: detail.managedRun && { runId: detail.managedRun.runId, status: detail.managedRun.status },
      sessions: detail.sessions.map(({ threadId, phase, nodeId }) => ({ threadId, phase, nodeId }))
    }
  }
  if (input.action === "list") {
    const projectId = input.projectId ?? (task.spaceId ? host.projectChoices(scope)?.[0] : undefined)
    if (!projectId) throw new BotError("INVALID_INPUT", "请指定项目")
    host.assertProjectReadable(scope, projectId)
    const features = await catalog.listRemoteFeatures(projectId)
    authorize()
    host.assertProjectReadable(scope, projectId)
    const active = host.activeFeatureWorkMap(projectId)
    const items = features.map(({ slug, title }) => ({ projectId, slug, title, activeWorkId: active.get(slug) ?? null }))
    const query = input.query?.trim().toLowerCase()
    const filtered = query
      ? items.filter((item) => (item.title + " " + item.slug).toLowerCase().includes(query))
      : items
    const offset = input.offset ?? 0
    return {
      items: filtered.slice(offset, offset + 30),
      nextOffset: offset + 30 < filtered.length ? offset + 30 : undefined
    }
  }
  if (input.action === "read") {
    const { projectId, slug } = input
    host.assertProjectReadable(scope, projectId)
    if (catalog === imFeatureBindingService) {
      const access = await catalog.featureAccess(projectId, slug)
      authorize()
      if (!access.valid) throw new BotError("CONFLICT", access.message)
    }
    if (isGroup && input.threadId)
      throw new BotError("CONFLICT", "群聊场景仅支持查看特性阶段与进展摘要，不可读取桌面会话正文")
    const ownWork = task.workId && host.workFeatureOwner(task.workId)
    const work =
      ownWork && ownWork.projectId === projectId && ownWork.featureSlug === slug
        ? ownWork
        : host.featureWork(projectId, slug)
    const owner =
      work && work.boardStatus !== "cancelled" && work.botId === scope.botId && work.audienceKey === scope.audience
        ? store.owner(workFeatureOwnerId(work.id), scope)
        : undefined
    const detail = {
      ...await readDetail(projectId, slug, owner?.workId),
      ...(owner && !isGroup ? { goal: work?.goal } : {})
    }
    if (!input.threadId) return detail
    const { getThreadMessagesPage } = await import("../db")
    authorize()
    host.assertProjectReadable(scope, projectId)
    if (owner) checkFeatureThread(host, owner, input.threadId)
    else readPublicFeatureThread(host, projectId, slug, input.threadId)
    const { messages } = getThreadMessagesPage(input.threadId, { limit: 20, byteBudget: 24000 })
    const history = messages.flatMap((m) => {
      if (m.role !== "user" && m.role !== "assistant") return []
      const text =
        typeof m.content === "string"
          ? m.content
          : m.content
              .filter((b) => b.type === "text")
              .map((b) => b.text)
              .join("\n")
      const visible = m.role === "assistant" ? splitBotInlineReasoning(text).body.trim() : text
      return visible ? [{ role: m.role, text: visible.slice(0, 2000) }] : []
    })
    return { ...detail, history }
  }

  if (!task.spaceId)
    throw new BotError("CONFLICT", "请在对应项目的主对话或任务看板中执行 Feature 操控")
  const stopping = input.action === "stop" || input.action === "interrupt"
  let work: BotBoardWorkItem | undefined
  if (task.workId) {
    work = host.workFeatureOwner(task.workId)
    if (!work || work.projectId !== input.projectId || work.featureSlug !== input.slug)
      throw new BotError("CONFLICT", "当前任务仅可操控已绑定的 Feature，不可越权操作其他特性")
    host.assertProjectWritable(scope, input.projectId)
  } else {
    host.assertProjectWritable(scope, input.projectId)
    let featureTitle = input.slug
    if (!stopping) {
      const access = await catalog.featureAccess(input.projectId, input.slug)
      authorize()
      host.assertProjectWritable(scope, input.projectId)
      if (!access.valid) throw new BotError("CONFLICT", access.message)
      featureTitle = access.feature?.title ?? input.slug
    }
    work = await host.ensureFeatureWorkForDirectControl(input.projectId, input.slug, featureTitle)
    authorize()
  }

  return executeFeatureAction({
    host,
    work,
    scope,
    taskId,
    task,
    catalog,
    authorize,
    action: input.action,
    requestKey: input.requestKey,
    message: input.message,
    threadId: input.threadId,
    runId: input.runId,
    modelSelection: input.modelSelection,
    readOwnerDetail: () => readDetail(input.projectId, input.slug, work!.id)
  })
}
