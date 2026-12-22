import { AsyncLocalStorage } from "node:async_hooks"
import { AsyncLocalStorageProviderSingleton as langchain } from "@langchain/core/singletons"
import { mkdtempSync, rmSync } from "node:fs"
import { join } from "node:path"
import { tmpdir } from "node:os"
import { DatabaseSync } from "node:sqlite"
import { NativeSqliteAdapter } from "../db/native-sqlite-adapter"
import { BotStore } from "../bots/store"
import { LocalBotHost, type BotRunPort } from "../bots/host"
import { createBotNotificationDispatcher } from "../bots/notification-dispatch"
import * as sideConversations from "../ipc/btw-chat"
import { afterEach, describe, expect, it, vi } from "vitest"
import { PendingNotificationScheduler } from "./pending-notification-scheduler"
import { coordinatorWorkerManager } from "./coordinator-worker-manager"
import { workflowRunManager } from "./workflow/run-manager"
import {
  onLocalThreadRunLeaseReleased,
  claimLocalThreadRunLease,
  getLocalThreadRunLease,
  releaseLocalThreadRunLease
} from "./thread-run-lease"
import type { AgentRunExecutionContext, AgentRunTerminal } from "./agent-run-service"
import type { PersistedWorkflowRun } from "./workflow/types"

/**
 * The regression these cover is a combination, not a single side: the desktop
 * and the Zhaohu runner each behaved correctly alone, and the existing
 * notification tests exercise them that way. Summarising twice only appears
 * when both observe the same completion, which is the ordinary case whenever
 * somebody has the thread open while a remote run finishes.
 *
 * The fake run body below matters as much as any assertion. A `startRun` stub
 * that only resolves cannot see the run body claim the notification, and it
 * cannot report a failure the way the real body does — it sends the error to
 * the renderer and returns normally. Both blind spots hid a real defect.
 */

const THREAD = "thread-1"
const WORKSPACE = "/tmp/workspace"

function persistedRun(overrides: Partial<PersistedWorkflowRun> = {}): PersistedWorkflowRun {
  return {
    version: 1,
    runId: "wf_1",
    threadId: THREAD,
    workflowName: "test",
    script: "",
    scriptSha256: "sha",
    status: "completed",
    phases: [],
    currentPhase: null,
    agents: [],
    logs: [],
    journal: [],
    stats: {} as PersistedWorkflowRun["stats"],
    startedAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
    ...overrides
  }
}

/**
 * Stands in for the pending set the real manager keeps on disk: runs are
 * discoverable newest-first until somebody claims one, the lookup honours the
 * owner filter, and a delivered turn removes it. The scheduler and the run body
 * both go through this, so a claim taken twice is visible here the way it is in
 * production.
 */
function pendingRuns(...runs: PersistedWorkflowRun[]) {
  const queue = [...runs]
  const inFlight = new Set<string>()
  const delivered = new Set<string>()
  const next = (owner?: "desktop" | "managed"): PersistedWorkflowRun | null =>
    queue.find(
      (run) =>
        !inFlight.has(run.runId) &&
        !delivered.has(run.runId) &&
        (owner === undefined || (run.notificationOwner ?? "desktop") === owner)
    ) ?? null

  vi.spyOn(workflowRunManager, "findPendingNotification").mockImplementation(() => next())
  vi.spyOn(workflowRunManager, "findPendingNotificationAsync").mockImplementation(
    async (_workspacePath, _threadId, options) => next(options?.owner)
  )
  vi.spyOn(workflowRunManager, "claimPendingNotificationAsync").mockImplementation(
    async (_workspacePath, _threadId, options) => {
      const run = next(options?.owner)
      if (run) inFlight.add(run.runId)
      return run
    }
  )
  vi.spyOn(workflowRunManager, "clearNotificationInFlight").mockImplementation((runId) => {
    inFlight.delete(runId)
  })
  return {
    /**
     * What the run body does: claim one of its own, report it, mark it
     * delivered. Owner-scoped like the real one — claiming whatever was newest
     * let a desktop summary report a run owed to Zhaohu.
     */
    deliverOne: async (
      owner: "desktop" | "managed" = "desktop"
    ): Promise<PersistedWorkflowRun | null> => {
      const claimed = await workflowRunManager.claimPendingNotificationAsync(WORKSPACE, THREAD, {
        owner
      })
      if (claimed) {
        delivered.add(claimed.runId)
        workflowRunManager.clearNotificationInFlight(claimed.runId)
      }
      return claimed
    }
  }
}

interface Harness {
  scheduler: PendingNotificationScheduler
  startRun: ReturnType<typeof vi.fn>
  timers: { run: () => void; pending: () => number; delays: () => number[] }
}

function createHarness(options: {
  agentMode: string
  botMetadata?: Record<string, unknown>
  runBody?: () => Promise<void>
  environmentForcesCoordinator?: boolean
  /**
   * What the run body reports through onRunTerminated. Defaults to an ordinary
   * success; the interesting cases resolve normally while reporting a failure,
   * because that is exactly what the real body does with a model error.
   */
  terminal?: AgentRunTerminal
  /** The run was aborted. The body reports this separately from its terminal. */
  cancelled?: boolean
}): Harness {
  const runBody = options.runBody ?? (async () => undefined)
  const startRun = vi.fn(
    async (_request: unknown, _delivery: unknown, context: AgentRunExecutionContext) => {
      await runBody()
      if (options.cancelled) context.onRunCancelled?.()
      context.onRunTerminated?.(options.terminal ?? { outcome: "success", code: "normal" })
      return { completion: Promise.resolve() } as never
    }
  )
  // Honours clearTimer, so "one wake per thread" is observable here. A fake that
  // only ever appends made a replaced wake look like an extra pending one.
  const queued = new Map<number, { callback: () => void; delayMs: number }>()
  let nextTimerId = 1
  const scheduler = new PendingNotificationScheduler({
    getThread: (() =>
      ({
        thread_id: THREAD,
        metadata: JSON.stringify({
          workspacePath: WORKSPACE,
          agentMode: options.agentMode,
          ...options.botMetadata
        })
      }) as never) as never,
    startRun: startRun as never,
    getDelivery: (() => ({}) as never) as never,
    createRunId: () => "fixed",
    isCoordinatorModeForcedByEnvironment: () => options.environmentForcesCoordinator === true,
    setTimer: ((callback: () => void, delayMs: number) => {
      const id = nextTimerId++
      queued.set(id, { callback, delayMs })
      return id as never
    }) as never,
    clearTimer: ((id: number) => {
      queued.delete(id)
    }) as never,
    log: () => undefined
  })
  return {
    scheduler,
    startRun,
    timers: {
      run: () => {
        const due = [...queued.values()]
        queued.clear()
        for (const timer of due) timer.callback()
      },
      pending: () => queued.size,
      delays: () => [...queued.values()].map((timer) => timer.delayMs)
    }
  }
}

