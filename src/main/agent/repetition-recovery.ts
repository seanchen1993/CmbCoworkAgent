import { isDeepStrictEqual } from "node:util"
import { randomUUID } from "node:crypto"
import { AIMessage, ToolMessage, type BaseMessage } from "@langchain/core/messages"
import { createMiddleware } from "langchain"
import { splitBotInlineReasoning } from "../../shared/bots/inline-reasoning"
import { extractVisibleReasoning } from "../../shared/model-reasoning"
import { stableJson } from "../../shared/subagent-invocation-identity"
import { getGarbledGuard, getRepetitionGuard } from "../../shared/agent-runtime-limits"
import {
  areAgentLoopGuardsEnabled,
  RepeatedToolResults,
  MAX_HASH_BYTES
} from "./action-stationarity"
import {
  recoverEmittedMalformedToolCalls,
  rejectRecoveredMalformedToolCall
} from "./malformed-tool-call-recovery"
import type { DecisionTurn } from "../decision/config"
import type { DetectorKind, StreamChecks } from "./stream-health-guard"
import { repeatsIncompleteFile } from "./repetition-detector"
import { ModelRepetitionStream, repetitionStream, type Draft } from "./model-repetition-stream"

export const MAX_REPETITION_RESENDS = 10
const MAX_STEP_RESENDS = 2
const MIN_DUPLICATES = 5
const CHANNELS = [
  "batch",
  "truncation",
  "results",
  "text",
  "reasoning",
  "tool_input",
  "multi",
  "goal",
  "workflow",
  "team"
]

/** Ordinary desktop turns need no setup. Keep both the global emergency
 * switch and the ability to isolate individual checks in the main process. */
export function captureStreamChecks(decision?: DecisionTurn): StreamChecks {
  return {
    repetition: getRepetitionGuard(),
    garbled: getGarbledGuard(),
    decision: decision?.features.streamReview ? decision : undefined
  }
}

export function repetitionChannels(
  value = process.env.CMB_AGENT_REPETITION_GUARD,
  checks = captureStreamChecks()
): Set<string> | undefined {
  if (!areAgentLoopGuardsEnabled()) return
  const loop = checks.repetition && !checks.repetition.aborted
  if (!loop && (!checks.garbled || checks.garbled.aborted)) return
  const available = loop
    ? CHANNELS
    : CHANNELS.filter((c) => !["batch", "truncation", "results"].includes(c))
  if (!value?.trim()) return new Set(available)
  const selected = value
    .toLowerCase()
    .split(",")
    .map((c) => c.trim())
  if (selected.includes("1")) return new Set(available)
  const channels = new Set(available.filter((c) => selected.includes(c)))
  return channels.size ? channels : undefined
}

export class RepetitionTurn {
  step = 0
  total = 0
  repeatedBatches = 0
  retrying = false
  readonly results?: RepeatedToolResults

  constructor(
    readonly channels: ReadonlySet<string>,
    readonly checks = captureStreamChecks()
  ) {
    if (this.loopEnabled && channels.has("results")) this.results = new RepeatedToolResults()
  }

  resetStep(
    reason: "tool_calls" | "user_input" | "goal_continuation",
    reply?: AIMessage,
    streamId?: string
  ): void {
    if (!this.step) return
    const previousStepRetries = this.step
    this.step = 0
    this.checks.log?.record("step_reset", {
      streamId,
      reason,
      previousStepRetries,
      stepRetries: this.step,
      turnRetries: this.total,
      toolCallCount: reply?.tool_calls?.length ?? 0,
      invalidToolCallCount: reply?.invalid_tool_calls?.length ?? 0
    })
  }

  get canRetry(): boolean {
    return this.step < MAX_STEP_RESENDS && this.total < MAX_REPETITION_RESENDS
  }

  get loopEnabled(): boolean {
    return !!this.checks.repetition && !this.checks.repetition.aborted
  }

  get enabled(): boolean {
    return this.loopEnabled || (!!this.checks.garbled && !this.checks.garbled.aborted)
  }
}

