import { AsyncSemaphore } from "../agent/async-lock"
import { SingleFlightBatchCoalescer } from "../agent/run-settlement-fence"

export interface BotMemoryBatch {
  groupId?: string
  botId: string
  /** Prevent a delayed summary from crossing a Bot settings change. */
  botVersion?: number
  threadId: string
  modelRef: string | null
  editVersion: number
  conversation: string
  /** Host-owned user text, kept separate from assistant context for evidence checks. */
  userText: string
}

const MAX_CONVERSATION = 12_000
const MAX_CONCURRENT_SUMMARIES = 4
const compact = (text: string): string =>
  text.length <= MAX_CONVERSATION ? text : `${text.slice(0, 4000)}\n[…]\n${text.slice(-7900)}`

/** One writer per audience. The provider budget applies only to optional background summaries. */
export class BotMemoryMaintainer {
  private readonly abort = new AbortController()
  private readonly running = new Set<Promise<void>>()
  private readonly models = new AsyncSemaphore(MAX_CONCURRENT_SUMMARIES)
  private readonly batches: SingleFlightBatchCoalescer<string, BotMemoryBatch>

  constructor(
    private readonly summarize: (batch: BotMemoryBatch, signal: AbortSignal) => Promise<void>,
    onError: (error: unknown) => void = console.error
  ) {
    this.batches = new SingleFlightBatchCoalescer({
      schedule: (run) => {
        const worker = Promise.resolve().then(run)
        this.running.add(worker)
        void worker.finally(() => this.running.delete(worker))
      },
      onError
    })
  }

  enqueue(batch: BotMemoryBatch): void {
    if (this.abort.signal.aborted || !batch.conversation.trim()) return
    this.batches.enqueue(
      JSON.stringify([batch.botId, batch.groupId]),
      { ...batch, conversation: compact(batch.conversation), userText: compact(batch.userText) },
      (prior, next) => {
        if (prior.editVersion !== next.editVersion || prior.botVersion !== next.botVersion)
          return prior.editVersion > next.editVersion ||
            (prior.botVersion ?? 0) > (next.botVersion ?? 0)
            ? prior
            : next
        return {
          ...next,
          conversation: compact(`${prior.conversation}\n\n${next.conversation}`),
          userText: compact(`${prior.userText}\n\n${next.userText}`)
        }
      },
      (pending) =>
        this.models.run(async () => {
          if (this.abort.signal.aborted) return
          const timeout = new AbortController()
          const timer = setTimeout(() => timeout.abort(new Error("记忆总结超时")), 30_000)
          timer.unref?.()
          const signal = AbortSignal.any([this.abort.signal, timeout.signal])
          try {
            await this.summarize(pending, signal)
          } catch (error) {
            if (!signal.aborted) throw error
          } finally {
            clearTimeout(timer)
          }
        })
    )
  }

  async close(): Promise<void> {
    this.abort.abort(new Error("Bot 记忆总结正在退出"))
    await Promise.all(this.running)
  }
}