/** The run context the scheduler hands the run body, from the last start. */
function lastContext(startRun: ReturnType<typeof vi.fn>): AgentRunExecutionContext {
  return startRun.mock.calls[startRun.mock.calls.length - 1]?.[2] as AgentRunExecutionContext
}

function coordinatorOwnedBy(owner: "desktop" | "managed"): void {
  vi.spyOn(coordinatorWorkerManager, "hasNotifications").mockImplementation(
    (_threadId, queryOptions) => (queryOptions?.owner ?? owner) === owner
  )
  vi.spyOn(coordinatorWorkerManager, "hasAutoRunnableNotifications").mockImplementation(
    (_threadId, queryOptions) => (queryOptions?.owner ?? owner) === owner
  )
}

it("preserves B racing with the lease release of consumed failed A", async () => {
  let pending = true
  vi.spyOn(coordinatorWorkerManager, "hasNotifications").mockImplementation(() => pending)
  vi.spyOn(coordinatorWorkerManager, "hasAutoRunnableNotifications").mockImplementation(
    () => pending
  )
  const { scheduler, startRun, timers } = createHarness({
    agentMode: "coordinator",
    terminal: { outcome: "error", code: "provider_error", coordinatorNotificationDelivered: true },
    runBody: async () => {
      pending = false
    }
  })
  let injected = false
  const off = onLocalThreadRunLeaseReleased((lease) => {
    if (lease.threadId !== THREAD || injected) return
    injected = true
    pending = true
    scheduler.requestCheck(THREAD)
  })
  try {
    await scheduler.check(THREAD)
    expect(injected).toBe(true)
    expect(startRun).toHaveBeenCalledTimes(2)
    expect(pending).toBe(false)
    expect(timers.pending()).toBe(0)
  } finally {
    off()
    scheduler.stop()
  }
})

it("drains a deferred batch after a consumed failure without relying on a renderer event", async () => {
  let batches = 2
  vi.spyOn(coordinatorWorkerManager, "hasAutoRunnableNotifications").mockImplementation(
    () => batches > 0
  )
  const { scheduler, startRun, timers } = createHarness({
    agentMode: "coordinator",
    terminal: { outcome: "error", code: "provider_error", coordinatorNotificationDelivered: true },
    runBody: async () => {
      batches--
    }
  })
  try {
    await scheduler.check(THREAD)
    expect(startRun).toHaveBeenCalledTimes(2)
    expect(batches).toBe(0)
    expect(timers.pending()).toBe(0)
  } finally {
    scheduler.stop()
  }
})

it("retains a retry wake when pre-input notification restoration finishes after completion", async () => {
  let pending = true
  let restore!: () => void
  const receiptRead = new Promise<void>((resolve) => {
    restore = resolve
  })
  vi.spyOn(coordinatorWorkerManager, "hasNotifications").mockImplementation(() => pending)
  vi.spyOn(coordinatorWorkerManager, "hasAutoRunnableNotifications").mockImplementation(
    () => pending
  )
  const { scheduler, timers } = createHarness({
    agentMode: "coordinator",
    terminal: { outcome: "error", code: "provider_error" },
    runBody: async () => {
      pending = false
      void receiptRead.then(() => {
        pending = true
      })
    }
  })
  try {
    await scheduler.check(THREAD)
    restore()
    await receiptRead
    expect(pending).toBe(true)
    expect(timers.pending()).toBe(1)
  } finally {
    restore()
    scheduler.stop()
  }
})

afterEach(() => {
  vi.restoreAllMocks()
})

