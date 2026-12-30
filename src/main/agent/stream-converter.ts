/**
 * Converts raw LangGraph stream chunks into standardized events.
 *
 * This allows `scheduler.ts` to broadcast the same event shapes that
 * `handleCustomEvent` in the renderer already understands, eliminating
 * the need for a second parsing layer on the client.
 */
import { checkpointDisplayContent } from "../../shared/user-attachment-display"
import type { Subagent } from "../types"
import { sameToolBatch, type ToolInvocation } from "../../shared/tool-phase"
import { extractVisibleReasoning, mergeStreamingReasoning } from "../../shared/model-reasoning"
import { buildSubagentTaskInvocationIdentity } from "../../shared/subagent-invocation-identity"
import { getMessageProviderTupleFromMetadata } from "../../shared/message-role-collision"
import {
  buildSubagentFinalSignature,
  fingerprintSubagentTranscriptContent as fingerprintTranscriptContent,
  projectSubagentDescription
} from "../../shared/subagent-transcript-storage"
import {
  readStreamMessageWireMode,
  STREAM_MESSAGE_CONTENT_MODE_KEY,
  STREAM_MESSAGE_REASONING_MODE_KEY,
  STREAM_TOOL_CALL_ARGS_MODE_KEY,
  type StreamMessageWireMode
} from "../../shared/stream-message-wire-mode"
import { mergeStreamToolCallArgs } from "../../shared/stream-tool-call-chunks"
import { readStreamTranscriptReasoning } from "../ipc/stream-transcript-flush"
import { isInternalNotificationMessage } from "../../shared/checkpoint-transcript"

// ---------------------------------------------------------------------------
// Standardised event types broadcast from scheduler → renderer
// ---------------------------------------------------------------------------
type SnapshotMessage = {
  id: string
  reasoning?: string
  tool_calls?: unknown[]
  tool_call_id?: string
  name?: string
} & (
  | { role: "user"; content: ReturnType<typeof checkpointDisplayContent> }
  | { role: "assistant" | "tool" | "system"; content: string }
)

export type SchedulerEvent =
  | { type: "custom"; data: Record<string, unknown> }
  | {
      type: "message-delta"
      id: string
      content: string
      provider_source_id?: string
      provider_occurrence?: number
      reasoning?: string
      contentMode?: StreamMessageWireMode
      reasoningMode?: StreamMessageWireMode
      toolCalls?: unknown[]
      /**
       * When present, this delta is subagent-interior (its checkpoint_ns matched
       * a running subagent). The renderer MUST route it into that subagent's
       * transcript buffer and keep it out of the main message list. Absent =
       * main-flow, rendered identically to before.
       */
      subagentId?: string
    }
  | {
      type: "tool-message"
      id: string
      content: string
      toolCallId: string
      name?: string
      isError?: boolean
      /** See message-delta.subagentId — same routing contract for tool results. */
      subagentId?: string
    }
  | {
      type: "full-messages"
      messages: SnapshotMessage[]
    }
  | {
      type: "turn-messages"
      /** A local echo may precede a run that never starts. */
      userPreview?: true
      /** Host result arriving while a different model turn is streaming. */
      independentBotPublication?: true
      messages: SnapshotMessage[]
    }
  | { type: "todos"; todos: Array<{ id?: string; content?: string; status?: string }> }

export interface StreamConverterChunkOptions {
  /** Absolute index of projected values.messages[0] in the original checkpoint array. */
  valuesMessageIndexOffset?: number
  /** A projected current-turn snapshot must be merged, never treated as authoritative history. */
  valuesSnapshotScope?: "full" | "turn"
  /** Whether values.messages is a complete turn snapshot or an incremental suffix. */
  valuesSnapshotKind?: "full" | "append" | "tail"
}

export type SchedulerLifecycleEvent =
  | { type: "started"; internalNotificationTurn?: boolean }
  | { type: "done" }
  | { type: "error"; error: string; coordinatorNotificationRunId?: string; errorDetail?: Record<string, unknown> }

export type SchedulerRendererEvent = SchedulerEvent | SchedulerLifecycleEvent

// ---------------------------------------------------------------------------
// Internal helpers
// ---------------------------------------------------------------------------

interface SerializedMsg {
  lc?: number
  type?: string
  id?: string[]
  kwargs?: Record<string, unknown>
  content?: unknown
  tool_calls?: unknown[]
  tool_call_id?: string
  name?: string
}

interface ToolCallLike {
  id?: string
  name?: string
  args?: Record<string, unknown>
}

interface ToolCallChunkLike {
  id?: string
  name?: string
  args?: string
  index?: number
  [STREAM_TOOL_CALL_ARGS_MODE_KEY]?: StreamMessageWireMode
}

interface AccumulatedToolCall {
  id: string
  name: string
  args: string
  parsedArgs?: Record<string, unknown>
  jsonDepth: number
  jsonInString: boolean
  jsonEscaped: boolean
  jsonStarted: boolean
  jsonComplete: boolean
  jsonInvalid: boolean
}

function createAccumulatedToolCall(id: string, name: string): AccumulatedToolCall {
  return {
    id,
    name,
    args: "",
    jsonDepth: 0,
    jsonInString: false,
    jsonEscaped: false,
    jsonStarted: false,
    jsonComplete: false,
    jsonInvalid: false
  }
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

function resetAccumulatedToolCallArgs(call: AccumulatedToolCall, snapshot: string): void {
  call.args = snapshot
  call.parsedArgs = undefined
  call.jsonDepth = 0
  call.jsonInString = false
  call.jsonEscaped = false
  call.jsonStarted = false
  call.jsonComplete = false
  call.jsonInvalid = false
  scanAccumulatedToolCallJson(call, snapshot)
}

function parseCompletedAccumulatedToolCall(call: AccumulatedToolCall): void {
  if (call.parsedArgs || !call.jsonComplete || call.jsonInvalid) return
  try {
    const parsed = JSON.parse(call.args)
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      call.parsedArgs = parsed as Record<string, unknown>
    }
  } catch {
    // Balanced structure is only a cheap parse gate.
  }
}

function getUsageMetadata(kwargs: Record<string, unknown>): Record<string, unknown> | undefined {
  const responseMetadata = kwargs.response_metadata as Record<string, unknown> | undefined
  return (
    (kwargs.usage_metadata as Record<string, unknown> | undefined) ||
    (responseMetadata?.token_usage as Record<string, unknown> | undefined) ||
    (responseMetadata?.usage as Record<string, unknown> | undefined)
  )
}

function getClassName(msg: SerializedMsg): string {
  const classId = Array.isArray(msg.id) ? msg.id : []
  return classId[classId.length - 1] || ""
}

function extractContent(raw: unknown): string {
  if (typeof raw === "string") return raw
  if (Array.isArray(raw)) {
    return (raw as Array<{ type: string; text?: string }>)
      .filter((b) => b.type === "text" && typeof b.text === "string")
      .map((b) => b.text!)
      .join("")
  }
  return ""
}

function isToolMessageError(kwargs: Record<string, unknown>): boolean {
  return (
    kwargs.status === "error" ||
    kwargs.is_error === true ||
    (kwargs.additional_kwargs as Record<string, unknown> | undefined)?.is_error === true
  )
}

