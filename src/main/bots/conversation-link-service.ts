import { isOrdinaryBotConversation } from "./ordinary-thread-policy"
import { resolveAgentModeFromMetadata } from "../../shared/agent-mode-metadata"
import { pendingNotificationScheduler } from "../agent/pending-notification-scheduler"
import { goalManager } from "../agent/goals/runtime"
import { withCheckpointer, hasPendingApprovalForRuntimeThread } from "../agent/runtime"
import { describeCheckpointForkability, getCheckpointThreadId } from "../../shared/checkpoint-forkability"
import { getCheckpointTailUserId } from "../../shared/checkpoint-transcript"
import type { CheckpointTuple } from "@langchain/langgraph-checkpoint"
import { createHash, randomUUID } from "node:crypto"
import { isAbsolute, join } from "node:path"
import { realpathSync } from "node:fs"
import { botDirectory } from "./paths"
import { getCmbCoworkAgentDataRoot } from "../app-data-root"
import { BotError } from "../../shared/bots/contracts"
import type { LinkBotWorkConversationInput } from "../../shared/bots/conversation"
import type { BotConversationToolSource, BotOrdinaryThreadRef } from "../../shared/bots/thread-history"
import type { LocalBotHost } from "./host"
import { localWorkConversationRef } from "./conversation-link-validation"
import { getThreadCore, getThreadTranscriptWatermark, getThreadValuesJson, updateThread } from "../db"
import { captureThreadIncarnation, matchesThreadIncarnation } from "../services/thread-incarnation"
import {
  requireThreadMutationLease,
  withThreadMutationLeaseLock
} from "../ipc/thread-run-mutation-lock"
import { workflowRunManager } from "../agent/workflow/run-manager"
import { claimLocalThreadRunLease, releaseLocalThreadRunLease } from "../agent/thread-run-lease"
import { isExternallyManagedThreadRunBusy } from "../services/thread-external-run-busy"
import { imRemoteGrantStore } from "../services/im/remote-grant-store"
import { validateWorkspaceDirectory } from "../services/workspace-validation"
import { verifyWorkConversationThread, verifyWorkThreadMetadata, verifyUnexposedWorkUnlinkThread } from "./conversation-link-authority"
import { nativeBotWorkAudience, nativeBotWorkSource, isLocalBotWork, type BotWorkItem } from "../../shared/bots/work"
import { assertBotNonTeamConversation } from "../../shared/bots/team-policy"
import { inheritBotWorkModelRouting } from "../../shared/bots/model-policy"
import { botHistoryHidesTitle, protectedBotHistoryTitle } from "./history-input-projection"

function metadataOf(raw: string | null): Record<string, unknown> {
  const value = JSON.parse(raw || "{}")
  if (!value || typeof value !== "object" || Array.isArray(value))
    throw new BotError("CONFLICT", "原会话设置不可读，请先修复。")
  return value
}
function assertOrdinary(metadata: Record<string, unknown>) {
  if (metadata.threadType || metadata.heartbeat || metadata.heartbeatSession)
    throw new BotError("CONFLICT", "专用运行会话不能关联普通任务。")
  if (!isOrdinaryBotConversation(metadata))
    throw new BotError("CONFLICT", "只能关联普通本机对话；项目、远程、群和渠道会话不受支持。")
  if (
    typeof metadata.workspacePath !== "string" ||
    !isAbsolute(metadata.workspacePath) ||
    !metadata.workspacePath.trim()
  )
    throw new BotError("INVALID_INPUT", "请先使用会话原有的目录入口选择工作目录，再关联任务。")
}

/** Use only when establishing a new binding, inside the thread mutation lock. */
function assertNewBindingAvailable(threadId: string, metadata: Record<string, unknown>) {
  if (resolveAgentModeFromMetadata(metadata) !== "normal") {
    assertBotNonTeamConversation(metadata)
    throw new BotError("CONFLICT", "只能关联普通本机会话。请在原工作台继续使用 Workflow。")
  }
  if (imRemoteGrantStore.getThreadGrant(threadId)?.state === "active")
    throw new BotError("CONFLICT", "此会话已接入招乎。请在原会话继续，或在招乎接入设置中撤销授权后再关联。")
}