describe("pending notification scheduler", () => {
  it("skips a closed side conversation before reading pending notifications", async () => {
    const { scheduler, startRun, timers } = createHarness({ agentMode: "coordinator" })
    const read = vi.spyOn(coordinatorWorkerManager, "hasAutoRunnableNotifications")
    const threadId = "btw-00000000-0000-4000-8000-000000000001-00000000-0000-4000-8000-000000000002"

    await expect(scheduler.check(threadId)).resolves.toEqual({ started: false, reason: "thread-missing" })
    expect(read).not.toHaveBeenCalled()
    expect(startRun).not.toHaveBeenCalled()
    expect(timers.pending()).toBe(0)
  })

  it("rechecks the side lifetime if it closes during a workflow notification read", async () => {
    const { scheduler, startRun, timers } = createHarness({ agentMode: "workflow" })
    const lifetime = new AbortController()
    vi.spyOn(sideConversations, "getSideThreadLifetimeSignal").mockReturnValue(lifetime.signal)
    const pending = Promise.withResolvers<PersistedWorkflowRun>()
    vi.spyOn(workflowRunManager, "findPendingNotificationAsync").mockReturnValueOnce(pending.promise)

    const check = scheduler.check(THREAD)
    lifetime.abort()
    pending.resolve(persistedRun())

    await expect(check).resolves.toEqual({ started: false, reason: "thread-missing" })
    expect(startRun).not.toHaveBeenCalled()
    expect(getLocalThreadRunLease(THREAD)).toBeUndefined()
    expect(timers.pending()).toBe(0)
  })

  it("dispatches durable managed work without claiming or running a desktop summary", async () => {
    const run = persistedRun({ notificationOwner: "desktop" })
    const runs = pendingRuns(run)
    const { scheduler, startRun } = createHarness({ agentMode: "workflow" })
    const dispatch = vi.fn(async () => true)
    scheduler.setManagedDispatcher(dispatch)
    expect(await scheduler.check(THREAD)).toEqual({ started: false, reason: "managed-queue" })
    expect(dispatch).toHaveBeenCalledWith({
      threadId: THREAD,
      kind: "workflow",
      key: "wf_1",
      runStartedAt: run.startedAt
    })
    expect(startRun).not.toHaveBeenCalled()
    expect(await runs.deliverOne()).not.toBeNull()
  })

  it.each([undefined, "normal"])(
    "routes a Bot receipt without a user-selected workflow mode (%s)",
    async (mode) => {
      const runs = pendingRuns(persistedRun({ notificationOwner: "desktop" }))
      const { scheduler, startRun } = createHarness({
        agentMode: "normal",
        botMetadata: { agentMode: mode, botId: "local-bot", botHostId: "local" }
      })
      const dispatch = vi.fn(async () => true)
      scheduler.setManagedDispatcher(dispatch)
      expect(await scheduler.check(THREAD)).toEqual({ started: false, reason: "managed-queue" })
      expect(dispatch).toHaveBeenCalledOnce()
      expect(startRun).not.toHaveBeenCalled()
      expect(await runs.deliverOne()).not.toBeNull()
    }
  )

  it.each([{}, { botId: "b", botHostId: "remote" }, { botHostId: "local" }])(
    "does not enable workflow notifications for an ordinary or unbound thread: %j",
    async (botMetadata) => {
      pendingRuns(persistedRun({ notificationOwner: "desktop" }))
      const { scheduler, startRun } = createHarness({ agentMode: "normal", botMetadata })
      const dispatch = vi.fn(async () => true)
      scheduler.setManagedDispatcher(dispatch)
      expect(await scheduler.check(THREAD)).toEqual({
        started: false,
        reason: "not-a-background-mode"
      })
      expect(dispatch).not.toHaveBeenCalled()
      expect(startRun).not.toHaveBeenCalled()
    }
  )

  it.each(["coordinator", "workflow"])("isolates %s summaries from the previous stream", async (agentMode) => {
    if (agentMode === "coordinator") coordinatorOwnedBy("desktop")
    else pendingRuns(persistedRun({ notificationOwner: "desktop" }))
    langchain.initializeGlobalInstance(new AsyncLocalStorage())
    const inherited = vi.fn()
    const { scheduler } = createHarness({
      agentMode,
      runBody: async () => { inherited(langchain.getRunnableConfig()?.callbacks) }
    })
    const callbacks = [{ name: "StreamMessagesHandler" }]
    await langchain.runWithConfig({ callbacks }, async () => {
      await scheduler.check(THREAD)
      expect(langchain.getRunnableConfig()?.callbacks).toBe(callbacks)
    })
    expect(inherited).toHaveBeenCalledWith(undefined)
  })

  it("keeps ordinary desktop behavior when the optional queue declines a thread", async () => {
    pendingRuns(persistedRun({ notificationOwner: "desktop" }))
    const { scheduler, startRun } = createHarness({ agentMode: "workflow" })
    scheduler.setManagedDispatcher(async () => false)
    await scheduler.check(THREAD)
    expect(startRun).toHaveBeenCalledTimes(1)
  })

  it("retries queue failure within the existing budget without an unscoped fallback", async () => {
    pendingRuns(persistedRun({ notificationOwner: "desktop" }))
    const { scheduler, startRun, timers } = createHarness({ agentMode: "workflow" })
    scheduler.setManagedDispatcher(async () => {
      throw new Error("queue full")
    })
    await scheduler.check(THREAD)
    expect(startRun).not.toHaveBeenCalled()
    expect(timers.pending()).toBe(1)
    scheduler.stop()
  })

  it("leaves the notification for the run body to claim", async () => {
    const runs = pendingRuns(persistedRun({ notificationOwner: "desktop" }))
    let claimedByBody: PersistedWorkflowRun | null | undefined
    const { scheduler, startRun } = createHarness({
      agentMode: "workflow",
      runBody: async () => {
        claimedByBody = await runs.deliverOne()
      }
    })

    const outcome = await scheduler.check(THREAD)

    expect(outcome).toEqual({ started: true })
    expect(startRun).toHaveBeenCalledTimes(1)
    // The whole point: claiming here as well left the body with nothing to
    // report, so the turn ended as a stale trigger and the run stayed in flight
    // for the life of the process — no summary, and no way back to it.
    expect(claimedByBody?.runId).toBe("wf_1")
  })

  it("leaves a Zhaohu-owned summary to the runner that started it", async () => {
    const runs = pendingRuns(persistedRun({ notificationOwner: "managed" }))
    const { scheduler, startRun } = createHarness({ agentMode: "workflow" })

    const outcome = await scheduler.check(THREAD)

    expect(outcome).toEqual({ started: false, reason: "no-pending-notification" })
    expect(startRun).not.toHaveBeenCalled()
    // Left claimable, or the managed runner has nothing to pick up either.
    expect(await runs.deliverOne("managed")).not.toBeNull()
  })

  it("still finds an older desktop run standing behind a managed one", async () => {
    // The scan is newest-first. Reading the newest and deciding from it meant a
    // run owed to Zhaohu stood in front of the desktop's own and hid it for good.
    const runs = pendingRuns(
      persistedRun({ runId: "wf_new", notificationOwner: "managed" }),
      persistedRun({ runId: "wf_old", notificationOwner: "desktop" })
    )
    let claimedByBody: PersistedWorkflowRun | null | undefined
    const { scheduler, startRun } = createHarness({
      agentMode: "workflow",
      runBody: async () => {
        claimedByBody = await runs.deliverOne()
      }
    })

    expect(await scheduler.check(THREAD)).toEqual({ started: true })
    expect(startRun).toHaveBeenCalledTimes(1)
    expect(claimedByBody?.runId).toBe("wf_old")
  })

  it("treats a run recorded before ownership existed as the desktop's", async () => {
    pendingRuns(persistedRun())
    const { scheduler, startRun } = createHarness({ agentMode: "workflow" })
    await scheduler.check(THREAD)
    expect(startRun).toHaveBeenCalledTimes(1)
  })

  it("yields to a turn already holding the thread instead of preempting it", async () => {
    const runs = pendingRuns(persistedRun({ notificationOwner: "desktop" }))
    const { scheduler, startRun } = createHarness({ agentMode: "workflow" })
    const claim = claimLocalThreadRunLease({ threadId: THREAD, owner: "im", runId: "im-run" })
    expect(claim.acquired).toBe(true)
    try {
      const outcome = await scheduler.check(THREAD)
      expect(outcome).toEqual({ started: false, reason: "thread-busy" })
      expect(startRun).not.toHaveBeenCalled()
      expect(await runs.deliverOne()).not.toBeNull()
    } finally {
      releaseLocalThreadRunLease(THREAD, "im", "im-run")
    }
  })

  it("does not summarise twice when two checks race one completion", async () => {
    const runs = pendingRuns(persistedRun({ notificationOwner: "desktop" }))
    const { scheduler, startRun } = createHarness({
      agentMode: "workflow",
      runBody: async () => {
        await runs.deliverOne()
      }
    })
    await Promise.all([scheduler.check(THREAD), scheduler.check(THREAD)])
    expect(startRun).toHaveBeenCalledTimes(1)
  })

  it("summarises a result that arrives while it is summarising the previous one", async () => {
    const runs = pendingRuns(
      persistedRun({ runId: "wf_1", notificationOwner: "desktop" }),
      persistedRun({ runId: "wf_2", notificationOwner: "desktop" })
    )
    let asked = false
    const harness = createHarness({
      agentMode: "workflow",
      runBody: async () => {
        await runs.deliverOne()
        if (asked) return
        asked = true
        // The second completion lands mid-turn. Its only wake would have been
        // the lease going idle — and the lease it is waiting on is this
        // scheduler's own, so without a recorded re-check it waits forever.
        await harness.scheduler.check(THREAD)
      }
    })

    await harness.scheduler.check(THREAD)

    expect(harness.startRun).toHaveBeenCalledTimes(2)
  })

  it("runs its own summary as the desktop even though it releases its own lease", async () => {
    pendingRuns(persistedRun({ notificationOwner: "desktop" }))
    const { scheduler, startRun } = createHarness({ agentMode: "workflow" })
    await scheduler.check(THREAD)

    const context = lastContext(startRun)
    // Two different questions. The lease is managed here because this scheduler
    // releases it itself; anything the turn launches is still owed to the
    // desktop, and inferring the second from the first handed it to a runner
    // with no callback for it.
    expect(context.localRunLease?.managedExternally).toBe(true)
    expect(context.backgroundNotificationOwner).toBe("desktop")
  })

  it("leaves a coordinator result to the transport that launched the worker", async () => {
    coordinatorOwnedBy("managed")
    const { scheduler, startRun } = createHarness({ agentMode: "coordinator" })
    const outcome = await scheduler.check(THREAD)
    expect(outcome).toEqual({ started: false, reason: "no-pending-notification" })
    expect(startRun).not.toHaveBeenCalled()
  })

  it("runs a coordinator summary the desktop still owns", async () => {
    coordinatorOwnedBy("desktop")
    const { scheduler, startRun } = createHarness({ agentMode: "coordinator" })
    await scheduler.check(THREAD)
    expect(startRun).toHaveBeenCalledTimes(1)
  })

  it("summarises a thread the environment forces into coordinator mode", async () => {
    coordinatorOwnedBy("desktop")
    // Persisted metadata still says normal; the run body would resolve
    // coordinator anyway. Reading only the metadata dropped every summary on
    // these threads without a trace.
    const { scheduler, startRun } = createHarness({
      agentMode: "normal",
      environmentForcesCoordinator: true
    })
    await scheduler.check(THREAD)
    expect(startRun).toHaveBeenCalledTimes(1)
  })

  it("holds the summary after a stop, and lets a new user message release it", async () => {
    coordinatorOwnedBy("desktop")
    const { scheduler, startRun } = createHarness({ agentMode: "coordinator" })
    scheduler.suppressAfterStop(THREAD)
    expect(await scheduler.check(THREAD)).toEqual({
      started: false,
      reason: "suppressed-after-stop"
    })
    expect(startRun).not.toHaveBeenCalled()

    scheduler.suppressAfterStop(THREAD, false)
    await scheduler.check(THREAD)
    expect(startRun).toHaveBeenCalledTimes(1)
  })

  it.each(["workflow", "coordinator"] as const)(
    "honors a stop arriving during %s dispatch, then resumes with new input",
    async (agentMode) => {
      if (agentMode === "workflow") pendingRuns(persistedRun({ notificationOwner: "desktop" }))
      else coordinatorOwnedBy("desktop")
      const { scheduler, startRun } = createHarness({ agentMode })
      const dispatch = vi.fn(async () => false).mockImplementationOnce(async () => {
        scheduler.suppressAfterStop(THREAD)
        return false
      })
      scheduler.setManagedDispatcher(dispatch)
      expect(await scheduler.check(THREAD)).toEqual({ started: false, reason: "suppressed-after-stop" })
      expect(startRun).not.toHaveBeenCalled()
      scheduler.suppressAfterStop(THREAD, false)
      await vi.waitFor(() => expect(startRun).toHaveBeenCalledOnce())
    }
  )

  it("leaves retry timers intact when a turn starts without a previous stop", async () => {
    coordinatorOwnedBy("desktop")
    const { scheduler, timers } = createHarness({
      agentMode: "coordinator",
      terminal: { outcome: "error", code: "provider_error" }
    })
    await scheduler.check(THREAD)
    expect(timers.pending()).toBe(1)
    scheduler.suppressAfterStop(THREAD, false)
    expect(timers.pending()).toBe(1)
  })

  it("does not strand the summary when a new message lifts the hold", async () => {
    coordinatorOwnedBy("desktop")
    const { scheduler, startRun } = createHarness({ agentMode: "coordinator" })
    scheduler.suppressAfterStop(THREAD)
    await scheduler.check(THREAD)
    expect(startRun).not.toHaveBeenCalled()

    // Stop has no expiry timer. New user input must recheck the pending result.
    scheduler.suppressAfterStop(THREAD, false)
    await vi.waitFor(() => expect(startRun).toHaveBeenCalledTimes(1))
  })

  it("summarises a finished workflow with no window open to relay it", async () => {
    const runs = pendingRuns(persistedRun({ notificationOwner: "desktop" }))
    const { scheduler, startRun } = createHarness({
      agentMode: "workflow",
      runBody: async () => {
        await runs.deliverOne()
      }
    })
    scheduler.start()
    try {
      // The run manager broadcasts this to renderers, and the page used to be
      // what acted on it. It no longer decides, and a broadcast to no open
      // window reaches nobody — so a run that finished with the app closed to
      // the tray waited for the next hydrate instead of being reported. There
      // is no window here either, which is the point.
      workflowRunManager.kickNextPendingNotification(WORKSPACE, THREAD)
      await vi.waitFor(() => expect(startRun).toHaveBeenCalledTimes(1))
    } finally {
      scheduler.stop()
    }

    // And the subscription is given back, or a stopped scheduler keeps working.
    workflowRunManager.kickNextPendingNotification(WORKSPACE, THREAD)
    await new Promise((resolve) => setTimeout(resolve, 20))
    expect(startRun).toHaveBeenCalledTimes(1)
  })

  it.each(["workflow", "coordinator"])(
    "keeps a stopped %s summary idle until new user input",
    async (agentMode) => {
      if (agentMode === "workflow") pendingRuns(persistedRun({ notificationOwner: "desktop" }))
      else coordinatorOwnedBy("desktop")
      const { scheduler, startRun, timers } = createHarness({ agentMode })
      scheduler.suppressAfterStop(THREAD)
      await scheduler.check(THREAD)
      expect(startRun).not.toHaveBeenCalled()

      // Time passing or another hydration/completion check must not undo Stop.
      expect(timers.pending()).toBe(0)
      vi.spyOn(Date, "now").mockReturnValue(Date.now() + 60_000)
      timers.run()
      expect(await scheduler.check(THREAD)).toEqual({
        started: false,
        reason: "suppressed-after-stop"
      })
      expect(startRun).not.toHaveBeenCalled()

      scheduler.suppressAfterStop(THREAD, false)
      await vi.waitFor(() => expect(startRun).toHaveBeenCalledTimes(1))
    }
  )

  it("honours Stop while workflow history discovery is in flight", async () => {
    let resolvePending!: (run: PersistedWorkflowRun) => void
    vi.spyOn(workflowRunManager, "findPendingNotificationAsync").mockImplementation(
      () =>
        new Promise((resolve) => {
          resolvePending = resolve
        })
    )
    const { scheduler, startRun } = createHarness({ agentMode: "workflow" })
    const checking = scheduler.check(THREAD)
    scheduler.suppressAfterStop(THREAD)
    resolvePending(persistedRun({ notificationOwner: "desktop" }))

    expect(await checking).toEqual({ started: false, reason: "suppressed-after-stop" })
    expect(startRun).not.toHaveBeenCalled()
    expect(await scheduler.check(THREAD)).toEqual({
      started: false,
      reason: "suppressed-after-stop"
    })
  })

  it("retries a model failure the run body reported and then swallowed", async () => {
    coordinatorOwnedBy("desktop")
    // The body sends the error to the renderer and returns normally, so the
    // completion promise resolves. Reading only that counted this as a
    // delivered summary: the failure budget was cleared and nothing retried.
    const { scheduler, startRun, timers } = createHarness({
      agentMode: "coordinator",
      terminal: { outcome: "error", code: "provider_error", message: "upstream unavailable" }
    })

    expect((await scheduler.check(THREAD)).started).toBe(false)
    expect(startRun).toHaveBeenCalledTimes(1)
    expect(timers.pending()).toBe(1)
  })

  it("ends a failed notification already committed to context without arming a retry", async () => {
    coordinatorOwnedBy("desktop")
    let pending = true
    vi.mocked(coordinatorWorkerManager.hasNotifications).mockImplementation(() => pending)
    vi.mocked(coordinatorWorkerManager.hasAutoRunnableNotifications).mockImplementation(
      () => pending
    )
    const { scheduler, startRun, timers } = createHarness({
      agentMode: "coordinator",
      runBody: async () => {
        pending = false
      },
      terminal: { outcome: "error", code: "provider_error", coordinatorNotificationDelivered: true }
    })
    await scheduler.check(THREAD)
    expect(startRun).toHaveBeenCalledTimes(1)
    expect(timers.pending()).toBe(0)
    await scheduler.check(THREAD)
    expect(startRun).toHaveBeenCalledTimes(1)
    pending = true
    await scheduler.check(THREAD)
    expect(startRun).toHaveBeenCalledTimes(2)
  })

  it("does not retry a summary that was aborted", async () => {
    coordinatorOwnedBy("desktop")
    // An abort does not classify itself, so it reaches the terminal contract as
    // plain `unknown` — indistinguishable from a run that ended without saying
    // why, and retried two seconds later against a thread somebody had just
    // pressed Stop on.
    const { scheduler, startRun, timers } = createHarness({
      agentMode: "coordinator",
      cancelled: true,
      terminal: { outcome: "unknown", code: "unknown" }
    })

    expect((await scheduler.check(THREAD)).started).toBe(false)
    expect(startRun).toHaveBeenCalledTimes(1)
    expect(timers.pending()).toBe(0)
  })

  it("does not schedule a late failure retry after Stop", async () => {
    coordinatorOwnedBy("desktop")
    // A provider failure can settle after Stop has already cancelled its wake.
    const { scheduler, timers } = createHarness({
      agentMode: "coordinator",
      terminal: { outcome: "error", code: "provider_error" }
    })

    const started = scheduler.check(THREAD)
    scheduler.suppressAfterStop(THREAD)
    await started

    expect(timers.pending()).toBe(0)
  })

  it("does not retry a summary a hook deliberately halted", async () => {
    coordinatorOwnedBy("desktop")
    const { scheduler, startRun, timers } = createHarness({
      agentMode: "coordinator",
      terminal: { outcome: "error", code: "hook_halt", message: "Stop hook halted the turn" }
    })

    expect((await scheduler.check(THREAD)).started).toBe(false)
    expect(startRun).toHaveBeenCalledTimes(1)
    // A halt is a decision, not a fault. Retrying it fights whoever made it.
    expect(timers.pending()).toBe(0)
  })

  it("does not let its own released lease reset the failure budget", async () => {
    coordinatorOwnedBy("desktop")
    // The lease this reacts to most often is the scheduler's own, released by
    // the summary that just failed. Counting that as a fresh reason to try
    // cleared the budget on every pass, so a summary that could not succeed was
    // retried without end — each attempt flashing the thread's loading state on
    // and off, which is what a broken summary looked like on screen.
    const { scheduler, startRun, timers } = createHarness({
      agentMode: "coordinator",
      terminal: { outcome: "error", code: "provider_error" },
      runBody: async () => {
        // Something asks while the summary holds the lease, so the thread is
        // parked for the idle wake — the state that turned a bounded retry into
        // a loop.
        await scheduler.check(THREAD)
      }
    })
    scheduler.start()
    try {
      await scheduler.check(THREAD)
      for (let pass = 0; pass < 8; pass += 1) {
        timers.run()
        await new Promise((resolve) => setTimeout(resolve, 5))
      }
      expect(startRun.mock.calls.length).toBeLessThanOrEqual(3)
    } finally {
      scheduler.stop()
    }
  })

  it("stops retrying a summary that keeps failing, and tries again when asked afresh", async () => {
    coordinatorOwnedBy("desktop")
    const { scheduler, startRun, timers } = createHarness({
      agentMode: "coordinator",
      terminal: { outcome: "error", code: "provider_error" }
    })

    await scheduler.check(THREAD)
    expect(startRun).toHaveBeenCalledTimes(1)
    expect(timers.pending()).toBe(1)

    timers.run()
    await vi.waitFor(() => expect(startRun).toHaveBeenCalledTimes(2))
    await vi.waitFor(() => expect(timers.pending()).toBe(1))

    timers.run()
    await vi.waitFor(() => expect(startRun).toHaveBeenCalledTimes(3))
    // Bounded: the notification stays queued either way, so an unbounded wake
    // loop would only spin on it.
    await new Promise((resolve) => setTimeout(resolve, 10))
    expect(timers.pending()).toBe(0)
    expect(startRun).toHaveBeenCalledTimes(3)

    // A fresh ask does not lift it. It used to, and that is precisely why the
    // budget bounded nothing: something asks on almost every failed pass — a
    // lease going idle, a second result arriving — so the count was cleared
    // about as often as it was raised.
    expect(await scheduler.check(THREAD)).toEqual({
      started: false,
      reason: "summary-attempts-exhausted"
    })
    expect(startRun).toHaveBeenCalledTimes(3)

    // The cooldown lifts it, so a run of bad luck cannot disable a thread's
    // summaries for the life of the process. The notification stayed queued
    // throughout, so this attempt still finds it.
    vi.spyOn(Date, "now").mockReturnValue(Date.now() + 120_000)
    await scheduler.check(THREAD)
    expect(startRun).toHaveBeenCalledTimes(4)
  })
})

