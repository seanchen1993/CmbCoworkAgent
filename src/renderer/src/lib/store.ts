import type { BotMarketItem } from "../../../shared/bots/templates"
import { compareCursors, isSidebarChat, SIDEBAR_EXACT_FIELDS, type SidebarCursor } from "../../../shared/chat-sidebar"
import { matchesPin, sidebarIdentity } from "./chat-sidebar-directory"
import { invalidateSidebarRow } from "./chat-sidebar-events"
import { forgetChatVisit, recordChatVisit } from "./chat-visits"
import type { SidebarGuard } from "../../../shared/chat-sidebar"
import type { ChatProject, ChatProjectChange } from "../../../shared/chat-project"
import {
  compatibleWorkerProviderIdentity,
  createWorkerSignatureMatches,
  parseWorkerTurnScopedId,
  resolveWorkerSnapshotContent,
  sameWorkerRoleAndToolCall
} from "./worker-message-content"
import {
  applyWorkerToolCallSnapshot,
  mergeWorkerProviderWireIds,
  mergeWorkerToolCallSnapshot,
  restoreSnapshotAliasCallsWithResults
} from "./snapshot-message-aliases"
import { cancelThreadSearchNavigation, isOwnedThreadSearchTransition, useThreadSearch } from "./thread-search-navigation"
import { THREAD_LIST_PRIORITY_KEYS } from "../../../shared/thread-directory-metadata"
import { THREAD_INCARNATION_METADATA_KEY, matchesThreadIncarnationSnapshot, type ThreadIncarnationSnapshot } from "../../../shared/thread-incarnation"
import { create } from "zustand"
import { readPreferredMode } from "./preferred-mode"
import type { EvolutionCandidate } from "@/api/evolution"
// Relative, not "@/": store.ts is loaded by tsx-run specs (via electron-transport)
// where the "@/" alias isn't resolvable, and this is a runtime (non-type) import.
import { clearVisualEditAnnotationsForThread } from "../components/visual-edit/visual-edit-store"
import type {
  Thread,
  ModelConfig,
  Provider,
  Message,
  ToolCall,
  ForkableCheckpoint,
  ThreadForkParams
} from "@/types"
import type { BrowserCdpConfig } from "../../../shared/browser-types"
import { findFirstChatThread, isRegularChatThread } from "./thread-classification"
import {
  appendThreadDirectoryPages,
  indexThreadDirectory,
  mergeThreadDirectoryFirstPage
} from "./thread-directory-pagination"
import { queueStorageKey } from "./queued-message-content"
import { clearBotWorkDrafts, botThreadDraftKey, clearOrdinaryImageDrafts } from "./bot-draft-storage"
import { clearBotEditorLayout } from "./bot-editor-layout"
import { LOCAL_BOT_HOST_ID } from "../../../shared/bots/contracts"
import type { BotConversationDeletionOutcome } from "../../../shared/bots/conversation"
import {
  buildAvailableProviderOccurrenceId,
  getMessageProviderOccurrence,
  getMessageProviderSourceId,
  MESSAGE_SAME_ROLE_DUPLICATE_MARKER,
  normalizeAppendedMessageIds,
  normalizeCompleteMessageIds,
  normalizeMessageRoleCollisionIds
} from "../../../shared/message-role-collision"
import { revalidateModelCatalog } from "./model-catalog-cache"
import type { ThreadDeleteOptions, ThreadMetadataPatch } from "../../../main/types"
import { getChatScrollSessionStore } from "@/components/chat/chat-scroll-session-store"
import { clearThreadPreview } from "@/components/panels/thread-preview-memory"
import { clearLegacyEditReplacements, invalidateOpenResourcePreviewIntent, type OpenResourcePreviewDetail } from "./resource-preview-events"
import { clearChatThreadProjectionRuntime } from "./chat-thread-projection-cache"
import { runBestEffortCommittedDeletionCleanups } from "./thread-group-deletion"
import { DEFAULT_STARTUP_VIEW, type StartupView } from "../../../shared/startup-view"
import { useChatSourceNavigation } from "./chat-source-navigation"
import { isBtwThreadId } from "../../../shared/btw-chat"
import type { WorkflowAgentView, WorkflowRunView } from "./workflow-run-view"
import { workflowResultIsString } from "../../../shared/workflow-card"
import { isCompactToolDisplayEnabled } from "./compact-tool-preference"
import type { OrdinaryPreviewSession } from "../components/panels/RightPanel"
import { compactWorkspaceRequestPath } from "./resource-preview-paths"
import type { MarketPanelTab } from "../../../shared/market-navigation"

const MAX_WORKER_FOCUS_MESSAGES = 2_000
const MAX_WORKER_SIGNATURE_CHARS = 512
const rendererDeletingThreadIds = new Set<string>()
const rendererRetiredThreadIds = new Set<string>()

/** Prevent delayed renderer work from touching a Thread once deletion starts. */
export function isThreadDeletionPending(threadId: string): boolean {
  return rendererDeletingThreadIds.has(threadId) || isThreadRetired(threadId)
}

/** A successful backend delete permanently retires this renderer incarnation. */
export function isThreadRetired(threadId: string): boolean {
  if (isBtwThreadId(threadId)) return !useAppStore.getState().sideThreads.has(threadId)
  return rendererRetiredThreadIds.has(threadId)
}

/** The native thread and the Bot work acknowledge deletion separately. */
export function applyCommittedBotWorkDeletion(work: NonNullable<BotConversationDeletionOutcome["deletedWork"]>): void {
  runBestEffortCommittedDeletionCleanups([
    {
      label: "Failed to remove deleted Bot work draft",
      run: () => clearBotWorkDrafts(LOCAL_BOT_HOST_ID, work.botId, work.workId)
    }
  ])
}

/** Release renderer resources when an execution surface has been retired. */
export function retireRendererThread(threadId: string, deferDirectoryUpdate = false): void {
  rendererDeletingThreadIds.delete(threadId)
  if (!isBtwThreadId(threadId)) rendererRetiredThreadIds.add(threadId)
  // The durable queue, projection, scroll and preview caches outlive the database row.
  runBestEffortCommittedDeletionCleanups([
    {
      label: "Failed to remove deleted thread queue",
      run: () => window.localStorage.removeItem(queueStorageKey(threadId))
    },
    {
      label: "Failed to remove deleted Bot editor layout",
      run: () => clearBotEditorLayout("private:" + threadId)
    },
    {
      label: "Failed to remove deleted thread draft",
      run: () => {
        window.localStorage.removeItem(botThreadDraftKey(threadId))
        clearOrdinaryImageDrafts(threadId)
      }
    },
    {
      label: "Failed to clear deleted thread projection",
      run: () => clearChatThreadProjectionRuntime(threadId)
    },
    {
      label: "Failed to clear deleted thread scroll state",
      run: () => getChatScrollSessionStore(threadId).delete(threadId)
    },
    {
      label: "Failed to clear deleted thread preview state",
      run: () => {
        invalidateOpenResourcePreviewIntent(threadId)
        clearLegacyEditReplacements(threadId)
        clearThreadPreview(threadId)
      }
    },
    {
      label: "Failed to clear deleted thread skill generation",
      run: () => useAppStore.getState().setSkillGenerationPhase(null, undefined, threadId)
    },
    {
      label: "Failed to clear deleted thread visual edit annotations",
      run: () => clearVisualEditAnnotationsForThread(threadId)
    },
    ...(deferDirectoryUpdate
      ? []
      : [
          {
            label: "Failed to finalize deleted thread directory state",
            run: () => useAppStore.getState().finalizeThreadDeletions([threadId])
          }
        ])
  ])
}

/** Apply the renderer side of an acknowledged native thread deletion. */
export function applyCommittedThreadDeletion(
  threadId: string,
  deferDirectoryUpdate = false,
  deletedSideThreadIds: readonly string[] = []
): void {
  // Advance the epoch again at commit so a stale page cannot resurrect the row.
  if (!isBtwThreadId(threadId)) markThreadDirectoryMutation(threadId)
  invalidateSidebarRow(threadId, true)
  forgetChatVisit(threadId)
  const retiredChildren = new Set(deletedSideThreadIds)
  for (const child of useAppStore.getState().sideThreads.values()) {
    if (child.metadata?.btwParentId === threadId) retiredChildren.add(child.thread_id)
  }
  for (const id of retiredChildren) retireRendererThread(id)
  retireRendererThread(threadId, deferDirectoryUpdate)
}
const THREAD_DIRECTORY_PAGE_LIMIT = 128
const THREAD_DIRECTORY_PAGE_BYTE_BUDGET = 512 * 1024
const THREAD_DIRECTORY_LOAD_MORE_PAGE_BATCH = 4
let threadDirectoryLoadGeneration = 0
let threadDirectoryBootstrapSelection: { isCurrent?: () => boolean } | null = null
let threadDirectoryLatestLoadPromise: Promise<boolean> | null = null
let threadDirectoryCursor: { beforeUpdatedAt: number; beforeThreadId: string } | null = null
let threadDirectoryLoadMorePromise: Promise<void> | null = null
let threadDirectoryMutationEpoch = 0
const threadDirectoryMutationEpochById = new Map<string, number>()
let indexedThreadDirectorySnapshot: readonly Thread[] | null = null
let threadDirectoryIndexById = new Map<string, number>()

function adoptThreadDirectorySnapshot(threads: readonly Thread[]): Thread[] {
  indexedThreadDirectorySnapshot = threads
  threadDirectoryIndexById = indexThreadDirectory(threads)
  return threads as Thread[]
}

function getThreadDirectoryIndex(threads: readonly Thread[]): ReadonlyMap<string, number> {
  if (indexedThreadDirectorySnapshot !== threads) adoptThreadDirectorySnapshot(threads)
  return threadDirectoryIndexById
}

function markThreadDirectoryMutation(threadId: string): void {
  invalidateSidebarRow(threadId)
  threadDirectoryMutationEpoch += 1
  threadDirectoryMutationEpochById.set(threadId, threadDirectoryMutationEpoch)
}

function forgetAcknowledgedThreadDirectoryMutations(requestEpoch: number): void {
  for (const [threadId, epoch] of threadDirectoryMutationEpochById) {
    if (epoch <= requestEpoch) threadDirectoryMutationEpochById.delete(threadId)
  }
}

async function waitForAppliedThreadDirectoryLoad(initialLoad: Promise<boolean>): Promise<void> {
  let pendingLoad = initialLoad
  for (;;) {
    try {
      const applied = await pendingLoad
      if (applied) return
    } catch (error) {
      const latestLoad = threadDirectoryLatestLoadPromise
      if (!latestLoad || latestLoad === pendingLoad) throw error
      pendingLoad = latestLoad
      continue
    }

    const latestLoad = threadDirectoryLatestLoadPromise
    if (!latestLoad || latestLoad === pendingLoad) return
    pendingLoad = latestLoad
  }
}

export const DEFAULT_BROWSER_CDP_CONFIG: BrowserCdpConfig = {
  enabled: false,
  profileImportEnabled: false
}

function contentTextLength(content: Message["content"] | undefined): number {
  if (typeof content === "string") return content.length
  if (!Array.isArray(content)) return 0

  return content.reduce((total, block) => {
    if (typeof block.text === "string") return total + block.text.length
    if (typeof block.content === "string") return total + block.content.length
    return total
  }, 0)
}

