import { readFileSync } from "node:fs"
import { resolve } from "node:path"
import type { CheckpointMetadata, CheckpointTuple } from "@langchain/langgraph-checkpoint"
import ts from "typescript"
import { describe, expect, it, vi } from "vitest"
import {
  buildVisibleForkableCheckpointList,
  getForkBoundaryMarker,
  readForkDurableTail
} from "../../shared/checkpoint-forkability"
import { checkpointHasInterrupt, deriveCheckpointTranscriptIndex } from "../../shared/checkpoint-transcript"
import { runSettlementPhases, TimedOutPredecessorFence } from "../agent/run-settlement-fence"

// Run the real IPC callbacks without initializing Electron or the agent runtime.
function loadCancelCallback<Input = Record<string, unknown>, Result = boolean>(
  path: string,
  channel: string,
  dependencies: Record<string, unknown>
) {
  const file = ts.createSourceFile(
    path,
    readFileSync(resolve(path), "utf8"),
    ts.ScriptTarget.Latest,
    true,
    ts.ScriptKind.TS
  )
  let callback: ts.Expression | undefined
  function visit(node: ts.Node): void {
    if (
      ts.isCallExpression(node) &&
      ts.isPropertyAccessExpression(node.expression) &&
      node.expression.name.text === "handle" &&
      ts.isStringLiteral(node.arguments[0]) &&
      node.arguments[0].text === channel
    ) {
      callback = node.arguments[1]
    }
    ts.forEachChild(node, visit)
  }
  visit(file)
  if (!callback) throw new Error(`Missing cancellation callback: ${channel}`)
  const code = ts.transpileModule(`const execute = ${callback.getText(file)}`, {
    compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.None }
  }).outputText
  return new Function(...Object.keys(dependencies), `${code}\nreturn execute`)(
    ...Object.values(dependencies)
  ) as (event: { sender: object }, input: Input) => Promise<Result> | Result
}

function loadThreadDeletionHelper(
  cancelBackgroundTasksWithin: () => Promise<boolean>,
  activeRunSettled = new Map<string, Promise<void>>(),
  timedOutPredecessorFence = new TimedOutPredecessorFence()
) {
  const source = readFileSync(resolve("src/main/ipc/agent.ts"), "utf8")
  const start = source.indexOf("export function getActiveAgentRunSettlement(")
  const end = source.indexOf("async function withActiveRunReplacementLock", start)
  const code = ts.transpileModule(source.slice(start, end).replace(/^export /gm, ""), {
    compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.None }
  }).outputText
  return new Function(
    "activeRuns",
    "activeRunSettled",
    "timedOutPredecessorFence",
    "LocalSandbox",
    "ACTIVE_RUN_REPLACEMENT_WARN_MS",
    "ACTIVE_RUN_REPLACEMENT_MAX_WAIT_MS",
    `${code}
return { cancelAndWaitForAgentThreadRun, getActiveAgentRunSettlement }`
  )(new Map(), activeRunSettled, timedOutPredecessorFence, { cancelBackgroundTasksWithin }, 5_000, 30_000) as {
    cancelAndWaitForAgentThreadRun: (threadId: string, window?: undefined, settlement?: Promise<void>) => Promise<string>
    getActiveAgentRunSettlement: (threadId: string) => Promise<void> | undefined
  }
}