// Exercise the actual durable Bot queue and scheduler together. The controlled
// runtime reports real terminal codes; it does not launch an app or a model.
function botNotificationHarness(runtime: BotRunPort) {
  const db = new NativeSqliteAdapter(new DatabaseSync(":memory:"))
  const store = new BotStore(db)
  const host = new LocalBotHost(store, runtime)
  const bot = host.create({ name: "Notification QA", instructions: "", color: "#123456", modelRef: null })
  const metadata = { botId: bot.id, botHostId: "local", agentMode: "workflow", workspacePath: WORKSPACE }
  const harness = createHarness({ agentMode: "workflow", botMetadata: metadata })
  harness.scheduler.setManagedDispatcher(createBotNotificationDispatcher(
    () => ({ metadata: JSON.stringify(metadata) }), () => host
  ))
  return { ...harness, db, store, host, bot, close: async () => {
    await host.stop()
    harness.scheduler.stop()
    db.close()
  } }
}

describe("durable Bot notification attempts", () => {
  it.each(["provider", "setup"])("retries %s failure after the existing delay, coalesces early events and never replays success", async (failure) => {
    let now = Date.now()
    vi.spyOn(Date, "now").mockImplementation(() => now)
    const runs = pendingRuns(persistedRun())
    let attempts = 0
    const runtime: BotRunPort = {
      onAvailable: () => () => {},
      acquire: () => {
        const attempt = ++attempts
        return {
          notificationTerminal: () => failure === "setup" && attempt === 1 ? undefined
            : { outcome: attempt === 1 ? "error" : "success", code: attempt === 1 ? "provider_error" : "normal" },
          execute: async () => {
            h.scheduler.requestCheck(h.bot.threadId) // IPC renotify before durable settle
            if (attempt === 1) {
              if (failure === "setup") throw new Error("synthetic setup failure")
              return { state: "failed", reason: "synthetic provider failure" }
            }
            await runs.deliverOne()
            return { state: "completed", result: "Summary delivered" }
          },
          release: () => h.scheduler.requestCheck(h.bot.threadId)
        }
      }
    }
    const h = botNotificationHarness(runtime)
    try {
      await h.scheduler.check(h.bot.threadId)
      expect(attempts).toBe(1)
      expect(h.timers.delays()).toEqual([2000])
      now += 1999
      await h.scheduler.check(h.bot.threadId)
      expect(attempts).toBe(1)
      now += 1
      h.timers.run()
      await vi.waitFor(() => expect(h.store.recentTasks().filter(t => t.state === "completed")).toHaveLength(1))
      await vi.waitFor(() => expect(h.timers.pending()).toBe(0))
      await h.scheduler.check(h.bot.threadId)
      expect(attempts).toBe(2)
      expect(h.store.recentTasks().map(t => t.state).sort()).toEqual(["completed", "failed"])
      expect(h.startRun).not.toHaveBeenCalled()
    } finally { await h.close() }
  })

  it("bounds persistent failures to three attempts and preserves the original cooldown", async () => {
    let now = Date.now()
    vi.spyOn(Date, "now").mockImplementation(() => now)
    pendingRuns(persistedRun())
    let attempts = 0
    const h = botNotificationHarness({
      onAvailable: () => () => {},
      acquire: () => ({
        notificationTerminal: () => ({ outcome: "error", code: "provider_error" }),
        execute: async () => { attempts++; return { state: "failed", reason: "provider unavailable" } },
        release() {}
      })
    })
    try {
      for (let i = 0; i < 3; i++) {
        await h.scheduler.check(h.bot.threadId)
        now += 2000
      }
      expect(attempts).toBe(3)
      // An earlier wake may still be queued when a fresh external check ran
      // first; it must not bypass the spent budget or start a fourth attempt.
      h.timers.run()
      await vi.waitFor(() => expect(h.timers.pending()).toBe(0))
      expect((await h.scheduler.check(h.bot.threadId)).reason).toBe("summary-attempts-exhausted")
      expect(attempts).toBe(3)
      now += 60000
      await h.scheduler.check(h.bot.threadId)
      expect(attempts).toBe(4)
    } finally { await h.close() }
  })

  it.each(["cancelled", "hook_halt", "failure_fuse", "prompt_blocked"])("does not resurrect %s after repeated discovery or dispatcher recreation", async (code) => {
    pendingRuns(persistedRun())
    let attempts = 0
    const h = botNotificationHarness({
      onAvailable: () => () => {},
      acquire: () => ({
        notificationTerminal: () => ({ outcome: "error", code }),
        execute: async () => { attempts++; return { state: "failed", reason: code } },
        release() {}
      })
    })
    try {
      await h.scheduler.check(h.bot.threadId)
      expect(h.timers.pending()).toBe(0)
      await h.scheduler.check(h.bot.threadId)
      const dispatch = createBotNotificationDispatcher(
        () => ({ metadata: JSON.stringify({ botId: h.bot.id, botHostId: "local" }) }), () => h.host
      )
      const first = h.store.recentTasks()[0]
      expect(first.origin.kind).toBe("notification")
      if (first.origin.kind !== "notification") throw new Error("unexpected origin")
      await dispatch({ threadId: h.bot.threadId, kind: "workflow", key: first.origin.key, runStartedAt: first.origin.runStartedAt })
      expect(attempts).toBe(1)
      expect(h.store.notificationTerminal(first.id)).toEqual({ outcome: "error", code })
    } finally { await h.close() }
  })

  it("shutdown releases a queued notification check without starting a model", async () => {
    pendingRuns(persistedRun())
    const h = botNotificationHarness({ onAvailable: () => () => {}, acquire: () => null })
    try {
      const check = h.scheduler.check(h.bot.threadId)
      await vi.waitFor(() => expect(h.store.recentTasks()).toHaveLength(1))
      await h.host.stop()
      expect(await check).toEqual({ started: false, reason: "managed-queue" })
      expect(h.store.recentTasks()[0].state).toBe("queued")
      expect(h.startRun).not.toHaveBeenCalled()
    } finally { await h.close() }
  })

  it("does not issue a retry permit after durable settlement fails", async () => {
    pendingRuns(persistedRun())
    let attempts = 0
    const h = botNotificationHarness({
      onAvailable: () => () => {},
      acquire: () => ({
        notificationTerminal: () => ({ outcome: "error", code: "provider_error" }),
        execute: async () => { attempts++; return { state: "failed" } },
        release() {}
      })
    })
    vi.spyOn(h.store, "settleRun").mockImplementation(() => { throw new Error("synthetic storage failure") })
    try {
      await h.scheduler.check(h.bot.threadId)
      await h.scheduler.check(h.bot.threadId)
      expect(attempts).toBe(1)
      expect(h.store.recentTasks()[0].state).toBe("running")
      expect(h.store.notificationTerminal(h.store.recentTasks()[0].id)).toBeUndefined()
    } finally { await h.close() }
  })
})