async function validateBindingWorkspace(
  row: NonNullable<ReturnType<typeof getThreadCore>>,
  metadata: Record<string, unknown>,
  ordinary = false
) {
  const threadId = row.thread_id
  const incarnation = captureThreadIncarnation(row)
  assertNewBindingAvailable(threadId, metadata)
  if (ordinary) assertOrdinary(metadata)
  await validateWorkspaceDirectory(metadata.workspacePath)
  const latest = getThreadCore(threadId)
  if (!latest || !matchesThreadIncarnation(latest, incarnation))
    throw new BotError("CONFLICT", "原会话在检查期间已变化，关联已停止。")
  const currentMetadata = metadataOf(latest.metadata)
  if (currentMetadata.workspacePath !== metadata.workspacePath)
    throw new BotError("CONFLICT", "原会话目录在检查期间已变化，请重新关联。")
  assertNewBindingAvailable(threadId, currentMetadata)
  if (ordinary) assertOrdinary(currentMetadata)
  return { row: latest, metadata: currentMetadata }
}

function assertConversationTransitionIdle(threadId: string, metadata: Record<string, unknown>) {
  if (threadId === "heartbeat" || threadId.startsWith("heartbeat-"))
    throw new BotError("CONFLICT", "心跳专用会话不能关联普通任务。")
  if (goalManager.getActive(threadId))
    throw new BotError("CONFLICT", "请先暂停或完成当前 Goal，再关联任务。")
  if (isExternallyManagedThreadRunBusy(threadId, metadata))
    throw new BotError("CONFLICT", "请先停止或完成会话执行、审批和后台任务。")
}

function assertNoConversationApproval(threadId: string) {
  if (hasPendingApprovalForRuntimeThread(threadId))
    throw new BotError("CONFLICT", "请先处理原会话的审批或待用户输入。")
}

/** A refused model call leaves its sole graph error for diagnostics. Keep the
 * checkpoint intact and reconcile that physical turn with its terminal Bot receipt. */
function hasSettledModelRejection(host: LocalBotHost, row: NonNullable<ReturnType<typeof getThreadCore>>,
  tuple: CheckpointTuple): boolean {
  const sends = "pending_sends" in tuple.checkpoint ? tuple.checkpoint.pending_sends : undefined
  if (getCheckpointThreadId(tuple) !== row.thread_id || tuple.metadata?.source !== "loop" ||
      tuple.pendingWrites?.length !== 1 || tuple.pendingWrites[0][1] !== "__error__" ||
      (sends !== undefined && (!Array.isArray(sends) || sends.length))) return false
  const channels = tuple.checkpoint.channel_values
  const queues = channels.__pregel_tasks
  // The model_request trigger remains in the failed Pregel step. No other node
  // or pending send may share this boundary.
  if (channels["branch:to:model_request"] !== null ||
      (queues !== undefined && (!Array.isArray(queues) || queues.some(q => !Array.isArray(q) || q.length))) ||
      Object.keys(channels).some(k => k === "__start__" || k.startsWith("join:") ||
        (k.startsWith("branch:") && k !== "branch:to:model_request"))) return false
  const failure = tuple.pendingWrites[0][2]
  const requestId = getCheckpointTailUserId(tuple.checkpoint)
  const at = Date.parse(tuple.checkpoint.ts)
  return !!requestId && Number.isFinite(at) && !!failure && typeof failure === "object" &&
    "message" in failure && typeof failure.message === "string" && !!failure.message &&
    host.hasSettledAttachmentRejection(row, requestId, failure.message, at)
}

