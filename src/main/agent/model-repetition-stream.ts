import { AsyncLocalStorage } from "node:async_hooks"
import { randomUUID } from "node:crypto"
import type { OpenAIClient } from "@langchain/openai"
import type { RepetitionFrame } from "./repetition-detector"
import { StreamHealthGuard, type DetectorKind, type StreamChecks } from "./stream-health-guard"

type Chunk = OpenAIClient.Chat.Completions.ChatCompletionChunk
type Stream = AsyncIterable<Chunk> & { controller?: AbortController }

function isBlankFinishReason(value: unknown): boolean {
  return typeof value === "string" && value.trim() === ""
}

/** Scoped to one prepared handler call. No state on the shared model, in
 * provider metadata, or in checkpoints. */
export const repetitionStream = new AsyncLocalStorage<ModelRepetitionStream | undefined>()

export interface Draft {
  discarded: boolean
  deferTask: boolean
  messageId?: string
  child?: { owner: string; row: string; projected?: boolean; accepted?: boolean }
}

interface StreamOptions {
  checks: StreamChecks
  signal: AbortSignal
  channels?: ReadonlySet<string>
  batch: boolean
  active: () => boolean
  discard: () => boolean
  chunks?: WeakMap<object, Draft>
  retry: boolean
}

export class ModelRepetitionStream {
  readonly draft: Draft = { discarded: false, deferTask: false }
  finishReason?: string
  usage?: Partial<NonNullable<Chunk["usage"]>>
  partialEvent = false
  // Installed by the cancellation pipe for its own response body only.
  attachDiagnostics?: (
    body: ReadableStream<Uint8Array>,
    inspect: (chunk: Uint8Array) => void
  ) => boolean
  reason: DetectorKind = "repetition"
  readonly streamId = randomUUID()
  actionSource: "local_rule" | "model" = "local_rule"
  private detector?: StreamHealthGuard
  private toolId?: string
  private controller?: AbortController
  private discardError?: unknown
  private networkEvents = 0
  private sdkEvents = 0
  private drainThrough?: number
  private observing = false

  constructor(readonly options: StreamOptions) {
    const { channels, signal } = options
    if (channels) {
      this.detector = new StreamHealthGuard(
        options.checks,
        channels,
        signal,
        this.confirm,
        this.streamId
      )
    }
  }

  // The diagnostics transform may already have seen more events from this
  // network chunk than the SDK consumer. Never read ahead or wait for more.
  observeResponse(): boolean {
    if (this.observing) this.end()
    this.observing = true
    return !!this.detector
  }

  networkEvent(chunk: Chunk & { error?: unknown }): void {
    if (!this.detector) return
    // A trailing usage event in the same block may never reach the SDK after abort.
    if (chunk?.usage) this.recordUsage(chunk.usage)
    if (
      chunk?.error ||
      !Array.isArray(chunk?.choices) ||
      (chunk.choices.length && !chunk.choices[0]?.delta) ||
      (chunk.choices[0]?.finish_reason != null && !isBlankFinishReason(chunk.choices[0].finish_reason))
    ) {
      this.end()
    } else if (chunk.choices.length) {
      this.networkEvents++
      // Never discard a second tool that the SDK hasn't consumed yet.
      if (this.drainThrough !== undefined) {
        const delta = chunk.choices[0].delta
        if (delta.function_call || this.multipleTools(delta.tool_calls)) this.end()
      }
    }
  }

  private multipleTools(calls: RepetitionFrame["tool_calls"]): boolean {
    if (!calls?.length) return false
    const { index, id } = calls[0]
    if (calls.length > 1 || index !== 0 || (id && this.toolId && id !== this.toolId)) return true
    this.toolId ??= id
    return false
  }