it("a consumed policy halt does not strand an older Bot workflow result", async () => {
  const runs = pendingRuns(persistedRun({ runId: "newest" }), persistedRun({ runId: "older" }))
  let attempts = 0
  const h = botNotificationHarness({
    onAvailable: () => () => {},
    acknowledgeWorkflowNotification: async () => { await runs.deliverOne() },
    acquire: () => {
      const attempt = ++attempts
      return {
        notificationTerminal: () => ({ outcome: attempt === 1 ? "error" : "success", code: attempt === 1 ? "hook_halt" : "normal" }),
        execute: async () => ({ state: attempt === 1 ? "failed" : "completed" }),
        release: () => h.scheduler.requestCheck(h.bot.threadId)
      }
    }
  })
  try {
    await h.scheduler.check(h.bot.threadId)
    expect(attempts).toBe(2)
    expect(h.store.recentTasks().map(t => t.state).sort()).toEqual(["completed", "failed"])
    expect(h.startRun).not.toHaveBeenCalled()
    expect(h.timers.pending()).toBe(0)
  } finally { await h.close() }
})

it("after a summary succeeds, a failed acknowledgement retries only the acknowledgement", async () => {
  let now = Date.now()
  vi.spyOn(Date, "now").mockImplementation(() => now)
  const runs = pendingRuns(persistedRun())
  let executions = 0, acknowledgements = 0
  const h = botNotificationHarness({
    onAvailable: () => () => {},
    acknowledgeWorkflowNotification: async () => {
      if (++acknowledgements === 1) throw new Error("synthetic ack write failure")
      await runs.deliverOne()
    },
    acquire: () => ({
      notificationTerminal: () => ({ outcome: "success", code: "normal" }),
      execute: async () => { executions++; return { state: "completed" } },
      release() {}
    })
  })
  try {
    await h.scheduler.check(h.bot.threadId)
    expect(executions).toBe(1)
    expect(h.timers.delays()).toEqual([2000])
    now += 2000
    await h.scheduler.check(h.bot.threadId)
    expect(executions).toBe(1)
    expect(acknowledgements).toBe(2)
  } finally { await h.close() }
})