export class RepetitionRecoveryError extends Error {
  constructor(reason: string, cause?: unknown) {
    super(reason, { cause })
    this.name = "RepetitionRecoveryError"
  }
}

export function repetitionFailure(error: unknown): RepetitionRecoveryError | undefined {
  const seen = new Set<unknown>()
  while (error instanceof Error && !seen.has(error)) {
    if (error instanceof RepetitionRecoveryError) return error
    seen.add(error)
    error = error.cause
  }
  return undefined
}

interface RepetitionHooks {
  signal: AbortSignal
  active: () => boolean
  pendingInput: () => boolean
  onRetry?: (attempt: number, reason: DetectorKind) => void
  /** Workflow consumes committed values only. No draft ever reaches a viewer. */
  valuesOnly?: boolean
  hasPriorChild?: (owner: string, since: number) => boolean
  onChildDiscard?: (owner: string, row: string, reason: DetectorKind) => void
  onTaskPreview?: (chunk: unknown, metadata?: { langgraph_checkpoint_ns?: string; checkpoint_ns?: string }) => void
  onUsage?: (usage: NonNullable<ModelRepetitionStream["usage"]>) => void
}

/** A run may span several streams. Only the consumer that owns all messages
 * since the last fully consumed values boundary may reset that boundary. */
export class RepetitionRun {
  streamStartedAt = 0
  readonly streamFinishReasons = new WeakMap<object, string>()
  private committed = false
  private projected?: Draft
  private mixed = false
  private rollback?: () => void

  readonly streaming: boolean
  readonly results?: RepeatedToolResults
  constructor(
    readonly turn: RepetitionTurn,
    readonly hooks: RepetitionHooks,
    readonly channels = turn.channels,
    readonly chunks = new WeakMap<object, Draft>(),
    readonly owner?: string
  ) {
    this.streaming = channels.has("text") || channels.has("reasoning") || channels.has("tool_input")
    if (channels.has("results")) this.results = turn.results
    else turn.results?.clearHistory()
  }

  get protectsDraft(): boolean {
    return this.streaming || this.channels.has("batch")
  }

  // Only chunk identity crosses the graph boundary. Each dispatch gets a
  // fresh budget and draft, even for identical roles.
  child(owner: string, signal?: AbortSignal): RepetitionRun {
    return new RepetitionRun(
      new RepetitionTurn(this.channels, this.turn.checks),
      { ...this.hooks, signal: signal ?? this.hooks.signal },
      this.channels,
      this.chunks,
      owner
    )
  }

  beginStream(rollback: () => void): void {
    this.streamStartedAt = Date.now()
    this.rollback = rollback
    this.committed = false
    this.projected = undefined
    this.mixed = false
  }

  finishRun(): void {
    this.committed = false
    this.projected = this.rollback = undefined
  }

  skipFrame(mode: string, data: unknown): boolean {
    if (mode === "messages") {
      const draft = Array.isArray(data) ? this.chunks.get(data[0]) : undefined
      if (draft?.discarded) return true
      if (draft?.deferTask && (draft.child || !this.hooks.onTaskPreview)) return true
      if (draft?.child) {
        draft.child.projected = true
        return false
      }
      if (!draft || (this.projected && this.projected !== draft)) this.mixed = true
      this.projected = draft
      // A queued text delta can share its draft with a later task proposal.
      if (draft?.deferTask && Array.isArray(data) && data[0]?.tool_call_chunks?.length) {
        this.hooks.onTaskPreview!(data[0], data[1])
        return true
      }
    } else if (this.projected) this.mixed = true
    return false
  }

  commitValues(data: unknown): void {
    this.committed = Array.isArray((data as { messages?: unknown })?.messages)
    this.projected = undefined
    this.mixed = false
  }

  ownsProjection(draft: Draft): boolean {
    return (
      (draft.child
        ? !!this.hooks.onChildDiscard
        : !!this.rollback || (!!this.hooks.valuesOnly && !this.projected)) &&
      this.committed &&
      !this.mixed &&
      (!this.projected || this.projected === draft) &&
      this.hooks.active() &&
      !this.hooks.signal.aborted
    )
  }