function stableStringify(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(stableStringify).join(",")}]`
  if (value && typeof value === "object") {
    const record = value as Record<string, unknown>
    return `{${Object.keys(record)
      .sort()
      .map((key) => `${JSON.stringify(key)}:${stableStringify(record[key])}`)
      .join(",")}}`
  }
  return JSON.stringify(value)
}

function boundedTextSignature(value: string): string {
  if (value.length <= MAX_WORKER_SIGNATURE_CHARS * 2) return value
  return [
    value.length,
    value.slice(0, MAX_WORKER_SIGNATURE_CHARS),
    value.slice(-MAX_WORKER_SIGNATURE_CHARS)
  ].join("\u001e")
}

function contentSignatureKey(content: Message["content"] | undefined): string {
  if (typeof content === "string") return boundedTextSignature(content)
  if (!Array.isArray(content)) return ""

  const text = content
    .map((block) => {
      if (typeof block.text === "string") return block.text
      if (typeof block.content === "string") return block.content
      return block.type ?? ""
    })
    .join("\n")
  return boundedTextSignature(text)
}

function toolCallsSignatureKey(toolCalls: Message["tool_calls"] | undefined): string {
  if (!toolCalls?.length) return ""
  return boundedTextSignature(
    toolCalls
      .map((toolCall, index) =>
        [
          toolCall.id ?? index,
          toolCall.name ?? "",
          toolCall.args ? boundedTextSignature(stableStringify(toolCall.args)) : ""
        ].join(":")
      )
      .join("|")
  )
}

function workerFocusMessageSignature(message: Message): string | undefined {
  const contentKey = contentSignatureKey(message.content)
  if (message.role === "assistant") {
    const toolCallKey = toolCallsSignatureKey(message.tool_calls)
    if (!contentKey && !toolCallKey) return undefined
    return ["assistant", contentKey, toolCallKey].join("\u001f")
  }
  if (message.role === "tool" && message.tool_call_id) {
    return ["tool", message.tool_call_id, message.name ?? "", contentKey].join("\u001f")
  }
  return undefined
}

function isWorkerSnapshotMessageId(id: string): boolean {
  const scopeIndex = id.lastIndexOf("::")
  const unscopedId = scopeIndex >= 0 ? id.slice(scopeIndex + 2) : id
  return unscopedId.startsWith("worker-snapshot-")
}

function workerTransportSourceId(message: Message): string {
  const scoped = parseWorkerTurnScopedId(message.id)
  return getMessageProviderSourceId({
    ...message,
    id: scoped?.rawId ?? message.id,
    provider_source_id: message.provider_source_id
      ? (parseWorkerTurnScopedId(message.provider_source_id)?.rawId ?? message.provider_source_id)
      : undefined
  })
}

function workerTransportRenderId(message: Message): string {
  return parseWorkerTurnScopedId(message.id)?.rawId ?? message.id
}

function isWorkerProvisionalRenderId(message: Message): boolean {
  const renderId = workerTransportRenderId(message)
  return renderId.startsWith("worker-live-") || renderId.startsWith("worker-snapshot-")
}

function isWorkerProvisionalSourceId(sourceId: string | undefined): boolean {
  if (!sourceId) return false
  const renderId = parseWorkerTurnScopedId(sourceId)?.rawId ?? sourceId
  return renderId.startsWith("worker-live-") || renderId.startsWith("worker-snapshot-")
}

export function enrichWorkerProviderIdentities(
  existingMessages: readonly Message[],
  incomingMessages: readonly Message[]
): Message[] {
  const incomingById = new Map<string, Message[]>()
  for (const incoming of incomingMessages) {
    if (!incoming.provider_source_id?.trim()) continue
    const matches = incomingById.get(incoming.id) ?? []
    matches.push(incoming)
    incomingById.set(incoming.id, matches)
  }
  if (incomingById.size === 0) return [...existingMessages]
  const turnKeys = workerTurnKeys(existingMessages)
  const declaredOccurrences = new Set<string>()
  existingMessages.forEach((existing, index) => {
    if (existing.worker_provider_identity) {
      declaredOccurrences.add(workerOccurrenceKey(existing, turnKeys[index]))
    }
  })
  return existingMessages.map((existing, index) => {
    if (existing.worker_provider_identity) return existing
    const existingProviderSourceId = existing.provider_source_id?.trim()
    const provisionalIdentity =
      isWorkerProvisionalRenderId(existing) &&
      (!existingProviderSourceId || isWorkerProvisionalSourceId(existingProviderSourceId))
    // An exact untagged live ID can be upgraded when the provider starts
    // sending metadata for the same occurrence. Other raw aliases still need
    // explicit provider evidence on both sides.
    const matches = (incomingById.get(existing.id) ?? []).filter(
      (incoming) =>
        sameWorkerRoleAndToolCall(existing, incoming) &&
        (!incoming.worker_provider_identity ||
          !declaredOccurrences.has(workerOccurrenceKey(incoming, turnKeys[index]))) &&
        (provisionalIdentity ||
          (incoming.worker_provider_identity &&
            getMessageProviderOccurrence(incoming) ===
              (getMessageProviderOccurrence(existing) ?? 1)))
    )
    const providerSourceIds = new Set(
      matches.map((message) => message.provider_source_id?.trim()).filter(Boolean)
    )
    if (providerSourceIds.size !== 1) return existing
    const providerSourceId = [...providerSourceIds][0]
    const providerOccurrence = matches
      .map((message) => getMessageProviderOccurrence(message))
      .find((occurrence) => occurrence !== undefined)
    const declared = matches.find((message) => message.worker_provider_identity)
    if (declared) declaredOccurrences.add(workerOccurrenceKey(declared, turnKeys[index]))
    return {
      ...existing,
      provider_source_id: providerSourceId,
      ...(providerOccurrence !== undefined ? { provider_occurrence: providerOccurrence } : {}),
      ...(declared && { worker_provider_identity: true })
    }
  })
}

function workerTransportIdentityKey(message: Message, turnKey: string): string {
  return [turnKey, message.role, workerTransportSourceId(message), message.tool_call_id].join(
    "\u001f"
  )
}

function workerProviderOccurrencesCompatible(left: Message, right: Message): boolean {
  if (!compatibleWorkerProviderIdentity(left, right)) return false
  const leftOccurrence = getMessageProviderOccurrence(left)
  const rightOccurrence = getMessageProviderOccurrence(right)
  return (
    leftOccurrence === undefined ||
    rightOccurrence === undefined ||
    leftOccurrence === rightOccurrence
  )
}

function workerOccurrenceKey(message: Message, turnKey: string): string {
  return `${workerTransportIdentityKey(message, turnKey)}\u001f${getMessageProviderOccurrence(message) ?? 1}\u001f${message.worker_provider_identity === true}`
}

function workerSnapshotSlotKey(message: Message, turnKey: string): string | undefined {
  if (message.worker_snapshot_index === undefined) return undefined
  const signature = workerFocusMessageSignature(message)
  if (!signature) return undefined
  return JSON.stringify([turnKey, message.worker_snapshot_index, signature])
}

function findExplicitWorkerUserOccurrenceIndex(
  messages: readonly Message[],
  message: Message
): number | undefined {
  const occurrence = getMessageProviderOccurrence(message)
  if (message.role !== "user" || occurrence === undefined) return undefined
  const sourceId = workerTransportSourceId(message)
  const matches = messages.flatMap((candidate, candidateIndex) =>
    candidate.role === "user" &&
    workerTransportSourceId(candidate) === sourceId &&
    (getMessageProviderOccurrence(candidate) ?? 1) === occurrence
      ? [candidateIndex]
      : []
  )
  return matches.length === 1 ? matches[0] : undefined
}

function ensureUniqueWorkerMessageId(messages: readonly Message[], message: Message): Message {
  const occupiedIds = new Set(messages.map((candidate) => candidate.id))
  if (!occupiedIds.has(message.id)) return message
  const sourceId = message.worker_provider_identity
    ? getMessageProviderSourceId(message)
    : workerTransportSourceId(message)
  const occurrence = getMessageProviderOccurrence(message) ?? 1
  return {
    ...message,
    id: buildAvailableProviderOccurrenceId(sourceId, message.role, occurrence, occupiedIds),
    provider_source_id: sourceId,
    provider_occurrence: occurrence
  }
}

function repeatedWorkerTransportIdentityKeys(
  messages: readonly Message[],
  turnKeys: readonly string[]
): Set<string> {
  const renderIdsByKey = new Map<string, Set<string>>()
  messages.forEach((message, index) => {
    if (message.role !== "assistant" && message.role !== "tool") return
    const key = workerTransportIdentityKey(message, turnKeys[index])
    const renderIds = renderIdsByKey.get(key) ?? new Set<string>()
    renderIds.add(workerTransportRenderId(message))
    renderIdsByKey.set(key, renderIds)
  })
  return new Set(
    [...renderIdsByKey].filter(([, renderIds]) => renderIds.size > 1).map(([key]) => key)
  )
}

function findSameWorkerTransportIdentityIndex(
  messages: readonly Message[],
  message: Message,
  turnKeys: readonly string[],
  turnKey: string,
  claimed?: ReadonlySet<number>
): number | undefined {
  const renderId = workerTransportRenderId(message)
  const exactIndex = messages.findIndex(
    (candidate, candidateIndex) =>
      !claimed?.has(candidateIndex) &&
      turnKeys[candidateIndex] === turnKey &&
      sameWorkerRoleAndToolCall(candidate, message) &&
      compatibleWorkerProviderIdentity(candidate, message) &&
      workerProviderOccurrencesCompatible(candidate, message) &&
      workerTransportRenderId(candidate) === renderId
  )
  if (exactIndex >= 0) return exactIndex

  if (renderId.includes(MESSAGE_SAME_ROLE_DUPLICATE_MARKER)) return undefined

  const sourceId = workerTransportSourceId(message)
  const providerMatches = messages.flatMap((candidate, candidateIndex) =>
    !claimed?.has(candidateIndex) &&
    turnKeys[candidateIndex] === turnKey &&
    sameWorkerRoleAndToolCall(candidate, message) &&
    workerProviderOccurrencesCompatible(candidate, message) &&
    workerTransportSourceId(candidate) === sourceId &&
    (parseWorkerTurnScopedId(candidate.id) !== undefined ||
      parseWorkerTurnScopedId(message.id) !== undefined)
      ? [candidateIndex]
      : []
  )
  if (providerMatches.length === 1) return providerMatches[0]
  return undefined
}

function isWorkerNonSnapshotMessageId(id: string): boolean {
  return !isWorkerSnapshotMessageId(id)
}

function isWorkerSnapshotPair(a: Message, b: Message): boolean {
  return (
    (isWorkerSnapshotMessageId(a.id) && isWorkerNonSnapshotMessageId(b.id)) ||
    (isWorkerNonSnapshotMessageId(a.id) && isWorkerSnapshotMessageId(b.id))
  )
}

function isSameWorkerAssistantText(a: Message, b: Message): boolean {
  if (a.role !== "assistant" || b.role !== "assistant") return false
  if (!workerProviderOccurrencesCompatible(a, b)) return false
  if (!isWorkerSnapshotPair(a, b)) return false
  if (a.tool_calls?.length || b.tool_calls?.length) return false
  if (typeof a.content !== "string" || typeof b.content !== "string") return false
  const first = a.content.trim()
  const second = b.content.trim()
  if (!first || !second) return false
  return first.includes(second) || second.includes(first)
}

function areWorkerContentsCompatible(
  a: Message["content"] | undefined,
  b: Message["content"] | undefined
): boolean {
  const first = contentSignatureKey(a).trim()
  const second = contentSignatureKey(b).trim()
  if (!first || !second) return true
  return first === second || first.includes(second) || second.includes(first)
}

type WorkerToolCall = NonNullable<Message["tool_calls"]>[number]

function hasWorkerToolArgs(args: WorkerToolCall["args"] | undefined): boolean {
  return !!args && Object.keys(args).length > 0
}

function isSameWorkerToolCallIdentity(
  left: WorkerToolCall,
  right: WorkerToolCall,
  index: number
): boolean {
  if (left.id || right.id) return !!left.id && left.id === right.id
  return left.name === right.name && index >= 0
}

function findWorkerToolCallMatch(
  toolCalls: WorkerToolCall[],
  target: WorkerToolCall,
  fallbackIndex: number,
  usedIndexes?: Set<number>
): { call: WorkerToolCall; index: number } | undefined {
  if (target.id) {
    const index = toolCalls.findIndex(
      (toolCall, candidateIndex) => !usedIndexes?.has(candidateIndex) && toolCall.id === target.id
    )
    return index >= 0 ? { call: toolCalls[index], index } : undefined
  }

  if (
    fallbackIndex >= 0 &&
    fallbackIndex < toolCalls.length &&
    !usedIndexes?.has(fallbackIndex) &&
    isSameWorkerToolCallIdentity(toolCalls[fallbackIndex], target, fallbackIndex)
  ) {
    return { call: toolCalls[fallbackIndex], index: fallbackIndex }
  }

  const index = toolCalls.findIndex(
    (toolCall, candidateIndex) =>
      !usedIndexes?.has(candidateIndex) && !toolCall.id && toolCall.name === target.name
  )
  return index >= 0 ? { call: toolCalls[index], index } : undefined
}

function areWorkerToolCallsCompatible(
  left: Message["tool_calls"] | undefined,
  right: Message["tool_calls"] | undefined
): boolean {
  if (!left?.length || !right?.length || left.length !== right.length) return false
  const usedIndexes = new Set<number>()
  for (let index = 0; index < right.length; index += 1) {
    const match = findWorkerToolCallMatch(left, right[index], index, usedIndexes)
    if (!match) return false
    usedIndexes.add(match.index)
  }
  return true
}

function areIncomingWorkerToolCallsSubset(
  existing: Message["tool_calls"] | undefined,
  incoming: Message["tool_calls"] | undefined
): boolean {
  if (!incoming?.length) return true
  if (!existing?.length || existing.length < incoming.length) return false
  const usedIndexes = new Set<number>()
  for (let index = 0; index < incoming.length; index += 1) {
    const match = findWorkerToolCallMatch(existing, incoming[index], index, usedIndexes)
    if (!match) return false
    if (match.call.name && incoming[index].name && match.call.name !== incoming[index].name) {
      return false
    }
    usedIndexes.add(match.index)
  }
  return true
}

function isCompatibleWorkerAssistantToolReplay(a: Message, b: Message): boolean {
  if (a.role !== "assistant" || b.role !== "assistant") return false
  if (!workerProviderOccurrencesCompatible(a, b)) return false
  if (!isWorkerSnapshotPair(a, b)) return false
  if (!areWorkerToolCallsCompatible(a.tool_calls, b.tool_calls)) return false
  return areWorkerContentsCompatible(a.content, b.content)
}

function isCompatibleWorkerToolResultReplay(a: Message, b: Message): boolean {
  if (a.role !== "tool" || b.role !== "tool") return false
  if (!workerProviderOccurrencesCompatible(a, b)) return false
  if (!isWorkerSnapshotPair(a, b)) return false
  if (!a.tool_call_id || a.tool_call_id !== b.tool_call_id) return false
  if (a.name && b.name && a.name !== b.name) return false
  return areWorkerContentsCompatible(a.content, b.content)
}

function areWorkerMessagesCompatibleForOccurrenceReservation(
  existing: Message,
  incoming: Message
): boolean {
  if (existing.role !== incoming.role) return false
  if (!workerProviderOccurrencesCompatible(existing, incoming)) return false
  if (!areWorkerContentsCompatible(existing.content, incoming.content)) return false
  if (existing.role === "assistant") {
    return areIncomingWorkerToolCallsSubset(existing.tool_calls, incoming.tool_calls)
  }
  if (existing.role === "tool") {
    return (
      existing.tool_call_id === incoming.tool_call_id &&
      (!existing.name || !incoming.name || existing.name === incoming.name)
    )
  }
  return false
}

function findCompatibleWorkerReplayIndex(
  messages: Message[],
  message: Message,
  turnKeys?: readonly string[],
  turnKey?: string,
  claimed?: ReadonlySet<number>
): number | undefined {
  const index = messages.findIndex(
    (item, candidateIndex) =>
      !claimed?.has(candidateIndex) &&
      (turnKey === undefined || turnKeys?.[candidateIndex] === turnKey) &&
      (isCompatibleWorkerAssistantToolReplay(item, message) ||
        isCompatibleWorkerToolResultReplay(item, message))
  )
  return index >= 0 ? index : undefined
}

function findSameWorkerAssistantTextIndex(
  messages: Message[],
  message: Message,
  turnKeys?: readonly string[],
  turnKey?: string,
  claimed?: ReadonlySet<number>
): number | undefined {
  const index = messages.findIndex(
    (item, candidateIndex) =>
      !claimed?.has(candidateIndex) &&
      (turnKey === undefined || turnKeys?.[candidateIndex] === turnKey) &&
      isSameWorkerAssistantText(item, message)
  )
  return index >= 0 ? index : undefined
}

const WORKER_PRE_USER_TURN_KEY = "__cmb-worker-before-user__"

function latestWorkerTurnKey(messages: readonly Message[]): string {
  return workerTurnKeys(messages).at(-1) ?? WORKER_PRE_USER_TURN_KEY
}

function workerTurnKeys(
  messages: readonly Message[],
  initialTurnKey: string = WORKER_PRE_USER_TURN_KEY
): string[] {
  let currentTurnKey = initialTurnKey
  const initialTurnMatch = /^__cmb-worker-turn-(\d+)__$/.exec(initialTurnKey)
  let lastUserTurn = initialTurnMatch ? Number(initialTurnMatch[1]) : 0
  return messages.map((message) => {
    const scopedTurn = parseWorkerTurnScopedId(message.id)?.turn
    if (message.role === "user") {
      lastUserTurn = scopedTurn ?? lastUserTurn + 1
      currentTurnKey = `__cmb-worker-turn-${lastUserTurn}__`
    } else if (scopedTurn !== undefined) {
      lastUserTurn = Math.max(lastUserTurn, scopedTurn)
      currentTurnKey = `__cmb-worker-turn-${scopedTurn}__`
    }
    return currentTurnKey
  })
}

function relativeWorkerTurnKeys(messages: readonly Message[], turnOffset: number): string[] {
  return workerTurnKeys(
    messages,
    turnOffset > 0 ? `__cmb-worker-turn-${turnOffset}__` : WORKER_PRE_USER_TURN_KEY
  )
}

function workerTurnSignatureKey(
  turnKey: string,
  signature: string | undefined
): string | undefined {
  return signature ? `${turnKey}\u0000${signature}` : undefined
}

function incrementSignatureCount(map: Map<string, number>, signature: string | undefined): void {
  if (!signature) return
  map.set(signature, (map.get(signature) ?? 0) + 1)
}

function pruneWorkerFocusMessages(messages: Message[]): Message[] {
  if (messages.length <= MAX_WORKER_FOCUS_MESSAGES) return messages
  return messages.slice(-MAX_WORKER_FOCUS_MESSAGES)
}

function orderWorkerFocusMessagesByScopedTurn(messages: Message[]): Message[] {
  const scopedMessages = messages
    .map((message, index) => ({
      message,
      index,
      turn: parseWorkerTurnScopedId(message.id)?.turn
    }))
    .filter(
      (entry): entry is { message: Message; index: number; turn: number } =>
        entry.turn !== undefined
    )
  if (scopedMessages.length <= 1) return messages
  const orderedScopedMessages = scopedMessages
    .sort((left, right) => left.turn - right.turn || left.index - right.index)
    .map(({ message }) => message)
  let scopedIndex = 0
  return messages.map((message) =>
    parseWorkerTurnScopedId(message.id) ? orderedScopedMessages[scopedIndex++] : message
  )
}

function reorderWorkerFocusMessagesByIncomingOrder(
  messages: Message[],
  incomingIndexes: number[],
  turnKeys: string[]
): Message[] {
  const incomingIndexSet = new Set<number>()
  const incomingOrderedMessages: Message[] = []
  const incomingOrderedTurnKeys: string[] = []
  for (const index of incomingIndexes) {
    if (index < 0 || index >= messages.length || incomingIndexSet.has(index)) continue
    incomingIndexSet.add(index)
    incomingOrderedMessages.push(messages[index])
    incomingOrderedTurnKeys.push(turnKeys[index] ?? WORKER_PRE_USER_TURN_KEY)
  }
  const turnKeyByMessage = new Map(
    messages.map((message, index) => [message, turnKeys[index] ?? WORKER_PRE_USER_TURN_KEY])
  )
  const maxOccurrences = new Map<string, number>()
  for (const [message, turnKey] of turnKeyByMessage) {
    const occurrence = getMessageProviderOccurrence(message)
    if (occurrence === undefined) continue
    const key = workerTransportIdentityKey(message, turnKey)
    maxOccurrences.set(key, Math.max(maxOccurrences.get(key) ?? 0, occurrence))
  }
  const reordered = [...messages]
  if (incomingOrderedMessages.length > 1) {
    const incomingSlots = [...incomingIndexSet].sort((left, right) => left - right)
    incomingSlots.forEach((slot, index) => {
      reordered[slot] = incomingOrderedMessages[index]
    })
  }
  for (const [incomingIndex, incomingMessage] of incomingOrderedMessages.entries()) {
    const incomingOccurrence = getMessageProviderOccurrence(incomingMessage)
    if (incomingOccurrence === undefined) continue
    const incomingTurnKey = incomingOrderedTurnKeys[incomingIndex]
    const identityKey = workerTransportIdentityKey(incomingMessage, incomingTurnKey)
    if ((maxOccurrences.get(identityKey) ?? 0) <= incomingOccurrence) continue
    const currentIndex = reordered.findIndex((message) => message.id === incomingMessage.id)
    if (currentIndex < 0) continue
    const incomingSourceId = getMessageProviderSourceId(incomingMessage)
    const insertionIndex = reordered.findIndex(
      (candidate, index) =>
        index < currentIndex &&
        turnKeyByMessage.get(candidate) === incomingTurnKey &&
        sameWorkerRoleAndToolCall(candidate, incomingMessage) &&
        getMessageProviderSourceId(candidate) === incomingSourceId &&
        (getMessageProviderOccurrence(candidate) ?? 0) > incomingOccurrence
    )
    if (insertionIndex < 0) continue
    const [moved] = reordered.splice(currentIndex, 1)
    reordered.splice(insertionIndex, 0, moved)
  }
  return reordered
}

function mergeWorkerToolCalls(
  existing: Message["tool_calls"] | undefined,
  incoming: Message["tool_calls"] | undefined
): Message["tool_calls"] | undefined {
  if (!incoming?.length) return existing
  if (!existing?.length) return incoming
  const incomingIsSparseSubset =
    existing.length > incoming.length && areIncomingWorkerToolCallsSubset(existing, incoming)
  if (!areWorkerToolCallsCompatible(existing, incoming) && !incomingIsSparseSubset) {
    return incoming
  }

  const usedIndexes = new Set<number>()
  const merged = incomingIsSparseSubset
    ? existing.map((toolCall) => ({ ...toolCall }))
    : incoming.map((toolCall) => ({ ...toolCall }))
  incoming.forEach((incomingToolCall, index) => {
    const match = findWorkerToolCallMatch(existing, incomingToolCall, index, usedIndexes)
    if (match) usedIndexes.add(match.index)
    const existingToolCall = match?.call
    const mergedToolCall = {
      ...(existingToolCall ?? incomingToolCall),
      ...incomingToolCall,
      args: hasWorkerToolArgs(incomingToolCall.args)
        ? incomingToolCall.args
        : (existingToolCall?.args ?? incomingToolCall.args)
    }
    if (incomingIsSparseSubset && match) merged[match.index] = mergedToolCall
    else merged[index] = mergedToolCall
  })
  return merged
}

function resolveWorkerFocusContent(
  existingMessage: Message,
  incomingMessage: Message,
  incomingIsOrderedSnapshot: boolean = false,
  incomingDefinesRepeatedOccurrence: boolean = false
): Message["content"] {
  const snapshotContent = resolveWorkerSnapshotContent(existingMessage, incomingMessage)
  if (snapshotContent !== undefined) return snapshotContent
  if (incomingIsOrderedSnapshot && incomingDefinesRepeatedOccurrence) {
    return incomingMessage.content ?? ""
  }
  if (incomingIsOrderedSnapshot) {
    return preferIncomingContent(existingMessage.content, incomingMessage.content)
  }
  if (
    isWorkerNonSnapshotMessageId(existingMessage.id) &&
    existingMessage.id === incomingMessage.id
  ) {
    return incomingMessage.content ?? existingMessage.content ?? ""
  }

  if (isWorkerSnapshotMessageId(incomingMessage.id)) {
    return preferIncomingContent(existingMessage.content, incomingMessage.content)
  }

  if (isWorkerSnapshotMessageId(existingMessage.id)) {
    return preferIncomingContent(incomingMessage.content, existingMessage.content)
  }

  return preferIncomingContent(existingMessage.content, incomingMessage.content)
}

const normalizedWorkerFocusMessageArrays = new WeakSet<readonly Message[]>()

function workerProviderIdentityExactlyMatches(existing: Message, incoming: Message): boolean {
  const existingSourceId = existing.provider_source_id?.trim() || undefined
  const incomingSourceId = incoming.provider_source_id?.trim() || undefined
  return (
    existingSourceId === incomingSourceId &&
    getMessageProviderOccurrence(existing) === getMessageProviderOccurrence(incoming)
  )
}

/**
 * Common live assistant chunks already arrive as a cumulative snapshot for the
 * same final array entry. Once an array has passed the full reconciliation path,
 * update that tail without rescanning up to 2,000 historical messages.
 */
export function mergeWorkerFocusTailUpdate(
  existingMessages: Message[],
  incomingMessage: Message
): Message[] | undefined {
  const existing = existingMessages.at(-1)
  if (
    !existing ||
    existing.role !== "assistant" ||
    incomingMessage.role !== "assistant" ||
    existing.id !== incomingMessage.id ||
    !workerProviderIdentityExactlyMatches(existing, incomingMessage)
  ) {
    return undefined
  }

  existingMessages[existingMessages.length - 1] = {
    ...existing,
    ...incomingMessage,
    id: existing.id,
    worker_provider_wire_ids: mergeWorkerProviderWireIds(
      existing.worker_provider_wire_ids,
      incomingMessage.worker_provider_wire_ids
    ),
    content: resolveWorkerFocusContent(existing, incomingMessage),
    reasoning: incomingMessage.reasoning ?? existing.reasoning,
    tool_calls: incomingMessage.worker_tool_calls_source
      ? mergeWorkerToolCallSnapshot(existing.tool_calls, incomingMessage.tool_calls)
      : mergeWorkerToolCalls(existing.tool_calls, incomingMessage.tool_calls),
    tool_call_id: incomingMessage.tool_call_id ?? existing.tool_call_id,
    name: incomingMessage.name ?? existing.name,
    status: incomingMessage.status ?? existing.status,
    is_error: incomingMessage.is_error ?? existing.is_error
  }
  return existingMessages
}

function rememberNormalizedWorkerFocusMessages(messages: Message[]): Message[] {
  normalizedWorkerFocusMessageArrays.add(messages)
  return messages
}

/**
 * Reuse the panel's already-merged prefix only when its tail was the exact
 * previous live object. A checkpoint-enriched/replay-aligned tail deliberately
 * falls back to the full panel merge so sparse-history semantics stay intact.
 */
export function applyWorkerFocusTailUpdateToMergedMessages(
  previousMergedMessages: Message[],
  previousLiveTail: Message | undefined,
  nextLiveMessages: readonly Message[]
): Message[] | undefined {
  const nextLiveTail = nextLiveMessages.at(-1)
  if (
    !previousLiveTail ||
    !nextLiveTail ||
    previousLiveTail.id !== nextLiveTail.id ||
    previousLiveTail.role !== nextLiveTail.role
  ) {
    return undefined
  }

  // With no separately hydrated history the merged view can be the live array
  // itself. The store has already replaced its tail in place, so no work remains.
  if (previousMergedMessages === nextLiveMessages) return previousMergedMessages

  const previousMergedTail = previousMergedMessages.at(-1)
  if (
    previousMergedTail !== previousLiveTail ||
    previousLiveTail.id !== nextLiveTail.id ||
    previousLiveTail.role !== nextLiveTail.role
  ) {
    return undefined
  }

  previousMergedMessages[previousMergedMessages.length - 1] = nextLiveTail
  return previousMergedMessages
}

function preferIncomingContent(
  existing: Message["content"] | undefined,
  incoming: Message["content"] | undefined
): Message["content"] {
  const existingLength = contentTextLength(existing)
  const incomingLength = contentTextLength(incoming)
  if (incomingLength === 0) return existing ?? ""
  if (existingLength > incomingLength) return existing ?? ""

  return incoming ?? ""
}

type WorkerFocusAppendOptions = {
  orderedSnapshot?: boolean
}

type EvolutionTab = "candidates" | "traces" | "review"
type MainView =
  | "bots"
  | "thread"
  | "customize"
  | "evolution"
  | "scheduled"
  | "market"
  | "design-market"
  | "kanban"
  | "product"
  | "design"
  | "harness"
  | "claudecode"
  | "dashboard"

interface ThreadNavigationOptions {
  preserveView?: boolean
}

interface ThreadCreationOptions extends ThreadNavigationOptions {
  newWorkspaceProject?: ChatProject
  sidebarGuard?: SidebarGuard
  selectIf?: () => boolean
}

interface ThreadDirectoryLoadOptions {
  waitForLatest?: boolean
  selectInitialThread?: boolean
  canSelectInitialThread?: () => boolean
}

function resolveChatThreadId(threads: Thread[], preferredThreadId?: string | null): string | null {
  const preferredThread = preferredThreadId
    ? threads.find((thread) => thread.thread_id === preferredThreadId)
    : null
  if (preferredThread && isRegularChatThread(preferredThread)) {
    return preferredThread.thread_id
  }
  return findFirstChatThread(threads)?.thread_id ?? null
}

interface EvolutionRunProgress {
  runId: string
  traceId: string
  index: number
  total: number
  status: "pending" | "running" | "completed" | "failed"
  message?: string
  candidateCount?: number
}

export interface WorkerFocusView {
  threadId: string
  workerId: string
  workerThreadId: string
  role: "implementer" | "verifier"
  description: string
  status?: "running" | "completed" | "failed" | "cancelled"
}

export interface SubagentFocusView {
  threadId: string
  subagentId: string
  name: string
  description: string
  startedAt?: Date
  status?: "pending" | "running" | "completed" | "failed" | "cancelled"
}

export interface RightPanelWorkRequest {
  id: number
  target: "files" | "systemConstraints" | "agents"
  threadId: string
}

export type RightModule = "work" | "preview" | "git" | "browser" | "btw"

/** Focus on one dynamic-workflow subagent's live tool stream. Keyed by the PARENT
 * threadId (the live panel's thread) + the run's agentIndex. Display-only. */
export interface WorkflowAgentFocusView {
  resultIsString?: boolean
  /** Read only when live progress clears. Files share their originating tab's reference. */
  finished?: { current?: Pick<WorkflowAgentView, "status" | "durationMs" | "error" | "resultIsString"> }
  runStartedAtMs?: number
  /** An inspector tab stays on the selected attempt when switching display modes. */
  pinnedAttempt?: true
  kind?: never
  threadId: string
  runId: string
  agentIndex: number
  label: string
  status?: "running" | "completed" | "error" | "cached"
  durationMs?: number
  error?: string
  returnTo?: WorkflowAgentFocusReturn
  trigger?: WeakRef<HTMLButtonElement>
}

export interface WorkflowPhaseDisclosure {
  open?: boolean
  roster?: boolean
  autoOpenedAt?: number
}

interface WorkflowPhaseRosterPosition {
  runStartedAtMs?: number
  scrollTop?: number
  agentIndex?: number
  disclosures?: ReadonlyMap<string | null, WorkflowPhaseDisclosure>
}

export interface WorkflowAgentFocusReturn extends WorkflowPhaseRosterPosition {
  phase: WorkflowPhaseFocusView
  phaseSelection?: string | null
}

export interface WorkflowPhaseFocusView {
  kind: "phase"
  threadId: string
  runId: string
  runName?: string
  runStartedAtMs?: number
  getPhaseHistory?: () => WorkflowRunView["phaseHistory"]
  overview?: boolean
  openDetails?: (trigger?: HTMLButtonElement) => void
  phase: string | null
  agents: readonly WorkflowAgentView[]
  trigger: WeakRef<HTMLButtonElement>
  cardTitle?: WeakRef<HTMLButtonElement>
  rosterReturn?: WorkflowPhaseRosterPosition & { phase?: string | null }
}

export type WorkflowInspectorResource = "browser" | "git" | "files"

type WorkflowSourceRequest = Pick<OpenResourcePreviewDetail, "threadId" | "filePath" | "workspacePathKind" | "intentId"> & {
  turnFileSource: NonNullable<OpenResourcePreviewDetail["turnFileSource"]>
}

interface WorkflowInspectorFileEntry {
  workspacePath: string
  path: string
  reading: OrdinaryPreviewSession["reading"]
  sourceRequest?: WorkflowSourceRequest
}

type WorkflowFileNavigation = { workspacePath: string | null; query: string; open?: boolean }

interface WorkflowInspectorNewTabFocus {
  navigation?: WorkflowFileNavigation
  resource?: WorkflowInspectorResource
  url?: string
  browserThreadId?: string
  browserPanelWidth?: number | "default"
  file?: WorkflowInspectorFileEntry
  kind: "new-tab"
  threadId: string
  tabId: string
}

export interface WorkflowInspectorFileFocus extends WorkflowInspectorFileEntry {
  navigation: WorkflowFileNavigation
  kind: "file"
  slotId: string
  threadId: string
  name: string
  agent: WorkflowAgentFocusView
}

type WorkflowReviewRequest = Pick<OpenResourcePreviewDetail, "threadId" | "filePath" | "workspacePathKind" | "intentId"> & {
  turnFile: NonNullable<OpenResourcePreviewDetail["turnFile"]>
}

interface WorkflowInspectorReviewFocus {
  kind: "turn-review"
  threadId: string
  request: WorkflowReviewRequest
  previewOwner: object
}

type WorkflowInspectorFocus = WorkflowPhaseFocusView | WorkflowAgentFocusView | WorkflowInspectorNewTabFocus |
  WorkflowInspectorFileFocus | WorkflowInspectorReviewFocus

export interface WorkflowInspectorTab {
  id: string
  focus: WorkflowInspectorFocus
  openedAt: number
}

function inspectorFile(focus: WorkflowInspectorFocus) {
  return focus.kind === "file" ? focus : focus.kind === "new-tab" && focus.resource === "files" ? focus.file : undefined
}

function inspectorFileAt({ focus }: WorkflowInspectorTab, workspacePath: string, path: string) {
  const file = inspectorFile(focus)
  return file?.workspacePath === workspacePath && file.path === path
}

interface WorkflowInspectorTabs {
  // Navigation history shares the lifetime of the open inspector, including when collapsed.
  recentContent: { ids: string[] }
  threadId: string
  open: readonly WorkflowInspectorTab[]
  closed: readonly (WorkflowInspectorTab & { closedAt: number })[]
  collapsedWorkspacePath?: string | null
}

function inspectorAfterThreadSelection(tabs: WorkflowInspectorTabs | null, threadId: string) {
  return tabs?.collapsedWorkspacePath !== undefined && tabs.threadId !== threadId ? null : tabs
}

export function workflowInspectorTabId(focus: WorkflowInspectorFocus): string {
  if (focus.kind === "new-tab") return focus.tabId
  if (focus.kind === "file") {
    // The resolved path already uses native separators. Windows directories may be case-sensitive.
    return JSON.stringify(["file", focus.workspacePath, focus.path])
  }
  if (focus.kind === "turn-review") {
    const { turn, id, edit } = focus.request.turnFile
    return JSON.stringify(["turn-review", turn, id, edit?.messageId, edit?.callId])
  }
  if (focus.kind === undefined && focus.runStartedAtMs !== undefined) {
    return JSON.stringify([focus.runId, focus.agentIndex, focus.runStartedAtMs])
  }
  return JSON.stringify([focus.runId, focus.kind === "phase" ? null : focus.agentIndex])
}

// A follow-up clears the live run. Keep the final display fields on tabs opened while it ran.
export function rememberFinishedWorkflowAgents(
  threadId: string, run: Pick<WorkflowRunView, "runId" | "startedAtMs" | "agents">
): void {
  const { workflowInspectorTabs: tabs, workflowAgentFocusView: active } = useAppStore.getState()
  // Replacing a focus object navigates away from an auxiliary conversation.
  const finish = (view: WorkflowInspectorFocus): void => {
    const focus = view.kind === "file" ? view.agent : view
    if (focus.kind !== undefined || !focus.finished || focus.finished.current ||
        focus.runId !== run.runId || focus.runStartedAtMs !== run.startedAtMs) return
    const agent = run.agents.find(item => item.agentIndex === focus.agentIndex)
    if (!agent || agent.status === "running") return
    focus.finished.current = { status: agent.status, durationMs: agent.durationMs,
      error: agent.error, resultIsString: workflowResultIsString(agent) }
  }
  if (active?.threadId === threadId) finish(active)
  if (tabs?.threadId !== threadId) return
  for (const tab of tabs.open) finish(tab.focus)
  for (const tab of tabs.closed) finish(tab.focus)
}

function addWorkflowInspectorTab(
  saved: WorkflowInspectorTabs | null | undefined,
  focus: WorkflowInspectorFocus,
  openedAt = Date.now()
): WorkflowInspectorTabs {
  const scoped = saved?.threadId === focus.threadId ? saved : undefined
  const open = scoped?.open ?? []
  const id = workflowInspectorTabId(focus)
  const tab = open.find((entry) => entry.id === id)
  const file = inspectorFile(focus)
  return {
    threadId: focus.threadId,
    recentContent: scoped?.recentContent ?? { ids: focus.kind === undefined || focus.kind === "phase" ? [id] : [] },
    open: tab ? open.map((entry) => entry === tab ? { ...tab, focus } : entry)
      : [...open, { id, focus, openedAt }],
    closed: scoped?.closed.filter((entry) => entry.id !== id && !(file && inspectorFileAt(entry, file.workspacePath, file.path))) ?? []
  }
}

function nextWorkflowInspectorFocus(
  previous: readonly WorkflowInspectorTab[],
  remaining: readonly WorkflowInspectorTab[],
  focus: WorkflowInspectorFocus
): WorkflowInspectorFocus {
  const activeIndex = previous.findIndex((tab) => tab.id === workflowInspectorTabId(focus))
  const remainingIds = new Set(remaining.map((tab) => tab.id))
  const remainingBeforeActive = activeIndex < 0 ? 0 :
    previous.slice(0, activeIndex).filter((tab) => remainingIds.has(tab.id)).length
  return remaining[Math.min(remainingBeforeActive, remaining.length - 1)]?.focus ??
    { kind: "new-tab", threadId: focus.threadId, tabId: crypto.randomUUID() }
}

function phaseWithRosterPosition({ phase, phaseSelection, runStartedAtMs, scrollTop, agentIndex, disclosures }: WorkflowAgentFocusReturn): WorkflowPhaseFocusView {
  return { ...phase, rosterReturn: { phase: phaseSelection, runStartedAtMs, scrollTop, agentIndex, disclosures } }
}

interface AppState {
  botFeatureDestination?: { projectId: string; slug: string; threadId?: string }
  // Main content view routing
  mainView: MainView

  // Threads
  threads: Thread[]
  sideThreads: ReadonlyMap<string, Thread>
  currentThreadId: string | null
  chatSelectionRevision: number
  automaticChatSelection?: boolean
  threadDirectoryHasMore: boolean
  threadDirectoryLoadingMore: boolean

  // Models and Providers (global, not per-thread)
  models: ModelConfig[]
  providers: Provider[]

  // Right panel state (UI state, not thread data)
  rightPanelTab: "todos" | "files" | "subagents"
  rightModule: RightModule

  // Settings dialog state
  settingsOpen: boolean
  browserCdpConfig: BrowserCdpConfig

  // Sidebar state
  sidebarCollapsed: boolean
  rightPanelCollapsed: boolean
  rightPanelWorkRequestSequence: number
  rightPanelWorkRequest: RightPanelWorkRequest | null

  // Split view for inspecting a single coordinator worker stream.
  workerFocusView: WorkerFocusView | null
  workerToolPhases?: import("../../../types").WorkerToolPhaseEvent
  workerFocusMessagesThreadId: string | null
  workerFocusMessages: Message[]
  workerFocusMessagesContentVersion: number
  openWorkerFocusView: (view: WorkerFocusView) => void
  closeWorkerFocusView: () => void
  appendWorkerFocusMessage: (workerThreadId: string, message: Message) => void
  appendWorkerFocusMessages: (
    workerThreadId: string,
    messages: Message[],
    options?: WorkerFocusAppendOptions
  ) => void

  // Split view for inspecting a short-lived task subagent transcript.
  subagentFocusView: SubagentFocusView | null
  openSubagentFocusView: (view: SubagentFocusView) => void
  closeSubagentFocusView: () => void

  // Shared split view for a workflow phase or one subagent's live tool stream.
  workflowAgentFocusView: WorkflowInspectorFocus | null
  mountedWorkflowGitReviewThreadId: string | null
  workflowInspectorTabs: WorkflowInspectorTabs | null
  /** The CURRENTLY-FOCUSED agent's raw `snapshotMessages` (a single agent, on demand).
   * Loaded by the panel — live frames while the agent runs, or its persisted sidecar
   * when finished — and released (null) on switch/close, so only the agent you are
   * actually viewing costs any memory. */
  workflowAgentFocusSnapshot: unknown
  openWorkflowAgentFocusView: (view: WorkflowAgentFocusView, returnTo?: WorkflowAgentFocusReturn) => void
  openWorkflowPhaseFocusView: (view: Omit<WorkflowPhaseFocusView, "kind">) => void
  openWorkflowInspectorFile: (agent: WorkflowAgentFocusView, workspacePath: string, path: string, replaceFile?: WorkflowInspectorFileFocus) => void
  openWorkflowInspectorReview: (request: OpenResourcePreviewDetail) => boolean
  openWorkflowInspectorSource: (request: OpenResourcePreviewDetail, workspacePath: string | null) => boolean
  discardWorkflowInspectorFiles: (workspacePath: string | null) => void
  closeWorkflowAgentFocusView: () => void
  collapseWorkflowInspector: (workspacePath: string | null) => void
  discardCollapsedWorkflowInspector: (threadId: string, workspacePath: string | null) => void
  backToWorkflowInspectorPhase: () => void
  setWorkflowInspectorResource: (threadId: string, resource?: WorkflowInspectorResource, target?: string, workspacePath?: string | null, browserThreadId?: string, browserPanelWidth?: number | "default") => void
  clearWorkflowInspectorBrowserUrl: (threadId: string, url: string) => void
  clearWorkflowInspectorBrowserWidth: (threadId: string) => void
  openWorkflowInspectorNewTab: () => void
  selectWorkflowInspectorTab: (id: string) => void
  reorderWorkflowInspectorTabs: (threadId: string, fromId: string, toId: string) => void
  closeWorkflowInspectorTab: (id: string, workspacePath?: string | null) => void
  closeWorkflowInspectorTabs: (ids: readonly string[], workspacePath?: string | null) => void
  reopenWorkflowInspectorTab: (id: string) => void
  saveWorkflowInspectorPhasePosition: (focus: WorkflowPhaseFocusView, position: NonNullable<WorkflowPhaseFocusView["rosterReturn"]>) => void
  /** Set/replace the focused agent's raw snapshot (latest-wins), or null to release. */
  setWorkflowAgentFocusSnapshot: (snapshot: unknown) => void

  // Kanban view state
  showKanbanView: boolean
  showSubagentsInKanban: boolean

  // Harness board view state
  showHarnessBoardView: boolean

  // Claude Code view state
  showClaudeCodeView: boolean
  previousThreadId: string | null // 切换到 Claude Code 前保存的线程 ID
  setShowClaudeCodeView: (show: boolean) => void

  // Dashboard view state
  showDashboardView: boolean
  setShowDashboardView: (show: boolean) => void
  dashboardAllowed: boolean | null // null = loading
  loadDashboardAllowed: () => Promise<void>

  // Customize view state
  showCustomizeView: boolean
  accountRevision: number
  customizeInitialTab: string | null
  customizeInitialSection: string | null
  marketInitialSkillCategory: string | null
  marketInitialSkillSearchQuery: string | null
  marketInitialSkillDetailName: string | null
  marketInitialSkillFilters: string[] | null
  marketInitialBotTemplate: BotMarketItem | null
  marketInitialTab: MarketPanelTab | null

  // Thread actions
  loadThreads: (options?: ThreadDirectoryLoadOptions) => Promise<void>
  adoptThreadSummary: (thread: Thread) => boolean
  addThreadSummary: (thread: Thread) => void
  loadMoreThreads: () => Promise<void>
  touchThreadSummaries: (threadIds: Iterable<string>, updatedAt: Date) => void
  createThread: (
    metadata?: Record<string, unknown>,
    options?: ThreadCreationOptions
  ) => Promise<Thread>
  forkThread: (params: ThreadForkParams, options?: ThreadNavigationOptions) => Promise<Thread>
  listForkableCheckpoints: (threadId: string, guard?: SidebarGuard) => Promise<ForkableCheckpoint[]>
  selectThread: (
    threadId: string,
    options?: ThreadNavigationOptions & { remember?: boolean; automatic?: boolean }
  ) => Promise<void>
  deleteThread: (
    threadId: string,
    options?: ThreadDeleteOptions & { deferDirectoryUpdate?: boolean }
  ) => Promise<void>
  finalizeThreadDeletions: (threadIds: Iterable<string>) => void
  updateThread: (threadId: string, updates: Partial<Thread>, guard?: SidebarGuard) => Promise<void>
  patchThreadMetadata: (threadId: string, patch: ThreadMetadataPatch) => Promise<void>
  generateTitleForFirstMessage: (
    threadId: string,
    content: string,
    skillName?: string,
    skillDescription?: string
  ) => Promise<void>

  // Model actions
  loadModels: (force?: boolean) => Promise<void>
  loadProviders: (force?: boolean) => Promise<void>

  // Panel actions
  setRightPanelTab: (tab: "todos" | "files" | "subagents") => void
  setRightModule: (module: RightModule) => void
  requestOpenBrowserPanel: () => void

  // Settings actions
  setSettingsOpen: (open: boolean) => void
  setBrowserCdpConfig: (config: BrowserCdpConfig) => void
  setGitChangeNoticeEnabled: (enabled: boolean) => Promise<void>
  loadGitChangeNoticeEnabled: () => Promise<void>
  gitChangeNoticeEnabled: boolean
  gitChangeNoticePendingByThread: Record<string, boolean>
  gitWorkspaceByThread: Record<string, boolean>
  setGitChangeNoticePending: (threadId: string, pending: boolean) => void
  setGitWorkspaceStatus: (threadId: string, isGit: boolean) => void

  // Sidebar actions
  toggleSidebar: () => void
  setSidebarCollapsed: (collapsed: boolean) => void
  toggleRightPanel: () => void
  setRightPanelCollapsed: (collapsed: boolean) => void
  requestOpenRightPanelSection: (threadId: string, target: RightPanelWorkRequest["target"]) => void
  requestOpenRightPanelSystemConstraints: (threadId: string) => void
  requestOpenRightPanelAgents: (threadId: string) => void
  consumeRightPanelWorkRequest: (requestId: number) => void

  // Kanban actions
  setShowKanbanView: (show: boolean) => void
  setShowSubagentsInKanban: (show: boolean) => void
  //design actions
  setShowDesignView: (show: boolean) => void
  designMarketCreateNonce: number
  designMarketPendingCreate: { systemLocalId?: string | null } | null
  openNewDesignFromMarket: (systemLocalId?: string | null) => void
  consumeDesignMarketPendingCreate: (nonce: number) => { systemLocalId?: string | null } | null

  // Harness board actions
  setShowHarnessBoardView: (show: boolean) => void

  // Customize actions
  setShowCustomizeView: (show: boolean, tab?: string, section?: string) => void
  setMarketInitialSkillCategory: (category: string | null) => void
  setMarketInitialSkillSearchQuery: (query: string | null) => void
  setMarketInitialSkillDetailName: (name: string | null) => void
  setMainView: (view: MainView) => void
  setMarketInitialSkillFilters: (filters: string[] | null) => void
  setMarketInitialTab: (tab: MarketPanelTab | null) => void

  // Plugin state sync — increment to trigger RightPanel refresh
  pluginVersion: number
  bumpPluginVersion: () => void

  // Skill evolution — true when threshold reached, clears when Evolution panel opens
  pendingEvolution: boolean
  setPendingEvolution: (v: boolean) => void
  cloudEvolutionUpdates: EvolutionCandidate[]
  setCloudEvolutionUpdates: (updates: EvolutionCandidate[]) => void

  // Skill generation virtual subagent — shown in the right panel agents section.
  // State is stored per-thread so switching threads preserves each thread's card.
  skillGenerationByThread: Map<
    string,
    {
      phase: "generating" | "done" | "error" | null
      streamedText: string
      errorText: string
    }
  >
  setSkillGenerationPhase: (phase: "generating" | "done" | "error" | null, text?: string, owner?: string) => void
  appendSkillGenerationToken: (token: string, owner?: string) => void

  // Per-thread retry context — cached when the user accepts the intent banner so that
  // the retry button can replay the generation without re-running the full proposal flow.
  skillRetryContextByThread: Map<string, { context: unknown; intentMode: string }>
  setSkillRetryContext: (retryContext: { context: unknown; intentMode: string } | null, owner?: string) => void

  // Evolution UI state — persists while switching customize submenus
  evolutionTab: EvolutionTab
  setEvolutionTab: (tab: EvolutionTab) => void
  evolutionRunning: boolean
  setEvolutionRunning: (running: boolean) => void
  evolutionRunningSummary: string | null
  setEvolutionRunningSummary: (summary: string | null) => void
  evolutionSummary: string | null
  setEvolutionSummary: (summary: string | null) => void
  evolutionSelectedTraceIds: Set<string>
  setEvolutionSelectedTraceIds: (ids: Set<string>) => void
  evolutionRunProgress: Record<string, EvolutionRunProgress>
  setEvolutionRunProgress: (progress: Record<string, EvolutionRunProgress>) => void
  mergeEvolutionRunProgress: (payload: EvolutionRunProgress) => void
  // Streaming text from the current/last optimizer LLM call
  evolutionStreamedText: string
  setEvolutionStreamedText: (text: string) => void
  appendEvolutionStreamedText: (chunk: string) => void
  evolutionStreamError: string | null
  setEvolutionStreamError: (err: string | null) => void
  // Options used for the last optimizer run (for retry)
  evolutionLastRunOpts: {
    mode?: "auto" | "selected"
    traceIds?: string[]
    threadId?: string
    traceLimit?: number
  } | null
  setEvolutionLastRunOpts: (
    opts: {
      mode?: "auto" | "selected"
      traceIds?: string[]
      threadId?: string
      traceLimit?: number
    } | null
  ) => void
}

const initialMode = readPreferredMode() ?? "thread"

export const useAppStore = create<AppState>((set, get) => ({
  // Initial state
  threads: [],
  sideThreads: new Map(),
  currentThreadId: null,
  chatSelectionRevision: 0,
  threadDirectoryHasMore: false,
  threadDirectoryLoadingMore: false,
  models: [],
  providers: [],
  rightPanelTab: "todos",
  rightModule: "work",
  settingsOpen: false,
  browserCdpConfig: DEFAULT_BROWSER_CDP_CONFIG,
  gitChangeNoticeEnabled: true,
  gitChangeNoticePendingByThread: {},
  gitWorkspaceByThread: {},
  sidebarCollapsed: false,
  rightPanelCollapsed: false,
  rightPanelWorkRequestSequence: 0,
  rightPanelWorkRequest: null,
  workerFocusView: null,
  workerFocusMessagesThreadId: null,
  workerToolPhases: undefined,
  workerFocusMessages: [],
  workerFocusMessagesContentVersion: 0,
  subagentFocusView: null,
  workflowAgentFocusView: null,
  mountedWorkflowGitReviewThreadId: null,
  workflowInspectorTabs: null,
  workflowAgentFocusSnapshot: null,
  mainView: initialMode,
  showKanbanView: false,
  showSubagentsInKanban: true,
  designMarketCreateNonce: 0,
  designMarketPendingCreate: null,
  showHarnessBoardView: initialMode === "harness",
  showClaudeCodeView: false,
  showDashboardView: false,
  dashboardAllowed: null,
  previousThreadId: null,
  showCustomizeView: false,
  accountRevision: 0,
  customizeInitialTab: null,
  customizeInitialSection: null,
  marketInitialSkillCategory: null,
  marketInitialSkillSearchQuery: null,
  marketInitialSkillDetailName: null,
  marketInitialSkillFilters: null,
  marketInitialBotTemplate: null,
  marketInitialTab: null,
  pluginVersion: 0,
  evolutionTab: "candidates",
  evolutionRunning: false,
  evolutionRunningSummary: null,
  evolutionSummary: null,
  evolutionSelectedTraceIds: new Set<string>(),
  evolutionRunProgress: {},
  evolutionStreamedText: "",
  evolutionStreamError: null,
  evolutionLastRunOpts: null,

  // Thread actions
  loadThreads: (options) => {
    const bootstrap = options?.selectInitialThread
      ? { isCurrent: options.canSelectInitialThread }
      : null
    if (bootstrap) threadDirectoryBootstrapSelection = bootstrap
    const generation = ++threadDirectoryLoadGeneration
    threadDirectoryLoadMorePromise = null
    const requestMutationEpoch = threadDirectoryMutationEpoch
    const loadPromise = (async (): Promise<boolean> => {
      const page = await window.api.threads.listPage({
        limit: THREAD_DIRECTORY_PAGE_LIMIT,
        byteBudget: THREAD_DIRECTORY_PAGE_BYTE_BUDGET
      })
      if (generation !== threadDirectoryLoadGeneration) return false

      threadDirectoryCursor =
        page.hasMore && page.beforeUpdatedAt !== null && page.beforeThreadId !== null
          ? { beforeUpdatedAt: page.beforeUpdatedAt, beforeThreadId: page.beforeThreadId }
          : null
      set((state) => {
        const threads = mergeThreadDirectoryFirstPage(state.threads, page.threads, {
          requestMutationEpoch,
          mutationEpochById: threadDirectoryMutationEpochById,
          knownIndexById: getThreadDirectoryIndex(state.threads),
          completeSnapshot: !page.hasMore,
          authoritativePageBoundary: page.hasMore ? page.threads.at(-1) : undefined
        })
        return {
          threads:
            threads === state.threads ? state.threads : adoptThreadDirectorySnapshot(threads),
          threadDirectoryHasMore: threadDirectoryCursor !== null,
          threadDirectoryLoadingMore: false
        }
      })
      forgetAcknowledgedThreadDirectoryMutations(requestMutationEpoch)

      // Directory refreshes are data-only. Only the explicit startup bootstrap may
      // choose a task, and a route change while the request was pending wins.
      const pending = threadDirectoryBootstrapSelection
      threadDirectoryBootstrapSelection = null
      const state = get()
      if (pending && pending.isCurrent?.() !== false && state.mainView === "thread" &&
          !state.currentThreadId && !state.showCustomizeView) {
        const firstChatThread = findFirstChatThread(state.threads)
        if (firstChatThread) await get().selectThread(firstChatThread.thread_id)
      }

      return true
    })()
    threadDirectoryLatestLoadPromise = loadPromise

    if (options?.waitForLatest && !bootstrap) return waitForAppliedThreadDirectoryLoad(loadPromise)
    return bootstrap
      ? waitForAppliedThreadDirectoryLoad(loadPromise).finally(() => {
          if (threadDirectoryBootstrapSelection === bootstrap) threadDirectoryBootstrapSelection = null
        })
      : loadPromise.then(() => undefined)
  },

  loadMoreThreads: async () => {
    if (threadDirectoryLoadMorePromise) return threadDirectoryLoadMorePromise
    const initialCursor = threadDirectoryCursor
    if (!initialCursor || !get().threadDirectoryHasMore) return

    const generation = threadDirectoryLoadGeneration
    const requestMutationEpoch = threadDirectoryMutationEpoch
    const loadPromise = (async () => {
      set({ threadDirectoryLoadingMore: true })
      try {
        let cursor = initialCursor
        let hasMore = true
        const incoming: Thread[] = []
        for (let pageIndex = 0; pageIndex < THREAD_DIRECTORY_LOAD_MORE_PAGE_BATCH; pageIndex += 1) {
          const page = await window.api.threads.listPage({
            beforeUpdatedAt: cursor.beforeUpdatedAt,
            beforeThreadId: cursor.beforeThreadId,
            limit: THREAD_DIRECTORY_PAGE_LIMIT,
            byteBudget: THREAD_DIRECTORY_PAGE_BYTE_BUDGET
          })
          if (generation !== threadDirectoryLoadGeneration) return
          incoming.push(...page.threads)
          hasMore = page.hasMore && page.beforeUpdatedAt !== null && page.beforeThreadId !== null
          if (!hasMore) break
          cursor = {
            beforeUpdatedAt: page.beforeUpdatedAt as number,
            beforeThreadId: page.beforeThreadId as string
          }
        }
        if (generation !== threadDirectoryLoadGeneration) return

        threadDirectoryCursor = hasMore ? cursor : null
        set((state) => {
          const threads = appendThreadDirectoryPages(state.threads, incoming, {
            requestMutationEpoch,
            mutationEpochById: threadDirectoryMutationEpochById,
            knownIndexById: getThreadDirectoryIndex(state.threads)
          })
          return {
            threads:
              threads === state.threads ? state.threads : adoptThreadDirectorySnapshot(threads),
            threadDirectoryHasMore: threadDirectoryCursor !== null,
            threadDirectoryLoadingMore: false
          }
        })
        forgetAcknowledgedThreadDirectoryMutations(requestMutationEpoch)
      } catch (error) {
        if (generation === threadDirectoryLoadGeneration) {
          console.error("[Store] Failed to load older tasks:", error)
        }
      } finally {
        if (generation === threadDirectoryLoadGeneration) {
          threadDirectoryLoadMorePromise = null
          set({ threadDirectoryLoadingMore: false })
        }
      }
    })()
    threadDirectoryLoadMorePromise = loadPromise
    return loadPromise
  },

  touchThreadSummaries: (threadIds, updatedAt) => {
    const uniqueIds = new Set<string>()
    // A side run has no directory row and never needs a pagination fence.
    for (const threadId of threadIds) {
      if (!isBtwThreadId(threadId)) uniqueIds.add(threadId)
    }
    if (uniqueIds.size === 0) return
    set((state) => {
      const indexById = getThreadDirectoryIndex(state.threads)
      let threads: Thread[] | null = null
      for (const threadId of uniqueIds) {
        const index = indexById.get(threadId)
        if (index === undefined) continue
        markThreadDirectoryMutation(threadId)
        threads ??= [...state.threads]
        threads[index] = { ...threads[index], updated_at: updatedAt }
      }
      return threads ? { threads: adoptThreadDirectorySnapshot(threads) } : state
    })
  },

  adoptThreadSummary: (thread) => adoptThreadDirectorySummary(thread),

  addThreadSummary: (thread) => {
    if (isBtwThreadId(thread.thread_id)) {
      if (isThreadDeletionPending(thread.thread_id)) return
      registerSideThreadSummary(thread)
      return
    }
    markThreadDirectoryMutation(thread.thread_id)
    set((state) => ({
      threads: adoptThreadDirectorySnapshot([
        thread,
        ...state.threads.filter((item) => item.thread_id !== thread.thread_id)
      ])
    }))
  },

  createThread: async (metadata?: Record<string, unknown>, options?: ThreadCreationOptions) => {
    const thread = options?.sidebarGuard
      ? await window.api.threads.create(metadata, options.newWorkspaceProject, options.sidebarGuard)
      : await window.api.threads.create(metadata, options?.newWorkspaceProject)
    if (options?.selectIf?.() === false) {
      get().addThreadSummary(thread)
      return thread
    }
    markThreadDirectoryMutation(thread.thread_id)
    set((state) => ({
      threads: adoptThreadDirectorySnapshot([
        thread,
        ...state.threads.filter((item) => item.thread_id !== thread.thread_id)
      ]),
      currentThreadId: thread.thread_id,
      chatSelectionRevision: state.chatSelectionRevision + 1,
      automaticChatSelection: Boolean(options?.selectIf),
      ...(options?.preserveView
        ? { workflowInspectorTabs: inspectorAfterThreadSelection(state.workflowInspectorTabs, thread.thread_id) }
        : {
            showKanbanView: false,
            showHarnessBoardView: false,
            showCustomizeView: false,
            showClaudeCodeView: false,
            showDashboardView: false,
            previousThreadId: null,
            mainView: "thread" as const,
            workerFocusView: null,
            workerFocusMessagesThreadId: null,
            workerToolPhases: undefined,
            workerFocusMessages: [],
            subagentFocusView: null,
            workflowAgentFocusView: null,
            workflowInspectorTabs: null
          })
      // skillGenerationByThread is NOT reset here: new threads start with no entry
      // in the map, so the card is naturally absent without discarding other threads' state.
    }))
    return thread
  },

  forkThread: async (params: ThreadForkParams, options?: ThreadNavigationOptions) => {
    const response = await window.api.threads.fork(params)
    const thread = response.thread
    markThreadDirectoryMutation(thread.thread_id)
    set((state) => ({
      threads: adoptThreadDirectorySnapshot([
        thread,
        ...state.threads.filter((item) => item.thread_id !== thread.thread_id)
      ]),
      currentThreadId: thread.thread_id,
      chatSelectionRevision: state.chatSelectionRevision + 1,
      automaticChatSelection: false,
      ...(options?.preserveView
        ? { workflowInspectorTabs: inspectorAfterThreadSelection(state.workflowInspectorTabs, thread.thread_id) }
        : {
            showKanbanView: false,
            showHarnessBoardView: false,
            showCustomizeView: false,
            showClaudeCodeView: false,
            showDashboardView: false,
            previousThreadId: null,
            mainView: "thread" as const,
            workerFocusView: null,
            workerFocusMessagesThreadId: null,
            workerToolPhases: undefined,
            workerFocusMessages: [],
            subagentFocusView: null,
            workflowAgentFocusView: null,
            workflowInspectorTabs: null
          })
    }))
    return thread
  },

  listForkableCheckpoints: async (threadId: string, guard?: SidebarGuard) => {
    return window.api.threads.listForkableCheckpoints(threadId, guard)
  },

  selectThread: async (threadId, options) => {
    if (options?.preserveView) {
      set((state) => ({
        currentThreadId: threadId,
        workflowInspectorTabs: inspectorAfterThreadSelection(state.workflowInspectorTabs, threadId)
      }))
      return
    }
    const tabs = get().workflowInspectorTabs
    set({
      currentThreadId: threadId,
      ...(options?.remember === false
        ? {}
        : {
            chatSelectionRevision: get().chatSelectionRevision + 1,
            automaticChatSelection: Boolean(options?.automatic)
          }),
      showKanbanView: false,
      showHarnessBoardView: false,
      showCustomizeView: false,
      showClaudeCodeView: false,
      showDashboardView: false,
      previousThreadId: null,
      mainView: "thread",
      workerFocusView: null,
      workerFocusMessagesThreadId: null,
      workerToolPhases: undefined,
      workerFocusMessages: [],
      subagentFocusView: null,
      workflowAgentFocusView: null,
      workflowInspectorTabs: tabs?.threadId === threadId && tabs.collapsedWorkspacePath !== undefined ? tabs : null
      // skillGenerationByThread is NOT cleared here: each thread retains its own card
      // state so switching back to a thread shows the card exactly as it was left.
    })
  },

  deleteThread: async (
    threadId: string,
    options?: ThreadDeleteOptions & { deferDirectoryUpdate?: boolean }
  ) => {
    console.log("[Store] Deleting thread:", threadId)
    if (useThreadSearch.getState().navigation?.result.threadId === threadId) cancelThreadSearchNavigation()
    rendererDeletingThreadIds.add(threadId)
    markThreadDirectoryMutation(threadId)
    try {
      const result = await window.api.threads.delete(
        threadId,
        options?.requireIdle === undefined && options?.groupGuard === undefined && !options?.sidebarGuard
          ? undefined
          : { requireIdle: options?.requireIdle, groupGuard: options?.groupGuard, ...(options?.sidebarGuard ? { sidebarGuard: options.sidebarGuard } : {}), ...(options?.sidebarSession ? { sidebarSession: options.sidebarSession } : {}) }
      )
      if (result?.deletionError !== undefined) {
        for (const id of result.deletedSideThreadIds ?? []) retireRendererThread(id)
        throw new Error(result.deletionError)
      }
      console.log("[Store] Thread deleted from backend")
      applyCommittedThreadDeletion(threadId, options?.deferDirectoryUpdate, result?.deletedSideThreadIds)
      if (result?.deletedWork) applyCommittedBotWorkDeletion(result.deletedWork)
    } catch (error) {
      rendererDeletingThreadIds.delete(threadId)
      console.error("[Store] Failed to delete thread:", error)
      throw error
    }
  },

  finalizeThreadDeletions: (threadIds: Iterable<string>) => {
    const deletedIds = new Set(threadIds)
    if (deletedIds.size === 0) return
    set((state) => {
      const touchesDirectory = [...deletedIds].some(id => !isBtwThreadId(id))
      const threads = touchesDirectory ? state.threads.filter(thread => !deletedIds.has(thread.thread_id)) : state.threads
      const directoryChanged = threads.length !== state.threads.length
      let sideThreads: Map<string, Thread> | undefined
      for (const id of deletedIds) {
        if (!state.sideThreads.has(id)) continue
        sideThreads ??= new Map(state.sideThreads)
        sideThreads.delete(id)
      }
      const currentThreadDeleted =
        state.currentThreadId !== null && deletedIds.has(state.currentThreadId)
      const previousThreadDeleted =
        state.previousThreadId !== null && deletedIds.has(state.previousThreadId)
      const workerFocusDeleted = Boolean(
        state.workerFocusView && deletedIds.has(state.workerFocusView.threadId)
      )
      const subagentFocusDeleted = Boolean(
        state.subagentFocusView && deletedIds.has(state.subagentFocusView.threadId)
      )
      const workflowAgentFocusDeleted = Boolean(
        state.workflowAgentFocusView && deletedIds.has(state.workflowAgentFocusView.threadId)
      )
      const workflowInspectorTabsDeleted = Boolean(
        state.workflowInspectorTabs && deletedIds.has(state.workflowInspectorTabs.threadId)
      )
      if (
        !directoryChanged && !sideThreads &&
        !currentThreadDeleted &&
        !previousThreadDeleted &&
        !workerFocusDeleted &&
        !subagentFocusDeleted &&
        !workflowAgentFocusDeleted &&
        !workflowInspectorTabsDeleted
      ) {
        // Most ids in a large group are intentionally absent from the bounded
        // directory. Returning the same state prevents a no-op full-app render.
        return state
      }

      return {
        ...(directoryChanged ? { threads: adoptThreadDirectorySnapshot(threads) } : {}),
        ...(sideThreads ? { sideThreads } : {}),
        currentThreadId: currentThreadDeleted
          ? state.mainView === "harness"
            ? null
            : findFirstChatThread(threads)?.thread_id || null
          : state.currentThreadId,
        previousThreadId: previousThreadDeleted ? null : state.previousThreadId,
        ...(workerFocusDeleted
          ? {
              workerFocusView: null,
              workerFocusMessagesThreadId: null,
              workerToolPhases: undefined,
              workerFocusMessages: []
            }
          : {}),
        ...(subagentFocusDeleted ? { subagentFocusView: null } : {}),
        ...(workflowAgentFocusDeleted ? { workflowAgentFocusView: null } : {}),
        ...(workflowInspectorTabsDeleted ? { workflowInspectorTabs: null } : {})
      }
    })
  },

  updateThread: async (threadId: string, updates: Partial<Thread>, guard?: SidebarGuard) => {
    if (isThreadDeletionPending(threadId)) return
    if (isBtwThreadId(threadId)) {
      const updated = await window.api.threads.update(threadId, updates, guard)
      if (get().sideThreads.has(threadId)) get().addThreadSummary(updated)
      return
    }
    markThreadDirectoryMutation(threadId)
    const updated = await window.api.threads.update(threadId, updates, guard)
    if (isThreadDeletionPending(threadId)) return
    invalidateSidebarRow(threadId)
    set((state) => {
      const index = getThreadDirectoryIndex(state.threads).get(threadId)
      if (index === undefined) return state
      const threads = [...state.threads]
      threads[index] = updated
      return { threads: adoptThreadDirectorySnapshot(threads) }
    })
  },

  patchThreadMetadata: async (threadId: string, patch: ThreadMetadataPatch) => {
    if (isBtwThreadId(threadId)) {
      if (isThreadDeletionPending(threadId)) return
      const updated = await window.api.threads.patchMetadata(threadId, patch)
      if (get().sideThreads.has(threadId)) get().addThreadSummary(updated)
      return
    }
    markThreadDirectoryMutation(threadId)
    const updated = await window.api.threads.patchMetadata(threadId, patch)
    invalidateSidebarRow(threadId)
    set((state) => {
      const index = getThreadDirectoryIndex(state.threads).get(threadId)
      if (index === undefined) return state
      const threads = [...state.threads]
      threads[index] = updated
      return { threads: adoptThreadDirectorySnapshot(threads) }
    })
  },

  generateTitleForFirstMessage: async (
    threadId: string,
    content: string,
    skillName?: string,
    skillDescription?: string
  ) => {
    try {
      const generatedTitle = await window.api.threads.generateTitle(content, {
        threadId,
        skillName,
        skillDescription
      })
      await get().updateThread(threadId, { title: generatedTitle })
    } catch (error) {
      console.error("[Store] Failed to generate title:", error)
    }
  },

  // Model actions
  loadModels: async (force = false) => {
    const snapshot = await revalidateModelCatalog(force)
    set({ models: snapshot.models, providers: snapshot.providers })
  },

  loadProviders: async (force = false) => {
    const snapshot = await revalidateModelCatalog(force)
    set({ models: snapshot.models, providers: snapshot.providers })
  },

  // Panel actions
  setRightPanelTab: (tab: "todos" | "files" | "subagents") => {
    set({ rightPanelTab: tab })
  },

  setRightModule: (rightModule: RightModule) => {
    set({ rightModule })
  },

  requestOpenBrowserPanel: () => {
    set({
      rightModule: "browser",
      rightPanelCollapsed: false
    })
  },

  // Settings actions
  setSettingsOpen: (open: boolean) => {
    set({ settingsOpen: open })
  },

  setBrowserCdpConfig: (browserCdpConfig: BrowserCdpConfig) => {
    set({ browserCdpConfig })
  },

  setGitChangeNoticeEnabled: async (enabled: boolean) => {
    await window.electron.setGitChangeNoticeEnabled(enabled)
    set({
      gitChangeNoticeEnabled: enabled,
      ...(enabled ? {} : { gitChangeNoticePendingByThread: {} })
    })
  },

  loadGitChangeNoticeEnabled: async () => {
    try {
      const enabled = await window.electron.getGitChangeNoticeEnabled()
      set({
        gitChangeNoticeEnabled: enabled,
        ...(enabled ? {} : { gitChangeNoticePendingByThread: {} })
      })
    } catch (error) {
      console.warn("[Store] Failed to load Git change notice setting; using enabled:", error)
    }
  },

  setGitChangeNoticePending: (threadId: string, pending: boolean) => {
    set((state) => {
      if (pending && !state.gitChangeNoticeEnabled) return state
      if (state.gitChangeNoticePendingByThread[threadId] === pending) return state
      return {
        gitChangeNoticePendingByThread: {
          ...state.gitChangeNoticePendingByThread,
          [threadId]: pending
        }
      }
    })
  },

  setGitWorkspaceStatus: (threadId: string, isGit: boolean) => {
    set((state) => {
      if (state.gitWorkspaceByThread[threadId] === isGit) return state
      return { gitWorkspaceByThread: { ...state.gitWorkspaceByThread, [threadId]: isGit } }
    })
  },

  // Sidebar actions
  toggleSidebar: () => {
    set((state) => ({ sidebarCollapsed: !state.sidebarCollapsed }))
  },

  setSidebarCollapsed: (collapsed: boolean) => {
    set({ sidebarCollapsed: collapsed })
  },

  toggleRightPanel: () => {
    set((state) => ({ rightPanelCollapsed: !state.rightPanelCollapsed }))
  },

  setRightPanelCollapsed: (collapsed: boolean) => {
    set({ rightPanelCollapsed: collapsed })
  },

  requestOpenRightPanelSection: (threadId, target) => {
    set((state) => {
      const requestId = state.rightPanelWorkRequestSequence + 1
      return {
        rightPanelCollapsed: false,
        rightPanelWorkRequestSequence: requestId,
        rightPanelWorkRequest: { id: requestId, target, threadId }
      }
    })
  },

  requestOpenRightPanelSystemConstraints: (threadId) => get().requestOpenRightPanelSection(threadId, "systemConstraints"),
  requestOpenRightPanelAgents: (threadId) => get().requestOpenRightPanelSection(threadId, "agents"),

  consumeRightPanelWorkRequest: (requestId: number) => {
    set((state) =>
      state.rightPanelWorkRequest?.id === requestId ? { rightPanelWorkRequest: null } : {}
    )
  },

  openWorkerFocusView: (view) => {
    set({
      workerFocusView: view,
      workerFocusMessagesThreadId: view.workerThreadId,
      workerToolPhases: undefined,
      workerFocusMessages: [],
      workerFocusMessagesContentVersion: 0,
      subagentFocusView: null,
      workflowAgentFocusView: null,
      workflowInspectorTabs: null
    })
  },

  closeWorkerFocusView: () => {
    set({
      workerFocusView: null,
      workerFocusMessagesThreadId: null,
      workerToolPhases: undefined,
      workerFocusMessages: [],
      workerFocusMessagesContentVersion: 0
    })
  },

  openSubagentFocusView: (view) => {
    set({
      subagentFocusView: view,
      workerFocusView: null,
      workerFocusMessagesThreadId: null,
      workerToolPhases: undefined,
      workerFocusMessages: [],
      workflowAgentFocusView: null,
      workflowInspectorTabs: null
    })
  },

  closeSubagentFocusView: () => {
    set({ subagentFocusView: null })
  },

  openWorkflowAgentFocusView: (view, returnTo) => {
    // Mutually exclusive with the worker/subagent foci so only one stream panel shows.
    // The panel loads THIS agent on demand (live frames if running, the persisted sidecar
    // if finished) and releases it on switch/close, so only the agent you're viewing holds
    // memory.
    set((state) => {
      const prev = state.workflowAgentFocusView
      const source = returnTo && prev === returnTo.phase ? returnTo : undefined
      const compact = isCompactToolDisplayEnabled()
      const tabs = state.workflowInspectorTabs
      const remembered = compact && tabs?.threadId === view.threadId && tabs.collapsedWorkspacePath !== undefined ? tabs : null
      const savedAgent = remembered?.open.find((tab) => tab.id === workflowInspectorTabId(view))?.focus
      const origin = source ?? (savedAgent && savedAgent.kind === undefined ? savedAgent.returnTo : undefined)
      if (view.status === "running" && view.runStartedAtMs !== undefined && !view.finished) {
        view = { ...view, finished: {} }
      }
      const focus = compact && view.runStartedAtMs !== undefined
        ? { ...view, pinnedAttempt: true as const, returnTo: origin ?? view.returnTo }
        : origin ? { ...view, returnTo: origin } : view
      const inspector = compact ? addWorkflowInspectorTab(tabs, focus) : null
      const sourceTabId = source ? workflowInspectorTabId(source.phase) : undefined
      const sameAgent =
        !!prev &&
        prev.kind === undefined &&
        prev.threadId === view.threadId &&
        prev.runId === view.runId &&
        prev.agentIndex === view.agentIndex && prev.runStartedAtMs === view.runStartedAtMs
      return {
        workflowAgentFocusView: focus,
        workflowInspectorTabs: inspector && source ? {
          ...inspector,
          open: inspector.open.map((tab) => tab.id === sourceTabId ? { ...tab, focus: phaseWithRosterPosition(source) } : tab)
        } : inspector,
        // Reset to the loading state (`undefined`) only when switching to a DIFFERENT
        // agent. Re-clicking the SAME open agent keeps its loaded snapshot so it can't get
        // stuck on a stale "loading" note (the effect won't re-run for an unchanged key).
        ...(sameAgent ? {} : { workflowAgentFocusSnapshot: undefined }),
        workerFocusView: null,
        workerFocusMessagesThreadId: null,
        workerToolPhases: undefined,
        workerFocusMessages: [],
        subagentFocusView: null
      }
    })
  },

  openWorkflowPhaseFocusView: (view) => {
    set((state) => {
      let focus: WorkflowPhaseFocusView = { ...view, kind: "phase" }
      const compact = isCompactToolDisplayEnabled()
      const tabs = state.workflowInspectorTabs
      const remembered = compact && tabs?.threadId === view.threadId && tabs.collapsedWorkspacePath !== undefined ? tabs : null
      const phase = remembered?.open.find((tab) => tab.id === workflowInspectorTabId(focus))?.focus
      if (phase?.kind === "phase" && phase.rosterReturn &&
          (view.overview ? phase.overview : !phase.overview && phase.phase === view.phase)) {
        focus = { ...focus, rosterReturn: phase.rosterReturn }
      }
      return {
        workflowAgentFocusView: focus,
        workflowInspectorTabs: compact ? addWorkflowInspectorTab(tabs, focus) : null,
        workflowAgentFocusSnapshot: undefined,
        workerFocusView: null,
        workerFocusMessagesThreadId: null,
        workerToolPhases: undefined,
        workerFocusMessages: [],
        subagentFocusView: null
      }
    })
  },

  openWorkflowInspectorFile: (agent, workspacePath, path, replaceFile) => {
    set((state) => {
      const active = state.workflowAgentFocusView
      if (!active || !path || !isCompactToolDisplayEnabled()) return state
      if (replaceFile && (active !== replaceFile || replaceFile.workspacePath !== workspacePath)) return state
      const origin = replaceFile ? replaceFile.agent : active
      if (origin.kind !== undefined || origin.threadId !== agent.threadId ||
          workflowInspectorTabId(origin) !== workflowInspectorTabId(agent)) return state
      const platform = window.electron?.process?.platform ?? "linux"
      const resolved = compactWorkspaceRequestPath(path, workspacePath, platform)
      if (!resolved) return state

      const focus: WorkflowInspectorFileFocus = {
        kind: "file",
        slotId: replaceFile?.slotId ?? crypto.randomUUID(),
        navigation: replaceFile?.navigation ?? { workspacePath, query: "" },
        threadId: active.threadId,
        workspacePath,
        path: resolved.fullPath,
        name: resolved.fullPath.split("/").at(-1) || resolved.fullPath,
        agent: origin,
        reading: { mode: "preview", position: { scroll: { top: 0, left: 0 } } }
      }
      const saved = state.workflowInspectorTabs
      const tabs = saved?.threadId === active.threadId && saved.open.some((tab) => tab.id === workflowInspectorTabId(active))
        ? saved : addWorkflowInspectorTab(saved, active)
      const id = workflowInspectorTabId(focus)
      const open = tabs.open.find(tab => tab.id === id) ??
        tabs.open.find(tab => inspectorFileAt(tab, workspacePath, resolved.fullPath))
      if (replaceFile && open) {
        return { workflowAgentFocusView: open.focus, workflowAgentFocusSnapshot: undefined, workflowInspectorTabs: tabs }
      }
      const existing = open ?? tabs.closed.find((tab) => tab.id === id)
      // A file chosen from the launcher occupies a UUID-keyed slot. Adopt that
      // slot so Escape and the return action still lead back to this agent.
      if (open?.focus.kind === "new-tab" && open.focus.file) {
        focus.navigation = open.focus.navigation ?? focus.navigation
        focus.reading = open.focus.file.reading
        focus.slotId = open.id
      }
      if (existing?.focus.kind === "file") {
        focus.navigation = existing.focus.navigation
        focus.reading = existing.focus.reading
        if (!replaceFile || tabs.open.includes(existing)) focus.slotId = existing.focus.slotId
      }
      let next = addWorkflowInspectorTab(tabs, focus, existing?.openedAt)
      if (open && open.id !== id) {
        next = { ...next, open: tabs.open.map(tab => tab === open ? { ...open, id, focus } : tab) }
      } else if (replaceFile && !open) {
        const previousId = workflowInspectorTabId(replaceFile)
        next = { ...next, open: tabs.open.map((tab) => tab.id === previousId ? { ...tab, id, focus } : tab) }
      }
      return { workflowAgentFocusView: focus, workflowAgentFocusSnapshot: undefined, workflowInspectorTabs: next }
    })
  },

  openWorkflowInspectorReview: ({ threadId, filePath, workspacePathKind, intentId, turnFile }) => {
    const { workflowAgentFocusView: active, workflowInspectorTabs: tabs } = get()
    if (!turnFile || active?.threadId !== threadId || tabs?.threadId !== threadId || !isCompactToolDisplayEnabled()) return false

    const focus: WorkflowInspectorReviewFocus = {
      kind: "turn-review", threadId, request: { threadId, filePath, workspacePathKind, intentId, turnFile }, previewOwner: {}
    }
    const id = workflowInspectorTabId(focus)
    const previous = tabs.open.find((tab) => tab.id === id) ?? tabs.closed.find((tab) => tab.id === id)
    if (previous?.focus.kind === "turn-review") {
      focus.previewOwner = previous.focus.previewOwner
      if (!turnFile.choices && previous.focus.request.turnFile.choices) {
        focus.request.turnFile = { ...turnFile, choices: previous.focus.request.turnFile.choices }
      }
    }
    set({
      workflowAgentFocusView: focus,
      workflowAgentFocusSnapshot: undefined,
      workflowInspectorTabs: addWorkflowInspectorTab(tabs, focus, previous?.openedAt)
    })
    return true
  },

  openWorkflowInspectorSource: (request, workspacePath) => {
    const { threadId, filePath, workspacePathKind, intentId, turnFileSource } = request
    const { workflowAgentFocusView: active, workflowInspectorTabs: tabs } = get()
    if (!turnFileSource || request.turnFile || request.externalPreviewGrant || workspacePathKind !== "absolute" ||
        !workspacePath || active?.threadId !== threadId || tabs?.threadId !== threadId || !isCompactToolDisplayEnabled()) return false
    const platform = window.electron.process.platform
    const resolved = compactWorkspaceRequestPath(filePath, workspacePath, platform, "absolute")
    if (!resolved) return false

    const matchesFile = (tab: WorkflowInspectorTab) => inspectorFileAt(tab, workspacePath, resolved.fullPath)
    const previous = tabs.open.find(matchesFile) ?? tabs.closed.find(matchesFile)
    const sourceRequest = { threadId, filePath, workspacePathKind, intentId, turnFileSource }
    let focus: WorkflowInspectorFocus
    if (previous?.focus.kind === "file") {
      focus = { ...previous.focus, sourceRequest }
    } else if (previous?.focus.kind === "new-tab" && previous.focus.file) {
      focus = { ...previous.focus, file: { ...previous.focus.file, sourceRequest } }
    } else {
      focus = {
        kind: "new-tab", threadId, tabId: crypto.randomUUID(), resource: "files", navigation: { workspacePath, query: "" },
        file: { workspacePath, path: resolved.fullPath, sourceRequest, reading: { mode: "preview", position: { scroll: { top: 0, left: 0 } } } }
      }
    }
    set({
      workflowAgentFocusView: focus,
      workflowAgentFocusSnapshot: undefined,
      workflowInspectorTabs: addWorkflowInspectorTab(tabs, focus, previous?.openedAt)
    })
    return true
  },

  discardWorkflowInspectorFiles: (workspacePath) => {
    set((state) => {
      const tabs = state.workflowInspectorTabs
      if (!tabs) return state
      const keep = ({ focus }: WorkflowInspectorTab) => {
        const file = focus.kind === "file" ? focus : focus.kind === "new-tab" ? focus.file : undefined
        return !file || file.workspacePath === workspacePath
      }
      const open = tabs.open.filter(keep)
      const closed = tabs.closed.filter(keep)
      if (open.length === tabs.open.length && closed.length === tabs.closed.length) return state

      const remaining = { ...tabs, open, closed }
      const focus = state.workflowAgentFocusView
      if (!focus || focus.threadId !== tabs.threadId || open.some(tab => tab.id === workflowInspectorTabId(focus))) {
        return { workflowInspectorTabs: remaining }
      }
      const next = nextWorkflowInspectorFocus(tabs.open, open, focus)
      return {
        workflowAgentFocusView: next,
        workflowAgentFocusSnapshot: undefined,
        workflowInspectorTabs: open.length ? remaining : addWorkflowInspectorTab(remaining, next)
      }
    })
  },

  closeWorkflowAgentFocusView: () => {
    set({ workflowAgentFocusView: null, workflowAgentFocusSnapshot: null, workflowInspectorTabs: null })
  },

  collapseWorkflowInspector: (workspacePath) => {
    set((state) => {
      const tabs = state.workflowInspectorTabs
      if (!tabs || state.workflowAgentFocusView?.threadId !== tabs.threadId) return state
      return {
        workflowAgentFocusView: null,
        workflowAgentFocusSnapshot: null,
        workflowInspectorTabs: { ...tabs, collapsedWorkspacePath: workspacePath }
      }
    })
  },

  discardCollapsedWorkflowInspector: (threadId, workspacePath) => {
    set((state) => {
      const tabs = state.workflowInspectorTabs
      if (tabs?.threadId !== threadId || tabs.collapsedWorkspacePath === undefined ||
          tabs.collapsedWorkspacePath === workspacePath) return state
      return { workflowInspectorTabs: null }
    })
  },

  backToWorkflowInspectorPhase: () => {
    const focus = get().workflowAgentFocusView
    if (focus?.kind === undefined && focus?.returnTo) {
      get().openWorkflowPhaseFocusView(phaseWithRosterPosition(focus.returnTo))
    } else {
      get().closeWorkflowAgentFocusView()
    }
  },

  setWorkflowInspectorResource: (threadId, resource, target, workspacePath, browserThreadId, browserPanelWidth) => {
    set((state) => {
      const active = state.workflowAgentFocusView
      const saved = state.workflowInspectorTabs
      if (active?.threadId !== threadId || saved?.threadId !== threadId || !isCompactToolDisplayEnabled()) return state
      const launcher = active.kind === "new-tab" ? active : undefined
      if (!resource && !launcher) return state
      const matchesResource = ({ focus }: WorkflowInspectorTab) => focus.kind === "new-tab" && focus.resource === resource
      const singleton = resource === "browser" || resource === "git"
      const existing = singleton ? saved.open.find(matchesResource)?.focus : undefined
      const previous = singleton ? saved.closed.find(matchesResource)?.focus : undefined
      const reusable = !launcher?.resource || !resource || launcher.resource === resource ? launcher : undefined
      const slot = existing?.kind === "new-tab" ? existing : previous?.kind === "new-tab" ? previous : reusable
      const focus: WorkflowInspectorNewTabFocus = { kind: "new-tab", threadId, tabId: slot?.tabId ?? crypto.randomUUID(), resource }
      if (resource === "browser") {
        focus.url = target ?? (existing?.kind === "new-tab" ? existing.url : undefined)
        focus.browserThreadId = browserThreadId ?? threadId
        focus.browserPanelWidth = browserPanelWidth ?? (launcher?.resource === "browser" &&
          launcher.browserThreadId === focus.browserThreadId ? launcher.browserPanelWidth : undefined)
      }
      if (resource === "files") {
        focus.navigation = slot?.navigation && slot.navigation.workspacePath === workspacePath
          ? slot.navigation : { workspacePath: workspacePath ?? null, query: "" }
      }
      if (resource === "files" && target) {
        if (!workspacePath) return state
        const platform = window.electron?.process?.platform ?? "linux"
        const resolved = compactWorkspaceRequestPath(target, workspacePath, platform)
        if (!resolved) return state
        const open = saved.open.find(tab => inspectorFileAt(tab, workspacePath, resolved.fullPath))
        if (open) {
          const tabs = launcher && !launcher.resource
            ? { ...saved, open: saved.open.filter(tab => tab.id !== launcher.tabId) } : saved
          return { workflowAgentFocusView: open.focus, workflowInspectorTabs: tabs, workflowAgentFocusSnapshot: undefined }
        }
        focus.file = { workspacePath, path: resolved.fullPath, reading: { mode: "preview", position: { scroll: { top: 0, left: 0 } } } }
      }
      const tabs = launcher && !launcher.resource && launcher.tabId !== focus.tabId
        ? { ...saved, open: saved.open.filter(tab => tab.id !== launcher.tabId) } : saved
      return { workflowAgentFocusView: focus, workflowInspectorTabs: addWorkflowInspectorTab(tabs, focus), workflowAgentFocusSnapshot: undefined }
    })
  },

  clearWorkflowInspectorBrowserUrl: (threadId, url) => {
    set((state) => {
      const current = state.workflowAgentFocusView
      if (current?.kind !== "new-tab" || current.threadId !== threadId || current.resource !== "browser" || current.url !== url) return state
      const focus = { ...current, url: undefined }
      return { workflowAgentFocusView: focus, workflowInspectorTabs: addWorkflowInspectorTab(state.workflowInspectorTabs, focus) }
    })
  },

  clearWorkflowInspectorBrowserWidth: (threadId) => {
    set((state) => {
      const current = state.workflowAgentFocusView
      if (current?.kind !== "new-tab" || current.threadId !== threadId || current.browserPanelWidth === undefined) return state
      const focus = { ...current, browserPanelWidth: undefined }
      return { workflowAgentFocusView: focus, workflowInspectorTabs: addWorkflowInspectorTab(state.workflowInspectorTabs, focus) }
    })
  },

  openWorkflowInspectorNewTab: () => {
    set((state) => {
      const threadId = state.workflowAgentFocusView?.threadId
      if (!threadId || !isCompactToolDisplayEnabled()) return state
      const focus: WorkflowInspectorNewTabFocus = { kind: "new-tab", threadId, tabId: crypto.randomUUID() }
      return { workflowAgentFocusView: focus, workflowAgentFocusSnapshot: undefined,
        workflowInspectorTabs: addWorkflowInspectorTab(state.workflowInspectorTabs, focus) }
    })
  },

  selectWorkflowInspectorTab: (id) => {
    set((state) => {
      const tabs = state.workflowInspectorTabs
      if (!tabs || state.workflowAgentFocusView?.threadId !== tabs.threadId) return state
      const tab = tabs.open.find((entry) => entry.id === id)
      if (!tab || workflowInspectorTabId(state.workflowAgentFocusView) === id) return state
      return { workflowAgentFocusView: tab.focus, workflowAgentFocusSnapshot: undefined }
    })
  },

  reorderWorkflowInspectorTabs: (threadId, fromId, toId) => {
    set((state) => {
      const tabs = state.workflowInspectorTabs
      if (tabs?.threadId !== threadId || state.workflowAgentFocusView?.threadId !== threadId) return state
      const from = tabs.open.findIndex((tab) => tab.id === fromId)
      const to = tabs.open.findIndex((tab) => tab.id === toId)
      if (from < 0 || to < 0 || from === to) return state
      const open = [...tabs.open]
      const [moved] = open.splice(from, 1)
      open.splice(to, 0, moved)
      return { workflowInspectorTabs: { ...tabs, open } }
    })
  },

  closeWorkflowInspectorTab: (id, workspacePath) => get().closeWorkflowInspectorTabs([id], workspacePath),

  closeWorkflowInspectorTabs: (ids, workspacePath = null) => {
    set((state) => {
      const tabs = state.workflowInspectorTabs
      const focus = state.workflowAgentFocusView
      if (!tabs || (focus ? focus.threadId !== tabs.threadId : tabs.collapsedWorkspacePath === undefined)) return state
      const closing = new Set(ids)
      const removed = tabs.open.filter((tab) => closing.has(tab.id))
      if (!removed.length) return state
      const open = tabs.open.filter((tab) => !closing.has(tab.id))
      const closedAt = Date.now()
      const closed = [...removed.filter((tab) => tab.focus.kind !== "new-tab" || tab.focus.resource)
        .map((tab) => ({ ...tab, closedAt })), ...tabs.closed].slice(0, 20)
      const remaining = { ...tabs, open, closed }
      if (!focus || !closing.has(workflowInspectorTabId(focus))) return { workflowInspectorTabs: remaining }
      if (!open.length) {
        return {
          workflowInspectorTabs: { ...remaining, collapsedWorkspacePath: workspacePath },
          workflowAgentFocusView: null,
          workflowAgentFocusSnapshot: null
        }
      }
      return {
        workflowInspectorTabs: remaining,
        workflowAgentFocusView: nextWorkflowInspectorFocus(tabs.open, open, focus),
        workflowAgentFocusSnapshot: undefined
      }
    })
  },

  reopenWorkflowInspectorTab: (id) => {
    set((state) => {
      const tabs = state.workflowInspectorTabs
      if (!tabs || state.workflowAgentFocusView?.threadId !== tabs.threadId) return state
      const tab = tabs.closed.find((entry) => entry.id === id)
      if (!tab) return state
      return { workflowAgentFocusView: tab.focus, workflowAgentFocusSnapshot: undefined,
        workflowInspectorTabs: addWorkflowInspectorTab(tabs, tab.focus, tab.openedAt) }
    })
  },

  saveWorkflowInspectorPhasePosition: (focus, position) => {
    set((state) => {
      const tabs = state.workflowInspectorTabs
      if (tabs?.threadId !== focus.threadId) return state
      const updatePosition = <T extends WorkflowInspectorTab>(tab: T): T =>
        tab.focus === focus ? { ...tab, focus: { ...focus, rosterReturn: position } } : tab
      if (!tabs.open.some((tab) => tab.focus === focus) && !tabs.closed.some((tab) => tab.focus === focus)) return state
      return { workflowInspectorTabs: { ...tabs, open: tabs.open.map(updatePosition), closed: tabs.closed.map(updatePosition) } }
    })
  },

  setWorkflowAgentFocusSnapshot: (snapshot) => {
    set({ workflowAgentFocusSnapshot: snapshot })
  },

  appendWorkerFocusMessage: (workerThreadId, message) => {
    get().appendWorkerFocusMessages(workerThreadId, [message])
  },

  appendWorkerFocusMessages: (workerThreadId, messages, options) => {
    if (messages.length === 0) return
    set((state) => {
      if (state.workerFocusView?.workerThreadId !== workerThreadId) return {}
      const existingMessages =
        state.workerFocusMessagesThreadId === workerThreadId ? state.workerFocusMessages : []
      const fastTailMessages =
        !options?.orderedSnapshot &&
        messages.length === 1 &&
        normalizedWorkerFocusMessageArrays.has(existingMessages)
          ? mergeWorkerFocusTailUpdate(existingMessages, messages[0])
          : undefined
      if (fastTailMessages) {
        return {
          workerFocusMessagesThreadId: workerThreadId,
          workerFocusMessages: rememberNormalizedWorkerFocusMessages(fastTailMessages),
          workerFocusMessagesContentVersion: state.workerFocusMessagesContentVersion + 1
        }
      }
      const normalizedExistingMessages = normalizeCompleteMessageIds(
        enrichWorkerProviderIdentities(existingMessages, messages)
      )
      const normalizedMessages = options?.orderedSnapshot
        ? normalizeCompleteMessageIds(
            normalizeMessageRoleCollisionIds(normalizedExistingMessages, messages)
          )
        : normalizeAppendedMessageIds(normalizedExistingMessages, messages, {
            preserveWorkerSnapshotIdentities: true
          })

      const next = [...normalizedExistingMessages]
      const earlierAliasToolCalls = new Map<Message, readonly ToolCall[]>()
      const existingUserCount = normalizedExistingMessages.filter(
        (message) => message.role === "user"
      ).length
      const incomingUserCount = normalizedMessages.filter(
        (message) => message.role === "user"
      ).length
      const alignOrderedUserWindows =
        options?.orderedSnapshot && existingUserCount > 0 && incomingUserCount > 0
      const alignedTurnCount = Math.max(existingUserCount, incomingUserCount)
      const defaultIncomingTurnKeys = alignOrderedUserWindows
        ? relativeWorkerTurnKeys(normalizedMessages, alignedTurnCount - incomingUserCount)
        : workerTurnKeys(
            normalizedMessages,
            options?.orderedSnapshot
              ? WORKER_PRE_USER_TURN_KEY
              : latestWorkerTurnKey(normalizedExistingMessages)
          )
      const existingAlignedTurnKeys = relativeWorkerTurnKeys(
        normalizedExistingMessages,
        alignedTurnCount - existingUserCount
      )
      let alignedExistingUserTurnKey: string | undefined
      const incomingTurnKeys = defaultIncomingTurnKeys.map((turnKey, index) => {
        const message = normalizedMessages[index]
        if (message.role === "user") {
          const scopedTurn = parseWorkerTurnScopedId(message.id)?.turn
          const explicitOccurrenceExistingUserIndex = findExplicitWorkerUserOccurrenceIndex(
            normalizedExistingMessages,
            message
          )
          const incomingOccurrence = getMessageProviderOccurrence(message)
          const exactExistingUserIndex = normalizedExistingMessages.findIndex(
            (existing) =>
              existing.role === "user" &&
              existing.id === message.id &&
              (incomingOccurrence === undefined ||
                (getMessageProviderOccurrence(existing) ?? 1) === incomingOccurrence)
          )
          alignedExistingUserTurnKey =
            scopedTurn !== undefined
              ? `__cmb-worker-turn-${scopedTurn}__`
              : explicitOccurrenceExistingUserIndex !== undefined
                ? existingAlignedTurnKeys[explicitOccurrenceExistingUserIndex]
                : exactExistingUserIndex >= 0
                  ? existingAlignedTurnKeys[exactExistingUserIndex]
                  : undefined
        }
        return alignedExistingUserTurnKey ?? turnKey
      })
      const nextInitialTurnKey =
        options?.orderedSnapshot &&
        !normalizedExistingMessages.some((message) => message.role === "user")
          ? (incomingTurnKeys.at(-1) ?? WORKER_PRE_USER_TURN_KEY)
          : WORKER_PRE_USER_TURN_KEY
      const nextTurnKeys = alignOrderedUserWindows
        ? relativeWorkerTurnKeys(next, alignedTurnCount - existingUserCount)
        : workerTurnKeys(next, nextInitialTurnKey)
      const incomingResolvedIndexes: number[] = []
      // The transport has already reconciled aliases within a full snapshot.
      // Each remaining row must claim a separate slot even when text matches.
      const claimed = options?.orderedSnapshot ? new Set<number>() : undefined
      const explicitSnapshotUpgrade =
        options?.orderedSnapshot &&
        normalizedMessages.some((message) => message.worker_provider_identity)
      const incomingIds = explicitSnapshotUpgrade
        ? new Set(normalizedMessages.map((message) => message.id))
        : undefined
      const legacySnapshotSlots = new Map<string, number | null>()
      const availableIndex = (index: number | undefined): number | undefined =>
        index !== undefined && !claimed?.has(index) ? index : undefined
      const indexById = new Map(next.map((item, index) => [item.id, index]))
      const indexesByOccurrence = new Map<string, Set<number>>()
      const indexOccurrence = (message: Message, turnKey: string, index: number): void => {
        const key = workerOccurrenceKey(message, turnKey)
        const indexes = indexesByOccurrence.get(key) ?? new Set<number>()
        indexes.add(index)
        indexesByOccurrence.set(key, indexes)
      }
      const liveSignatureMatches = createWorkerSignatureMatches(next)
      const snapshotSignatureMatches = createWorkerSignatureMatches(next)
      const incomingLiveCountsBySignature = new Map<string, number>()
      const incomingSnapshotCountsBySignature = new Map<string, number>()
      const repeatedIncomingTransportIdentities = repeatedWorkerTransportIdentityKeys(
        normalizedMessages,
        incomingTurnKeys
      )
      const reservedExistingIndexByIncomingIndex = new Map<number, number>()
      const reservedIncomingIndexByExistingIndex = new Map<number, number>()
      const repeatedIdentitiesWithReservations = new Set<string>()
      for (const identityKey of repeatedIncomingTransportIdentities) {
        const incomingIndexes = normalizedMessages.flatMap((message, index) =>
          workerTransportIdentityKey(message, incomingTurnKeys[index]) === identityKey
            ? [index]
            : []
        )
        const existingIndexes = next.flatMap((message, index) =>
          workerTransportIdentityKey(message, nextTurnKeys[index]) === identityKey ? [index] : []
        )
        const usedIncomingIndexes = new Set<number>()
        const reservedExistingIndexes = new Set<number>()
        for (const existingIndex of existingIndexes) {
          const existingSignature = workerFocusMessageSignature(next[existingIndex])
          if (!existingSignature) continue
          const matchingIncomingIndexes = incomingIndexes.filter(
            (incomingIndex) =>
              !usedIncomingIndexes.has(incomingIndex) &&
              workerProviderOccurrencesCompatible(
                next[existingIndex],
                normalizedMessages[incomingIndex]
              ) &&
              workerFocusMessageSignature(normalizedMessages[incomingIndex]) === existingSignature
          )
          if (matchingIncomingIndexes.length !== 1) continue
          const incomingIndex = matchingIncomingIndexes[0]
          reservedExistingIndexByIncomingIndex.set(incomingIndex, existingIndex)
          reservedIncomingIndexByExistingIndex.set(existingIndex, incomingIndex)
          usedIncomingIndexes.add(incomingIndex)
          reservedExistingIndexes.add(existingIndex)
          repeatedIdentitiesWithReservations.add(identityKey)
        }
        for (const existingIndex of existingIndexes) {
          if (reservedExistingIndexes.has(existingIndex)) continue
          const matchingIncomingIndexes = incomingIndexes.filter(
            (incomingIndex) =>
              !usedIncomingIndexes.has(incomingIndex) &&
              areWorkerMessagesCompatibleForOccurrenceReservation(
                next[existingIndex],
                normalizedMessages[incomingIndex]
              )
          )
          if (matchingIncomingIndexes.length !== 1) continue
          const incomingIndex = matchingIncomingIndexes[0]
          reservedExistingIndexByIncomingIndex.set(incomingIndex, existingIndex)
          reservedIncomingIndexByExistingIndex.set(existingIndex, incomingIndex)
          usedIncomingIndexes.add(incomingIndex)
          reservedExistingIndexes.add(existingIndex)
          repeatedIdentitiesWithReservations.add(identityKey)
        }
      }
      normalizedMessages.forEach((message, index) => {
        const signature = workerTurnSignatureKey(
          incomingTurnKeys[index],
          workerFocusMessageSignature(message)
        )
        if (isWorkerNonSnapshotMessageId(message.id)) {
          incrementSignatureCount(incomingLiveCountsBySignature, signature)
        }
        if (isWorkerSnapshotMessageId(message.id)) {
          incrementSignatureCount(incomingSnapshotCountsBySignature, signature)
        }
      })
      next.forEach((item, index) => {
        indexOccurrence(item, nextTurnKeys[index], index)
        if (
          incomingIds &&
          !incomingIds.has(item.id) &&
          !item.worker_provider_identity &&
          isWorkerSnapshotMessageId(item.id)
        ) {
          // A real row still present by its fallback ID owns that slot even
          // if the incoming frame lists an identified row with equal prose first.
          const slotKey = workerSnapshotSlotKey(item, nextTurnKeys[index])
          if (slotKey) {
            legacySnapshotSlots.set(slotKey, legacySnapshotSlots.has(slotKey) ? null : index)
          }
        }
        const signature = workerTurnSignatureKey(
          nextTurnKeys[index],
          workerFocusMessageSignature(item)
        )
        if (!signature) return
        const matches = isWorkerSnapshotMessageId(item.id)
          ? snapshotSignatureMatches
          : liveSignatureMatches
        matches.add(signature, index)
      })

      normalizedMessages.forEach((message, messageIndex) => {
        const turnKey = incomingTurnKeys[messageIndex]
        const transportIdentityKey = workerTransportIdentityKey(message, turnKey)
        const reservedExistingIndex = availableIndex(
          reservedExistingIndexByIncomingIndex.get(messageIndex)
        )
        const useRepeatedOccurrenceReservation =
          repeatedIdentitiesWithReservations.has(transportIdentityKey)
        const occupiedIndex = indexById.get(message.id)
        const exactExistingIndex = availableIndex(occupiedIndex)
        const incomingProviderOccurrence = getMessageProviderOccurrence(message)
        const explicitMatches =
          incomingProviderOccurrence === undefined
            ? undefined
            : indexesByOccurrence.get(workerOccurrenceKey(message, turnKey))
        const rawExplicitOccurrenceExistingIndex =
          explicitMatches?.size === 1
            ? availableIndex(explicitMatches.values().next().value)
            : undefined
        const explicitOccurrenceReservationOwner =
          rawExplicitOccurrenceExistingIndex === undefined
            ? undefined
            : reservedIncomingIndexByExistingIndex.get(rawExplicitOccurrenceExistingIndex)
        const explicitOccurrenceExistingIndex =
          explicitOccurrenceReservationOwner === undefined ||
          explicitOccurrenceReservationOwner === messageIndex
            ? rawExplicitOccurrenceExistingIndex
            : undefined
        const exactIndexIsReservedForAnotherIncoming =
          exactExistingIndex !== undefined &&
          reservedIncomingIndexByExistingIndex.get(exactExistingIndex) !== undefined &&
          reservedIncomingIndexByExistingIndex.get(exactExistingIndex) !== messageIndex
        const compatibleExactExistingIndex =
          exactExistingIndex !== undefined &&
          !exactIndexIsReservedForAnotherIncoming &&
          sameWorkerRoleAndToolCall(next[exactExistingIndex], message) &&
          compatibleWorkerProviderIdentity(next[exactExistingIndex], message) &&
          (getMessageProviderOccurrence(next[exactExistingIndex]) === undefined ||
            getMessageProviderOccurrence(next[exactExistingIndex]) === incomingProviderOccurrence)
            ? exactExistingIndex
            : undefined
        const signature = workerTurnSignatureKey(turnKey, workerFocusMessageSignature(message))
        const legacySlotKey =
          legacySnapshotSlots.size > 0 && message.worker_provider_identity
            ? workerSnapshotSlotKey(message, turnKey)
            : undefined
        const legacySlotIndex = legacySlotKey
          ? (legacySnapshotSlots.get(legacySlotKey) ?? undefined)
          : undefined
        const existingIndex =
          incomingProviderOccurrence !== undefined
            ? (explicitOccurrenceExistingIndex ??
              reservedExistingIndex ??
              compatibleExactExistingIndex ??
              availableIndex(legacySlotIndex))
            : useRepeatedOccurrenceReservation
              ? (reservedExistingIndex ??
                (!exactIndexIsReservedForAnotherIncoming ? exactExistingIndex : undefined))
              : (exactExistingIndex ??
                findSameWorkerTransportIdentityIndex(
                  next,
                  message,
                  nextTurnKeys,
                  turnKey,
                  claimed
                ) ??
                (signature && isWorkerSnapshotMessageId(message.id)
                  ? liveSignatureMatches.take(
                      signature,
                      incomingSnapshotCountsBySignature,
                      message,
                      claimed
                    )
                  : undefined) ??
                (signature && isWorkerNonSnapshotMessageId(message.id)
                  ? snapshotSignatureMatches.take(
                      signature,
                      incomingLiveCountsBySignature,
                      message,
                      claimed
                    )
                  : undefined) ??
                findCompatibleWorkerReplayIndex(next, message, nextTurnKeys, turnKey, claimed) ??
                findSameWorkerAssistantTextIndex(next, message, nextTurnKeys, turnKey, claimed))
        if (existingIndex === undefined) {
          const appendedMessage = ensureUniqueWorkerMessageId(next, message)
          indexById.set(appendedMessage.id, next.length)
          indexOccurrence(appendedMessage, turnKey, next.length)
          incomingResolvedIndexes.push(next.length)
          claimed?.add(next.length)
          next.push(appendedMessage)
          nextTurnKeys.push(turnKey)
          if (signature) {
            const matches = isWorkerSnapshotMessageId(appendedMessage.id)
              ? snapshotSignatureMatches
              : liveSignatureMatches
            matches.add(signature, next.length - 1)
          }
          return
        }

        const existing = next[existingIndex]
        const incomingIdIsOccupied =
          occupiedIndex !== undefined &&
          occupiedIndex !== existingIndex &&
          next[occupiedIndex].id === message.id
        const id =
          useRepeatedOccurrenceReservation && !incomingIdIsOccupied ? message.id : existing.id
        const incomingDefinesRepeatedOccurrence =
          repeatedIncomingTransportIdentities.has(workerTransportIdentityKey(message, turnKey)) &&
          !useRepeatedOccurrenceReservation
        const merged: Message = {
          ...existing,
          ...message,
          id,
          worker_provider_wire_ids: mergeWorkerProviderWireIds(
            existing.worker_provider_wire_ids,
            message.worker_provider_wire_ids
          ),
          content: resolveWorkerFocusContent(
            existing,
            message,
            options?.orderedSnapshot === true,
            incomingDefinesRepeatedOccurrence
          ),
          reasoning: incomingDefinesRepeatedOccurrence
            ? message.reasoning
            : (message.reasoning ?? existing.reasoning),
          tool_calls: incomingDefinesRepeatedOccurrence
            ? message.tool_calls
              ? mergeWorkerToolCalls(existing.tool_calls, message.tool_calls)
              : undefined
            : mergeWorkerToolCalls(existing.tool_calls, message.tool_calls),
          tool_call_id: incomingDefinesRepeatedOccurrence
            ? message.tool_call_id
            : (message.tool_call_id ?? existing.tool_call_id),
          name: incomingDefinesRepeatedOccurrence ? message.name : (message.name ?? existing.name),
          status: incomingDefinesRepeatedOccurrence
            ? message.status
            : (message.status ?? existing.status),
          is_error: incomingDefinesRepeatedOccurrence
            ? message.is_error
            : (message.is_error ?? existing.is_error)
        }
        next[existingIndex] = applyWorkerToolCallSnapshot(
          existing,
          message,
          merged,
          earlierAliasToolCalls
        )
        const existingTurnKey = nextTurnKeys[existingIndex]
        const priorOccurrenceKey = workerOccurrenceKey(existing, existingTurnKey)
        const updated = next[existingIndex]
        if (workerOccurrenceKey(updated, existingTurnKey) !== priorOccurrenceKey) {
          indexesByOccurrence.get(priorOccurrenceKey)?.delete(existingIndex)
          indexOccurrence(updated, existingTurnKey, existingIndex)
        }
        indexById.set(id, existingIndex)
        if (!incomingIdIsOccupied) indexById.set(message.id, existingIndex)
        incomingResolvedIndexes.push(existingIndex)
        claimed?.add(existingIndex)
      })
      const orderedMessages = options?.orderedSnapshot
        ? reorderWorkerFocusMessagesByIncomingOrder(next, incomingResolvedIndexes, nextTurnKeys)
        : next
      const prunedMessages = pruneWorkerFocusMessages(
        restoreSnapshotAliasCallsWithResults(
          orderWorkerFocusMessagesByScopedTurn(orderedMessages),
          earlierAliasToolCalls
        )
      )
      return {
        workerFocusMessagesThreadId: workerThreadId,
        workerFocusMessages: rememberNormalizedWorkerFocusMessages(prunedMessages),
        workerFocusMessagesContentVersion: state.workerFocusMessagesContentVersion + 1
      }
    })
  },

  // Claude Code actions
  setShowClaudeCodeView: (show: boolean) => {
    if (show) {
      // 保存当前线程 ID，切回时恢复；如果已有保存的（如从看板过来），不覆盖
      const prev = get().previousThreadId || get().currentThreadId
      set({
        showClaudeCodeView: true,
        showKanbanView: false,
        showHarnessBoardView: false,
        showCustomizeView: false,
        showDashboardView: false,
        mainView: "claudecode",
        previousThreadId: prev,
        currentThreadId: null,
        workerFocusView: null,
        workerFocusMessagesThreadId: null,
        workerToolPhases: undefined,
        workerFocusMessages: [],
        subagentFocusView: null,
        workflowAgentFocusView: null,
        workflowInspectorTabs: null
      })
    } else {
      const restored = get().previousThreadId
      const currentThreadId = resolveChatThreadId(get().threads, restored)
      set({
        showClaudeCodeView: false,
        mainView: "thread",
        currentThreadId,
        previousThreadId: null
      })
    }
  },

  // Dashboard actions
  loadDashboardAllowed: async () => {
    const accountRevision = get().accountRevision
    const allowed = await window.api.dashboard.isAllowed().catch(() => false)
    const state = get()
    if (state.accountRevision !== accountRevision) return
    set({
      dashboardAllowed: allowed,
      ...(allowed
        ? {}
        : {
            showDashboardView: false,
            ...(state.mainView === "dashboard"
              ? {
                  mainView: "thread" as const,
                  currentThreadId: resolveChatThreadId(state.threads, state.previousThreadId),
                  previousThreadId: null
                }
              : {})
          })
    })
  },

  setShowDashboardView: (show: boolean) => {
    if (show && get().dashboardAllowed !== true) return
    if (show) {
      const prev = get().previousThreadId || get().currentThreadId
      set({
        showDashboardView: true,
        showClaudeCodeView: false,
        showKanbanView: false,
        showHarnessBoardView: false,
        showCustomizeView: false,
        mainView: "dashboard",
        previousThreadId: prev,
        currentThreadId: null,
        workerFocusView: null,
        workerFocusMessagesThreadId: null,
        workerToolPhases: undefined,
        workerFocusMessages: [],
        subagentFocusView: null,
        workflowAgentFocusView: null,
        workflowInspectorTabs: null
      })
    } else {
      const restored = get().previousThreadId
      const currentThreadId = resolveChatThreadId(get().threads, restored)
      set({
        showDashboardView: false,
        mainView: "thread",
        currentThreadId,
        previousThreadId: null
      })
    }
  },

  // Kanban actions
  setShowKanbanView: (show: boolean) => {
    if (show) {
      // 保存当前线程（如果有且没有已保存的）
      const prev = get().previousThreadId || get().currentThreadId
      set({
        showKanbanView: true,
        showHarnessBoardView: false,
        showCustomizeView: false,
        showClaudeCodeView: false,
        showDashboardView: false,
        mainView: "kanban",
        currentThreadId: null,
        previousThreadId: prev,
        workerFocusView: null,
        workerFocusMessagesThreadId: null,
        workerToolPhases: undefined,
        workerFocusMessages: [],
        subagentFocusView: null,
        workflowAgentFocusView: null,
        workflowInspectorTabs: null
      })
    } else {
      const restored = get().previousThreadId
      const currentThreadId = resolveChatThreadId(get().threads, restored)
      set({
        showKanbanView: false,
        mainView: "thread",
        currentThreadId,
        previousThreadId: null
      })
    }
  },

  setShowSubagentsInKanban: (show: boolean) => {
    set({ showSubagentsInKanban: show })
  },

  setShowDesignView: (show) => {
    get().setMainView(show ? "design" : "thread")
  },

  // Harness board actions
  setShowHarnessBoardView: (show: boolean) => {
    if (show) {
      const prev = get().previousThreadId || get().currentThreadId
      set({
        showHarnessBoardView: true,
        showKanbanView: false,
        showCustomizeView: false,
        showClaudeCodeView: false,
        showDashboardView: false,
        mainView: "harness",
        currentThreadId: null,
        previousThreadId: prev,
        workerFocusView: null,
        workerFocusMessagesThreadId: null,
        workerToolPhases: undefined,
        workerFocusMessages: [],
        subagentFocusView: null,
        workflowAgentFocusView: null,
        workflowInspectorTabs: null
      })
    } else {
      const restored = get().previousThreadId
      const chatThreadId = resolveChatThreadId(get().threads, restored)
      set({
        showHarnessBoardView: false,
        mainView: "thread",
        currentThreadId: chatThreadId,
        previousThreadId: null
      })
    }
  },

  setShowCustomizeView: (show: boolean, tab?: string, section?: string) => {
    // Keep legacy callers working after these panels moved out of settings.
    if (show && (tab === "scheduled" || tab === "market")) {
      get().setMainView(tab)
      return
    }
    // Settings covers the current workspace; closing it does not navigate.
    set({
      showCustomizeView: show,
      customizeInitialTab: show ? (tab ?? null) : null,
      customizeInitialSection: show ? (section ?? null) : null
    })
  },

  setMarketInitialSkillCategory: (category) => {
    set({ marketInitialSkillCategory: category })
  },

  setMarketInitialSkillSearchQuery: (query) => {
    set({ marketInitialSkillSearchQuery: query })
  },

  setMarketInitialSkillDetailName: (name) => {
    set({ marketInitialSkillDetailName: name })
  },

  setMarketInitialSkillFilters: (filters) => {
    set({ marketInitialSkillFilters: filters })
  },

  setMarketInitialTab: (tab) => {
    set({ marketInitialTab: tab })
  },

  openNewDesignFromMarket: (systemLocalId = null) => {
    set((state) => ({
      designMarketCreateNonce: state.designMarketCreateNonce + 1,
      designMarketPendingCreate: { systemLocalId }
    }))
  },

  consumeDesignMarketPendingCreate: (nonce) => {
    if (get().designMarketCreateNonce !== nonce) return null
    const pending = get().designMarketPendingCreate
    if (pending) set({ designMarketPendingCreate: null })
    return pending
  },

  setMainView: (view) => {
    if (view === "design-market") {
      set({
        mainView: "market",
        marketInitialTab: "design",
        showCustomizeView: false,
        showKanbanView: false,
        showHarnessBoardView: false,
        showClaudeCodeView: false,
        showDashboardView: false,
        customizeInitialTab: null,
        customizeInitialSection: null,
        workerFocusView: null,
        workerFocusMessagesThreadId: null,
        workerToolPhases: undefined,
        workerFocusMessages: [],
        subagentFocusView: null,
        workflowAgentFocusView: null,
        workflowInspectorTabs: null
      })
      return
    }
    if (view === "scheduled" || view === "market" || view === "bots") {
      set({
        mainView: view,
        showCustomizeView: false,
        showKanbanView: false,
        showHarnessBoardView: false,
        showClaudeCodeView: false,
        showDashboardView: false,
        customizeInitialTab: null,
        customizeInitialSection: null,
        workerFocusView: null,
        workerFocusMessagesThreadId: null,
        workerToolPhases: undefined,
        workerFocusMessages: [],
        subagentFocusView: null,
        workflowAgentFocusView: null,
        workflowInspectorTabs: null
      })
      return
    }

    if (view === "kanban") {
      set({
        mainView: "kanban",
        showKanbanView: true,
        showHarnessBoardView: false,
        showCustomizeView: false,
        showClaudeCodeView: false,
        showDashboardView: false,
        currentThreadId: null,
        workerFocusView: null,
        workerFocusMessagesThreadId: null,
        workerToolPhases: undefined,
        workerFocusMessages: [],
        subagentFocusView: null,
        workflowAgentFocusView: null,
        workflowInspectorTabs: null
      })
      return
    }

    if (view === "customize") {
      get().setShowCustomizeView(true)
      return
    }

    if (view === "evolution") {
      get().setShowCustomizeView(true, "evolution")
      return
    }

    if (view === "product") {
      const prev = get().previousThreadId || get().currentThreadId
      set({
        mainView: "product",
        showCustomizeView: false,
        showKanbanView: false,
        showHarnessBoardView: false,
        showClaudeCodeView: false,
        showDashboardView: false,
        previousThreadId: prev,
        currentThreadId: null,
        workerFocusView: null,
        workerFocusMessagesThreadId: null,
        workerToolPhases: undefined,
        workerFocusMessages: [],
        subagentFocusView: null,
        workflowAgentFocusView: null,
        workflowInspectorTabs: null
      })
      return
    }

    if (view === "design") {
      const prev = get().previousThreadId || get().currentThreadId
      set({
        mainView: "design",
        showCustomizeView: false,
        showKanbanView: false,
        showHarnessBoardView: false,
        showClaudeCodeView: false,
        showDashboardView: false,
        previousThreadId: prev,
        currentThreadId: null,
        workerFocusView: null,
        workerFocusMessagesThreadId: null,
        workerToolPhases: undefined,
        workerFocusMessages: [],
        subagentFocusView: null,
        workflowAgentFocusView: null,
        workflowInspectorTabs: null
      })
      return
    }
    if (view === "dashboard") {
      if (get().dashboardAllowed !== true) return
      const prev = get().previousThreadId || get().currentThreadId
      set({
        mainView: "dashboard",
        showDashboardView: true,
        showCustomizeView: false,
        showKanbanView: false,
        showHarnessBoardView: false,
        showClaudeCodeView: false,
        previousThreadId: prev,
        currentThreadId: null,
        workerFocusView: null,
        workerFocusMessagesThreadId: null,
        workerToolPhases: undefined,
        workerFocusMessages: [],
        subagentFocusView: null,
        workflowAgentFocusView: null,
        workflowInspectorTabs: null
      })
      return
    }

    if (view === "claudecode") {
      const prev = get().previousThreadId || get().currentThreadId
      set({
        mainView: "claudecode",
        showClaudeCodeView: true,
        showCustomizeView: false,
        showKanbanView: false,
        showHarnessBoardView: false,
        showDashboardView: false,
        previousThreadId: prev,
        currentThreadId: null,
        workerFocusView: null,
        workerFocusMessagesThreadId: null,
        workerToolPhases: undefined,
        workerFocusMessages: [],
        subagentFocusView: null,
        workflowAgentFocusView: null,
        workflowInspectorTabs: null
      })
      return
    }

    if (view === "harness") {
      const prev = get().previousThreadId || get().currentThreadId
      set({
        mainView: "harness",
        showHarnessBoardView: true,
        showCustomizeView: false,
        showKanbanView: false,
        showClaudeCodeView: false,
        showDashboardView: false,
        previousThreadId: prev,
        currentThreadId: null,
        workerFocusView: null,
        workerFocusMessagesThreadId: null,
        workerToolPhases: undefined,
        workerFocusMessages: [],
        subagentFocusView: null,
        workflowAgentFocusView: null,
        workflowInspectorTabs: null
      })
      return
    }

    const { mainView, previousThreadId, currentThreadId, threads } = get()
    // Markets, scheduled tasks and Bots keep the active chat while open.
    const restored =
      mainView === "thread"
        ? (currentThreadId ?? previousThreadId)
        : (previousThreadId ?? currentThreadId)
    const chatThreadId = resolveChatThreadId(threads, restored)
    set({
      mainView: "thread",
      showCustomizeView: false,
      showKanbanView: false,
      showHarnessBoardView: false,
      showClaudeCodeView: false,
      showDashboardView: false,
      currentThreadId: chatThreadId,
      previousThreadId: null
    })
  },

  bumpPluginVersion: () => {
    set((state) => ({ pluginVersion: state.pluginVersion + 1 }))
  },

  pendingEvolution: false,
  setPendingEvolution: (v) => set({ pendingEvolution: v }),
  cloudEvolutionUpdates: [],
  setCloudEvolutionUpdates: (updates) => set({ cloudEvolutionUpdates: updates }),

  // Per-thread skill generation state — keyed by threadId.
  skillGenerationByThread: new Map(),

  setSkillGenerationPhase: (phase, text = "", owner) =>
    set((state) => {
      const threadId = owner ?? state.currentThreadId
      if (!threadId || (phase !== null && isThreadRetired(threadId))) return state
      if (phase === null) {
        if (!state.skillGenerationByThread.has(threadId) && !state.skillRetryContextByThread.has(threadId)) return state
        const next = new Map(state.skillGenerationByThread)
        next.delete(threadId)
        // Also clear the retry context when the card is dismissed
        const retryNext = new Map(state.skillRetryContextByThread)
        retryNext.delete(threadId)
        return { skillGenerationByThread: next, skillRetryContextByThread: retryNext }
      }
      const next = new Map(state.skillGenerationByThread)
      next.set(threadId, { phase, streamedText: "", errorText: phase === "error" ? text : "" })
      return { skillGenerationByThread: next }
    }),

  // Per-thread retry context — cached on intent accept, cleared on dismiss.
  skillRetryContextByThread: new Map(),

  setSkillRetryContext: (retryContext, owner) =>
    set((state) => {
      const threadId = owner ?? state.currentThreadId
      if (!threadId || isThreadRetired(threadId)) return state
      const next = new Map(state.skillRetryContextByThread)
      if (retryContext) {
        next.set(threadId, retryContext)
      } else {
        next.delete(threadId)
      }
      return { skillRetryContextByThread: next }
    }),

  appendSkillGenerationToken: (token, owner) =>
    set((state) => {
      const threadId = owner ?? state.currentThreadId
      if (!threadId || isThreadRetired(threadId)) return state
      const current = state.skillGenerationByThread.get(threadId) ?? {
        phase: "generating" as const,
        streamedText: "",
        errorText: ""
      }
      const next = new Map(state.skillGenerationByThread)
      next.set(threadId, { ...current, streamedText: current.streamedText + token })
      return { skillGenerationByThread: next }
    }),

  setEvolutionTab: (tab) => set({ evolutionTab: tab }),
  setEvolutionRunning: (running) => set({ evolutionRunning: running }),
  setEvolutionRunningSummary: (summary) => set({ evolutionRunningSummary: summary }),
  setEvolutionSummary: (summary) => set({ evolutionSummary: summary }),
  setEvolutionSelectedTraceIds: (ids) => set({ evolutionSelectedTraceIds: new Set(ids) }),
  setEvolutionRunProgress: (progress) => set({ evolutionRunProgress: { ...progress } }),
  mergeEvolutionRunProgress: (payload) =>
    set((state) => ({
      evolutionRunProgress: {
        ...state.evolutionRunProgress,
        [payload.traceId]: payload
      }
    })),
  setEvolutionStreamedText: (text) => set({ evolutionStreamedText: text }),
  appendEvolutionStreamedText: (chunk) =>
    set((state) => ({ evolutionStreamedText: state.evolutionStreamedText + chunk })),
  setEvolutionStreamError: (err) => set({ evolutionStreamError: err }),
  setEvolutionLastRunOpts: (opts) => set({ evolutionLastRunOpts: opts })
}))

function isUnselectedWorkbench(state: AppState): boolean {
  return state.mainView === "thread" && !state.currentThreadId && !state.showCustomizeView
}

/** Track the workbench even if its sidebar is collapsed. Never persist a Bot or project route. */
export function observeLastChat() {
  const api = window.api.threads
  if (!api.sidebarEnabled) return
  let sequence = 0
  let awaitingSummary: string | undefined
  return useAppStore.subscribe((state, previous) => {
    const id = state.currentThreadId
    // Returning from another view can change currentThreadId without choosing a chat.
    const selected = state.chatSelectionRevision !== previous.chatSelectionRevision
    if (
      !id ||
      state.mainView !== "thread" ||
      state.showCustomizeView ||
      state.accountRevision !== previous.accountRevision
    ) {
      awaitingSummary = undefined
      return
    }
    if (!selected && (awaitingSummary !== id || state.threads === previous.threads)) return
    const row = selectThreadSummary(state, id)
    awaitingSummary = row ? undefined : id
    if (!row || !isSidebarChat(id, row.metadata ?? {}) || isThreadDeletionPending(id)) return
    const request = ++sequence
    const { accountRevision } = state
    const target = sidebarIdentity(row)
    void api
      .sidebarPreferences()
      .then((prefs) => {
        if (
          request !== sequence ||
          prefs.unavailable ||
          isThreadDeletionPending(id) ||
          accountRevision !== useAppStore.getState().accountRevision
        )
          return
        if (!state.automaticChatSelection) recordChatVisit(prefs.session, target)
        if (prefs.temporary) return
        return state.automaticChatSelection
          ? api.rememberSidebarChat(target, prefs.session, true)
          : api.rememberSidebarChat(target, prefs.session)
      })
      .catch(() => console.warn("无法保存上次会话位置"))
  })
}

async function startupRead<T>(read: Promise<T>, deadline: number) {
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    return await Promise.race([
      read,
      new Promise<never>((_, reject) => {
        timer = setTimeout(
          () => reject(new Error("会话恢复超时")),
          Math.max(0, deadline - Date.now())
        )
      })
    ])
  } finally {
    clearTimeout(timer)
  }
}

/** A failed lookup can show a fallback but must not replace the saved identity. */
async function restoreStartupChat(canSelect: () => boolean) {
  const api = window.api.threads
  const deadline = Date.now() + 3000
  const prefs = await startupRead(api.sidebarPreferences(true), deadline)
  if (!canSelect()) return
  const { lastChat, sort, session } = prefs
  let provisional = Boolean(prefs.unavailable)
  if (lastChat) {
    // Reserve part of the startup budget for the sorted fallback.
    const page = await startupRead(
      api.sidebarPage({ sort, ids: [lastChat.id] }, session),
      deadline - 1500
    ).catch(() => null)
    if (!canSelect()) return
    const row = page?.threads.find((thread) => matchesPin(thread, lastChat))
    if (row && admitSidebarThread(row)) {
      if (canSelect()) await useAppStore.getState().selectThread(row.thread_id, { automatic: true })
      return
    }
    provisional ||= !page || Boolean(page.sidebar?.skipped) || Boolean(row)
  }

  // A physical page can contain only filtered project/Bot rows.
  let before: SidebarCursor | undefined
  while (canSelect() && Date.now() < deadline) {
    const page = await startupRead(api.sidebarPage({ sort, before }, session), deadline)
    if (!canSelect()) return
    provisional ||= Boolean(page.sidebar?.skipped)
    for (const thread of page.threads) {
      if (!admitSidebarThread(thread)) {
        provisional = true
        continue
      }
      if (!canSelect()) return
      await useAppStore.getState().selectThread(thread.thread_id, {
        remember: !prefs.temporary && !provisional,
        automatic: true
      })
      return
    }
    if (!page.hasMore) {
      if (!provisional && canSelect()) {
        await useAppStore.getState().createThread(undefined, { selectIf: canSelect })
      }
      return
    }
    const cursor = page.sidebar?.cursor
    if (!cursor || (before && compareCursors(cursor, before) <= 0))
      throw new Error("无效的会话分页游标")
    before = cursor
  }
}

/** A launch preference is only a fallback for an untouched route. */
export async function initializeStartupWorkspace(isCurrent: () => boolean): Promise<void> {
  if (!isCurrent()) return
  let untouched = isUnselectedWorkbench(useAppStore.getState())
  const unsubscribe = useAppStore.subscribe((state) => {
    if (!isUnselectedWorkbench(state)) untouched = false
  })
  const account = useAppStore.getState().accountRevision
  const canSelect = () =>
    isCurrent() &&
    untouched &&
    account === useAppStore.getState().accountRevision &&
    !useChatSourceNavigation.getState().target
  try {
    let view: StartupView = DEFAULT_STARTUP_VIEW
    const navigation = window.performance?.getEntriesByType("navigation")[0] as
      | PerformanceNavigationTiming
      | undefined
    if (readPreferredMode() === null && canSelect() && (!navigation || navigation.type === "navigate")) {
      try {
        view = await window.electron.getStartupView()
      } catch (error) {
        console.warn("Failed to read the startup view:", error)
      }
    }
    if (!isCurrent()) return
    const state = useAppStore.getState()
    if (view === "bots" && canSelect()) state.setMainView("bots")
    if (window.api.threads.sidebarEnabled) {
      await state.loadThreads({ waitForLatest: true })
      if (canSelect()) {
        await restoreStartupChat(canSelect).catch(() => {
          // The public page has a different order and may not even contain the target.
          console.warn("未能恢复上次会话，保留原有位置")
        })
      }
      return
    }
    await state.loadThreads({ selectInitialThread: true, canSelectInitialThread: canSelect })
    if (canSelect() && useAppStore.getState().threads.length === 0) {
      await state.createThread(undefined, { selectIf: canSelect })
    }
  } finally {
    unsubscribe()
  }
}

// ─────────────────────────────────────────────────────────
// Selector helpers
// ─────────────────────────────────────────────────────────

const EMPTY_SKILL_GEN = { phase: null, streamedText: "", errorText: "" } as const

/**
 * Returns the skill generation card state for the given thread.
 * Use this instead of reading skillGenerationByThread directly so callers
 * always get a stable fallback when no entry exists for the thread.
 */
export function selectSkillGenerationAgent(
  state: AppState,
  threadId: string | null
): { phase: "generating" | "done" | "error" | null; streamedText: string; errorText: string } {
  if (!threadId) return EMPTY_SKILL_GEN
  return state.skillGenerationByThread.get(threadId) ?? EMPTY_SKILL_GEN
}

/**
 * Returns the cached retry context (proposal context + intent mode) for the given thread,
 * or null if the user has not accepted the intent banner for this thread yet.
 */
export function selectSkillRetryContext(
  state: AppState,
  threadId: string | null
): { context: unknown; intentMode: string } | null {
  if (!threadId) return null
  return state.skillRetryContextByThread.get(threadId) ?? null
}

/** Only an acknowledged side-tab creation or a still-open tab may admit a new ID. */
export function registerSideThreadSummary(thread: Thread): void {
  useAppStore.setState(state => ({ sideThreads: new Map(state.sideThreads).set(thread.thread_id, thread) }))
}

export function applyThreadProjectChange(
  change: Extract<ChatProjectChange, { kind: "thread" }>
): void {
  const threads = useAppStore.getState().threads
  const index = getThreadDirectoryIndex(threads).get(change.id)
  if (index === undefined || isThreadDeletionPending(change.id)) return
  const row = threads[index]
  if (+new Date(row.created_at) !== change.createdAt) return
  markThreadDirectoryMutation(change.id)
  const next = [...threads]
  next[index] = {
    ...row,
    updated_at: new Date(Math.max(+new Date(row.updated_at), change.updatedAt)),
    metadata: { ...row.metadata, chatProject: change.project }
  }
  useAppStore.setState({ threads: adoptThreadDirectorySnapshot(next) })
}

export function selectThreadSummary(state: Pick<AppState, "threads" | "sideThreads">, threadId: string): Thread | undefined {
  if (isBtwThreadId(threadId)) return state.sideThreads.get(threadId)
  const index = getThreadDirectoryIndex(state.threads).get(threadId)
  return index === undefined ? undefined : state.threads[index]
}

/** Overlay rows must not reorder startup selection or change directory pagination. */
export function admitSidebarThread(thread: Thread): boolean {
  const id = thread.thread_id
  if (isThreadDeletionPending(id)) return false
  const state = useAppStore.getState()
  const current = selectThreadSummary(state, id)
  if (current) {
    if ((current.metadata?.[THREAD_INCARNATION_METADATA_KEY] ?? null) !==
        (thread.metadata?.[THREAD_INCARNATION_METADATA_KEY] ?? null) ||
        +new Date(current.created_at) !== +new Date(thread.created_at)) return false
    // Keep resident file history and live state, but don't open an outdated workspace.
    const newer = +new Date(thread.updated_at) > +new Date(current.updated_at)
    if (newer || SIDEBAR_EXACT_FIELDS.some(key =>
      JSON.stringify(thread.metadata?.[key]) !== JSON.stringify(current.metadata?.[key]))) {
      const metadata = newer ? { ...current.metadata, ...thread.metadata } : { ...current.metadata }
      for (const key of newer ? THREAD_LIST_PRIORITY_KEYS : SIDEBAR_EXACT_FIELDS) {
        if (!Object.hasOwn(thread.metadata ?? {}, key)) delete metadata[key]
        else metadata[key] = thread.metadata?.[key]
      }
      const next = [...state.threads]
      next[getThreadDirectoryIndex(state.threads).get(id)!] = { ...current, ...(newer ? thread : {}), metadata }
      markThreadDirectoryMutation(id)
      useAppStore.setState({ threads: adoptThreadDirectorySnapshot(next) })
    }
    return true
  }
  markThreadDirectoryMutation(id)
  useAppStore.setState({ threads: adoptThreadDirectorySnapshot([...state.threads, thread]) })
  return true
}

export function adoptThreadSearchSummary(thread: Thread, identity: ThreadIncarnationSnapshot): boolean {
  return adoptThreadDirectorySummary(thread, identity)
}

function adoptThreadDirectorySummary(thread: Thread, identity?: ThreadIncarnationSnapshot): boolean {
  if (isThreadDeletionPending(thread.thread_id)) return false
  const state = useAppStore.getState()
  const existing = state.threads.find((item) => item.thread_id === thread.thread_id)
  if (existing) {
    const token = existing.metadata?.[THREAD_INCARNATION_METADATA_KEY]
    // Some legacy summaries omit the private token; retain the richer row when creation agrees.
    const incomingToken = thread.metadata?.[THREAD_INCARNATION_METADATA_KEY]
    const expected = identity ?? {
      token: typeof incomingToken === "string" ? incomingToken : null,
      legacyCreatedAt: +new Date(thread.created_at)
    }
    const same = typeof token === "string"
      ? matchesThreadIncarnationSnapshot({ token, legacyCreatedAt: +new Date(existing.created_at) }, expected)
      : +new Date(existing.created_at) === expected.legacyCreatedAt
    if (!same) return false
    if (+new Date(thread.updated_at) > +new Date(existing.updated_at)) {
      const metadata = { ...existing.metadata, ...thread.metadata }
      for (const key of THREAD_LIST_PRIORITY_KEYS) {
        if (!Object.hasOwn(thread.metadata ?? {}, key)) delete metadata[key]
      }
      const merged = { ...existing, ...thread, metadata }
      markThreadDirectoryMutation(thread.thread_id)
      const threads = state.threads.map((item) => item === existing ? merged : item)
      useAppStore.setState({ threads: adoptThreadDirectorySnapshot(threads) })
    }
    return true
  }
  markThreadDirectoryMutation(thread.thread_id)
  useAppStore.setState({ threads: adoptThreadDirectorySnapshot([thread, ...state.threads]) })
  return true
}

useAppStore.subscribe((state, previous) => {
  if (isOwnedThreadSearchTransition()) return
  if (state.currentThreadId !== previous.currentThreadId ||
    (!previous.showCustomizeView && state.showCustomizeView) ||
    state.mainView !== previous.mainView) {
    cancelThreadSearchNavigation()
    if (useThreadSearch.getState().ordinarySidebarAnchor) {
      useThreadSearch.setState({ ordinarySidebarAnchor: null })
    }
  }
})