async function mutate<T>(
  host: LocalBotHost,
  threadId: string,
  operation: (
    row: NonNullable<ReturnType<typeof getThreadCore>>,
    metadata: Record<string, unknown>, checkpointId: string | null
  ) => Promise<T>,
  deletingWork?: { botId: string; workId: string }
): Promise<T> {
  const lease = requireThreadMutationLease(threadId, "原会话不存在。")
  return workflowRunManager.withThreadTransitionLease(threadId, () =>
    withThreadMutationLeaseLock(lease, async (row) => {
      const metadata = metadataOf(row.metadata)
      assertConversationTransitionIdle(threadId, metadata)
      const runId = `conversation-link:${randomUUID()}`
      const claim = claimLocalThreadRunLease({ threadId, owner: "bot", runId })
      if (!claim.acquired) throw new BotError("CONFLICT", "此会话正在执行，请稍后关联。")
      try {
        assertNoConversationApproval(threadId)
        const checkpointId = await withCheckpointer(threadId, async (saver) => {
          const tuple = await saver.getTuple({
            configurable: { thread_id: threadId, checkpoint_ns: "" }
          })
          if (!tuple) return null
          const status = describeCheckpointForkability(tuple, { allowLegacyLatestFallback: true })
          if (!status.isStableTurnBoundary &&
              !(status.unstableReason === "pending_writes" && hasSettledModelRejection(host, row, tuple)))
            throw new BotError(
              "CONFLICT",
              "原会话还有未结算的执行或审批，请先在原会话处理后再关联。"
            )
          return tuple?.checkpoint.id ?? null
        })
        await host.assertConversationLinkIdle(threadId, deletingWork)
        const latest = getThreadCore(threadId)
        if (!latest || !matchesThreadIncarnation(latest, lease.incarnation))
          throw new BotError("CONFLICT", "原会话在检查期间已变化，关联已停止。")
        return await operation(latest, metadataOf(latest.metadata), checkpointId)
      } finally {
        releaseLocalThreadRunLease(threadId, "bot", runId)
      }
    })
  )
}
export async function withBotContextTransition<T>(
  host: LocalBotHost,
  botId: string,
  threadId: string,
  apply: (watermark: string) => T,
  sharing = false
) {
  // A revoked, unused group may legitimately have no native row yet. Never recreate missing history.
  if (!getThreadCore(threadId) && host.threadContexts.uninitialized(botId, threadId)) {
    return workflowRunManager.withThreadTransitionLease(threadId, async () => {
      const runId = "bot-context:" + randomUUID()
      if (!claimLocalThreadRunLease({ threadId, owner: "bot", runId }).acquired)
        throw new BotError("CONFLICT", "此群会话正在初始化，请重试。")
      try {
        await host.assertConversationLinkIdle(threadId)
        if (getThreadCore(threadId) || !host.threadContexts.uninitialized(botId, threadId))
          throw new BotError("CONFLICT", "原群对话已变化，请重新确认。")
        return apply("uninitialized/" + threadId)
      } finally {
        releaseLocalThreadRunLease(threadId, "bot", runId)
      }
    })
  }
  return mutate(host, threadId, async (row, metadata, checkpointId) => {
    const childThreads = await host.checkContextChildren(botId, threadId)
    for (const childId of childThreads) {
      assertNoConversationApproval(childId)
      const child = getThreadCore(childId)
      if (child) assertConversationTransitionIdle(childId, metadataOf(child.metadata))
    }
    if (
      metadata.botId !== botId ||
      metadata.botHostId !== "local" ||
      metadata.botWorkId ||
      metadata.botGroupId ||
      metadata.scheduledTaskId ||
      metadata.heartbeat ||
      metadata.heartbeatSession
    )
      throw new BotError("CONFLICT", "原会话与此 Bot 身份不一致，请重新选择。")
    if (imRemoteGrantStore.getThreadGrant(threadId)?.state === "active")
      throw new BotError("CONFLICT", "会话已有其他招乎授权，请先处理原授权。")
    if (sharing) {
      const expected = botDirectory(
        join(getCmbCoworkAgentDataRoot(), "bots"),
        "workspaces",
        typeof metadata.botMockBindingId === "string" ? "mock-" + metadata.botMockBindingId : botId
      )
      if (
        typeof metadata.workspacePath !== "string" ||
        realpathSync(metadata.workspacePath) !== expected
      )
        throw new BotError("CONFLICT", "原工作目录不符合共享范围，请使用独立上下文。")
    }
    const personal = host.imGateway.personalBinding(botId, Date.now())
    const watermark = createHash("sha256")
      .update(
        JSON.stringify([
          captureThreadIncarnation(row),
          row.metadata,
          getThreadTranscriptWatermark(threadId),
          getThreadValuesJson(threadId),
          checkpointId,
          personal?.id,
          personal?.binding.version
        ])
      )
      .digest("hex")
    return apply(
      encodeURIComponent(JSON.stringify(captureThreadIncarnation(row))) + "/" + watermark
    )
  })
}
function bindMetadata(work: BotWorkItem, metadata: Record<string, unknown>) {
  const source = nativeBotWorkSource(work)
  const next: Record<string, unknown> = {
    ...metadata,
    botId: work.botId,
    botHostId: "local",
    botWorkId: work.id,
    botAudienceKey: nativeBotWorkAudience(work),
    ...(source?.transport === "im" ? { botMockTransport: "im" } : {}),
    botLocalConversation: true,
    botWorkOrigin: work.conversation!.origin
  }
  if (source?.transport === "im" && metadata.botMockTransport !== "im") {
    // Same verified legacy upgrade as prepareBotThread; ordinary-list entry skips that adapter.
    delete next.disableAgentsPrompt
    delete next.allowedSkills
    delete next.allowedExperts
  }
  return next
}