  discard({
    draft,
    usage,
    reason = "repetition",
    streamId,
    actionSource
  }: Pick<ModelRepetitionStream, "draft" | "usage"> &
    Partial<Pick<ModelRepetitionStream, "reason" | "streamId" | "actionSource">>): void {
    draft.discarded = true
    if (usage && this.hooks.active()) this.hooks.onUsage?.(usage)
    if (draft.child?.projected) {
      try {
        this.hooks.onChildDiscard!(draft.child.owner, draft.child.row, reason)
      } catch (cause) {
        throw new RepetitionRecoveryError("子任务草稿清理失败，本步未完成。", cause)
      }
    } else if (this.projected === draft) {
      this.projected = undefined
      try {
        this.rollback!()
      } catch (cause) {
        throw new RepetitionRecoveryError("草稿清理失败，未重新执行本步。", cause)
      }
    }
    if (streamId) this.turn.checks.log?.record("discard", { streamId, detector: reason, actionSource })
  }
}

type RawChunk = { id?: string; name?: string; args?: string }

// The SDK can pass through non-string gateway ids at runtime.
function nonBlank(value: unknown): value is string {
  return typeof value === "string" && value.trim().length > 0
}

// Check only a bounded copy. The existing recovery middleware remains the
// authority for the original message, including invalid_tool_calls.
function auditedReply(reply: AIMessage): AIMessage | undefined {
  const chunks = (reply as { tool_call_chunks?: RawChunk[] }).tool_call_chunks ?? []
  const invalid = reply.invalid_tool_calls ?? []
  // Recovery assigns a fresh id to id-less malformed calls. A dry run cannot
  // predict the identity the real middleware would eventually submit.
  if (invalid.some((call) => !nonBlank(call.id))) return
  let bytes = MAX_HASH_BYTES
  for (const chunk of [...chunks, ...invalid]) {
    if (
      typeof chunk.args !== "string" ||
      chunk.args.length > bytes ||
      (bytes -= Buffer.byteLength(chunk.args)) < 0
    )
      return
  }
  try {
    const copy = Object.assign(Object.create(Object.getPrototypeOf(reply)), reply)
    recoverEmittedMalformedToolCalls(copy)
    return copy
  } catch {
    // A failed dry run cannot justify a discard or validate a retry receipt.
    return
  }
}

function conflicts(
  reply: AIMessage,
  history: BaseMessage[],
  allowReusedIds: boolean,
  complete: boolean
): boolean {
  const calls = reply.tool_calls ?? []
  const ids = new Map<string, (typeof calls)[number]>()
  for (const call of calls) {
    if (!nonBlank(call.id) || ids.has(call.id)) return true
    ids.set(call.id, call)
  }
  const proposed = ids.size
  // Providers may number every response from zero. Match the latest receipt.
  for (let i = history.length - 1; i >= 0; i--) {
    const message = history[i]
    if (reply.id && message.id === reply.id) return true
    if (!ToolMessage.isInstance(message)) continue
    const call = ids.get(message.tool_call_id)
    if (!call) continue
    ids.delete(message.tool_call_id)
    if (allowReusedIds) {
      if (
        message.status === "error" ||
        message.name !== call.name ||
        (call.name !== "edit_file" && call.name !== "write_file")
      )
        continue
    } else if (!complete || proposed !== 1 || message.name !== call.name) return true
    // A later proposal can reuse this ID without ever having run.
    const previous = history.findLast(
      (m, index) => index < i && AIMessage.isInstance(m) && m.tool_calls?.some((c) => c.id === call.id)
    )
    const prior =
      previous &&
      AIMessage.isInstance(previous) &&
      previous.tool_calls?.find((c) => c.id === call.id)
    if (prior ? isDeepStrictEqual(prior.args, call.args) : !allowReusedIds) return true
  }
  // LangChain dispatches the whole batch for all-new or all-reused ids.
  // With partial overlap it silently skips the calls that have old receipts.
  return ids.size > 0 && ids.size < proposed
}