function convertValuesMessages(
  messages: readonly SerializedMsg[],
  messageIndexOffset: number
): Extract<SchedulerEvent, { type: "turn-messages" }>["messages"] {
  // Filtered after mapping, so an internal turn does not shift the fallback ids
  // of the messages around it. Transcript hydration drops these too; a live view
  // that kept them showed the notification prompt as a user bubble until the
  // next reload silently removed it.
  return messages
    .map((message, index) => {
      const kwargs = (message.kwargs || {}) as Record<string, unknown>
      const className = getClassName(message)

      let role: "user" | "assistant" | "tool" | "system" = "assistant"
      if (className.includes("Human")) role = "user"
      else if (className.includes("Tool")) role = "tool"
      else if (className.includes("System")) role = "system"

      const reasoning = role === "assistant" ? extractVisibleReasoning(kwargs) : ""
      const meta = kwargs.additional_kwargs as Record<string, unknown> | undefined
      // A V2 HumanMessage carries provider input in content, including document
      // bodies and image slots. Mirror the same projection as durable history.
      const projected = role === "user" && meta?.cmb_attachment_layout_version === 2
        ? {
            role,
            content: checkpointDisplayContent(
              typeof meta.cmb_visible_user_message === "string" ? meta.cmb_visible_user_message : "",
              2, meta.cmb_attachment_label_ranges, meta.cmb_attachment_controls
            )
          } as const
        : { role, content: extractContent(kwargs.content ?? message.content) } as const
      return {
        id:
          typeof kwargs.id === "string" && kwargs.id.trim()
            ? kwargs.id
            : `msg-${messageIndexOffset + index}`,
        ...projected,
        ...getMessageProviderTupleFromMetadata(meta),
        ...(reasoning ? { reasoning } : {}),
        tool_calls: kwargs.tool_calls as unknown[] | undefined,
        ...(role === "tool" && kwargs.tool_call_id
          ? { tool_call_id: kwargs.tool_call_id as string }
          : {}),
        ...(role === "tool" && kwargs.name ? { name: kwargs.name as string } : {}),
        ...(role === "tool" && kwargs.status ? { status: kwargs.status } : {}),
        ...(role === "tool" && isToolMessageError(kwargs) ? { is_error: true } : {}),
        internalNotification: isInternalNotificationMessage(message)
      }
    })
    .flatMap(({ internalNotification, ...message }) => (internalNotification ? [] : [message]))
}

const SUBAGENT_NAME_MAP: Record<string, string> = {
  "general-purpose": "General Purpose Agent",
  "correctness-checker": "Correctness Checker",
  "final-reviewer": "Final Reviewer",
  "code-reviewer": "Code Reviewer",
  research: "Research Agent"
}

