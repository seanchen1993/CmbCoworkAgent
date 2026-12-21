import { AsyncLocalStorage } from "node:async_hooks"
import type { OpenAIClient } from "@langchain/openai"
import { isCompressible, RepetitionDetector } from "./repetition-detector"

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
  private detector?: RepetitionDetector
  private networkEvents = 0
  private sdkEvents = 0
  private drainThrough?: number
  private observing = false

  constructor(readonly options: StreamOptions) {
    const { channels, signal } = options
    if (channels) {
      this.detector = new RepetitionDetector(channels, (window) => isCompressible(window, signal))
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
        this.detector.observeTools(delta.tool_calls)
        if (delta.function_call || this.detector.stopped) this.end()
      }
    }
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
    this.detector = undefined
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
            (this.draft.messageId && id && this.draft.messageId !== id) ||
            (d.content != null && typeof d.content !== "string")
          )
            this.end()
          this.draft.messageId ??= id
          const pending = this.detector?.observe(
            { text: d.content ?? "", reasoning, tool_calls: d.tool_calls },
            this.active
          )
          // File and mixed batches still need finish, usage and task metadata.
          if (this.detector?.stopped) this.end()
          // Attach the rejection handler before the consumer sees the
          // chunk. It may stop reading while native deflate is in flight.
          return pending?.catch(() => {
            this.end()
          })
        }
      } catch {
        // A malformed observation must not become a retry.
        this.end()
      }
    }
    return
  }

  async *monitor(stream: Stream, reasoningText: (delta: Record<string, unknown>) => string) {
    for await (const chunk of stream) {
      const pending = this.observe(chunk, reasoningText)
      // This is still a revocable draft. Overlap its delivery with the one
      // native check. Tools only run after the model invocation returns.
      yield chunk
      // Drain what was already buffered at the hit. Chasing a moving network
      // cursor would let a continuously backlogged stream repeat until EOF.
      if (pending && (await pending)) this.drainThrough = this.networkEvents
      if (this.drainThrough === undefined || this.sdkEvents < this.drainThrough || !this.active()) continue
      if (this.options.discard()) {
        // The SDK keeps the abort reason. A default AbortError retains this run via its stack.
        const reason = "Discarded repetitive model output"
        stream.controller?.abort(reason)
        throw new Error(reason)
      }
    }
  }
}