it("scheduling overhead cannot consume the only managed retry wake", async () => {
  let now = 100000
  vi.spyOn(Date, "now").mockImplementation(() => now)
  pendingRuns(persistedRun())
  let due = 0, callback: (() => void) | undefined, attempts = 0
  const metadata = { botId: "b", botHostId: "local", agentMode: "workflow", workspacePath: WORKSPACE }
  const scheduler = new PendingNotificationScheduler({
    getThread: (() => ({ thread_id: THREAD, metadata: JSON.stringify(metadata) })) as never,
    setTimer: ((cb: () => void, delay: number) => { callback = cb; due = now + delay; now += 5; return 1 }) as never,
    clearTimer: () => {}, log: () => {}
  })
  scheduler.setManagedDispatcher(createBotNotificationDispatcher(
    () => ({ metadata: JSON.stringify(metadata) }), () => ({
      enqueueNotification: () => { attempts++; return { id: `task-${attempts}`, state: "queued" } as never },
      waitForNotification: async () => ({ outcome: "error", code: "provider_error" }),
      acknowledgeNotification: async () => false
    })
  ))
  try {
    await scheduler.check(THREAD)
    expect(attempts).toBe(1)
    now = due
    callback!()
    await new Promise(resolve => setImmediate(resolve))
    expect(attempts).toBe(2)
  } finally { scheduler.stop() }
})