function loadWorkerCancel(
  options: {
    workerCount?: number
    foreground?: boolean
    foreignOwner?: boolean
    desktopDetached?: boolean
    pendingImages?: Map<string, Set<AbortController>>
  } = {}
) {
  const worker = { worker_id: "worker" }
  const cancelWorkers = vi.fn(() => Array.from({ length: options.workerCount ?? 1 }, () => worker))
  const foreground = new AbortController()
  const activeRuns = new Map(options.foreground ? [["thread", foreground]] : [])
  const completedForegroundRuns = new WeakSet<AbortController>()
  const abortForeground = vi.spyOn(foreground, "abort")
  const cancelManaged = vi.fn()
  const dismissNotifications = vi.fn()
  const cancelBackgroundTasks = vi.fn()
  const cancelDetachedBackgroundTasks = vi.fn(() => options.desktopDetached ?? false)
  const execute = loadCancelCallback<
    Record<string, unknown>,
    boolean | { cancelled: boolean; foregroundCancelled: boolean }
  >("src/main/ipc/agent.ts", "agent:cancel", {
    withThreadRunMutationLock: (_threadId: string, run: () => unknown) => run(),
    getLocalThreadRunLease: () => (options.foreignOwner ? { owner: "im" } : undefined),
    BrowserWindow: { fromWebContents: () => null },
    activeRuns,
    completedForegroundRuns,
    desktopImageInvokes: options.pendingImages ?? new Map(),
    stopDesktopRun: (controller: AbortController) => controller.abort(),
    turnStates: new Map(),
    coordinatorWorkerManager: {
      cancelWorkersForThread: cancelWorkers,
      waitForWorkerCleanup: () => Promise.resolve(),
      acknowledgeNotifications: dismissNotifications
    },
    handleAutoModeAgentCancelled: cancelManaged,
    LocalSandbox: { cancelBackgroundTasks, cancelDetachedBackgroundTasks }
  })
  return {
    execute,
    foreground,
    activeRuns,
    completedForegroundRuns,
    cancelWorkers,
    abortForeground,
    cancelManaged,
    dismissNotifications,
    cancelBackgroundTasks,
    cancelDetachedBackgroundTasks
  }
}

it("releases repetition reminder history only when the owning turn has ended", async () => {
  const source = readFileSync(resolve("src/main/ipc/agent.ts"), "utf8")
  const start = source.indexOf("async function settlePhysicalAgentRun(")
  const code = ts.transpileModule(source.slice(start, source.indexOf("function getAllEnabledHooksForInterrupt", start)), {
    compilerOptions: { target: ts.ScriptTarget.ES2022 }
  }).outputText
  const state: { repetition?: object } = {}
  const deps = {
    turnStates: new Map([["thread", state]]), shouldDisposeTurnState: () => true,
    physicalRunHasSuccessor: vi.fn(() => false), hasPendingApprovalForThread: vi.fn(() => false),
    hasPendingUserInputForThread: vi.fn(() => false), userStoppedDesktopSignals: new WeakSet<AbortSignal>(),
    runPostRunMaintenanceInBackground: vi.fn(),
    runSettlementPhases: ({ phases }: Parameters<typeof runSettlementPhases>[0]) =>
      runSettlementPhases({ phases: phases.filter(p => p.name === "dispose-turn-state"), resolveSettlement: vi.fn() })
  }
  const settle = new Function(...Object.keys(deps), `${code}\nreturn settlePhysicalAgentRun`)(...Object.values(deps))
  const controller = new AbortController()
  const receipts = { results: { clearHistory: vi.fn() } }
  async function retained(terminalCode?: string) {
    state.repetition = receipts
    await settle({ threadId: "thread", controller, terminalCode, turnStateShouldDispose: true, disposeTurnState: vi.fn() })
    return state.repetition
  }
  for (const code of ["normal", "hook_halt", "failure_fuse"]) expect(await retained(code)).toBeUndefined()
  expect(receipts.results.clearHistory).toHaveBeenCalledTimes(3)
  for (const code of [undefined, "unknown", "provider_error"]) expect(await retained(code)).toBe(receipts)
  for (const guard of [deps.physicalRunHasSuccessor, deps.hasPendingApprovalForThread, deps.hasPendingUserInputForThread]) {
    guard.mockReturnValueOnce(true)
    expect(await retained("normal")).toBe(receipts)
  }
  expect(receipts.results.clearHistory).toHaveBeenCalledTimes(3)
  deps.userStoppedDesktopSignals.add(controller.signal)
  expect(await retained()).toBeUndefined()
  expect(receipts.results.clearHistory).toHaveBeenCalledTimes(4)
})