/** Check the existing admission facts before the renderer parks drafts. Only commit opens the checkpointer. */
export async function preflightExistingConversationLink(
  host: LocalBotHost,
  row: NonNullable<ReturnType<typeof getThreadCore>>,
  metadata: Record<string, unknown>,
  newBinding: boolean
): Promise<void> {
  assertConversationTransitionIdle(row.thread_id, metadata)
  assertNoConversationApproval(row.thread_id)
  await host.assertConversationLinkIdle(row.thread_id)
  const checked = await validateBindingWorkspace(row, metadata, newBinding)
  assertConversationTransitionIdle(row.thread_id, checked.metadata)
  assertNoConversationApproval(row.thread_id)
}

export async function linkExistingConversation(
  host: LocalBotHost,
  input: LinkBotWorkConversationInput,
  beforeCommit?: () => void,
  source?: BotConversationToolSource
) {
  const ref = localWorkConversationRef(input.conversation)
  return mutate(host, ref.threadId, async (row, metadata) => {
    if (!matchesThreadIncarnation(row, ref.incarnation))
      throw new BotError("CONFLICT", "原会话已变化，请重新确认。")
    beforeCommit?.()
    const previous = host.conversationLinks.forThread(ref.threadId)
    if (previous?.conversation && previous.conversation.state !== "preparing") {
      assertBotNonTeamConversation(metadata)
      const replay = host.conversationLinks.prepare(input, source)
      return finishBinding(host, replay, row, metadata)
    }
    const checked = await validateBindingWorkspace(row, metadata, !previous?.conversation)
    beforeCommit?.()
    const current = host.conversationLinks.forThread(ref.threadId)
    if (current?.id !== previous?.id || current?.conversation?.state !== previous?.conversation?.state)
      throw new BotError("CONFLICT", "原任务关联在检查期间已变化，请重新核对。")
    const work = host.conversationLinks.prepare(input, source,
      input.title.trim() === checked.row.title && botHistoryHidesTitle(ref.threadId, checked.row))
    return finishBinding(host, work, checked.row, checked.metadata)
  })
}