  private recordUsage(usage: NonNullable<Chunk["usage"]>): void {
    const { prompt_tokens: input, completion_tokens: output, total_tokens: total } = usage
    if (![input, output, total].every(n => n === undefined || (Number.isSafeInteger(n) && n >= 0))) return
    if (input == null && output == null && total == null) return
    const previous = this.usage
    if (output < (previous?.completion_tokens ?? 0) || total < (previous?.total_tokens ?? 0)) return
    const merged = { ...previous, ...usage }
    // Some providers report only output. Include known tokens in the aggregate
    // without inventing an input count or losing an earlier reported total.
    if (total == null)
      merged.total_tokens = Math.max(merged.total_tokens ?? 0,
        (merged.prompt_tokens ?? 0) + (merged.completion_tokens ?? 0))
    this.usage = merged
  }

  end = (): void => {
    this.attachDiagnostics = undefined
    this.detector?.close()
    this.detector = undefined
    this.controller = undefined
  }

  private active = (): boolean =>
    !!this.detector && !this.options.signal.aborted && this.options.active()

  private observe(chunk: Chunk, reasoningText: (delta: Record<string, unknown>) => string) {
    const choice = chunk.choices?.[0]
    if (choice?.finish_reason != null && !isBlankFinishReason(choice.finish_reason)) {
      this.finishReason ??= choice.finish_reason
      this.end()
    }
    if (chunk.usage) this.recordUsage(chunk.usage)
    const d = choice?.delta
    if (d && (this.detector || this.options.retry || this.options.batch)) {
      try {
        if (this.detector && !this.active()) this.end()
        // A proposed task can still be discarded. Only a transient preview may escape.
        if (d.tool_calls?.some((call) => call.function?.name === "task"))
          this.draft.deferTask = true
        if (this.detector && this.observing) {
          const reasoning = reasoningText(d as Record<string, unknown>)
          this.sdkEvents++
          const id = d.content || reasoning || d.tool_calls?.length ? chunk.id : undefined
          if (
            this.sdkEvents > this.networkEvents ||
            d.function_call ||
            this.multipleTools(d.tool_calls) ||
            (this.draft.messageId && id && this.draft.messageId !== id) ||
            (d.content != null && typeof d.content !== "string")
          )
            this.end()
          this.draft.messageId ??= id
          if (this.drainThrough !== undefined && this.options.checks[this.reason]?.aborted)
            this.drainThrough = undefined
          if (this.drainThrough !== undefined) return
          const pending = this.detector?.observe(
            { text: d.content ?? "", reasoning, tool_calls: d.tool_calls },
            this.active
          )
          // Attach the rejection handler before the consumer sees the
          // chunk. It may stop reading while native deflate is in flight.
          return pending instanceof Promise ? pending.catch(() => this.end()) : pending
        }
      } catch {
        // A malformed observation must not become a retry.
        this.end()
      }
    }
    return
  }

  // A verdict can arrive while the SDK is waiting for its next chunk.
  // Freeze the network cursor once, then drain only the already buffered events.
  private confirm = (reason: DetectorKind, source: "model" | "local_rule" = "local_rule"): void => {
    if (!this.active() || this.drainThrough !== undefined || this.options.checks[reason]?.aborted) return
    this.reason = reason
    this.actionSource = source
    this.drainThrough = this.networkEvents
    this.tryDiscard()
  }

  private tryDiscard(): void {
    if (
      this.drainThrough === undefined ||
      this.sdkEvents < this.drainThrough ||
      this.draft.discarded ||
      !this.active() ||
      this.options.checks[this.reason]?.aborted
    )
      return
    try {
      if (!this.options.discard()) return
    } catch (error) {
      // A rollback failure must escape even when the SDK swallows a local abort.
      this.discardError = error
    }
    this.controller?.abort("Discarded model output")
  }

  async *monitor(stream: Stream, reasoningText: (delta: Record<string, unknown>) => string) {
    this.controller = stream.controller
    try {
      for await (const chunk of stream) {
        const pending = this.observe(chunk, reasoningText)
        yield chunk
        const hit = pending instanceof Promise ? await pending : pending
        if (hit) this.confirm(hit)
        else this.tryDiscard()
        if (this.draft.discarded) break
      }
    } catch (error) {
      throw this.discardError ?? error
    } finally {
      this.end()
    }
    if (this.discardError) throw this.discardError
    if (this.draft.discarded) throw new Error("Discarded model output")
  }
}