describe("managed background cancellation IPC wiring", () => {
  it("forwards an actual worker cancellation and keeps cancelled notifications dismissed", async () => {
    const { execute, cancelWorkers, cancelManaged, dismissNotifications } = loadWorkerCancel()

    await execute({ sender: {} }, { threadId: "thread", cancelWorkers: true })

    expect(cancelWorkers).toHaveBeenCalledExactlyOnceWith(
      "thread",
      "User cancelled coordinator workers.",
      { suppressNotificationAutoRun: true, dismissNotificationOnTerminalPersist: true }
    )
    expect(cancelManaged).toHaveBeenCalledExactlyOnceWith("thread", "background")
    expect(dismissNotifications).toHaveBeenCalledWith("thread", ["worker"])
  })

  it("does not notify the managed controller when no worker was running", async () => {
    const { execute, cancelManaged } = loadWorkerCancel({ workerCount: 0 })

    await execute({ sender: {} }, { threadId: "thread", cancelWorkers: true })

    expect(cancelManaged).not.toHaveBeenCalled()
  })

  it("keeps the foreground agent alive when the user stops workers", async () => {
    const { execute, abortForeground, cancelManaged, cancelBackgroundTasks } = loadWorkerCancel({
      foreground: true
    })

    await execute({ sender: {} }, { threadId: "thread", cancelWorkers: true })

    expect(abortForeground).not.toHaveBeenCalled()
    expect(cancelBackgroundTasks).not.toHaveBeenCalled()
    expect(cancelManaged).toHaveBeenCalledExactlyOnceWith("thread", "background")
  })

  it("cancels desktop-owned shell tasks with the foreground run", async () => {
    const {
      execute,
      abortForeground,
      cancelManaged,
      cancelBackgroundTasks,
      cancelDetachedBackgroundTasks
    } = loadWorkerCancel({ foreground: true })

    expect(await execute({ sender: {} }, { threadId: "thread" })).toBe(true)

    expect(abortForeground).toHaveBeenCalledOnce()
    expect(cancelBackgroundTasks).toHaveBeenCalledExactlyOnceWith("thread", {
      threadRunOwner: "desktop"
    })
    expect(cancelDetachedBackgroundTasks).not.toHaveBeenCalled()
    expect(cancelManaged).toHaveBeenCalledExactlyOnceWith("thread")
  })

  it("stops pending image sends only on foreground Stop for their thread", async () => {
    const image = new AbortController()
    const otherImage = new AbortController()
    const { execute, cancelManaged } = loadWorkerCancel({
      workerCount: 0,
      pendingImages: new Map([
        ["thread", new Set([image])],
        ["other-thread", new Set([otherImage])]
      ])
    })

    expect(await execute({ sender: {} }, { threadId: "thread", cancelWorkers: true })).toBe(false)
    expect(image.signal.aborted).toBe(false)
    expect(await execute({ sender: {} }, { threadId: "thread" })).toBe(true)
    expect(image.signal.aborted).toBe(true)
    expect(otherImage.signal.aborted).toBe(false)
    expect(cancelManaged).toHaveBeenCalledExactlyOnceWith("thread")
  })

  it.each([true, false])("limits idle Stop to detached desktop shells (%s)", async (desktopDetached) => {
    const { execute, cancelBackgroundTasks, cancelDetachedBackgroundTasks, cancelManaged } =
      loadWorkerCancel({ desktopDetached })

    expect(await execute({ sender: {} }, { threadId: "thread" })).toBe(desktopDetached)
    expect(cancelBackgroundTasks).not.toHaveBeenCalled()
    expect(cancelDetachedBackgroundTasks).toHaveBeenCalledExactlyOnceWith("thread")
    expect(cancelManaged).toHaveBeenCalledTimes(desktopDetached ? 1 : 0)
  })

  it.each([true, false])("distinguishes foreground interruption from detached-shell-only cancellation (%s)", async (foreground) => {
    const { execute } = loadWorkerCancel({ foreground, desktopDetached: true })

    await expect(execute({ sender: {} }, { threadId: "thread", reportForeground: true })).resolves.toEqual({
      cancelled: true,
      foregroundCancelled: foreground
    })
  })

  it.each([false, true])("keeps the completed fork after Stop during auto-commit (already aborted: %s)", async (alreadyAborted) => {
    const file = ts.createSourceFile("agent.ts", readFileSync(resolve("src/main/ipc/agent.ts"), "utf8"),
      ts.ScriptTarget.Latest, true, ts.ScriptKind.TS)
    const names = new Set([
      "ownsPhysicalStreamRunLease", "markForegroundModelWorkCompleted",
      "markLatestForkBoundary", "markLatestForkBoundaryBestEffort"
    ])
    const declarations = file.statements.filter(node =>
      ts.isFunctionDeclaration(node) && node.name && names.has(node.name.text))
    const finalizers: string[] = []
    function visit(node: ts.Node): void {
      if (ts.isAwaitExpression(node) && ts.isCallExpression(node.expression) &&
          node.expression.expression.getText(file) === "finalizeAutoCommit" &&
          ts.isExpressionStatement(node.parent) && ts.isBlock(node.parent.parent)) {
        const statements = node.parent.parent.statements
        const index = statements.indexOf(node.parent)
        finalizers.push(statements.slice(index - 1, index + 2).map(statement => statement.getText(file)).join("\n"))
      }
      ts.forEachChild(node, visit)
    }
    visit(file)
    expect(finalizers).toHaveLength(3)
    for (const finalizer of finalizers) {
      const {
        execute, foreground, activeRuns, completedForegroundRuns, cancelBackgroundTasks, cancelManaged
      } = loadWorkerCancel({ foreground: true })
      const config = { configurable: { thread_id: "thread", checkpoint_ns: "", checkpoint_id: "final" } }
      const tuple: CheckpointTuple = {
        config,
        checkpoint: {
          v: 1, id: "final", ts: new Date().toISOString(),
          channel_versions: {}, versions_seen: {},
          channel_values: { messages: [{ id: "answer", type: "ai", content: "Final reply" }] }
        },
        metadata: { source: "loop", step: 1, parents: {} }
      }
      const autoCommitStarted = vi.fn()
      const finalization = Promise.withResolvers<void>()
      const bindings = {
        threadId: "thread", runToken: "run", abortController: foreground, activeRuns, completedForegroundRuns,
        turnState: { turnId: "summarized-user" }, workspacePath: "/workspace", window: {}, channel: "stream",
        autoCommit: {}, stopContextCollector: { snapshot: () => ({}) }, rootUserPrompt: "Prompt",
        isInternalNotificationTurn: false, isCoordinatorNotificationTurn: false,
        runExecutionContext: { source: "desktop" }, isManagedTransportWindow: () => false,
        isCurrentRunMessageQueueOwner: () => true, hasPendingApprovalForThread: () => false,
        checkpointHasInterrupt, deriveCheckpointTranscriptIndex, getForkBoundaryMarker, readForkDurableTail,
        getForkableReplyId: () => "answer", runSettlementPhases, FORK_BOUNDARY_TIMEOUT_MS: 1000,
        withCheckpointer: (_thread: string, use: (checkpointer: object) => unknown) => use({
          getTuple: async () => tuple,
          updateCheckpointMetadata: async (_config: unknown, update: (metadata: CheckpointMetadata) => CheckpointMetadata) => {
            tuple.metadata = update(tuple.metadata!)
          },
          flush: async () => {}
        }),
        finalizeAutoCommit: () => {
          autoCommitStarted()
          return finalization.promise
        }
      }
      const code = ts.transpileModule(
        `${declarations.map(node => node.getText(file)).join("\n")}\nasync function finish() {\n${finalizer}\n}`, {
          compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.None }
        }
      ).outputText
      const finish = new Function(...Object.keys(bindings), `${code}\nreturn finish`)(...Object.values(bindings))
      if (alreadyAborted) foreground.abort()
      const finishing = finish() as Promise<void>
      expect(autoCommitStarted).toHaveBeenCalledOnce()

      await expect(execute({ sender: {} }, { threadId: "thread", reportForeground: true })).resolves.toEqual({
        cancelled: true,
        foregroundCancelled: alreadyAborted
      })
      expect(foreground.signal.aborted).toBe(true)
      expect(cancelBackgroundTasks).toHaveBeenCalledExactlyOnceWith("thread", { threadRunOwner: "desktop" })
      expect(cancelManaged).toHaveBeenCalledExactlyOnceWith("thread")
      finalization.resolve()
      await finishing

      expect(getForkBoundaryMarker(tuple)).toMatchObject({ source: "agent_run_complete", outcome: "completed" })
      expect(buildVisibleForkableCheckpointList([tuple], { activeRun: false, pendingApproval: false }))
        .toMatchObject([{ checkpointId: "final", isStableTurnBoundary: true }])
    }
  })

  it("preserves the refusal to cancel a thread owned by another transport", async () => {
    const { execute, cancelWorkers, cancelManaged } = loadWorkerCancel({ foreignOwner: true })

    expect(await execute({ sender: {} }, { threadId: "thread", cancelWorkers: true })).toBe(false)

    expect(cancelWorkers).not.toHaveBeenCalled()
    expect(cancelManaged).not.toHaveBeenCalled()
  })

  it("queries and stops detached shell without touching the foreground or managed controllers", async () => {
    const cancelDetachedBackgroundTasks = vi.fn(() => true)
    const hasActiveBackgroundTasks = vi.fn(() => true)
    const dependencies = { LocalSandbox: { cancelDetachedBackgroundTasks, hasActiveBackgroundTasks } }
    const status = loadCancelCallback<unknown>(
      "src/main/ipc/agent.ts",
      "agent:has-background-shell",
      dependencies
    )
    const stop = loadCancelCallback<unknown>(
      "src/main/ipc/agent.ts",
      "agent:cancel-background-shell",
      dependencies
    )
    const event = { sender: {} }

    expect(await status(event, "thread")).toBe(true)
    expect(await stop(event, "thread")).toBe(true)
    expect(await stop(event, { threadId: "thread" })).toBe(false)
    expect(hasActiveBackgroundTasks).toHaveBeenCalledExactlyOnceWith("thread", {
      threadRunOwner: "desktop"
    })
    expect(cancelDetachedBackgroundTasks).toHaveBeenCalledExactlyOnceWith("thread")
  })

  it.each([
    [true, "settled"],
    [false, "shell_timed_out"]
  ])("waits for idle thread and child shell cleanup before deletion (%s)", async (shellSettled, outcome) => {
    const cancelShell = vi.fn(async () => shellSettled)
    const { cancelAndWaitForAgentThreadRun: closeThread } = loadThreadDeletionHelper(cancelShell)

    await expect(closeThread("idle-thread")).resolves.toBe(outcome)
    expect(cancelShell).toHaveBeenCalledExactlyOnceWith("idle-thread", 30_000, {
      includeChildRuns: true
    })
  })

  it("waits for current and replaced physical runs even after the controller is gone", async () => {
    vi.useFakeTimers()
    const current = Promise.withResolvers<void>()
    const replaced = Promise.withResolvers<void>()
    const threadId = "side-thread"
    const fence = new TimedOutPredecessorFence()
    const active = new Map([[threadId, current.promise]])
    fence.track(threadId, replaced.promise)
    const { cancelAndWaitForAgentThreadRun: closeThread, getActiveAgentRunSettlement } =
      loadThreadDeletionHelper(async () => true, active, fence)
    const settled = vi.fn()
    try {
      await expect(closeThread(threadId)).resolves.toBe("settled")
      const sideClose = closeThread(threadId, undefined, getActiveAgentRunSettlement(threadId)).then(settled)
      await vi.advanceTimersByTimeAsync(0)
      expect(settled).not.toHaveBeenCalled()

      active.delete(threadId)
      current.resolve()
      await vi.advanceTimersByTimeAsync(0)
      expect(settled).not.toHaveBeenCalled()
      expect(getActiveAgentRunSettlement(threadId)).toBeDefined()

      replaced.resolve()
      await sideClose
      expect(settled).toHaveBeenCalledExactlyOnceWith("settled")
      expect(getActiveAgentRunSettlement(threadId)).toBeUndefined()
    } finally {
      current.resolve()
      replaced.resolve()
      vi.useRealTimers()
    }
  })

  it.each([true, false])(
    "forwards workflow cancellation only when cancelled=%s",
    async (cancelled) => {
      const cancelWorkflow = vi.fn(() => cancelled)
      const cancelManaged = vi.fn()
      const execute = loadCancelCallback("src/main/ipc/workflows.ts", "workflow:cancel-run", {
        workflowRunManager: { cancel: cancelWorkflow },
        handleAutoModeAgentCancelled: cancelManaged
      })

      expect(await execute({ sender: {} }, { threadId: "thread", runId: "workflow" })).toBe(
        cancelled
      )

      expect(cancelWorkflow).toHaveBeenCalledExactlyOnceWith("thread", "workflow")
      if (cancelled) expect(cancelManaged).toHaveBeenCalledExactlyOnceWith("thread", "background")
      else expect(cancelManaged).not.toHaveBeenCalled()
    }
  )
})
