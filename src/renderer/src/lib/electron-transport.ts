import { agentToolStatus } from "../../../shared/command-result"
import type { ToolInvocation, ToolPhase } from "../../../shared/tool-phase"
import type { UseStreamTransport } from "@langchain/langgraph-sdk/react"
import type { ToolCall, ToolCallChunk } from "@langchain/core/messages"
import type { StreamPayload, StreamEvent, IPCEvent, IPCStreamEvent } from "../../../types"
import type { Message, Subagent } from "../types"
import { COORDINATOR_NOTIFICATION_PROMPT } from "./message-display-helpers"
import { getToolLabel } from "./tool-labels"
import { useAppStore } from "./store"
import {
  isCoordinatorWorkerToolName,
  normalizeCoordinatorWorkerToolArgsForDisplay
} from "./coordinator-worker-tool-args"
import {
  buildCurrentTurnMessageFallbackId,
  buildStableValuesMessageId,
  buildToolMessageFallbackId
} from "./stream-message-ids"
import { isInternalGoalPromptMessage } from "./goal-notice-messages"
import { isSerializedSummarizationMessage } from "../../../shared/context-compaction-messages"
import { isContextCompactionStreamPayload } from "../../../shared/context-compaction-events"
import { buildSubagentTaskInvocationIdentity } from "../../../shared/subagent-invocation-identity"
import { extractVisibleReasoning } from "../../../shared/model-reasoning"
import {
  advanceCompletedMessageContentRoute,
  buildAvailableProviderOccurrenceId,
  buildMessageSameRoleDuplicateId,
  getMessageProviderOccurrence,
  getMessageProviderOccurrenceIdentity,
  getMessageProviderSourceId,
  getMessageProviderTupleFromMetadata,
  getMessageRoleCollisionIdentity,
  MESSAGE_PROVIDER_OCCURRENCE_METADATA_KEY,
  MESSAGE_PROVIDER_SOURCE_ID_METADATA_KEY,
  MESSAGE_SAME_ROLE_DUPLICATE_MARKER,
  normalizeAppendedMessageIds,
  normalizeCompleteMessageIds,
  normalizeMessageRoleCollisionIds,
  type RoleCollisionMessage
} from "../../../shared/message-role-collision"
import { mergeStreamToolCallArgs } from "../../../shared/stream-tool-call-chunks"
import {
  readStreamMessageWireMode,
  STREAM_MESSAGE_CONTENT_MODE_KEY,
  STREAM_MESSAGE_REASONING_MODE_KEY,
  STREAM_TOOL_CALL_ARGS_MODE_KEY,
  type StreamMessageWireMode
} from "../../../shared/stream-message-wire-mode"
import {
  buildSubagentFinalSignature,
  fingerprintSubagentTranscriptContent as fingerprintTranscriptContent,
  projectSubagentDescription
} from "../../../shared/subagent-transcript-storage"
import { projectSubagentTranscriptBoundaries } from "./subagent-transcripts"
import { CursorQueue } from "./cursor-queue"
import {
  coalesceSnapshotMessageAliases,
  mergeWorkerProviderWireIds,
  mergeWorkerToolCallSnapshot,
  normalizeWorkflowSnapshotMessageIds
} from "./snapshot-message-aliases"
import { readWorkerToolResultError, workerToolCallSnapshot } from "./worker-message-content"
import {
  isLegacyTruncatedWorkflowIdentity,
  WORKFLOW_PRECEDING_PROMPT_INDEX_KEY
} from "../../../shared/workflow-agent-snapshot"

export type StreamFallbackIndexBaselines = {
  ai: number
  tool: number
  system: number
  human: number
}

type TransportAgentMode = "normal" | "coordinator" | "workflow"
type AgentIPCEvent = Parameters<Parameters<typeof window.api.agent.streamAgent>[3]>[0]

interface ElectronIPCTransportOptions {
  managedAutoSendRunId?: string
  onManagedAutoSendRunTerminal?: (runId: string) => void
}

/**
 * Usage metadata from LangChain model responses.
 * Contains token counts for tracking context window usage.
 */
interface UsageMetadata {
  input_tokens?: number
  output_tokens?: number
  total_tokens?: number
  input_token_details?: {
    cache_read?: number
    cache_creation?: number
    audio?: number
  }
  output_token_details?: {
    audio?: number
    reasoning?: number
  }
}

function getUsageMetadata(kwargs?: SerializedMessageChunk["kwargs"]): UsageMetadata | undefined {
  if (!kwargs) return undefined
  return (
    kwargs.usage_metadata ||
    kwargs.response_metadata?.token_usage ||
    kwargs.response_metadata?.usage
  )
}

function createTokenUsageEvent(usageMetadata: UsageMetadata): StreamEvent | null {
  if (usageMetadata.input_tokens === undefined || usageMetadata.input_tokens <= 0) {
    return null
  }

  return {
    event: "custom",
    data: {
      type: "token_usage",
      usage: {
        inputTokens: usageMetadata.input_tokens,
        outputTokens: usageMetadata.output_tokens,
        totalTokens: usageMetadata.total_tokens,
        cacheReadTokens: usageMetadata.input_token_details?.cache_read,
        cacheCreationTokens: usageMetadata.input_token_details?.cache_creation
      }
    }
  }
}

/**
 * Serialized LangGraph message chunk.
 * LangChain uses a special serialization format:
 * { lc: 1, type: "constructor", id: ["langchain_core", "messages", "AIMessageChunk"], kwargs: { ... } }
 */
export interface SerializedMessageChunk {
  /** LangChain serialization marker */
  lc?: number
  type?: string
  /** Class identifier array like ['langchain_core', 'messages', 'AIMessageChunk'] */
  id?: string[]
  /** Actual message data is in kwargs */
  kwargs?: {
    id?: string
    type?: string
    content?: string | Array<{ type: string; text?: string }>
    tool_calls?: ToolCall[]
    tool_call_chunks?: ToolCallChunk[]
    tool_call_id?: string
    name?: string
    status?: string
    is_error?: boolean
    additional_kwargs?: {
      is_error?: boolean
      [key: string]: unknown
    }
    usage_metadata?: UsageMetadata
    response_metadata?: {
      token_usage?: UsageMetadata
      usage?: UsageMetadata
      [key: string]: unknown
    }
  }
}

export type TransformedValuesMessage = {
  id: string
  type: "ai" | "tool" | "system" | "human"
  content: string
  reasoning?: string
  tool_calls?: ToolCall[]
  tool_call_id?: string
  name?: string
  status?: string
  is_error?: boolean
  content_priority?: number
  provider_source_id?: string
  provider_occurrence?: number
}

type MainAssistantProviderIdentity = {
  providerSourceId: string
  providerOccurrence: number
}

type PendingIdlessCompletedAssistantRoute = {
  stableId: string
  messageIndex: number
  content: string
  observedContent?: string
}

type IdlessCompletedAssistantResolution = {
  buffer: boolean
  content: string
  messageIndex?: number
}

type ReservedCurrentRunCompletedAssistantSlot = {
  messageIndex: number
  emittedPreviousId?: string
}

type MainAssistantSnapshotUpdate =
  | { kind: "skip" }
  | { kind: "delta"; content: string }
  | { kind: "replace"; content: string }

type FocusedWorkerReplayToolCall = {
  id: string
  name?: string
  args?: Record<string, unknown>
  requireArgsMatch: boolean
}

type FocusedWorkerAmbiguousReplay = {
  providerSourceId: string
  candidateId: string
  content: string
  reasoning: string
  toolCalls: FocusedWorkerReplayToolCall[]
}

type FocusedWorkerDeferredAmbiguousReplay = {
  ambiguous: FocusedWorkerAmbiguousReplay
  toolMessages: Message[]
}

type FocusedWorkerResolvedProviderMessage = {
  id: string
  providerSourceId?: string
  providerOccurrence?: number
  provisional?: boolean
  ambiguous?: boolean
  deferReasoning?: boolean
  pendingReasoning?: string
}

type StaleWorkerToolCallAccumulator = {
  id: string
  name?: string
  argsText: string
  args?: Record<string, unknown>
}

/**
 * Metadata accompanying streamed messages from LangGraph.
 * These fields are not exported from the SDK as they are internal runtime metadata.
 */
// Stable metadata key the backend stamps onto every subagent-interior stream
// chunk (see runtime.ts SUBAGENT_OWNER_METADATA_KEY). Its value is the owning
// `task` tool_call_id, which equals the subagent id — letting us attribute
// interior chunks deterministically regardless of concurrency/ordering.
const SUBAGENT_OWNER_METADATA_KEY = "cmb_subagent_owner_tool_call_id"

interface MessageMetadata {
  cmb_subagent_draft_id?: string
  langgraph_node?: string
  langgraph_checkpoint_ns?: string
  checkpoint_ns?: string
  name?: string
  [SUBAGENT_OWNER_METADATA_KEY]?: string
  [STREAM_MESSAGE_CONTENT_MODE_KEY]?: StreamMessageWireMode
  [STREAM_MESSAGE_REASONING_MODE_KEY]?: StreamMessageWireMode
}

function getSerializedMessageClassName(msg: SerializedMessageChunk): string {
  const classId = Array.isArray(msg.id) ? msg.id : []
  return classId[classId.length - 1] || ""
}

function extractSerializedContent(
  content: string | Array<{ type: string; text?: string }> | undefined
): string {
  if (typeof content === "string") {
    return content
  }
  if (Array.isArray(content)) {
    return content
      .filter((block): block is { type: "text"; text: string } => block.type === "text")
      .map((block) => block.text)
      .join("")
  }
  return ""
}

function stableStringifyToolValue(value: unknown): string {
  if (Array.isArray(value)) {
    return `[${value.map(stableStringifyToolValue).join(",")}]`
  }
  if (value && typeof value === "object") {
    const record = value as Record<string, unknown>
    return `{${Object.keys(record)
      .sort()
      .map((key) => `${JSON.stringify(key)}:${stableStringifyToolValue(record[key])}`)
      .join(",")}}`
  }
  return JSON.stringify(value) ?? "undefined"
}
export function transformSerializedValuesMessages(
  messages: SerializedMessageChunk[] | undefined,
  committedGuides?: ReadonlyMap<string, string>,
  deferSubagents = false
): TransformedValuesMessage[] {
  const transformed: TransformedValuesMessage[] = []
  const fallbackIndexes: Record<"ai" | "tool" | "system" | "human", number> = {
    ai: 0,
    tool: 0,
    system: 0,
    human: 0
  }

  for (const msg of messages ?? []) {
    if (isSerializedSummarizationMessage(msg)) continue
    const className = getSerializedMessageClassName(msg)
    const kwargs = msg.kwargs || {}
    const type: "ai" | "tool" | "system" | "human" =
      className.includes("Tool") || kwargs.type === "tool"
        ? "tool"
        : className.includes("System") || kwargs.type === "system"
          ? "system"
          : className.includes("Human") || kwargs.type === "human" || kwargs.type === "user"
            ? "human"
            : "ai"
    if (type === "human") {
      const guideContent = kwargs.id ? committedGuides?.get(kwargs.id) : undefined
      if (typeof guideContent === "string") {
        // A committed guide has already been published by this transport. Keep
        // its position when a snapshot replaces the live frame, using the same
        // visible content as the receipt rather than the model's prepared input.
        transformed.push({ id: kwargs.id!, type, content: guideContent })
        continue
      }
      // Local user bubbles are appended before stream submit. Internal goal
      // prompts are hidden, but still need timing for transcript restore anchors.
      if (
        !isInternalGoalPromptMessage({
          role: "user",
          content: extractSerializedContent(kwargs.content)
        })
      ) {
        continue
      }
    }

    const content = extractSerializedContent(kwargs.content)
    const reasoning = type === "ai" ? extractVisibleReasoning(kwargs) : ""
    const isToolError =
      type === "tool" &&
      (kwargs.status === "error" ||
        kwargs.is_error === true ||
        kwargs.additional_kwargs?.is_error === true)
    const providerTuple =
      type === "ai" || type === "tool"
        ? getMessageProviderTupleFromMetadata(kwargs.additional_kwargs)
        : undefined
    const localFallbackIndex = fallbackIndexes[type]++
    const rawAbsoluteIndex = kwargs.additional_kwargs?.[WORKER_SNAPSHOT_INDEX_MESSAGE_KEY]
    const fallbackIndex =
      typeof rawAbsoluteIndex === "number" &&
      Number.isInteger(rawAbsoluteIndex) &&
      rawAbsoluteIndex >= 0
        ? rawAbsoluteIndex
        : localFallbackIndex
    const id =
      kwargs.id ||
      (type === "tool" && kwargs.tool_call_id
        ? buildToolMessageFallbackId(kwargs.tool_call_id, kwargs.name)
        : buildStableValuesMessageId({
            index: fallbackIndex,
            type,
            className,
            content,
            toolCallId: kwargs.tool_call_id,
            name: kwargs.name,
            toolCalls: kwargs.tool_calls
          }))

    transformed.push({
      id,
      type,
      content,
      ...providerTuple,
      ...(reasoning && { reasoning }),
      ...(type === "ai" && kwargs.tool_calls && {
        tool_calls: deferSubagents ? kwargs.tool_calls.map(call => markTaskParent(call, id)) : kwargs.tool_calls
      }),
      ...(type === "tool" && kwargs.tool_call_id && { tool_call_id: kwargs.tool_call_id }),
      ...(type === "tool" && kwargs.name && { name: kwargs.name }),
      ...(type === "tool" && kwargs.status && { status: kwargs.status }),
      ...(isToolError && { is_error: true })
    })
  }

  return transformed
}

// Display only. Null is a preview, a parent ID is an accepted task awaiting its own start.
function markTaskParent<T extends { name?: string }>(call: T, taskParentId: string | null): T {
  return call.name === "task" ? { ...call, taskParentId } : call
}

// Accumulated tool call data (for streaming tool calls)
interface AccumulatedToolCall {
  id: string
  name: string
  args: string // Accumulated JSON string
  parsedArgs?: Record<string, unknown>
  jsonDepth: number
  jsonInString: boolean
  jsonEscaped: boolean
  jsonStarted: boolean
  jsonComplete: boolean
  jsonInvalid: boolean
}

function scanAccumulatedToolCallJson(call: AccumulatedToolCall, fragment: string): void {
  for (const character of fragment) {
    if (call.jsonInvalid) return
    if (call.jsonComplete) {
      if (!/\s/.test(character)) call.jsonInvalid = true
      continue
    }
    if (!call.jsonStarted) {
      if (/\s/.test(character)) continue
      if (character !== "{" && character !== "[") {
        call.jsonInvalid = true
        continue
      }
      call.jsonStarted = true
      call.jsonDepth = 1
      continue
    }
    if (call.jsonInString) {
      if (call.jsonEscaped) call.jsonEscaped = false
      else if (character === "\\") call.jsonEscaped = true
      else if (character === '"') call.jsonInString = false
      continue
    }
    if (character === '"') call.jsonInString = true
    else if (character === "{" || character === "[") call.jsonDepth += 1
    else if (character === "}" || character === "]") {
      call.jsonDepth -= 1
      if (call.jsonDepth < 0) call.jsonInvalid = true
      else if (call.jsonDepth === 0) call.jsonComplete = true
    }
  }
}

function parseCompletedAccumulatedToolCall(call: AccumulatedToolCall): void {
  if (call.parsedArgs || !call.jsonComplete || call.jsonInvalid) return
  try {
    const parsed = JSON.parse(call.args)
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      call.parsedArgs = parsed as Record<string, unknown>
    }
  } catch {
    // Structural completion is a cheap parse gate, not a full JSON validator.
  }
}

// Completed tool call with parsed args
interface CompletedToolCall {
  id: string
  name: string
  args: Record<string, unknown>
}

interface ActiveSubagentAssistant {
  providerMessageId?: string
  transcriptMessageId: string
  contentChunks: string[]
  contentLength: number
  previewHeadChunks: string[]
  previewHeadLength: number
  previewTailChunks: string[]
  previewTailLength: number
  projectedContent: string
  hasVisibleContent: boolean
  reasoningChunks: string[]
  reasoningLength: number
  reasoningPreviewHeadChunks: string[]
  reasoningPreviewHeadLength: number
  reasoningPreviewTailChunks: string[]
  reasoningPreviewTailLength: number
  projectedReasoning: string
  hasVisibleReasoning: boolean
  lastSnapshotLength: number
  lastSnapshotAt: number
}

interface SubagentTerminalAssistantCandidate {
  transcriptMessageId: string
  assistant: ActiveSubagentAssistant
}

interface QueuedStreamEvent {
  event: StreamEvent
  coalesceKey?: string
}

const QUIET_COORDINATOR_TOOL_NAMES = new Set(["read_worker_state"])
const WORKER_SNAPSHOT_INDEX_MESSAGE_KEY = "cmb_worker_snapshot_index"
const MAX_TRACKED_EMITTED_MESSAGES = 2_000
const MAX_TRACKED_TOOL_CALLS = 2_000
const MAX_TRACKED_TOOL_CALL_NAMES = 300
const MAX_TRACKED_TOOL_CALLS_PER_NAME = 50
const MAX_TRACKED_MESSAGE_TOOL_CALLS = 1_000
const MAX_TRACKED_TRANSCRIPT_SIGNATURE_THREADS = 64
const MAX_TRACKED_SUBAGENT_EXECUTIONS = 2_000
const MAX_TRACKED_SUBAGENT_EXECUTIONS_PER_TOOL_CALL = 50
const MAX_TRACKED_SUBAGENT_SIGNATURES_PER_THREAD = 8_000
const SUBAGENT_ASSISTANT_PREVIEW_SOURCE_CHARS = 24_000
const SUBAGENT_ASSISTANT_SNAPSHOT_MIN_CHARS = 1_024
const SUBAGENT_ASSISTANT_SNAPSHOT_MAX_INTERVAL_MS = 50
const MAIN_REASONING_SNAPSHOT_INTERVAL_MS = 50

function hasNonEmptyStreamContent(content: unknown): boolean {
  if (typeof content === "string") return content.length > 0
  if (Array.isArray(content)) return content.length > 0
  return content !== undefined && content !== null
}

/**
 * Main-agent reasoning events carry the complete accumulated reasoning string.
 * They are safe to replace within a short render window, unlike content deltas
 * and tool-call events whose ordering must remain lossless.
 */
function getMainReasoningSnapshotKey(event: StreamEvent): string | undefined {
  if (event.event === "messages" && Array.isArray(event.data)) {
    const message = event.data[0]
    if (!message || typeof message !== "object" || Array.isArray(message)) return undefined
    const record = message as Record<string, unknown>
    const id = typeof record.id === "string" ? record.id : ""
    const reasoning = typeof record.reasoning === "string" ? record.reasoning : ""
    const toolCalls = Array.isArray(record.tool_calls) ? record.tool_calls : []
    if (id && reasoning && !hasNonEmptyStreamContent(record.content) && toolCalls.length === 0) {
      return `message:${id}`
    }
    return undefined
  }

  if (event.event !== "custom" || !event.data || typeof event.data !== "object") {
    return undefined
  }
  const data = event.data as Record<string, unknown>
  if (data.type !== "coordinator_ai_snapshot_message") return undefined
  const assistantMessage = data.assistantMessage
  if (
    !assistantMessage ||
    typeof assistantMessage !== "object" ||
    Array.isArray(assistantMessage)
  ) {
    return undefined
  }
  const record = assistantMessage as Record<string, unknown>
  const id = typeof record.id === "string" ? record.id : ""
  const reasoning = typeof record.reasoning === "string" ? record.reasoning : ""
  const toolCalls = Array.isArray(record.tool_calls) ? record.tool_calls : []
  if (id && reasoning && !hasNonEmptyStreamContent(record.content) && toolCalls.length === 0) {
    return `snapshot:${id}`
  }
  return undefined
}

/**
 * Extract the LangGraph task UUID from a checkpoint_ns.
 * Real formats include "tools:{task-uuid}|{operation}:{uuid}" and
 * prefixed forms such as "agent:tools:{task-uuid}|{operation}:{uuid}".
 * The task-uuid is stable for all chunks from the same sub-graph invocation.
 */
function extractTaskUuid(ns: string): string | undefined {
  const match = /(?:^|[:|])tools:([^|:]+)/.exec(ns)
  return match?.[1]
}

function pruneMapToLimit<K, V>(map: Map<K, V>, limit: number): void {
  while (map.size > limit) {
    const oldest = map.keys().next()
    if (oldest.done) return
    map.delete(oldest.value)
  }
}

function pruneSetToLimit<T>(set: Set<T>, limit: number): void {
  while (set.size > limit) {
    const oldest = set.values().next()
    if (oldest.done) return
    set.delete(oldest.value)
  }
}

function keepRecentItems<T>(items: T[], limit: number): T[] {
  return items.length > limit ? items.slice(-limit) : items
}

function createWorkerSnapshotFallbackMessageId(index: number): string {
  return `worker-snapshot-${index}`
}

function isWorkerFallbackProviderSourceId(sourceId: string): boolean {
  return (
    sourceId.startsWith("worker-live-") ||
    sourceId.startsWith("worker-snapshot-") ||
    sourceId.includes("::worker-live-") ||
    sourceId.includes("::worker-snapshot-")
  )
}

function availableWorkerAssistantProviderId(
  sourceId: string,
  occurrence: number,
  occupiedIds: Pick<ReadonlySet<string>, "has">
): string {
  const candidate =
    occurrence > 1 ? buildMessageSameRoleDuplicateId(sourceId, "assistant", occurrence) : sourceId
  // A different occurrence or provider can already occupy the proposed render ID.
  if (!occupiedIds.has(candidate)) return candidate
  return buildAvailableProviderOccurrenceId(sourceId, "assistant", occurrence, occupiedIds)
}

function getWorkerSnapshotFallbackIndex(
  message: SerializedMessageChunk,
  fallbackIndex: number
): number {
  const value = message.kwargs?.additional_kwargs?.[WORKER_SNAPSHOT_INDEX_MESSAGE_KEY]
  return typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : fallbackIndex
}

/**
 * Custom transport for useStream that uses Electron IPC instead of HTTP.
 * This allows useStream to work seamlessly in an Electron app where the
 * LangGraph agent runs in the main process.
 */
export class ElectronIPCTransport implements UseStreamTransport {
  constructor(private readonly options: ElectronIPCTransportOptions = {}) {}
  protectedStream?: AbortSignal

  // Track current message ID for grouping tokens across chunks
  private currentMessageId: string | null = null
  private currentMessageIndex: number | null = null
  private nextAssistantMessageIndex = 0
  private nextToolMessageIndex = 0
  private nextSystemMessageIndex = 0
  private fallbackIndexBaselines: StreamFallbackIndexBaselines = {
    ai: 0,
    tool: 0,
    system: 0,
    human: 0
  }

  private workerCurrentMessageIds: Map<string, string> = new Map()
  private workerCurrentProviderSourceIds: Map<string, string> = new Map()
  private workerProviderOccurrenceCounts: Map<string, Map<string, number>> = new Map()
  private workerProviderReplayCandidates: Map<string, Map<string, Message[]>> = new Map()
  private workerProviderWireOwners = new Map<string, Map<string, string | null>>()
  private workerProvisionalMessageIds: Map<
    string,
    { id: string; providerSourceId: string }
  > = new Map()
  private workerReplayPinnedMessageIds: Map<string, { id: string; providerSourceId: string }> =
    new Map()
  private workerPendingPinnedReasoning: Map<
    string,
    { providerSourceId: string; reasoning: string }
  > = new Map()
  private workerAmbiguousReplayPins: Map<string, FocusedWorkerAmbiguousReplay> = new Map()
  private workerDeferredAmbiguousReplayPins: Map<
    string,
    FocusedWorkerDeferredAmbiguousReplay
  > = new Map()
  private workerKnownToolMessageSignatures: Map<string, Map<string, Set<string>>> = new Map()
  private workerKnownToolResultCallIds: Map<string, Set<string>> = new Map()

  private workerAssistantTextByMessageId: Map<string, string> = new Map()
  private workerAssistantReasoningByMessageId: Map<string, string> = new Map()
  private staleWorkerCurrentMessageIdByTurn: Map<string, string> = new Map()
  private staleWorkerCurrentProviderSourceIdByTurn: Map<string, string> = new Map()
  private staleWorkerAssistantBoundaryByTurn: Set<string> = new Set()
  private staleWorkerProviderOccurrenceCounts: Map<string, number> = new Map()
  private staleWorkerAssistantSequenceByTurn: Map<string, number> = new Map()
  private staleWorkerAssistantTextByMessageId: Map<string, string> = new Map()
  private staleWorkerAssistantReasoningByMessageId: Map<string, string> = new Map()
  private staleWorkerToolCallsByMessageId: Map<
    string,
    Map<string, StaleWorkerToolCallAccumulator>
  > = new Map()
  private staleWorkerToolCallChunkIndexToId: Map<string, string> = new Map()

  private workerLiveMessageSequenceByThread: Map<string, number> = new Map()

  private workerCurrentTurnByThread: Map<string, number> = new Map()
  private workerInitialTurnAdoptionPending: Set<string> = new Set()

  // Track active subagents by their tool_call_id
  private activeSubagents: Map<string, Subagent> = new Map()
  private runningSubagentIds: Set<string> = new Set()
  private subagentSnapshotVersion = 0

  // Track subagent-internal tool calls as a single aggregate activity count.
  private subagentToolCallIds: Set<string> = new Set()

  // Provider inner-tool IDs are only unique inside one task execution. Keep
  // ownership by raw ID for discovery, but key mutable log rows by both owner
  // execution and raw ID so a later execution cannot overwrite an earlier one.
  private subagentToolLogEntryIds: Map<string, string> = new Map()

  private subagentToolOwnerIds: Map<string, Set<string>> = new Map()

  private subagentToolCallCount = 0
  private subagentSpawnCounter = 0
  private taskUuidToSubagentToolCallId = new Map<string, string>()
  // Provider tool_call_id values may be reused in later parent turns. Scope each
  // logical task invocation to its parent assistant identity so transcripts and
  // stable rows from separate executions never merge.
  // Canonical values/checkpoint identities survive stream boundaries. Live
  // identities are intentionally separate and reset for every foreground run.
  private subagentExecutionIdByInvocation = new Map<string, string>()
  private currentMappedSubagentExecutionIds = new Set<string>()
  private subagentInvocationMappingCountsByExecutionId = new Map<string, number>()
  private subagentInvocationKeysByParentMessageId = new Map<string, Set<string>>()
  private subagentExecutionStreamGenerationById = new Map<string, number>()
  private subagentExecutionValuesGenerationById = new Map<string, number>()
  private subagentValuesGeneration = 0
  private liveSubagentExecutionIdByInvocation = new Map<string, string>()
  private liveSubagentExecutionIdsByToolCallId = new Map<string, string[]>()
  private liveSubagentInvocationByParentTask = new Map<
    string,
    { occurrence: number; invocationScope: string; executionId?: string }
  >()
  private subagentStreamGeneration = 0
  private subagentExecutionIdsByToolCallId = new Map<string, string[]>()
  // Only a committed proposal can wait for a slot. Replace it with the usual
  // execution ID when its own chain starts (parallel starts need not be FIFO).
  private currentSubagentByToolCallId = new Map<
    string, string | { scope: string; parent: string; args: Record<string, unknown> }
  >()

  private currentSubagentExecutionId(id: string): string | undefined {
    const current = this.currentSubagentByToolCallId.get(id)
    return typeof current === "string" ? current : undefined
  }
  private subagentTaskResultExecutionIdByIdentity = new Map<string, string>()
  // Older persisted transcripts used the raw task tool_call_id (and then
  // `::execution-N`) as bucket IDs. Reserve those IDs during hydration so a
  // newly observed live invocation cannot claim them before full values arrive.
  private seededSubagentExecutionIdsByToolCallId = new Map<string, string[]>()
  private seededSubagentExecutionIds = new Set<string>()
  private claimedSeededSubagentExecutionIds = new Set<string>()
  private seededSubagentPromptFingerprintByExecutionId = new Map<string, string>()
  private subagentPromptInvocationIdentityByExecutionId = new Map<string, string>()

  // Owning task tool_call_id for the subagent-interior chunk currently being
  // processed, read from the backend-stamped metadata. Set per chunk; when
  // present it makes subagent attribution deterministic (no ns/order heuristic).
  private currentSubagentOwnerHint?: string
  private currentSubagentRawOwnerHint?: string

  // Per subagent-transcript-message accumulation of its tool calls, keyed by
  // tool id. Unlike completedToolCallsByMessageId (which only keeps args-bearing
  // calls), this keeps the tool the moment its name is known and upgrades the
  // args in place when they finish streaming — so the execution process always
  // shows the tool, and never downgrades real args back to {}.
  private subagentTranscriptToolCallsByMessage = new Map<
    string,
    Map<string, { id: string; name: string; args: Record<string, unknown>; index?: number }>
  >()

  private subagentLogSequence = 0

  // Keep only the currently streaming assistant turn for each subagent. The raw
  // text is retained until a tool/completion boundary, while queued live events
  // carry a bounded projection. Completion messages remain lossless.
  // The first receipt seals activeSubagentAssistants. Its siblings still need
  // the same transcript row until the next assistant or terminal task result.
  private childPhaseRows = new Map<string, { source: string; row: string }>()
  private earlyChildPhases = new Map<string, Map<number, { call: ToolInvocation; phase: ToolPhase }>>()
  private activeSubagentAssistants = new Map<string, ActiveSubagentAssistant>()
  private subagentTerminalAssistantCandidates = new Map<
    string,
    SubagentTerminalAssistantCandidate
  >()
  private subagentStableTranscriptSignaturesByThread = new Map<
    string,
    Map<string, string>
  >()
  private subagentAssistantSnapshotTimers = new Map<string, ReturnType<typeof setTimeout>>()
  private deferredStreamEventSink?: (event: StreamEvent) => void

  // Coordinator worker status checks are analogous to Claude Code TaskOutput:
  // useful as a fallback, but too noisy for the main chat transcript.
  private quietCoordinatorToolCallIds: Set<string> = new Set()

  // Values-mode snapshots contain full conversation history. Track message IDs
  // we have already surfaced so fallback extraction can stay incremental.
  private emittedMessageIds: Set<string> = new Set()

  // Includes renderer-generated fallback IDs that the main process cannot see.
  // A values snapshot clears the set because it commits the current graph step.
  private inFlightMainMessageIds: Set<string> = new Set()

  // `useStream` treats repeated messages with the same ID as incremental text.
  // Values snapshots are full-state, so only forward the newly appended suffix.
  private mainAssistantTextByMessageId: Map<string, string> = new Map()
  private currentRunCommittedGuides = new Map<string, string>()
  private mainAssistantReasoningByMessageId: Map<string, string> = new Map()
  private mainAssistantMessageIdAliases: Map<string, string> = new Map()
  private mainAssistantMessageIdByIndex: Map<number, string> = new Map()
  private mainAssistantIndexByObservedId: Map<string, number> = new Map()
  private mainAssistantIndexByStreamScope = new Map<string, number>()
  private mainAssistantScopedObservedIds = new Set<string>()
  private streamedMainAssistantIndexes: Set<number> = new Set()
  private mainAssistantProviderIdentityByIndex: Map<number, MainAssistantProviderIdentity> =
    new Map()
  private mainAssistantIndexByProviderIdentity: Map<string, number> = new Map()
  private mainAssistantHighestProviderOccurrence: Map<string, number> = new Map()
  private sealedMainAssistantIndexes: Set<number> = new Set()
  private pendingIdlessCompletedAssistantRoute?: PendingIdlessCompletedAssistantRoute
  private mainMessageRoleCollisionBaseline = new Map<string, RoleCollisionMessage>()
  private valuesParentOccurrenceCounts = new Map<string, number>()
  private valuesParentOccurrenceByMessageIndex = new Map<
    number,
    { parentMessageId?: string; parentOccurrence: number }
  >()
  private valuesIdlessParentOccurrence = 0

  // Track accumulated tool call chunks (for streaming tool calls)
  private accumulatedToolCalls: Map<string, AccumulatedToolCall> = new Map()

  // Maps a streaming tool-call chunk to its tool-call id, keyed by
  // `${messageId}:${index}`. Continuation chunks carry only index + an args
  // fragment (no id/name); the first chunk carries id+name+index. Concurrent
  // subagents ALL stream with index 0, interleaved, so the key MUST include the
  // message id — keying by index alone collides across subagents and corrupts
  // every subagent's accumulated args.
  private toolCallChunkIndexToId: Map<string, string> = new Map()

  // Message id (kwargs.id) of the chunk currently being processed; scopes the
  // tool-call-chunk stitch key so concurrent streams don't collide on index.
  private currentChunkMessageId?: string

  // Track completed tool calls by name for HITL matching
  private completedToolCallsByName: Map<string, CompletedToolCall[]> = new Map()

  // Streaming tool-call chunks can contain the real JSON args before the
  // message-level tool_calls array is fully hydrated. Keep the parsed result so
  // the chat card does not get stuck showing an early `{}` placeholder.
  private completedToolCallsByMessageId: Map<string, Map<string, CompletedToolCall>> = new Map()

  // Message identity boundaries depend on whether a tool call was observed, not
  // whether its args are non-empty. Zero-argument tools are valid and stay here.
  private observedMainToolCallIdsByMessageId: Map<string, Set<string>> = new Map()
  // A task and ordinary calls can be siblings. Their root tools nodes each
  // have a different checkpoint namespace, even when provider IDs collide.
  private readonly mainToolByNamespace = new Map<string, string>()

  setFallbackIndexBaselines(baselines: StreamFallbackIndexBaselines): void {
    this.fallbackIndexBaselines = baselines
    this.applyFallbackIndexBaselines()
  }

  async stream(payload: StreamPayload): Promise<AsyncGenerator<StreamEvent>> {
    // Reset state for new stream
    this.subagentStreamGeneration += 1
    this.pruneSubagentExecutionIndexes()
    this.liveSubagentExecutionIdByInvocation.clear()
    this.liveSubagentExecutionIdsByToolCallId.clear()
    this.liveSubagentInvocationByParentTask.clear()
    this.currentMessageId = null
    this.currentMessageIndex = null
    this.applyFallbackIndexBaselines()
    this.workerCurrentMessageIds.clear()
    this.workerCurrentProviderSourceIds.clear()
    this.workerProviderOccurrenceCounts.clear()
    this.workerProviderReplayCandidates.clear()
    this.workerProviderWireOwners.clear()
    this.workerProvisionalMessageIds.clear()
    this.workerReplayPinnedMessageIds.clear()
    this.workerPendingPinnedReasoning.clear()
    this.workerAmbiguousReplayPins.clear()
    this.workerDeferredAmbiguousReplayPins.clear()
    this.workerKnownToolMessageSignatures.clear()
    this.workerKnownToolResultCallIds.clear()
    this.workerAssistantTextByMessageId.clear()
    this.workerAssistantReasoningByMessageId.clear()
    this.staleWorkerCurrentMessageIdByTurn.clear()
    this.staleWorkerCurrentProviderSourceIdByTurn.clear()
    this.staleWorkerAssistantBoundaryByTurn.clear()
    this.staleWorkerProviderOccurrenceCounts.clear()
    this.staleWorkerAssistantSequenceByTurn.clear()
    this.staleWorkerAssistantTextByMessageId.clear()
    this.staleWorkerAssistantReasoningByMessageId.clear()
    this.staleWorkerToolCallsByMessageId.clear()
    this.staleWorkerToolCallChunkIndexToId.clear()
    this.workerLiveMessageSequenceByThread.clear()
    this.workerCurrentTurnByThread.clear()
    this.workerInitialTurnAdoptionPending.clear()
    this.activeSubagents.clear()
    this.runningSubagentIds.clear()
    this.subagentSnapshotVersion = 0
    this.subagentToolCallIds.clear()
    this.subagentToolLogEntryIds.clear()
    this.subagentToolOwnerIds.clear()
    this.subagentToolCallCount = 0
    this.subagentSpawnCounter = 0
    this.taskUuidToSubagentToolCallId.clear()
    this.currentSubagentByToolCallId.clear()
    this.subagentTranscriptToolCallsByMessage.clear()
    this.subagentLogSequence = 0
    this.activeSubagentAssistants.clear()
    this.childPhaseRows.clear()
    this.earlyChildPhases.clear()
    this.subagentTerminalAssistantCandidates.clear()
    this.quietCoordinatorToolCallIds.clear()
    this.emittedMessageIds.clear()
    this.inFlightMainMessageIds.clear()
    this.mainAssistantTextByMessageId.clear()
    this.mainAssistantReasoningByMessageId.clear()
    this.mainAssistantMessageIdAliases.clear()
    this.mainAssistantMessageIdByIndex.clear()
    this.mainAssistantIndexByObservedId.clear()
    this.mainAssistantIndexByStreamScope.clear()
    this.mainAssistantScopedObservedIds.clear()
    this.streamedMainAssistantIndexes.clear()
    this.mainAssistantProviderIdentityByIndex.clear()
    this.mainAssistantIndexByProviderIdentity.clear()
    this.mainAssistantHighestProviderOccurrence.clear()
    this.sealedMainAssistantIndexes.clear()
    this.pendingIdlessCompletedAssistantRoute = undefined
    this.mainMessageRoleCollisionBaseline.clear()
    this.currentRunCommittedGuides.clear()
    this.accumulatedToolCalls.clear()
    this.toolCallChunkIndexToId.clear()
    this.completedToolCallsByName.clear()
    this.completedToolCallsByMessageId.clear()
    this.observedMainToolCallIdsByMessageId.clear()
    this.mainToolByNamespace.clear()
    const threadId = payload.config?.configurable?.thread_id
    const modelId = payload.config?.configurable?.model_id as string | undefined
    const agentMode = payload.config?.configurable?.agent_mode as TransportAgentMode | undefined
    const coordinatorInternalNotification =
      payload.config?.configurable?.coordinator_internal_notification === true
    const userMessageId = payload.config?.configurable?.hook_turn_id as string | undefined
    const managedAutoSendRunId = this.options.managedAutoSendRunId
    if (!threadId) {
      return this.createErrorGenerator("MISSING_THREAD_ID", "Thread ID is required")
    }

    // Check if this is a resume command (no message needed)
    const hasResumeCommand = payload.command?.resume !== undefined

    // Extract the message content from input
    const input = payload.input as
      | { messages?: Array<{ content: string; type: string }> }
      | null
      | undefined
    const messages = input?.messages ?? []
    const lastHumanMessage = messages.find((m) => m.type === "human")
    const messageContent = coordinatorInternalNotification
      ? COORDINATOR_NOTIFICATION_PROMPT
      : (lastHumanMessage?.content ?? "")

    // Only require message content if not resuming
    if (!messageContent && !hasResumeCommand && !managedAutoSendRunId) {
      return this.createErrorGenerator("MISSING_MESSAGE", "Message content is required")
    }

    // Create an async generator that bridges IPC events
    return this.createStreamGenerator(
      threadId,
      messageContent,
      payload.command,
      payload.signal,
      modelId,
      agentMode,
      coordinatorInternalNotification,
      userMessageId,
      managedAutoSendRunId,
      payload.config?.configurable?.chat_images as import("../../../shared/file-attachment").SubmittedChatImage[] | undefined,
      payload.config?.configurable?.attachment_delivery as import("../../../shared/attachment-delivery").AttachmentDeliveryScope | undefined,
      payload.config?.configurable?.attachment_inputs as import("../../../shared/ordinary-attachment-delivery").OrdinaryAttachmentInputs | undefined,
      payload.config?.configurable?.legacy_frozen_image_replay === true ? true : undefined,
      payload.config?.configurable?.referenced_design_snapshot_ids as string[] | undefined
    )
  }

  workerPrefixForReset(event: IPCStreamEvent, messages: Message[]): Message[] {
    const reset = event.resetWorkerDraft
    if (!reset?.keepThroughId || event.workerTurn === undefined) return []
    const id = this.createFocusedWorkerMessageIdForTurn(
      reset.workerThreadId, reset.keepThroughId, event.workerTurn
    )
    // A reused provider ID can put failed deltas anywhere in the prefix.
    const active = this.workerCurrentMessageIds.get(reset.workerThreadId)
    let end = messages.findIndex((message) => message.id === id || message.id === active)
    if (end < 0 || messages[end].id === active) return []
    // Parallel tool results can arrive in a different order from the snapshot.
    if (messages[end].role === "tool") {
      while (messages[end + 1]?.role === "tool") end++
    }
    // The committed prefix may have arrived incrementally. Match it to history on reload.
    return messages.slice(0, end + 1).map((message) => ({
      ...message,
      worker_snapshot_identity: true,
      worker_before_continuation: reset.continuationId
    }))
  }

  convertFocusedCoordinatorWorkerIPCEvent(
    event: IPCStreamEvent,
    parentThreadId: string
  ): Message[] {
    if (isContextCompactionStreamPayload(event.mode, event.data)) return []
    const focused = useAppStore.getState().workerFocusView
    if (!focused || focused.threadId !== parentThreadId) return []
    if (event.mode === "messages") {
      const [msgChunk] = event.data as [SerializedMessageChunk, MessageMetadata]
      if (
        msgChunk?.kwargs?.additional_kwargs?.cmb_internal_coordinator_notification === true
      ) {
        return []
      }
    }
    if (event.mode === "values") {
      const state = event.data as { messages?: SerializedMessageChunk[] }
      if (
        !Array.isArray(state.messages) ||
        state.messages.every((message) => {
          const kwargs = message.kwargs || {}
          const className = this.getSerializedMessageClassName(message)
          return (
            kwargs.additional_kwargs?.cmb_internal_coordinator_notification === true ||
            className.includes("System") ||
            kwargs.type === "system"
          )
        })
      ) {
        return []
      }
    }
    const currentWorkerTurn = this.workerCurrentTurnByThread.get(focused.workerThreadId)
    if (
      typeof event.workerTurn === "number" &&
      Number.isFinite(event.workerTurn) &&
      typeof currentWorkerTurn === "number" &&
      event.workerTurn < currentWorkerTurn
    ) {
      return this.convertStaleFocusedWorkerIPCEvent(
        event,
        focused.workerThreadId
      )
    }
    this.syncWorkerTurnBoundary(focused.workerThreadId, event.workerTurn)

    if (event.mode === "messages") {
      const [msgChunk, metadata] = event.data as [SerializedMessageChunk, MessageMetadata]
      if (isSerializedSummarizationMessage(msgChunk)) return []
      const kwargs = msgChunk?.kwargs || {}
      const classId = Array.isArray(msgChunk?.id) ? msgChunk.id : []
      const className = classId[classId.length - 1] || ""

      return this.createFocusedCoordinatorWorkerEvents({
        parentThreadId,
        // The worker side-channel is already filtered by worker_thread_id in the
        // main process. Some providers do not include a worker checkpoint
        // namespace in this direct stream, so pass the focused worker id as the
        // routing namespace instead of dropping the event.
        checkpointNs: focused.workerThreadId,
        className,
        kwargs,
        metadata
      })
        .filter((sdkEvent) => sdkEvent.event === "custom")
        .map((sdkEvent) => sdkEvent.data as { type?: unknown; workerMessage?: unknown })
        .filter((data) => data.type === "coordinator_worker_stream_message")
        .map((data) => data.workerMessage)
        .filter((message): message is Message => Boolean(message && typeof message === "object"))
    }

    if (event.mode === "values") {
      const state = event.data as { messages?: SerializedMessageChunk[] }
      if (!Array.isArray(state.messages)) return []
      const messages =
        (event.valuesSnapshotKind ?? "full") !== "full"
          ? state.messages.flatMap((message) =>
              this.createFocusedCoordinatorWorkerEvents({
                parentThreadId,
                checkpointNs: focused.workerThreadId,
                className: this.getSerializedMessageClassName(message),
                kwargs: message.kwargs,
                valuesSnapshot: true
              })
                .filter((sdkEvent) => sdkEvent.event === "custom")
                .map((sdkEvent) => sdkEvent.data as { type?: unknown; workerMessage?: unknown })
                .filter((data) => data.type === "coordinator_worker_stream_message")
                .map((data) => data.workerMessage)
                .filter((message): message is Message =>
                  Boolean(message && typeof message === "object")
                )
            )
          : this.createFocusedCoordinatorWorkerEventsFromValues(
              state.messages,
              focused.workerThreadId
            )
      return messages.map((message) => ({
        ...message,
        ...((event.valuesSnapshotKind ?? "full") === "full" && { worker_snapshot_identity: true }),
        // Legacy empty values rows may be sparse. Only a non-empty complete body
        // supersedes older text; explicit wire snapshot clears are marked below.
        ...(message.content.length > 0 && { worker_content_source: "values" as const })
      }))
    }

    return this.processStreamEvent(event, "coordinator", focused.workerThreadId)
      .filter((sdkEvent) => sdkEvent.event === "custom")
      .map((sdkEvent) => sdkEvent.data as { type?: unknown; workerMessage?: unknown })
      .filter((data) => data.type === "coordinator_worker_stream_message")
      .map((data) => data.workerMessage)
      .filter((message): message is Message => Boolean(message && typeof message === "object"))
  }

  private convertStaleFocusedWorkerIPCEvent(
    event: IPCStreamEvent,
    workerThreadId: string
  ): Message[] {
    if (event.mode !== "messages" || typeof event.workerTurn !== "number") return []
    const [msgChunk, metadata] = event.data as [SerializedMessageChunk, MessageMetadata]
    const kwargs = msgChunk?.kwargs || {}
    const className = this.getSerializedMessageClassName(msgChunk)
    if (
      kwargs.additional_kwargs?.cmb_internal_coordinator_notification === true ||
      className.includes("System") ||
      kwargs.type === "system"
    ) {
      return []
    }

    const scopeId = (rawId: string): string =>
      this.createFocusedWorkerMessageIdForTurn(workerThreadId, rawId, event.workerTurn!)
    const providerTuple = getMessageProviderTupleFromMetadata(kwargs.additional_kwargs)
    const scopedProviderTuple = providerTuple && {
      ...providerTuple,
      provider_source_id: scopeId(providerTuple.provider_source_id),
      worker_provider_identity: true
    }
    const staleTurnKey = `${workerThreadId}\u001f${event.workerTurn}`
    const content = this.extractContent(kwargs.content)
    if (this.isSerializedHumanMessage(msgChunk)) {
      if (!content) return []
      this.staleWorkerCurrentMessageIdByTurn.delete(staleTurnKey)
      this.staleWorkerCurrentProviderSourceIdByTurn.delete(staleTurnKey)
      this.staleWorkerAssistantBoundaryByTurn.add(staleTurnKey)
      const rawId =
        typeof kwargs.id === "string"
          ? kwargs.id
          : this.createStableFallbackMessageId({ type: "ai", content: `human:${content}` })
      return [
        {
          id: scopeId(rawId),
          role: "user",
          content,
          ...scopedProviderTuple,
          created_at: new Date()
        }
      ]
    }

    if (className.includes("ToolMessage") && kwargs.tool_call_id) {
      const rawId =
        typeof kwargs.id === "string"
          ? kwargs.id
          : this.createStableFallbackMessageId({
              type: "tool",
              content: "",
              toolCallId: kwargs.tool_call_id,
              toolName: kwargs.name
            })
      const toolMessage = this.createWorkerToolResult(
        scopeId(rawId),
        content,
        kwargs,
        scopedProviderTuple
      )
      const toolResultIdentity = this.focusedWorkerToolResultIdentity(toolMessage)
      const messages = useAppStore.getState().workerFocusMessages
      const priorResult = messages.findLast(
        (message) =>
          message.role === "tool" &&
          this.focusedWorkerToolResultIdentity(message) === toolResultIdentity
      )
      const assistantId = this.staleWorkerCurrentMessageIdByTurn.get(staleTurnKey)
      const assistant = !this.staleWorkerAssistantBoundaryByTurn.has(staleTurnKey)
        ? messages.findLast((message) =>
            assistantId ? message.id === assistantId : message.id.startsWith(scopeId(""))
          )
        : undefined
      const requestsCall =
        this.workerAssistantRequestsCall(assistant, kwargs.tool_call_id) ||
        (assistantId !== undefined &&
          this.staleWorkerToolCallsByMessageId.get(assistantId)?.has(kwargs.tool_call_id) === true)
      const resultUpdate = this.classifyWorkerToolResult(
        toolMessage,
        this.focusedWorkerToolResultSignature(toolMessage),
        priorResult ? new Set([this.focusedWorkerToolResultSignature(priorResult)]) : undefined
      )
      if (!requestsCall && resultUpdate !== undefined) {
        return resultUpdate === "correction" ? [toolMessage] : []
      }
      this.staleWorkerCurrentMessageIdByTurn.delete(staleTurnKey)
      this.staleWorkerCurrentProviderSourceIdByTurn.delete(staleTurnKey)
      this.staleWorkerAssistantBoundaryByTurn.add(staleTurnKey)
      return [toolMessage]
    }

    if (!this.isSerializedAIMessage(msgChunk)) return []
    const isChunk = className.includes("Chunk")
    const contentWireMode = readStreamMessageWireMode(
      metadata?.[STREAM_MESSAGE_CONTENT_MODE_KEY]
    )
    const reasoningWireMode = readStreamMessageWireMode(
      metadata?.[STREAM_MESSAGE_REASONING_MODE_KEY]
    )
    const explicitProviderSourceId = scopedProviderTuple?.provider_source_id
    const observedMessageId = typeof kwargs.id === "string" ? scopeId(kwargs.id) : undefined
    const storedMessages = useAppStore.getState().workerFocusMessages
    const explicitMatch = scopedProviderTuple
      ? storedMessages.find(
          (message) =>
            message.role === "assistant" &&
            message.worker_provider_identity &&
            getMessageProviderSourceId(message) === scopedProviderTuple.provider_source_id &&
            getMessageProviderOccurrence(message) === scopedProviderTuple.provider_occurrence
        )
      : undefined
    const explicitLegacyMatch =
      scopedProviderTuple && observedMessageId && !explicitMatch
        ? storedMessages.find(
            (message) =>
              message.role === "assistant" &&
              !message.worker_provider_identity &&
              message.id === observedMessageId &&
              (getMessageProviderOccurrence(message) ?? 1) ===
                scopedProviderTuple.provider_occurrence
          )
        : undefined
    const currentMessageId = this.staleWorkerCurrentMessageIdByTurn.get(staleTurnKey)
    const knownWireMatch =
      !scopedProviderTuple &&
      typeof kwargs.id === "string" &&
      !this.staleWorkerAssistantBoundaryByTurn.has(staleTurnKey)
        ? this.findStaleWorkerWireAlias(
            storedMessages,
            scopeId(""),
            kwargs.id,
            currentMessageId
          )
        : undefined
    let messageId: string
    if (observedMessageId || explicitProviderSourceId) {
      const providerSourceId =
        explicitProviderSourceId ??
        (knownWireMatch ? getMessageProviderSourceId(knownWireMatch) : observedMessageId!)
      if (scopedProviderTuple) {
        messageId =
          explicitMatch?.id ??
          explicitLegacyMatch?.id ??
          availableWorkerAssistantProviderId(
            providerSourceId,
            scopedProviderTuple.provider_occurrence,
            { has: (id) => storedMessages.some((message) => message.id === id) }
          )
      } else if (knownWireMatch) {
        messageId = knownWireMatch.id
      } else if (
        currentMessageId &&
        this.staleWorkerCurrentProviderSourceIdByTurn.get(staleTurnKey) === providerSourceId &&
        !storedMessages.some(
          (message) => message.id === currentMessageId && message.worker_provider_identity
        )
      ) {
        messageId = currentMessageId
      } else if (this.staleWorkerAssistantBoundaryByTurn.has(staleTurnKey)) {
        messageId = this.allocateStaleWorkerProviderMessageId(providerSourceId)
      } else if (
        storedMessages.some(
          (message) => message.id === providerSourceId && message.worker_provider_identity
        )
      ) {
        messageId = availableWorkerAssistantProviderId(providerSourceId, 1, {
          has: (id) => storedMessages.some((message) => message.id === id)
        })
      } else {
        messageId = providerSourceId
      }
      this.staleWorkerCurrentMessageIdByTurn.set(staleTurnKey, messageId)
      this.staleWorkerCurrentProviderSourceIdByTurn.set(staleTurnKey, providerSourceId)
    } else {
      const currentMessageId = this.staleWorkerCurrentMessageIdByTurn.get(staleTurnKey)
      if (currentMessageId) {
        messageId = currentMessageId
      } else {
        const sequence = (this.staleWorkerAssistantSequenceByTurn.get(staleTurnKey) ?? 0) + 1
        this.staleWorkerAssistantSequenceByTurn.set(staleTurnKey, sequence)
        messageId = scopeId(`worker-live-${workerThreadId}-stale-${event.workerTurn}-${sequence}`)
        this.staleWorkerCurrentMessageIdByTurn.set(staleTurnKey, messageId)
      }
      this.staleWorkerCurrentProviderSourceIdByTurn.delete(staleTurnKey)
    }
    this.staleWorkerAssistantBoundaryByTurn.delete(staleTurnKey)
    const storedMessage = scopedProviderTuple
      ? (explicitMatch ?? explicitLegacyMatch)
      : storedMessages.find((message) => message.id === messageId)
    const currentContent =
      typeof storedMessage?.content === "string"
        ? storedMessage.content
        : (this.staleWorkerAssistantTextByMessageId.get(messageId) ?? "")
    let resolvedContent = content
    if (isChunk && (content || contentWireMode === "snapshot")) {
      resolvedContent = this.mergeWorkerAssistantTextByWireMode(
        currentContent,
        content,
        contentWireMode
      )
    } else if (!content) {
      resolvedContent = currentContent
    }
    if (resolvedContent || contentWireMode === "snapshot") {
      this.staleWorkerAssistantTextByMessageId.set(messageId, resolvedContent)
    }

    const incomingReasoning = extractVisibleReasoning(kwargs)
    const currentReasoning =
      storedMessage?.reasoning ?? this.staleWorkerAssistantReasoningByMessageId.get(messageId) ?? ""
    let reasoning = incomingReasoning
    if (isChunk && (incomingReasoning || reasoningWireMode === "snapshot")) {
      reasoning = this.mergeWorkerAssistantTextByWireMode(
        currentReasoning,
        incomingReasoning,
        reasoningWireMode
      )
    } else if (!incomingReasoning) {
      reasoning = currentReasoning
    }
    if (reasoning || reasoningWireMode === "snapshot") {
      this.staleWorkerAssistantReasoningByMessageId.set(messageId, reasoning)
    }
    const toolCallsAreSnapshot = !isChunk && Array.isArray(kwargs.tool_calls)
    const toolCalls = this.accumulateStaleWorkerToolCalls(messageId, kwargs, toolCallsAreSnapshot)
    if (
      !resolvedContent &&
      !reasoning &&
      !toolCallsAreSnapshot &&
      toolCalls.length === 0 &&
      contentWireMode !== "snapshot" &&
      reasoningWireMode !== "snapshot"
    ) {
      return []
    }
    return [
      {
        id: messageId,
        role: "assistant",
        content: resolvedContent,
        ...(contentWireMode === "snapshot" && { worker_content_source: "snapshot" }),
        // A late update belongs to this known old-turn slot, even when the store
        // has already appended another user turn. Do not infer a new occurrence.
        ...(scopedProviderTuple
          ? scopedProviderTuple
          : storedMessage?.role === "assistant" && {
              provider_source_id: getMessageProviderSourceId(storedMessage),
              provider_occurrence: getMessageProviderOccurrence(storedMessage) ?? 1,
              worker_provider_identity: storedMessage.worker_provider_identity
            }),
        ...((scopedProviderTuple || knownWireMatch) &&
          typeof kwargs.id === "string" && {
            worker_provider_wire_ids: [kwargs.id]
          }),
        ...((reasoning || reasoningWireMode === "snapshot") && { reasoning }),
        ...(toolCallsAreSnapshot
          ? workerToolCallSnapshot(toolCalls)
          : toolCalls.length > 0 && { tool_calls: toolCalls }),
        created_at: new Date()
      }
    ]
  }

  private findStaleWorkerWireAlias(
    messages: readonly Message[],
    turnPrefix: string,
    wireId: string,
    currentMessageId: string | undefined
  ): Message | undefined {
    const turnMessages = messages.filter((message) =>
      getMessageProviderSourceId(message).startsWith(turnPrefix)
    )
    const matches = turnMessages.filter(
      (message) =>
        message.role === "assistant" &&
        (message.worker_provider_wire_ids?.includes(wireId) || message.id === turnPrefix + wireId)
    )
    const [match] = matches
    if (
      matches.length === 1 &&
      match.worker_provider_identity &&
      match.worker_provider_wire_ids?.includes(wireId) &&
      (!currentMessageId || currentMessageId === match.id) &&
      turnMessages.at(-1) === match
    ) {
      return match
    }
    return undefined
  }

  private allocateStaleWorkerProviderMessageId(providerSourceId: string): string {
    let highestOccurrence = this.staleWorkerProviderOccurrenceCounts.get(providerSourceId) ?? 0
    const duplicatePrefix =
      `${providerSourceId}${MESSAGE_SAME_ROLE_DUPLICATE_MARKER}` +
      `${encodeURIComponent("assistant")}:`
    for (const message of useAppStore.getState().workerFocusMessages) {
      if (
        message.role !== "assistant" ||
        getMessageProviderSourceId(message) !== providerSourceId
      ) {
        continue
      }
      const declaredOccurrence = message.id.startsWith(duplicatePrefix)
        ? Number(message.id.slice(duplicatePrefix.length))
        : 1
      highestOccurrence = Math.max(
        highestOccurrence,
        Number.isInteger(declaredOccurrence) ? declaredOccurrence : 1
      )
    }
    const occurrence = highestOccurrence + 1
    this.staleWorkerProviderOccurrenceCounts.set(providerSourceId, occurrence)
    return occurrence > 1
      ? buildMessageSameRoleDuplicateId(providerSourceId, "assistant", occurrence)
      : providerSourceId
  }

  private accumulateStaleWorkerToolCalls(
    messageId: string,
    kwargs: SerializedMessageChunk["kwargs"],
    toolCallsAreSnapshot: boolean
  ): NonNullable<Message["tool_calls"]> {
    let callsById = this.staleWorkerToolCallsByMessageId.get(messageId)
    if (!callsById) {
      callsById = new Map()
      this.staleWorkerToolCallsByMessageId.set(messageId, callsById)
    }
    if (toolCallsAreSnapshot) {
      const declaredIds = new Set(kwargs?.tool_calls?.map((call) => call.id))
      for (const id of callsById.keys()) {
        if (!declaredIds.has(id)) callsById.delete(id)
      }
      for (const [key, id] of this.staleWorkerToolCallChunkIndexToId) {
        if (key.slice(0, key.lastIndexOf("\u001f")) === messageId && !declaredIds.has(id)) {
          this.staleWorkerToolCallChunkIndexToId.delete(key)
        }
      }
    }

    if (Array.isArray(kwargs?.tool_calls)) {
      for (const toolCall of kwargs.tool_calls) {
        if (!toolCall || typeof toolCall.id !== "string") continue
        const existing = callsById.get(toolCall.id)
        const incomingArgs =
          toolCall.args && typeof toolCall.args === "object" && !Array.isArray(toolCall.args)
            ? toolCall.args
            : undefined
        const args = this.hasToolArgs(incomingArgs)
          ? incomingArgs
          : (existing?.args ?? incomingArgs)
        callsById.set(toolCall.id, {
          id: toolCall.id,
          name: toolCall.name || existing?.name,
          argsText: existing?.argsText ?? "",
          ...(args && { args })
        })
      }
    }

    if (!toolCallsAreSnapshot && Array.isArray(kwargs?.tool_call_chunks)) {
      for (const chunk of kwargs.tool_call_chunks) {
        const indexKey =
          typeof chunk.index === "number" ? `${messageId}\u001f${chunk.index}` : undefined
        const toolCallId =
          chunk.id || (indexKey ? this.staleWorkerToolCallChunkIndexToId.get(indexKey) : undefined)
        if (!toolCallId) continue
        if (indexKey && chunk.id) {
          this.staleWorkerToolCallChunkIndexToId.set(indexKey, chunk.id)
        }
        const existing = callsById.get(toolCallId)
        const argsWireMode = readStreamMessageWireMode(
          (chunk as unknown as Record<string, unknown>)[STREAM_TOOL_CALL_ARGS_MODE_KEY]
        )
        const hasArgsUpdate =
          typeof chunk.args === "string" &&
          (chunk.args.length > 0 || argsWireMode === "snapshot")
        const argsText = hasArgsUpdate
          ? this.mergeToolCallChunkArgs(
              existing?.argsText ?? "",
              chunk.args!,
              argsWireMode
            )
          : (existing?.argsText ?? "")
        let args = argsWireMode === "snapshot" && hasArgsUpdate ? undefined : existing?.args
        if (argsText) {
          try {
            const parsed = JSON.parse(argsText)
            if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
              args = parsed as Record<string, unknown>
            }
          } catch {
            // Keep the prior complete value until the streamed JSON becomes valid.
          }
        }
        callsById.set(toolCallId, {
          id: toolCallId,
          name: chunk.name || existing?.name,
          argsText,
          ...(args ? { args } : {})
        })
      }
    }

    pruneMapToLimit(callsById, MAX_TRACKED_TOOL_CALLS)
    pruneMapToLimit(this.staleWorkerToolCallsByMessageId, MAX_TRACKED_MESSAGE_TOOL_CALLS)
    pruneMapToLimit(this.staleWorkerToolCallChunkIndexToId, MAX_TRACKED_TOOL_CALLS)
    return Array.from(callsById.values()).map((toolCall) => ({
      id: toolCall.id,
      name: toolCall.name ?? "",
      args: toolCall.args ?? {}
    }))
  }

  /**
   * Convert a workflow subagent's "values" snapshot (the broadcast `snapshotMessages`
   * array) into renderer `Message[]` for the live workflow tool-stream panel. Reuses
   * the proven coordinator values-mapper, but WITHOUT its `workerFocusView` coupling
   * (the workflow tap is keyed by runId+agentIndex, filtered by runId in
   * WorkflowRunPanel's subscription). Both live values and the finished sidecar
   * pass through this projection.
   */
  convertWorkflowAgentValuesSnapshot(
    snapshotMessages: unknown,
    syntheticThreadId: string
  ): Message[] {
    if (!Array.isArray(snapshotMessages) || snapshotMessages.length === 0) return []
    return this.createFocusedCoordinatorWorkerEventsFromValues(
      snapshotMessages as SerializedMessageChunk[],
      syntheticThreadId,
      true
    )
  }

  private async *createErrorGenerator(code: string, message: string): AsyncGenerator<StreamEvent> {
    yield {
      event: "error",
      data: { error: code, message }
    }
  }

  private async *createStreamGenerator(
    threadId: string,
    message: string,
    command: unknown,
    signal: AbortSignal,
    modelId?: string,
    agentMode?: TransportAgentMode,
    coordinatorInternalNotification = false,
    userMessageId?: string,
    managedAutoSendRunId?: string,
    chatImages?: import("../../../shared/file-attachment").SubmittedChatImage[],
    attachmentDelivery?: import("../../../shared/attachment-delivery").AttachmentDeliveryScope,
    attachmentInputs?: import("../../../shared/ordinary-attachment-delivery").OrdinaryAttachmentInputs,
    legacyFrozenImageReplay?: true,
    referencedDesignSnapshotIds?: string[]
  ): AsyncGenerator<StreamEvent> {
    // Create a queue to buffer events from IPC
    const eventQueue = new CursorQueue<QueuedStreamEvent>()
    const coalescedQueuedEvents = new Map<string, QueuedStreamEvent>()
    let resolveNext: ((value: StreamEvent | null) => void) | null = null
    let isDone = false
    let terminalReceived = false
    let reachedDoneBoundary = false

    // Generate a run ID for this stream
    const runId = managedAutoSendRunId ?? crypto.randomUUID()

    // Emit metadata event first to establish run context
    yield {
      event: "metadata",
      data: {
        run_id: runId,
        thread_id: threadId
      }
    }
    yield this.createSubagentLogResetEvent()
    yield this.createSubagentToolCountEvent()
    // Async generators do not start until the first next(). An already-aborted
    // signal will not replay its event, so never start IPC work in that state.
    if (signal.aborted) return
    let currentAgentMode: TransportAgentMode = agentMode ?? "normal"

    const enqueueImmediateStreamEvent = (sdkEvent: StreamEvent): void => {
      if (resolveNext) {
        const resolve = resolveNext
        resolveNext = null
        resolve(sdkEvent)
        return
      }

      const coalesceKey = this.getStreamEventCoalesceKey(sdkEvent)
      const queued = coalesceKey ? coalescedQueuedEvents.get(coalesceKey) : undefined
      if (queued) {
        queued.event = sdkEvent
        return
      }
      const nextQueued = { event: sdkEvent, ...(coalesceKey && { coalesceKey }) }
      eventQueue.push(nextQueued)
      if (coalesceKey) coalescedQueuedEvents.set(coalesceKey, nextQueued)
    }

    const pendingMainReasoningSnapshots = new Map<string, StreamEvent>()
    let mainReasoningSnapshotTimer: ReturnType<typeof setTimeout> | null = null
    const flushPendingMainReasoningSnapshots = (): void => {
      if (mainReasoningSnapshotTimer) {
        clearTimeout(mainReasoningSnapshotTimer)
        mainReasoningSnapshotTimer = null
      }
      if (pendingMainReasoningSnapshots.size === 0) return
      const snapshots = Array.from(pendingMainReasoningSnapshots.values())
      pendingMainReasoningSnapshots.clear()
      for (const snapshot of snapshots) enqueueImmediateStreamEvent(snapshot)
    }
    const enqueueStreamEvent = (sdkEvent: StreamEvent): void => {
      const reasoningSnapshotKey = getMainReasoningSnapshotKey(sdkEvent)
      if (reasoningSnapshotKey) {
        pendingMainReasoningSnapshots.set(reasoningSnapshotKey, sdkEvent)
        if (!mainReasoningSnapshotTimer) {
          mainReasoningSnapshotTimer = setTimeout(
            flushPendingMainReasoningSnapshots,
            MAIN_REASONING_SNAPSHOT_INTERVAL_MS
          )
        }
        return
      }

      // Content/tool boundaries and terminal events must observe the latest
      // reasoning first, so they synchronously drain the pending snapshots.
      flushPendingMainReasoningSnapshots()
      enqueueImmediateStreamEvent(sdkEvent)
    }
    this.deferredStreamEventSink = enqueueStreamEvent

    const attachmentArgs: [images?: typeof chatImages, delivery?: typeof attachmentDelivery, inputs?: typeof attachmentInputs, legacyReplay?: true, designIds?: string[]] =
      referencedDesignSnapshotIds?.length ? [chatImages, attachmentDelivery, attachmentInputs, legacyFrozenImageReplay, referencedDesignSnapshotIds] :
      legacyFrozenImageReplay ? [chatImages, attachmentDelivery, attachmentInputs, true] :
        attachmentDelivery || attachmentInputs?.partsV2 ? [chatImages, attachmentDelivery, attachmentInputs] : chatImages?.length ? [chatImages] : []
    const subscribeToIPCEvents = (onEvent: (ipcEvent: AgentIPCEvent) => void): (() => void) =>
      managedAutoSendRunId
        ? window.api.agent.observeManagedAutoSendStream(managedAutoSendRunId, onEvent)
        : window.api.agent.streamAgent(
            threadId,
            message,
            command,
            onEvent,
            modelId,
            agentMode,
            coordinatorInternalNotification,
            userMessageId,
            ...attachmentArgs
          )
    const cleanup = subscribeToIPCEvents((ipcEvent) => {
      if (terminalReceived) return
      if (ipcEvent.type === "stream" && ipcEvent.protectDraft) this.protectedStream = signal
      if (
        ipcEvent.type === "custom" &&
        (ipcEvent.data as { type?: unknown; mode?: unknown } | undefined)?.type === "agent_mode"
      ) {
        const nextMode = (ipcEvent.data as { mode?: unknown }).mode
        if (nextMode === "normal" || nextMode === "coordinator") {
          currentAgentMode = nextMode
        }
      }
      // Convert IPC events to SDK format
      const sdkEvents = this.convertToSDKEvents(ipcEvent as IPCEvent, threadId, currentAgentMode)

      for (const sdkEvent of sdkEvents) {
        if (sdkEvent.event === "done" || sdkEvent.event === "error") {
          for (const recoveryEvent of this.createActiveSubagentAssistantLosslessEvents()) {
            enqueueStreamEvent(recoveryEvent)
          }
          isDone = true
          terminalReceived = true
          if (managedAutoSendRunId) {
            this.options.onManagedAutoSendRunTerminal?.(managedAutoSendRunId)
          }
        }
        enqueueStreamEvent(sdkEvent)
        if (terminalReceived) break
      }
    })

    let cleanedUp = false
    const abortListener = (): void => {
      flushPendingMainReasoningSnapshots()
      cleanupOnce()
      isDone = true
      terminalReceived = true
      const durableTranscriptEvents = eventQueue.toArray().filter((queued) => {
        if (queued.event.event !== "custom") return true
        const data = queued.event.data
        if (!data || typeof data !== "object") return true
        const type = (data as { type?: unknown }).type
        return !["subagent_log_entry", "subagent_tool_count", "subagent_log_reset"].includes(
          String(type ?? "")
        )
      })
      eventQueue.replace(durableTranscriptEvents)
      coalescedQueuedEvents.clear()
      for (const queued of durableTranscriptEvents) {
        if (queued.coalesceKey) coalescedQueuedEvents.set(queued.coalesceKey, queued)
      }
      const recoveryEvents = this.createActiveSubagentAssistantLosslessEvents()
      for (const recoveryEvent of recoveryEvents) enqueueStreamEvent(recoveryEvent)
      if (resolveNext) {
        const resolve = resolveNext
        resolveNext = null
        resolve(null)
      }
    }
    const cleanupOnce = (): void => {
      if (cleanedUp) return
      cleanedUp = true
      if (mainReasoningSnapshotTimer) {
        clearTimeout(mainReasoningSnapshotTimer)
        mainReasoningSnapshotTimer = null
      }
      pendingMainReasoningSnapshots.clear()
      cleanup()
      signal.removeEventListener("abort", abortListener)
    }

    // Handle abort signal
    signal.addEventListener("abort", abortListener)

    try {
      // Yield events as they come in
      while (!isDone || eventQueue.length > 0) {
        // Check for queued events first
        if (eventQueue.length > 0) {
          const queued = eventQueue.dequeue()!
          if (
            queued.coalesceKey &&
            coalescedQueuedEvents.get(queued.coalesceKey) === queued
          ) {
            coalescedQueuedEvents.delete(queued.coalesceKey)
          }
          const event = queued.event
          if (event.event === "done") {
            reachedDoneBoundary = true
            break
          }
          yield event
          if (event.event === "error") break
          continue
        }

        // Wait for the next event
        const event = await new Promise<StreamEvent | null>((resolve) => {
          resolveNext = resolve
        })

        if (event === null) {
          break
        }

        if (event.event === "done") {
          reachedDoneBoundary = true
          break
        }

        yield event

        if (event.event === "error") {
          break
        }
      }
    } finally {
      cleanupOnce()
      if (this.protectedStream === signal) this.protectedStream = undefined
      this.clearActiveSubagentAssistantState()
      if (this.deferredStreamEventSink === enqueueStreamEvent) {
        this.deferredStreamEventSink = undefined
      }
      // Stable signatures are retained only after the generator drains through
      // the normal done boundary. Abort, error, or early consumer cancellation
      // may leave queued transcript rows undelivered, so allow the next stream to
      // hydrate them again.
      if (!reachedDoneBoundary) {
        this.subagentStableTranscriptSignaturesByThread.delete(threadId)
      }
      if (this.options.managedAutoSendRunId === managedAutoSendRunId) {
        this.options.managedAutoSendRunId = undefined
      }
    }
  }

  seedSubagentTranscriptBaseline(
    threadId: string,
    transcripts: Readonly<Record<string, readonly Message[]>>
  ): void {
    const signatures = this.getSubagentStableTranscriptSignatures(threadId)
    const recentTranscripts = Object.entries(transcripts).slice(
      -MAX_TRACKED_SUBAGENT_EXECUTIONS
    )
    for (const [subagentId, messages] of recentTranscripts) {
      this.seededSubagentExecutionIds.add(subagentId)
      const scopedMatch = /^(.*)::(?:execution-\d+|invocation-[a-z0-9-]+)$/.exec(subagentId)
      const rawToolCallId = scopedMatch?.[1] ?? subagentId
      const legacyExecutionIds = this.seededSubagentExecutionIdsByToolCallId.get(rawToolCallId) ?? []
      if (!legacyExecutionIds.includes(subagentId)) {
        legacyExecutionIds.push(subagentId)
        legacyExecutionIds.sort((left, right) => {
          const legacyOrdinal = (value: string): number => {
            if (value === rawToolCallId) return 1
            const match = /::execution-(\d+)$/.exec(value)
            return match ? Number(match[1]) : Number.MAX_SAFE_INTEGER
          }
          return legacyOrdinal(left) - legacyOrdinal(right)
        })
        this.seededSubagentExecutionIdsByToolCallId.set(
          rawToolCallId,
          keepRecentItems(
            legacyExecutionIds,
            MAX_TRACKED_SUBAGENT_EXECUTIONS_PER_TOOL_CALL
          )
        )
      }
      for (const message of messages) {
        if (typeof message.content !== "string") continue
        if (message.id === `subagent-prompt-${subagentId}`) {
          const promptFingerprint =
            message.subagent_prompt_fingerprint ||
            this.fingerprintSubagentTranscriptContent(message.content)
          this.seededSubagentPromptFingerprintByExecutionId.set(
            subagentId,
            promptFingerprint
          )
          // Older scopes were mutable UI IDs, so only task-v1 identifies a persisted invocation.
          if (
            message.subagent_tool_call_id &&
            message.subagent_invocation_scope?.startsWith("task-v1-")
          ) {
            this.subagentPromptInvocationIdentityByExecutionId.set(
              subagentId,
              JSON.stringify([
                message.subagent_tool_call_id,
                message.subagent_invocation_scope
              ])
            )
          }
          signatures.set(
            `prompt:${subagentId}`,
            message.subagent_name || message.subagent_description || message.subagent_type
              ? JSON.stringify([
                  promptFingerprint,
                  message.subagent_name ?? "",
                  message.subagent_description ?? "",
                  message.subagent_type ?? ""
                ])
              : promptFingerprint
          )
          continue
        }
        if (message.id !== `subagent-final-${subagentId}`) continue
        const signature = buildSubagentFinalSignature({
          isError: message.is_error === true,
          status: message.status,
          contentFingerprint:
            message.subagent_content_fingerprint ||
            this.fingerprintSubagentTranscriptContent(message.content),
          reasoningFingerprint:
            message.subagent_reasoning_fingerprint ||
            this.fingerprintSubagentTranscriptContent(message.reasoning ?? "")
        })
        signatures.set(`final:${subagentId}`, signature)
        signatures.set(
          `final-content:${subagentId}`,
          buildSubagentFinalSignature({
            isError: message.is_error === true,
            status: message.status,
            contentFingerprint:
              message.subagent_content_fingerprint ||
              this.fingerprintSubagentTranscriptContent(message.content),
            reasoningFingerprint: this.fingerprintSubagentTranscriptContent("")
          })
        )
        for (const replacedId of message.replaced_message_ids ?? []) {
          signatures.set(`final-replacement:${subagentId}:${replacedId}`, signature)
        }
      }
    }
    pruneSetToLimit(this.seededSubagentExecutionIds, MAX_TRACKED_SUBAGENT_EXECUTIONS)
    pruneMapToLimit(
      this.seededSubagentExecutionIdsByToolCallId,
      MAX_TRACKED_SUBAGENT_EXECUTIONS
    )
    pruneMapToLimit(
      this.seededSubagentPromptFingerprintByExecutionId,
      MAX_TRACKED_SUBAGENT_EXECUTIONS
    )
    pruneMapToLimit(
      this.subagentPromptInvocationIdentityByExecutionId,
      MAX_TRACKED_SUBAGENT_EXECUTIONS
    )
    pruneMapToLimit(signatures, MAX_TRACKED_SUBAGENT_SIGNATURES_PER_THREAD)
  }

  private getStreamEventCoalesceKey(event: StreamEvent): string | undefined {
    if (event.event !== "custom" || !event.data || typeof event.data !== "object") {
      return undefined
    }
    const data = event.data as Record<string, unknown>
    if (data.type === "subagent_transcript_message") {
      if (data.discardedLogIds) return undefined
      const subagentId = typeof data.subagentId === "string" ? data.subagentId : ""
      const message = data.subagentMessage
      if (!subagentId || !message || typeof message !== "object") return undefined
      const transcriptMessage = message as {
        id?: unknown
        role?: unknown
        content_priority?: unknown
      }
      const messageId = transcriptMessage.id
      // Only provisional live assistants are replaceable state snapshots. Final
      // repairs, prompts and tool results carry order-sensitive metadata and
      // must remain separate events so backlog and real-time reduction agree.
      return typeof messageId === "string" &&
        transcriptMessage.role === "assistant" &&
        (transcriptMessage.content_priority ?? 0) === 0 &&
        messageId.startsWith("subagent-assistant-")
        ? JSON.stringify(["subagent-transcript", subagentId, messageId])
        : undefined
    }
    if (data.type === "subagent_log_entry") {
      const entry = data.entry
      const logEntry =
        entry && typeof entry === "object"
          ? (entry as { id?: unknown; kind?: unknown; subagentToolCallId?: unknown })
          : undefined
      // Tool call/result log events are reducer patches: the result intentionally
      // omits the earlier argument summary. Only assistant logs are complete
      // snapshots that can safely replace an older queued version.
      if (logEntry?.kind !== "assistant") return undefined
      const entryId = logEntry.id
      const ownerId =
        logEntry.subagentToolCallId
      return typeof entryId === "string"
        ? JSON.stringify(["subagent-log", ownerId ?? "", entryId])
        : undefined
    }
    return undefined
  }

  /**
   * Convert IPC events to LangGraph SDK format
   * Returns an array since a single IPC event may produce multiple SDK events
   */
  private convertToSDKEvents(
    event: IPCEvent,
    threadId: string,
    agentMode: TransportAgentMode = "normal"
  ): StreamEvent[] {
    const events: StreamEvent[] = []

    switch (event.type) {
      // Raw stream events from LangGraph - parse and convert
      case "stream": {
        const streamEvents = this.processStreamEvent(event, agentMode, threadId)
        events.push(...streamEvents)
        break
      }

      // Legacy: Token streaming for real-time typing effect
      case "token":
        events.push({
          event: "messages",
          data: [
            { id: event.messageId, type: "ai", content: event.token },
            { langgraph_node: "agent" }
          ]
        })
        break

      // Legacy: Tool call chunks
      case "tool_call":
        events.push({
          event: "custom",
          data: {
            type: "tool_call",
            messageId: event.messageId,
            tool_calls: event.tool_calls
          }
        })
        break

      // Legacy: Full state values
      case "values": {
        const { todos, files, workspacePath, subagents, interrupt } = event.data

        // Only emit values event if todos is defined
        // Avoid emitting { todos: [] } when undefined, which would wipe out existing todos
        if (todos !== undefined) {
          events.push({
            event: "values",
            data: { todos }
          })
        }

        // Emit files/workspace
        if (files) {
          const filesList = Array.isArray(files)
            ? files
            : Object.entries(files).map(([path, data]) => ({
                path,
                is_dir: false,
                size:
                  typeof (data as { content?: string })?.content === "string"
                    ? (data as { content: string }).content.length
                    : undefined
              }))

          if (filesList.length) {
            events.push({
              event: "custom",
              data: { type: "workspace", files: filesList, path: workspacePath || "/" }
            })
          }
        }

        // Emit subagents
        if (subagents?.length) {
          events.push({
            event: "custom",
            data: { type: "subagents", subagents }
          })
        }

        // Emit interrupt - handle both legacy format and new langchain HITL format
        if (interrupt) {
          // Check if this is the new array format from langchain HITL
          if (Array.isArray(interrupt) && interrupt.length > 0) {
            const interruptValue = interrupt[0]?.value
            const actionRequests = interruptValue?.actionRequests
            const reviewConfigs = interruptValue?.reviewConfigs

            if (actionRequests?.length) {
              const firstAction = actionRequests[0]
              const reviewConfig = reviewConfigs?.find(
                (rc: { actionName: string }) => rc.actionName === firstAction.name
              )

              events.push({
                event: "custom",
                data: {
                  type: "interrupt",
                  request: {
                    id: firstAction.id || crypto.randomUUID(),
                    tool_call: {
                      id: firstAction.id,
                      name: firstAction.name,
                      args: firstAction.args || {}
                    },
                    allowed_decisions: reviewConfig?.allowedDecisions || [
                      "approve",
                      "reject",
                      "edit"
                    ],
                    allowRuntimeRestoredCheckpointResume: true
                  }
                }
              })
            }
          } else if (interrupt.tool_call) {
            // Legacy format with direct tool_call property
            events.push({
              event: "custom",
              data: {
                type: "interrupt",
                request: {
                  id: interrupt.id || crypto.randomUUID(),
                  tool_call: interrupt.tool_call,
                  allowed_decisions: ["approve", "reject", "edit"],
                  allowRuntimeRestoredCheckpointResume: true
                }
              }
            })
          }
        }
        break
      }

      // Custom events (e.g. routing_result) sent directly from main process
      case "custom": {
        const data = event.data
        if (data?.type === "tool_phase") {
          const call = data.invocation as ToolInvocation | undefined
          if (typeof call?.parentId === "string") {
            if (call.checkpointNs && call.callId) {
              this.mainToolByNamespace.set(call.checkpointNs, call.callId)
            }
            events.push({ event: "custom", data: {
              ...data, invocation: { ...call, parentId: this.resolveMainAssistantMessageIdAlias(call.parentId) }
            } })
          }
          break
        }
        if (data?.type === "child_tool_phase") {
          const owner = data.owner
          const call = data.invocation as ToolInvocation | undefined
          if (typeof owner !== "string" || !call?.callId || !call.parentId) break
          const execution = this.currentSubagentExecutionId(owner)
          // A reused raw task id is insufficient proof of which dispatch emitted this event.
          if ((this.subagentExecutionIdsByToolCallId.get(owner)?.length ?? 0) > 1 ||
              (execution && !this.runningSubagentIds.has(execution))) break
          const bound = execution && this.childPhaseRows.get(execution)
          if (execution && bound && bound.source === call.parentId) {
            events.push(this.childPhaseEvent(execution, bound.row, call, data.toolPhase as ToolPhase))
          } else if (call.slot < 128 && (this.earlyChildPhases.has(owner) || this.earlyChildPhases.size < 64)) {
            const pending = this.earlyChildPhases.get(owner) ?? new Map()
            pending.set(call.slot, { call, phase: data.toolPhase as ToolPhase })
            this.earlyChildPhases.set(owner, pending)
          }
          break
        }
        if (data?.type === "subagent_started" && typeof data.owner === "string") {
          const pending = this.currentSubagentByToolCallId.get(data.owner)
          if (!pending || typeof pending === "string") break
          const { scope, parent, args } = pending
          const key = JSON.stringify([data.owner, scope])
          // Reclaim a restored transcript once. A later live dispatch can reuse the provider ID.
          const restore = this.seededSubagentExecutionIdsByToolCallId.has(data.owner) &&
            !this.subagentExecutionIdByInvocation.has(key)
          const { executionId } = this.registerSubagent(data.owner, args, parent, restore, scope, true)
          if (!restore) this.setSubagentInvocationMapping(key, executionId)
          events.push(this.createSubagentEvent({ id: data.owner, parent }))
          const seed = this.createSubagentPromptSeedEvent(threadId, executionId, args, data.owner, scope)
          if (seed) events.push(seed)
          break
        }
        if (data?.type === "subagent_returned" && typeof data.owner === "string") {
          const subagentId = this.currentSubagentExecutionId(data.owner)
          if (subagentId && this.runningSubagentIds.has(subagentId)) {
            events.push({ event: "custom", data: { type: "subagent_returned", subagentId } })
          }
          break
        }
        if (data?.type === "subagent_draft_discard" && typeof data.owner === "string") {
          const owner = this.currentSubagentExecutionId(data.owner) ?? data.owner
          const message = data.message as { id: string; content: string }
          if (this.activeSubagentAssistants.get(owner)?.transcriptMessageId !== message?.id) break
          const logIds = [message.id]
          for (const call of this.getSubagentTranscriptToolCalls(message.id)) {
            const key = this.buildSubagentInnerToolKey(owner, call.id)
            const log = this.subagentToolLogEntryIds.get(key)
            if (log) logIds.push(log)
            this.subagentToolLogEntryIds.delete(key)
            this.subagentToolCallIds.delete(key)
            this.subagentToolOwnerIds.get(call.id)?.delete(owner)
            this.accumulatedToolCalls.delete(this.getAccumulatedToolCallKey(call.id, message.id))
          }
          this.childPhaseRows.delete(owner)
          this.earlyChildPhases.delete(data.owner)
          this.sealSubagentAssistant(owner)
          this.subagentTerminalAssistantCandidates.delete(owner)
          const sa = this.activeSubagents.get(owner)
          if (sa?.currentTool && logIds.length > 1) {
            sa.currentTool = undefined
            events.push(this.createSubagentPatchEvent(owner, { currentTool: undefined }))
          }
          this.subagentToolCallCount = this.subagentToolCallIds.size
          events.push(this.createSubagentToolCountEvent(), {
            event: "custom",
            data: {
              type: "subagent_transcript_message", subagentId: owner, discardedLogIds: logIds,
              subagentMessage: { ...message, created_at: new Date() }
            }
          })
          break
        }
        if (
          data?.type === "message_id_alias" &&
          data.currentRunCompleted === true &&
          data.role === "assistant"
        ) {
          this.adoptCurrentRunCompletedAssistantAlias(data)
        }
        if (data?.type === "current_run_user_injected") {
          const completedAssistantId =
            typeof data.completedAssistantId === "string"
              ? data.completedAssistantId.trim()
              : ""
          const completedAssistantContent =
            typeof data.completedAssistantContent === "string"
              ? data.completedAssistantContent
              : Array.isArray(data.completedAssistantContent)
                ? extractSerializedContent(
                    data.completedAssistantContent as Array<{ type: string; text?: string }>
                  )
                : undefined
          if (completedAssistantId) {
            const reservation =
              this.reserveCurrentRunCompletedAssistantSlot(completedAssistantId)
            const { messageIndex, emittedPreviousId } = reservation
            if (emittedPreviousId) {
              events.push({
                event: "custom",
                data: {
                  type: "message_id_alias",
                  fromId: emittedPreviousId,
                  toId: completedAssistantId,
                  role: "assistant",
                  currentRunCompleted: true,
                  rendererOnlyAlias: true,
                  providerSourceId: completedAssistantId,
                  providerOccurrence: 1
                }
              })
            }
            if (completedAssistantContent !== undefined) {
              if (data.completedAssistantProviderIdless === true) {
                this.rememberMainAssistantProviderIdentity(messageIndex, {
                  providerSourceId: completedAssistantId,
                  providerOccurrence: 1
                })
                this.pendingIdlessCompletedAssistantRoute = {
                  stableId: completedAssistantId,
                  messageIndex,
                  content: completedAssistantContent
                }
              }
              const identity = this.mainAssistantProviderIdentityByIndex.get(messageIndex)
              this.mainAssistantTextByMessageId.set(
                completedAssistantId,
                completedAssistantContent
              )
              this.rememberEmittedMessage(completedAssistantId)
              // The durable boundary can precede the provider's final stream chunk.
              // Seed an authoritative snapshot (never a text delta) before users,
              // including providers that reuse one id across several completions.
              events.push({
                event: "custom",
                data: {
                  type: "coordinator_ai_snapshot_message",
                  assistantMessage: {
                    id: completedAssistantId,
                    type: "ai",
                    content: completedAssistantContent,
                    ...(identity ? {
                      provider_source_id: identity.providerSourceId,
                      provider_occurrence: identity.providerOccurrence
                    } : {})
                  }
                }
              })
            }
          }
          this.sealCurrentRunCompletedAssistant(Boolean(completedAssistantId))
          // Capture the committed prefix before a second guide can replay an
          // unnumbered tool receipt across the first guide's user boundary.
          events.push({ event: "custom", data })
          const injectedMessages = Array.isArray(data.messages) ? data.messages : []
          for (const injectedMessage of injectedMessages) {
            if (
              !injectedMessage ||
              typeof injectedMessage !== "object" ||
              typeof injectedMessage.id !== "string" ||
              !injectedMessage.id ||
              typeof injectedMessage.content !== "string"
            ) {
              continue
            }
            this.currentRunCommittedGuides.set(injectedMessage.id, injectedMessage.content)
            events.push({
              event: "messages",
              data: [
                {
                  id: injectedMessage.id,
                  type: "human",
                  content: injectedMessage.content
                },
                { langgraph_node: "agent" }
              ]
            })
          }
          break
        }
        if (data?.type === "stream_retry_reset") {
          this.childPhaseRows.clear()
          this.earlyChildPhases.clear()
          this.mainToolByNamespace.clear()
          const requestedDiscardedMessageIds = Array.isArray(data.discardedMessageIds)
            ? data.discardedMessageIds.filter((id): id is string => typeof id === "string")
            : []
          const messages = transformSerializedValuesMessages(
            Array.isArray(data.messages) ? (data.messages as SerializedMessageChunk[]) : [],
            this.currentRunCommittedGuides,
            data.deferSubagents === true
          )
          const discardedMessageIds = this.resetMainStreamAttempt(
            requestedDiscardedMessageIds,
            messages
          )
          this.advanceFallbackIndexesFromValuesMessages(messages)
          // A values event replaces useStream's partial message state with the
          // last checkpointed snapshot before the retry begins.
          events.push({ event: "values", data: { messages } })
          events.push({
            event: "custom",
            data: { ...data, messages, discardedMessageIds }
          })
          break
        }
        if (data?.type === "goal_subturn_complete" && Array.isArray(data.messages)) {
          this.resetCurrentAssistantMessage()
          const messages = transformSerializedValuesMessages(
            data.messages as SerializedMessageChunk[]
          )
          this.advanceFallbackIndexesFromValuesMessages(messages)
          events.push({
            event: "custom",
            data: {
              ...data,
              messages
            }
          })
          break
        }
        events.push({
          event: "custom",
          data
        })
        break
      }

      case "error":
        events.push(...this.flushPendingIdlessCompletedAssistantAsGuided())
        events.push({
          event: "error",
          data: { error: event.error || "STREAM_ERROR", message: event.message ?? event.error }
        })
        break

      case "done":
        events.push(...this.flushPendingIdlessCompletedAssistantAsGuided())
        events.push({
          event: "done",
          data: { thread_id: threadId }
        })
        break
    }

    const resetRoleCollisionBaseline =
      event.type === "custom" && event.data?.type === "stream_retry_reset"
    return this.normalizeMainMessageRoleCollisionEvents(
      events,
      resetRoleCollisionBaseline
    )
  }

  private normalizeMainMessageRoleCollisionEvents(
    events: StreamEvent[],
    resetBaseline: boolean = false
  ): StreamEvent[] {
    if (resetBaseline) this.mainMessageRoleCollisionBaseline.clear()

    const normalizeMessages = <T extends RoleCollisionMessage>(messages: T[]): T[] => {
      const normalized = normalizeMessageRoleCollisionIds(
        [...this.mainMessageRoleCollisionBaseline.values()],
        messages
      )
      for (const message of normalized) {
        this.mainMessageRoleCollisionBaseline.set(
          getMessageRoleCollisionIdentity(message),
          { id: message.id, role: message.role, type: message.type }
        )
      }
      pruneMapToLimit(
        this.mainMessageRoleCollisionBaseline,
        MAX_TRACKED_EMITTED_MESSAGES
      )
      return normalized
    }

    return events.map((event) => {
      if (
        event.event === "custom" &&
        event.data &&
        typeof event.data === "object" &&
        "type" in event.data &&
        event.data.type === "coordinator_ai_snapshot_message" &&
        "assistantMessage" in event.data
      ) {
        const message = event.data.assistantMessage as RoleCollisionMessage | undefined
        if (message?.type !== "ai" || typeof message.id !== "string") return event
        const normalizedMessage = normalizeMessages([message])[0]
        return normalizedMessage === message
          ? event
          : { ...event, data: { ...event.data, assistantMessage: normalizedMessage } }
      }

      if (event.event === "messages" && Array.isArray(event.data)) {
        const [message, metadata] = event.data as [RoleCollisionMessage, unknown]
        if (!message || typeof message !== "object" || typeof message.id !== "string") {
          return event
        }
        const normalizedMessage = normalizeMessages([message])[0]
        return normalizedMessage === message
          ? event
          : { ...event, data: [normalizedMessage, metadata] }
      }

      if (
        event.event === "values" &&
        event.data &&
        typeof event.data === "object" &&
        !Array.isArray(event.data)
      ) {
        const values = event.data as Record<string, unknown>
        if (!Array.isArray(values.messages)) return event
        const identifiedMessages = values.messages.filter(
          (message): message is RoleCollisionMessage =>
            Boolean(
              message &&
              typeof message === "object" &&
              !Array.isArray(message) &&
              typeof (message as { id?: unknown }).id === "string"
            )
        )
        if (identifiedMessages.length !== values.messages.length) return event
        const normalizedMessages = normalizeMessages(identifiedMessages)
        return {
          ...event,
          data: { ...values, messages: normalizedMessages }
        }
      }

      return event
    })
  }

  private createFocusedCoordinatorWorkerEventsFromValues(
    messages: SerializedMessageChunk[],
    workerThreadId: string,
    workflowSnapshot = false
  ): Message[] {
    const converted: Message[] = []
    const currentTurnWireIds = new Map<Message, string>()
    const currentWorkerTurn = this.workerCurrentTurnByThread.get(workerThreadId)
    const visibleHumanCount = messages.filter(
      (message) =>
        this.isSerializedHumanMessage(message) &&
        message.kwargs?.additional_kwargs?.cmb_internal_coordinator_notification !== true
    ).length
    const firstVisibleWorkerTurn =
      typeof currentWorkerTurn === "number" && Number.isFinite(currentWorkerTurn)
        ? Math.max(1, currentWorkerTurn - visibleHumanCount + 1)
        : 1
    let messageWorkerTurn =
      visibleHumanCount > 0
        ? Math.max(1, firstVisibleWorkerTurn - 1)
        : (currentWorkerTurn ?? 1)
    let nextHumanWorkerTurn = firstVisibleWorkerTurn
    let latestAiIndex = -1
    for (let index = messages.length - 1; index >= 0; index -= 1) {
      const message = messages[index]
      if (isSerializedSummarizationMessage(message)) continue
      const kwargs = message.kwargs || {}
      const className = this.getSerializedMessageClassName(message)
      if (
        kwargs.additional_kwargs?.cmb_internal_coordinator_notification !== true &&
        !className.includes("System") &&
        kwargs.type !== "system" &&
        this.isSerializedAIMessage(message)
      ) {
        latestAiIndex = index
        break
      }
    }
    for (let index = 0; index < messages.length; index += 1) {
      const message = messages[index]
      if (isSerializedSummarizationMessage(message)) continue
      const kwargs = message.kwargs || {}
      const className = this.getSerializedMessageClassName(message)
      const additionalKwargs = kwargs.additional_kwargs
      if (additionalKwargs?.cmb_internal_coordinator_notification === true) continue
      if (className.includes("System") || kwargs.type === "system") continue
      if (this.isSerializedHumanMessage(message)) {
        messageWorkerTurn = nextHumanWorkerTurn
        nextHumanWorkerTurn += 1
      }

      const isAssistantMessage = this.isSerializedAIMessage(message)
      const content = this.extractContent(kwargs.content)
      const hasLossyWorkflowIdentity =
        workflowSnapshot &&
        (isLegacyTruncatedWorkflowIdentity(
          additionalKwargs?.[MESSAGE_PROVIDER_SOURCE_ID_METADATA_KEY]
        ) ||
          isLegacyTruncatedWorkflowIdentity(kwargs.tool_call_id))
      const explicitProviderTuple = hasLossyWorkflowIdentity
        ? undefined
        : getMessageProviderTupleFromMetadata(additionalKwargs)
      const providerTuple =
        explicitProviderTuple && !workflowSnapshot
          ? {
              ...explicitProviderTuple,
              provider_source_id:
                currentWorkerTurn !== undefined || visibleHumanCount > 0
                  ? this.createFocusedWorkerMessageIdForTurn(
                      workerThreadId,
                      explicitProviderTuple.provider_source_id,
                      messageWorkerTurn
                    )
                  : explicitProviderTuple.provider_source_id,
              worker_provider_identity: true
            }
          : explicitProviderTuple
      const reasoning = isAssistantMessage ? extractVisibleReasoning(kwargs) : ""
      const toolCalls = this.isSerializedAIMessage(message)
        ? this.hydrateToolCallsWithAccumulatedArgs(kwargs.tool_calls ?? [], false)
        : []
      const snapshotIndex = getWorkerSnapshotFallbackIndex(message, index)
      const snapshotFallbackId = createWorkerSnapshotFallbackMessageId(snapshotIndex)
      const scopedSnapshotFallbackId =
        typeof currentWorkerTurn === "number" && Number.isFinite(currentWorkerTurn)
          ? this.createFocusedWorkerMessageIdForTurn(
              workerThreadId,
              snapshotFallbackId,
              messageWorkerTurn
            )
          : snapshotFallbackId
      const providerMessageId =
        typeof kwargs.id === "string"
          ? typeof currentWorkerTurn === "number" && Number.isFinite(currentWorkerTurn)
            ? this.createFocusedWorkerMessageIdForTurn(
                workerThreadId,
                kwargs.id,
                messageWorkerTurn
              )
            : kwargs.id
          : undefined
      const liveAssistantId =
        this.isSerializedAIMessage(message) && index === latestAiIndex
          ? this.workerCurrentMessageIds.get(workerThreadId)
          : undefined
      const rawId = providerMessageId || liveAssistantId || scopedSnapshotFallbackId
      if (this.isSerializedHumanMessage(message)) {
        converted.push({
          id: rawId,
          role: "user",
          content,
          ...providerTuple,
          worker_snapshot_index: snapshotIndex,
          created_at: new Date()
        })
        continue
      }

      if (this.isSerializedAIMessage(message)) {
        const assistant: Message = {
          id: rawId,
          role: "assistant",
          content,
          ...providerTuple,
          ...(!workflowSnapshot &&
            providerTuple &&
            typeof kwargs.id === "string" && {
              worker_provider_wire_ids: [kwargs.id]
            }),
          worker_snapshot_index: snapshotIndex,
          ...(reasoning && { reasoning }),
          ...(Array.isArray(kwargs.tool_calls) &&
            workerToolCallSnapshot(toolCalls as NonNullable<Message["tool_calls"]>)),
          created_at: new Date()
        }
        converted.push(assistant)
        if (
          !workflowSnapshot &&
          typeof kwargs.id === "string" &&
          (currentWorkerTurn === undefined || messageWorkerTurn === currentWorkerTurn)
        ) {
          currentTurnWireIds.set(assistant, kwargs.id)
        }
        continue
      }

      if (this.isSerializedToolMessage(message) && kwargs.tool_call_id) {
        converted.push({
          ...this.createWorkerToolResult(rawId, content, kwargs, providerTuple),
          worker_snapshot_index: snapshotIndex
        })
      }
    }
    if (workflowSnapshot) {
      const first = messages[0]
      const precedingPromptIndex =
        first?.kwargs?.additional_kwargs?.[WORKFLOW_PRECEDING_PROMPT_INDEX_KEY]
      return normalizeWorkflowSnapshotMessageIds(
        coalesceSnapshotMessageAliases(converted, {
          scope: workerThreadId,
          precedingPromptIndex:
            typeof precedingPromptIndex === "number" &&
            Number.isSafeInteger(precedingPromptIndex) &&
            precedingPromptIndex > 0 &&
            precedingPromptIndex < getWorkerSnapshotFallbackIndex(first, 0)
              ? precedingPromptIndex
              : undefined
        })
      )
    }
    const completeSnapshot = this.reconcileWorkerSnapshotWireAliases(
      workerThreadId,
      converted,
      currentTurnWireIds
    )

    const previousActiveMessageId = this.workerCurrentMessageIds.get(workerThreadId)
    const previousActiveProviderSourceId = this.workerCurrentProviderSourceIds.get(workerThreadId)
    const workerFocusState = useAppStore.getState()
    const storeBaseline =
      workerFocusState.workerFocusMessagesThreadId === workerThreadId
        ? workerFocusState.workerFocusMessages
        : []
    const latestStoredUserIndex = storeBaseline.findLastIndex(
      (message) => message.role === "user"
    )
    const turnAwareBaseline = [...storeBaseline]
    const precedingHistoryIds = new Set(
      storeBaseline
        .slice(0, latestStoredUserIndex + 1)
        .filter((message) => message.role === "assistant")
        .map((message) => message.id)
    )
    const turnAwareConverted = completeSnapshot.map((message) => {
      const isSnapshotFallbackId =
        message.id.startsWith("worker-snapshot-") || message.id.includes("::worker-snapshot-")
      if (
        message.role !== "assistant" ||
        !isSnapshotFallbackId ||
        !precedingHistoryIds.has(message.id)
      ) {
        turnAwareBaseline.push(message)
        return message
      }
      const appendedMessage = normalizeAppendedMessageIds(turnAwareBaseline, [message])[0] ?? message
      turnAwareBaseline.push(appendedMessage)
      return appendedMessage
    })
    const completeMessages = normalizeCompleteMessageIds(
      normalizeMessageRoleCollisionIds(storeBaseline, turnAwareConverted)
    )
    const assistantMessages = completeMessages.filter(
      (message) => message.role === "assistant"
    )
    const latestAssistantMessage = assistantMessages.at(-1)
    const activeProviderCandidates = previousActiveProviderSourceId
      ? completeMessages.filter(
          (message) =>
            message.role === "assistant" &&
            getMessageProviderSourceId(message) === previousActiveProviderSourceId
        )
      : []
    const previousActiveContent = previousActiveMessageId
      ? (this.workerAssistantTextByMessageId.get(previousActiveMessageId) ?? "")
      : ""
    const contentMatches = previousActiveContent
      ? activeProviderCandidates.filter(
          (message) =>
            typeof message.content === "string" &&
            Boolean(message.content) &&
            (message.content.startsWith(previousActiveContent) ||
              previousActiveContent.startsWith(message.content))
        )
      : []
    const previousReplayPin = this.workerReplayPinnedMessageIds.get(workerThreadId)
    const previousActiveMessageIsUnscoped =
      Boolean(previousActiveMessageId) &&
      !previousActiveMessageId?.startsWith("worker-turn-")
    const initialTurnAdoptionPending =
      this.workerInitialTurnAdoptionPending.has(workerThreadId)
    const currentTurnPrefix =
      typeof currentWorkerTurn === "number" && Number.isFinite(currentWorkerTurn)
        ? `worker-turn-${workerThreadId}-${currentWorkerTurn}::`
        : undefined
    const previousActiveRenderId =
      previousActiveMessageId &&
      currentTurnPrefix &&
      previousActiveMessageId.startsWith(currentTurnPrefix)
        ? previousActiveMessageId.slice(currentTurnPrefix.length)
        : previousActiveMessageId
    const previousActiveHasExplicitOccurrence =
      previousActiveRenderId?.includes(MESSAGE_SAME_ROLE_DUPLICATE_MARKER) === true
    const canMatchActiveRenderId =
      previousActiveHasExplicitOccurrence ||
      (previousActiveMessageIsUnscoped &&
        (initialTurnAdoptionPending || activeProviderCandidates.length === 1))
    const activeRenderIdMatches = canMatchActiveRenderId
      ? activeProviderCandidates.filter((message) => {
          const renderId =
            currentTurnPrefix && message.id.startsWith(currentTurnPrefix)
              ? message.id.slice(currentTurnPrefix.length)
              : message.id
          return renderId === previousActiveRenderId
        })
      : []
    const previousStoredMessage = previousActiveMessageId
      ? useAppStore
          .getState()
          .workerFocusMessages.find((message) => message.id === previousActiveMessageId)
      : undefined
    const explicitActiveSnapshot = previousStoredMessage?.worker_provider_identity
      ? activeProviderCandidates.find(
          (message) =>
            message.worker_provider_identity &&
            message.provider_occurrence === previousStoredMessage.provider_occurrence
        )
      : undefined
    const previousToolCallsById = new Map(
      (previousStoredMessage?.tool_calls ?? []).map((toolCall) => [toolCall.id, toolCall])
    )
    if (this.currentChunkMessageId === previousActiveMessageId) {
      for (const pendingToolCall of this.accumulatedToolCalls.values()) {
        const args = pendingToolCall.parsedArgs ?? {}
        const existing = previousToolCallsById.get(pendingToolCall.id)
        previousToolCallsById.set(pendingToolCall.id, {
          id: pendingToolCall.id,
          name: pendingToolCall.name || existing?.name || "",
          args: Object.keys(args).length > 0 ? args : (existing?.args ?? {})
        })
      }
    }
    const previousToolCalls = Array.from(previousToolCallsById.values())
    const unknownProviderToolMatchCandidates =
      !previousActiveProviderSourceId && previousToolCalls.length > 0
      ? assistantMessages.flatMap((message) => {
          let exactArgsMatchCount = 0
          let matchedToolCallCount = 0
          for (const previousToolCall of previousToolCalls) {
            const sameIdToolCalls =
              message.tool_calls?.filter(
                (toolCall) => toolCall.id === previousToolCall.id
              ) ?? []
            if (sameIdToolCalls.length === 0) continue
            const matchingToolCalls = sameIdToolCalls.filter(
              (toolCall) =>
                !previousToolCall.name || toolCall.name === previousToolCall.name
            )
            if (matchingToolCalls.length === 0) return []
            matchedToolCallCount += 1
            const previousArgs = previousToolCall.args ?? {}
            const previousHasArgs = Object.keys(previousArgs).length > 0
            const exactMatch = matchingToolCalls.find((toolCall) => {
              const incomingArgs = toolCall.args ?? {}
              return (
                previousHasArgs &&
                Object.keys(incomingArgs).length > 0 &&
                stableStringifyToolValue(incomingArgs) ===
                  stableStringifyToolValue(previousArgs)
              )
            })
            if (exactMatch) {
              exactArgsMatchCount += 1
              continue
            }
            const sparseMatch = matchingToolCalls.some((toolCall) => {
              const incomingArgs = toolCall.args ?? {}
              return !previousHasArgs || Object.keys(incomingArgs).length === 0
            })
            if (!sparseMatch) return []
          }
          return matchedToolCallCount > 0
            ? [{ message, exactArgsMatchCount, matchedToolCallCount }]
            : []
        })
      : []
    const unknownProviderContentMatches =
      !previousActiveProviderSourceId && previousActiveContent
        ? assistantMessages.filter(
            (message) =>
              typeof message.content === "string" &&
              Boolean(message.content) &&
              (message.content.startsWith(previousActiveContent) ||
                previousActiveContent.startsWith(message.content))
          )
        : []
    const unknownProviderToolAndContentMatchCandidates =
      unknownProviderToolMatchCandidates.filter((candidate) =>
        unknownProviderContentMatches.includes(candidate.message)
      )
    const strongestUnknownProviderMatchedToolCallCount = Math.max(
      -1,
      ...unknownProviderToolMatchCandidates.map(
        (candidate) => candidate.matchedToolCallCount
      )
    )
    const strongestUnknownProviderMatchedToolCandidates =
      unknownProviderToolMatchCandidates.filter(
        (candidate) =>
          candidate.matchedToolCallCount === strongestUnknownProviderMatchedToolCallCount
      )
    const strongestUnknownProviderExactArgsMatchCount = Math.max(
      -1,
      ...strongestUnknownProviderMatchedToolCandidates.map(
        (candidate) => candidate.exactArgsMatchCount
      )
    )
    const strongestUnknownProviderToolMatchCandidates =
      strongestUnknownProviderMatchedToolCandidates.filter(
        (candidate) =>
          candidate.exactArgsMatchCount === strongestUnknownProviderExactArgsMatchCount
      )
    const unknownProviderToolMatches =
      unknownProviderToolAndContentMatchCandidates.length === 1
        ? unknownProviderToolAndContentMatchCandidates.map((candidate) => candidate.message)
        : strongestUnknownProviderToolMatchCandidates.map((candidate) => candidate.message)
    const unknownProviderMatches =
      unknownProviderToolMatches.length > 0
        ? unknownProviderToolMatches
        : unknownProviderContentMatches
    const previousActiveUsesFallbackId = previousActiveRenderId?.startsWith(
      `worker-live-${workerThreadId}-`
    )
    const activeSnapshotMessageId =
      explicitActiveSnapshot?.id ??
      (previousReplayPin?.id === previousActiveMessageId &&
      activeProviderCandidates.some((message) => message.id === previousActiveMessageId)
        ? previousActiveMessageId
        : previousActiveRenderId?.startsWith("worker-snapshot-") &&
            assistantMessages.filter((message) => message.id === previousActiveMessageId).length === 1
          ? previousActiveMessageId
          : activeRenderIdMatches.length === 1
            ? activeRenderIdMatches[0].id
            : contentMatches.length === 1
              ? contentMatches[0].id
              : unknownProviderMatches.length > 0
                ? unknownProviderMatches.at(-1)?.id
                : initialTurnAdoptionPending &&
                    !previousActiveProviderSourceId &&
                    previousActiveMessageIsUnscoped &&
                    assistantMessages.length === 1 &&
                    latestAssistantMessage
                  ? latestAssistantMessage.id
                  : previousActiveMessageIsUnscoped &&
                      previousActiveUsesFallbackId &&
                      activeProviderCandidates.length > 0
                    ? activeProviderCandidates.at(-1)?.id
                    : undefined)
    const preserveActiveMessageId =
      (previousActiveMessageIsUnscoped || explicitActiveSnapshot) &&
      Boolean(activeSnapshotMessageId) &&
      activeSnapshotMessageId !== previousActiveMessageId &&
      !completeMessages.some((message) => message.id === previousActiveMessageId)
    const normalized = completeMessages.map((message) => {
      const activeMessage = message.id === activeSnapshotMessageId
      const renderNormalizedMessage =
        activeMessage && preserveActiveMessageId
          ? {
              ...message,
              id: previousActiveMessageId!,
              provider_source_id: getMessageProviderSourceId(message),
              // A legacy snapshot can adopt an anonymous draft by partial text or call overlap.
              // That match does not establish which of the draft's other calls were removed.
              ...(!previousActiveProviderSourceId &&
                !message.worker_provider_identity && { worker_tool_calls_source: undefined })
            }
          : message
      const normalizedMessage =
        activeMessage &&
        previousActiveRenderId?.startsWith("worker-snapshot-") &&
        message.id === previousActiveMessageId &&
        !message.provider_source_id?.trim() &&
        previousStoredMessage?.role === "assistant" &&
        previousStoredMessage.provider_source_id?.trim()
          ? {
              ...renderNormalizedMessage,
              provider_source_id: previousStoredMessage.provider_source_id,
              ...(previousStoredMessage.provider_occurrence
                ? { provider_occurrence: previousStoredMessage.provider_occurrence }
                : {})
            }
          : renderNormalizedMessage
      if (
        normalizedMessage.role !== "assistant" ||
        !activeMessage ||
        !normalizedMessage.tool_calls?.length
      ) {
        return normalizedMessage
      }

      return {
        ...normalizedMessage,
        tool_calls: mergeWorkerToolCallSnapshot(
          previousStoredMessage?.tool_calls,
          this.hydrateToolCallsWithAccumulatedArgs(
            normalizedMessage.tool_calls
          ) as Message["tool_calls"]
        )
      }
    })
    this.syncFocusedWorkerProviderStateFromValues(
      workerThreadId,
      normalized,
      currentWorkerTurn
    )
    if (typeof currentWorkerTurn === "number" && Number.isFinite(currentWorkerTurn)) {
      this.workerInitialTurnAdoptionPending.delete(workerThreadId)
    }
    return normalized
  }

  private reconcileWorkerSnapshotWireAliases(
    workerThreadId: string,
    messages: readonly Message[],
    wireIds: ReadonlyMap<Message, string>
  ): Message[] {
    const active = this.currentExplicitWorkerAssistant(workerThreadId)
    const latestAssistantIndex = messages.findLastIndex((message) => message.role === "assistant")
    const latestAssistant = messages[latestAssistantIndex]
    const trailingRows = messages.slice(latestAssistantIndex + 1)
    const latestCallIds = new Set(latestAssistant?.tool_calls?.map(({ id }) => id))
    const isTerminalAssistantSequence = trailingRows.every(
      (message) =>
        message.role === "tool" &&
        Boolean(message.tool_call_id && latestCallIds.has(message.tool_call_id))
    )
    const owners =
      this.workerProviderWireOwners.get(workerThreadId) ?? new Map<string, string | null>()
    const frameOwners = new Map<string, string | null>()
    for (const [message, wireId] of wireIds) {
      const identity = message.worker_provider_identity
        ? getMessageProviderOccurrenceIdentity(message)
        : null
      if (frameOwners.has(wireId) && (!identity || frameOwners.get(wireId) !== identity)) {
        if (identity || frameOwners.get(wireId) || owners.has(wireId)) {
          owners.set(wireId, null)
        }
        frameOwners.set(wireId, null)
      } else {
        frameOwners.set(wireId, identity)
      }
    }
    this.workerProviderWireOwners.set(workerThreadId, owners)
    pruneMapToLimit(owners, MAX_TRACKED_EMITTED_MESSAGES)

    const priorByIdentity = new Map<string, Message>()
    const priorRenderIds = new Set<string>()
    const priorCandidates = this.workerProviderReplayCandidates.get(workerThreadId)
    for (const candidates of priorCandidates?.values() ?? []) {
      for (const candidate of candidates) {
        if (candidate.worker_provider_identity) {
          priorRenderIds.add(candidate.id)
          priorByIdentity.set(getMessageProviderOccurrenceIdentity(candidate), candidate)
        }
      }
    }
    const frameIdentities = new Set(
      messages.filter((message) => message.worker_provider_identity).map(
        getMessageProviderOccurrenceIdentity
      )
    )
    let lastToolIndex = -Infinity
    const reconciled = messages.map((message) => {
      const snapshotIndex = message.worker_snapshot_index ?? -1
      if (message.role === "tool") lastToolIndex = snapshotIndex
      const wireId = wireIds.get(message)
      if (!wireId || message.worker_provider_identity) return message

      const owner = owners.get(wireId)
      const previous = owner ? priorByIdentity.get(owner) : undefined
      const isTerminalAssistant = message === latestAssistant && isTerminalAssistantSequence
      if (owner && previous?.worker_provider_wire_ids?.includes(wireId) && !frameIdentities.has(owner)) {
        const previousIndex = previous.worker_snapshot_index ?? -1
        const previousCallIds = new Set(previous.tool_calls?.map(({ id }) => id))
        const isKnownToolSlot =
          snapshotIndex === previous.worker_snapshot_index &&
          message.tool_calls?.some(({ id }) => id && previousCallIds.has(id))
        // A streamed tool result clears the active assistant before the full values frame.
        // The known wire ID and its own matching trailing results can still identify that row.
        const followsKnownReply =
          isTerminalAssistant &&
          lastToolIndex < previousIndex &&
          snapshotIndex >= previousIndex &&
          (previous === active ||
            (trailingRows.length > 0 &&
              trailingRows.every(
                (tool) => tool.tool_call_id && previousCallIds.has(tool.tool_call_id)
              )))
        if (isKnownToolSlot || followsKnownReply) {
          frameIdentities.add(owner)
          return {
            ...message,
            worker_provider_identity: true,
            provider_source_id: previous.provider_source_id,
            provider_occurrence: previous.provider_occurrence,
            worker_provider_wire_ids: [wireId]
          }
        }
      }
      if (isTerminalAssistant && priorRenderIds.has(message.id)) {
        // A raw wire ID may also be another reply's render ID. Keep an unconfirmed row separate.
        const fallback = createWorkerSnapshotFallbackMessageId(snapshotIndex)
        return { ...message, id: this.createFocusedWorkerTurnScopedMessageId(workerThreadId, fallback) }
      }
      return message
    })
    return coalesceSnapshotMessageAliases(reconciled).map((message) => {
      if (!message.worker_provider_identity || message.role !== "assistant") return message
      const previous = priorByIdentity.get(getMessageProviderOccurrenceIdentity(message))
      return previous?.worker_provider_wire_ids
        ? {
            ...message,
            worker_provider_wire_ids: mergeWorkerProviderWireIds(
              previous.worker_provider_wire_ids,
              message.worker_provider_wire_ids
            )
          }
        : message
    })
  }

  private nextMessageFallbackIndex(type: "ai" | "tool" | "system"): number {
    if (type === "tool") {
      const index = this.nextToolMessageIndex
      this.nextToolMessageIndex += 1
      return index
    }
    if (type === "system") {
      const index = this.nextSystemMessageIndex
      this.nextSystemMessageIndex += 1
      return index
    }
    const index = this.nextAssistantMessageIndex
    this.nextAssistantMessageIndex += 1
    return index
  }

  private applyFallbackIndexBaselines(): void {
    this.nextAssistantMessageIndex = Math.max(
      this.nextAssistantMessageIndex,
      this.fallbackIndexBaselines.ai
    )
    this.nextToolMessageIndex = Math.max(
      this.nextToolMessageIndex,
      this.fallbackIndexBaselines.tool
    )
    this.nextSystemMessageIndex = Math.max(
      this.nextSystemMessageIndex,
      this.fallbackIndexBaselines.system
    )
  }

  private advanceFallbackIndexesFromValuesMessages(messages: TransformedValuesMessage[]): void {
    let aiCount = 0
    let toolCount = 0
    let systemCount = 0

    for (const message of messages) {
      if (message.type === "ai") aiCount += 1
      else if (message.type === "tool") toolCount += 1
      else if (message.type === "system") systemCount += 1
    }

    this.nextAssistantMessageIndex = Math.max(this.nextAssistantMessageIndex, aiCount)
    this.nextToolMessageIndex = Math.max(this.nextToolMessageIndex, toolCount)
    this.nextSystemMessageIndex = Math.max(this.nextSystemMessageIndex, systemCount)
  }

  private resetCurrentAssistantMessage(): void {
    this.currentMessageId = null
    this.currentMessageIndex = null
    this.currentChunkMessageId = undefined
  }

  private mainAssistantProviderIdentityKey(
    providerSourceId: string,
    providerOccurrence: number
  ): string {
    return `${providerSourceId}\u0000${providerOccurrence}`
  }

  private rememberMainAssistantProviderIdentity(
    messageIndex: number,
    identity: MainAssistantProviderIdentity
  ): void {
    const previousIdentity = this.mainAssistantProviderIdentityByIndex.get(messageIndex)
    if (previousIdentity) {
      this.mainAssistantIndexByProviderIdentity.delete(
        this.mainAssistantProviderIdentityKey(
          previousIdentity.providerSourceId,
          previousIdentity.providerOccurrence
        )
      )
    }
    this.mainAssistantProviderIdentityByIndex.set(messageIndex, identity)
    this.mainAssistantIndexByProviderIdentity.set(
      this.mainAssistantProviderIdentityKey(
        identity.providerSourceId,
        identity.providerOccurrence
      ),
      messageIndex
    )
    this.mainAssistantHighestProviderOccurrence.set(
      identity.providerSourceId,
      Math.max(
        this.mainAssistantHighestProviderOccurrence.get(identity.providerSourceId) ?? 0,
        identity.providerOccurrence
      )
    )
    while (this.mainAssistantProviderIdentityByIndex.size > MAX_TRACKED_EMITTED_MESSAGES) {
      const oldestIndex = this.mainAssistantProviderIdentityByIndex.keys().next().value
      if (oldestIndex === undefined) break
      const oldestIdentity = this.mainAssistantProviderIdentityByIndex.get(oldestIndex)
      this.mainAssistantProviderIdentityByIndex.delete(oldestIndex)
      this.sealedMainAssistantIndexes.delete(oldestIndex)
      if (oldestIdentity) {
        this.mainAssistantIndexByProviderIdentity.delete(
          this.mainAssistantProviderIdentityKey(
            oldestIdentity.providerSourceId,
            oldestIdentity.providerOccurrence
          )
        )
      }
    }
  }

  private resolveMainAssistantProviderIdentity(
    messageIndex: number,
    observedMessageId: string | undefined,
    additionalKwargs: Record<string, unknown> | undefined
  ): MainAssistantProviderIdentity | undefined {
    const explicitProviderSourceId = additionalKwargs?.[
      MESSAGE_PROVIDER_SOURCE_ID_METADATA_KEY
    ]
    const explicitProviderOccurrence = additionalKwargs?.[
      MESSAGE_PROVIDER_OCCURRENCE_METADATA_KEY
    ]
    if (
      typeof explicitProviderSourceId === "string" &&
      explicitProviderSourceId.trim() &&
      typeof explicitProviderOccurrence === "number" &&
      Number.isInteger(explicitProviderOccurrence) &&
      explicitProviderOccurrence >= 1
    ) {
      const identity = {
        providerSourceId: explicitProviderSourceId.trim(),
        providerOccurrence: explicitProviderOccurrence
      }
      this.rememberMainAssistantProviderIdentity(messageIndex, identity)
      return identity
    }

    const existingIdentity = this.mainAssistantProviderIdentityByIndex.get(messageIndex)
    if (existingIdentity) return existingIdentity
    if (!observedMessageId) return undefined

    const parsedMessage = { id: observedMessageId, role: "assistant" }
    const parsedOccurrence = getMessageProviderOccurrence(parsedMessage)
    const providerSourceId = getMessageProviderSourceId(parsedMessage)
    if (parsedOccurrence) {
      const identity = { providerSourceId, providerOccurrence: parsedOccurrence }
      this.rememberMainAssistantProviderIdentity(messageIndex, identity)
      return identity
    }

    const highestOccurrence = this.mainAssistantHighestProviderOccurrence.get(providerSourceId)
    if (!highestOccurrence) return undefined
    const identity = {
      providerSourceId,
      providerOccurrence: highestOccurrence + 1
    }
    this.rememberMainAssistantProviderIdentity(messageIndex, identity)
    return identity
  }

  private adoptCurrentRunCompletedAssistantAlias(data: Record<string, unknown>): void {
    const fromId = typeof data.fromId === "string" ? data.fromId.trim() : ""
    const toId = typeof data.toId === "string" ? data.toId.trim() : ""
    const providerSourceId =
      typeof data.providerSourceId === "string" ? data.providerSourceId.trim() : ""
    const providerOccurrence = data.providerOccurrence
    if (
      !fromId ||
      !toId ||
      fromId === toId ||
      !providerSourceId ||
      typeof providerOccurrence !== "number" ||
      !Number.isInteger(providerOccurrence) ||
      providerOccurrence < 1
    ) {
      return
    }
    const parsedSourceId = getMessageProviderSourceId({ id: fromId, role: "assistant" })
    const declaredOccurrence = getMessageProviderOccurrence({ id: fromId, role: "assistant" })
    if (
      (fromId === providerSourceId || declaredOccurrence !== undefined) &&
      (parsedSourceId !== providerSourceId || (declaredOccurrence ?? 1) !== providerOccurrence)
    ) {
      return
    }

    const identityKey = this.mainAssistantProviderIdentityKey(
      providerSourceId,
      providerOccurrence
    )
    const currentMessageIndex =
      this.currentMessageIndex !== null &&
      (this.currentMessageId === fromId ||
        this.currentMessageId === providerSourceId ||
        (this.mainAssistantProviderIdentityByIndex.get(this.currentMessageIndex)
          ?.providerSourceId === providerSourceId &&
          this.mainAssistantProviderIdentityByIndex.get(this.currentMessageIndex)
            ?.providerOccurrence === providerOccurrence))
        ? this.currentMessageIndex
        : undefined
    let messageIndex =
      this.mainAssistantIndexByProviderIdentity.get(identityKey) ??
      this.mainAssistantIndexByObservedId.get(fromId) ??
      this.mainAssistantIndexByObservedId.get(providerSourceId) ??
      currentMessageIndex ??
      [...this.mainAssistantMessageIdByIndex.entries()].find(
        ([, messageId]) => messageId === fromId || messageId === providerSourceId
      )?.[0]
    const reservedBeforeFirstChunk = messageIndex === undefined
    if (messageIndex === undefined) {
      messageIndex = this.nextMessageFallbackIndex("ai")
      this.currentMessageId = toId
      this.currentMessageIndex = messageIndex
      this.streamedMainAssistantIndexes.add(messageIndex)
    }

    const currentId = this.mainAssistantMessageIdByIndex.get(messageIndex)
    if (currentId && currentId !== toId) {
      this.moveMainAssistantMessageState(currentId, toId)
    }
    this.mainAssistantMessageIdByIndex.set(messageIndex, toId)
    this.mainAssistantIndexByObservedId.set(fromId, messageIndex)
    this.mainAssistantIndexByObservedId.set(toId, messageIndex)
    pruneMapToLimit(this.mainAssistantMessageIdByIndex, MAX_TRACKED_EMITTED_MESSAGES)
    pruneMapToLimit(this.mainAssistantIndexByObservedId, MAX_TRACKED_EMITTED_MESSAGES)
    pruneSetToLimit(this.streamedMainAssistantIndexes, MAX_TRACKED_EMITTED_MESSAGES)
    this.rememberMainAssistantProviderIdentity(messageIndex, {
      providerSourceId,
      providerOccurrence
    })
    if (!reservedBeforeFirstChunk) this.rememberEmittedMessage(toId)
  }

  private reserveCurrentRunCompletedAssistantSlot(
    completedAssistantId: string
  ): ReservedCurrentRunCompletedAssistantSlot {
    let messageIndex =
      this.mainAssistantIndexByObservedId.get(completedAssistantId) ??
      [...this.mainAssistantMessageIdByIndex.entries()].find(
        ([, messageId]) => messageId === completedAssistantId
      )?.[0]
    if (messageIndex === undefined && this.currentMessageIndex !== null) {
      const currentId = this.currentMessageId
      const currentHasToolCalls =
        currentId !== null &&
        ((this.observedMainToolCallIdsByMessageId.get(currentId)?.size ?? 0) > 0 ||
          (this.completedToolCallsByMessageId.get(currentId)?.size ?? 0) > 0)
      if (!currentHasToolCalls) messageIndex = this.currentMessageIndex
    }
    if (messageIndex === undefined) {
      messageIndex = this.nextMessageFallbackIndex("ai")
    }

    const currentId = this.mainAssistantMessageIdByIndex.get(messageIndex)
    const emittedPreviousId =
      currentId &&
      currentId !== completedAssistantId &&
      this.hasEmittedMessage(currentId)
        ? currentId
        : undefined
    if (currentId && currentId !== completedAssistantId) {
      this.moveMainAssistantMessageState(currentId, completedAssistantId)
    }
    this.mainAssistantMessageIdByIndex.set(messageIndex, completedAssistantId)
    this.mainAssistantIndexByObservedId.set(completedAssistantId, messageIndex)
    this.streamedMainAssistantIndexes.add(messageIndex)
    this.currentMessageId = completedAssistantId
    this.currentMessageIndex = messageIndex
    pruneMapToLimit(this.mainAssistantMessageIdByIndex, MAX_TRACKED_EMITTED_MESSAGES)
    pruneMapToLimit(this.mainAssistantIndexByObservedId, MAX_TRACKED_EMITTED_MESSAGES)
    pruneSetToLimit(this.streamedMainAssistantIndexes, MAX_TRACKED_EMITTED_MESSAGES)
    return {
      messageIndex,
      ...(emittedPreviousId ? { emittedPreviousId } : {})
    }
  }

  private routePendingIdlessCompletedAssistant(
    observedMessageId: string | undefined,
    content: string
  ): IdlessCompletedAssistantResolution {
    const route = this.pendingIdlessCompletedAssistantRoute
    if (!route) return { buffer: false, content }
    if (observedMessageId) {
      this.pendingIdlessCompletedAssistantRoute = undefined
      return {
        buffer: false,
        content,
        ...(observedMessageId === route.stableId
          ? { messageIndex: route.messageIndex }
          : {})
      }
    }
    if (!content) return { buffer: false, content }
    const contentRoute = advanceCompletedMessageContentRoute(
      route.content,
      route.observedContent,
      content
    )
    if (!contentRoute.matched) {
      this.pendingIdlessCompletedAssistantRoute = undefined
      const observedContent = route.observedContent ?? ""
      return {
        buffer: false,
        content: content.startsWith(observedContent)
          ? content
          : `${observedContent}${content}`
      }
    }
    if (!contentRoute.complete) {
      route.observedContent = contentRoute.observedContent as string
      return { buffer: true, content: "" }
    }
    this.pendingIdlessCompletedAssistantRoute = undefined
    return {
      buffer: false,
      content: route.content,
      messageIndex: route.messageIndex
    }
  }

  private flushPendingIdlessCompletedAssistantAsGuided(): StreamEvent[] {
    const route = this.pendingIdlessCompletedAssistantRoute
    this.pendingIdlessCompletedAssistantRoute = undefined
    const content = route?.observedContent
    if (!content) return []

    const messageIndex = this.nextMessageFallbackIndex("ai")
    const msgId = buildStableValuesMessageId({
      index: messageIndex,
      type: "ai",
      className: "AIMessageChunk",
      content
    })
    this.mainAssistantMessageIdByIndex.set(messageIndex, msgId)
    this.mainAssistantIndexByObservedId.set(msgId, messageIndex)
    this.streamedMainAssistantIndexes.add(messageIndex)
    this.mainAssistantTextByMessageId.set(msgId, content)
    this.rememberEmittedMessage(msgId)
    return [
      {
        event: "messages",
        data: [
          { id: msgId, type: "ai", content },
          { langgraph_node: "agent" }
        ]
      }
    ]
  }

  private sealCurrentRunCompletedAssistant(forceCompletedSlot: boolean = false): void {
    const messageIndex = this.currentMessageIndex
    const identity =
      messageIndex === null
        ? undefined
        : this.mainAssistantProviderIdentityByIndex.get(messageIndex)
    if (messageIndex !== null && (identity || forceCompletedSlot)) {
      this.sealedMainAssistantIndexes.add(messageIndex)
      for (const [observedId, observedIndex] of this.mainAssistantIndexByObservedId) {
        if (observedIndex !== messageIndex) continue
        if (!identity) {
          if (observedId !== this.currentMessageId) {
            this.mainAssistantIndexByObservedId.delete(observedId)
          }
          continue
        }
        const observedOccurrence = getMessageProviderOccurrence({
          id: observedId,
          role: "assistant"
        })
        if (observedId === identity.providerSourceId && observedOccurrence === undefined) {
          this.mainAssistantIndexByObservedId.delete(observedId)
        }
      }
    }
    this.resetCurrentAssistantMessage()
  }

  private resolveMainAssistantSnapshotIndexes(
    messages: TransformedValuesMessage[]
  ): Array<number | undefined> {
    const assistantEntries = messages
      .map((message, messageIndex) => ({ message, messageIndex }))
      .filter(({ message }) => message.type === "ai")
    const exactIndexes = assistantEntries.map(({ message }) => {
      const providerSourceId = message.provider_source_id?.trim()
      const providerOccurrence = message.provider_occurrence
      if (
        providerSourceId &&
        providerOccurrence &&
        Number.isInteger(providerOccurrence) &&
        providerOccurrence >= 1
      ) {
        const providerIndex = this.mainAssistantIndexByProviderIdentity.get(
          this.mainAssistantProviderIdentityKey(providerSourceId, providerOccurrence)
        )
        if (providerIndex !== undefined) return providerIndex
      }

      const parsedProviderSourceId = getMessageProviderSourceId({
        id: message.id,
        role: "assistant"
      })
      const parsedProviderOccurrence = getMessageProviderOccurrence({
        id: message.id,
        role: "assistant"
      })
      const ambiguousBareProviderId =
        parsedProviderOccurrence === undefined &&
        parsedProviderSourceId === message.id &&
        (this.mainAssistantHighestProviderOccurrence.get(parsedProviderSourceId) ?? 0) > 1
      if (!ambiguousBareProviderId) {
        const directIndex =
          this.mainAssistantIndexByObservedId.get(message.id) ??
          this.mainAssistantIndexByObservedId.get(
            this.resolveMainAssistantMessageIdAlias(message.id)
          )
        if (directIndex !== undefined) return directIndex
      }

      const canonicalId = this.resolveMainAssistantMessageIdAlias(message.id)
      if (!ambiguousBareProviderId) {
        const knownIdIndex = [...this.mainAssistantMessageIdByIndex.entries()].find(
          ([, knownId]) => this.resolveMainAssistantMessageIdAlias(knownId) === canonicalId
        )?.[0]
        if (knownIdIndex !== undefined) return knownIdIndex
        const contentIndexes = [...this.mainAssistantMessageIdByIndex.entries()]
          .filter(([, knownId]) => {
            const resolvedKnownId = this.resolveMainAssistantMessageIdAlias(knownId)
            return this.mainAssistantTextByMessageId.get(resolvedKnownId) === message.content
          })
          .map(([knownIndex]) => knownIndex)
        if (contentIndexes.length === 1) return contentIndexes[0]
      }
      return undefined
    })

    const offsets = new Set<number>()
    exactIndexes.forEach((exactIndex, assistantIndex) => {
      if (exactIndex !== undefined) offsets.add(exactIndex - assistantIndex)
    })
    const sharedOffset =
      offsets.size === 1
        ? [...offsets][0]
        : offsets.size === 0
          ? Math.max(0, this.nextAssistantMessageIndex - assistantEntries.length)
          : undefined

    const resolvedByMessageIndex: Array<number | undefined> = new Array(messages.length)
    assistantEntries.forEach(({ messageIndex }, assistantIndex) => {
      resolvedByMessageIndex[messageIndex] =
        exactIndexes[assistantIndex] ??
        (sharedOffset !== undefined ? assistantIndex + sharedOffset : undefined)
    })
    return resolvedByMessageIndex
  }

  private applyMainAssistantProviderIdentitiesToSnapshot(
    messages: TransformedValuesMessage[]
  ): TransformedValuesMessage[] {
    const snapshotIndexes = this.resolveMainAssistantSnapshotIndexes(messages)
    return messages.map((message, snapshotIndex) => {
      if (message.type !== "ai") return message
      if (message.provider_source_id?.trim() && message.provider_occurrence) return message
      const messageIndex = snapshotIndexes[snapshotIndex]
      if (messageIndex === undefined) return message
      const identity = this.mainAssistantProviderIdentityByIndex.get(messageIndex)
      if (!identity) return message
      return {
        ...message,
        provider_source_id: identity.providerSourceId,
        provider_occurrence: identity.providerOccurrence
      }
    })
  }

  private resetMainStreamAttempt(
    messageIds: string[],
    stableMessages: RoleCollisionMessage[] = []
  ): string[] {
    this.pendingIdlessCompletedAssistantRoute = undefined
    const discardedMessageIds = new Set([...messageIds, ...this.inFlightMainMessageIds])
    this.inFlightMainMessageIds.clear()
    for (const messageId of [...discardedMessageIds]) {
      discardedMessageIds.add(this.resolveMainAssistantMessageIdAlias(messageId))
    }
    for (const [fromId, toId] of this.mainAssistantMessageIdAliases) {
      const resolvedId = this.resolveMainAssistantMessageIdAlias(toId)
      if (discardedMessageIds.has(resolvedId)) {
        discardedMessageIds.add(fromId)
        discardedMessageIds.add(toId)
      }
    }
    const discardedDisplaySourceIds = new Set(discardedMessageIds)
    // Completed-run aliases retain their exact logical slot rather than entering the
    // ordinary alias map. Expand only observations of discarded slots, not every
    // message with the same provider source.
    for (const [observedId, index] of this.mainAssistantIndexByObservedId) {
      const currentId = this.mainAssistantMessageIdByIndex.get(index)
      if (currentId && discardedMessageIds.has(this.resolveMainAssistantMessageIdAlias(currentId))) {
        discardedDisplaySourceIds.add(observedId)
      }
    }

    // The UI receives role-collision IDs, while the producer may only know raw IDs.
    // Resolve against the pre-reset baseline, before it is cleared below. Match concrete
    // occurrence IDs rather than provider_source_id, which is shared by historical replies.
    const baseline = [...this.mainMessageRoleCollisionBaseline.values()]
    const stableIdentities = new Set([
      ...stableMessages.map(getMessageRoleCollisionIdentity),
      // User turns are appended locally and intentionally omitted from SDK values.
      // Retrying model output must never discard those locally retained identities.
      ...baseline
        .filter((message) => message.role === "user" || message.type === "human")
        .map(getMessageRoleCollisionIdentity)
    ])
    const discardedRenderIds = new Set<string>()
    for (const messageId of discardedDisplaySourceIds) {
      let matched = false
      for (const role of ["user", "assistant", "system", "tool"]) {
        const message = this.mainMessageRoleCollisionBaseline.get(
          getMessageRoleCollisionIdentity({ id: messageId, role })
        )
        if (!message) continue
        matched = true
        if (!stableIdentities.has(getMessageRoleCollisionIdentity(message))) {
          discardedRenderIds.add(message.id)
        }
      }
      // Unobserved IDs here include assistant alias endpoints. A stable message of
      // another role with the same raw ID does not make that assistant endpoint durable.
      if (
        !matched &&
        !stableIdentities.has(getMessageRoleCollisionIdentity({ id: messageId, role: "assistant" }))
      ) {
        discardedRenderIds.add(messageId)
      }
    }

    const discardedAssistantIndexes = new Set<number>()
    const retainedAssistants = normalizeCompleteMessageIds(stableMessages).filter(
      (message) => message.role === "assistant" || message.type === "ai"
    )
    const retainedAssistantById = new Map(retainedAssistants.map((message) => [message.id, message]))
    let displacedSource: string | undefined
    const retainedProviderIdentities = new Set(
      retainedAssistants.map((message) =>
        this.mainAssistantProviderIdentityKey(
          getMessageProviderSourceId(message),
          getMessageProviderOccurrence(message) ?? 1
        )
      )
    )
    for (const [index, messageId] of this.mainAssistantMessageIdByIndex) {
      if (!discardedMessageIds.has(this.resolveMainAssistantMessageIdAlias(messageId))) continue
      // A raw provider id can name both a checkpointed tool call and the failed
      // reply. Keep the completed slot so a resumed reply still gets occurrence
      // N+1 instead of being merged into the earlier tool-call bubble.
      const providerIdentity = this.mainAssistantProviderIdentityByIndex.get(index)
      if (
        providerIdentity &&
        retainedProviderIdentities.has(
          this.mainAssistantProviderIdentityKey(
            providerIdentity.providerSourceId,
            providerIdentity.providerOccurrence
          )
        )
      )
        continue
      const retained = retainedAssistantById.get(messageId)
      if (retained) {
        // A hidden continuation can reuse the preceding reply's display slot.
        // Restore it only when the discarded draft supplied the new identity.
        const source = providerIdentity?.providerSourceId
        if (
          index === this.currentMessageIndex && source &&
          source !== getMessageProviderSourceId(retained) && messageIds.includes(source)
        ) {
          displacedSource = source
          this.rememberMainAssistantProviderIdentity(index, {
            providerSourceId: getMessageProviderSourceId(retained),
            providerOccurrence: getMessageProviderOccurrence(retained) ?? 1
          })
        }
        continue
      }
      discardedAssistantIndexes.add(index)
      this.mainAssistantMessageIdByIndex.delete(index)
      this.streamedMainAssistantIndexes.delete(index)
      this.sealedMainAssistantIndexes.delete(index)
      if (providerIdentity) {
        this.mainAssistantIndexByProviderIdentity.delete(
          this.mainAssistantProviderIdentityKey(
            providerIdentity.providerSourceId,
            providerIdentity.providerOccurrence
          )
        )
        this.mainAssistantProviderIdentityByIndex.delete(index)
      }
    }
    for (const [observedId, index] of this.mainAssistantIndexByObservedId) {
      if (discardedMessageIds.has(observedId) || discardedAssistantIndexes.has(index)) {
        this.mainAssistantIndexByObservedId.delete(observedId)
      }
    }
    this.mainAssistantScopedObservedIds.clear()
    for (const [scope, index] of this.mainAssistantIndexByStreamScope) {
      // Keys are local JSON tuples of [provider id, graph execution namespace].
      const source = (JSON.parse(scope) as [string, string])[0]
      if (
        discardedAssistantIndexes.has(index) ||
        (index === this.currentMessageIndex && source === displacedSource)
      ) {
        this.mainAssistantIndexByStreamScope.delete(scope)
      } else {
        this.mainAssistantScopedObservedIds.add(source)
      }
    }
    for (const [fromId, toId] of this.mainAssistantMessageIdAliases) {
      if (discardedMessageIds.has(fromId) || discardedMessageIds.has(toId)) {
        this.mainAssistantMessageIdAliases.delete(fromId)
      }
    }
    if (displacedSource || discardedAssistantIndexes.size > 0) {
      this.mainAssistantHighestProviderOccurrence.clear()
      for (const identity of this.mainAssistantProviderIdentityByIndex.values()) {
        this.mainAssistantHighestProviderOccurrence.set(
          identity.providerSourceId,
          Math.max(
            this.mainAssistantHighestProviderOccurrence.get(identity.providerSourceId) ?? 0,
            identity.providerOccurrence
          )
        )
      }
    }
    if (discardedAssistantIndexes.size > 0) {
      this.nextAssistantMessageIndex = Math.min(
        this.nextAssistantMessageIndex,
        ...discardedAssistantIndexes
      )
    }

    const discardedMessagePrefixes = [...discardedMessageIds].map((id) => `${id}:`)
    const discardedToolCallIds = new Set<string>()

    for (const messageId of discardedMessageIds) {
      for (const role of ["user", "assistant", "system", "tool"] as const) {
        this.emittedMessageIds.delete(this.emittedMessageKey(messageId, role))
      }
      this.mainAssistantTextByMessageId.delete(messageId)
      this.mainAssistantReasoningByMessageId.delete(messageId)
      this.observedMainToolCallIdsByMessageId.delete(messageId)
      const completedCalls = this.completedToolCallsByMessageId.get(messageId)
      if (completedCalls) {
        for (const toolCallId of completedCalls.keys()) discardedToolCallIds.add(toolCallId)
      }
      this.completedToolCallsByMessageId.delete(messageId)
    }

    for (const [key, toolCallId] of this.toolCallChunkIndexToId) {
      if (!discardedMessagePrefixes.some((prefix) => key.startsWith(prefix))) continue
      discardedToolCallIds.add(toolCallId)
      this.toolCallChunkIndexToId.delete(key)
    }

    for (const toolCallId of discardedToolCallIds) {
      this.accumulatedToolCalls.delete(toolCallId)
    }
    for (const [name, calls] of this.completedToolCallsByName) {
      const retained = calls.filter((call) => !discardedToolCallIds.has(call.id))
      if (retained.length > 0) this.completedToolCallsByName.set(name, retained)
      else this.completedToolCallsByName.delete(name)
    }

    this.currentChunkMessageId = undefined
    this.resetCurrentAssistantMessage()
    return [...discardedRenderIds]
  }

  /**
   * Process raw LangGraph stream events (mode + data tuples)
   */
  private processStreamEvent(
    event: IPCStreamEvent,
    agentMode: TransportAgentMode,
    threadId: string
  ): StreamEvent[] {
    const events: StreamEvent[] = []
    const { mode, data } = event
    const isCoordinatorMode = agentMode === "coordinator"
    // Owner hint is scoped to a single messages chunk; clear stale values so it
    // never leaks into values-mode or a subsequent non-subagent chunk.
    this.currentSubagentOwnerHint = undefined
    this.currentSubagentRawOwnerHint = undefined
    this.currentChunkMessageId = undefined

    if (isContextCompactionStreamPayload(mode, data)) return events

    if (mode === "messages") {
      // Messages mode returns [message, metadata] tuples
      const [msgChunk, metadata] = data as [SerializedMessageChunk, MessageMetadata]
      if (isSerializedSummarizationMessage(msgChunk)) return events

      // LangChain serialization: actual data is in kwargs
      const kwargs = msgChunk?.kwargs || {}
      const classId = Array.isArray(msgChunk?.id) ? msgChunk.id : []
      const className = classId[classId.length - 1] || ""
      // Scope tool-call-chunk stitching to this message so interleaved
      // concurrent subagent streams (all using index 0) never cross-contaminate.
      this.currentChunkMessageId = typeof kwargs.id === "string" ? kwargs.id : undefined

      // Detect if this message comes from a subagent via checkpoint namespace
      const checkpointNs = metadata?.langgraph_checkpoint_ns || metadata?.checkpoint_ns
      // Deterministic owner hint stamped by the backend (runtime.ts). When the
      // referenced subagent is active, this attributes the chunk exactly,
      // bypassing the ns/spawn-order heuristic entirely. Set per chunk.
      const ownerHint = metadata?.[SUBAGENT_OWNER_METADATA_KEY]
      this.currentSubagentRawOwnerHint = ownerHint
      const hintedExecutionId = ownerHint
        ? (this.currentSubagentExecutionId(ownerHint) ?? ownerHint)
        : undefined
      this.currentSubagentOwnerHint =
        hintedExecutionId && this.activeSubagents.has(hintedExecutionId)
          ? hintedExecutionId
          : undefined
      if (isCoordinatorMode && this.isCoordinatorWorkerNamespace(checkpointNs)) {
        // Async coordinator workers must not become main coordinator messages.
        // The focused worker panel receives these through the dedicated
        // coordinator-worker side channel, so the main stream transport should
        // not parse or cache worker content.
        return events
      }
      // Check if this is a ToolMessage (class name contains 'ToolMessage')
      const isToolMessage = className.includes("ToolMessage") && !!kwargs.tool_call_id
      const isSystemMessage = className.includes("SystemMessage")

      // Check if this is an AI message (class name contains 'AI')
      const isAIMessage = className.includes("AI") || className.includes("AIMessageChunk")

      const checkpointTaskUuid = checkpointNs ? extractTaskUuid(checkpointNs) : undefined
      const checkpointExecutionId = checkpointTaskUuid
        ? this.taskUuidToSubagentToolCallId.get(checkpointTaskUuid)
        : undefined
      const knownInnerOwners = kwargs.tool_call_id
        ? this.subagentToolOwnerIds.get(kwargs.tool_call_id)
        : undefined
      const hasExplicitInnerRoutingEvidence =
        !!this.currentSubagentOwnerHint ||
        !!checkpointExecutionId ||
        (this.isSubagentNamespace(checkpointNs) && (knownInnerOwners?.size ?? 0) > 0)
      const mainToolResult = isToolMessage && !ownerHint && !checkpointExecutionId &&
        !!checkpointNs && this.mainToolByNamespace.get(checkpointNs) === kwargs.tool_call_id
      if (mainToolResult) this.mainToolByNamespace.delete(checkpointNs)
      const isKnownParentTaskResult =
        isToolMessage &&
        typeof kwargs.tool_call_id === "string" &&
        !ownerHint &&
        this.currentSubagentByToolCallId.has(kwargs.tool_call_id) &&
        (kwargs.name === "task" ||
          (typeof kwargs.name !== "string" && !hasExplicitInnerRoutingEvidence))
      const hasExplicitSubagentToolContext =
        isToolMessage &&
        !isKnownParentTaskResult &&
        hasExplicitInnerRoutingEvidence
      const taskResultMessageId =
        isToolMessage && typeof kwargs.id === "string" ? kwargs.id : undefined
      const taskResultContent = isToolMessage ? this.extractContent(kwargs.content) : ""
      const taskResultIsError = isToolMessage ? this.isToolMessageError(kwargs) : false
      const mappedTaskResultExecutionId =
        taskResultMessageId && kwargs.tool_call_id
          ? this.subagentTaskResultExecutionIdByIdentity.get(
              this.buildSubagentTaskResultIdentity(
                kwargs.tool_call_id,
                taskResultMessageId,
                taskResultContent,
                kwargs.status,
                taskResultIsError
              )
            )
          : undefined
      const taskResultExecutionId = mainToolResult || hasExplicitSubagentToolContext
        ? undefined
        : ((mappedTaskResultExecutionId && this.activeSubagents.has(mappedTaskResultExecutionId)
            ? mappedTaskResultExecutionId
            : undefined) ??
          (kwargs.tool_call_id
            ? this.currentSubagentExecutionId(kwargs.tool_call_id)
            : undefined))
      const isTaskResultMessage =
        isToolMessage && !!taskResultExecutionId && this.activeSubagents.has(taskResultExecutionId)
      const isKnownSubagentToolCall =
        isToolMessage &&
        !!kwargs.tool_call_id &&
        this.subagentToolOwnerIds.has(kwargs.tool_call_id)
      const isFromSubagent =
        !mainToolResult && !isTaskResultMessage && !isKnownParentTaskResult &&
        (!!this.currentSubagentOwnerHint ||
          (this.isSubagentNamespace(checkpointNs) &&
            (this.hasRunningSubagent() || isKnownSubagentToolCall)))

      if (isAIMessage) {
        if (isFromSubagent) {
          // Subagent internals stay out of the main conversation, but we surface
          // them in the subagent activity log: aggregate tool count, tool-call
          // titles, and (Phase 2, A1') the subagent's streamed thinking text.
          const subagentToolCallId = this.resolveSubagentToolCallId(checkpointNs)
          const providerMessageId = typeof kwargs.id === "string" ? kwargs.id : undefined
          const assistantOwnerKey =
            subagentToolCallId ||
            `unowned:${providerMessageId || checkpointNs || "subagent-thinking"}`
          const previousAssistant = this.activeSubagentAssistants.get(assistantOwnerKey)
          const row = metadata?.cmb_subagent_draft_id
          if (
            previousAssistant &&
            ((row && row !== previousAssistant.transcriptMessageId) ||
              (providerMessageId && previousAssistant.providerMessageId &&
                previousAssistant.providerMessageId !== providerMessageId))
          ) {
            if (subagentToolCallId) {
              events.push(...this.createSubagentAssistantLosslessEvents(assistantOwnerKey))
            }
            this.sealSubagentAssistant(assistantOwnerKey)
          }
          const assistantState = this.getOrCreateSubagentAssistant(assistantOwnerKey, providerMessageId, row)
          if (subagentToolCallId && providerMessageId && ownerHint &&
              this.currentSubagentExecutionId(ownerHint) === subagentToolCallId &&
              this.subagentExecutionIdsByToolCallId.get(ownerHint)?.length === 1) {
            const rowId = assistantState.transcriptMessageId
            if (this.childPhaseRows.get(subagentToolCallId)?.row !== rowId) {
              this.childPhaseRows.set(subagentToolCallId, { source: providerMessageId, row: rowId })
            }
            const pending = this.earlyChildPhases.get(ownerHint)
            if (pending) {
              for (const [slot, { call, phase }] of pending) {
                if (call.parentId !== providerMessageId) continue
                events.push(this.childPhaseEvent(subagentToolCallId, rowId, call, phase))
                pending.delete(slot)
              }
              if (!pending.size) this.earlyChildPhases.delete(ownerHint)
            }
          }
          events.push(
            ...this.processSubagentToolCalls(
              subagentToolCallId,
              kwargs.tool_calls,
              kwargs.tool_call_chunks
            )
          )
          events.push(
            ...this.createSubagentAssistantLogEvents(
              checkpointNs,
              kwargs.tool_calls,
              kwargs.tool_call_chunks
            )
          )

          // Surface the subagent's streamed assistant (thinking) text. Accumulate
          // the RAW content (do not trim per chunk, or inter-chunk spaces/newlines
          // would be lost and words/paragraphs would run together); coalesce
          // delta/cumulative chunks per logical assistant turn into one growing
          // entry. Only the active turn is retained here; persisted transcript
          // limits are applied downstream without discarding the live tail.
          const thinkingChunk = this.extractContent(kwargs.content)
          const reasoningChunk = extractVisibleReasoning(kwargs)
          const contentWireMode = readStreamMessageWireMode(
            metadata?.[STREAM_MESSAGE_CONTENT_MODE_KEY]
          )
          const reasoningWireMode = readStreamMessageWireMode(
            metadata?.[STREAM_MESSAGE_REASONING_MODE_KEY]
          )
          let projectedThinking = assistantState.projectedContent
          let projectedReasoning = assistantState.projectedReasoning
          const chunkHasVisibleContent = /\S/.test(thinkingChunk)
          const chunkHasVisibleReasoning = /\S/.test(reasoningChunk)
          const isCompleteAssistantSnapshot = !className.includes("AIMessageChunk")
          if (thinkingChunk.length > 0) {
            // Every non-empty delta is part of the raw record, including leading
            // whitespace. Visibility only controls whether a UI snapshot is sent.
            this.updateSubagentAssistantContent(
              assistantState,
              thinkingChunk,
              contentWireMode ?? (isCompleteAssistantSnapshot ? "snapshot" : "delta")
            )
            assistantState.hasVisibleContent ||= chunkHasVisibleContent
          }
          if (reasoningChunk.length > 0) {
            this.updateSubagentAssistantReasoning(
              assistantState,
              reasoningChunk,
              reasoningWireMode ?? (isCompleteAssistantSnapshot ? "snapshot" : "delta")
            )
            assistantState.hasVisibleReasoning ||= chunkHasVisibleReasoning
          }
          const hasToolCallUpdate = Boolean(
            kwargs.tool_calls?.length || kwargs.tool_call_chunks?.length
          )
          const shouldEmitAssistantSnapshot = this.shouldEmitSubagentAssistantSnapshot(
            assistantState,
            hasToolCallUpdate || isCompleteAssistantSnapshot
          )
          if (shouldEmitAssistantSnapshot) {
            this.cancelSubagentAssistantSnapshotTimer(assistantOwnerKey)
            projectedThinking = isCompleteAssistantSnapshot
              ? this.materializeSubagentAssistantContent(assistantState)
              : this.projectSubagentAssistantContent(assistantState)
            projectedReasoning = isCompleteAssistantSnapshot
              ? this.materializeSubagentAssistantReasoning(assistantState)
              : this.projectSubagentAssistantReasoning(assistantState)
            assistantState.projectedContent = projectedThinking
            assistantState.projectedReasoning = projectedReasoning
            events.push(
              this.createSubagentLogEntryEvent({
                kind: "assistant",
                entryId: assistantState.transcriptMessageId,
                title: "子代理思考",
                content: this.truncateSubagentLogContent(
                  projectedThinking || projectedReasoning
                ),
                status: "completed",
                checkpointNs,
                subagentToolCallId
              })
            )
          } else if ((thinkingChunk.length > 0 || reasoningChunk.length > 0) && subagentToolCallId) {
            this.scheduleSubagentAssistantSnapshot(assistantOwnerKey)
          }
          const toolCallAccumulationScope = assistantState.transcriptMessageId
          if (kwargs.tool_call_chunks?.length) {
            this.accumulateToolCallChunks(kwargs.tool_call_chunks, toolCallAccumulationScope)
          }
          // A subagent's tool-call args arrive in two parts across chunks: an
          // early `tool_calls` entry with empty args ({}), then the real args
          // streamed as `tool_call_chunks` (same tool id) that only become valid
          // JSON once fully accumulated. Accumulate per transcript-message id so
          // the tool shows immediately (by name) and its args fill in place once
          // they finish streaming, without ever dropping back to {}.
          const hydratedTranscriptCalls = this.hydrateToolCallsWithAccumulatedArgs(
            kwargs.tool_calls ?? [],
            true,
            toolCallAccumulationScope
          )
          // Reserve the provider's slot before its arguments finish parsing.
          // Parallel calls may finish JSON in a different order from their index.
          const chunkCalls = (kwargs.tool_call_chunks ?? []).flatMap((chunk) => {
            const id = this.resolveToolCallChunkId(chunk, toolCallAccumulationScope)
            if (!id) return []
            const parsed = this.parseAccumulatedToolCall(id, toolCallAccumulationScope)
            return [{ id, name: chunk.name, ...parsed, index: chunk.index }]
          })
          const transcriptToolCalls = this.accumulateSubagentTranscriptToolCalls(
            assistantState.transcriptMessageId,
            [
              ...hydratedTranscriptCalls.map((call, index) => ({
                ...call,
                ...(isCompleteAssistantSnapshot && { index })
              })),
              ...chunkCalls
            ]
          )
          // Update currentTool from the latest tool name (known before args
          // finish streaming) so the card reflects the in-flight tool promptly.
          if (subagentToolCallId) {
            const latestToolName = transcriptToolCalls
              .map((tc) => tc.name)
              .filter((n): n is string => Boolean(n))
              .pop()
            if (latestToolName) {
              const sa = this.activeSubagents.get(subagentToolCallId)
              if (sa) {
                const previousTool = sa.currentTool
                sa.currentTool = latestToolName
                if (previousTool !== latestToolName) {
                  events.push(
                    this.createSubagentPatchEvent(subagentToolCallId, {
                      currentTool: latestToolName,
                      lastActivityAt: new Date().toISOString()
                    })
                  )
                }
              }
            }

            if (transcriptToolCalls.length > 0) {
              this.subagentTerminalAssistantCandidates.delete(subagentToolCallId)
            } else if (
              assistantState.hasVisibleContent ||
              assistantState.hasVisibleReasoning
            ) {
              this.subagentTerminalAssistantCandidates.set(subagentToolCallId, {
                transcriptMessageId: assistantState.transcriptMessageId,
                assistant: assistantState
              })
            }
          }
          if (
            subagentToolCallId &&
            (shouldEmitAssistantSnapshot || transcriptToolCalls.length > 0)
          ) {
            events.push({
              event: "custom",
              data: {
                type: "subagent_transcript_message",
                subagentId: subagentToolCallId,
                subagentMessage: {
                  id: assistantState.transcriptMessageId,
                  role: "assistant",
                  content: projectedThinking,
                  ...(isCompleteAssistantSnapshot && { content_priority: 0.5 }),
                  content_is_projection:
                    projectedThinking.length < assistantState.contentLength,
                  content_full_length: assistantState.contentLength,
                  ...(projectedReasoning && {
                    reasoning: projectedReasoning,
                    reasoning_is_projection:
                      projectedReasoning.length < assistantState.reasoningLength,
                    reasoning_full_length: assistantState.reasoningLength
                  }),
                  ...(transcriptToolCalls.length > 0 && { tool_calls: transcriptToolCalls }),
                  created_at: new Date()
                }
              }
            })
          }
        } else {
          // Main agent message
          let content = this.extractContent(kwargs.content)
          const reasoning = extractVisibleReasoning(kwargs)
          const observedProviderMessageId = typeof kwargs.id === "string" ? kwargs.id : undefined
          // A provider can reuse its ID after tools while values replaces the old graph slot.
          // The model execution namespace distinguishes those cycles without scanning history.
          const explicitProviderTuple = getMessageProviderTupleFromMetadata(
            kwargs.additional_kwargs
          )
          const explicitMessageIndex = explicitProviderTuple
            ? (this.mainAssistantIndexByProviderIdentity.get(
                this.mainAssistantProviderIdentityKey(
                  explicitProviderTuple.provider_source_id!,
                  explicitProviderTuple.provider_occurrence!
                )
              ) ?? this.nextMessageFallbackIndex("ai"))
            : undefined
          const streamScopeKey =
            observedProviderMessageId && checkpointNs
              ? JSON.stringify([observedProviderMessageId, checkpointNs])
              : undefined
          const scopedMessageIndex = streamScopeKey
            ? this.mainAssistantIndexByStreamScope.get(streamScopeKey)
            : undefined
          const startsNewScopedOccurrence =
            !!streamScopeKey &&
            scopedMessageIndex === undefined &&
            this.mainAssistantScopedObservedIds.has(observedProviderMessageId!)
          const idlessCompletedResolution = this.routePendingIdlessCompletedAssistant(
            observedProviderMessageId,
            content
          )
          if (idlessCompletedResolution?.buffer) return events
          content = idlessCompletedResolution?.content ?? content
          const observedMessageIndex =
            explicitMessageIndex ??
            scopedMessageIndex ??
            (startsNewScopedOccurrence ? this.nextMessageFallbackIndex("ai") : undefined) ??
            idlessCompletedResolution?.messageIndex ??
            (observedProviderMessageId
              ? this.mainAssistantIndexByObservedId.get(observedProviderMessageId)
              : undefined)
          const currentToolCallIds =
            this.currentMessageId !== null
              ? this.observedMainToolCallIdsByMessageId.get(
                  this.resolveMainAssistantMessageIdAlias(this.currentMessageId)
                )
              : undefined
          const currentMessageHasToolCalls = (currentToolCallIds?.size ?? 0) > 0
          const incomingToolCallParts: unknown[] = [
            ...(Array.isArray(kwargs.tool_calls) ? kwargs.tool_calls : []),
            ...(Array.isArray(kwargs.tool_call_chunks) ? kwargs.tool_call_chunks : [])
          ]
          const incomingToolCallIds = incomingToolCallParts.flatMap((toolCall) => {
            if (!toolCall || typeof toolCall !== "object" || Array.isArray(toolCall)) return []
            const id = (toolCall as { id?: unknown }).id
            return typeof id === "string" && id ? [id] : []
          })
          const incomingContinuesCurrentToolCall =
            incomingToolCallIds.length > 0
              ? incomingToolCallIds.some((toolCallId) => currentToolCallIds?.has(toolCallId))
              : incomingToolCallParts.length > 0
          // A ToolMessage can arrive after the next AI chunk. Treat a new provider ID
          // after a completed tool call as the next logical assistant in that window.
          const messageIndex =
            observedMessageIndex ??
            (observedProviderMessageId &&
            currentMessageHasToolCalls &&
            !incomingContinuesCurrentToolCall
              ? this.nextMessageFallbackIndex("ai")
              : (this.currentMessageIndex ?? this.nextMessageFallbackIndex("ai")))
          const providerMessageId = observedProviderMessageId
            ? this.resolveMainAssistantMessageIdAlias(observedProviderMessageId)
            : observedProviderMessageId
          if (streamScopeKey && observedProviderMessageId) {
            this.mainAssistantIndexByStreamScope.set(streamScopeKey, messageIndex)
            this.mainAssistantScopedObservedIds.add(observedProviderMessageId)
            pruneMapToLimit(this.mainAssistantIndexByStreamScope, MAX_TRACKED_EMITTED_MESSAGES)
            pruneSetToLimit(this.mainAssistantScopedObservedIds, MAX_TRACKED_EMITTED_MESSAGES)
            const sourceId = getMessageProviderSourceId({
              id: observedProviderMessageId,
              role: "assistant"
            })
            if (!this.mainAssistantHighestProviderOccurrence.has(sourceId)) {
              this.rememberMainAssistantProviderIdentity(messageIndex, {
                providerSourceId: sourceId,
                providerOccurrence:
                  getMessageProviderOccurrence({ id: observedProviderMessageId, role: "assistant" }) ?? 1
              })
            }
          }
          const providerIdentity = this.resolveMainAssistantProviderIdentity(
            messageIndex,
            observedProviderMessageId,
            kwargs.additional_kwargs
          )
          const occurrenceScopedProviderMessageId =
            providerIdentity &&
            observedProviderMessageId &&
            getMessageProviderSourceId({
              id: observedProviderMessageId,
              role: "assistant"
            }) === providerIdentity.providerSourceId &&
            providerIdentity.providerOccurrence > 1
              ? buildMessageSameRoleDuplicateId(
                  providerIdentity.providerSourceId,
                  "assistant",
                  providerIdentity.providerOccurrence
                )
              : undefined
          const msgId =
            this.mainAssistantMessageIdByIndex.get(messageIndex) ||
            occurrenceScopedProviderMessageId ||
            providerMessageId ||
            this.currentMessageId ||
            buildStableValuesMessageId({
              index: messageIndex,
              type: "ai",
              className,
              content,
              toolCalls: kwargs.tool_calls
            })
          this.mainAssistantMessageIdByIndex.set(messageIndex, msgId)
          this.streamedMainAssistantIndexes.add(messageIndex)
          if (observedProviderMessageId) {
            this.mainAssistantIndexByObservedId.set(observedProviderMessageId, messageIndex)
          }
          this.mainAssistantIndexByObservedId.set(msgId, messageIndex)
          pruneMapToLimit(this.mainAssistantMessageIdByIndex, MAX_TRACKED_EMITTED_MESSAGES)
          pruneMapToLimit(this.mainAssistantIndexByObservedId, MAX_TRACKED_EMITTED_MESSAGES)
          pruneSetToLimit(this.streamedMainAssistantIndexes, MAX_TRACKED_EMITTED_MESSAGES)
          this.currentMessageId = msgId
          this.currentMessageIndex = messageIndex
          this.currentChunkMessageId = msgId
          this.inFlightMainMessageIds.add(msgId)
          const visibleToolCalls = this.hydrateToolCallsWithAccumulatedArgs(
            this.filterVisibleMainToolCalls(kwargs.tool_calls, isCoordinatorMode),
            !event.deferSubagents
          )
          const visibleToolCallChunks = this.filterVisibleMainToolCallChunks(
            kwargs.tool_call_chunks,
            isCoordinatorMode
          )
          this.rememberObservedMainToolCallIds(msgId, [
            ...visibleToolCalls,
            ...visibleToolCallChunks
          ])
          const contentWireMode = readStreamMessageWireMode(
            metadata?.[STREAM_MESSAGE_CONTENT_MODE_KEY]
          )
          const reasoningWireMode = readStreamMessageWireMode(
            metadata?.[STREAM_MESSAGE_REASONING_MODE_KEY]
          )
          const contentSnapshotUpdate =
            contentWireMode === "snapshot"
              ? this.prepareMainAssistantSnapshotUpdate(msgId, content, true)
              : undefined
          const contentDelta = contentSnapshotUpdate
            ? contentSnapshotUpdate.kind === "delta"
              ? contentSnapshotUpdate.content
              : undefined
            : this.prepareMainAssistantChunkContent(msgId, content, contentWireMode)
          const reasoningUpdate = this.prepareMainAssistantReasoning(
            msgId,
            reasoning,
            reasoningWireMode
          )
          const reasoningOnlySnapshot =
            contentDelta === undefined &&
            contentSnapshotUpdate?.kind !== "replace" &&
            reasoningUpdate !== undefined &&
            (this.mainAssistantTextByMessageId.get(msgId) ?? "") !== ""

          if (
            contentDelta !== undefined ||
            contentSnapshotUpdate?.kind === "replace" ||
            reasoningUpdate !== undefined ||
            visibleToolCalls.length
          ) {
            this.rememberEmittedMessage(msgId)
            if (visibleToolCalls.length) {
              this.rememberCompletedToolCallsForMessage(msgId, visibleToolCalls, event.deferSubagents)
              if (event.deferSubagents) {
                // A display snapshot bypasses the SDK's automatic task registration.
                events.push(this.createCoordinatorAssistantSnapshotEvent({
                  id: msgId,
                  toolCalls: this.getCompletedToolCallsForMessage(msgId).map(call => markTaskParent(call, null))
                }))
                return events
              }
            }
            if (contentSnapshotUpdate?.kind === "replace") {
              events.push(
                this.createCoordinatorAssistantSnapshotEvent({
                  id: msgId,
                  content: contentSnapshotUpdate.content,
                  reasoning: reasoningUpdate,
                  toolCalls: visibleToolCalls
                })
              )
            } else if (reasoningOnlySnapshot) {
              // A reasoning-only snapshot must not emit an empty messages frame.
              // The SDK would replace the existing body before the custom snapshot
              // could restore it. Apply both fields through the tuple-aware snapshot
              // path so the prior body remains intact.
              events.push(
                this.createCoordinatorAssistantSnapshotEvent({
                  id: msgId,
                  reasoning: reasoningUpdate,
                  toolCalls: visibleToolCalls
                })
              )
            } else {
              events.push({
                event: "messages",
                data: [
                  {
                    id: msgId,
                    type: "ai",
                    content: contentDelta ?? "",
                    ...(providerIdentity
                      ? {
                          provider_source_id: providerIdentity.providerSourceId,
                          provider_occurrence: providerIdentity.providerOccurrence
                        }
                      : {}),
                    ...(reasoningUpdate !== undefined && { reasoning: reasoningUpdate }),
                    ...(visibleToolCalls.length && { tool_calls: visibleToolCalls })
                  },
                  {
                    langgraph_node: metadata?.langgraph_node || "agent",
                    langgraph_checkpoint_ns: metadata?.langgraph_checkpoint_ns,
                    checkpoint_ns: metadata?.checkpoint_ns
                  }
                ]
              })
              if (reasoningUpdate !== undefined) {
                events.push(
                  this.createCoordinatorAssistantSnapshotEvent({
                    id: msgId,
                    reasoning: reasoningUpdate
                  })
                )
              }
            }
          }

          // Handle tool call chunks (streaming) - these have args as strings
          if (visibleToolCallChunks.length) {
            const subagentDetectEvents = this.processToolCallChunks(
              visibleToolCallChunks,
              threadId,
              msgId
            )
            events.push(...subagentDetectEvents)

            const completedChunkToolCalls =
              this.completedToolCallsFromAccumulatedChunks(visibleToolCallChunks)
            if (completedChunkToolCalls.length && this.currentMessageId) {
              this.rememberCompletedToolCallsForMessage(
                this.currentMessageId,
                completedChunkToolCalls
              )
              const completedToolCalls = this.getCompletedToolCallsForMessage(this.currentMessageId)
              events.push({
                event: "messages",
                data: [
                  {
                    id: this.currentMessageId,
                    type: "ai",
                    content: "",
                    tool_calls: completedToolCalls
                  },
                  {
                    langgraph_node: metadata?.langgraph_node || "agent",
                    langgraph_checkpoint_ns: metadata?.langgraph_checkpoint_ns,
                    checkpoint_ns: metadata?.checkpoint_ns
                  }
                ]
              })
            }

            events.push({
              event: "custom",
              data: {
                type: "tool_call",
                messageId: this.currentMessageId,
                tool_calls: visibleToolCallChunks
              }
            })
          }

          // Handle complete tool calls (non-streaming) - these have args as objects
          if (visibleToolCalls.length) {
            const subagentDetectEvents = this.processCompletedToolCalls(
              visibleToolCalls,
              threadId,
              msgId
            )
            events.push(...subagentDetectEvents)

            // Track tool calls for HITL matching
            for (const tc of visibleToolCalls) {
              if (tc.id && tc.name) {
                const existing = this.completedToolCallsByName.get(tc.name) || []
                existing.push({ id: tc.id, name: tc.name, args: tc.args || {} })
                this.completedToolCallsByName.set(
                  tc.name,
                  keepRecentItems(existing, MAX_TRACKED_TOOL_CALLS_PER_NAME)
                )
                pruneMapToLimit(this.completedToolCallsByName, MAX_TRACKED_TOOL_CALL_NAMES)
              }
            }
          }

          // Different providers serialize usage under either `usage_metadata`,
          // `response_metadata.token_usage`, or `response_metadata.usage`.
          const usageMetadata = getUsageMetadata(kwargs)
          if (usageMetadata) {
            const tokenUsageEvent = createTokenUsageEvent(usageMetadata)
            if (tokenUsageEvent) events.push(tokenUsageEvent)
          }
          if (this.sealedMainAssistantIndexes.has(messageIndex)) {
            this.resetCurrentAssistantMessage()
          }
        }
      }

      if (isSystemMessage && !isFromSubagent) {
        this.resetCurrentAssistantMessage()
        const content = this.extractContent(kwargs.content)
        const messageIndex = this.nextMessageFallbackIndex("system")
        const msgId =
          kwargs.id ||
          buildStableValuesMessageId({
            index: messageIndex,
            type: "system",
            className,
            content
          })
        this.inFlightMainMessageIds.add(msgId)

        events.push({
          event: "messages",
          data: [
            {
              id: msgId,
              type: "system",
              content
            },
            {
              langgraph_node: metadata?.langgraph_node || "agent",
              langgraph_checkpoint_ns: metadata?.langgraph_checkpoint_ns,
              checkpoint_ns: metadata?.checkpoint_ns
            }
          ]
        })
      }

      // Handle ToolMessage
      if (isToolMessage && kwargs.tool_call_id) {
        if (isCoordinatorMode && this.quietCoordinatorToolCallIds.has(kwargs.tool_call_id)) {
          return events
        }
        if (isFromSubagent) {
          const fullResultContent = this.extractContent(kwargs.content)
          const resultContent = this.truncateSubagentLogContent(fullResultContent)
          const subagentToolCallId = this.resolveSubagentToolCallId(
            checkpointNs,
            kwargs.tool_call_id
          )
          events.push(
            this.createSubagentLogEntryEvent({
              kind: "tool_result",
              title: `工具返回：${kwargs.name || kwargs.tool_call_id}`,
              content: "",
              result: resultContent,
              status: "completed",
              checkpointNs,
              toolCallId: kwargs.tool_call_id,
              toolName: kwargs.name,
              subagentToolCallId
            })
          )
          if (subagentToolCallId) {
            events.push(...this.createSubagentAssistantLosslessEvents(subagentToolCallId))
            const isError = this.isToolMessageError(kwargs)
            const status = agentToolStatus(kwargs.name, kwargs.status, kwargs.additional_kwargs)
            events.push({
              event: "custom",
              data: {
                type: "subagent_transcript_message",
                subagentId: subagentToolCallId,
                subagentMessage: {
                  id:
                    kwargs.id ||
                    this.createStableFallbackMessageId({
                      type: "tool",
                      content: fullResultContent,
                      toolCallId: kwargs.tool_call_id,
                      toolName: kwargs.name
                    }),
                  role: "tool",
                  content: fullResultContent,
                  tool_call_id: kwargs.tool_call_id,
                  name: kwargs.name,
                  ...(status && { status }),
                  ...(isError && { is_error: true }),
                  created_at: new Date()
                }
              }
            })
            this.sealSubagentAssistant(subagentToolCallId)
            this.subagentTerminalAssistantCandidates.delete(subagentToolCallId)
          }
        } else {
          // Main agent tool message
          this.resetCurrentAssistantMessage()
          const content = this.extractContent(kwargs.content)
          const isError = this.isToolMessageError(kwargs)
          const msgId =
            kwargs.id ||
            this.createStableFallbackMessageId({
              type: "tool",
              content,
              toolCallId: kwargs.tool_call_id,
              toolName: kwargs.name
            })

          this.inFlightMainMessageIds.add(msgId)
          this.rememberEmittedMessage(msgId, "tool")
          events.push({
            event: "messages",
            data: [
              {
                id: msgId,
                type: "tool",
                content,
                tool_call_id: kwargs.tool_call_id,
                name: kwargs.name,
                ...(kwargs.status && { status: kwargs.status }),
                ...(isError && { is_error: true })
              },
              {
                langgraph_node: metadata?.langgraph_node || "tools",
                langgraph_checkpoint_ns: metadata?.langgraph_checkpoint_ns,
                checkpoint_ns: metadata?.checkpoint_ns
              }
            ]
          })

          // Handle subagent task completion (ToolMessage whose tool_call_id is a registered subagent)
          if (kwargs.tool_call_id && taskResultExecutionId) {
            if (taskResultMessageId) {
              this.subagentTaskResultExecutionIdByIdentity.set(
                this.buildSubagentTaskResultIdentity(
                  kwargs.tool_call_id,
                  taskResultMessageId,
                  content,
                  kwargs.status,
                  isError
                ),
                taskResultExecutionId
              )
              pruneMapToLimit(
                this.subagentTaskResultExecutionIdByIdentity,
                MAX_TRACKED_SUBAGENT_EXECUTIONS
              )
            }
            const completionEvents = this.processToolMessage({
              threadId,
              toolCallId: taskResultExecutionId,
              content,
              status: kwargs.status,
              isError
            })
            events.push(...completionEvents)
          }
        }
      }
    } else if (mode === "values") {
      this.inFlightMainMessageIds.clear()
      const subagentSnapshotVersionBefore = this.subagentSnapshotVersion
      const valuesSnapshotKind = event.valuesSnapshotKind ?? "full"
      const isIncrementalValuesSnapshot = valuesSnapshotKind !== "full"
      if (!isIncrementalValuesSnapshot) {
        this.subagentValuesGeneration += 1
        this.valuesParentOccurrenceCounts.clear()
        this.valuesParentOccurrenceByMessageIndex.clear()
        this.valuesIdlessParentOccurrence = 0
      }
      // Values mode returns full state with serialized LangChain messages
      const state = data as {
        messages?: SerializedMessageChunk[]
        todos?: { id?: string; content?: string; status?: string }[]
        files?: Record<string, unknown> | Array<{ path: string; is_dir?: boolean; size?: number }>
        workspacePath?: string
        // __interrupt__ is an array of interrupt objects from langchain HITL middleware
        __interrupt__?: Array<{
          value?: {
            actionRequests?: Array<{ name: string; id: string; args: Record<string, unknown> }>
            reviewConfigs?: Array<{ actionName: string; allowedDecisions: string[] }>
          }
        }>
      }

      // Reconcile the snapshot's parent assistant IDs before deriving task
      // invocation scopes. This makes an id-less live task and the later
      // provider-ID values snapshot resolve to the same execution bucket.
      let transformedMessages = normalizeCompleteMessageIds(
        this.applyMainAssistantProviderIdentitiesToSnapshot(
          transformSerializedValuesMessages(state.messages, this.currentRunCommittedGuides)
        )
      )
      const normalValuesReconciliation =
        !isCoordinatorMode && transformedMessages.length > 0
          ? this.reconcileNormalValuesMessageIds(transformedMessages)
          : undefined
      if (normalValuesReconciliation) {
        transformedMessages = normalValuesReconciliation.messages
      }
      const taskInvocationScopesByToolCallId = new Map<string, string[]>()
      for (const message of transformedMessages) {
        if (message.type !== "ai" || !message.tool_calls?.length) continue
        for (const toolCall of message.tool_calls) {
          if (toolCall.name !== "task" || !toolCall.id) continue
          const scopes = taskInvocationScopesByToolCallId.get(toolCall.id) ?? []
          scopes.push(message.id)
          taskInvocationScopesByToolCallId.set(toolCall.id, scopes)
        }
      }
      const persistedTaskScopesByToolCallId = new Map<string, string[]>()
      for (
        let rawMessageIndex = 0;
        rawMessageIndex < (state.messages?.length ?? 0);
        rawMessageIndex += 1
      ) {
        const rawMessage = state.messages![rawMessageIndex]
        const className = getSerializedMessageClassName(rawMessage)
        if (!className.includes("AI")) continue
        const kwargs = rawMessage.kwargs ?? {}
        const parentMessageId = typeof kwargs.id === "string" ? kwargs.id : undefined
        const rawAbsoluteIndex = kwargs.additional_kwargs?.[WORKER_SNAPSHOT_INDEX_MESSAGE_KEY]
        const absoluteMessageIndex =
          typeof rawAbsoluteIndex === "number" &&
          Number.isInteger(rawAbsoluteIndex) &&
          rawAbsoluteIndex >= 0
            ? rawAbsoluteIndex
            : rawMessageIndex
        const existingOccurrence = this.valuesParentOccurrenceByMessageIndex.get(
          absoluteMessageIndex
        )
        let parentOccurrence: number
        if (existingOccurrence && existingOccurrence.parentMessageId === parentMessageId) {
          parentOccurrence = existingOccurrence.parentOccurrence
        } else {
          const providerOccurrence = getMessageProviderTupleFromMetadata(
            kwargs.additional_kwargs
          )?.provider_occurrence
          if (providerOccurrence) {
            parentOccurrence = providerOccurrence
            if (parentMessageId) {
              this.valuesParentOccurrenceCounts.set(
                parentMessageId,
                Math.max(
                  this.valuesParentOccurrenceCounts.get(parentMessageId) ?? 0,
                  parentOccurrence
                )
              )
            }
          } else if (parentMessageId) {
            parentOccurrence = (this.valuesParentOccurrenceCounts.get(parentMessageId) ?? 0) + 1
            this.valuesParentOccurrenceCounts.set(parentMessageId, parentOccurrence)
          } else {
            this.valuesIdlessParentOccurrence += 1
            parentOccurrence = this.valuesIdlessParentOccurrence
          }
          this.valuesParentOccurrenceByMessageIndex.set(absoluteMessageIndex, {
            parentMessageId,
            parentOccurrence
          })
        }
        for (let toolIndex = 0; toolIndex < (kwargs.tool_calls?.length ?? 0); toolIndex += 1) {
          const toolCall = kwargs.tool_calls![toolIndex]
          if (toolCall.name !== "task" || !toolCall.id) continue
          const scopes = persistedTaskScopesByToolCallId.get(toolCall.id) ?? []
          scopes.push(
            buildSubagentTaskInvocationIdentity({
              parentMessageId,
              parentOccurrence,
              parentContent: kwargs.content,
              parentToolCalls: kwargs.tool_calls,
              taskToolCallId: toolCall.id,
              taskToolCallIndex: toolIndex,
              taskArgs: toolCall.args
            })
          )
          persistedTaskScopesByToolCallId.set(toolCall.id, scopes)
        }
      }

      // Bind message-stream executions to the canonical checkpoint identities
      // before replaying the full snapshot. A snapshot may include older turns
      // that reused the same parent/task IDs, so unmatched live executions align
      // with the unmatched tail occurrences rather than the first raw-ID match.
      for (const [toolCallId, persistedScopes] of persistedTaskScopesByToolCallId) {
        const mappedExecutionIds = this.currentMappedSubagentExecutionIds
        const liveExecutionIds = (
          this.liveSubagentExecutionIdsByToolCallId.get(toolCallId) ?? []
        ).filter((executionId) => !mappedExecutionIds.has(executionId))
        if (liveExecutionIds.length === 0) continue
        const adoptionCount = Math.min(liveExecutionIds.length, persistedScopes.length)
        const executionsToAdopt = liveExecutionIds.slice(-adoptionCount)
        const scopesToAdopt = persistedScopes.slice(-adoptionCount)
        for (let index = 0; index < adoptionCount; index += 1) {
          if (
            this.setSubagentInvocationMapping(
              JSON.stringify([toolCallId, scopesToAdopt[index]]),
              executionsToAdopt[index]
            )
          ) {
            // Canonical identity adoption is a real reconciliation boundary:
            // preserve the first values snapshot expected after an id-less live
            // registration, while ordinary repeated values remain silent.
            this.subagentSnapshotVersion += 1
          }
        }
      }

      // Process messages in values mode to extract subagents
      if (state.messages) {
        const currentTurnStart =
          state.messages.findLastIndex((message) =>
            getSerializedMessageClassName(message).includes("Human")
          ) + 1
        const effectiveTerminalByExecutionId = new Map<
          string,
          { index: number; content: string; status?: string; isError: boolean }
        >()
        // A values snapshot can contain several invocations that reuse the same
        // provider task ID. Track the nearest invocation seen in this snapshot;
        // it is stronger evidence than a result-message mapping retained from an
        // older snapshot or stream.
        const snapshotExecutionIdByToolCallId = new Map<string, string>()
        for (let messageIndex = 0; messageIndex < state.messages.length; messageIndex += 1) {
          const msg = state.messages[messageIndex]
          const kwargs = msg.kwargs || {}
          const classId = Array.isArray(msg.id) ? msg.id : []
          const className = classId[classId.length - 1] || ""

          // Check for task tool calls in AI messages
          if (kwargs.tool_calls?.length) {
            const visibleToolCalls = this.filterVisibleMainToolCalls(
              kwargs.tool_calls,
              isCoordinatorMode
            )
            for (const toolCall of visibleToolCalls) {
              if (toolCall.name === "task" && toolCall.id) {
                const args = toolCall.args || {}
                if (args.subagent_type || event.deferSubagents) {
                  const invocationScope =
                    taskInvocationScopesByToolCallId.get(toolCall.id)?.shift() ??
                    ((typeof kwargs.id === "string" && kwargs.id) ||
                      buildStableValuesMessageId({
                        index: messageIndex,
                        type: "ai",
                        className,
                        content: this.extractContent(kwargs.content),
                        toolCalls: kwargs.tool_calls
                      }))
                  const persistedInvocationScope =
                    persistedTaskScopesByToolCallId.get(toolCall.id)?.shift() ??
                    invocationScope
                  if (event.deferSubagents) {
                    const known = this.subagentExecutionIdByInvocation.get(JSON.stringify([toolCall.id, persistedInvocationScope]))
                    if (!known || !this.activeSubagents.has(known)) {
                      this.currentSubagentByToolCallId.set(toolCall.id, { args, scope: persistedInvocationScope, parent: invocationScope })
                      continue
                    }
                  }
                  const registration = this.registerSubagent(
                    toolCall.id,
                    args,
                    invocationScope,
                    true,
                    persistedInvocationScope,
                    isIncrementalValuesSnapshot ||
                      (currentTurnStart > 0 && messageIndex >= currentTurnStart)
                  )
                  snapshotExecutionIdByToolCallId.set(
                    toolCall.id,
                    registration.executionId
                  )
                  const seed = this.createSubagentPromptSeedEvent(
                    threadId,
                    registration.executionId,
                    args,
                    toolCall.id,
                    persistedInvocationScope
                  )
                  if (seed) events.push(seed)
                }
              }
            }
          }

          // Check for ToolMessage (subagent completion)
          let current = className.includes("ToolMessage") && kwargs.tool_call_id
            ? this.currentSubagentByToolCallId.get(kwargs.tool_call_id)
            : undefined
          if (current && typeof current !== "string" && kwargs.tool_call_id) {
            // A denied or invalid task can return a receipt without ever starting.
            const id = kwargs.tool_call_id
            this.currentSubagentByToolCallId.delete(id)
            // A restored task can already have a receipt but no new start event.
            const key = JSON.stringify([id, current.scope])
            if (this.subagentExecutionIdByInvocation.has(key) ||
              this.seededSubagentExecutionIdsByToolCallId.get(id)?.some(child => {
                const identity = this.subagentPromptInvocationIdentityByExecutionId.get(child)
                return identity ? identity === key : !this.isToolMessageError(kwargs)
              })) {
              current = this.registerSubagent(id, current.args, current.parent, true, current.scope).executionId
              snapshotExecutionIdByToolCallId.set(id, current)
            }
          }
          if (typeof current === "string" && kwargs.tool_call_id) {
            const resultMessageId = typeof kwargs.id === "string" ? kwargs.id : undefined
            const content = this.extractContent(kwargs.content)
            const isError = this.isToolMessageError(kwargs)
            const mappedExecutionId = resultMessageId
              ? this.subagentTaskResultExecutionIdByIdentity.get(
                  this.buildSubagentTaskResultIdentity(
                    kwargs.tool_call_id,
                    resultMessageId,
                    content,
                    kwargs.status,
                    isError
                  )
                )
              : undefined
            const executionId =
              snapshotExecutionIdByToolCallId.get(kwargs.tool_call_id) ??
              (mappedExecutionId && this.activeSubagents.has(mappedExecutionId)
                ? mappedExecutionId
                : undefined) ??
              current
            if (resultMessageId) {
              this.subagentTaskResultExecutionIdByIdentity.set(
                this.buildSubagentTaskResultIdentity(
                  kwargs.tool_call_id,
                  resultMessageId,
                  content,
                  kwargs.status,
                  isError
                ),
                executionId
              )
              pruneMapToLimit(
                this.subagentTaskResultExecutionIdByIdentity,
                MAX_TRACKED_SUBAGENT_EXECUTIONS
              )
            }
            const existing = effectiveTerminalByExecutionId.get(executionId)
            if (!existing || isError || !existing.isError) {
              effectiveTerminalByExecutionId.set(executionId, {
                index: messageIndex,
                content,
                status: kwargs.status,
                isError
              })
            }
          }

          // Some providers only attach token usage on the final AIMessage
          // included in values snapshots, not on streaming message chunks.
          const usageMetadata = getUsageMetadata(kwargs)
          if (usageMetadata) {
            const tokenUsageEvent = createTokenUsageEvent(usageMetadata)
            if (tokenUsageEvent) events.push(tokenUsageEvent)
          }
        }

        for (const [executionId, terminal] of Array.from(
          effectiveTerminalByExecutionId.entries()
        ).sort((left, right) => left[1].index - right[1].index)) {
          events.push(
            ...this.processToolMessage({
              threadId,
              toolCallId: executionId,
              content: terminal.content,
              status: terminal.status,
              isError: terminal.isError,
              emitSubagentEvent: false
            })
          )
        }

        // Values frames repeat the complete task history. Only publish the full
        // card set when reconciliation actually registered, hydrated, or
        // completed a task; ordinary content/tail frames stay O(1) in S.
        if (
          this.activeSubagents.size > 0 &&
          this.subagentSnapshotVersion !== subagentSnapshotVersionBefore
        ) {
          events.push(this.createSubagentEvent())
        }

        if (isCoordinatorMode) {
          events.push(
            ...this.createCurrentTurnMessageEventsFromValues(
              state.messages,
              threadId,
              transformedMessages.filter((message) => message.type === "ai")
            )
          )
        }
      }

      // Only emit values event if we have actual data to update
      // Don't emit messages: undefined as it would clear the UI
      const valuesData: Record<string, unknown> = {}
      if (!isCoordinatorMode) {
        if (transformedMessages.length > 0) {
          for (const alias of normalValuesReconciliation?.aliases ?? []) {
            events.push({
              event: "custom",
              data: {
                type: "message_id_alias",
                fromId: alias.fromId,
                toId: alias.toId,
                role: "assistant"
              }
            })
          }
          transformedMessages = transformedMessages.map((message) => {
            // Sparse empty snapshots stay non-authoritative; an empty assistant tool-call
            // message is complete state and must be able to clear speculative live text.
            const hasAuthoritativeContent =
              message.content.length > 0 ||
              (message.type === "ai" &&
                Array.isArray(message.tool_calls) &&
                message.tool_calls.length > 0)
            if (event.deferSubagents && message.tool_calls?.length)
              return { ...message, content_priority: 1, tool_calls: message.tool_calls.map(call => markTaskParent(call, message.id)) }
            return hasAuthoritativeContent ? { ...message, content_priority: 1 } : message
          })
          valuesData.messages = transformedMessages
          this.advanceFallbackIndexesFromValuesMessages(transformedMessages)
        }
      }
      if (state.todos !== undefined) {
        valuesData.todos = state.todos
      }
      if (state.workspacePath) {
        valuesData.workspacePath = state.workspacePath
      }

      // Only emit if we have something to update
      if (Object.keys(valuesData).length > 0) {
        events.push({
          event: "values",
          data: valuesData
        })
      }

      // Emit files/workspace
      if (state.files) {
        const filesList = Array.isArray(state.files)
          ? state.files
          : Object.entries(state.files).map(([path, fileData]) => ({
              path,
              is_dir: false,
              size:
                typeof (fileData as { content?: string })?.content === "string"
                  ? (fileData as { content: string }).content.length
                  : undefined
            }))

        if (filesList.length) {
          events.push({
            event: "custom",
            data: { type: "workspace", files: filesList, path: state.workspacePath || "/" }
          })
        }
      }

      // Emit interrupt - langchain HITL returns __interrupt__ as array of { value: HITLRequest }
      if (state.__interrupt__?.length) {
        const interruptValue = state.__interrupt__[0]?.value
        const actionRequests = interruptValue?.actionRequests || []
        const reviewConfigs = interruptValue?.reviewConfigs || []

        if (actionRequests.length) {
          const firstAction = actionRequests[0]
          const reviewConfig = reviewConfigs?.find(
            (rc: { actionName: string }) => rc.actionName === firstAction.name
          )

          // Collect pending tool call IDs
          const nameCount = new Map<string, number>()
          for (const action of actionRequests) {
            nameCount.set(action.name, (nameCount.get(action.name) || 0) + 1)
          }
          const pendingToolCallIds: string[] = []
          for (const [name, count] of nameCount) {
            const tracked = this.completedToolCallsByName.get(name)
            if (tracked && tracked.length > 0) {
              const relevant = tracked.slice(-count)
              for (const tc of relevant) {
                if (tc.id) pendingToolCallIds.push(tc.id)
              }
            }
          }

          const toolCallId = pendingToolCallIds[0]

          events.push({
            event: "custom",
            data: {
              type: "interrupt",
              request: {
                id: toolCallId || crypto.randomUUID(),
                tool_call: {
                  id: toolCallId,
                  name: firstAction.name,
                  args: firstAction.args || {}
                },
                allowed_decisions: reviewConfig?.allowedDecisions || ["approve", "reject", "edit"],
                pendingCount: actionRequests.length,
                pendingToolCallIds,
                allowRuntimeRestoredCheckpointResume: true
              }
            }
          })
        }
      }
    }

    return events
  }

  private createFocusedCoordinatorWorkerEvents(input: {
    parentThreadId: string
    checkpointNs?: string
    className: string
    kwargs: SerializedMessageChunk["kwargs"]
    metadata?: MessageMetadata
    valuesSnapshot?: boolean
  }): StreamEvent[] {
    const focused = useAppStore.getState().workerFocusView
    if (
      !focused ||
      focused.threadId !== input.parentThreadId ||
      !input.checkpointNs?.includes(focused.workerThreadId)
    ) {
      return []
    }

    const events: StreamEvent[] = []
    const kwargs = input.kwargs || {}
    if (kwargs.additional_kwargs?.cmb_internal_coordinator_notification === true) {
      return events
    }
    const isHumanMessage =
      input.className.includes("HumanMessage") || kwargs.type === "human" || kwargs.type === "user"
    const isToolMessage = input.className.includes("ToolMessage") && !!kwargs.tool_call_id
    const isAIMessage = input.className.includes("AI") || input.className.includes("AIMessageChunk")
    const providerTuple = getMessageProviderTupleFromMetadata(kwargs.additional_kwargs)
    const explicitProviderSourceId = providerTuple
      ? this.createFocusedWorkerTurnScopedMessageId(
          focused.workerThreadId,
          providerTuple.provider_source_id
        )
      : undefined
    let scopedProviderTuple =
      explicitProviderSourceId && providerTuple
        ? {
            ...providerTuple,
            provider_source_id: explicitProviderSourceId,
            worker_provider_identity: true
          }
        : undefined

    if (isHumanMessage) {
      this.currentChunkMessageId = typeof kwargs.id === "string" ? kwargs.id : undefined
      for (const deferredToolMessage of this.takeFocusedWorkerDeferredToolMessages(
        focused.workerThreadId
      )) {
        events.push(
          this.createCoordinatorWorkerStreamMessageEvent(
            focused.workerThreadId,
            deferredToolMessage
          )
        )
      }
      this.resetWorkerCurrentAssistant(focused.workerThreadId)
      this.workerInitialTurnAdoptionPending.delete(focused.workerThreadId)
      this.workerProviderOccurrenceCounts.delete(focused.workerThreadId)
      this.workerProviderReplayCandidates.delete(focused.workerThreadId)
      this.workerProviderWireOwners.delete(focused.workerThreadId)
      this.workerKnownToolMessageSignatures.delete(focused.workerThreadId)
      this.workerKnownToolResultCallIds.delete(focused.workerThreadId)
      this.resetFocusedWorkerTurnToolState()
      const content = this.extractContent(kwargs.content)
      if (content) {
        const msgId =
          (typeof kwargs.id === "string"
            ? this.createFocusedWorkerTurnScopedMessageId(focused.workerThreadId, kwargs.id)
            : undefined) || this.createWorkerLiveFallbackMessageId(focused.workerThreadId)
        events.push(
          this.createCoordinatorWorkerStreamMessageEvent(focused.workerThreadId, {
            id: msgId,
            role: "user",
            content,
            ...scopedProviderTuple,
            created_at: new Date()
          })
        )
      }
      return events
    }

    if (isAIMessage) {
      const isChunk = input.className.includes("Chunk")
      const toolCallsAreSnapshot =
        (!isChunk || input.valuesSnapshot === true) && Array.isArray(kwargs.tool_calls)
      const extractedContent = this.extractContent(kwargs.content)
      const extractedReasoning = extractVisibleReasoning(kwargs)
      const contentWireMode = readStreamMessageWireMode(
        input.metadata?.[STREAM_MESSAGE_CONTENT_MODE_KEY]
      )
      const reasoningWireMode = readStreamMessageWireMode(
        input.metadata?.[STREAM_MESSAGE_REASONING_MODE_KEY]
      )
      const observedMessageId =
        typeof kwargs.id === "string"
          ? this.createFocusedWorkerTurnScopedMessageId(focused.workerThreadId, kwargs.id)
          : undefined
      let providerSourceId = explicitProviderSourceId ?? observedMessageId
      const replayToolCalls = this.focusedWorkerReplayToolCalls(kwargs)
      const deferredToolMessages = this.flushFocusedWorkerDeferredToolsBeforeAssistant(
        focused.workerThreadId,
        providerSourceId,
        {
          content: extractedContent,
          reasoning: extractedReasoning,
          toolCalls: replayToolCalls,
          allowSparseExactReplay: isChunk
        }
      )
      for (const deferredToolMessage of deferredToolMessages) {
        events.push(
          this.createCoordinatorWorkerStreamMessageEvent(
            focused.workerThreadId,
            deferredToolMessage
          )
        )
      }
      const wireOwner =
        !scopedProviderTuple && typeof kwargs.id === "string"
          ? this.workerProviderWireOwners.get(focused.workerThreadId)?.get(kwargs.id)
          : undefined
      const currentProviderSourceId = this.workerCurrentProviderSourceIds.get(focused.workerThreadId)
      const activeMatch =
        !scopedProviderTuple && (wireOwner !== undefined || currentProviderSourceId === observedMessageId)
          ? this.currentExplicitWorkerAssistant(focused.workerThreadId)
          : undefined
      if (activeMatch && typeof kwargs.id === "string" && !deferredToolMessages.length) {
        if (
          activeMatch.worker_provider_wire_ids?.includes(kwargs.id) &&
          activeMatch.provider_source_id &&
          wireOwner === getMessageProviderOccurrenceIdentity(activeMatch) &&
          activeMatch.provider_occurrence !== undefined
        ) {
          providerSourceId = activeMatch.provider_source_id
          scopedProviderTuple = {
            provider_source_id: providerSourceId,
            provider_occurrence: activeMatch.provider_occurrence,
            worker_provider_identity: true
          }
        }
      }
      const protectDeclaredSlot = Boolean(
        !scopedProviderTuple &&
        observedMessageId &&
        (activeMatch || currentProviderSourceId !== observedMessageId) &&
        (wireOwner !== undefined ||
          this.workerProviderReplayCandidates
            .get(focused.workerThreadId)
            ?.get(observedMessageId)
            ?.some((message) => message.id === observedMessageId && message.worker_provider_identity))
      )
      const resolvedProviderMessage: FocusedWorkerResolvedProviderMessage | undefined =
        scopedProviderTuple
          ? this.resolveExplicitFocusedWorkerAssistant(
              focused.workerThreadId,
              scopedProviderTuple,
              observedMessageId
            )
          : providerSourceId
        ? deferredToolMessages.length > 0 || protectDeclaredSlot
          ? this.allocateFocusedWorkerProviderMessageId(
              focused.workerThreadId,
              providerSourceId,
              {
                content: extractedContent,
                reasoning: extractedReasoning,
                toolCalls: replayToolCalls
              },
              undefined,
              true,
              protectDeclaredSlot
                ? this.createWorkerLiveFallbackMessageId(focused.workerThreadId)
                : undefined
            )
          : this.resolveFocusedWorkerProviderMessageId(
              focused.workerThreadId,
              providerSourceId,
              {
                content: extractedContent,
                reasoning: extractedReasoning,
                fromToolCallChunk:
                  isChunk &&
                  Boolean(kwargs.tool_call_chunks?.length || kwargs.tool_calls?.length),
                toolCalls: replayToolCalls
              }
            )
        : undefined
      const msgId =
        resolvedProviderMessage?.id ||
        this.workerCurrentMessageIds.get(focused.workerThreadId) ||
        this.createWorkerLiveFallbackMessageId(focused.workerThreadId)
      this.workerCurrentMessageIds.set(focused.workerThreadId, msgId)
      this.currentChunkMessageId = msgId

      let content = extractedContent
      if (isChunk && (extractedContent || contentWireMode === "snapshot")) {
        content = this.mergeWorkerAssistantTextByWireMode(
          this.workerAssistantTextByMessageId.get(msgId) ?? "",
          extractedContent,
          contentWireMode
        )
        this.workerAssistantTextByMessageId.set(msgId, content)
      } else if (extractedContent) {
        this.workerAssistantTextByMessageId.set(msgId, extractedContent)
      } else {
        content = this.workerAssistantTextByMessageId.get(msgId) ?? ""
      }

      let reasoning = this.workerAssistantReasoningByMessageId.get(msgId) ?? ""
      const incomingReasoning = resolvedProviderMessage?.deferReasoning
        ? ""
        : this.mergeWorkerAssistantTextChunk(
            resolvedProviderMessage?.pendingReasoning ?? "",
            extractedReasoning
          )
      if (isChunk && (incomingReasoning || reasoningWireMode === "snapshot")) {
        reasoning = this.mergeWorkerAssistantTextByWireMode(
          reasoning,
          incomingReasoning,
          resolvedProviderMessage?.pendingReasoning ? undefined : reasoningWireMode
        )
        this.workerAssistantReasoningByMessageId.set(msgId, reasoning)
      } else if (incomingReasoning) {
        reasoning = incomingReasoning
        this.workerAssistantReasoningByMessageId.set(msgId, reasoning)
      }

      const toolCalls = this.hydrateToolCallsWithAccumulatedArgs(kwargs.tool_calls ?? [])
      if (toolCallsAreSnapshot) this.pruneFocusedWorkerToolCallState(msgId, toolCalls)
      if (toolCalls.length) {
        this.rememberCompletedToolCallsForMessage(msgId, toolCalls)
      }

      if (
        !resolvedProviderMessage?.provisional &&
        (content ||
          reasoning ||
          contentWireMode === "snapshot" ||
          reasoningWireMode === "snapshot" ||
          toolCallsAreSnapshot ||
          toolCalls.length > 0)
      ) {
        for (const deferredToolMessage of this.takeFocusedWorkerDeferredToolMessages(
          focused.workerThreadId
        )) {
          events.push(
            this.createCoordinatorWorkerStreamMessageEvent(
              focused.workerThreadId,
              deferredToolMessage
            )
          )
        }
      }

      if (
        (content ||
          reasoning ||
          contentWireMode === "snapshot" ||
          reasoningWireMode === "snapshot" ||
          toolCallsAreSnapshot ||
          toolCalls.length) &&
        !resolvedProviderMessage?.provisional
      ) {
        const workerMessage: Message = {
          id: msgId,
          role: "assistant",
          content,
          ...(contentWireMode === "snapshot" && { worker_content_source: "snapshot" }),
          ...(resolvedProviderMessage?.providerSourceId && {
            provider_source_id: resolvedProviderMessage.providerSourceId
          }),
          ...(resolvedProviderMessage?.providerOccurrence && {
            provider_occurrence: resolvedProviderMessage.providerOccurrence
          }),
          ...(scopedProviderTuple && {
            worker_provider_identity: true,
            ...(typeof kwargs.id === "string" && { worker_provider_wire_ids: [kwargs.id] })
          }),
          ...((reasoning || reasoningWireMode === "snapshot") && { reasoning }),
          ...(toolCallsAreSnapshot
            ? workerToolCallSnapshot(toolCalls as NonNullable<Message["tool_calls"]>)
            : toolCalls.length > 0 && { tool_calls: toolCalls as Message["tool_calls"] }),
          created_at: new Date()
        }
        this.rememberFocusedWorkerReplayCandidate(
          focused.workerThreadId,
          providerSourceId,
          workerMessage
        )
        events.push(
          this.createCoordinatorWorkerStreamMessageEvent(focused.workerThreadId, workerMessage)
        )
      }

      if (!toolCallsAreSnapshot && kwargs.tool_call_chunks?.length) {
        this.accumulateToolCallChunks(kwargs.tool_call_chunks)
        const completedToolCalls = this.completedToolCallsFromAccumulatedChunks(
          kwargs.tool_call_chunks
        )
        if (completedToolCalls.length) {
          this.rememberCompletedToolCallsForMessage(msgId, completedToolCalls)
          const allCompletedToolCalls = this.getCompletedToolCallsForMessage(msgId)
          if (resolvedProviderMessage?.ambiguous) return events
          const completedIdentity = this.resolveCompletedFocusedWorkerProvisional(
            focused.workerThreadId,
            msgId,
            providerSourceId,
            this.workerAssistantTextByMessageId.get(msgId) ?? content,
            allCompletedToolCalls
          )
          if (completedIdentity.provisional) return events
          const completedMessageId = completedIdentity.id
          const completedProviderSourceId =
            completedIdentity.providerSourceId ?? resolvedProviderMessage?.providerSourceId
          this.rememberCompletedToolCallsForMessage(completedMessageId, allCompletedToolCalls)
          const workerMessage: Message = {
            id: completedMessageId,
            role: "assistant",
            content: this.workerAssistantTextByMessageId.get(completedMessageId) ?? "",
            ...(completedProviderSourceId && {
              provider_source_id: completedProviderSourceId
            }),
            ...scopedProviderTuple,
            ...(scopedProviderTuple &&
              typeof kwargs.id === "string" && {
                worker_provider_wire_ids: [kwargs.id]
              }),
            ...(this.workerAssistantReasoningByMessageId.get(completedMessageId)
              ? { reasoning: this.workerAssistantReasoningByMessageId.get(completedMessageId) }
              : {}),
            tool_calls: this.getCompletedToolCallsForMessage(
              completedMessageId
            ) as Message["tool_calls"],
            created_at: new Date()
          }
          this.rememberFocusedWorkerReplayCandidate(
            focused.workerThreadId,
            providerSourceId,
            workerMessage
          )
          events.push(
            this.createCoordinatorWorkerStreamMessageEvent(focused.workerThreadId, workerMessage)
          )
        }
      }

      return events
    }

    if (isToolMessage && kwargs.tool_call_id) {
      const content = this.extractContent(kwargs.content)
      const msgId =
        (typeof kwargs.id === "string"
          ? this.createFocusedWorkerTurnScopedMessageId(focused.workerThreadId, kwargs.id)
          : undefined) ||
        this.createFocusedWorkerTurnScopedMessageId(
          focused.workerThreadId,
          this.createStableFallbackMessageId({
            type: "tool",
            content,
            toolCallId: kwargs.tool_call_id,
            toolName: kwargs.name
          })
        )
      const toolMessage = this.createWorkerToolResult(msgId, content, kwargs, scopedProviderTuple)
      const toolResultSignature = this.focusedWorkerToolResultSignature(toolMessage)
      const toolResultIdentity = this.focusedWorkerToolResultIdentity(toolMessage)
      const knownToolMessageSignatures =
        this.workerKnownToolMessageSignatures.get(focused.workerThreadId) ?? new Map()
      const knownSignaturesForId =
        knownToolMessageSignatures.get(toolResultIdentity) ?? new Set<string>()
      const knownToolResultCallIds =
        this.workerKnownToolResultCallIds.get(focused.workerThreadId) ?? new Set<string>()
      const callWasKnown = knownToolResultCallIds.has(kwargs.tool_call_id)
      const resultUpdate = this.classifyWorkerToolResult(
        toolMessage,
        toolResultSignature,
        knownSignaturesForId
      )
      const provesRepeatedToolExecution = callWasKnown && resultUpdate === undefined
      const currentAmbiguousReplay = this.workerAmbiguousReplayPins.get(
        focused.workerThreadId
      )
      const deferredAmbiguousReplay = this.workerDeferredAmbiguousReplayPins.get(
        focused.workerThreadId
      )
      const activeAssistantId = this.workerCurrentMessageIds.get(focused.workerThreadId)
      const activeAssistant = this.currentFocusedWorkerAssistant(focused.workerThreadId)
      const requestsCall =
        this.workerAssistantRequestsCall(activeAssistant, kwargs.tool_call_id) ||
        (activeAssistantId !== undefined &&
          (this.completedToolCallsByMessageId.get(activeAssistantId)?.has(kwargs.tool_call_id) ||
            (this.currentChunkMessageId === activeAssistantId &&
              this.accumulatedToolCalls.has(kwargs.tool_call_id))))
      knownSignaturesForId.add(toolResultSignature)
      pruneSetToLimit(knownSignaturesForId, MAX_TRACKED_TOOL_CALLS)
      knownToolMessageSignatures.set(toolResultIdentity, knownSignaturesForId)
      pruneMapToLimit(knownToolMessageSignatures, MAX_TRACKED_MESSAGE_TOOL_CALLS)
      this.workerKnownToolMessageSignatures.set(focused.workerThreadId, knownToolMessageSignatures)
      knownToolResultCallIds.add(kwargs.tool_call_id)
      pruneSetToLimit(knownToolResultCallIds, MAX_TRACKED_TOOL_CALLS)
      this.workerKnownToolResultCallIds.set(focused.workerThreadId, knownToolResultCallIds)
      if (
        resultUpdate !== undefined &&
        !requestsCall &&
        (toolMessage.worker_provider_identity ||
          (!currentAmbiguousReplay && !deferredAmbiguousReplay))
      ) {
        if (resultUpdate === "correction") {
          events.push(
            this.createCoordinatorWorkerStreamMessageEvent(focused.workerThreadId, toolMessage)
          )
        }
        return events
      }
      this.currentChunkMessageId = typeof kwargs.id === "string" ? kwargs.id : undefined
      const repeatsDeferredPendingCall =
        Boolean(
          deferredAmbiguousReplay?.toolMessages.some(
            (message) => message.tool_call_id === kwargs.tool_call_id
          )
        ) &&
        resultUpdate !== undefined
      const shouldDeferAmbiguousTool =
        (!callWasKnown && Boolean(currentAmbiguousReplay || deferredAmbiguousReplay)) ||
        repeatsDeferredPendingCall
      if (shouldDeferAmbiguousTool) {
        this.deferFocusedWorkerAmbiguousReplay(
          focused.workerThreadId,
          currentAmbiguousReplay,
          toolMessage
        )
      }
      const deferredToolMessages =
        callWasKnown && deferredAmbiguousReplay && !shouldDeferAmbiguousTool
          ? [...deferredAmbiguousReplay.toolMessages]
          : []
      const ambiguousReplayMessage = provesRepeatedToolExecution
        ? this.materializeFocusedWorkerAmbiguousReplay(focused.workerThreadId)
        : callWasKnown
          ? this.commitFocusedWorkerAmbiguousReplay(focused.workerThreadId)
          : undefined
      const provisionalMessage = provesRepeatedToolExecution
        ? this.createFocusedWorkerProvisionalMessage(focused.workerThreadId)
        : undefined
      for (const assistantMessage of [ambiguousReplayMessage, provisionalMessage]) {
        if (!assistantMessage) continue
        this.rememberFocusedWorkerReplayCandidate(
          focused.workerThreadId,
          assistantMessage.provider_source_id,
          assistantMessage
        )
        events.push(
          this.createCoordinatorWorkerStreamMessageEvent(
            focused.workerThreadId,
            assistantMessage
          )
        )
      }

      for (const deferredToolMessage of deferredToolMessages) {
        events.push(
          this.createCoordinatorWorkerStreamMessageEvent(
            focused.workerThreadId,
            deferredToolMessage
          )
        )
      }
      if (!shouldDeferAmbiguousTool) {
        events.push(
          this.createCoordinatorWorkerStreamMessageEvent(
            focused.workerThreadId,
            toolMessage
          )
        )
      }
      this.workerCurrentMessageIds.delete(focused.workerThreadId)
      this.workerCurrentProviderSourceIds.delete(focused.workerThreadId)
      this.workerInitialTurnAdoptionPending.delete(focused.workerThreadId)
      this.workerProvisionalMessageIds.delete(focused.workerThreadId)
      this.workerReplayPinnedMessageIds.delete(focused.workerThreadId)
      this.workerPendingPinnedReasoning.delete(focused.workerThreadId)
      this.workerAmbiguousReplayPins.delete(focused.workerThreadId)
      if (callWasKnown && !shouldDeferAmbiguousTool) {
        this.workerDeferredAmbiguousReplayPins.delete(focused.workerThreadId)
      }
      this.resetFocusedWorkerTurnToolState()
    }

    return events
  }

  private createCoordinatorWorkerStreamMessageEvent(
    workerThreadId: string,
    message: Message
  ): StreamEvent {
    return {
      event: "custom",
      data: {
        type: "coordinator_worker_stream_message",
        workerThreadId,
        workerMessage: message
      }
    }
  }

  private createCoordinatorAssistantSnapshotEvent(input: {
    id: string
    content?: string
    reasoning?: string
    toolCalls?: Array<{ id?: string; name?: string; args?: Record<string, unknown> }>
  }): StreamEvent {
    return {
      event: "custom",
      data: {
        type: "coordinator_ai_snapshot_message",
        assistantMessage: {
          id: input.id,
          type: "ai",
          ...(input.content !== undefined && { content: input.content }),
          ...(input.reasoning !== undefined && { reasoning: input.reasoning }),
          ...(input.toolCalls !== undefined && { tool_calls: input.toolCalls })
        }
      }
    }
  }

  private createWorkerLiveFallbackMessageId(workerThreadId: string): string {
    const next = (this.workerLiveMessageSequenceByThread.get(workerThreadId) ?? 0) + 1
    this.workerLiveMessageSequenceByThread.set(workerThreadId, next)
    return this.createFocusedWorkerTurnScopedMessageId(
      workerThreadId,
      `worker-live-${workerThreadId}-${next}`
    )
  }

  private createFocusedWorkerTurnScopedMessageId(workerThreadId: string, rawId: string): string {
    const workerTurn = this.workerCurrentTurnByThread.get(workerThreadId)
    if (typeof workerTurn !== "number" || !Number.isFinite(workerTurn)) {
      return rawId
    }

    return this.createFocusedWorkerMessageIdForTurn(workerThreadId, rawId, workerTurn)
  }

  private createFocusedWorkerMessageIdForTurn(
    workerThreadId: string,
    rawId: string,
    workerTurn: number
  ): string {
    const prefix = `worker-turn-${workerThreadId}-${workerTurn}::`
    return rawId.startsWith(prefix) ? rawId : `${prefix}${rawId}`
  }

  private resolveExplicitFocusedWorkerAssistant(
    workerThreadId: string,
    identity: { provider_source_id: string; provider_occurrence: number },
    observedMessageId: string | undefined
  ): FocusedWorkerResolvedProviderMessage {
    const { provider_source_id: providerSourceId, provider_occurrence: providerOccurrence } =
      identity
    const candidates = this.workerProviderReplayCandidates.get(workerThreadId)
    const sameOccurrence = (candidate: Message): boolean =>
      (getMessageProviderOccurrence(candidate) ?? 1) === providerOccurrence
    const sourceCandidates = candidates?.get(providerSourceId)
    const prior =
      sourceCandidates?.findLast(
        (candidate) => candidate.worker_provider_identity && sameOccurrence(candidate)
      ) ??
      (observedMessageId
        ? candidates
            ?.get(observedMessageId)
            ?.findLast(
              (candidate) =>
                candidate.id === observedMessageId &&
                !candidate.worker_provider_identity &&
                sameOccurrence(candidate)
            )
        : undefined)
    const id =
      prior?.id ??
      availableWorkerAssistantProviderId(providerSourceId, providerOccurrence, {
        has: (id) => {
          const state = useAppStore.getState()
          return (
            this.workerAssistantTextByMessageId.has(id) ||
            this.workerAssistantReasoningByMessageId.has(id) ||
            this.completedToolCallsByMessageId.has(id) ||
            (state.workerFocusMessagesThreadId === workerThreadId &&
              state.workerFocusMessages.some((message) => message.id === id))
          )
        }
      })
    if (prior && this.workerCurrentMessageIds.get(workerThreadId) !== id) {
      this.seedFocusedWorkerAssistantAccumulator(prior, true)
    }
    this.workerCurrentProviderSourceIds.set(workerThreadId, providerSourceId)
    const counts = this.workerProviderOccurrenceCounts.get(workerThreadId) ?? new Map()
    counts.set(providerSourceId, Math.max(counts.get(providerSourceId) ?? 0, providerOccurrence))
    this.workerProviderOccurrenceCounts.set(workerThreadId, counts)
    return { id, providerSourceId, providerOccurrence }
  }

  private resolveFocusedWorkerProviderMessageId(
    workerThreadId: string,
    providerSourceId: string,
    incoming: {
      content: string
      reasoning: string
      fromToolCallChunk: boolean
      toolCalls: FocusedWorkerReplayToolCall[]
    }
  ): FocusedWorkerResolvedProviderMessage {
    const currentMessageId = this.workerCurrentMessageIds.get(workerThreadId)
    if (
      currentMessageId &&
      !this.workerCurrentProviderSourceIds.has(workerThreadId) &&
      this.workerInitialTurnAdoptionPending.has(workerThreadId)
    ) {
      this.workerInitialTurnAdoptionPending.delete(workerThreadId)
      this.workerCurrentProviderSourceIds.set(workerThreadId, providerSourceId)
      const counts = this.workerProviderOccurrenceCounts.get(workerThreadId) ?? new Map()
      const occurrence = (counts.get(providerSourceId) ?? 0) + 1
      counts.set(providerSourceId, occurrence)
      this.workerProviderOccurrenceCounts.set(workerThreadId, counts)
      return {
        id: currentMessageId,
        providerSourceId,
        providerOccurrence: occurrence
      }
    }
    if (
      currentMessageId &&
      this.workerCurrentProviderSourceIds.get(workerThreadId) === providerSourceId
    ) {
      const replayPin = this.workerReplayPinnedMessageIds.get(workerThreadId)
      const pinnedCandidate = replayPin
        ? this.workerProviderReplayCandidates
            .get(workerThreadId)
            ?.get(providerSourceId)
            ?.find((candidate) => candidate.id === replayPin.id)
        : undefined
      const pendingPinnedReasoning = this.workerPendingPinnedReasoning.get(workerThreadId)
      const isReasoningOnly =
        Boolean(incoming.reasoning) && !incoming.content && incoming.toolCalls.length === 0
      if (
        pinnedCandidate &&
        isReasoningOnly &&
        !pinnedCandidate.reasoning &&
        pendingPinnedReasoning?.providerSourceId !== providerSourceId
      ) {
        this.workerPendingPinnedReasoning.set(workerThreadId, {
          providerSourceId,
          reasoning: incoming.reasoning
        })
        return {
          id: currentMessageId,
          providerSourceId,
          provisional: true,
          deferReasoning: true
        }
      }
      if (
        pinnedCandidate &&
        isReasoningOnly &&
        !pinnedCandidate.reasoning &&
        pendingPinnedReasoning?.providerSourceId === providerSourceId
      ) {
        this.workerPendingPinnedReasoning.set(workerThreadId, {
          providerSourceId,
          reasoning: this.mergeWorkerAssistantTextChunk(
            pendingPinnedReasoning.reasoning,
            incoming.reasoning
          )
        })
        return {
          id: currentMessageId,
          providerSourceId,
          provisional: true,
          deferReasoning: true
        }
      }
      if (
        pinnedCandidate &&
        pendingPinnedReasoning?.providerSourceId === providerSourceId &&
        !incoming.content &&
        !incoming.reasoning &&
        incoming.toolCalls.length === 0
      ) {
        return {
          id: currentMessageId,
          providerSourceId,
          provisional: true,
          deferReasoning: true
        }
      }
      if (
        !pinnedCandidate ||
        this.isFocusedWorkerPinnedContinuation(pinnedCandidate, incoming)
      ) {
        this.extendFocusedWorkerAmbiguousReplayPin(
          workerThreadId,
          providerSourceId,
          incoming
        )
        if (pendingPinnedReasoning?.providerSourceId === providerSourceId) {
          this.workerPendingPinnedReasoning.delete(workerThreadId)
          this.workerAssistantReasoningByMessageId.set(
            currentMessageId,
            this.mergeWorkerAssistantTextChunk(
              this.workerAssistantReasoningByMessageId.get(currentMessageId) ?? "",
              pendingPinnedReasoning.reasoning
            )
          )
        }
        const providerOccurrence =
          this.workerProviderOccurrenceCounts.get(workerThreadId)?.get(providerSourceId) ?? 1
        const renderProviderSourceId = getMessageProviderSourceId({
          id: currentMessageId,
          role: "assistant"
        })
        const isScopedVersionOfRenderSource = providerSourceId.endsWith(
          `::${renderProviderSourceId}`
        )
        const mustPersistProviderIdentity =
          providerOccurrence > 1 ||
          (renderProviderSourceId !== providerSourceId && !isScopedVersionOfRenderSource)
        return {
          id: currentMessageId,
          ...(mustPersistProviderIdentity && { providerSourceId, providerOccurrence }),
          ...(this.workerProvisionalMessageIds.get(workerThreadId)?.id === currentMessageId && {
            provisional: true
          }),
          ...(this.workerAmbiguousReplayPins.get(workerThreadId)?.candidateId ===
            currentMessageId && { provisional: true, ambiguous: true })
        }
      }
      const pendingReasoning =
        pendingPinnedReasoning?.providerSourceId === providerSourceId
          ? pendingPinnedReasoning.reasoning
          : undefined
      const ambiguousReplay = this.workerAmbiguousReplayPins.get(workerThreadId)
      this.workerPendingPinnedReasoning.delete(workerThreadId)
      this.resetWorkerCurrentAssistant(workerThreadId)
      this.resetFocusedWorkerTurnToolState()
      const allocated = this.allocateFocusedWorkerProviderMessageId(
        workerThreadId,
        providerSourceId,
        incoming,
        pendingReasoning
      )
      if (
        ambiguousReplay?.providerSourceId === providerSourceId &&
        incoming.fromToolCallChunk &&
        this.canMigrateFocusedWorkerAmbiguousReplay(ambiguousReplay, incoming)
      ) {
        this.seedFocusedWorkerAmbiguousReplayForMessage(allocated.id, ambiguousReplay)
      }
      return allocated
    }

    const replayCandidates =
      this.workerProviderReplayCandidates.get(workerThreadId)?.get(providerSourceId) ?? []
    const replayMatches = replayCandidates.filter((candidate) =>
      this.isFocusedWorkerProviderReplay(candidate, incoming)
    )
    if (replayMatches.length === 1) {
      const replayCandidate = replayMatches[0]
      this.workerCurrentMessageIds.set(workerThreadId, replayCandidate.id)
      this.workerCurrentProviderSourceIds.set(workerThreadId, providerSourceId)
      this.workerReplayPinnedMessageIds.set(workerThreadId, {
        id: replayCandidate.id,
        providerSourceId
      })
      this.workerAmbiguousReplayPins.set(workerThreadId, {
        providerSourceId,
        candidateId: replayCandidate.id,
        content: incoming.content,
        reasoning: incoming.reasoning,
        toolCalls: incoming.toolCalls
      })
      this.workerPendingPinnedReasoning.delete(workerThreadId)
      this.seedFocusedWorkerAssistantAccumulator(replayCandidate)
      return {
        id: replayCandidate.id,
        providerSourceId,
        provisional: true,
        ambiguous: true
      }
    }

    if (currentMessageId) {
      this.resetWorkerCurrentAssistant(workerThreadId)
      this.resetFocusedWorkerTurnToolState()
    }
    return this.allocateFocusedWorkerProviderMessageId(
      workerThreadId,
      providerSourceId,
      incoming
    )
  }

  private allocateFocusedWorkerProviderMessageId(
    workerThreadId: string,
    providerSourceId: string,
    incoming: { content: string; reasoning: string; toolCalls: FocusedWorkerReplayToolCall[] },
    pendingReasoning?: string,
    commitAsNew: boolean = false,
    distinctRenderId?: string
  ): FocusedWorkerResolvedProviderMessage {
    const replayCandidates =
      this.workerProviderReplayCandidates.get(workerThreadId)?.get(providerSourceId) ?? []
    const counts = this.workerProviderOccurrenceCounts.get(workerThreadId) ?? new Map()
    const occurrence = (counts.get(providerSourceId) ?? 0) + 1
    counts.set(providerSourceId, occurrence)
    this.workerProviderOccurrenceCounts.set(workerThreadId, counts)
    this.workerCurrentProviderSourceIds.set(workerThreadId, providerSourceId)
    this.workerReplayPinnedMessageIds.delete(workerThreadId)
    const id =
      distinctRenderId ??
      (occurrence > 1
        ? buildMessageSameRoleDuplicateId(providerSourceId, "assistant", occurrence)
        : providerSourceId)
    const provisional =
      !commitAsNew &&
      replayCandidates.some((candidate) =>
        this.isFocusedWorkerPotentialProviderReplay(candidate, incoming)
      )
    if (provisional) {
      this.workerProvisionalMessageIds.set(workerThreadId, { id, providerSourceId })
    }
    return {
      id,
      ...((distinctRenderId || occurrence > 1) && { providerSourceId }),
      ...(distinctRenderId && { providerOccurrence: occurrence }),
      ...(provisional && { provisional: true }),
      ...(pendingReasoning && { pendingReasoning })
    }
  }

  private isFocusedWorkerProviderReplay(
    candidate: Message,
    incoming: { content: string; toolCalls: FocusedWorkerReplayToolCall[] }
  ): boolean {
    if (incoming.toolCalls.length === 0) return false
    const candidateToolCalls = candidate.tool_calls ?? []
    if (candidateToolCalls.length !== incoming.toolCalls.length) return false
    for (const incomingToolCall of incoming.toolCalls) {
      const candidateToolCall = candidateToolCalls.find(
        (toolCall) => toolCall.id === incomingToolCall.id
      )
      if (!candidateToolCall) return false
      const candidateArgs = candidateToolCall.args ?? {}
      const incomingArgs = incomingToolCall.args
      if (incomingToolCall.requireArgsMatch && !incomingArgs) return false
      if (
        incomingArgs &&
        Object.keys(incomingArgs).length > 0 &&
        JSON.stringify(candidateArgs) !== JSON.stringify(incomingArgs)
      ) {
        return false
      }
    }
    if (!incoming.content || typeof candidate.content !== "string" || !candidate.content) return true
    return (
      incoming.content.startsWith(candidate.content) || candidate.content.startsWith(incoming.content)
    )
  }

  private isFocusedWorkerPinnedContinuation(
    candidate: Message,
    incoming: { content: string; reasoning: string; toolCalls: FocusedWorkerReplayToolCall[] }
  ): boolean {
    if (incoming.toolCalls.length > 0) {
      return this.isFocusedWorkerProviderReplay(candidate, incoming)
    }
    if (incoming.reasoning && candidate.reasoning) {
      const reasoningMatches =
        incoming.reasoning.startsWith(candidate.reasoning) ||
        candidate.reasoning.startsWith(incoming.reasoning)
      if (!reasoningMatches) return false
    }
    if (!incoming.content || typeof candidate.content !== "string" || !candidate.content) return true
    return (
      incoming.content.startsWith(candidate.content) || candidate.content.startsWith(incoming.content)
    )
  }

  private resolveCompletedFocusedWorkerProvisional(
    workerThreadId: string,
    messageId: string,
    providerSourceId: string | undefined,
    content: string,
    toolCalls: CompletedToolCall[]
  ): {
    id: string
    providerSourceId?: string
    provisional?: boolean
    ambiguous?: boolean
  } {
    const provisional = this.workerProvisionalMessageIds.get(workerThreadId)
    if (!providerSourceId || provisional?.id !== messageId) return { id: messageId }

    const incoming = {
      content,
      reasoning: this.workerAssistantReasoningByMessageId.get(messageId) ?? "",
      toolCalls: toolCalls.map((toolCall) => ({
        id: toolCall.id,
        args: toolCall.args,
        requireArgsMatch: true
      }))
    }
    const matches =
      this.workerProviderReplayCandidates
        .get(workerThreadId)
        ?.get(providerSourceId)
        ?.filter((candidate) => this.isFocusedWorkerProviderReplay(candidate, incoming)) ?? []
    if (matches.length !== 1) {
      const potentialMatches =
        this.workerProviderReplayCandidates
          .get(workerThreadId)
          ?.get(providerSourceId)
          ?.filter((candidate) =>
            this.isFocusedWorkerPotentialProviderReplay(candidate, incoming)
          ) ?? []
      if (potentialMatches.length > 0) {
        return { id: messageId, providerSourceId, provisional: true }
      }
      this.workerProvisionalMessageIds.delete(workerThreadId)
      return { id: messageId, providerSourceId }
    }

    this.workerProvisionalMessageIds.delete(workerThreadId)
    const replayCandidate = matches[0]
    const provisionalText = this.workerAssistantTextByMessageId.get(messageId) ?? ""
    const provisionalReasoning = this.workerAssistantReasoningByMessageId.get(messageId) ?? ""
    this.workerAmbiguousReplayPins.set(workerThreadId, {
      providerSourceId,
      candidateId: replayCandidate.id,
      content: provisionalText,
      reasoning: provisionalReasoning,
      toolCalls: toolCalls.map((toolCall) => ({
        id: toolCall.id,
        name: toolCall.name,
        args: toolCall.args,
        requireArgsMatch: true
      }))
    })
    this.workerAssistantTextByMessageId.delete(messageId)
    this.workerAssistantReasoningByMessageId.delete(messageId)
    this.seedFocusedWorkerAssistantAccumulator(replayCandidate)
    if (provisionalText) {
      this.workerAssistantTextByMessageId.set(
        replayCandidate.id,
        this.mergeWorkerAssistantTextChunk(
          this.workerAssistantTextByMessageId.get(replayCandidate.id) ?? "",
          provisionalText
        )
      )
    }
    if (provisionalReasoning) {
      this.workerAssistantReasoningByMessageId.set(
        replayCandidate.id,
        this.mergeWorkerAssistantTextChunk(
          this.workerAssistantReasoningByMessageId.get(replayCandidate.id) ?? "",
          provisionalReasoning
        )
      )
    }
    this.workerCurrentMessageIds.set(workerThreadId, replayCandidate.id)
    this.workerCurrentProviderSourceIds.set(workerThreadId, providerSourceId)
    this.workerReplayPinnedMessageIds.set(workerThreadId, {
      id: replayCandidate.id,
      providerSourceId
    })
    const counts = this.workerProviderOccurrenceCounts.get(workerThreadId)
    if (counts) {
      counts.set(providerSourceId, Math.max(1, (counts.get(providerSourceId) ?? 1) - 1))
    }
    return {
      id: replayCandidate.id,
      providerSourceId,
      provisional: true,
      ambiguous: true
    }
  }

  private isFocusedWorkerPotentialProviderReplay(
    candidate: Message,
    incoming: { content: string; toolCalls: FocusedWorkerReplayToolCall[] }
  ): boolean {
    if (incoming.toolCalls.length === 0) return false
    const candidateToolCalls = candidate.tool_calls ?? []
    if (candidateToolCalls.length < incoming.toolCalls.length) return false
    for (const incomingToolCall of incoming.toolCalls) {
      const candidateToolCall = candidateToolCalls.find(
        (toolCall) => toolCall.id === incomingToolCall.id
      )
      if (!candidateToolCall) return false
      if (
        incomingToolCall.args &&
        Object.keys(incomingToolCall.args).length > 0 &&
        stableStringifyToolValue(candidateToolCall.args ?? {}) !==
          stableStringifyToolValue(incomingToolCall.args)
      ) {
        return false
      }
    }
    if (!incoming.content || typeof candidate.content !== "string" || !candidate.content) return true
    return (
      incoming.content.startsWith(candidate.content) || candidate.content.startsWith(incoming.content)
    )
  }

  private createFocusedWorkerProvisionalMessage(workerThreadId: string): Message | undefined {
    const provisional = this.workerProvisionalMessageIds.get(workerThreadId)
    if (!provisional) return undefined
    this.workerProvisionalMessageIds.delete(workerThreadId)
    const content = this.workerAssistantTextByMessageId.get(provisional.id) ?? ""
    const reasoning = this.workerAssistantReasoningByMessageId.get(provisional.id) ?? ""
    const toolCalls = this.getCompletedToolCallsForMessage(provisional.id)
    if (!content && !reasoning && toolCalls.length === 0) return undefined
    return {
      id: provisional.id,
      role: "assistant",
      content,
      provider_source_id: provisional.providerSourceId,
      ...(reasoning && { reasoning }),
      ...(toolCalls.length && { tool_calls: toolCalls as Message["tool_calls"] }),
      created_at: new Date()
    }
  }

  private focusedWorkerReplayToolCalls(
    kwargs: SerializedMessageChunk["kwargs"]
  ): FocusedWorkerReplayToolCall[] {
    const calls: FocusedWorkerReplayToolCall[] = []
    if (Array.isArray(kwargs?.tool_calls)) {
      for (const toolCall of kwargs.tool_calls) {
        if (!toolCall || typeof toolCall !== "object" || typeof toolCall.id !== "string") continue
        calls.push({
          id: toolCall.id,
          name: toolCall.name,
          ...(toolCall.args && typeof toolCall.args === "object" && !Array.isArray(toolCall.args)
            ? { args: toolCall.args }
            : {}),
          requireArgsMatch: false
        })
      }
    }
    if (!Array.isArray(kwargs?.tool_call_chunks)) return calls

    for (const chunk of kwargs.tool_call_chunks) {
      if (!chunk?.id) continue
      let args: Record<string, unknown> | undefined
      if (chunk.args) {
        try {
          const parsed = JSON.parse(chunk.args)
          if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
            args = parsed as Record<string, unknown>
          }
        } catch {
          // A partial chunk cannot prove that this is a replay of a completed occurrence.
        }
      }
      const existingIndex = calls.findIndex((call) => call.id === chunk.id)
      const chunkCall: FocusedWorkerReplayToolCall = {
        id: chunk.id,
        name: chunk.name,
        ...(args ? { args } : {}),
        requireArgsMatch: true
      }
      if (existingIndex >= 0) {
        calls[existingIndex] = chunkCall
      } else {
        calls.push(chunkCall)
      }
    }
    return calls
  }

  private extendFocusedWorkerAmbiguousReplayPin(
    workerThreadId: string,
    providerSourceId: string,
    incoming: {
      content: string
      reasoning: string
      toolCalls: FocusedWorkerReplayToolCall[]
    }
  ): void {
    const ambiguous = this.workerAmbiguousReplayPins.get(workerThreadId)
    if (!ambiguous || ambiguous.providerSourceId !== providerSourceId) return
    const toolCalls = [...ambiguous.toolCalls]
    for (const incomingToolCall of incoming.toolCalls) {
      const existingIndex = toolCalls.findIndex((toolCall) => toolCall.id === incomingToolCall.id)
      if (existingIndex >= 0) {
        toolCalls[existingIndex] = { ...toolCalls[existingIndex], ...incomingToolCall }
      } else {
        toolCalls.push(incomingToolCall)
      }
    }
    this.workerAmbiguousReplayPins.set(workerThreadId, {
      ...ambiguous,
      content: this.mergeWorkerAssistantTextChunk(ambiguous.content, incoming.content),
      reasoning: this.mergeWorkerAssistantTextChunk(ambiguous.reasoning, incoming.reasoning),
      toolCalls
    })
  }

  private canMigrateFocusedWorkerAmbiguousReplay(
    ambiguous: FocusedWorkerAmbiguousReplay,
    incoming: {
      content: string
      reasoning: string
      toolCalls: FocusedWorkerReplayToolCall[]
    }
  ): boolean {
    if (ambiguous.toolCalls.length === 0 || incoming.toolCalls.length === 0) return false
    const incomingAddsCall = incoming.toolCalls.some(
      (incomingToolCall) =>
        !ambiguous.toolCalls.some(
          (ambiguousToolCall) => ambiguousToolCall.id === incomingToolCall.id
        )
    )
    if (!incomingAddsCall) return false
    if (!incoming.content && !incoming.reasoning) return true
    return ambiguous.toolCalls.every((ambiguousToolCall) =>
      incoming.toolCalls.some(
        (incomingToolCall) => incomingToolCall.id === ambiguousToolCall.id
      )
    )
  }

  private seedFocusedWorkerAmbiguousReplayForMessage(
    messageId: string,
    ambiguous: {
      content: string
      reasoning: string
      toolCalls: FocusedWorkerReplayToolCall[]
    }
  ): void {
    if (ambiguous.content) this.workerAssistantTextByMessageId.set(messageId, ambiguous.content)
    if (ambiguous.reasoning) {
      this.workerAssistantReasoningByMessageId.set(messageId, ambiguous.reasoning)
    }
    this.rememberCompletedToolCallsForMessage(
      messageId,
      ambiguous.toolCalls.map((toolCall) => ({
        id: toolCall.id,
        name: toolCall.name,
        args: toolCall.args
      }))
    )
  }

  private mergeFocusedWorkerAmbiguousReplays(
    first: FocusedWorkerAmbiguousReplay,
    second: FocusedWorkerAmbiguousReplay
  ): FocusedWorkerAmbiguousReplay {
    if (
      first.providerSourceId !== second.providerSourceId ||
      first.candidateId !== second.candidateId
    ) {
      return first
    }
    const toolCalls = [...first.toolCalls]
    for (const secondToolCall of second.toolCalls) {
      const existingIndex = toolCalls.findIndex(
        (toolCall) => toolCall.id === secondToolCall.id
      )
      if (existingIndex >= 0) {
        toolCalls[existingIndex] = { ...toolCalls[existingIndex], ...secondToolCall }
      } else {
        toolCalls.push(secondToolCall)
      }
    }
    return {
      ...first,
      content: this.mergeWorkerAssistantTextChunk(first.content, second.content),
      reasoning: this.mergeWorkerAssistantTextChunk(first.reasoning, second.reasoning),
      toolCalls
    }
  }

  private deferFocusedWorkerAmbiguousReplay(
    workerThreadId: string,
    currentAmbiguous: FocusedWorkerAmbiguousReplay | undefined,
    toolMessage: Message
  ): void {
    const deferred = this.workerDeferredAmbiguousReplayPins.get(workerThreadId)
    const ambiguous = deferred
      ? currentAmbiguous
        ? this.mergeFocusedWorkerAmbiguousReplays(deferred.ambiguous, currentAmbiguous)
        : deferred.ambiguous
      : currentAmbiguous
    if (!ambiguous) return
    const toolMessages = [...(deferred?.toolMessages ?? [])]
    const existingToolIndex = toolMessages.findIndex(
      (message) =>
        message.id === toolMessage.id &&
        message.tool_call_id === toolMessage.tool_call_id
    )
    if (existingToolIndex >= 0) toolMessages[existingToolIndex] = toolMessage
    else toolMessages.push(toolMessage)
    this.workerDeferredAmbiguousReplayPins.set(workerThreadId, {
      ambiguous,
      toolMessages
    })
  }

  private flushFocusedWorkerDeferredToolsBeforeAssistant(
    workerThreadId: string,
    providerSourceId: string | undefined,
    incoming: {
      content: string
      reasoning: string
      toolCalls: FocusedWorkerReplayToolCall[]
      allowSparseExactReplay: boolean
    }
  ): Message[] {
    const deferred = this.workerDeferredAmbiguousReplayPins.get(workerThreadId)
    if (!deferred) return []

    if (providerSourceId === deferred.ambiguous.providerSourceId) {
      const candidate = this.workerProviderReplayCandidates
        .get(workerThreadId)
        ?.get(providerSourceId)
        ?.find((message) => message.id === deferred.ambiguous.candidateId)
      if (candidate) {
        if (incoming.toolCalls.length > 0) {
          const candidateToolCalls = candidate.tool_calls ?? []
          const hasSameCompleteCallOrder =
            candidateToolCalls.length === incoming.toolCalls.length &&
            incoming.toolCalls.every((incomingToolCall, index) => {
              const candidateToolCall = candidateToolCalls[index]
              return (
                candidateToolCall?.id === incomingToolCall.id &&
                (!candidateToolCall.name ||
                  !incomingToolCall.name ||
                  candidateToolCall.name === incomingToolCall.name)
              )
            })
          if (
            hasSameCompleteCallOrder &&
            this.isFocusedWorkerProviderReplay(candidate, incoming)
          ) {
            return []
          }
        } else if (incoming.allowSparseExactReplay) {
          const isSparseExactReplay =
            (!incoming.content || incoming.content === candidate.content) &&
            (!incoming.reasoning || incoming.reasoning === (candidate.reasoning ?? ""))
          if (isSparseExactReplay) return []
        }
      }
    }

    return this.takeFocusedWorkerDeferredToolMessages(workerThreadId)
  }

  private takeFocusedWorkerDeferredToolMessages(workerThreadId: string): Message[] {
    const deferred = this.workerDeferredAmbiguousReplayPins.get(workerThreadId)
    if (!deferred) return []
    this.workerDeferredAmbiguousReplayPins.delete(workerThreadId)
    return deferred.toolMessages
  }

  private materializeFocusedWorkerAmbiguousReplay(
    workerThreadId: string
  ): Message | undefined {
    const currentAmbiguous = this.workerAmbiguousReplayPins.get(workerThreadId)
    const deferred = this.workerDeferredAmbiguousReplayPins.get(workerThreadId)
    const ambiguous = deferred
      ? currentAmbiguous
        ? this.mergeFocusedWorkerAmbiguousReplays(
            deferred.ambiguous,
            currentAmbiguous
          )
        : deferred.ambiguous
      : currentAmbiguous
    const replayPin = this.workerReplayPinnedMessageIds.get(workerThreadId)
    if (!ambiguous || (!deferred && replayPin?.id !== ambiguous.candidateId)) return undefined
    const pendingReasoning = this.workerPendingPinnedReasoning.get(workerThreadId)
    const materializedReasoning =
      pendingReasoning?.providerSourceId === ambiguous.providerSourceId
        ? this.mergeWorkerAssistantTextChunk(ambiguous.reasoning, pendingReasoning.reasoning)
        : ambiguous.reasoning
    const materializedAmbiguous = { ...ambiguous, reasoning: materializedReasoning }
    this.workerAmbiguousReplayPins.delete(workerThreadId)
    this.workerDeferredAmbiguousReplayPins.delete(workerThreadId)
    this.resetWorkerCurrentAssistant(workerThreadId)
    this.resetFocusedWorkerTurnToolState()
    const allocated = this.allocateFocusedWorkerProviderMessageId(
      workerThreadId,
      ambiguous.providerSourceId,
      {
        content: ambiguous.content,
        reasoning: materializedReasoning,
        toolCalls: ambiguous.toolCalls
      },
      undefined,
      true
    )
    this.seedFocusedWorkerAmbiguousReplayForMessage(allocated.id, materializedAmbiguous)
    const toolCalls = this.getCompletedToolCallsForMessage(allocated.id)
    return {
      id: allocated.id,
      role: "assistant",
      content: ambiguous.content,
      provider_source_id: ambiguous.providerSourceId,
      ...(materializedReasoning && { reasoning: materializedReasoning }),
      ...(toolCalls.length && { tool_calls: toolCalls as Message["tool_calls"] }),
      created_at: new Date()
    }
  }

  private commitFocusedWorkerAmbiguousReplay(workerThreadId: string): Message | undefined {
    const ambiguous = this.workerAmbiguousReplayPins.get(workerThreadId)
    const replayPin = this.workerReplayPinnedMessageIds.get(workerThreadId)
    if (!ambiguous || replayPin?.id !== ambiguous.candidateId) return undefined
    const candidate = this.workerProviderReplayCandidates
      .get(workerThreadId)
      ?.get(ambiguous.providerSourceId)
      ?.find((message) => message.id === ambiguous.candidateId)
    if (!candidate) return undefined

    const pendingReasoning = this.workerPendingPinnedReasoning.get(workerThreadId)
    const reasoning = this.mergeWorkerAssistantTextChunk(
      candidate.reasoning ?? "",
      pendingReasoning?.providerSourceId === ambiguous.providerSourceId
        ? this.mergeWorkerAssistantTextChunk(ambiguous.reasoning, pendingReasoning.reasoning)
        : ambiguous.reasoning
    )
    const content =
      typeof candidate.content === "string"
        ? this.mergeWorkerAssistantTextChunk(candidate.content, ambiguous.content)
        : ambiguous.content || candidate.content
    const toolCalls = [...(candidate.tool_calls ?? [])]
    for (const ambiguousToolCall of ambiguous.toolCalls) {
      const existingIndex = toolCalls.findIndex(
        (toolCall) => toolCall.id === ambiguousToolCall.id
      )
      const mergedToolCall = {
        ...(existingIndex >= 0 ? toolCalls[existingIndex] : {}),
        id: ambiguousToolCall.id,
        name:
          ambiguousToolCall.name ||
          (existingIndex >= 0 ? toolCalls[existingIndex].name : ""),
        args:
          ambiguousToolCall.args ||
          (existingIndex >= 0 ? toolCalls[existingIndex].args : {})
      }
      if (existingIndex >= 0) toolCalls[existingIndex] = mergedToolCall
      else toolCalls.push(mergedToolCall)
    }
    this.workerAmbiguousReplayPins.delete(workerThreadId)
    return {
      ...candidate,
      content,
      provider_source_id: ambiguous.providerSourceId,
      ...(reasoning && { reasoning }),
      ...(toolCalls.length && { tool_calls: toolCalls }),
      created_at: new Date()
    }
  }

  private createWorkerToolResult(
    id: string,
    content: string,
    kwargs: NonNullable<SerializedMessageChunk["kwargs"]>,
    providerTuple?: Pick<
      Message,
      "provider_source_id" | "provider_occurrence" | "worker_provider_identity"
    >
  ): Message {
    const status = agentToolStatus(kwargs.name, kwargs.status, kwargs.additional_kwargs)
    const isError = readWorkerToolResultError(
      kwargs.status,
      kwargs.is_error,
      kwargs.additional_kwargs?.is_error
    )
    return {
      id,
      role: "tool",
      content,
      ...providerTuple,
      tool_call_id: kwargs.tool_call_id,
      ...(kwargs.name && { name: kwargs.name }),
      ...(status && { status }),
      ...(isError !== undefined && { is_error: isError }),
      created_at: new Date()
    }
  }

  private focusedWorkerToolResultIdentity(message: Message): string {
    return JSON.stringify(
      message.worker_provider_identity
        ? ["provider", message.provider_source_id, message.provider_occurrence, message.tool_call_id]
        : ["wire", message.id, message.tool_call_id]
    )
  }

  private focusedWorkerToolResultSignature(message: Message): string {
    return JSON.stringify({
      name: message.name ?? "",
      content: message.content,
      status: message.status ?? "",
      isError: message.is_error
    })
  }

  private classifyWorkerToolResult(
    message: Message,
    signature: string,
    knownSignatures: ReadonlySet<string> | undefined
  ): "replay" | "correction" | undefined {
    if (!knownSignatures?.size) return undefined
    if (knownSignatures.has(signature)) return "replay"
    if (message.worker_provider_identity) return "correction"

    // A reused wire ID can also belong to a new tool cycle. Without a declared
    // occurrence, require compatible text to update the original result.
    const content = message.content
    if (typeof content !== "string") return undefined
    for (const previousSignature of knownSignatures) {
      const known = JSON.parse(previousSignature) as { name: string; content: unknown }
      if (known.name && message.name && known.name !== message.name) continue
      if (typeof known.content !== "string") continue
      if (content.startsWith(known.content) || known.content.startsWith(content)) return "correction"
    }
    return undefined
  }

  private workerAssistantRequestsCall(message: Message | undefined, callId: string): boolean {
    return message?.role === "assistant" && message.tool_calls?.some(({ id }) => id === callId) === true
  }

  private seedFocusedWorkerAssistantAccumulator(
    message: Message,
    preserveExistingSparseContent: boolean = false
  ): void {
    if (typeof message.content === "string") {
      const existingContent = this.workerAssistantTextByMessageId.get(message.id)
      const incomingIsStalePrefix = Boolean(
        preserveExistingSparseContent &&
        existingContent &&
        existingContent.startsWith(message.content) &&
        !message.content.startsWith(existingContent)
      )
      if (!incomingIsStalePrefix) {
        this.workerAssistantTextByMessageId.set(message.id, message.content)
      }
    }
    if (message.reasoning) {
      const existingReasoning = this.workerAssistantReasoningByMessageId.get(message.id)
      const incomingIsStalePrefix = Boolean(
        preserveExistingSparseContent &&
        existingReasoning &&
        existingReasoning.startsWith(message.reasoning) &&
        !message.reasoning.startsWith(existingReasoning)
      )
      if (!incomingIsStalePrefix) {
        this.workerAssistantReasoningByMessageId.set(message.id, message.reasoning)
      }
    }
  }

  private rememberFocusedWorkerReplayCandidate(
    workerThreadId: string,
    providerSourceId: string | undefined,
    message: Message
  ): void {
    if (!providerSourceId) return
    const bySource = this.workerProviderReplayCandidates.get(workerThreadId) ?? new Map()
    const candidates = bySource.get(providerSourceId) ?? []
    const existingIndex = candidates.findLastIndex((candidate) => candidate.id === message.id)
    if (existingIndex >= 0) {
      const existing = candidates[existingIndex]
      candidates[existingIndex] = {
        ...existing,
        ...message,
        worker_provider_wire_ids: mergeWorkerProviderWireIds(
          existing.worker_provider_wire_ids,
          message.worker_provider_wire_ids
        ),
        content: message.content || existing.content,
        reasoning: message.reasoning || existing.reasoning,
        tool_calls: message.worker_tool_calls_source
          ? mergeWorkerToolCallSnapshot(existing.tool_calls, message.tool_calls)
          : message.tool_calls?.length
            ? message.tool_calls
            : existing.tool_calls
      }
    } else {
      candidates.push(message)
    }
    bySource.set(providerSourceId, candidates)
    this.workerProviderReplayCandidates.set(workerThreadId, bySource)
    this.registerWorkerWireOwners(workerThreadId, message)
  }

  private currentFocusedWorkerAssistant(workerThreadId: string): Message | undefined {
    const sourceId = this.workerCurrentProviderSourceIds.get(workerThreadId)
    const id = this.workerCurrentMessageIds.get(workerThreadId)
    if (!sourceId || !id) return undefined
    return this.workerProviderReplayCandidates
      .get(workerThreadId)
      ?.get(sourceId)
      ?.findLast((message) => message.id === id)
  }

  private currentExplicitWorkerAssistant(workerThreadId: string): Message | undefined {
    const current = this.currentFocusedWorkerAssistant(workerThreadId)
    return current?.worker_provider_identity ? current : undefined
  }

  private registerWorkerWireOwners(workerThreadId: string, message: Message): void {
    if (!message.worker_provider_identity || !message.worker_provider_wire_ids?.length) return
    const owners =
      this.workerProviderWireOwners.get(workerThreadId) ?? new Map<string, string | null>()
    const identity = getMessageProviderOccurrenceIdentity(message)
    for (const wireId of message.worker_provider_wire_ids) {
      const previous = owners.get(wireId)
      owners.delete(wireId)
      owners.set(wireId, previous === undefined || previous === identity ? identity : null)
    }
    pruneMapToLimit(owners, MAX_TRACKED_EMITTED_MESSAGES)
    this.workerProviderWireOwners.set(workerThreadId, owners)
  }

  private syncFocusedWorkerProviderStateFromValues(
    workerThreadId: string,
    messages: readonly Message[],
    workerTurn: number | undefined
  ): void {
    const activeMessageId = this.workerCurrentMessageIds.get(workerThreadId)
    const prefix =
      workerTurn === undefined ? undefined : `worker-turn-${workerThreadId}-${workerTurn}::`
    const currentTurnMessages = prefix
      ? messages.filter((message) => message.id.startsWith(prefix) || message.id === activeMessageId)
      : messages
    const knownToolMessageSignatures =
      this.workerKnownToolMessageSignatures.get(workerThreadId) ?? new Map<string, Set<string>>()
    const knownToolResultCallIds =
      this.workerKnownToolResultCallIds.get(workerThreadId) ?? new Set<string>()
    for (const message of currentTurnMessages) {
      if (message.role !== "tool" || !message.tool_call_id) continue
      const identity = this.focusedWorkerToolResultIdentity(message)
      const signatures = knownToolMessageSignatures.get(identity) ?? new Set<string>()
      signatures.add(this.focusedWorkerToolResultSignature(message))
      pruneSetToLimit(signatures, MAX_TRACKED_TOOL_CALLS)
      knownToolMessageSignatures.set(identity, signatures)
      knownToolResultCallIds.add(message.tool_call_id)
    }
    pruneMapToLimit(knownToolMessageSignatures, MAX_TRACKED_MESSAGE_TOOL_CALLS)
    pruneSetToLimit(knownToolResultCallIds, MAX_TRACKED_TOOL_CALLS)
    this.workerKnownToolMessageSignatures.set(workerThreadId, knownToolMessageSignatures)
    this.workerKnownToolResultCallIds.set(workerThreadId, knownToolResultCallIds)

    if (typeof workerTurn !== "number" || !Number.isFinite(workerTurn)) {
      const counts = new Map<string, number>()
      const seenProviderEvidence = new Set<string>()
      const registerProviderOccurrence = (message: Message): void => {
        if (message.role !== "assistant") return
        const sourceId = getMessageProviderSourceId(message)
        if (isWorkerFallbackProviderSourceId(sourceId)) return
        const occurrence = getMessageProviderOccurrence(message)
        const evidenceKey = `${sourceId}\u0000${occurrence ?? message.id}`
        if (seenProviderEvidence.has(evidenceKey)) return
        seenProviderEvidence.add(evidenceKey)
        const effectiveOccurrence = occurrence ?? (counts.get(sourceId) ?? 0) + 1
        counts.set(sourceId, Math.max(counts.get(sourceId) ?? 0, effectiveOccurrence))
      }
      const workerFocusState = useAppStore.getState()
      if (workerFocusState.workerFocusMessagesThreadId === workerThreadId) {
        workerFocusState.workerFocusMessages.forEach(registerProviderOccurrence)
      }
      const replayCandidates = new Map<string, Message[]>()
      for (const message of messages) {
        if (message.role !== "assistant" || message.id.startsWith("worker-snapshot-")) continue
        const sourceId = getMessageProviderSourceId(message)
        registerProviderOccurrence(message)
        this.registerWorkerWireOwners(workerThreadId, message)
        const candidates = replayCandidates.get(sourceId) ?? []
        candidates.push(message)
        replayCandidates.set(sourceId, candidates)
      }
      if (counts.size > 0) this.workerProviderOccurrenceCounts.set(workerThreadId, counts)
      if (replayCandidates.size > 0) {
        this.workerProviderReplayCandidates.set(workerThreadId, replayCandidates)
      }
      const latestMessage = messages.at(-1)
      if (latestMessage?.role !== "assistant") {
        this.resetWorkerCurrentAssistant(workerThreadId)
        this.workerInitialTurnAdoptionPending.delete(workerThreadId)
        return
      }
      if (latestMessage.worker_tool_calls_source === "snapshot") {
        this.pruneFocusedWorkerToolCallState(latestMessage.id, latestMessage.tool_calls ?? [])
      }
      if (!latestMessage.id.startsWith("worker-snapshot-")) return
      this.workerCurrentMessageIds.set(workerThreadId, latestMessage.id)
      this.workerCurrentProviderSourceIds.delete(workerThreadId)
      this.workerInitialTurnAdoptionPending.add(workerThreadId)
      this.seedFocusedWorkerAssistantAccumulator(latestMessage)
      return
    }

    this.workerProvisionalMessageIds.delete(workerThreadId)
    this.workerReplayPinnedMessageIds.delete(workerThreadId)
    this.workerPendingPinnedReasoning.delete(workerThreadId)
    this.workerAmbiguousReplayPins.delete(workerThreadId)
    this.workerDeferredAmbiguousReplayPins.delete(workerThreadId)
    const counts = new Map<string, number>()
    const replayCandidates = new Map<string, Message[]>()
    for (const message of currentTurnMessages) {
      if (message.role !== "assistant") continue
      const sourceId = getMessageProviderSourceId(message)
      this.registerWorkerWireOwners(workerThreadId, message)
      const highestOccurrence = counts.get(sourceId) ?? 0
      counts.set(
        sourceId,
        Math.max(highestOccurrence, getMessageProviderOccurrence(message) ?? highestOccurrence + 1)
      )
      const candidates = replayCandidates.get(sourceId) ?? []
      candidates.push(message)
      replayCandidates.set(sourceId, candidates)
    }
    if (counts.size > 0) {
      this.workerProviderOccurrenceCounts.set(workerThreadId, counts)
    } else {
      this.workerProviderOccurrenceCounts.delete(workerThreadId)
    }
    if (replayCandidates.size > 0) {
      this.workerProviderReplayCandidates.set(workerThreadId, replayCandidates)
    } else {
      this.workerProviderReplayCandidates.delete(workerThreadId)
    }

    const latestMessage = currentTurnMessages.at(-1)
    if (latestMessage?.role !== "assistant") {
      this.resetWorkerCurrentAssistant(workerThreadId)
      this.resetFocusedWorkerTurnToolState()
      return
    }

    const previousMessageId = this.workerCurrentMessageIds.get(workerThreadId)
    if (previousMessageId && previousMessageId !== latestMessage.id) {
      this.workerAssistantTextByMessageId.delete(previousMessageId)
      this.workerAssistantReasoningByMessageId.delete(previousMessageId)
      this.resetFocusedWorkerTurnToolState()
    }
    if (latestMessage.worker_tool_calls_source === "snapshot") {
      this.pruneFocusedWorkerToolCallState(latestMessage.id, latestMessage.tool_calls ?? [])
    }
    this.workerCurrentMessageIds.set(workerThreadId, latestMessage.id)
    this.workerCurrentProviderSourceIds.set(
      workerThreadId,
      getMessageProviderSourceId(latestMessage)
    )
    this.seedFocusedWorkerAssistantAccumulator(
      latestMessage,
      previousMessageId === latestMessage.id
    )
  }

  private syncWorkerTurnBoundary(workerThreadId: string, workerTurn?: number): void {
    if (typeof workerTurn !== "number" || !Number.isFinite(workerTurn)) return
    const previousTurn = this.workerCurrentTurnByThread.get(workerThreadId)
    if (previousTurn === workerTurn) return
    if (typeof previousTurn === "number" && workerTurn < previousTurn) return
    this.workerCurrentTurnByThread.set(workerThreadId, workerTurn)
    if (previousTurn === undefined) {
      if (this.workerCurrentMessageIds.has(workerThreadId)) {
        this.workerInitialTurnAdoptionPending.add(workerThreadId)
      } else {
        this.workerInitialTurnAdoptionPending.delete(workerThreadId)
      }
      this.adoptInitialWorkerTurnScope(workerThreadId, workerTurn)
      return
    }
    this.workerInitialTurnAdoptionPending.delete(workerThreadId)
    this.resetWorkerCurrentAssistant(workerThreadId)
    this.workerProviderOccurrenceCounts.delete(workerThreadId)
    this.workerProviderReplayCandidates.delete(workerThreadId)
    this.workerProviderWireOwners.delete(workerThreadId)
    this.workerKnownToolMessageSignatures.delete(workerThreadId)
    this.workerKnownToolResultCallIds.delete(workerThreadId)
    this.resetFocusedWorkerTurnToolState()
  }

  private adoptInitialWorkerTurnScope(workerThreadId: string, workerTurn: number): void {
    const prefix = `worker-turn-${workerThreadId}-${workerTurn}::`
    const scopeProviderSourceId = (providerSourceId: string): string =>
      providerSourceId.startsWith(prefix) ? providerSourceId : `${prefix}${providerSourceId}`
    const currentProviderSourceId = this.workerCurrentProviderSourceIds.get(workerThreadId)
    if (currentProviderSourceId) {
      this.workerCurrentProviderSourceIds.set(
        workerThreadId,
        scopeProviderSourceId(currentProviderSourceId)
      )
    }

    const occurrenceCounts = this.workerProviderOccurrenceCounts.get(workerThreadId)
    if (occurrenceCounts) {
      this.workerProviderOccurrenceCounts.set(
        workerThreadId,
        new Map(
          Array.from(occurrenceCounts, ([providerSourceId, count]) => [
            scopeProviderSourceId(providerSourceId),
            count
          ])
        )
      )
    }
    const replayCandidates = this.workerProviderReplayCandidates.get(workerThreadId)
    if (replayCandidates) {
      this.workerProviderReplayCandidates.set(
        workerThreadId,
        new Map(
          Array.from(replayCandidates, ([providerSourceId, candidates]) => [
            scopeProviderSourceId(providerSourceId),
            candidates
          ])
        )
      )
    }

    const provisional = this.workerProvisionalMessageIds.get(workerThreadId)
    if (provisional) {
      this.workerProvisionalMessageIds.set(workerThreadId, {
        ...provisional,
        providerSourceId: scopeProviderSourceId(provisional.providerSourceId)
      })
    }
    const replayPin = this.workerReplayPinnedMessageIds.get(workerThreadId)
    if (replayPin) {
      this.workerReplayPinnedMessageIds.set(workerThreadId, {
        ...replayPin,
        providerSourceId: scopeProviderSourceId(replayPin.providerSourceId)
      })
    }
    const pendingReasoning = this.workerPendingPinnedReasoning.get(workerThreadId)
    if (pendingReasoning) {
      this.workerPendingPinnedReasoning.set(workerThreadId, {
        ...pendingReasoning,
        providerSourceId: scopeProviderSourceId(pendingReasoning.providerSourceId)
      })
    }
    const ambiguousReplay = this.workerAmbiguousReplayPins.get(workerThreadId)
    if (ambiguousReplay) {
      this.workerAmbiguousReplayPins.set(workerThreadId, {
        ...ambiguousReplay,
        providerSourceId: scopeProviderSourceId(ambiguousReplay.providerSourceId)
      })
    }
    const deferredReplay = this.workerDeferredAmbiguousReplayPins.get(workerThreadId)
    if (deferredReplay) {
      this.workerDeferredAmbiguousReplayPins.set(workerThreadId, {
        ...deferredReplay,
        ambiguous: {
          ...deferredReplay.ambiguous,
          providerSourceId: scopeProviderSourceId(
            deferredReplay.ambiguous.providerSourceId
          )
        }
      })
    }

    const knownToolMessageSignatures = this.workerKnownToolMessageSignatures.get(workerThreadId)
    if (knownToolMessageSignatures) {
      this.workerKnownToolMessageSignatures.set(
        workerThreadId,
        new Map(
          Array.from(knownToolMessageSignatures, ([identity, signatures]) => {
            const [kind, id, ...tuple] = JSON.parse(identity) as [string, string, ...unknown[]]
            return [JSON.stringify([kind, scopeProviderSourceId(id), ...tuple]), signatures]
          })
        )
      )
    }
  }

  private resetWorkerCurrentAssistant(workerThreadId: string): void {
    const messageId = this.workerCurrentMessageIds.get(workerThreadId)
    this.workerCurrentMessageIds.delete(workerThreadId)
    this.workerCurrentProviderSourceIds.delete(workerThreadId)
    this.workerProvisionalMessageIds.delete(workerThreadId)
    this.workerReplayPinnedMessageIds.delete(workerThreadId)
    this.workerPendingPinnedReasoning.delete(workerThreadId)
    this.workerAmbiguousReplayPins.delete(workerThreadId)
    if (messageId) {
      this.workerAssistantTextByMessageId.delete(messageId)
      this.workerAssistantReasoningByMessageId.delete(messageId)
    }
  }

  private pruneFocusedWorkerToolCallState(
    messageId: string,
    toolCalls: readonly { id?: string }[]
  ): void {
    const declaredIds = new Set(toolCalls.map((call) => call.id))
    const completedCalls = this.completedToolCallsByMessageId.get(messageId)
    if (completedCalls) {
      for (const id of completedCalls.keys()) {
        if (!declaredIds.has(id)) completedCalls.delete(id)
      }
    }
    if (this.currentChunkMessageId !== messageId) return

    for (const id of this.accumulatedToolCalls.keys()) {
      if (!declaredIds.has(id)) this.accumulatedToolCalls.delete(id)
    }
    for (const [key, id] of this.toolCallChunkIndexToId) {
      if (key.slice(0, key.lastIndexOf(":")) === messageId && !declaredIds.has(id)) {
        this.toolCallChunkIndexToId.delete(key)
      }
    }
  }

  private resetFocusedWorkerTurnToolState(): void {
    this.accumulatedToolCalls.clear()
    this.toolCallChunkIndexToId.clear()
    this.completedToolCallsByMessageId.clear()
  }

  private mergeWorkerAssistantTextChunk(existing: string, nextChunk: string): string {
    if (!existing) return nextChunk
    if (!nextChunk) return existing
    if (nextChunk === existing || nextChunk.startsWith(existing)) {
      // Some providers stream cumulative assistant snapshots instead of deltas.
      return nextChunk
    }
    if (existing.startsWith(nextChunk)) {
      // Ignore a shorter cumulative prefix replay after a fuller snapshot.
      return existing
    }
    if (existing.endsWith(nextChunk)) {
      // Guard against exact duplicate chunk replays.
      return existing
    }

    const maxOverlap = Math.min(existing.length, nextChunk.length) - 1
    for (let overlap = maxOverlap; overlap >= 2; overlap -= 1) {
      if (existing.slice(-overlap) === nextChunk.slice(0, overlap)) {
        return `${existing}${nextChunk.slice(overlap)}`
      }
    }

    return `${existing}${nextChunk}`
  }

  private mergeWorkerAssistantTextByWireMode(
    existing: string,
    incoming: string,
    wireMode?: StreamMessageWireMode
  ): string {
    if (wireMode === "delta") return `${existing}${incoming}`
    if (wireMode === "snapshot") return incoming
    return this.mergeWorkerAssistantTextChunk(existing, incoming)
  }

  private prepareMainAssistantChunkContent(
    messageId: string,
    incoming: string,
    wireMode?: StreamMessageWireMode
  ): string | undefined {
    if (!incoming) return undefined
    const existing = this.mainAssistantTextByMessageId.get(messageId) ?? ""
    if (wireMode === "delta") {
      this.mainAssistantTextByMessageId.set(messageId, `${existing}${incoming}`)
      pruneMapToLimit(this.mainAssistantTextByMessageId, MAX_TRACKED_EMITTED_MESSAGES)
      return incoming
    }
    const merged = this.mergeWorkerAssistantTextChunk(existing, incoming)
    if (merged === existing) return undefined
    this.mainAssistantTextByMessageId.set(messageId, merged)
    pruneMapToLimit(this.mainAssistantTextByMessageId, MAX_TRACKED_EMITTED_MESSAGES)
    return merged.slice(existing.length)
  }

  private prepareMainAssistantReasoning(
    messageId: string,
    incoming: string,
    wireMode?: StreamMessageWireMode
  ): string | undefined {
    if (!incoming && wireMode !== "snapshot") return undefined
    const existing = this.mainAssistantReasoningByMessageId.get(messageId) ?? ""
    const merged =
      wireMode === "delta"
        ? `${existing}${incoming}`
        : wireMode === "snapshot"
          ? incoming
          : this.mergeWorkerAssistantTextChunk(existing, incoming)
    if (merged === existing) return undefined
    this.mainAssistantReasoningByMessageId.set(messageId, merged)
    pruneMapToLimit(this.mainAssistantReasoningByMessageId, MAX_TRACKED_EMITTED_MESSAGES)
    return merged
  }

  private prepareMainAssistantSnapshotUpdate(
    messageId: string,
    snapshot: string,
    allowEmptyReplacement: boolean = false
  ): MainAssistantSnapshotUpdate {
    if (!snapshot && !allowEmptyReplacement) return { kind: "skip" }
    const existing = this.mainAssistantTextByMessageId.get(messageId) ?? ""
    if (!snapshot && !existing) return { kind: "skip" }
    if (!existing) {
      this.mainAssistantTextByMessageId.set(messageId, snapshot)
      pruneMapToLimit(this.mainAssistantTextByMessageId, MAX_TRACKED_EMITTED_MESSAGES)
      return { kind: "delta", content: snapshot }
    }
    if (snapshot === existing) return { kind: "skip" }
    if (snapshot.startsWith(existing)) {
      const suffix = snapshot.slice(existing.length)
      const replayTail = this.extractMainAssistantReplayTail(existing, suffix)
      if (replayTail !== undefined) {
        if (replayTail.length === 0) return { kind: "skip" }
        const nextText = `${existing}${replayTail}`
        this.mainAssistantTextByMessageId.set(messageId, nextText)
        pruneMapToLimit(this.mainAssistantTextByMessageId, MAX_TRACKED_EMITTED_MESSAGES)
        return { kind: "delta", content: replayTail }
      }
      this.mainAssistantTextByMessageId.set(messageId, snapshot)
      pruneMapToLimit(this.mainAssistantTextByMessageId, MAX_TRACKED_EMITTED_MESSAGES)
      return { kind: "delta", content: suffix }
    }

    // Values-mode AI messages are complete snapshots, not deltas. If the final
    // provider state rewrites, wraps, or shortens already-streamed text, replace
    // the live message rather than dropping the snapshot or appending it twice.
    this.mainAssistantTextByMessageId.set(messageId, snapshot)
    pruneMapToLimit(this.mainAssistantTextByMessageId, MAX_TRACKED_EMITTED_MESSAGES)
    return { kind: "replace", content: snapshot }
  }

  private canSafelyApplyMainAssistantSnapshot(
    messageId: string | undefined,
    snapshot: string
  ): boolean {
    if (!messageId || !snapshot) return false
    const existing = this.mainAssistantTextByMessageId.get(messageId)
    if (!existing) return false
    if (snapshot === existing) return true
    // Very short assistant prefixes such as "好的" are common across distinct
    // messages in the same turn. Only treat a growing values snapshot as the
    // same live message when the existing text is specific enough to anchor it.
    return existing.length >= 16 && snapshot.startsWith(existing)
  }

  private snapshotReplaysMainAssistantText(
    messageId: string | undefined,
    snapshot: string
  ): boolean {
    if (!messageId || !snapshot) return false
    const existing = this.mainAssistantTextByMessageId.get(messageId)
    return !!existing && (snapshot.includes(existing) || existing.includes(snapshot))
  }

  private extractMainAssistantReplayTail(existing: string, suffix: string): string | undefined {
    const trimmedStartLength = suffix.length - suffix.trimStart().length
    const replayStart = trimmedStartLength
    if (!suffix.startsWith(existing, replayStart)) return undefined
    return suffix.slice(replayStart + existing.length)
  }

  private createStableFallbackMessageId(input: {
    type: "ai" | "tool"
    content?: string
    toolCallId?: string
    toolName?: string
    toolCalls?: Array<{ id?: string; name?: string; args?: Record<string, unknown> }>
  }): string {
    return buildCurrentTurnMessageFallbackId(input)
  }

  private emittedMessageKey(
    id: string,
    role: Message["role"] | "ai" | "human"
  ): string {
    const normalizedRole = role === "ai" ? "assistant" : role === "human" ? "user" : role
    return `${normalizedRole}\u0000${id}`
  }

  private rememberEmittedMessage(
    id?: string,
    role: Message["role"] | "ai" | "human" = "assistant"
  ): void {
    if (!id) return
    this.emittedMessageIds.add(this.emittedMessageKey(id, role))
    pruneSetToLimit(this.emittedMessageIds, MAX_TRACKED_EMITTED_MESSAGES)
  }

  private hasEmittedMessage(
    id?: string,
    role: Message["role"] | "ai" | "human" = "assistant"
  ): boolean {
    return !!id && this.emittedMessageIds.has(this.emittedMessageKey(id, role))
  }

  private getSerializedMessageClassName(message: SerializedMessageChunk): string {
    const classId = Array.isArray(message.id) ? message.id : []
    return classId[classId.length - 1] || ""
  }

  private isSerializedHumanMessage(message: SerializedMessageChunk): boolean {
    const className = this.getSerializedMessageClassName(message)
    const type = message.kwargs?.type
    return className.includes("HumanMessage") || type === "human" || type === "user"
  }

  private isSerializedAIMessage(message: SerializedMessageChunk): boolean {
    const className = this.getSerializedMessageClassName(message)
    const type = message.kwargs?.type
    return (
      className.includes("AI") ||
      className.includes("AIMessageChunk") ||
      type === "ai" ||
      type === "assistant"
    )
  }

  private isSerializedToolMessage(message: SerializedMessageChunk): boolean {
    const className = this.getSerializedMessageClassName(message)
    const type = message.kwargs?.type
    return (className.includes("ToolMessage") || type === "tool") && !!message.kwargs?.tool_call_id
  }

  private resolveMainAssistantMessageIdAlias(messageId: string): string {
    let current = messageId
    const visited = new Set<string>()
    while (!visited.has(current)) {
      visited.add(current)
      const next = this.mainAssistantMessageIdAliases.get(current)
      if (!next || next === current) break
      current = next
    }
    return current
  }

  private moveMainAssistantMessageState(fromId: string, toId: string): void {
    if (fromId === toId) return
    const assistantText = this.mainAssistantTextByMessageId.get(fromId)
    if (assistantText !== undefined) {
      this.mainAssistantTextByMessageId.set(toId, assistantText)
      this.mainAssistantTextByMessageId.delete(fromId)
    }
    const assistantReasoning = this.mainAssistantReasoningByMessageId.get(fromId)
    if (assistantReasoning !== undefined) {
      this.mainAssistantReasoningByMessageId.set(toId, assistantReasoning)
      this.mainAssistantReasoningByMessageId.delete(fromId)
    }
    const completedToolCalls = this.completedToolCallsByMessageId.get(fromId)
    if (completedToolCalls) {
      const targetToolCalls = this.completedToolCallsByMessageId.get(toId)
      this.completedToolCallsByMessageId.set(
        toId,
        targetToolCalls
          ? new Map([...completedToolCalls.entries(), ...targetToolCalls.entries()])
          : completedToolCalls
      )
      this.completedToolCallsByMessageId.delete(fromId)
    }
    const observedToolCallIds = this.observedMainToolCallIdsByMessageId.get(fromId)
    if (observedToolCallIds) {
      const targetToolCallIds = this.observedMainToolCallIdsByMessageId.get(toId)
      this.observedMainToolCallIdsByMessageId.set(
        toId,
        targetToolCallIds
          ? new Set([...observedToolCallIds, ...targetToolCallIds])
          : observedToolCallIds
      )
      this.observedMainToolCallIdsByMessageId.delete(fromId)
    }
    for (const [chunkKey, toolCallId] of [...this.toolCallChunkIndexToId.entries()]) {
      if (!chunkKey.startsWith(`${fromId}:`)) continue
      this.toolCallChunkIndexToId.delete(chunkKey)
      this.toolCallChunkIndexToId.set(`${toId}:${chunkKey.slice(fromId.length + 1)}`, toolCallId)
    }
    if (this.inFlightMainMessageIds.delete(fromId)) this.inFlightMainMessageIds.add(toId)
    if (this.currentMessageId === fromId) this.currentMessageId = toId
    if (this.currentChunkMessageId === fromId) this.currentChunkMessageId = toId
  }

  private adoptMainAssistantMessageIdAlias(fromId: string, toId: string): void {
    const canonicalFromId = this.resolveMainAssistantMessageIdAlias(fromId)
    const canonicalToId = this.resolveMainAssistantMessageIdAlias(toId)
    if (canonicalFromId === canonicalToId) return

    for (const [observedId, targetId] of [...this.mainAssistantMessageIdAliases.entries()]) {
      if (this.resolveMainAssistantMessageIdAlias(targetId) === canonicalFromId) {
        this.mainAssistantMessageIdAliases.set(observedId, canonicalToId)
      }
    }
    this.mainAssistantMessageIdAliases.set(canonicalFromId, canonicalToId)
    pruneMapToLimit(this.mainAssistantMessageIdAliases, MAX_TRACKED_EMITTED_MESSAGES)
    // A task may already have been registered while its parent assistant still
    // used a renderer fallback ID. Carry that invocation mapping across provider
    // ID adoption before the values snapshot scans the same task call.
    const aliasedInvocationKeys = [
      ...(this.subagentInvocationKeysByParentMessageId.get(canonicalFromId) ?? [])
    ]
    for (const invocationKey of aliasedInvocationKeys) {
      const executionId = this.subagentExecutionIdByInvocation.get(invocationKey)
      if (!executionId) continue
      try {
        const [toolCallId] = JSON.parse(invocationKey) as [string, string]
        this.setSubagentInvocationMapping(
          JSON.stringify([toolCallId, canonicalToId]),
          executionId
        )
      } catch {
        // Invocation keys are created locally as JSON tuples. Ignore a corrupt
        // legacy entry rather than making main-message identity adoption fail.
      }
    }
    this.moveMainAssistantMessageState(canonicalFromId, canonicalToId)
    this.rememberEmittedMessage(canonicalToId)
  }

  private reconcileNormalValuesMessageIds(transformedMessages: TransformedValuesMessage[]): {
    messages: TransformedValuesMessage[]
    aliases: Array<{ fromId: string; toId: string }>
  } {
    const aliases: Array<{ fromId: string; toId: string }> = []
    const snapshotIndexes = this.resolveMainAssistantSnapshotIndexes(transformedMessages)

    const messages = transformedMessages.map((message, snapshotIndex) => {
      if (message.type !== "ai") return message

      const messageIndex = snapshotIndexes[snapshotIndex]
      if (messageIndex === undefined) return message
      const providerSourceId = message.provider_source_id?.trim()
      if (providerSourceId && message.provider_occurrence) {
        this.rememberMainAssistantProviderIdentity(messageIndex, {
          providerSourceId,
          providerOccurrence: message.provider_occurrence
        })
      }
      if (!this.streamedMainAssistantIndexes.has(messageIndex)) return message

      const currentId = this.mainAssistantMessageIdByIndex.get(messageIndex)
      const snapshotId = this.resolveMainAssistantMessageIdAlias(message.id)
      if (!currentId) {
        this.mainAssistantMessageIdByIndex.set(messageIndex, snapshotId)
        this.mainAssistantIndexByObservedId.set(message.id, messageIndex)
        pruneMapToLimit(this.mainAssistantMessageIdByIndex, MAX_TRACKED_EMITTED_MESSAGES)
        pruneMapToLimit(this.mainAssistantIndexByObservedId, MAX_TRACKED_EMITTED_MESSAGES)
        return snapshotId === message.id ? message : { ...message, id: snapshotId }
      }

      const canonicalCurrentId = this.resolveMainAssistantMessageIdAlias(currentId)
      if (canonicalCurrentId !== snapshotId) {
        const currentHasToolCalls =
          (this.observedMainToolCallIdsByMessageId.get(canonicalCurrentId)?.size ?? 0) > 0 ||
          (this.completedToolCallsByMessageId.get(canonicalCurrentId)?.size ?? 0) > 0
        const snapshotHasToolCalls =
          Array.isArray(message.tool_calls) && message.tool_calls.length > 0
        if (currentHasToolCalls && !snapshotHasToolCalls) {
          return message
        }
        this.adoptMainAssistantMessageIdAlias(canonicalCurrentId, snapshotId)
        aliases.push({ fromId: canonicalCurrentId, toId: snapshotId })
      }

      const canonicalId = this.resolveMainAssistantMessageIdAlias(snapshotId)
      this.mainAssistantMessageIdByIndex.set(messageIndex, canonicalId)
      this.mainAssistantIndexByObservedId.set(message.id, messageIndex)
      pruneMapToLimit(this.mainAssistantMessageIdByIndex, MAX_TRACKED_EMITTED_MESSAGES)
      pruneMapToLimit(this.mainAssistantIndexByObservedId, MAX_TRACKED_EMITTED_MESSAGES)
      return canonicalId === message.id ? message : { ...message, id: canonicalId }
    })

    return { messages, aliases }
  }

  private createCurrentTurnMessageEventsFromValues(
    messages: SerializedMessageChunk[],
    threadId: string,
    canonicalAssistants: TransformedValuesMessage[]
  ): StreamEvent[] {
    const events: StreamEvent[] = []
    let currentTurnStart = 0
    for (let index = messages.length - 1; index >= 0; index -= 1) {
      if (isSerializedSummarizationMessage(messages[index])) continue
      if (this.isSerializedHumanMessage(messages[index])) {
        currentTurnStart = index + 1
        break
      }
    }

    let latestCurrentTurnAiIndex = -1
    for (let index = currentTurnStart; index < messages.length; index += 1) {
      if (isSerializedSummarizationMessage(messages[index])) continue
      if (this.isSerializedAIMessage(messages[index])) latestCurrentTurnAiIndex = index
    }
    const reusableCurrentMessageId =
      this.currentMessageId && this.hasEmittedMessage(this.currentMessageId)
        ? this.currentMessageId
        : undefined
    const reusableCurrentMessageText = reusableCurrentMessageId
      ? (this.mainAssistantTextByMessageId.get(reusableCurrentMessageId) ?? "")
      : ""
    let currentMessageValuesIndex = -1
    if (reusableCurrentMessageId) {
      let candidateIndex = -1
      let sawToolAfterCandidate = false
      for (let index = currentTurnStart; index < messages.length; index += 1) {
        const message = messages[index]
        if (isSerializedSummarizationMessage(message)) continue
        if (candidateIndex >= 0 && this.isSerializedToolMessage(message)) {
          sawToolAfterCandidate = true
        }
        if (!this.isSerializedAIMessage(message)) continue
        const content = this.extractContent(message.kwargs?.content)
        if (content === reusableCurrentMessageText) {
          if (candidateIndex < 0) candidateIndex = index
          continue
        }
        if (reusableCurrentMessageText && content.startsWith(reusableCurrentMessageText)) {
          if (sawToolAfterCandidate) continue
          candidateIndex = index
          continue
        }
        if (this.canSafelyApplyMainAssistantSnapshot(reusableCurrentMessageId, content)) {
          if (sawToolAfterCandidate) continue
          candidateIndex = index
        }
      }
      currentMessageValuesIndex = candidateIndex
      if (currentMessageValuesIndex < 0 && latestCurrentTurnAiIndex >= 0) {
        const latestContent = this.extractContent(
          messages[latestCurrentTurnAiIndex]?.kwargs?.content
        )
        if (this.snapshotReplaysMainAssistantText(reusableCurrentMessageId, latestContent)) {
          currentMessageValuesIndex = latestCurrentTurnAiIndex
        }
      }
    }

    const fallbackIndexes: Record<"ai" | "tool" | "system" | "human", number> = {
      ai: 0,
      tool: 0,
      system: 0,
      human: 0
    }

    let sawToolAfterCurrentMessageCandidate = false
    for (let index = 0; index < messages.length; index += 1) {
      const message = messages[index]
      if (isSerializedSummarizationMessage(message)) continue
      const kwargs = message.kwargs || {}
      const className = this.getSerializedMessageClassName(message)
      const fallbackType = this.isSerializedToolMessage(message)
        ? "tool"
        : this.isSerializedHumanMessage(message)
          ? "human"
          : className.includes("System") || kwargs.type === "system"
            ? "system"
            : "ai"
      const fallbackIndex = fallbackIndexes[fallbackType]++
      if (index < currentTurnStart) continue
      if (
        currentMessageValuesIndex >= 0 &&
        index > currentMessageValuesIndex &&
        this.isSerializedToolMessage(message)
      ) {
        sawToolAfterCurrentMessageCandidate = true
      }

      if (this.isSerializedAIMessage(message)) {
        const content = this.extractContent(kwargs.content)
        const reasoning = extractVisibleReasoning(kwargs)
        const visibleToolCalls = this.hydrateToolCallsWithAccumulatedArgs(
          this.filterVisibleMainToolCalls(kwargs.tool_calls, true)
        )
        if (!content && !reasoning && visibleToolCalls.length === 0) continue
        if (
          reusableCurrentMessageText &&
          index !== currentMessageValuesIndex &&
          content === reusableCurrentMessageText &&
          !sawToolAfterCurrentMessageCandidate &&
          visibleToolCalls.length === 0
        ) {
          continue
        }

        const reusableCurrentMessageIdForIndex =
          index === currentMessageValuesIndex ? reusableCurrentMessageId : undefined
        const providerMessageId = typeof kwargs.id === "string" ? kwargs.id : undefined
        const shouldReuseCurrentMessageId = this.canSafelyApplyMainAssistantSnapshot(
          reusableCurrentMessageIdForIndex,
          content
        )
        let msgId =
          shouldReuseCurrentMessageId && reusableCurrentMessageIdForIndex
            ? reusableCurrentMessageIdForIndex
            : providerMessageId ||
              reusableCurrentMessageIdForIndex ||
              buildStableValuesMessageId({
                index: fallbackIndex,
                type: "ai",
                className,
                content,
                toolCalls: visibleToolCalls
              })
        if (
          providerMessageId &&
          reusableCurrentMessageIdForIndex &&
          msgId === providerMessageId &&
          content &&
          !this.canSafelyApplyMainAssistantSnapshot(providerMessageId, content) &&
          this.snapshotReplaysMainAssistantText(reusableCurrentMessageIdForIndex, content)
        ) {
          msgId = reusableCurrentMessageIdForIndex
        }
        // Explicit provider occurrences already identify the logical model cycle.
        // Do not route a replay back into another cycle that reused the raw ID.
        const canonicalAssistant = canonicalAssistants[fallbackIndex]
        if (canonicalAssistant?.provider_source_id && canonicalAssistant.provider_occurrence) {
          const canonicalIndex = this.mainAssistantIndexByProviderIdentity.get(
            this.mainAssistantProviderIdentityKey(
              canonicalAssistant.provider_source_id,
              canonicalAssistant.provider_occurrence
            )
          )
          msgId =
            (canonicalIndex !== undefined
              ? this.mainAssistantMessageIdByIndex.get(canonicalIndex)
              : undefined) ?? canonicalAssistant.id
        }
        const wasEmitted = this.hasEmittedMessage(msgId)
        const snapshotUpdate = this.prepareMainAssistantSnapshotUpdate(msgId, content)
        const reasoningUpdate = this.prepareMainAssistantReasoning(msgId, reasoning)
        if (
          snapshotUpdate.kind === "skip" &&
          reasoningUpdate === undefined &&
          visibleToolCalls.length === 0
        )
          continue
        this.rememberEmittedMessage(msgId)
        if (snapshotUpdate.kind === "replace" || (wasEmitted && visibleToolCalls.length > 0)) {
          events.push(
            this.createCoordinatorAssistantSnapshotEvent({
              id: msgId,
              content: this.mainAssistantTextByMessageId.get(msgId) ?? "",
              reasoning: reasoningUpdate,
              toolCalls: visibleToolCalls
            })
          )
        } else {
          events.push({
            event: "messages",
            data: [
              {
                id: msgId,
                type: "ai",
                content: snapshotUpdate.kind === "delta" ? snapshotUpdate.content : "",
                ...(reasoningUpdate !== undefined && { reasoning: reasoningUpdate }),
                ...(visibleToolCalls.length && { tool_calls: visibleToolCalls })
              },
              { langgraph_node: "agent" }
            ]
          })
          if (reasoningUpdate !== undefined) {
            events.push(
              this.createCoordinatorAssistantSnapshotEvent({
                id: msgId,
                reasoning: reasoningUpdate
              })
            )
          }
        }

        if (visibleToolCalls.length) {
          events.push(...this.processCompletedToolCalls(visibleToolCalls, threadId, msgId))
          for (const toolCall of visibleToolCalls) {
            if (!toolCall.id || !toolCall.name) continue
            const existing = this.completedToolCallsByName.get(toolCall.name) || []
            if (!existing.some((item) => item.id === toolCall.id)) {
              existing.push({ id: toolCall.id, name: toolCall.name, args: toolCall.args || {} })
              this.completedToolCallsByName.set(
                toolCall.name,
                keepRecentItems(existing, MAX_TRACKED_TOOL_CALLS_PER_NAME)
              )
              pruneMapToLimit(this.completedToolCallsByName, MAX_TRACKED_TOOL_CALL_NAMES)
            }
          }
        }
      }

      if (this.isSerializedToolMessage(message) && kwargs.tool_call_id) {
        if (this.quietCoordinatorToolCallIds.has(kwargs.tool_call_id)) continue
        if (this.isQuietCoordinatorToolName(kwargs.name)) {
          this.quietCoordinatorToolCallIds.add(kwargs.tool_call_id)
          continue
        }

        const content = this.extractContent(kwargs.content)
        const msgId =
          kwargs.id ||
          this.createStableFallbackMessageId({
            type: "tool",
            content,
            toolCallId: kwargs.tool_call_id,
            toolName: kwargs.name
          })
        if (this.hasEmittedMessage(msgId, "tool")) continue

        this.rememberEmittedMessage(msgId, "tool")
        events.push({
          event: "messages",
          data: [
            {
              id: msgId,
              type: "tool",
              content,
              tool_call_id: kwargs.tool_call_id,
              name: kwargs.name
            },
            { langgraph_node: "tools" }
          ]
        })
      }
    }

    return events
  }

  /**
   * Check if a checkpoint namespace indicates a nested subagent message.
   * Main-agent tool nodes can also contain "tools:", so callers must also
   * require an active task subagent before treating the event as internal.
   */
  private isSubagentNamespace(ns?: string): boolean {
    return !!ns && ns.includes("tools:")
  }

  private isCoordinatorWorkerNamespace(ns?: string): boolean {
    return !!ns && ns.includes("__worker__")
  }

  private hasRunningSubagent(): boolean {
    return this.runningSubagentIds.size > 0
  }

  /**
   * Resolve the parent task tool_call_id of the subagent that owns a given
   * checkpoint namespace. Three tiers:
   *   (a) ns contains the toolCallId literally (legacy/direct format);
   *   (b) sole running subagent — unambiguous;
   *   (c) extract stable LangGraph task UUID from ns ("tools:{uuid}|...") and map
   *       it to the earliest unattributed running subagent by spawn order; cached
   *       for all subsequent chunks sharing the same task UUID.
   */
  private resolveSubagentToolCallId(ns?: string, toolCallId?: string): string | undefined {
    const taskUuid = ns ? extractTaskUuid(ns) : undefined
    const cached = taskUuid ? this.taskUuidToSubagentToolCallId.get(taskUuid) : undefined
    // A checkpoint task UUID identifies one concrete invocation and remains
    // correct after both parent and inner provider tool IDs are reused.
    if (cached) {
      const cachedRawToolCallId = this.activeSubagents.get(cached)?.toolCallId
      // Some providers reuse a checkpoint UUID across concurrently distinct raw
      // task calls. In that case the explicit raw owner metadata is stronger.
      // When the raw task ID itself was reused, keep the UUID pin: the metadata
      // can only name the raw ID and would otherwise redirect a late old chunk.
      if (
        this.currentSubagentOwnerHint &&
        this.currentSubagentRawOwnerHint &&
        cachedRawToolCallId &&
        cachedRawToolCallId !== this.currentSubagentRawOwnerHint
      ) {
        this.taskUuidToSubagentToolCallId.set(taskUuid!, this.currentSubagentOwnerHint)
        return this.currentSubagentOwnerHint
      }
      return cached
    }

    const knownOwners = toolCallId ? this.subagentToolOwnerIds.get(toolCallId) : undefined
    if (knownOwners?.size === 1) {
      const owner = knownOwners.values().next().value as string
      if (taskUuid) this.taskUuidToSubagentToolCallId.set(taskUuid, owner)
      return owner
    }
    if (knownOwners?.size && this.currentSubagentOwnerHint) {
      if (knownOwners.has(this.currentSubagentOwnerHint)) {
        // Once the same raw inner ID belongs to multiple executions, an unseen
        // checkpoint UUID is ambiguous. Do not corrupt either transcript by
        // guessing from a raw parent hint that may itself have been reused.
        if (knownOwners.size > 1 && taskUuid) return undefined
        if (taskUuid) {
          this.taskUuidToSubagentToolCallId.set(taskUuid, this.currentSubagentOwnerHint)
        }
        return this.currentSubagentOwnerHint
      }
    }
    // The backend hint is deterministic for the first chunk. Pin its checkpoint
    // UUID before returning so late chunks keep their original execution even
    // after the same raw parent task ID starts another invocation.
    if (this.currentSubagentOwnerHint) {
      if (taskUuid) {
        this.taskUuidToSubagentToolCallId.set(taskUuid, this.currentSubagentOwnerHint)
      }
      return this.currentSubagentOwnerHint
    }
    if (this.runningSubagentIds.size === 0) return undefined
    if (ns) {
      // tier (a): ns embeds the toolCallId literally (e.g. "agent:tools:call_abc")
      for (const executionId of this.runningSubagentIds) {
        const subagent = this.activeSubagents.get(executionId)
        if (subagent?.toolCallId && ns.includes(subagent.toolCallId)) return executionId
      }
    }
    // tier (b): sole running subagent — unambiguous
    if (this.runningSubagentIds.size === 1) {
      return this.runningSubagentIds.values().next().value as string
    }
    // tier (c): map stable LangGraph task UUID to earliest unattributed subagent
    if (ns) {
      if (taskUuid) {
        const attributed = new Set(this.taskUuidToSubagentToolCallId.values())
        const unattributed = Array.from(this.runningSubagentIds)
          .flatMap((executionId) => {
            const subagent = this.activeSubagents.get(executionId)
            return subagent && !attributed.has(executionId) ? [subagent] : []
          })
          .sort((a, b) => (a.spawnIndex ?? 0) - (b.spawnIndex ?? 0))
        if (unattributed.length > 0 && unattributed[0].id) {
          this.taskUuidToSubagentToolCallId.set(taskUuid, unattributed[0].id)
          return unattributed[0].id
        }
      }
    }
    return undefined
  }

  private isQuietCoordinatorToolName(toolName?: string): boolean {
    return !!toolName && QUIET_COORDINATOR_TOOL_NAMES.has(toolName)
  }

  private filterVisibleMainToolCalls(
    toolCalls?: Array<{ id?: string; name?: string; args?: Record<string, unknown> }>,
    quietCoordinatorTools = false
  ): Array<{ id?: string; name?: string; args?: Record<string, unknown> }> {
    if (!toolCalls?.length) return []
    if (!quietCoordinatorTools) return toolCalls
    return toolCalls.filter((toolCall) => {
      if (this.isQuietCoordinatorToolName(toolCall.name)) {
        if (toolCall.id) this.quietCoordinatorToolCallIds.add(toolCall.id)
        return false
      }
      if (toolCall.id && this.quietCoordinatorToolCallIds.has(toolCall.id)) {
        return false
      }
      return true
    })
  }

  private filterVisibleMainToolCallChunks(
    chunks?: Array<{ id?: string; name?: string; args?: string }>,
    quietCoordinatorTools = false
  ): Array<{ id?: string; name?: string; args?: string }> {
    if (!chunks?.length) return []
    if (!quietCoordinatorTools) return chunks
    return chunks.filter((chunk) => {
      if (this.isQuietCoordinatorToolName(chunk.name)) {
        if (chunk.id) this.quietCoordinatorToolCallIds.add(chunk.id)
        return false
      }
      if (chunk.id && this.quietCoordinatorToolCallIds.has(chunk.id)) {
        return false
      }
      return true
    })
  }

  private processSubagentToolCalls(
    ownerExecutionId: string | undefined,
    ...toolCallGroups: Array<Array<{ id?: string; name?: string }> | undefined>
  ): StreamEvent[] {
    let changed = false

    for (const toolCalls of toolCallGroups) {
      if (!toolCalls?.length) continue

      for (const toolCall of toolCalls) {
        if (!toolCall.id) continue
        const scopedToolCallId = this.buildSubagentInnerToolKey(
          ownerExecutionId,
          toolCall.id
        )
        if (this.subagentToolCallIds.has(scopedToolCallId)) continue

        this.subagentToolCallIds.add(scopedToolCallId)
        changed = true
      }
    }

    if (!changed) return []

    this.subagentToolCallCount = this.subagentToolCallIds.size
    return [this.createSubagentToolCountEvent()]
  }

  private createSubagentAssistantLogEvents(
    checkpointNs?: string,
    ...toolCallGroups: Array<Array<{ id?: string; name?: string; args?: unknown }> | undefined>
  ): StreamEvent[] {
    const events: StreamEvent[] = []
    const subagentToolCallId = this.resolveSubagentToolCallId(checkpointNs)

    for (const toolCalls of toolCallGroups) {
      if (!toolCalls?.length) continue

      for (const toolCall of toolCalls) {
        if (!toolCall.id) continue

        events.push(
          this.createSubagentLogEntryEvent({
            kind: "tool_call",
            title: `调用工具：${
              toolCall.name
                ? getToolLabel(toolCall.name, {
                    args:
                      toolCall.args &&
                      typeof toolCall.args === "object" &&
                      !Array.isArray(toolCall.args)
                        ? (toolCall.args as Record<string, unknown>)
                        : undefined,
                    showToolName: false
                  })
                : "未知工具"
            }`,
            content: this.formatSubagentToolArgs(toolCall.args),
            status: "waiting",
            checkpointNs,
            toolCallId: toolCall.id,
            toolName: toolCall.name,
            subagentToolCallId
          })
        )
      }
    }

    return events
  }

  private formatSubagentToolArgs(args: unknown): string {
    if (args === undefined || args === null || args === "") return ""
    if (typeof args === "string") {
      return this.truncateSubagentLogContent(args)
    }

    try {
      return this.truncateSubagentLogContent(JSON.stringify(args, null, 2))
    } catch {
      return this.truncateSubagentLogContent(String(args))
    }
  }

  private truncateSubagentLogContent(content: string): string {
    const trimmed = content.trim()
    if (!trimmed) return ""

    const maxChars = 1200
    if (trimmed.length <= maxChars) return trimmed
    return `${trimmed.slice(0, maxChars)}\n...`
  }

  /**
   * Register a subagent from a task tool call.
   */
  private resolveLiveSubagentInvocationScope(
    toolCallId: string,
    parentMessageId: string
  ): { key: string; invocationScope: string } {
    const parentTaskKey = JSON.stringify([parentMessageId, toolCallId])
    const previous = this.liveSubagentInvocationByParentTask.get(parentTaskKey)
    const previousSubagent = previous?.executionId
      ? this.activeSubagents.get(previous.executionId)
      : undefined
    const startsNewOccurrence =
      !previous ||
      (previousSubagent !== undefined &&
        previousSubagent.status !== "pending" &&
        previousSubagent.status !== "running")
    if (startsNewOccurrence) {
      const occurrence = (previous?.occurrence ?? 0) + 1
      const invocationScope = buildSubagentTaskInvocationIdentity({
        parentMessageId: `live:${this.subagentStreamGeneration}:${parentMessageId}`,
        parentOccurrence: occurrence,
        parentContent: null,
        parentToolCalls: [],
        taskToolCallId: toolCallId,
        taskToolCallIndex: 0,
        taskArgs: null
      })
      this.liveSubagentInvocationByParentTask.set(parentTaskKey, {
        occurrence,
        invocationScope
      })
      pruneMapToLimit(
        this.liveSubagentInvocationByParentTask,
        MAX_TRACKED_SUBAGENT_EXECUTIONS
      )
    }
    const current = this.liveSubagentInvocationByParentTask.get(parentTaskKey)!
    return {
      key: JSON.stringify([toolCallId, current.invocationScope]),
      invocationScope: current.invocationScope
    }
  }

  private invocationParentMessageId(invocationKey: string): string | undefined {
    try {
      const parsed = JSON.parse(invocationKey) as unknown
      if (!Array.isArray(parsed) || typeof parsed[1] !== "string") return undefined
      // Persisted task-v1 identities are content hashes, not renderer message
      // aliases. Only legacy/direct parent IDs participate in alias adoption.
      return parsed[1].startsWith("task-v1-") ? undefined : parsed[1]
    } catch {
      return undefined
    }
  }

  private decrementSubagentInvocationMapping(executionId: string): void {
    const count = this.subagentInvocationMappingCountsByExecutionId.get(executionId) ?? 0
    if (count <= 1) {
      this.subagentInvocationMappingCountsByExecutionId.delete(executionId)
      this.currentMappedSubagentExecutionIds.delete(executionId)
      return
    }
    this.subagentInvocationMappingCountsByExecutionId.set(executionId, count - 1)
  }

  private deleteSubagentInvocationMapping(invocationKey: string): void {
    const executionId = this.subagentExecutionIdByInvocation.get(invocationKey)
    if (!executionId) return
    this.subagentExecutionIdByInvocation.delete(invocationKey)
    this.decrementSubagentInvocationMapping(executionId)
    const parentMessageId = this.invocationParentMessageId(invocationKey)
    if (!parentMessageId) return
    const keys = this.subagentInvocationKeysByParentMessageId.get(parentMessageId)
    if (!keys) return
    keys.delete(invocationKey)
    if (keys.size === 0) this.subagentInvocationKeysByParentMessageId.delete(parentMessageId)
  }

  private setSubagentInvocationMapping(invocationKey: string, executionId: string): boolean {
    const previousExecutionId = this.subagentExecutionIdByInvocation.get(invocationKey)
    if (previousExecutionId === executionId) return false
    if (previousExecutionId) this.decrementSubagentInvocationMapping(previousExecutionId)

    this.subagentExecutionIdByInvocation.set(invocationKey, executionId)
    const nextCount =
      (this.subagentInvocationMappingCountsByExecutionId.get(executionId) ?? 0) + 1
    this.subagentInvocationMappingCountsByExecutionId.set(executionId, nextCount)
    this.currentMappedSubagentExecutionIds.add(executionId)
    const parentMessageId = this.invocationParentMessageId(invocationKey)
    if (parentMessageId) {
      const keys = this.subagentInvocationKeysByParentMessageId.get(parentMessageId) ?? new Set()
      keys.add(invocationKey)
      this.subagentInvocationKeysByParentMessageId.set(parentMessageId, keys)
    }

    while (this.subagentExecutionIdByInvocation.size > MAX_TRACKED_SUBAGENT_EXECUTIONS) {
      const oldest = this.subagentExecutionIdByInvocation.keys().next()
      if (oldest.done) break
      this.deleteSubagentInvocationMapping(oldest.value)
    }
    return true
  }

  private shouldRetainSubagentExecutionIndex(executionId: string): boolean {
    if (this.seededSubagentExecutionIds.has(executionId)) return true
    if (this.runningSubagentIds.has(executionId)) return true
    const streamGeneration = this.subagentExecutionStreamGenerationById.get(executionId)
    if (
      this.subagentStreamGeneration > 0 &&
      streamGeneration !== undefined &&
      streamGeneration >= this.subagentStreamGeneration - 1
    ) {
      return true
    }
    const valuesGeneration = this.subagentExecutionValuesGenerationById.get(executionId)
    return (
      this.subagentValuesGeneration > 0 &&
      valuesGeneration !== undefined &&
      valuesGeneration >= this.subagentValuesGeneration - 1
    )
  }

  private pruneSubagentExecutionIndexes(): void {
    for (const [invocationKey, executionId] of this.subagentExecutionIdByInvocation) {
      if (!this.shouldRetainSubagentExecutionIndex(executionId)) {
        this.deleteSubagentInvocationMapping(invocationKey)
      }
    }
    for (const [identity, executionId] of this.subagentTaskResultExecutionIdByIdentity) {
      if (!this.shouldRetainSubagentExecutionIndex(executionId)) {
        this.subagentTaskResultExecutionIdByIdentity.delete(identity)
      }
    }
    for (const [toolCallId, executionIds] of this.subagentExecutionIdsByToolCallId) {
      const retained = executionIds.filter((executionId) =>
        this.shouldRetainSubagentExecutionIndex(executionId)
      )
      if (retained.length > 0) {
        this.subagentExecutionIdsByToolCallId.set(
          toolCallId,
          keepRecentItems(retained, MAX_TRACKED_SUBAGENT_EXECUTIONS_PER_TOOL_CALL)
        )
      } else {
        this.subagentExecutionIdsByToolCallId.delete(toolCallId)
      }
    }
    for (const [toolCallId, executionId] of this.currentSubagentByToolCallId) {
      if (typeof executionId === "string" && !this.shouldRetainSubagentExecutionIndex(executionId)) {
        this.currentSubagentByToolCallId.delete(toolCallId)
      }
    }
    for (const executionId of this.subagentPromptInvocationIdentityByExecutionId.keys()) {
      if (!this.shouldRetainSubagentExecutionIndex(executionId)) {
        this.subagentPromptInvocationIdentityByExecutionId.delete(executionId)
      }
    }
    for (const executionId of this.subagentExecutionStreamGenerationById.keys()) {
      if (!this.shouldRetainSubagentExecutionIndex(executionId)) {
        this.subagentExecutionStreamGenerationById.delete(executionId)
      }
    }
    for (const executionId of this.subagentExecutionValuesGenerationById.keys()) {
      if (!this.shouldRetainSubagentExecutionIndex(executionId)) {
        this.subagentExecutionValuesGenerationById.delete(executionId)
      }
    }

    pruneMapToLimit(this.subagentExecutionIdsByToolCallId, MAX_TRACKED_SUBAGENT_EXECUTIONS)
    pruneMapToLimit(
      this.subagentTaskResultExecutionIdByIdentity,
      MAX_TRACKED_SUBAGENT_EXECUTIONS
    )
    pruneMapToLimit(
      this.subagentPromptInvocationIdentityByExecutionId,
      MAX_TRACKED_SUBAGENT_EXECUTIONS
    )
  }

  private registerSubagent(
    toolCallId: string,
    args: Record<string, unknown>,
    invocationScope: string,
    preferSeededLegacyExecution: boolean = false,
    persistedInvocationScope?: string,
    observedLiveFromSnapshot: boolean = false
  ): { executionId: string; created: boolean; updated: boolean } {
    const canonicalInvocationScope = persistedInvocationScope ?? invocationScope
    const liveInvocation = preferSeededLegacyExecution
      ? undefined
      : this.resolveLiveSubagentInvocationScope(toolCallId, invocationScope)
    const effectiveInvocationScope = liveInvocation?.invocationScope ?? canonicalInvocationScope
    const invocationKey =
      liveInvocation?.key ?? JSON.stringify([toolCallId, canonicalInvocationScope])
    const invocationMap = preferSeededLegacyExecution
      ? this.subagentExecutionIdByInvocation
      : this.liveSubagentExecutionIdByInvocation
    let executionId = invocationMap.get(invocationKey)
    if (!executionId) {
      const executions = this.subagentExecutionIdsByToolCallId.get(toolCallId) ?? []
      const deterministicExecutionId = this.buildSubagentExecutionId(
        toolCallId,
        effectiveInvocationScope
      )
      const seededExecutionIds =
        this.seededSubagentExecutionIdsByToolCallId.get(toolCallId) ?? []
      const persistedInvocationIdentity = preferSeededLegacyExecution
        ? JSON.stringify([toolCallId, canonicalInvocationScope])
        : undefined
      const matchingPersistedExecutionIds = persistedInvocationIdentity
        ? seededExecutionIds.filter(
            (candidate) =>
              !this.claimedSeededSubagentExecutionIds.has(candidate) &&
              this.subagentPromptInvocationIdentityByExecutionId.get(candidate) ===
                persistedInvocationIdentity
          )
        : []
      const matchingPersistedExecutionId =
        matchingPersistedExecutionIds.length === 1
          ? matchingPersistedExecutionIds[0]
          : undefined
      const matchingSeededExecutionId =
        preferSeededLegacyExecution && seededExecutionIds.includes(deterministicExecutionId)
        ? deterministicExecutionId
        : undefined
      const prompt =
        (typeof args.prompt === "string" && args.prompt.trim() && args.prompt) ||
        (typeof args.description === "string" && args.description.trim() && args.description) ||
        ""
      const promptFingerprint = prompt
        ? this.fingerprintSubagentTranscriptContent(prompt)
        : undefined
      const matchingLegacyExecutionIds = preferSeededLegacyExecution
        ? seededExecutionIds.filter(
            (candidate) =>
              (candidate === toolCallId || /::execution-\d+$/.test(candidate)) &&
              !this.claimedSeededSubagentExecutionIds.has(candidate) &&
              !this.subagentPromptInvocationIdentityByExecutionId.has(candidate) &&
              !!promptFingerprint &&
              this.seededSubagentPromptFingerprintByExecutionId.get(candidate) ===
                promptFingerprint
          )
        : []
      // Snapshot history can be pruned, so positional matching is unsafe. Only
      // migrate a legacy bucket when its task prompt uniquely identifies it.
      const unclaimedLegacyExecutionId =
        matchingLegacyExecutionIds.length === 1 ? matchingLegacyExecutionIds[0] : undefined
      executionId =
        matchingPersistedExecutionId ??
        matchingSeededExecutionId ??
        unclaimedLegacyExecutionId ??
        (executions.length === 0 && seededExecutionIds.length === 0
          ? toolCallId
          : deterministicExecutionId)
      if (seededExecutionIds.includes(executionId)) {
        this.claimedSeededSubagentExecutionIds.add(executionId)
      }
      if (!executions.includes(executionId)) executions.push(executionId)
      this.subagentExecutionIdsByToolCallId.set(
        toolCallId,
        keepRecentItems(executions, MAX_TRACKED_SUBAGENT_EXECUTIONS_PER_TOOL_CALL)
      )
      pruneMapToLimit(
        this.subagentExecutionIdsByToolCallId,
        MAX_TRACKED_SUBAGENT_EXECUTIONS
      )
      if (preferSeededLegacyExecution) {
        this.setSubagentInvocationMapping(invocationKey, executionId)
      } else {
        this.liveSubagentExecutionIdByInvocation.set(invocationKey, executionId)
        pruneMapToLimit(
          this.liveSubagentExecutionIdByInvocation,
          MAX_TRACKED_SUBAGENT_EXECUTIONS
        )
      }
      if (liveInvocation) {
        const parentTaskKey = JSON.stringify([invocationScope, toolCallId])
        const liveState = this.liveSubagentInvocationByParentTask.get(parentTaskKey)
        if (liveState) liveState.executionId = executionId
        const liveExecutions =
          this.liveSubagentExecutionIdsByToolCallId.get(toolCallId) ?? []
        if (!liveExecutions.includes(executionId)) liveExecutions.push(executionId)
        this.liveSubagentExecutionIdsByToolCallId.set(
          toolCallId,
          keepRecentItems(
            liveExecutions,
            MAX_TRACKED_SUBAGENT_EXECUTIONS_PER_TOOL_CALL
          )
        )
        pruneMapToLimit(
          this.liveSubagentExecutionIdsByToolCallId,
          MAX_TRACKED_SUBAGENT_EXECUTIONS
        )
      }
    }
    this.subagentExecutionStreamGenerationById.set(
      executionId,
      this.subagentStreamGeneration
    )
    if (preferSeededLegacyExecution) {
      this.subagentExecutionValuesGenerationById.set(
        executionId,
        this.subagentValuesGeneration
      )
    }
    pruneMapToLimit(
      this.subagentExecutionStreamGenerationById,
      MAX_TRACKED_SUBAGENT_EXECUTIONS
    )
    pruneMapToLimit(
      this.subagentExecutionValuesGenerationById,
      MAX_TRACKED_SUBAGENT_EXECUTIONS
    )
    this.currentSubagentByToolCallId.set(toolCallId, executionId)
    pruneMapToLimit(
      this.currentSubagentByToolCallId,
      MAX_TRACKED_SUBAGENT_EXECUTIONS
    )
    const observedLive = !preferSeededLegacyExecution || observedLiveFromSnapshot
    const existing = this.activeSubagents.get(executionId)
    if (existing) {
      const updated = observedLive && existing.observedLive !== true
      if (updated) existing.observedLive = true
      if (updated) this.subagentSnapshotVersion += 1
      return { executionId, created: false, updated }
    }
    const subagent = this.createSubagentFromTask(executionId, toolCallId, args)
    if (observedLive) subagent.observedLive = true
    this.activeSubagents.set(executionId, subagent)
    this.runningSubagentIds.add(executionId)
    this.subagentSnapshotVersion += 1
    return { executionId, created: true, updated: false }
  }

  private buildSubagentExecutionId(toolCallId: string, invocationScope: string): string {
    let first = 0x811c9dc5
    let second = 0x9e3779b9
    for (let index = 0; index < invocationScope.length; index += 1) {
      const code = invocationScope.charCodeAt(index)
      first = Math.imul(first ^ code, 0x01000193)
      second = Math.imul(second ^ code, 0x85ebca6b)
    }
    return `${toolCallId}::invocation-${invocationScope.length.toString(36)}-${(
      first >>> 0
    ).toString(36)}-${(second >>> 0).toString(36)}`
  }

  /**
   * Seed a subagent's transcript with its task prompt as the opening "user"
   * message. Parallel subagents otherwise share the same generic name, so the
   * full prompt is what lets the user tell concurrent tasks apart and read the
   * exact instructions a subagent was given. Emitted once at registration.
   */
  private createSubagentPromptSeedEvent(
    threadId: string,
    executionId: string,
    args: Record<string, unknown>,
    rawToolCallId: string,
    invocationScope: string
  ): StreamEvent | null {
    const prompt =
      (typeof args.prompt === "string" && args.prompt.trim() && args.prompt) ||
      (typeof args.description === "string" && args.description.trim() && args.description) ||
      ""
    if (!prompt) return null
    const registeredSubagent = this.activeSubagents.get(executionId)
    const signatures = this.getSubagentStableTranscriptSignatures(threadId)
    const signatureKey = `prompt:${executionId}`
    const signature = JSON.stringify([
      this.fingerprintSubagentTranscriptContent(prompt),
      registeredSubagent?.name ?? "",
      registeredSubagent?.description ?? "",
      registeredSubagent?.subagentType ?? ""
    ])
    const promptFingerprint = this.fingerprintSubagentTranscriptContent(prompt)
    const invocationIdentity = JSON.stringify([rawToolCallId, invocationScope])
    const exactPersistedPrompt =
      this.seededSubagentPromptFingerprintByExecutionId.get(executionId) ===
        promptFingerprint &&
      this.subagentPromptInvocationIdentityByExecutionId.get(executionId) ===
        invocationIdentity
    if (
      exactPersistedPrompt ||
      (signatures.get(signatureKey) === signature &&
        this.subagentPromptInvocationIdentityByExecutionId.get(executionId) ===
          invocationIdentity)
    ) {
      return null
    }
    signatures.set(signatureKey, signature)
    this.subagentPromptInvocationIdentityByExecutionId.set(
      executionId,
      invocationIdentity
    )
    pruneMapToLimit(
      this.subagentPromptInvocationIdentityByExecutionId,
      MAX_TRACKED_SUBAGENT_EXECUTIONS
    )
    return {
      event: "custom",
      data: {
        type: "subagent_transcript_message",
        subagentId: executionId,
        subagentMessage: {
          id: `subagent-prompt-${executionId}`,
          role: "user",
          content: prompt,
          subagent_tool_call_id: rawToolCallId,
          subagent_invocation_scope: invocationScope,
          subagent_prompt_fingerprint: promptFingerprint,
          ...(registeredSubagent?.name && { subagent_name: registeredSubagent.name }),
          ...(registeredSubagent?.description && {
            subagent_description: registeredSubagent.description
          }),
          ...(registeredSubagent?.subagentType && {
            subagent_type: registeredSubagent.subagentType
          }),
          content_priority: 1,
          created_at: new Date()
        }
      }
    }
  }

  private isToolMessageError(kwargs: SerializedMessageChunk["kwargs"]): boolean {
    if (!kwargs) return false
    return (
      kwargs.status === "error" ||
      kwargs.is_error === true ||
      kwargs.additional_kwargs?.is_error === true
    )
  }

  /**
   * Extract text content from message content (string or content blocks)
   */
  private extractContent(
    content: string | Array<{ type: string; text?: string }> | undefined
  ): string {
    return extractSerializedContent(content)
  }

  private hasToolArgs(args: unknown): boolean {
    return Boolean(args && typeof args === "object" && Object.keys(args).length > 0)
  }

  private getAccumulatedToolCallKey(id: string, accumulationScope?: string): string {
    return accumulationScope ? `\u0000subagent:${accumulationScope.length}:${accumulationScope}:${id}` : id
  }

  private parseAccumulatedToolCall(
    id?: string,
    accumulationScope?: string
  ): CompletedToolCall | null {
    if (!id) return null
    const accumulated = this.accumulatedToolCalls.get(
      this.getAccumulatedToolCallKey(id, accumulationScope)
    )
    if (!accumulated?.name || !accumulated.parsedArgs) return null
    return {
      id: accumulated.id,
      name: accumulated.name,
      args: this.normalizeToolCallArgsForDisplay(accumulated.name, accumulated.parsedArgs)
    }
  }

  private hydrateToolCallsWithAccumulatedArgs(
    toolCalls: unknown,
    allowAccumulatedArgs: boolean = true,
    accumulationScope?: string
  ): Array<{ id?: string; name?: string; args?: Record<string, unknown> }> {
    // A corrupted / half-broken sidecar can deserialize `tool_calls` as a NON-array (string/object) OR
    // as an array with bad ELEMENTS (null / string / array). `?? []` at call sites only catches
    // null/undefined. Guard the container AND each element at this shared chokepoint: a `null` element
    // would throw on `.args`, and a non-object element would reach MessageBubble as a bogus tool call.
    // Bad input degrades to "no tool calls" / drops the bad entries instead of breaking the panel.
    if (!Array.isArray(toolCalls)) return []
    const calls = toolCalls.filter(
      (toolCall): toolCall is { id?: string; name?: string; args?: Record<string, unknown> } =>
        toolCall !== null && typeof toolCall === "object" && !Array.isArray(toolCall)
    )
    return calls.map((toolCall) => {
      if (this.hasToolArgs(toolCall.args)) {
        return {
          ...toolCall,
          args: this.normalizeToolCallArgsForDisplay(toolCall.name, toolCall.args!)
        }
      }

      const completed = allowAccumulatedArgs
        ? this.parseAccumulatedToolCall(toolCall.id, accumulationScope)
        : null
      if (!completed) return toolCall

      return {
        ...toolCall,
        name: toolCall.name || completed.name,
        args: this.normalizeToolCallArgsForDisplay(toolCall.name || completed.name, completed.args)
      }
    })
  }

  private normalizeToolCallArgsForDisplay(
    toolName: string | undefined,
    args: Record<string, unknown>
  ): Record<string, unknown> {
    if (!isCoordinatorWorkerToolName(toolName)) return args
    return normalizeCoordinatorWorkerToolArgsForDisplay(toolName, args)
  }

  private completedToolCallsFromAccumulatedChunks(
    chunks: Array<{ id?: string; index?: number }>,
    accumulationScope?: string
  ): CompletedToolCall[] {
    const completed: CompletedToolCall[] = []
    const seen = new Set<string>()

    for (const chunk of chunks) {
      // Resolve id-less continuation chunks by their index, mirroring
      // accumulateToolCallChunks, so streamed-only tool calls are still read.
      const id = this.resolveToolCallChunkId(chunk, accumulationScope)
      if (!id || seen.has(id)) continue
      seen.add(id)

      const parsed = this.parseAccumulatedToolCall(id, accumulationScope)
      if (parsed) completed.push(parsed)
    }

    return completed
  }

  /**
   * Accumulate a subagent transcript message's tool calls across chunks, keyed
   * by tool id. Keeps the tool call as soon as its name is known (so the
   * execution process renders it immediately, even before args finish
   * streaming) and upgrades the args in place when non-empty args arrive,
   * without ever downgrading real args back to {}. Provider indexes order known
   * slots; index-less calls retain their relative arrival positions.
   */
  private accumulateSubagentTranscriptToolCalls(
    messageKey: string,
    toolCalls: Array<{ id?: string; name?: string; args?: Record<string, unknown>; index?: number }>
  ): Array<{ id: string; name: string; args: Record<string, unknown> }> {
    let byToolId = this.subagentTranscriptToolCallsByMessage.get(messageKey)
    if (!byToolId) {
      byToolId = new Map()
      this.subagentTranscriptToolCallsByMessage.set(messageKey, byToolId)
    }

    for (const toolCall of toolCalls) {
      if (!toolCall.id) continue
      const prev = byToolId.get(toolCall.id)
      byToolId.set(toolCall.id, {
        id: toolCall.id,
        name: toolCall.name || prev?.name || "",
        index:
          Number.isInteger(toolCall.index) && toolCall.index! >= 0 ? toolCall.index : prev?.index,
        args: this.hasToolArgs(toolCall.args) ? toolCall.args! : (prev?.args ?? toolCall.args ?? {})
      })
    }

    pruneMapToLimit(this.subagentTranscriptToolCallsByMessage, MAX_TRACKED_MESSAGE_TOOL_CALLS)
    return this.getSubagentTranscriptToolCalls(messageKey)
  }

  private getSubagentTranscriptToolCalls(messageKey: string): CompletedToolCall[] {
    const calls = Array.from(
      this.subagentTranscriptToolCallsByMessage.get(messageKey)?.values() ?? []
    )
    const indexed = calls.filter((call) => call.index !== undefined)
    indexed.sort((left, right) => left.index! - right.index!)
    let indexedOffset = 0
    return calls.map((call) => {
      const ordered = call.index === undefined ? call : indexed[indexedOffset++]
      return { id: ordered.id, name: ordered.name, args: ordered.args }
    })
  }

  private rememberCompletedToolCallsForMessage(
    messageId: string,
    toolCalls: Array<{ id?: string; name?: string; args?: Record<string, unknown> }>,
    preview = false
  ): void {
    let byToolId = this.completedToolCallsByMessageId.get(messageId)
    if (!byToolId) {
      byToolId = new Map()
      this.completedToolCallsByMessageId.set(messageId, byToolId)
    }

    for (const toolCall of toolCalls) {
      if (!toolCall.id || !toolCall.name || (!preview && !this.hasToolArgs(toolCall.args))) continue
      byToolId.set(toolCall.id, {
        id: toolCall.id,
        name: toolCall.name,
        args: toolCall.args!
      })
    }
    pruneMapToLimit(this.completedToolCallsByMessageId, MAX_TRACKED_MESSAGE_TOOL_CALLS)
  }

  private rememberObservedMainToolCallIds(
    messageId: string,
    toolCalls: ReadonlyArray<unknown>
  ): void {
    const observedIds = toolCalls.flatMap((toolCall) => {
      if (!toolCall || typeof toolCall !== "object" || Array.isArray(toolCall)) return []
      const id = (toolCall as { id?: unknown }).id
      return typeof id === "string" && id ? [id] : []
    })
    if (observedIds.length === 0) return

    let byToolId = this.observedMainToolCallIdsByMessageId.get(messageId)
    if (!byToolId) {
      byToolId = new Set()
      this.observedMainToolCallIdsByMessageId.set(messageId, byToolId)
    }
    for (const toolCallId of observedIds) byToolId.add(toolCallId)
    pruneSetToLimit(byToolId, MAX_TRACKED_TOOL_CALLS)
    pruneMapToLimit(this.observedMainToolCallIdsByMessageId, MAX_TRACKED_MESSAGE_TOOL_CALLS)
  }

  private getCompletedToolCallsForMessage(messageId: string): CompletedToolCall[] {
    return Array.from(this.completedToolCallsByMessageId.get(messageId)?.values() ?? [])
  }

  private accumulateToolCallChunks(
    chunks: Array<{ id?: string; name?: string; args?: string; index?: number }>,
    accumulationScope?: string
  ): void {
    for (const chunk of chunks) {
      // Resolve the stable tool-call id. The first chunk of each tool call
      // carries id+name+index; continuation chunks carry only index + an args
      // fragment. Record index→id on the first chunk and resolve id-less
      // continuations by their index so streamed args are not dropped.
      const id = this.resolveToolCallChunkId(chunk, accumulationScope)
      if (!id) continue

      const accumulationKey = this.getAccumulatedToolCallKey(id, accumulationScope)
      let accumulated = this.accumulatedToolCalls.get(accumulationKey)
      if (!accumulated) {
        accumulated = {
          id,
          name: chunk.name || "",
          args: "",
          jsonDepth: 0,
          jsonInString: false,
          jsonEscaped: false,
          jsonStarted: false,
          jsonComplete: false,
          jsonInvalid: false
        }
        this.accumulatedToolCalls.set(accumulationKey, accumulated)
      }

      if (chunk.name) {
        accumulated.name = chunk.name
      }
      const wireMode = readStreamMessageWireMode(
        (chunk as unknown as Record<string, unknown>)[STREAM_TOOL_CALL_ARGS_MODE_KEY]
      )
      if (
        typeof chunk.args === "string" &&
        (chunk.args.length > 0 || wireMode === "snapshot")
      ) {
        const previousArgs = accumulated.args
        if (wireMode === "snapshot") {
          if (chunk.args === previousArgs && accumulated.parsedArgs) continue
          accumulated.args = chunk.args
          accumulated.parsedArgs = undefined
          accumulated.jsonDepth = 0
          accumulated.jsonInString = false
          accumulated.jsonEscaped = false
          accumulated.jsonStarted = false
          accumulated.jsonComplete = false
          accumulated.jsonInvalid = false
          scanAccumulatedToolCallJson(accumulated, chunk.args)
          parseCompletedAccumulatedToolCall(accumulated)
          continue
        }
        if (wireMode !== "delta" && chunk.args === previousArgs && accumulated.parsedArgs) {
          continue
        }
        const isCumulativeGrowth =
          wireMode !== "delta" &&
          previousArgs.length > 0 &&
          chunk.args.length > previousArgs.length &&
          chunk.args.startsWith(previousArgs)
        const mergedArgs = this.mergeToolCallChunkArgs(previousArgs, chunk.args, wireMode)
        if (mergedArgs !== previousArgs) {
          // In auto mode the merger either accepts an explicit cumulative
          // prefix or appends this fragment. Scan only newly arrived bytes;
          // checking the merged string's full prefix here would itself turn
          // ordinary delta streams back into quadratic work.
          scanAccumulatedToolCallJson(
            accumulated,
            isCumulativeGrowth ? chunk.args.slice(previousArgs.length) : chunk.args
          )
          accumulated.args = mergedArgs
          parseCompletedAccumulatedToolCall(accumulated)
        }
      }
      pruneMapToLimit(this.accumulatedToolCalls, MAX_TRACKED_TOOL_CALLS)
    }
  }

  /**
   * Merge a streamed tool-call args chunk into the accumulated args string.
   * Two provider styles are handled:
   *   - cumulative snapshot: the chunk is strictly longer than what we have and
   *     extends it as a prefix → replace (an identical re-send is a no-op);
   *   - delta fragment: anything else → append verbatim, INCLUDING legitimately
   *     repeated fragments (e.g. the two quotes of an empty-string value). The
   *     old previous-chunk-equality guard dropped those and corrupted the JSON,
   *     which surfaced as empty RAW ARGUMENTS.
   */
  private mergeToolCallChunkArgs(
    accumulated: string,
    chunk: string,
    wireMode?: StreamMessageWireMode
  ): string {
    return mergeStreamToolCallArgs(accumulated, chunk, wireMode ?? "auto")
  }

  /**
   * Resolve a tool-call chunk's stable id. The first chunk of a tool call
   * carries an explicit id (+name+index); continuation chunks carry only an
   * args fragment with the same index. The mapping is scoped by the current
   * message id because concurrent subagents all stream with index 0 — keying by
   * index alone would let one subagent's continuations resolve to another's id.
   */
  private resolveToolCallChunkId(
    chunk: { id?: string; index?: number },
    accumulationScope?: string
  ): string | undefined {
    const msgId = accumulationScope ?? this.currentChunkMessageId
    const key =
      msgId !== undefined && typeof chunk.index === "number"
        ? accumulationScope
          ? `subagent:${msgId}:${chunk.index}`
          : `${msgId}:${chunk.index}`
        : undefined
    if (chunk.id) {
      if (key) {
        this.toolCallChunkIndexToId.set(key, chunk.id)
        pruneMapToLimit(this.toolCallChunkIndexToId, MAX_TRACKED_TOOL_CALLS)
      }
      return chunk.id
    }
    if (key) {
      return this.toolCallChunkIndexToId.get(key)
    }
    return undefined
  }

  /**
   * Process streaming tool call chunks and detect task subagent invocations
   * Tool calls are streamed incrementally, so we accumulate args until we have enough
   */
  private processToolCallChunks(
    chunks: Array<{ id?: string; name?: string; args?: string; index?: number }>,
    threadId: string,
    parentMessageId: string
  ): StreamEvent[] {
    const events: StreamEvent[] = []
    this.accumulateToolCallChunks(chunks)

    for (const chunk of chunks) {
      const id = this.resolveToolCallChunkId(chunk)
      if (!id) continue
      const accumulated = this.accumulatedToolCalls.get(this.getAccumulatedToolCallKey(id))
      if (!accumulated) continue

      // Check if this is a "task" tool call and try to parse args
      if (accumulated.name === "task" && accumulated.parsedArgs) {
        const args = accumulated.parsedArgs
        if (args.subagent_type) {
          const registration = this.registerSubagent(id, args, parentMessageId)
          if (!registration.created && !registration.updated) continue
          events.push(this.createSubagentEvent())
          const seed = this.createSubagentPromptSeedEvent(
            threadId,
            registration.executionId,
            args,
            id,
            parentMessageId
          )
          if (seed) events.push(seed)
        }
      }
    }

    return events
  }

  /**
   * Process completed tool calls (non-streaming) and detect task subagent invocations
   */
  private processCompletedToolCalls(
    toolCalls: Array<{ id?: string; name?: string; args?: Record<string, unknown> }>,
    threadId: string,
    parentMessageId: string
  ): StreamEvent[] {
    const events: StreamEvent[] = []

    for (const toolCall of toolCalls) {
      if (!toolCall.id || !toolCall.name) continue

      // Check if this is a "task" tool call
      if (toolCall.name === "task") {
        const args = toolCall.args || {}
        if (args.subagent_type) {
          const registration = this.registerSubagent(toolCall.id, args, parentMessageId)
          if (!registration.created && !registration.updated) continue
          events.push(this.createSubagentEvent())
          const seed = this.createSubagentPromptSeedEvent(
            threadId,
            registration.executionId,
            args,
            toolCall.id,
            parentMessageId
          )
          if (seed) events.push(seed)
        }
      }
    }

    return events
  }

  private getOrCreateSubagentAssistant(
    ownerKey: string,
    providerMessageId?: string,
    row?: string
  ): ActiveSubagentAssistant {
    let active = this.activeSubagentAssistants.get(ownerKey)
    if (
      active &&
      providerMessageId &&
      active.providerMessageId &&
      active.providerMessageId !== providerMessageId
    ) {
      this.sealSubagentAssistant(ownerKey)
      active = undefined
    }

    if (active) {
      if (providerMessageId && !active.providerMessageId) {
        active.providerMessageId = providerMessageId
      }
      return active
    }

    this.subagentTerminalAssistantCandidates.delete(ownerKey)

    const next: ActiveSubagentAssistant = {
      ...(providerMessageId && { providerMessageId }),
      transcriptMessageId: row ?? `subagent-assistant-${ownerKey}-${crypto.randomUUID()}`,
      contentChunks: [],
      contentLength: 0,
      previewHeadChunks: [],
      previewHeadLength: 0,
      previewTailChunks: [],
      previewTailLength: 0,
      projectedContent: "",
      hasVisibleContent: false,
      reasoningChunks: [],
      reasoningLength: 0,
      reasoningPreviewHeadChunks: [],
      reasoningPreviewHeadLength: 0,
      reasoningPreviewTailChunks: [],
      reasoningPreviewTailLength: 0,
      projectedReasoning: "",
      hasVisibleReasoning: false,
      lastSnapshotLength: 0,
      lastSnapshotAt: 0
    }
    this.activeSubagentAssistants.set(ownerKey, next)
    return next
  }

  private replaceSubagentAssistantContent(
    assistant: ActiveSubagentAssistant,
    content: string
  ): void {
    assistant.contentChunks = content ? [content] : []
    assistant.contentLength = content.length
    assistant.previewHeadChunks = content
      ? [content.slice(0, SUBAGENT_ASSISTANT_PREVIEW_SOURCE_CHARS)]
      : []
    assistant.previewHeadLength = Math.min(
      content.length,
      SUBAGENT_ASSISTANT_PREVIEW_SOURCE_CHARS
    )
    assistant.previewTailChunks = content
      ? [content.slice(-SUBAGENT_ASSISTANT_PREVIEW_SOURCE_CHARS)]
      : []
    assistant.previewTailLength = Math.min(
      content.length,
      SUBAGENT_ASSISTANT_PREVIEW_SOURCE_CHARS
    )
  }

  private appendSubagentAssistantContent(
    assistant: ActiveSubagentAssistant,
    content: string
  ): void {
    if (!content) return
    assistant.contentChunks.push(content)
    assistant.contentLength += content.length

    const headRemaining =
      SUBAGENT_ASSISTANT_PREVIEW_SOURCE_CHARS - assistant.previewHeadLength
    if (headRemaining > 0) {
      const headChunk = content.slice(0, headRemaining)
      if (headChunk) {
        assistant.previewHeadChunks.push(headChunk)
        assistant.previewHeadLength += headChunk.length
      }
    }

    assistant.previewTailChunks.push(content)
    assistant.previewTailLength += content.length
    if (assistant.previewTailLength > SUBAGENT_ASSISTANT_PREVIEW_SOURCE_CHARS * 2) {
      const compacted = assistant.previewTailChunks
        .join("")
        .slice(-SUBAGENT_ASSISTANT_PREVIEW_SOURCE_CHARS)
      assistant.previewTailChunks = compacted ? [compacted] : []
      assistant.previewTailLength = compacted.length
    }
  }

  private updateSubagentAssistantContent(
    assistant: ActiveSubagentAssistant,
    content: string,
    mode: "delta" | "snapshot"
  ): void {
    if (mode === "snapshot") {
      this.replaceSubagentAssistantContent(assistant, content)
      return
    }
    this.appendSubagentAssistantContent(assistant, content)
  }

  private replaceSubagentAssistantReasoning(
    assistant: ActiveSubagentAssistant,
    reasoning: string
  ): void {
    assistant.reasoningChunks = reasoning ? [reasoning] : []
    assistant.reasoningLength = reasoning.length
    assistant.reasoningPreviewHeadChunks = reasoning
      ? [reasoning.slice(0, SUBAGENT_ASSISTANT_PREVIEW_SOURCE_CHARS)]
      : []
    assistant.reasoningPreviewHeadLength = Math.min(
      reasoning.length,
      SUBAGENT_ASSISTANT_PREVIEW_SOURCE_CHARS
    )
    assistant.reasoningPreviewTailChunks = reasoning
      ? [reasoning.slice(-SUBAGENT_ASSISTANT_PREVIEW_SOURCE_CHARS)]
      : []
    assistant.reasoningPreviewTailLength = Math.min(
      reasoning.length,
      SUBAGENT_ASSISTANT_PREVIEW_SOURCE_CHARS
    )
  }

  private appendSubagentAssistantReasoning(
    assistant: ActiveSubagentAssistant,
    reasoning: string
  ): void {
    if (!reasoning) return
    assistant.reasoningChunks.push(reasoning)
    assistant.reasoningLength += reasoning.length

    const headRemaining =
      SUBAGENT_ASSISTANT_PREVIEW_SOURCE_CHARS - assistant.reasoningPreviewHeadLength
    if (headRemaining > 0) {
      const headChunk = reasoning.slice(0, headRemaining)
      if (headChunk) {
        assistant.reasoningPreviewHeadChunks.push(headChunk)
        assistant.reasoningPreviewHeadLength += headChunk.length
      }
    }

    assistant.reasoningPreviewTailChunks.push(reasoning)
    assistant.reasoningPreviewTailLength += reasoning.length
    if (assistant.reasoningPreviewTailLength > SUBAGENT_ASSISTANT_PREVIEW_SOURCE_CHARS * 2) {
      const compacted = assistant.reasoningPreviewTailChunks
        .join("")
        .slice(-SUBAGENT_ASSISTANT_PREVIEW_SOURCE_CHARS)
      assistant.reasoningPreviewTailChunks = compacted ? [compacted] : []
      assistant.reasoningPreviewTailLength = compacted.length
    }
  }

  private updateSubagentAssistantReasoning(
    assistant: ActiveSubagentAssistant,
    reasoning: string,
    mode: "delta" | "snapshot"
  ): void {
    if (mode === "snapshot") {
      this.replaceSubagentAssistantReasoning(assistant, reasoning)
      return
    }
    // Some providers label cumulative reasoning snapshots as chunks. Only
    // materialize the existing buffer when the incoming value is large enough
    // to be cumulative; ordinary token deltas remain O(total bytes).
    if (reasoning.length >= assistant.reasoningLength && assistant.reasoningLength > 0) {
      const existing = this.materializeSubagentAssistantReasoning(assistant)
      if (reasoning === existing || reasoning.startsWith(existing)) {
        this.replaceSubagentAssistantReasoning(assistant, reasoning)
        return
      }
    }
    this.appendSubagentAssistantReasoning(assistant, reasoning)
  }

  private materializeSubagentAssistantContent(assistant: ActiveSubagentAssistant): string {
    return assistant.contentChunks.join("")
  }

  private materializeSubagentAssistantReasoning(assistant: ActiveSubagentAssistant): string {
    return assistant.reasoningChunks.join("")
  }

  private projectSubagentAssistantContent(assistant: ActiveSubagentAssistant): string {
    const head = assistant.previewHeadChunks.join("")
    const tail = assistant.previewTailChunks.join("")
    return projectSubagentTranscriptBoundaries(assistant.contentLength, head, tail)
  }

  private projectSubagentAssistantReasoning(assistant: ActiveSubagentAssistant): string {
    const head = assistant.reasoningPreviewHeadChunks.join("")
    const tail = assistant.reasoningPreviewTailChunks.join("")
    return projectSubagentTranscriptBoundaries(assistant.reasoningLength, head, tail)
  }

  private shouldEmitSubagentAssistantSnapshot(
    assistant: ActiveSubagentAssistant,
    force: boolean
  ): boolean {
    if (!assistant.hasVisibleContent && !assistant.hasVisibleReasoning) return false
    const totalLength = assistant.contentLength + assistant.reasoningLength
    const now = Date.now()
    if (
      force ||
      assistant.lastSnapshotLength === 0 ||
      totalLength - assistant.lastSnapshotLength >=
        SUBAGENT_ASSISTANT_SNAPSHOT_MIN_CHARS ||
      now - assistant.lastSnapshotAt >= SUBAGENT_ASSISTANT_SNAPSHOT_MAX_INTERVAL_MS
    ) {
      assistant.lastSnapshotLength = totalLength
      assistant.lastSnapshotAt = now
      return true
    }
    return false
  }

  private createProjectedSubagentAssistantEvents(ownerKey: string): StreamEvent[] {
    const assistant = this.activeSubagentAssistants.get(ownerKey)
    if (!assistant || (!assistant.hasVisibleContent && !assistant.hasVisibleReasoning)) return []
    const content = this.projectSubagentAssistantContent(assistant)
    const reasoning = this.projectSubagentAssistantReasoning(assistant)
    assistant.projectedContent = content
    assistant.projectedReasoning = reasoning
    assistant.lastSnapshotLength = assistant.contentLength + assistant.reasoningLength
    assistant.lastSnapshotAt = Date.now()
    const toolCalls = this.getSubagentTranscriptToolCalls(assistant.transcriptMessageId)
    return [
      this.createSubagentLogEntryEvent({
        kind: "assistant",
        entryId: assistant.transcriptMessageId,
        title: "子代理思考",
        content: this.truncateSubagentLogContent(content || reasoning),
        status: "completed",
        subagentToolCallId: ownerKey
      }),
      {
        event: "custom",
        data: {
          type: "subagent_transcript_message",
          subagentId: ownerKey,
          subagentMessage: {
            id: assistant.transcriptMessageId,
            role: "assistant",
            content,
            content_is_projection: content.length < assistant.contentLength,
            content_full_length: assistant.contentLength,
            ...(reasoning && {
              reasoning,
              reasoning_is_projection: reasoning.length < assistant.reasoningLength,
              reasoning_full_length: assistant.reasoningLength
            }),
            ...(toolCalls.length > 0 && { tool_calls: toolCalls }),
            created_at: new Date()
          }
        }
      }
    ]
  }

  private cancelSubagentAssistantSnapshotTimer(ownerKey: string): void {
    const timer = this.subagentAssistantSnapshotTimers.get(ownerKey)
    if (timer !== undefined) clearTimeout(timer)
    this.subagentAssistantSnapshotTimers.delete(ownerKey)
  }

  private scheduleSubagentAssistantSnapshot(ownerKey: string): void {
    this.cancelSubagentAssistantSnapshotTimer(ownerKey)
    const assistant = this.activeSubagentAssistants.get(ownerKey)
    if (
      !assistant ||
      (!assistant.hasVisibleContent && !assistant.hasVisibleReasoning) ||
      !this.deferredStreamEventSink
    ) {
      return
    }
    const elapsed = Math.max(0, Date.now() - assistant.lastSnapshotAt)
    const delay = Math.max(0, SUBAGENT_ASSISTANT_SNAPSHOT_MAX_INTERVAL_MS - elapsed)
    const timer = setTimeout(() => {
      this.subagentAssistantSnapshotTimers.delete(ownerKey)
      for (const event of this.createProjectedSubagentAssistantEvents(ownerKey)) {
        this.deferredStreamEventSink?.(event)
      }
    }, delay)
    this.subagentAssistantSnapshotTimers.set(ownerKey, timer)
  }

  private createSubagentAssistantLosslessEvents(ownerKey: string): StreamEvent[] {
    const assistant = this.activeSubagentAssistants.get(ownerKey)
    if (!assistant || (!assistant.hasVisibleContent && !assistant.hasVisibleReasoning)) return []
    const content = this.materializeSubagentAssistantContent(assistant)
    const reasoning = this.materializeSubagentAssistantReasoning(assistant)
    if (content === assistant.projectedContent && reasoning === assistant.projectedReasoning) {
      return []
    }
    const toolCalls = this.getSubagentTranscriptToolCalls(assistant.transcriptMessageId)
    return [
      this.createSubagentLogEntryEvent({
        kind: "assistant",
        entryId: assistant.transcriptMessageId,
        title: "子代理思考",
        content: this.truncateSubagentLogContent(content || reasoning),
        status: "completed",
        subagentToolCallId: ownerKey
      }),
      {
        event: "custom",
        data: {
          type: "subagent_transcript_message",
          subagentId: ownerKey,
          subagentMessage: {
            id: assistant.transcriptMessageId,
            role: "assistant",
            content,
            // Authoritative for this assistant turn but still replaceable by the
            // task-level final (priority 1). It must never be coalesced back down
            // to a provisional priority-0 projection.
            content_priority: 0.5,
            content_is_projection: false,
            content_full_length: content.length,
            ...(reasoning && {
              reasoning,
              reasoning_is_projection: false,
              reasoning_full_length: reasoning.length
            }),
            ...(toolCalls.length > 0 && { tool_calls: toolCalls }),
            created_at: new Date()
          }
        }
      }
    ]
  }

  private createActiveSubagentAssistantLosslessEvents(): StreamEvent[] {
    const events: StreamEvent[] = []
    for (const ownerKey of this.activeSubagentAssistants.keys()) {
      this.cancelSubagentAssistantSnapshotTimer(ownerKey)
      if (ownerKey.startsWith("unowned:")) continue
      events.push(...this.createSubagentAssistantLosslessEvents(ownerKey))
    }
    return events
  }

  private childPhaseEvent(
    subagentId: string, parentId: string, { slot, callId }: ToolInvocation, toolPhase: ToolPhase
  ): StreamEvent {
    return { event: "custom", data: {
      type: "child_tool_phase", subagentId, invocation: { parentId, slot, callId }, toolPhase
    } }
  }

  private sealSubagentAssistant(ownerKey: string): void {
    this.cancelSubagentAssistantSnapshotTimer(ownerKey)
    const active = this.activeSubagentAssistants.get(ownerKey)
    if (!active) return
    this.activeSubagentAssistants.delete(ownerKey)
    this.subagentTranscriptToolCallsByMessage.delete(active.transcriptMessageId)
  }

  private clearActiveSubagentAssistantState(): void {
    this.childPhaseRows.clear()
    this.earlyChildPhases.clear()
    for (const timer of this.subagentAssistantSnapshotTimers.values()) clearTimeout(timer)
    this.subagentAssistantSnapshotTimers.clear()
    this.activeSubagentAssistants.clear()
    this.subagentTerminalAssistantCandidates.clear()
    this.subagentTranscriptToolCallsByMessage.clear()
  }

  private isCompatibleSubagentFinalContent(candidate: string, finalContent: string): boolean {
    const candidateText = candidate.trim()
    const finalText = finalContent.trim()
    if (!candidateText || !finalText) return false
    return (
      candidateText === finalText ||
      finalText.startsWith(candidateText) ||
      candidateText.startsWith(finalText)
    )
  }

  private getSubagentStableTranscriptSignatures(threadId: string): Map<string, string> {
    const existing = this.subagentStableTranscriptSignaturesByThread.get(threadId)
    if (existing) {
      // Refresh the thread-level LRU and retain enough signatures for a full
      // 2k-task current turn without keeping lifetime transcript identities.
      pruneMapToLimit(existing, MAX_TRACKED_SUBAGENT_SIGNATURES_PER_THREAD)
      this.subagentStableTranscriptSignaturesByThread.delete(threadId)
      this.subagentStableTranscriptSignaturesByThread.set(threadId, existing)
      return existing
    }
    const signatures = new Map<string, string>()
    this.subagentStableTranscriptSignaturesByThread.set(threadId, signatures)
    pruneMapToLimit(
      this.subagentStableTranscriptSignaturesByThread,
      MAX_TRACKED_TRANSCRIPT_SIGNATURE_THREADS
    )
    return signatures
  }

  private fingerprintSubagentTranscriptContent(content: string): string {
    return fingerprintTranscriptContent(content)
  }

  private createSubagentFinalTranscriptEvent(input: {
    threadId: string
    toolCallId: string
    content: string
    status?: string
    isError: boolean
  }): StreamEvent | null {
    const candidate = this.subagentTerminalAssistantCandidates.get(input.toolCallId)
    const inputHasVisibleContent = /\S/.test(input.content)
    const candidateContent =
      candidate && (!inputHasVisibleContent || input.isError)
        ? this.materializeSubagentAssistantContent(candidate.assistant)
        : undefined
    const candidateReasoning = candidate
      ? this.materializeSubagentAssistantReasoning(candidate.assistant)
      : ""
    const rawFinalContent = inputHasVisibleContent
      ? input.content
      : input.isError
        ? ""
        : (candidateContent ?? "")
    const finalContent = rawFinalContent
    const candidateIsCompatible =
      !!candidateContent && this.isCompatibleSubagentFinalContent(candidateContent, finalContent)
    const replacedMessageId =
      candidate && (!input.isError || candidateIsCompatible)
        ? candidate.transcriptMessageId
        : undefined
    const contentFingerprint = this.fingerprintSubagentTranscriptContent(finalContent)
    const reasoningFingerprint = this.fingerprintSubagentTranscriptContent(candidateReasoning)
    const contentSignature = buildSubagentFinalSignature({
      isError: input.isError,
      status: input.status,
      contentFingerprint,
      reasoningFingerprint
    })
    const signatures = this.getSubagentStableTranscriptSignatures(input.threadId)
    const contentSignatureKey = `final:${input.toolCallId}`
    const replacementSignatureKey = replacedMessageId
      ? `final-replacement:${input.toolCallId}:${replacedMessageId}`
      : undefined
    const contentOnlySignature = buildSubagentFinalSignature({
      isError: input.isError,
      status: input.status,
      contentFingerprint,
      reasoningFingerprint: this.fingerprintSubagentTranscriptContent("")
    })
    const contentIsKnown = candidate
      ? signatures.get(contentSignatureKey) === contentSignature
      : signatures.get(`final-content:${input.toolCallId}`) === contentOnlySignature
    const replacementIsKnown =
      !replacementSignatureKey ||
      signatures.get(replacementSignatureKey) === contentSignature
    if (contentIsKnown && replacementIsKnown) return null
    signatures.set(contentSignatureKey, contentSignature)
    signatures.set(`final-content:${input.toolCallId}`, contentOnlySignature)
    if (replacementSignatureKey) {
      signatures.set(replacementSignatureKey, contentSignature)
    }
    return {
      event: "custom",
      data: {
        type: "subagent_transcript_message",
        subagentId: input.toolCallId,
        subagentMessage: {
          id: `subagent-final-${input.toolCallId}`,
          role: "assistant",
          content: finalContent,
          subagent_content_fingerprint: contentFingerprint,
          subagent_reasoning_fingerprint: reasoningFingerprint,
          content_priority: 1,
          content_is_projection: false,
          content_full_length: finalContent.length,
          ...(candidateReasoning && {
            reasoning: candidateReasoning,
            reasoning_is_projection: false,
            reasoning_full_length: candidateReasoning.length
          }),
          ...(replacedMessageId && { replaces_message_id: replacedMessageId }),
          ...(!input.isError && {
            replaces_message_id_prefix: `subagent-assistant-${input.toolCallId}-`
          }),
          ...(input.isError && {
            replaces_message_id_prefix: `subagent-assistant-${input.toolCallId}-`,
            replacement_mode: "compatible"
          }),
          ...(input.status && { status: input.status }),
          ...(input.isError && { is_error: true }),
          created_at: new Date()
        }
      }
    }
  }

  private buildSubagentTaskResultIdentity(
    taskToolCallId: string,
    resultMessageId: string,
    content: string,
    status: string | undefined,
    isError: boolean
  ): string {
    return JSON.stringify([
      taskToolCallId,
      resultMessageId,
      isError ? "error" : "success",
      status ?? "",
      this.fingerprintSubagentTranscriptContent(content)
    ])
  }

  /**
   * Process a ToolMessage which signals subagent completion
   */
  private processToolMessage(input: {
    threadId: string
    toolCallId: string
    content: string
    status?: string
    isError: boolean
    emitSubagentEvent?: boolean
  }): StreamEvent[] {
    const events: StreamEvent[] = []
    const subagent = this.activeSubagents.get(input.toolCallId)
    const ignoresStaleSuccess = subagent?.status === "failed" && !input.isError

    const finalTranscriptEvent = ignoresStaleSuccess
      ? null
      : this.createSubagentFinalTranscriptEvent(input)
    const finalTranscriptData = finalTranscriptEvent?.data as
      | { subagentMessage?: { replaces_message_id?: unknown } }
      | undefined
    const replacedMessageId = finalTranscriptData?.subagentMessage?.replaces_message_id
    const activeAssistant = this.activeSubagentAssistants.get(input.toolCallId)
    if (!activeAssistant || replacedMessageId !== activeAssistant.transcriptMessageId) {
      events.push(...this.createSubagentAssistantLosslessEvents(input.toolCallId))
    }
    if (finalTranscriptEvent) events.push(finalTranscriptEvent)
    this.childPhaseRows.delete(input.toolCallId)
    this.earlyChildPhases.delete(subagent?.toolCallId ?? input.toolCallId)
    this.sealSubagentAssistant(input.toolCallId)
    this.subagentTerminalAssistantCandidates.delete(input.toolCallId)

    // Check if this tool_call_id corresponds to an active subagent
    if (subagent) {
      const previousStatus = subagent.status
      const nextStatus = input.isError
        ? "failed"
        : previousStatus === "failed" || previousStatus === "completed"
          ? previousStatus
          : "completed"
      const completedAtWasMissing = !subagent.completedAt
      subagent.status = nextStatus
      if (completedAtWasMissing) {
        subagent.completedAt = new Date()
      }
      const stateChanged = previousStatus !== nextStatus || completedAtWasMissing
      this.runningSubagentIds.delete(input.toolCallId)
      if (stateChanged) this.subagentSnapshotVersion += 1
      if (input.emitSubagentEvent !== false && stateChanged) {
        events.push(this.createSubagentEvent())
      }
    }

    return events
  }

  /**
   * Create a Subagent object from task tool call args
   */
  private createSubagentFromTask(
    executionId: string,
    toolCallId: string,
    args: Record<string, unknown>
  ): Subagent {
    const subagentType = (args.subagent_type as string) || "general-purpose"
    const description = projectSubagentDescription(
      (args.description as string) || (args.prompt as string) || "Executing task..."
    )

    // Generate a friendly name from the subagent type
    const nameMap: Record<string, string> = {
      "general-purpose": "General Purpose Agent",
      "correctness-checker": "Correctness Checker",
      "final-reviewer": "Final Reviewer",
      "code-reviewer": "Code Reviewer",
      research: "Research Agent"
    }

    return {
      id: executionId,
      toolCallId,
      name: nameMap[subagentType] || this.formatSubagentName(subagentType),
      description,
      status: "running",
      startedAt: new Date(),
      subagentType,
      spawnIndex: this.subagentSpawnCounter++
    }
  }

  /**
   * Format a subagent type string into a display name
   */
  private formatSubagentName(subagentType: string): string {
    return subagentType
      .split("-")
      .map((word) => word.charAt(0).toUpperCase() + word.slice(1))
      .join(" ")
  }

  /**
   * Create a custom event with current subagent state.
   */
  private createSubagentEvent(startedTask?: { id: string; parent: string }): StreamEvent {
    return {
      event: "custom",
      data: {
        type: "subagents",
        ...(startedTask && { startedTask }),
        subagents: Array.from(this.activeSubagents.values())
      }
    }
  }

  private createSubagentPatchEvent(
    subagentId: string,
    patch: Pick<Subagent, "currentTool" | "lastActivityAt">
  ): StreamEvent {
    return {
      event: "custom",
      data: { type: "subagent_delta", subagentId, subagentPatch: patch }
    }
  }

  private createSubagentToolCountEvent(): StreamEvent {
    return {
      event: "custom",
      data: {
        type: "subagent_tool_count",
        count: this.subagentToolCallCount
      }
    }
  }

  private createSubagentLogResetEvent(): StreamEvent {
    return {
      event: "custom",
      data: {
        type: "subagent_log_reset"
      }
    }
  }

  private createSubagentLogEntryEvent(input: {
    kind: "tool_call" | "tool_result" | "assistant"
    title: string
    entryId?: string
    content?: string
    result?: string
    status?: "waiting" | "completed"
    checkpointNs?: string
    toolCallId?: string
    toolName?: string
    subagentToolCallId?: string
  }): StreamEvent {
    this.subagentLogSequence += 1
    const scopedToolCallId = input.toolCallId
      ? this.buildSubagentInnerToolKey(input.subagentToolCallId, input.toolCallId)
      : undefined
    const entryId =
      input.entryId ??
      (scopedToolCallId && this.subagentToolLogEntryIds.has(scopedToolCallId)
        ? this.subagentToolLogEntryIds.get(scopedToolCallId)!
        : `subagent-log-${Date.now()}-${this.subagentLogSequence}`)

    if (scopedToolCallId) {
      this.subagentToolLogEntryIds.set(scopedToolCallId, entryId)
    }
    if (input.toolCallId && input.subagentToolCallId) {
      const owners = this.subagentToolOwnerIds.get(input.toolCallId) ?? new Set<string>()
      owners.add(input.subagentToolCallId)
      this.subagentToolOwnerIds.set(input.toolCallId, owners)
    }

    return {
      event: "custom",
      data: {
        type: "subagent_log_entry",
        entry: {
          id: entryId,
          kind: input.kind,
          title: input.title,
          content: input.content ?? "",
          result: input.result,
          status: input.status,
          checkpointNs: input.checkpointNs,
          toolCallId: input.toolCallId,
          toolName: input.toolName,
          subagentToolCallId: input.subagentToolCallId,
          createdAt: new Date().toISOString()
        }
      }
    }
  }

  private buildSubagentInnerToolKey(
    ownerExecutionId: string | undefined,
    toolCallId: string
  ): string {
    return JSON.stringify([ownerExecutionId ?? "unowned", toolCallId])
  }
}