function finishBinding(
  host: LocalBotHost,
  work: BotWorkItem,
  row: NonNullable<ReturnType<typeof getThreadCore>>,
  metadata: Record<string, unknown>
) {
  host.assertWorkNotDeleting(work)
  const link = work.conversation!
  if (
    link.ref.kind !== "local_thread" ||
    !matchesThreadIncarnation(row, link.ref.incarnation) ||
    !["preparing", "bound"].includes(link.state)
  )
    throw new BotError("CONFLICT", "任务关联已变化，旧操作不会重新接管会话。")
  if (metadata.botLocalConversation === true) verifyWorkConversationThread(work, row, metadata)
  else if (link.origin === "existing") assertOrdinary(metadata)
  else verifyWorkThreadMetadata(work, metadata)
  const configuredModel = link.state !== "bound" ? host.getBot(work.botId).modelRef : null
  const boundMetadata = link.state === "bound"
    ? bindMetadata(work, metadata)
    : inheritBotWorkModelRouting(bindMetadata(work, metadata), configuredModel)
  verifyWorkConversationThread(work, row, boundMetadata)
  updateThread(row.thread_id, { metadata: JSON.stringify(boundMetadata) })
  const result = host.conversationLinks.bound(work.botId, work.id, link.ref)
  if (link.state !== "bound") host.conversationLinkChanged()
  return result
}
/** Opening either entrance completes only the durable identity handshake, never a model turn. */
export async function exposeWorkConversation(host: LocalBotHost, botId: string, workId: string) {
  const work = host.getWork(botId, workId)
  host.assertWorkNotDeleting(work)
  if (!isLocalBotWork(work))
    throw new BotError("CONFLICT", "模拟渠道任务不能在对话模式打开。")
  const row = getThreadCore(work.threadId)
  if (!row) throw new BotError("NOT_FOUND", "请先打开原任务会话；原消息不存在时不会创建替代历史。")
  if (work.conversation?.state === "detached") {
    // A historical result still points to this ordinary conversation. Navigation
    // must not bind it back to the old work, or accept a reused thread identity.
    if (
      work.conversation.ref.kind !== "local_thread" ||
      !matchesThreadIncarnation(row, work.conversation.ref.incarnation)
    )
      throw new BotError("CONFLICT", "原会话身份已变化，不能打开替代历史。")
    return work
  }
  if (work.conversation?.state === "bound") {
    const metadata = metadataOf(row.metadata)
    verifyWorkConversationThread(work, row, metadata)
    // Legacy bound work has no provenance for metadata.model. Keep its existing
    // selection/routing until the user explicitly chooses a new local policy.
    return work
  }
  if (work.conversation?.origin === "existing")
    return mutate(host, work.threadId, async (latest, metadata) => {
      const current = host.getWork(botId, workId)
      if (current.conversation?.state !== "preparing") return finishBinding(host, current, latest, metadata)
      const checked = await validateBindingWorkspace(latest, metadata)
      return finishBinding(host, host.getWork(botId, workId), checked.row, checked.metadata)
    })
  const lease = requireThreadMutationLease(work.threadId)
  return workflowRunManager.withThreadTransitionLease(work.threadId, () =>
    withThreadMutationLeaseLock(lease, async (latest) => {
      const current = host.getWork(botId, workId)
      host.assertWorkNotDeleting(current)
      const metadata = metadataOf(latest.metadata)
      verifyWorkThreadMetadata(work, metadata)
      if (current.conversation?.state === "bound") return finishBinding(host, current, latest, metadata)
      // This native work already owns its initialized thread. Exposing its
      // history must not require the original project to remain on disk.
      assertNewBindingAvailable(latest.thread_id, metadata)
      const prepared = host.conversationLinks.prepareCreated(botId, workId, {
        kind: "local_thread",
        threadId: latest.thread_id,
        incarnation: captureThreadIncarnation(latest)
      })
      return finishBinding(host, prepared, latest, metadata)
    })
  )
}
export async function unlinkWorkConversation(
  host: LocalBotHost,
  botId: string,
  workId: string,
  version: number,
  beforeCommit?: () => void,
  source?: BotConversationToolSource,
  unexposedRef?: BotOrdinaryThreadRef
) {
  return unlinkConversation(host, botId, workId, version, () => host.getWork(botId, workId), { beforeCommit, source, unexposedRef })
}
/** Only remove() can supply this reader. General IPC never bypasses the deleting fence. */
export async function unlinkDeletingWorkConversation(
  host: LocalBotHost,
  botId: string,
  workId: string,
  version: number
) {
  const work = await unlinkConversation(host, botId, workId, version, () =>
    host.getWorkForDeletion(botId, workId), { deletingBot: true }
  )
  // Metadata and the mutation/run leases have been released. Preserve pending
  // Team results and let the original scheduler consume them as ordinary work.
  pendingNotificationScheduler.requestCheck(work.threadId)
  return work
}
export function unlinkWorkForSingleDeletion(
  host: LocalBotHost,
  work: BotWorkItem,
  readWork: () => BotWorkItem,
  assertLive: () => void
) {
  return unlinkConversation(host, work.botId, work.id, work.version, readWork, {
    retainThreadClaim: true,
    beforeCommit: assertLive
  })
}
async function unlinkConversation(
  host: LocalBotHost,
  botId: string,
  workId: string,
  version: number,
  readWork: () => BotWorkItem,
  options: {
    deletingBot?: boolean
    retainThreadClaim?: boolean
    beforeCommit?: () => void
    source?: BotConversationToolSource
    unexposedRef?: BotOrdinaryThreadRef
  } = {}
) {
  const { deletingBot, retainThreadClaim, beforeCommit, source, unexposedRef } = options
  const work = readWork()
  if (work.source) throw new BotError("CONFLICT", "招乎任务保留原会话归属，不能解除为私人会话。")
  if (!retainThreadClaim && !deletingBot) host.assertWorkNotDeleting(work)
  if (work.conversation?.state === "detached" && !source) return work
  return mutate(host, work.threadId, async (row, metadata) => {
    const current = readWork()
    if (!retainThreadClaim && !deletingBot) host.assertWorkNotDeleting(current)
    const ref = current.conversation?.ref ?? unexposedRef
    if (
      ref?.kind !== "local_thread" || ref.threadId !== row.thread_id ||
      !matchesThreadIncarnation(row, ref.incarnation) ||
      (unexposedRef && !matchesThreadIncarnation(row, unexposedRef.incarnation))
    )
      throw new BotError("CONFLICT", "原会话身份已变化，解除操作不会修改新会话。")
    if (source && current.conversation?.state === "detached") {
      beforeCommit?.()
      if (host.conversationLinks.unlinkReceipt(current, version, source)) return current
      throw new BotError("CONFLICT", "原任务关联已解除，请核对原操作回执。")
    }
    if (unexposedRef && !current.conversation) verifyUnexposedWorkUnlinkThread(current, row, metadata)
    else if (metadata.botLocalConversation === true) verifyWorkConversationThread(current, row, metadata)
    else if (current.conversation?.state !== "detaching")
      throw new BotError("CONFLICT", "原关联身份已变化。")
    beforeCommit?.()
    host.conversationLinks.beginDetach(botId, workId, retainThreadClaim ? current.version : version, source, unexposedRef)
    const next = { ...metadata }
    // Preserve the exact title decision before the native task becomes an ordinary chat.
    // Later ordinary renames must not be compared with the now historical work title.
    if (current.conversation?.origin === "created" || !current.conversation)
      Object.assign(next, protectedBotHistoryTitle(botHistoryHidesTitle(row.thread_id, row) ? row.title : null))
    for (const key of [
      "botId",
      "botHostId",
      "botWorkId",
      "botAudienceKey",
      "botLocalConversation",
      "botWorkOrigin",
      "botWorkModelRoutingMode"
    ])
      delete next[key]
    updateThread(row.thread_id, { metadata: JSON.stringify(next) })
    const result = host.conversationLinks.detached(botId, workId, retainThreadClaim)
    host.conversationLinkChanged()
    return result
  }, deletingBot ? { botId, workId } : undefined)
}
export async function resolveWorkConversation(host: LocalBotHost, threadId: string) {
  let work = host.conversationLinks.forThread(threadId)
  if (!work) return null
  if (!isLocalBotWork(work)) throw new BotError("CONFLICT", "此任务不能在对话模式打开。")
  if (!work.conversation) work = await exposeWorkConversation(host, work.botId, work.id)
  if (work.conversation?.state === "detaching") {
    await unlinkWorkConversation(host, work.botId, work.id, work.version)
    return null
  }
  work = await exposeWorkConversation(host, work.botId, work.id)
  const row = getThreadCore(threadId)!
  const route = work.source ? host.imGateway.binding(work.source.bindingId) : null
  const imConversation = route?.binding.botId === work.botId && route.binding.kind === "group"
    ? {
        id: route.id,
        title: route.binding.peerLabel || "招乎群聊",
        state: route.binding.state === "active" ? "active" as const : "revoked" as const
      }
    : undefined
  return {
    bot: host.getBot(work.botId),
    work,
    workspacePath: String(metadataOf(row.metadata).workspacePath),
    ...(imConversation ? { imConversation } : {})
  }
}