it("a direct Stop persists before cleanup so restart cannot retry the stopped summary", async () => {
  const root = mkdtempSync(join(tmpdir(), "bot-notification-stop-"))
  const snapshot = join(root, "stopped.db")
  const run = persistedRun()
  pendingRuns(run)
  let finish!: () => void
  let entered = false
  const h = botNotificationHarness({
    onAvailable: () => () => {},
    acquire: (_bot, task) => ({
      notificationTerminal: () => ({ outcome: "error", code: "provider_error" }),
      execute: async () => {
        h.host.recordNotificationTerminal(task.id, { outcome: "error", code: "provider_error" })
        entered = true
        await new Promise<void>(resolve => { finish = resolve })
        return { state: "failed" }
      },
      release() {}
    })
  })
  let recovered: LocalBotHost | undefined, copy: NativeSqliteAdapter | undefined
  try {
    const pending = h.scheduler.check(h.bot.threadId)
    await vi.waitFor(() => expect(entered).toBe(true))
    const task = h.store.recentTasks()[0]
    h.host.cancel(task.id)
    // Crash snapshot while the original executor is still unwinding. No business
    // state is rewritten by the test; normal Store recovery sees this snapshot.
    h.db.exec(`VACUUM INTO '${snapshot.replaceAll("'", "''")}'`)
    copy = new NativeSqliteAdapter(new DatabaseSync(snapshot))
    const store = new BotStore(copy)
    store.recover()
    recovered = new LocalBotHost(store, { onAvailable: () => () => {}, acquire: () => null })
    recovered.enqueueNotification(h.bot.id, h.bot.threadId, "workflow", run.runId, "summary", undefined, run.startedAt)
    expect(store.recentTasks()).toHaveLength(1)
    expect(store.notificationTerminal(task.id)).toEqual({ outcome: "error", code: "cancelled" })
    finish()
    await pending
  } finally {
    finish?.()
    await recovered?.stop()
    copy?.close()
    await h.close()
    rmSync(root, { recursive: true, force: true })
  }
})

