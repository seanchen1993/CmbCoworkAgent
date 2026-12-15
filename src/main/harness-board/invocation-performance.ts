// Keep correlation IDs out of command arguments, cached values and IPC payloads.
const requestIds = new WeakMap<AbortSignal, number>()
const invocationIds = new WeakMap<Buffer, number>()
let sequence = 0

function elapsed(start: number, end = performance.now()): number {
  return Math.round(end - start)
}

function logTiming(fields: Record<string, unknown>): void {
  console.log(`[HarnessBoard] [Performance] ${JSON.stringify(fields)}`)
}

export function startDetailTiming(signal: AbortSignal, command: string, projectCount: number) {
  const start = performance.now()
  const requestId = ++sequence
  requestIds.set(signal, requestId)
  return () =>
    logTiming({
      phase: "detail",
      requestId,
      command,
      projectCount,
      cancelled: signal.aborted,
      totalMs: elapsed(start)
    })
}

export function startInvocationTiming(command: string, signal?: AbortSignal) {
  const start = performance.now()
  const invocationId = ++sequence
  let acquired: number | undefined
  let preparing: number | undefined
  let spawning: number | undefined
  let spawned: number | undefined
  let firstOutput: number | undefined
  let ended: number | undefined
  let outcome = "error"

  return {
    acquired() {
      acquired = performance.now()
    },
    preparing() {
      preparing = performance.now()
    },
    spawning() {
      spawning = performance.now()
    },
    spawned() {
      spawned = performance.now()
    },
    output() {
      firstOutput ??= performance.now()
    },
    ended() {
      ended = performance.now()
    },
    success(buffer: Buffer) {
      invocationIds.set(buffer, invocationId)
      outcome = "success"
    },
    failure(error: unknown, cancelled: boolean) {
      const reason = (error as { signal?: unknown } | null)?.signal
      if (cancelled) outcome = "cancelled"
      else if (reason === "timeout" || reason === "maxBuffer") outcome = reason
    },
    finish() {
      const end = ended ?? performance.now()
      logTiming({
        phase: "command",
        requestId: signal && requestIds.get(signal),
        invocationId,
        command,
        outcome,
        queueMs: elapsed(start, acquired),
        prepareMs: preparing === undefined ? null : elapsed(preparing, spawning ?? end),
        spawnMs: spawning === undefined ? null : elapsed(spawning, spawned ?? end),
        firstOutputMs:
          spawned === undefined || firstOutput === undefined ? null : elapsed(spawned, firstOutput),
        processMs: spawned === undefined ? null : elapsed(spawned, end),
        totalMs: elapsed(start, end)
      })
    }
  }
}

// Shared feature inspections can supply the same buffer to multiple requests.
export function startParseTiming(buffer: Buffer, command: string, signal?: AbortSignal) {
  const start = performance.now()
  return () =>
    logTiming({
      phase: "parse",
      requestId: signal && requestIds.get(signal),
      invocationId: invocationIds.get(buffer),
      command,
      parseMs: elapsed(start)
    })
}
