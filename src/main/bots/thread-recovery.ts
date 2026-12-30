import { BotError } from "../../shared/bots/contracts"
import type { BotRunPort } from "./host"
import type { BotStore } from "./store"

type Recovery = { pending?: Promise<void>; failed?: boolean; wakeOnSuccess?: boolean }

/** Startup discovery is shared. Only an operation on the same thread waits for its I/O. */
export class BotThreadRecovery {
  private readonly threads = new Map<string, Recovery>()
  private workflows = new Set<string>()
  private indexed = false
  private readonly discovery: Promise<void>
  private scan?: Promise<void>

  constructor(
    store: BotStore,
    private readonly recover: NonNullable<BotRunPort["recover"]>,
    private readonly signal: AbortSignal,
    private readonly wake: () => void,
    private readonly reportError: (error: unknown) => void
  ) {
    this.discovery = Promise.resolve().then(() => {
      if (signal.aborted) return
      for (const id of store.notificationThreadIds()) this.threads.set(id, {})
      this.workflows = new Set(store.workflowThreadIds().filter(id => this.threads.has(id)))
      this.indexed = true
      this.scan = this.startBackgroundRecovery()
      this.wake()
    }).catch(reportError)
  }

  private async startBackgroundRecovery(): Promise<void> {
    let started = 0
    for (const [id, entry] of this.threads) {
      if (this.signal.aborted) break
      if (entry.pending || entry.failed) continue
      void this.start(id, entry)
      // Yield between slices of synchronous discovery, never wait for a previous thread.
      if (++started % 8 === 0) await new Promise<void>(resolve => setImmediate(resolve))
    }
  }

  private start(id: string, entry: Recovery): Promise<void> {
    if (entry.pending) return entry.pending
    entry.failed = false
    entry.pending = this.run(id, entry).finally(() => { entry.pending = undefined })
    return entry.pending
  }

  private async run(id: string, entry: Recovery): Promise<void> {
    try {
      await this.recover([id], this.signal, this.workflows)
    } catch (error) {
      entry.failed = true
      if (!this.signal.aborted) this.reportError(error)
      return
    }
    this.threads.delete(id)
    this.workflows.delete(id)
    if (entry.wakeOnSuccess && !this.signal.aborted) this.wake()
  }

  /** A pump may join or promote discovery, but only an explicit request retries a failure. */
  ready(ids: readonly string[], retry = false): boolean {
    if (!this.indexed) return false
    let ready = true
    for (const id of ids) {
      const entry = this.threads.get(id)
      if (!entry) continue
      ready = false
      entry.wakeOnSuccess = true
      // The readiness check can run inside the store's handoff transaction.
      // Do not enter the runtime until that synchronous transaction has closed.
      if (!entry.pending && (!entry.failed || retry)) queueMicrotask(() => {
        if (!this.signal.aborted && this.threads.has(id)) void this.start(id, entry)
      })
    }
    return ready
  }

  async waitFor(id: string): Promise<void> {
    await this.discovery
    const entry = this.threads.get(id)
    if (entry && !this.signal.aborted) await this.start(id, entry)
    if (this.signal.aborted) throw new BotError("STOPPING", "应用正在退出，请稍后重试")
    if (!this.indexed || this.threads.has(id))
      throw new BotError("CONFLICT", "此会话的后台状态未能恢复，请稍后重试。")
  }

  async drain(): Promise<void> {
    await this.discovery
    await this.scan
    await Promise.allSettled([...this.threads.values()].map(entry => entry.pending))
    this.threads.clear()
    this.workflows.clear()
  }
}
