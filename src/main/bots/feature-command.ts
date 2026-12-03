import { BotError, botTaskAudience, isSpaceGroupRequest } from "../../shared/bots/contracts"
import { steerFeatureTurn } from "./feature-steering"
import { randomUUID } from "node:crypto"
import { withCurrentHarnessFeature } from "../harness-board/feature-catalog-lifecycle"
import { HARNESS_SOURCE } from "../../shared/harness-board-types"
import type { LocalBotHost } from "./host"
import { workFeatureOwnerId, type FeatureOperation } from "./feature-store"
import {
  desktopFeatureCatalog,
  imFeatureBindingService
} from "../services/im/feature-binding-service"

import {
  startManagedRun,
  stopManagedRun,
  withIdleManagedFeature
} from "../harness-board/auto-mode-controller"
import {
  prepareManagedAgentRun,
  startPreparedManagedAgentRun
} from "../harness-board/auto-mode-action-executor"
import { createThreadService } from "../services/thread-service"
import { splitBotInlineReasoning } from "../../shared/bots/inline-reasoning"
import { notifyRemoteThreadChanged } from "../agent/renderer-stream-mirror"
import {
  addFeatureSession,
  checkFeatureThread,
  readFeatureSnapshotFull,
  readPublicFeatureThread,
  featureDelivery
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
  const isGroup = isSpaceGroupRequest(task) || Boolean((task.mockSource && !task.mockSource.personal) || task.threadContext?.groupScopeId)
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
    const work = ownWork && ownWork.projectId === projectId && ownWork.featureSlug === slug
      ? ownWork : host.activeFeatureWork(projectId, slug)
    const owner = work && work.botId === scope.botId && work.audienceKey === scope.audience
      ? store.owner(workFeatureOwnerId(work.id), scope) : undefined
    const detail = await readDetail(projectId, slug, owner?.workId)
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

  if (!task.workId || !task.spaceId)
    throw new BotError("CONFLICT", "请通过关联该特性的看板任务子会话执行 Feature 操控")
  const work = host.workFeatureOwner(task.workId)
  if (!work || work.projectId !== input.projectId || work.featureSlug !== input.slug)
    throw new BotError("CONFLICT", "当前任务仅可操控已绑定的 Feature，不可越权操作其他特性")
  const checkProject = () => host.assertProjectWritable(scope, input.projectId)
  checkProject()
  const ownerId = workFeatureOwnerId(work.id)
  const stopping = input.action === "stop" || input.action === "interrupt"
  const checkDispatch = () => {
    const live = host.workFeatureOwner(work.id)
    if (!stopping && (!live || live.boardStatus === "done" || live.boardStatus === "cancelled" || live.dispatchStopped))
      throw new BotError("CONFLICT", "任务已结束或暂停派发，请先继续任务")
  }
  let workspace = ""
  const owner = stopping ? store.owner(ownerId, scope) : await withCurrentHarnessFeature(
    input.projectId,
    input.slug,
    () => catalog.validateFeature(input.projectId, input.slug),
    (feature) => {
      authorize()
      checkProject()
      if (!feature.valid) throw new Error(feature.message)
      workspace = feature.workspacePath
      return { ...store.owner(ownerId, scope), projectName: feature.project.name, title: feature.feature.title }
    }
  )
  const readOwnerDetail = () => readDetail(owner.projectId, owner.slug, owner.workId)
  const selected = input.threadId ? checkFeatureThread(host, owner, input.threadId) : undefined
  const verifySelected = () => {
    checkProject()
    checkDispatch()
    store.owner(owner.id, scope)
    if (
      input.threadId &&
      checkFeatureThread(host, owner, input.threadId).incarnation !== selected?.incarnation
    )
      throw new Error("原项目会话已被替换")
  }
  const { fresh, receipt } = store.begin(owner, taskId, input.requestKey, input.action, [
    input.threadId ?? null,
    input.message ?? null,
    input.runId ?? null
  ])
  if (!fresh) {
    if (receipt.error) throw new Error(receipt.error)
    return { operation: receipt, feature: await readOwnerDetail() }
  }
  const { projectId, slug: featureId } = owner
  try {
    verifySelected()
    if (input.action === "manage") {
      const run = await startManagedRun(
        {
          projectId,
          featureId,
          workspacePath: workspace,
          initialUserMessage: input.message,
          existingThreadId: input.threadId,
          delivery: featureDelivery()
        },
        {
          operationId: receipt.id,
          authorize: () => {
            authorize()
            verifySelected()
          },
          created: (run) => {
            if (input.threadId) addFeatureSession(host, owner, input.threadId)
            store.active(receipt.id, undefined, run.runId)
          }
        }
      )
      if (run.status === "failed" || run.status === "corrupt")
        throw new Error(run.failureReason || "托管启动失败")
    } else if (input.action === "stop") {
      if (!input.runId || store.latestRun(owner.id) !== input.runId)
        throw new Error("请指定本对话跟进的托管运行")
      if (!(await stopManagedRun({ projectId, featureId, runId: input.runId })))
        throw new Error("该次托管已结束")
      store.finish(receipt.id)
    } else if (input.action === "interrupt") {
      if (!input.threadId || !host.featureTurns.interrupt(owner.id, input.threadId))
        throw new Error("所选会话没有由此对话交办的执行轮次")
      store.finish(receipt.id)
    } else {
      const message = input.message?.trim()
      if (!message) throw new Error("请提供要交给项目会话的内容")
      if (input.action === "continue" && !input.threadId) throw new Error("请选择要继续的项目会话")
      if (input.action === "continue" && input.threadId && await steerFeatureTurn({
        host, owner, threadId: input.threadId, operationId: receipt.id, message, bindingId: task.mockSource?.bindingId, verify: verifySelected
      })) {
        host.featureChanged(owner)
        return { operation: store.receipt(receipt.id), accepted: "current_run", feature: await readOwnerDetail() }
      }
      await withIdleManagedFeature(projectId, featureId, async () => {
        authorize()
        verifySelected()
        const delivery = featureDelivery()
        let threadId = input.threadId
        if (input.action === "session") {
          if (threadId) throw new Error("新建会话无需指定已有会话")
          const thread = await createThreadService({
            harnessFeature: { projectId, slug: featureId, source: HARNESS_SOURCE },
            botFeatureFollowId: owner.id,
            title: message.split("\n")[0].slice(0, 80)
          })
          threadId = thread.thread_id
          addFeatureSession(host, owner, threadId)
          notifyRemoteThreadChanged()
        }
        if (!threadId) throw new Error("请选择项目会话")
        authorize()
        verifySelected()
        const prepared = prepareManagedAgentRun(
          threadId,
          { modelMessage: message, displayMessage: message, userMessageId: randomUUID() },
          delivery
        )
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