// The adapter has no individual proposal-end event. Wait for the final batch
// so a valid later call is never lost. Mixed batches are observation only.
function repeatedBatch(reply: AIMessage, complete: boolean): "pure" | "mixed" | undefined {
  const calls = reply.tool_calls
  if (!calls || calls.length < MIN_DUPLICATES) return
  const chunks = (reply as { tool_call_chunks?: RawChunk[] }).tool_call_chunks
  const ids = new Set<string>()
  const counts = new Map<string, number>()
  let most = 0
  for (const [i, call] of calls.entries()) {
    if (!nonBlank(call.id) || ids.has(call.id) || !nonBlank(call.name)) continue
    ids.add(call.id)
    const chunk = chunks?.[i]
    if (chunk?.id !== call.id || chunk.name !== call.name) continue
    // A finished no-argument tool can send "" for {}. A cutoff cannot prove that.
    if (!nonBlank(chunk.args) && !(complete && chunk.args === "")) continue
    try {
      const key = stableJson([call.name, call.args])
      const count = (counts.get(key) ?? 0) + 1
      counts.set(key, count)
      most = Math.max(most, count)
    } catch {
      return
    }
  }
  if (most < MIN_DUPLICATES) return
  return most === calls.length &&
    chunks?.length === calls.length &&
    !reply.invalid_tool_calls?.length
    ? "pure"
    : "mixed"
}

// LangChain can normalize a cut-off JSON string into an apparently valid
// call. Only the existing malformed-call guard can prove it will be rejected.
async function isRepeatedFileCutoff(
  reply: AIMessage,
  registeredFile: (name: string) => boolean,
  signal: AbortSignal
): Promise<boolean> {
  const calls = reply.tool_calls
  const chunks = (reply as { tool_call_chunks?: RawChunk[] }).tool_call_chunks
  const invalid = reply.invalid_tool_calls
  const call = calls?.[0] ?? invalid?.[0]
  if (
    !reply.id ||
    !call ||
    (calls?.length ?? 0) + (invalid?.length ?? 0) !== 1 ||
    chunks?.length !== 1
  )
    return false
  const { name, id } = call
  const [chunk] = chunks
  if (
    (name !== "write_file" && name !== "edit_file") ||
    !registeredFile(name) ||
    !nonBlank(id) ||
    chunk.id !== id ||
    chunk.name !== name ||
    typeof chunk.args !== "string" ||
    chunk.args.length > MAX_HASH_BYTES ||
    Buffer.byteLength(chunk.args) > MAX_HASH_BYTES ||
    (invalid?.length && invalid[0].args !== chunk.args.trim())
  )
    return false
  return repeatsIncompleteFile(chunk.args, signal)
}

function acceptReply(run: RepetitionRun, reply: AIMessage, streamId?: string): AIMessage {
  // A tool batch ends this step even if validation or a hook rejects every
  // call before it reaches the tool observer. Only real receipts can match.
  if ((reply.tool_calls?.length || reply.invalid_tool_calls?.length) && run.turn.enabled) {
    run.turn.resetStep("tool_calls", reply, streamId)
    run.results?.record(undefined)
  }
  return reply
}

