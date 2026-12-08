import type { Worker } from "node:worker_threads"

/** One timer per worker. The client keeps its cancellation, admission and diagnostic state. */
export class WorkerIdleRetirement {
  private timer?: NodeJS.Timeout
  private generation = 0
  private retiring?: Promise<void>

  open(factory: () => Promise<Worker> | Worker): Promise<Worker> {
    if (!this.retiring) return Promise.resolve(factory())
    const generation = this.generation
    return this.retiring.then(() => {
      if (generation !== this.generation) throw new Error("Worker closed before reopening")
      return factory()
    })
  }

  watch(worker: Worker, detachIfIdle: () => boolean, idleMs = 60_000): void {
    this.stop()
    const timer = setTimeout(() => {
      if (!detachIfIdle()) {
        timer.refresh()
        return
      }
      this.stop()
      const closing = worker.terminate().then(() => undefined)
      this.retiring = closing
      void closing.catch(error => {
        console.warn("Idle worker termination failed", error)
      }).finally(() => {
        if (this.retiring === closing) this.retiring = undefined
      })
    }, idleMs)
    this.timer = timer
    timer.unref()
    worker.on("message", () => { if (this.timer === timer) timer.refresh() })
    worker.once("exit", () => { if (this.timer === timer) this.stop() })
  }

  stop(): void {
    this.generation++
    clearTimeout(this.timer)
    this.timer = undefined
  }

  waitForRetirement(): Promise<void> | undefined {
    return this.retiring
  }
}