function formatSubagentName(subagentType: string): string {
  return (
    SUBAGENT_NAME_MAP[subagentType] ||
    subagentType
      .split("-")
      .map((w) => w.charAt(0).toUpperCase() + w.slice(1))
      .join(" ")
  )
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

// Mirrors runtime.ts SUBAGENT_OWNER_METADATA_KEY (kept as a literal to avoid
// importing the heavy runtime module). Backend stamps the owning task
// tool_call_id onto every subagent-interior chunk for deterministic attribution.
const SUBAGENT_OWNER_METADATA_KEY = "cmb_subagent_owner_tool_call_id"

// ---------------------------------------------------------------------------
// StreamConverter
// ---------------------------------------------------------------------------

export class StreamConverter {
  private activeSubagents = new Map<string, Subagent>()
  private runningSubagentIds = new Set<string>()
  private mappedSubagentExecutionIds = new Set<string>()
  private subagentSnapshotVersion = 0
  // Canonical checkpoint identity survives repeated values snapshots; live
  // message identity is occurrence-scoped so provider ID reuse starts a new run.
  private subagentExecutionIdByInvocation = new Map<string, string>()
  private liveSubagentExecutionIdByInvocation = new Map<string, string>()
  private liveSubagentExecutionIdsByToolCallId = new Map<string, string[]>()
  private liveSubagentInvocationByParentTask = new Map<
    string,
    { occurrence: number; invocationScope: string; executionId?: string }
  >()
  private currentSubagentExecutionIdByToolCallId = new Map<string, string>()
  private subagentTaskResultExecutionIdByIdentity = new Map<string, string>()
  private subagentPromptSignatureByExecutionId = new Map<string, string>()
  private subagentFinalSignatureByExecutionId = new Map<string, string>()
  private subagentLatestAssistantByExecutionId = new Map<
    string,
    { messageId: string; content: string }
  >()
  // Values snapshots use absolute message indexes so an append-only suffix can
  // retain the same provider occurrence semantics as a complete turn scan.
  private valuesParentOccurrenceCounts = new Map<string, number>()
  private valuesParentOccurrenceByMessageIndex = new Map<
    number,
    { parentMessageId?: string; parentOccurrence: number }
  >()
  private valuesIdlessParentOccurrence = 0
  private subagentSpawnCounter = 0
  private taskUuidToSubagentId = new Map<string, string>()
  // Only the current main graph batch. A tools: namespace alone cannot
  // distinguish its live results from an executing child graph.
  private mainTools?: { batch: ToolInvocation; calls: Map<string, ToolInvocation> }
  // Owning subagent id for the chunk currently being processed (backend-stamped).
  private currentSubagentOwnerHint?: string
  private accumulatedToolCalls = new Map<string, AccumulatedToolCall>()
  // Maps a streaming tool-call chunk to its id, keyed by `${messageId}:${index}`.
  // Concurrent subagents all stream with index 0 interleaved, so the key MUST
  // include the message id; keying by index alone collides across subagents.
  private toolCallChunkIndexToId = new Map<string, string>()
  // Message id (kwargs.id) of the chunk currently being processed.
  private currentChunkMessageId?: string

  constructor(
    private readonly runScope: string = crypto.randomUUID(),
    private readonly valuesTurnUserMessageId?: string
  ) {}

  observeMainTool(call: ToolInvocation): void {
    if (!sameToolBatch(this.mainTools?.batch, call)) {
      this.mainTools = { batch: call, calls: new Map() }
    }
    if (call.callId && call.checkpointNs && /^tools:[^|:]+$/.test(call.checkpointNs)) {
      this.mainTools?.calls.set(call.checkpointNs, call)
    }
  }

  /** Share the values conversion contract without replaying completed tool/subagent effects. */
  resetStreamAttempt(data: Record<string, unknown>): Record<string, unknown> {
    this.mainTools = undefined
    const discarded = new Set(
      Array.isArray(data.discardedMessageIds)
        ? data.discardedMessageIds.filter((id): id is string => typeof id === "string")
        : []
    )
    for (const [key, callId] of this.toolCallChunkIndexToId) {
      const messageId = key.slice(0, key.lastIndexOf(":"))
      if (!discarded.has(messageId)) continue
      this.toolCallChunkIndexToId.delete(key)
      this.accumulatedToolCalls.delete(callId)
    }
    return {
      ...data,
      discardedMessageIds: [...discarded],
      messages: convertValuesMessages(
        Array.isArray(data.messages) ? (data.messages as SerializedMsg[]) : [],
        0
      ).map((message) => ({
        ...message,
        type: message.role === "assistant" ? "ai" : message.role === "user" ? "human" : message.role
      }))
    }
  }

  /** Convert one raw LangGraph `[mode, data]` chunk into ≥0 standardised events. */
  processChunk(
    mode: string,
    data: unknown,
    options: StreamConverterChunkOptions = {}
  ): SchedulerEvent[] {
    // Owner hint and message id are scoped to a single chunk; clear so they
    // never leak across chunks.
    this.currentSubagentOwnerHint = undefined
    this.currentChunkMessageId = undefined
    if (mode === "messages") return this.processMessages(data)
    if (mode === "values") return this.processValues(data, options)
    return []
  }

  // -- messages mode --------------------------------------------------------

  private processMessages(data: unknown): SchedulerEvent[] {
    const events: SchedulerEvent[] = []
    const [msgChunk, metadata] = data as [
      SerializedMsg,
      (
        | {
            langgraph_checkpoint_ns?: string
            checkpoint_ns?: string
            [SUBAGENT_OWNER_METADATA_KEY]?: string
            [STREAM_MESSAGE_CONTENT_MODE_KEY]?: StreamMessageWireMode
            [STREAM_MESSAGE_REASONING_MODE_KEY]?: StreamMessageWireMode
          }
        | undefined
      )
    ]
    if (!msgChunk) return events

    const kwargs = (msgChunk.kwargs || {}) as Record<string, unknown>
    const className = getClassName(msgChunk)

    // Deterministic owner hint stamped by the backend (runtime.ts): the owning
    // `task` tool_call_id (== subagent id). When the subagent is active this
    // attributes the chunk exactly, with no ns/spawn-order heuristic. Scoped to
    // this chunk.
    const ownerHint = metadata?.[SUBAGENT_OWNER_METADATA_KEY]
    const ownerExecutionId = ownerHint
      ? (this.currentSubagentExecutionIdByToolCallId.get(ownerHint) ??
        (this.activeSubagents.has(ownerHint) ? ownerHint : undefined))
      : undefined
    this.currentSubagentOwnerHint =
      ownerExecutionId && this.activeSubagents.has(ownerExecutionId) ? ownerExecutionId : undefined
    // Scope tool-call-chunk stitching to this message so interleaved concurrent
    // subagent streams (all using index 0) never cross-contaminate.
    this.currentChunkMessageId = typeof kwargs.id === "string" ? kwargs.id : undefined

    // Subagent-interior messages carry a checkpoint_ns containing "tools:".
    // Phase 2 (A1'): instead of dropping them, resolve the owning subagent and
    // route the events to its transcript buffer via a `subagentId` tag. The
    // renderer nests these under the `task` card and keeps them out of the main
    // message list. If we cannot attribute the message to a running subagent we
    // fall back to the OLD behaviour (drop) so unowned interior never leaks.
    const ns = metadata?.langgraph_checkpoint_ns || metadata?.checkpoint_ns
    const messageToolCallId =
      className.includes("Tool") && typeof kwargs.tool_call_id === "string"
        ? kwargs.tool_call_id
        : undefined
    // An early main-graph result may arrive while a sibling still runs.
    // Publish only a display hint. The values snapshot owns the actual
    // response, including Bot product cards and delivery side effects.
    const invocation = ns && !ownerHint && className === "ToolMessage"
      ? this.mainTools?.calls.get(ns) : undefined
    if (ns && invocation && invocation.callId === messageToolCallId &&
        !this.taskUuidToSubagentId.has(ns.slice("tools:".length))) {
      this.mainTools?.calls.delete(ns)
      return [{ type: "custom", data: {
        type: "tool_phase", invocation, toolPhase: isToolMessageError(kwargs) ? "failed" : "returned"
      } }]
    }
    const isKnownParentTaskResult =
      !!messageToolCallId &&
      !ownerHint &&
      this.currentSubagentExecutionIdByToolCallId.has(messageToolCallId) &&
      (kwargs.name === "task" ||
        (typeof kwargs.name !== "string" && !(ns && ns.includes("tools:"))))
    const isInterior =
      !!this.currentSubagentOwnerHint || (!!ns && ns.includes("tools:") && !isKnownParentTaskResult)
    let subagentId: string | undefined
    if (isInterior) {
      subagentId = this.resolveSubagentId(ns)
      if (!subagentId) return events // unattributed interior — drop (legacy behaviour)
    }

    if (className.includes("AI")) {
      const rawContent = kwargs.content ?? msgChunk.content
      const content = extractContent(rawContent)
      const contentPresent = typeof rawContent === "string" || Array.isArray(rawContent)
      const contentWireMode = readStreamMessageWireMode(metadata?.[STREAM_MESSAGE_CONTENT_MODE_KEY])
      const reasoningWireMode = readStreamMessageWireMode(
        metadata?.[STREAM_MESSAGE_REASONING_MODE_KEY]
      )
      const reasoningUpdate = readStreamTranscriptReasoning(
        data as unknown[],
        reasoningWireMode ?? "delta",
        Number.POSITIVE_INFINITY
      )
      const reasoning = reasoningUpdate.reasoning ?? ""
      const msgId = kwargs.id as string | undefined
      if (!msgId) return events
      const providerIdentity = getMessageProviderTupleFromMetadata(
        kwargs.additional_kwargs as Record<string, unknown> | undefined
      )

      const toolCalls = this.collectToolCallsForAssistantMessage(
        kwargs.tool_calls,
        kwargs.tool_call_chunks
      )
      const contentSnapshot = contentWireMode === "snapshot" && contentPresent
      const reasoningSnapshot =
        reasoningWireMode === "snapshot" && reasoningUpdate.reasoning !== undefined
      const hasSnapshotUpdate = contentSnapshot || reasoningSnapshot
      if (hasSnapshotUpdate && !subagentId) {
        events.push({
          type: "custom",
          data: {
            type: "coordinator_ai_snapshot_message",
            assistantMessage: {
              id: msgId,
              type: "ai",
              ...providerIdentity,
              ...(contentSnapshot ? { content } : {}),
              ...(reasoningSnapshot ? { reasoning } : {})
            }
          }
        })
      }
      const deltaContent = contentSnapshot && !subagentId ? "" : content
      const deltaReasoning = reasoningSnapshot && !subagentId ? "" : reasoning
      if (deltaContent || deltaReasoning || toolCalls.length || (subagentId && hasSnapshotUpdate)) {
        events.push({
          type: "message-delta",
          id: msgId,
          content: deltaContent,
          ...providerIdentity,
          ...(deltaReasoning || (subagentId && reasoningSnapshot)
            ? { reasoning: deltaReasoning }
            : {}),
          ...(contentWireMode && contentPresent && (subagentId || !contentSnapshot)
            ? { contentMode: contentWireMode }
            : {}),
          ...(reasoningWireMode &&
          reasoningUpdate.reasoning !== undefined &&
          (subagentId || !reasoningSnapshot)
            ? { reasoningMode: reasoningWireMode }
            : {}),
          ...(toolCalls.length ? { toolCalls } : {}),
          ...(subagentId ? { subagentId } : {})
        })
      }

      if (subagentId) {
        if (content || contentSnapshot) {
          const previousAssistant = this.subagentLatestAssistantByExecutionId.get(subagentId)
          this.subagentLatestAssistantByExecutionId.set(subagentId, {
            messageId: msgId,
            content:
              previousAssistant?.messageId === msgId && !contentSnapshot
                ? contentWireMode === "delta"
                  ? previousAssistant.content + content
                  : mergeStreamingReasoning(previousAssistant.content, content)
                : content
          })
        }
        // Interior AI message: treat task tool_calls as activity only (do NOT
        // register nested subagents — avoids recursion noise). Refresh the card
        // status with the latest interior tool name + heartbeat.
        const sa = this.activeSubagents.get(subagentId)
        if (sa) {
          const previousTool = sa.currentTool
          const latestToolName = toolCalls
            .map((tc) => tc.name)
            .filter((name): name is string => typeof name === "string")
            .pop()
          if (latestToolName) sa.currentTool = latestToolName
          sa.lastActivityAt = new Date().toISOString()
          if (latestToolName && latestToolName !== previousTool) {
            events.push(
              this.subagentPatchEvent(subagentId, {
                currentTool: latestToolName,
                lastActivityAt: sa.lastActivityAt
              })
            )
          }
        }
      } else {
        // Main-flow only: detect new subagents and emit token usage. Neither of
        // these must ever be driven by interior messages (AC-A6, no recursion).
        if (toolCalls.length) {
          for (let toolCallIndex = 0; toolCallIndex < toolCalls.length; toolCallIndex += 1) {
            const tc = toolCalls[toolCallIndex]
            if (tc.name === "task" && tc.id) {
              const registration = this.registerSubagent(tc.id, tc.args || {}, msgId)
              if (registration.created || registration.updated) {
                events.push(this.subagentCustomEvent())
              }
              const promptEvent = this.createSubagentPromptEvent(
                registration.executionId,
                tc.id,
                tc.args || {},
                msgId
              )
              if (promptEvent) events.push(promptEvent)
            }
          }
        }

        // Token usage — main-flow only so subagent usage isn't double-counted.
        const usageMeta = getUsageMetadata(kwargs)
        if (usageMeta && typeof usageMeta.input_tokens === "number" && usageMeta.input_tokens > 0) {
          const details = usageMeta.input_token_details as
            | { cache_read?: number; cache_creation?: number }
            | undefined
          events.push({
            type: "custom",
            data: {
              type: "token_usage",
              usage: {
                inputTokens: usageMeta.input_tokens,
                outputTokens: usageMeta.output_tokens || 0,
                totalTokens: usageMeta.total_tokens || 0,
                cacheReadTokens: details?.cache_read,
                cacheCreationTokens: details?.cache_creation
              }
            }
          })
        }
      }
    }

    // Tool result messages
    if (className.includes("Tool") && kwargs.tool_call_id) {
      const content = extractContent(kwargs.content ?? msgChunk.content)
      const msgId = (kwargs.id as string) || `tool-${kwargs.tool_call_id}`
      events.push({
        type: "tool-message",
        id: msgId,
        content,
        toolCallId: kwargs.tool_call_id as string,
        name: kwargs.name as string | undefined,
        ...(isToolMessageError(kwargs) ? { isError: true } : {}),
        ...(subagentId ? { subagentId } : {})
      })

      if (subagentId) {
        // Interior tool result — heartbeat only. The subagent record's
        // completion is driven exclusively by the main-flow `task` result below.
        const sa = this.activeSubagents.get(subagentId)
        if (sa) {
          sa.lastActivityAt = new Date().toISOString()
        }
      } else if (kwargs.tool_call_id) {
        // Main-flow subagent completion.
        const rawToolCallId = kwargs.tool_call_id as string
        const resultMessageId = typeof kwargs.id === "string" ? kwargs.id : msgId
        const isError = isToolMessageError(kwargs)
        const status = typeof kwargs.status === "string" ? kwargs.status : undefined
        const resultIdentity = this.buildSubagentTaskResultIdentity(
          rawToolCallId,
          resultMessageId,
          content,
          status,
          isError
        )
        const mappedExecutionId = this.subagentTaskResultExecutionIdByIdentity.get(resultIdentity)
        const executionId =
          (mappedExecutionId && this.activeSubagents.has(mappedExecutionId)
            ? mappedExecutionId
            : undefined) ?? this.currentSubagentExecutionIdByToolCallId.get(rawToolCallId)
        if (executionId) {
          this.subagentTaskResultExecutionIdByIdentity.set(resultIdentity, executionId)
        }
        if (executionId) {
          events.push(
            ...this.processSubagentTaskResult(executionId, content, status, isError, true)
          )
        }
      }
    }

    return events
  }

  /**
   * Resolve the owning subagent id for an interior chunk. Strategy:
   *   (0) backend-stamped owner hint → exact, concurrency-safe (preferred);
   *   (a) ns contains a running subagent's toolCallId literally → that subagent;
   *   (b) exactly one running subagent → that subagent (unambiguous);
   *   (c) map stable LangGraph task UUID (from ns) to earliest unattributed subagent
   *       by spawn order; cache for all subsequent chunks with the same task UUID.
   */
  private resolveSubagentId(ns?: string): string | undefined {
    const taskUuid = ns ? extractTaskUuid(ns) : undefined
    const cached = taskUuid ? this.taskUuidToSubagentId.get(taskUuid) : undefined
    // A UUID pinned before a raw task-ID reuse is stronger than the backend's
    // raw owner hint, which necessarily points at only the latest execution.
    if (cached && this.activeSubagents.has(cached)) return cached

    // tier (0): deterministic backend-stamped owner for this chunk. Pin its
    // checkpoint UUID on first sight so late chunks survive raw-ID reuse.
    if (this.currentSubagentOwnerHint) {
      if (taskUuid) this.taskUuidToSubagentId.set(taskUuid, this.currentSubagentOwnerHint)
      return this.currentSubagentOwnerHint
    }

    if (this.runningSubagentIds.size === 0) return undefined

    // tier (a): ns embeds the toolCallId literally (legacy/direct format)
    if (ns) {
      for (const executionId of this.runningSubagentIds) {
        const sa = this.activeSubagents.get(executionId)
        if (!sa) continue
        if (sa.toolCallId && ns.includes(sa.toolCallId)) return sa.id
      }
    }

    // tier (b): sole running subagent — unambiguous
    if (this.runningSubagentIds.size === 1) {
      return this.runningSubagentIds.values().next().value as string
    }

    // tier (c): extract the stable task UUID from the ns ("tools:{uuid}|...")
    // and assign it to the earliest unattributed running subagent on first encounter.
    if (taskUuid) {
      const attributed = new Set(this.taskUuidToSubagentId.values())
      const unattributed = Array.from(this.runningSubagentIds)
        .flatMap((executionId) => {
          const subagent = this.activeSubagents.get(executionId)
          return subagent && !attributed.has(executionId) ? [subagent] : []
        })
        .sort((a, b) => (a.spawnIndex ?? 0) - (b.spawnIndex ?? 0))
      if (unattributed.length > 0) {
        this.taskUuidToSubagentId.set(taskUuid, unattributed[0].id)
        return unattributed[0].id
      }
    }

    return undefined
  }

  private resetValuesParentOccurrences(): void {
    this.valuesParentOccurrenceCounts.clear()
    this.valuesParentOccurrenceByMessageIndex.clear()
    this.valuesIdlessParentOccurrence = 0
  }

  private resolveValuesParentOccurrence(
    message: SerializedMsg,
    absoluteMessageIndex: number
  ): { parentMessageId?: string; parentOccurrence: number } {
    const kwargs = (message.kwargs || {}) as Record<string, unknown>
    const parentMessageId = typeof kwargs.id === "string" ? kwargs.id : undefined
    const existing = this.valuesParentOccurrenceByMessageIndex.get(absoluteMessageIndex)
    if (existing && existing.parentMessageId === parentMessageId) return existing

    const additionalKwargs =
      kwargs.additional_kwargs &&
      typeof kwargs.additional_kwargs === "object" &&
      !Array.isArray(kwargs.additional_kwargs)
        ? (kwargs.additional_kwargs as Record<string, unknown>)
        : undefined
    const providerOccurrence =
      getMessageProviderTupleFromMetadata(additionalKwargs)?.provider_occurrence
    let parentOccurrence: number
    if (providerOccurrence) {
      parentOccurrence = providerOccurrence
      if (parentMessageId) {
        this.valuesParentOccurrenceCounts.set(
          parentMessageId,
          Math.max(this.valuesParentOccurrenceCounts.get(parentMessageId) ?? 0, parentOccurrence)
        )
      }
    } else if (parentMessageId) {
      parentOccurrence = (this.valuesParentOccurrenceCounts.get(parentMessageId) ?? 0) + 1
      this.valuesParentOccurrenceCounts.set(parentMessageId, parentOccurrence)
    } else {
      this.valuesIdlessParentOccurrence += 1
      parentOccurrence = this.valuesIdlessParentOccurrence
    }
    const resolved = { parentMessageId, parentOccurrence }
    this.valuesParentOccurrenceByMessageIndex.set(absoluteMessageIndex, resolved)
    return resolved
  }

  private adoptLiveSubagentExecution(toolCallId: string, persistedInvocationScope: string): void {
    const invocationKey = JSON.stringify([toolCallId, persistedInvocationScope])
    if (this.subagentExecutionIdByInvocation.has(invocationKey)) return
    const liveExecutionId = (this.liveSubagentExecutionIdsByToolCallId.get(toolCallId) ?? [])
      .filter((executionId) => !this.mappedSubagentExecutionIds.has(executionId))
      .at(-1)
    if (liveExecutionId) {
      this.subagentExecutionIdByInvocation.set(invocationKey, liveExecutionId)
      this.mappedSubagentExecutionIds.add(liveExecutionId)
    }
  }

  private processIncrementalValuesMessages(
    messages: readonly SerializedMsg[],
    messageIndexOffset: number
  ): SchedulerEvent[] {
    const events: SchedulerEvent[] = []
    let subagentStateChanged = false

    for (let messageIndex = 0; messageIndex < messages.length; messageIndex += 1) {
      const message = messages[messageIndex]
      const kwargs = (message.kwargs || {}) as Record<string, unknown>
      const className = getClassName(message)
      const absoluteMessageIndex = messageIndexOffset + messageIndex

      if (className.includes("AI") && Array.isArray(kwargs.tool_calls)) {
        const toolCalls = kwargs.tool_calls as ToolCallLike[]
        const { parentMessageId, parentOccurrence } = this.resolveValuesParentOccurrence(
          message,
          absoluteMessageIndex
        )
        for (let toolCallIndex = 0; toolCallIndex < toolCalls.length; toolCallIndex += 1) {
          const toolCall = toolCalls[toolCallIndex]
          if (toolCall.name !== "task" || !toolCall.id) continue
          const persistedInvocationScope = buildSubagentTaskInvocationIdentity({
            parentMessageId,
            parentOccurrence,
            parentContent: kwargs.content ?? message.content,
            parentToolCalls: toolCalls,
            taskToolCallId: toolCall.id,
            taskToolCallIndex: toolCallIndex,
            taskArgs: toolCall.args
          })
          this.adoptLiveSubagentExecution(toolCall.id, persistedInvocationScope)
          const registration = this.registerSubagent(
            toolCall.id,
            toolCall.args || {},
            parentMessageId || `values-message-${absoluteMessageIndex}`,
            persistedInvocationScope
          )
          subagentStateChanged ||= registration.created || registration.updated
          const promptEvent = this.createSubagentPromptEvent(
            registration.executionId,
            toolCall.id,
            toolCall.args || {},
            persistedInvocationScope
          )
          if (promptEvent) events.push(promptEvent)
        }
      }

      if (className.includes("Tool") && typeof kwargs.tool_call_id === "string") {
        const rawToolCallId = kwargs.tool_call_id
        const content = extractContent(kwargs.content ?? message.content)
        const resultMessageId =
          (typeof kwargs.id === "string" && kwargs.id) || `values-tool-${absoluteMessageIndex}`
        const isError = isToolMessageError(kwargs)
        const status = typeof kwargs.status === "string" ? kwargs.status : undefined
        const resultIdentity = this.buildSubagentTaskResultIdentity(
          rawToolCallId,
          resultMessageId,
          content,
          status,
          isError
        )
        const mappedExecutionId = this.subagentTaskResultExecutionIdByIdentity.get(resultIdentity)
        const executionId =
          (mappedExecutionId && this.activeSubagents.has(mappedExecutionId)
            ? mappedExecutionId
            : undefined) ?? this.currentSubagentExecutionIdByToolCallId.get(rawToolCallId)
        if (executionId) {
          this.subagentTaskResultExecutionIdByIdentity.set(resultIdentity, executionId)
          const resultEvents = this.processSubagentTaskResult(
            executionId,
            content,
            status,
            isError,
            false
          )
          subagentStateChanged ||= resultEvents.length > 0
          events.push(...resultEvents)
        }
      }
    }

    if (subagentStateChanged && this.activeSubagents.size > 0) {
      events.push(this.subagentCustomEvent())
    }
    return events
  }

  // -- values mode ----------------------------------------------------------

  /** The runtime persisted this boundary before the next model call. Paint it
   * in that order, rather than waiting for the run's final history reload. */
  processCurrentRunUserInjected(data: Record<string, unknown>): SchedulerEvent[] {
    const events: SchedulerEvent[] = []
    if (typeof data.completedAssistantId === "string" && data.completedAssistantId) {
      events.push({
        type: "custom",
        data: {
          type: "coordinator_ai_snapshot_message",
          assistantMessage: {
            id: data.completedAssistantId,
            type: "ai",
            content: extractContent(data.completedAssistantContent),
            ...(typeof data.providerSourceId === "string" &&
            Number.isInteger(data.providerOccurrence) &&
            Number(data.providerOccurrence) > 0
              ? {
                  provider_source_id: data.providerSourceId,
                  provider_occurrence: data.providerOccurrence
                }
              : {})
          }
        }
      })
    }
    const messages = (Array.isArray(data.messages) ? data.messages : []).flatMap((message) =>
      message && typeof message.id === "string" && message.id && typeof message.content === "string"
        ? [{ id: message.id, role: "user" as const, content: message.content }]
        : []
    )
    if (messages.length) events.push({ type: "turn-messages", messages })
    return events
  }

  private processValues(data: unknown, options: StreamConverterChunkOptions): SchedulerEvent[] {
    const events: SchedulerEvent[] = []
    const subagentSnapshotVersionBefore = this.subagentSnapshotVersion
    const messageIndexOffset = Math.max(0, options.valuesMessageIndexOffset ?? 0)
    const state = data as {
      messages?: SerializedMsg[]
      todos?: Array<{ id?: string; content?: string; status?: string }>
      files?: Record<string, unknown> | Array<{ path: string; is_dir?: boolean; size?: number }>
      workspacePath?: string
      __interrupt__?: Array<{
        value?: {
          actionRequests?: Array<{
            name: string
            id: string
            args: Record<string, unknown>
          }>
          reviewConfigs?: Array<{ actionName: string; allowedDecisions: string[] }>
        }
      }>
    }

    // Incremental values frames are guaranteed by the run-scoped serializer
    // not to cross a task/subagent boundary. Convert only the supplied suffix;
    // the renderer merges these messages by stable ID into its durable turn.
    if (
      state?.messages &&
      Array.isArray(state.messages) &&
      options.valuesSnapshotKind !== undefined &&
      options.valuesSnapshotKind !== "full"
    ) {
      events.push(...this.processIncrementalValuesMessages(state.messages, messageIndexOffset))
      const converted = convertValuesMessages(state.messages, messageIndexOffset)
      if (converted.length > 0) {
        events.push({
          type: options.valuesSnapshotScope === "turn" ? "turn-messages" : "full-messages",
          messages: converted
        })
      }
    }

    // A complete snapshot performs the conservative subagent reconciliation.
    if (
      state?.messages &&
      Array.isArray(state.messages) &&
      (options.valuesSnapshotKind === undefined || options.valuesSnapshotKind === "full")
    ) {
      this.resetValuesParentOccurrences()
      let subagentScanStartIndex = 0
      if (this.valuesTurnUserMessageId) {
        const currentTurnUserIndex = state.messages.findLastIndex((message) => {
          const kwargs = (message.kwargs || {}) as Record<string, unknown>
          return (
            getClassName(message).includes("Human") && kwargs.id === this.valuesTurnUserMessageId
          )
        })
        // A ChatX converter is scoped to one inbound turn. If its user marker
        // is not present yet, do not reinterpret older checkpoint tasks as new
        // work for the current turn.
        subagentScanStartIndex =
          currentTurnUserIndex >= 0 ? currentTurnUserIndex + 1 : state.messages.length
      }
      const snapshotExecutionIdByToolCallId = new Map<string, string>()
      const persistedInvocationScopeByLocation = new Map<string, string>()
      const persistedInvocationScopesByToolCallId = new Map<string, string[]>()
      for (let messageIndex = 0; messageIndex < state.messages.length; messageIndex += 1) {
        const message = state.messages[messageIndex]
        const kwargs = (message.kwargs || {}) as Record<string, unknown>
        if (!getClassName(message).includes("AI")) continue
        const parentMessageId = typeof kwargs.id === "string" ? kwargs.id : undefined
        const { parentOccurrence } = this.resolveValuesParentOccurrence(
          message,
          messageIndexOffset + messageIndex
        )
        if (messageIndex < subagentScanStartIndex || !Array.isArray(kwargs.tool_calls)) continue
        const toolCalls = kwargs.tool_calls as ToolCallLike[]
        for (let toolCallIndex = 0; toolCallIndex < toolCalls.length; toolCallIndex += 1) {
          const toolCall = toolCalls[toolCallIndex]
          if (toolCall.name !== "task" || !toolCall.id) continue
          const persistedInvocationScope = buildSubagentTaskInvocationIdentity({
            parentMessageId,
            parentOccurrence,
            parentContent: kwargs.content ?? message.content,
            parentToolCalls: toolCalls,
            taskToolCallId: toolCall.id,
            taskToolCallIndex: toolCallIndex,
            taskArgs: toolCall.args
          })
          persistedInvocationScopeByLocation.set(
            `${messageIndex}:${toolCallIndex}`,
            persistedInvocationScope
          )
          const scopes = persistedInvocationScopesByToolCallId.get(toolCall.id) ?? []
          scopes.push(persistedInvocationScope)
          persistedInvocationScopesByToolCallId.set(toolCall.id, scopes)
        }
      }
      for (const [toolCallId, persistedScopes] of persistedInvocationScopesByToolCallId) {
        const liveExecutionIds = (
          this.liveSubagentExecutionIdsByToolCallId.get(toolCallId) ?? []
        ).filter((executionId) => !this.mappedSubagentExecutionIds.has(executionId))
        const adoptionCount = Math.min(liveExecutionIds.length, persistedScopes.length)
        const executionsToAdopt = liveExecutionIds.slice(-adoptionCount)
        const scopesToAdopt = persistedScopes.slice(-adoptionCount)
        for (let index = 0; index < adoptionCount; index += 1) {
          const invocationKey = JSON.stringify([toolCallId, scopesToAdopt[index]])
          if (
            this.subagentExecutionIdByInvocation.get(invocationKey) !== executionsToAdopt[index]
          ) {
            this.subagentExecutionIdByInvocation.set(invocationKey, executionsToAdopt[index])
            this.subagentSnapshotVersion += 1
          }
          this.mappedSubagentExecutionIds.add(executionsToAdopt[index])
        }
      }

      for (
        let messageIndex = subagentScanStartIndex;
        messageIndex < state.messages.length;
        messageIndex += 1
      ) {
        const msg = state.messages[messageIndex]
        const kw = (msg.kwargs || {}) as Record<string, unknown>
        const cn = getClassName(msg)

        if (cn.includes("AI") && kw.tool_calls) {
          const parentMessageId = typeof kw.id === "string" ? kw.id : undefined
          const toolCalls = kw.tool_calls as Array<{
            id?: string
            name?: string
            args?: Record<string, unknown>
          }>
          for (let toolCallIndex = 0; toolCallIndex < toolCalls.length; toolCallIndex += 1) {
            const tc = toolCalls[toolCallIndex]
            if (tc.name === "task" && tc.id) {
              const persistedInvocationScope =
                persistedInvocationScopeByLocation.get(`${messageIndex}:${toolCallIndex}`) ??
                buildSubagentTaskInvocationIdentity({
                  parentMessageId,
                  parentOccurrence: 1,
                  parentContent: kw.content ?? msg.content,
                  parentToolCalls: toolCalls,
                  taskToolCallId: tc.id,
                  taskToolCallIndex: toolCallIndex,
                  taskArgs: tc.args
                })
              const registration = this.registerSubagent(
                tc.id,
                tc.args || {},
                (typeof kw.id === "string" && kw.id) ||
                  `values-message-${messageIndexOffset + messageIndex}`,
                persistedInvocationScope
              )
              const executionId = this.currentSubagentExecutionIdByToolCallId.get(tc.id)
              if (executionId) snapshotExecutionIdByToolCallId.set(tc.id, executionId)
              const promptEvent = this.createSubagentPromptEvent(
                registration.executionId,
                tc.id,
                tc.args || {},
                persistedInvocationScope
              )
              if (promptEvent) events.push(promptEvent)
            }
          }
        }

        if (cn.includes("Tool") && kw.tool_call_id) {
          const rawToolCallId = kw.tool_call_id as string
          const content = extractContent(kw.content ?? msg.content)
          const resultMessageId =
            (typeof kw.id === "string" && kw.id) ||
            `values-tool-${messageIndexOffset + messageIndex}`
          const isError = isToolMessageError(kw)
          const status = typeof kw.status === "string" ? kw.status : undefined
          const resultIdentity = this.buildSubagentTaskResultIdentity(
            rawToolCallId,
            resultMessageId,
            content,
            status,
            isError
          )
          const mappedExecutionId = this.subagentTaskResultExecutionIdByIdentity.get(resultIdentity)
          const executionId =
            snapshotExecutionIdByToolCallId.get(rawToolCallId) ??
            (mappedExecutionId && this.activeSubagents.has(mappedExecutionId)
              ? mappedExecutionId
              : undefined) ??
            this.currentSubagentExecutionIdByToolCallId.get(rawToolCallId)
          if (executionId) {
            this.subagentTaskResultExecutionIdByIdentity.set(resultIdentity, executionId)
            events.push(
              ...this.processSubagentTaskResult(executionId, content, status, isError, false)
            )
          }
        }
      }

      if (
        this.activeSubagents.size > 0 &&
        this.subagentSnapshotVersion !== subagentSnapshotVersionBefore
      ) {
        events.push(this.subagentCustomEvent())
      }

      // Convert messages to our format
      const converted = convertValuesMessages(state.messages, messageIndexOffset)

      events.push({
        type: options.valuesSnapshotScope === "turn" ? "turn-messages" : "full-messages",
        messages: converted
      })
    }

    // Todos
    if (state?.todos !== undefined) {
      events.push({ type: "todos", todos: state.todos || [] })
    }

    // Workspace files + path — match electron-transport: only emit when real files exist
    if (state?.files) {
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
          type: "custom",
          data: { type: "workspace", files: filesList, path: state.workspacePath || "/" }
        })
      }
    }

    // Interrupt (defensive — HITL is currently disabled for scheduler)
    if (state?.__interrupt__?.length) {
      const interruptValue = state.__interrupt__[0]?.value
      const actionRequests = interruptValue?.actionRequests
      const reviewConfigs = interruptValue?.reviewConfigs
      if (actionRequests?.length) {
        const first = actionRequests[0]
        const rc = reviewConfigs?.find((r) => r.actionName === first.name)
        events.push({
          type: "custom",
          data: {
            type: "interrupt",
            request: {
              id: first.id || crypto.randomUUID(),
              tool_call: { id: first.id, name: first.name, args: first.args || {} },
              allowed_decisions: rc?.allowedDecisions || ["approve", "reject", "edit"]
            }
          }
        })
      }
    }

    return events
  }

  // -- subagent helpers -----------------------------------------------------

  private collectToolCallsForAssistantMessage(
    rawToolCalls: unknown,
    rawToolCallChunks: unknown
  ): ToolCallLike[] {
    const toolCallChunks = Array.isArray(rawToolCallChunks)
      ? (rawToolCallChunks as ToolCallChunkLike[])
      : []
    if (toolCallChunks.length) {
      this.accumulateToolCallChunks(toolCallChunks)
    }

    const byId = new Map<string, ToolCallLike>()
    const anonymous: ToolCallLike[] = []
    const toolCalls = Array.isArray(rawToolCalls) ? (rawToolCalls as ToolCallLike[]) : []
    for (const toolCall of this.hydrateToolCallsWithAccumulatedArgs(toolCalls)) {
      if (toolCall.id) {
        byId.set(toolCall.id, toolCall)
      } else {
        anonymous.push(toolCall)
      }
    }

    for (const toolCall of this.completedToolCallsFromAccumulatedChunks(toolCallChunks)) {
      if (toolCall.id) byId.set(toolCall.id, toolCall)
    }

    return [...anonymous, ...Array.from(byId.values())]
  }

  private hydrateToolCallsWithAccumulatedArgs(toolCalls: ToolCallLike[]): ToolCallLike[] {
    return toolCalls.map((toolCall) => {
      if (toolCall.args && Object.keys(toolCall.args).length > 0) return toolCall
      const completed = this.parseAccumulatedToolCall(toolCall.id)
      if (!completed) return toolCall
      return {
        ...toolCall,
        name: toolCall.name || completed.name,
        args: completed.args
      }
    })
  }

  private completedToolCallsFromAccumulatedChunks(chunks: ToolCallChunkLike[]): ToolCallLike[] {
    const completed: ToolCallLike[] = []
    const seen = new Set<string>()
    for (const chunk of chunks) {
      const id = this.resolveToolCallChunkId(chunk)
      if (!id || seen.has(id)) continue
      seen.add(id)
      const parsed = this.parseAccumulatedToolCall(id)
      if (parsed) completed.push(parsed)
    }
    return completed
  }

  /**
   * Resolve a tool-call chunk's stable id. First chunks carry id+index (record
   * the mapping); id-less continuation chunks resolve their id from the index.
   */
  private resolveToolCallChunkId(chunk: ToolCallChunkLike): string | undefined {
    const msgId = this.currentChunkMessageId
    const key =
      msgId !== undefined && typeof chunk.index === "number" ? `${msgId}:${chunk.index}` : undefined
    if (chunk.id) {
      if (key) this.toolCallChunkIndexToId.set(key, chunk.id)
      return chunk.id
    }
    if (key) return this.toolCallChunkIndexToId.get(key)
    return undefined
  }

  private parseAccumulatedToolCall(
    toolCallId?: string
  ): { id: string; name: string; args: Record<string, unknown> } | null {
    if (!toolCallId) return null
    const accumulated = this.accumulatedToolCalls.get(toolCallId)
    if (!accumulated?.name || !accumulated.parsedArgs) return null
    return { id: accumulated.id, name: accumulated.name, args: accumulated.parsedArgs }
  }

  private accumulateToolCallChunks(chunks: ToolCallChunkLike[]): void {
    for (const chunk of chunks) {
      // Resolve id via index so id-less continuation chunks (args fragments)
      // stitch onto the tool call started by the first chunk.
      const id = this.resolveToolCallChunkId(chunk)
      if (!id) continue

      let accumulated = this.accumulatedToolCalls.get(id)
      if (!accumulated) {
        accumulated = createAccumulatedToolCall(id, chunk.name || "")
        this.accumulatedToolCalls.set(id, accumulated)
      }

      if (chunk.name) accumulated.name = chunk.name
      const wireMode = readStreamMessageWireMode(chunk[STREAM_TOOL_CALL_ARGS_MODE_KEY])
      if (typeof chunk.args === "string" && (chunk.args.length > 0 || wireMode === "snapshot")) {
        if (wireMode === "snapshot") {
          resetAccumulatedToolCallArgs(accumulated, chunk.args)
        } else {
          const previousArgs = accumulated.args
          const mergedArgs = mergeStreamToolCallArgs(previousArgs, chunk.args, wireMode ?? "auto")
          if (mergedArgs !== previousArgs) {
            const fragment =
              wireMode !== "delta" &&
              previousArgs.length > 0 &&
              chunk.args.length > previousArgs.length &&
              chunk.args.startsWith(previousArgs)
                ? chunk.args.slice(previousArgs.length)
                : chunk.args
            accumulated.args = mergedArgs
            scanAccumulatedToolCallJson(accumulated, fragment)
          }
        }
        parseCompletedAccumulatedToolCall(accumulated)
      }
    }
  }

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
        parentMessageId: `${this.runScope}:${parentMessageId}`,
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
    }
    const current = this.liveSubagentInvocationByParentTask.get(parentTaskKey)!
    return {
      key: JSON.stringify([toolCallId, current.invocationScope]),
      invocationScope: current.invocationScope
    }
  }

  private buildSubagentExecutionId(toolCallId: string, invocationScope: string): string {
    const scopedIdentity = buildSubagentTaskInvocationIdentity({
      parentMessageId: `${this.runScope}:${invocationScope}`,
      parentOccurrence: 0,
      parentContent: null,
      parentToolCalls: [],
      taskToolCallId: toolCallId,
      taskToolCallIndex: 0,
      taskArgs: null
    })
    return `${toolCallId}::invocation-${scopedIdentity}`
  }

  private registerSubagent(
    toolCallId: string,
    args: Record<string, unknown>,
    parentMessageId: string,
    persistedInvocationScope?: string
  ): { executionId: string; created: boolean; updated: boolean } {
    // Args are deliberately excluded from live identity: providers commonly
    // emit the same task first with `{}` and hydrate them in a later chunk.
    const liveInvocation = persistedInvocationScope
      ? undefined
      : this.resolveLiveSubagentInvocationScope(toolCallId, parentMessageId)
    const effectiveInvocationScope = liveInvocation?.invocationScope ?? persistedInvocationScope!
    const invocationKey =
      liveInvocation?.key ?? JSON.stringify([toolCallId, effectiveInvocationScope])
    const invocationMap = persistedInvocationScope
      ? this.subagentExecutionIdByInvocation
      : this.liveSubagentExecutionIdByInvocation
    const observedLive = !persistedInvocationScope || this.valuesTurnUserMessageId !== undefined
    let executionId = invocationMap.get(invocationKey)
    if (!executionId) {
      executionId = this.buildSubagentExecutionId(toolCallId, effectiveInvocationScope)
      invocationMap.set(invocationKey, executionId)
      if (persistedInvocationScope) this.mappedSubagentExecutionIds.add(executionId)
      if (liveInvocation) {
        const parentTaskKey = JSON.stringify([parentMessageId, toolCallId])
        const liveState = this.liveSubagentInvocationByParentTask.get(parentTaskKey)
        if (liveState) liveState.executionId = executionId
        const liveExecutions = this.liveSubagentExecutionIdsByToolCallId.get(toolCallId) ?? []
        if (!liveExecutions.includes(executionId)) liveExecutions.push(executionId)
        this.liveSubagentExecutionIdsByToolCallId.set(toolCallId, liveExecutions)
      }
    }
    this.currentSubagentExecutionIdByToolCallId.set(toolCallId, executionId)
    const existing = this.activeSubagents.get(executionId)
    if (existing) {
      let updated = false
      if (observedLive && existing.observedLive !== true) {
        existing.observedLive = true
        updated = true
      }
      const hydratedSubagentType =
        typeof args.subagent_type === "string" && args.subagent_type
          ? args.subagent_type
          : undefined
      const hydratedDescription =
        (typeof args.description === "string" && args.description) ||
        (typeof args.prompt === "string" && args.prompt) ||
        undefined
      if (hydratedSubagentType) {
        updated ||=
          existing.subagentType !== hydratedSubagentType ||
          existing.name !== formatSubagentName(hydratedSubagentType)
        existing.subagentType = hydratedSubagentType
        existing.name = formatSubagentName(hydratedSubagentType)
      }
      const boundedDescription = hydratedDescription
        ? projectSubagentDescription(hydratedDescription)
        : undefined
      if (boundedDescription && existing.description !== boundedDescription) {
        existing.description = boundedDescription
        updated = true
      }
      if (updated) this.subagentSnapshotVersion += 1
      return { executionId, created: false, updated }
    }
    const subType = (args.subagent_type as string) || "general-purpose"
    this.activeSubagents.set(executionId, {
      id: executionId,
      toolCallId,
      name: formatSubagentName(subType),
      description: projectSubagentDescription(
        (args.description as string) || (args.prompt as string) || ""
      ),
      status: "running",
      startedAt: new Date(),
      subagentType: subType,
      spawnIndex: this.subagentSpawnCounter++,
      ...(observedLive && { observedLive: true })
    })
    this.runningSubagentIds.add(executionId)
    this.subagentSnapshotVersion += 1
    return { executionId, created: true, updated: false }
  }

  private createSubagentPromptEvent(
    executionId: string,
    rawToolCallId: string,
    args: Record<string, unknown>,
    invocationScope: string
  ): SchedulerEvent | null {
    const prompt =
      (typeof args.prompt === "string" && args.prompt.trim() && args.prompt) ||
      (typeof args.description === "string" && args.description.trim() && args.description) ||
      ""
    if (!prompt) return null
    const registeredSubagent = this.activeSubagents.get(executionId)
    const promptSignature = JSON.stringify([
      rawToolCallId,
      prompt,
      invocationScope,
      registeredSubagent?.name ?? "",
      registeredSubagent?.description ?? "",
      registeredSubagent?.subagentType ?? ""
    ])
    if (this.subagentPromptSignatureByExecutionId.get(executionId) === promptSignature) {
      return null
    }
    this.subagentPromptSignatureByExecutionId.set(executionId, promptSignature)
    return {
      type: "custom",
      data: {
        type: "subagent_transcript_message",
        subagentId: executionId,
        subagentMessage: {
          id: `subagent-prompt-${executionId}`,
          role: "user",
          content: prompt,
          subagent_tool_call_id: rawToolCallId,
          subagent_invocation_scope: invocationScope,
          subagent_prompt_fingerprint: this.fingerprintSubagentTranscriptContent(prompt),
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

  private fingerprintSubagentTranscriptContent(content: string): string {
    return fingerprintTranscriptContent(content)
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

  private createSubagentFinalEvent(
    executionId: string,
    content: string,
    status: string | undefined,
    isError: boolean
  ): SchedulerEvent | null {
    const candidate = this.subagentLatestAssistantByExecutionId.get(executionId)
    const inputHasVisibleContent = /\S/.test(content)
    const finalContent = inputHasVisibleContent
      ? content
      : isError
        ? ""
        : (candidate?.content ?? "")
    const candidateIsCompatible =
      !!candidate && this.isCompatibleSubagentFinalContent(candidate.content, finalContent)
    const replacedMessageId =
      candidate && (!isError || candidateIsCompatible) ? candidate.messageId : undefined
    const contentFingerprint = this.fingerprintSubagentTranscriptContent(finalContent)
    const reasoningFingerprint = this.fingerprintSubagentTranscriptContent("")
    const signature = buildSubagentFinalSignature({
      isError,
      status,
      contentFingerprint,
      reasoningFingerprint
    })
    const contentSignatureKey = `content:${executionId}`
    const replacementSignatureKey = replacedMessageId
      ? `replacement:${executionId}:${replacedMessageId}`
      : undefined
    const contentIsKnown =
      this.subagentFinalSignatureByExecutionId.get(contentSignatureKey) === signature
    const replacementIsKnown =
      !replacementSignatureKey ||
      this.subagentFinalSignatureByExecutionId.get(replacementSignatureKey) === signature
    if (contentIsKnown && replacementIsKnown) return null
    this.subagentFinalSignatureByExecutionId.set(contentSignatureKey, signature)
    if (replacementSignatureKey) {
      this.subagentFinalSignatureByExecutionId.set(replacementSignatureKey, signature)
    }
    return {
      type: "custom",
      data: {
        type: "subagent_transcript_message",
        subagentId: executionId,
        subagentMessage: {
          id: `subagent-final-${executionId}`,
          role: "assistant",
          content: finalContent,
          subagent_content_fingerprint: contentFingerprint,
          subagent_reasoning_fingerprint: reasoningFingerprint,
          content_priority: 1,
          content_is_projection: false,
          content_full_length: finalContent.length,
          ...(replacedMessageId && { replaces_message_id: replacedMessageId }),
          ...(status && { status }),
          ...(isError && { is_error: true }),
          created_at: new Date()
        }
      }
    }
  }

  private processSubagentTaskResult(
    executionId: string,
    content: string,
    status: string | undefined,
    isError: boolean,
    emitSubagentEvent: boolean
  ): SchedulerEvent[] {
    const events: SchedulerEvent[] = []
    const subagent = this.activeSubagents.get(executionId)
    const ignoresStaleSuccess = subagent?.status === "failed" && !isError
    if (!ignoresStaleSuccess) {
      const finalEvent = this.createSubagentFinalEvent(executionId, content, status, isError)
      if (finalEvent) events.push(finalEvent)
    }
    if (!subagent) return events

    const previousStatus = subagent.status
    const nextStatus = isError
      ? "failed"
      : previousStatus === "failed" || previousStatus === "completed"
        ? previousStatus
        : "completed"
    const completedAtWasMissing = !subagent.completedAt
    subagent.status = nextStatus
    if (completedAtWasMissing) subagent.completedAt = new Date()
    const stateChanged = previousStatus !== nextStatus || completedAtWasMissing
    this.runningSubagentIds.delete(executionId)
    if (stateChanged) this.subagentSnapshotVersion += 1
    if (emitSubagentEvent && stateChanged) {
      events.push(this.subagentCustomEvent())
    }
    return events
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

  private subagentCustomEvent(): SchedulerEvent {
    return {
      type: "custom",
      data: { type: "subagents", subagents: Array.from(this.activeSubagents.values()) }
    }
  }

  private subagentPatchEvent(
    executionId: string,
    patch: Pick<Subagent, "currentTool" | "lastActivityAt">
  ): SchedulerEvent {
    return {
      type: "custom",
      data: { type: "subagent_delta", subagentId: executionId, subagentPatch: patch }
    }
  }
}