export function createRepetitionMiddleware(
  scope: RepetitionRun | (() => RepetitionRun | undefined),
  todoTool?: unknown,
  fileTools: readonly { name: string }[] = []
) {
  const current = typeof scope === "function" ? scope : () => scope
  return createMiddleware({
    name: "modelRepetition",
    wrapToolCall: async (request, handler) => {
      const run = current()
      const result = await handler(request)
      if (run?.turn.loopEnabled && !run.hooks.signal.aborted && run.hooks.active()) {
        const { name, id } = request.toolCall
        // ToolNode also returns a ToolMessage for an unregistered tool.
        run.results?.record(
          request.tool ? result : undefined,
          request.tool === todoTool && name === "write_todos" ? id : undefined
        )
      }
      return result
    },
    wrapModelCall: async (request, handler) => {
      const run = current()
      // A disconnected resend still needs receipt pairing on reconnect,
      // even when the user switched detection off during the network backoff.
      if (!run) return handler(request)
      if (!run.turn.enabled && !run.turn.retrying) {
        // Finish any already previewed batch, then use the original dispatch UI.
        run.hooks.onTaskPreview = undefined
        return handler(request)
      }
      const { turn, hooks } = run
      if (run.owner) run.commitValues(request.state)
      const reminder = turn.loopEnabled && run.results?.consume(request.messages)
      if (reminder)
        request = {
          ...request,
          systemMessage: request.systemMessage.concat("\n\n" + reminder)
        }
      const history = request.state.messages
      // LangChain dispatches the first tool with this name. An extension
      // sharing it must never inherit the built-in's recovery rules.
      const uniquelyRegistered = (name: string, expected: unknown) => {
        if (!expected) return false
        let found = false
        for (const tool of request.tools) {
          if (tool.name !== name) continue
          if (found || tool !== expected) return false
          found = true
        }
        return found
      }
      const registeredFile = (name: string) =>
        uniquelyRegistered(
          name,
          fileTools.find((file) => file.name === name)
        )
      let nextRequest = request
      for (;;) {
        const retry = turn.retrying
        // The last attempt must still discard a confirmed bad draft before stopping.
        const live = turn.enabled && run.streaming
        const batch = turn.loopEnabled && run.channels.has("batch")
        const files = turn.loopEnabled && run.channels.has("tool_input") && fileTools.length > 0
        const truncation = turn.loopEnabled && run.channels.has("truncation")
        // A later completed reply can renew the step budget when the user steers.
        const trackStop = turn.enabled && turn.step > 0 && turn.total < MAX_REPETITION_RESENDS
        if (!live && !batch && !files && !retry && !truncation && !trackStop)
          return acceptReply(run, await handler(request))
        const attempt: ModelRepetitionStream = new ModelRepetitionStream({
          signal: hooks.signal,
          active: () => turn.enabled && hooks.active(),
          channels: live ? run.channels : undefined,
          checks: turn.checks,
          batch: batch || files,
          chunks: hooks.valuesOnly ? undefined : run.chunks,
          retry,
          discard: () => {
            if (!turn.enabled || !run.ownsProjection(attempt.draft) || hooks.pendingInput())
              return false
            run.discard(attempt)
            return true
          }
        })
        if (run.owner) {
          attempt.draft.child = {
            owner: run.owner,
            row: `subagent-assistant-${run.owner}-${randomUUID()}`
          }
        }
        const startedAt = retry ? Date.now() : 0
        let reply: AIMessage | undefined
        try {
          reply = await repetitionStream.run(attempt, () => handler(nextRequest))
        } catch (error) {
          if (!attempt.draft.discarded || repetitionFailure(error)) throw error
        } finally {
          attempt.end()
        }
        hooks.signal.throwIfAborted()
        nextRequest = request
        if (!attempt.draft.discarded) {
          if (!reply) throw new Error("Model returned no response")
          // Disabling stops new interventions. An already sent retry must still
          // be paired with the correct receipts before its tools can run.
          if ((!turn.enabled && !retry) || !AIMessage.isInstance(reply)) {
            if (attempt.draft.child) attempt.draft.child.accepted = true
            return reply
          }
          // The text and reasoning before a failed file call still belong to
          // this draft. Leave ambiguous input with the original tool guard.
          const fileCutoff =
            turn.loopEnabled &&
            files &&
            attempt.finishReason === "length" &&
            (await isRepeatedFileCutoff(reply, registeredFile, hooks.signal).catch(() => false))
          const complete = attempt.finishReason === "tool_calls" || attempt.finishReason === "stop"
          const candidate =
            turn.loopEnabled && batch && (reply.tool_calls?.length ?? 0) >= MIN_DUPLICATES
          const checked = retry || fileCutoff || candidate ? auditedReply(reply) : undefined
          const repeated =
            candidate && checked?.tool_calls === reply.tool_calls && repeatedBatch(reply, complete)
          if (repeated) turn.repeatedBatches++
          const rejectedFile = fileCutoff && !!checked && checked.tool_calls !== reply.tool_calls
          const rejected =
            turn.loopEnabled &&
            run.ownsProjection(attempt.draft) &&
            (repeated === "pure" || (rejectedFile && !hooks.pendingInput()))
          hooks.signal.throwIfAborted()
          const validRetry =
            complete &&
            checked?.tool_calls === reply.tool_calls &&
            !reply.invalid_tool_calls?.length
          const reusable =
            retry &&
            validRetry &&
            !!reply.tool_calls?.length &&
            (reply.tool_calls.every(
              (call) => call.name !== "execute" && registeredFile(call.name)
            ) ||
              (reply.tool_calls.length === 1 &&
                uniquelyRegistered("write_todos", todoTool) &&
                reply.tool_calls[0].name === "write_todos"))
          if (
            retry &&
            !rejected &&
            (!checked || conflicts(checked, history, reusable, validRetry))
          ) {
            if (run.ownsProjection(attempt.draft)) run.discard(attempt)
            throw new RepetitionRecoveryError("重试结果无法与已完成的操作安全配对，本步未完成。")
          }
          if (!rejected) {
            // An injected guide needs proof of completion even when cutoff recovery is off.
            if (
              attempt.finishReason &&
              ((turn.loopEnabled && truncation) || (trackStop && attempt.finishReason === "stop"))
            ) {
              run.streamFinishReasons.set(reply, attempt.finishReason)
            }
            if (retry && turn.checks.log) {
              const { body, reasoning } = splitBotInlineReasoning(reply.text ?? "")
              const finish = attempt.finishReason ?? reply.response_metadata?.finish_reason
              turn.checks.log.record("retry_accepted", {
                streamId: attempt.streamId,
                elapsedMs: Date.now() - startedAt,
                finishReason:
                  typeof finish === "string" &&
                  ["stop", "length", "tool_calls", "content_filter", "function_call"].includes(
                    finish
                  )
                    ? finish
                    : "unknown",
                textChars: body.length,
                reasoningChars: reasoning.length + extractVisibleReasoning(reply).length,
                toolCallCount: reply.tool_calls?.length ?? 0,
                invalidToolCallCount: reply.invalid_tool_calls?.length ?? 0,
                stepRetries: turn.step,
                turnRetries: turn.total
              })
            }
            turn.retrying = false
            if (attempt.draft.child) attempt.draft.child.accepted = true
            return acceptReply(run, reply, attempt.streamId)
          }
          run.discard(attempt)
          // Keep the tool guard's correction for this resend only. Never submit
          // the discarded draft or the synthetic pair to graph state.
          if (rejectedFile && turn.canRetry) {
            const call = checked.tool_calls?.[0]
            const error = rejectRecoveredMalformedToolCall(call)
            if (call && error) {
              // The bounded excerpt can split a UTF-16 surrogate pair.
              if (typeof error.content === "string") error.content = error.content.toWellFormed()
              const proposal = new AIMessage({
                content: "",
                tool_calls: [{ id: call.id, name: call.name, args: {}, type: "tool_call" }]
              })
              nextRequest = { ...request, messages: [...request.messages, proposal, error] }
            }
          }
        }
        const retryDetails = () => ({
          streamId: attempt.streamId,
          detector: attempt.reason,
          actionSource: attempt.actionSource,
          stepRetries: turn.step,
          maxStepRetries: MAX_STEP_RESENDS,
          turnRetries: turn.total,
          maxTurnRetries: MAX_REPETITION_RESENDS
        })
        if (!turn.canRetry || !turn.enabled || !hooks.active() || hooks.pendingInput()) {
          if (!turn.canRetry) {
            turn.checks.log?.record("retry_exhausted", {
              ...retryDetails(),
              reason: turn.total >= MAX_REPETITION_RESENDS ? "turn_limit" : "step_limit"
            })
          }
          const problem = attempt.reason === "garbled" ? "模型输出乱码" : "模型重复生成"
          throw new RepetitionRecoveryError(problem + "，已保留之前的成果，本步未完成。")
        }
        turn.step++
        turn.total++
        turn.retrying = true
        turn.checks.log?.record("retry", retryDetails())
        if (!run.owner && turn.total >= 3) hooks.onRetry?.(turn.total, attempt.reason)
      }
    }
  })
}