it("drains three reported crash interruptions and the remaining result without spending the retry budget", async () => {
  const pending = ["crashed-3", "crashed-2", "crashed-1", "older-success"].map(runId => persistedRun({ runId }))
  const runs = pendingRuns(...pending)
  let executions = 0
  const h = botNotificationHarness({
    onAvailable: () => () => {},
    acknowledgeWorkflowNotification: async () => { await runs.deliverOne() },
    acquire: () => ({
      notificationTerminal: () => ({ outcome: "success", code: "normal" }),
      execute: async () => { executions++; return { state: "completed", result: "Older result" } },
      release() {}
    })
  })
  try {
    for (const run of pending.slice(0, 3)) {
      const task = h.host.enqueueNotification(h.bot.id, h.bot.threadId, "workflow", run.runId, "Summary", undefined, run.startedAt)!
      h.store.transition(task.id, "running")
      h.store.recover()
    }
    await h.scheduler.check(h.bot.threadId)
    expect(executions).toBe(1)
    expect(h.store.recentTasks().filter(t => t.state === "interrupted")).toHaveLength(3)
    expect(h.store.recentTasks().filter(t => t.state === "completed")).toHaveLength(1)
    expect(await workflowRunManager.findPendingNotificationAsync(WORKSPACE, h.bot.threadId)).toBeNull()
    expect(h.timers.pending()).toBe(0)
    expect(h.startRun).not.toHaveBeenCalled()
  } finally { await h.close() }
})
