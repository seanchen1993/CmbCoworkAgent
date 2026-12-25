import { mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import ts from "typescript"
import { describe, expect, it, vi } from "vitest"
import { AsyncRWLock, AsyncSemaphore } from "./async-lock"
import { ToolMessage } from "@langchain/core/messages"
import { ApprovalDecisionBroker } from "./approval-decision-broker"
import * as admission from "./tool-admission"
import { classifyCommandConcurrency } from "./exec-policy"
import { DESIGN_CAPABILITY_TOOL_NAMES } from "./tools/design-capability-tools"

interface ToolRequest {
  toolCall: { id: string; name: string }
  runtime?: { signal?: AbortSignal }
}

type Handler = (request: ToolRequest) => Promise<string>

interface ConcurrencyMiddleware {
  wrapToolCall: (request: ToolRequest, handler: Handler) => Promise<string>
}

function deferred<T = void>() {
  let resolve!: (value: T | PromiseLike<T>) => void
  const promise = new Promise<T>((resolvePromise) => {
    resolve = resolvePromise
  })
  return { promise, resolve }
}

function request(name: string, signal?: AbortSignal): ToolRequest {
  return { toolCall: { id: name, name }, runtime: { signal } }
}

function createHarness() {
  // Run the production middleware without importing Electron or initializing the
  // full agent runtime. Keep the process-level maps in the extracted section so
  // separate turns still share the same thread lock, as they do in the app.
  const source = readFileSync(new URL("./runtime.ts", import.meta.url), "utf8")
  function section(startMarker: string, endMarker: string) {
    const start = source.indexOf(startMarker)
    const end = source.indexOf(endMarker, start)
    expect(start).toBeGreaterThanOrEqual(0)
    expect(end).toBeGreaterThan(start)
    return source.slice(start, end)
  }
  const extracted = [
    section("const EXCLUSIVE_TOOL_NAMES =", "type RuntimePromptToolPolicy ="),
    section("function isRecord(", "function createTrustedToolFilePreviewContextMiddleware")
  ].join("\n")
  const compiled = ts.transpileModule(extracted.replaceAll("export function", "function"), {
    compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.None }
  }).outputText
  const activeWorkflows = new Set<string>()
  const load = new Function(
    "admission",
    "ToolMessage",
    "AsyncRWLock",
    "AsyncSemaphore",
    "createMiddleware",
    "classifyCommandConcurrency",
    "workflowRunManager",
    "DESIGN_CAPABILITY_TOOL_NAMES",
    `const {runAdmittedTool, ToolQueueBusy, userInputTools} = admission;
    const pendingWorkflowLaunchError = () => undefined;
    ${compiled}\nreturn {
      create: createGradedToolConcurrencyMiddleware, classifyToolConcurrency,
      clear: clearToolConcurrencyLocksForThread, withBotFileAccess, withToolFileWriteLock,
      sizes: () => [toolConcurrencyLocks.size, taskConcurrencyLimiters.size]
    }`
  )
  const gates = load(
    admission,
    ToolMessage,
    AsyncRWLock,
    AsyncSemaphore,
    (middleware: ConcurrencyMiddleware) => middleware,
    classifyCommandConcurrency,
    { isActive: (queueId: string) => activeWorkflows.has(queueId) },
    DESIGN_CAPABILITY_TOOL_NAMES
  ) as {
    create: (queueId: string, monitors?: WeakSet<object>, options?: {
      workflowThreadId?: string; botTaskRunId?: string
    }) => ConcurrencyMiddleware
    clear: (threadId: string) => void
    sizes: () => [number, number]
    withBotFileAccess: typeof import("./runtime").withBotFileAccess
    withToolFileWriteLock: typeof import("./runtime").withToolFileWriteLock
    classifyToolConcurrency: (call: ToolRequest["toolCall"]) => string
  }
  function approvals(
    windows: { webContents: { id: number; send: () => void } }[],
    allowDeferredUserInputRenderer = false
  ) {
    const broker = new ApprovalDecisionBroker()
    // The application only hosts the approval UI in the trusted main document.
    broker.getDesktopRecipient = () => windows[0]?.webContents ?? null
    const pendingApprovals = new Map()
    const code = ts.transpileModule([
      section("function createApprovalSettlement(", "export function hasPendingWorkflowApproval"),
      section("const APPROVAL_TIMEOUT_MS:", "const approvalStore = getOrCreateApprovalStore")
    ].join("\n"), { compilerOptions: { target: ts.ScriptTarget.ES2022 } }).outputText
    const ask = new Function(
      "approvalDecisionBroker", "pendingApprovals", "BrowserWindow", "waitForToolApproval",
      `const options = { allowDeferredUserInputRenderer: ${allowDeferredUserInputRenderer} },
        approvalThreadId = "parent", threadId = "child",
        getYoloMode = () => false, emitAppAttention = () => {},
        runHooks = async () => {}, resolveHooksForContext = () => [];
       let workspacePath, agentId, hookTurnId, pluginOutputDir, systemId, pluginWorkspace,
        featureId, harnessProjectId, harnessAdapterName, harnessAdapterVersion, harnessNodeName,
        harnessNodeStatus, projectCode, projectDir, isolatedWorkspaceHookContext, onHookResult;
       ${code}
       return requestApproval`
    )(broker, pendingApprovals, { getAllWindows: () => windows }, admission.waitForToolApproval)
    return { broker, pendingApprovals, ask }
  }
  return { ...gates, activeWorkflows, approvals }
}

it("classifies all read-only design capability tools as shared", () => {
  const { classifyToolConcurrency } = createHarness()
  for (const name of DESIGN_CAPABILITY_TOOL_NAMES) {
    expect(classifyToolConcurrency(request(name).toolCall), name).toBe("shared")
  }
})

describe("runtime admission lifetimes", () => {
  it("reclaims both pools after 1,000 temporary workspaces even with middleware retained", async () => {
    const { create, sizes } = createHarness()
    const root = mkdtempSync(join(tmpdir(), "runtime-gates-"))
    const release = deferred<string>()
    const pending: Promise<string>[] = []
    try {
      const retained = Array.from({ length: 1000 }, (_, i) => {
        const workspace = join(root, String(i))
        mkdirSync(workspace)
        return create(`workspace:${workspace}`, undefined, i % 2 ? { botTaskRunId: `run-${i}` } : {})
      })
      expect(sizes()).toEqual([0, 0])
      for (const gate of retained) {
        pending.push(gate.wrapToolCall(request("execute"), () => release.promise))
        pending.push(gate.wrapToolCall(request("task"), () => release.promise))
      }
      expect(sizes()).toEqual([1000, 1000])
      release.resolve("done")
      await Promise.all(pending)
      expect(sizes()).toEqual([0, 0])
      await retained[0].wrapToolCall(request("read_file"), async () => "again")
      expect(sizes()).toEqual([0, 0])
    } finally {
      release.resolve("done")
      await Promise.allSettled(pending)
      rmSync(root, { recursive: true, force: true })
    }
  })

  it("shares file admission across retained middleware, browser phases and thread deletion", async () => {
    const { create, clear, sizes, withBotFileAccess, withToolFileWriteLock } = createHarness()
    const retained = create("shared", undefined, { botTaskRunId: "old" })
    await retained.wrapToolCall(request("execute"), async () => "done")
    expect(sizes()).toEqual([0, 0])
    const release = deferred()
    const writer = withToolFileWriteLock("shared", () => release.promise)
    const read = vi.fn(async () => "read")
    const old = retained.wrapToolCall(request("read_file"), read)
    clear("shared")
    const browser = withBotFileAccess("shared", read, new AbortController().signal)
    const fresh = create("shared", undefined, { botTaskRunId: "new" }).wrapToolCall(request("grep"), read)
    try {
      await new Promise<void>(resolve => setImmediate(resolve))
      expect(read).not.toHaveBeenCalled()
      expect(sizes()).toEqual([1, 0])
    } finally {
      release.resolve()
      await Promise.all([writer, old, browser, fresh])
    }
    expect(read).toHaveBeenCalledTimes(3)
    expect(sizes()).toEqual([0, 0])
  })

  it("shares three slots across a Bot parent's graphs and grants a second parent its own three", async () => {
    const { create, sizes } = createHarness()
    const graph = (botTaskRunId: string) => create("workspace", undefined, {
      workflowThreadId: "same-thread", botTaskRunId
    })
    const release = deferred<string>()
    const start = vi.fn((_run: string) => release.promise)
    const pending = ["first", "second"].flatMap(run => {
      const parent = graph(run), child = graph(run), fallback = graph(run)
      return [parent, parent, child, fallback].map(gate =>
        gate.wrapToolCall(request("task"), () => start(run))
      )
    })
    try {
      await new Promise<void>(resolve => setImmediate(resolve))
      expect(start.mock.calls).toEqual([
        ["first"], ["first"], ["first"], ["second"], ["second"], ["second"]
      ])
      expect(sizes()).toEqual([0, 2])
    } finally {
      release.resolve("done")
      await Promise.all(pending)
    }
    expect(start).toHaveBeenCalledTimes(8)
    expect(sizes()).toEqual([0, 0])
  })

  it("keeps ordinary threads sharing a workspace on the same three slots through cleanup", async () => {
    const { create, clear, sizes } = createHarness()
    const release = deferred<string>()
    const active = create("shared", undefined, { workflowThreadId: "first" })
    const held = Array.from({ length: 3 }, () => active.wrapToolCall(request("task"), () => release.promise))
    clear("shared")
    const start = vi.fn(async () => "fourth")
    const fourth = create("shared", undefined, { workflowThreadId: "other" }).wrapToolCall(request("task"), start)
    try {
      await new Promise<void>(resolve => setImmediate(resolve))
      expect(start).not.toHaveBeenCalled()
      expect(sizes()).toEqual([0, 1])
    } finally {
      release.resolve("done")
      await Promise.all([...held, fourth])
    }
    expect(start).toHaveBeenCalledOnce()
    expect(sizes()).toEqual([0, 0])
  })
})

describe("graded tool concurrency cancellation", () => {
  it.each(["git_commit", "execute", "git_push"])("settles undeliverable desktop %s approvals", async operation => {
    const { approvals, create } = createHarness()
    const auxiliary = vi.fn()
    const { ask, broker, pendingApprovals } = approvals(operation === "git_push" ? [] : [
      operation === "execute"
        ? { get webContents(): never { throw new Error("destroyed") } }
        : { webContents: { id: 1, send() { throw new Error("closed") } } },
      { webContents: { id: 2, send: auxiliary } }
    ])
    const controller = new AbortController()
    const gate = create("queue")
    const job = gate.wrapToolCall(request("execute"), () => ask({
      id: "approval", operation, tool_call: { name: "execute", id: "call" }
    }, controller.signal))
    const outcome = job.catch(error => String(error))
    try {
      await new Promise<void>(resolve => setImmediate(resolve))
      expect(pendingApprovals.size).toBe(0)
      expect(broker.list()).toHaveLength(0)
      expect(await outcome).toContain("审批请求未送达")
      expect(auxiliary).not.toHaveBeenCalledWith("approval:request:parent", expect.anything())
      expect(await gate.wrapToolCall(request("read_file"), async () => "ok")).toBe("ok")
    } finally {
      controller.abort()
      await outcome
    }
  })

  it("keeps a push pulled by the trusted desktop while remote publication fails", async () => {
    const { ask, broker, pendingApprovals } = createHarness().approvals([])
    const published = deferred<boolean>()
    const registered = deferred()
    broker.subscribePending(entry => {
      entry.trackRemoteDelivery?.(published.promise)
      registered.resolve()
    })
    const result = ask({ id: "push", operation: "git_push" })
    await registered.promise
    const source = readFileSync(new URL("../ipc/sandbox.ts", import.meta.url), "utf8")
    const ipc = source.slice(source.indexOf('ipcMain.handle("sandbox:getPendingApprovals"'),
      source.indexOf('ipcMain.handle("sandbox:checkElevatedSetup"'))
    const pull = new Function("approvalDecisionBroker", "pendingApprovals",
      "const ipcMain = { handle: (_, fn) => fn }; return " + ts.transpileModule(ipc, {
        compilerOptions: { target: ts.ScriptTarget.ES2022 }
      }).outputText)(broker, pendingApprovals)
    const main = { id: 7, send: vi.fn(), mainFrame: {} }
    broker.getDesktopRecipient = () => main
    expect(await pull({ sender: main, senderFrame: {} }, "parent")).toEqual([])
    expect(await pull({ sender: { id: 8 }, senderFrame: main.mainFrame }, "parent")).toEqual([])
    expect(pendingApprovals.get("push").targetWebContentsIds).toEqual([])
    const event = { sender: main, senderFrame: main.mainFrame }
    expect(await pull(event, "other")).toHaveLength(0)
    expect(await pull(event, "parent")).toHaveLength(1)
    expect(pendingApprovals.get("push").targetWebContentsIds).toEqual([7])
    published.resolve(false)
    await new Promise<void>(resolve => setImmediate(resolve))
    broker.get("push")!.resolve({ type: "reject", tool_call_id: "push" })
    await expect(result).resolves.toMatchObject({ type: "reject" })
    expect(pendingApprovals.size).toBe(0)
  })

  it.each(["success", "failure", "abort", "decision"])("settles remote fallback on %s with no desktop recipient", async mode => {
    const { ask, broker, pendingApprovals } = createHarness().approvals([])
    const published = Promise.withResolvers<boolean>()
    const registered = deferred()
    broker.subscribePending(entry => {
      entry.trackRemoteDelivery?.(published.promise)
      registered.resolve()
    })
    const controller = new AbortController()
    const result = ask({ id: "approval", operation: "execute" }, controller.signal)
    const failure = mode === "failure" ? expect(result).rejects.toThrow("审批请求未送达") : undefined
    await registered.promise
    expect(broker.list()).toHaveLength(1)
    if (mode === "abort") {
      controller.abort()
      await expect(result).resolves.toMatchObject({ type: "reject" })
    } else if (mode === "decision") {
      broker.get("approval")!.resolve({ type: "approve", tool_call_id: "call" })
      controller.abort()
      await expect(result).resolves.toMatchObject({ type: "approve" })
    }
    published.resolve(mode === "success")
    await new Promise<void>(resolve => setImmediate(resolve))
    if (mode === "success") {
      broker.get("approval")!.resolve({ type: "approve", tool_call_id: "call" })
      await expect(result).resolves.toMatchObject({ type: "approve" })
    } else await failure
    expect(pendingApprovals.size).toBe(0)
    expect(broker.list()).toHaveLength(0)
  })

  it.each(["im", "abort"])("keeps approvals reachable across renderer loss until %s", async mode => {
    const { approvals, create } = createHarness()
    const send = vi.fn()
    const { ask, broker, pendingApprovals } = approvals(mode === "im" ? [] : [
      { webContents: { id: 2, send } },
      { webContents: { id: 1, send: () => { throw new Error("closed") } } }
    ], mode === "im")
    const controller = new AbortController()
    const pending = deferred()
    broker.subscribePending(() => pending.resolve())
    const gate = create("queue")
    const result = gate.wrapToolCall(request("execute"), () => ask({
      id: "approval", operation: "execute", tool_call: { name: "execute", id: "call" },
      allowed_approval_types: ["approve", "reject"]
    }, controller.signal))
    await pending.promise
    expect(broker.get("approval")).toMatchObject({ threadId: "parent", runtimeThreadId: "child" })
    for (const name of ["read_file", "grep"]) {
      expect(await gate.wrapToolCall(request(name), async () => "ok")).toBe("ok")
    }
    if (mode === "im") {
      expect(broker.decide({
        source: { kind: "im", principalId: "user", conversationKey: "conversation" },
        requestId: "approval",
        decision: { type: "approve", tool_call_id: "call" }
      }).accepted).toBe(true)
    } else {
      expect(send).toHaveBeenCalledOnce()
      controller.abort()
    }
    expect(await result).toMatchObject({ type: mode === "im" ? "approve" : "reject" })
    expect(pendingApprovals.size).toBe(0)
    expect(broker.list()).toHaveLength(0)
  })

  it.each(["execute", "edit_file", "write_file", "workflow", "code_exec"] as const)(
    "yields %s during approval and reacquires before continuing",
    async (name) => {
      const { create, clear, sizes } = createHarness()
      const ready = deferred(), answer = deferred(), peer = deferred(), release = deferred()
      const mutation = vi.fn(async () => "done")
      const first = create("thread").wrapToolCall(request(name), async () => {
        await admission.waitForToolApproval({
          operation: name === "workflow" ? undefined : name,
          tool_call: { id: name, name, args: {} },
          id: name,
          cwd: process.cwd(),
          safety_level: "needs_approval",
          allowed_approval_types: ["approve"],
          allowed_decisions: ["approve"]
        }, async () => {
          ready.resolve()
          await answer.promise
        })
        return mutation()
      })
      await ready.promise
      clear("thread")
      expect(sizes()).toEqual([1, 0])
      const writer = create("thread").wrapToolCall(request("invoke_deferred_tool"), async () => "ok")
      const reader = create("thread").wrapToolCall(request("grep"), async () => "ok")
      expect(await Promise.all([writer, reader])).toEqual(["ok", "ok"])
      const other = create("thread").wrapToolCall(request("execute"), async () => {
        peer.resolve()
        await release.promise
        return "ok"
      })
      await peer.promise
      answer.resolve()
      await new Promise<void>(resolve => setImmediate(resolve))
      expect(mutation).not.toHaveBeenCalled()
      release.resolve()
      await other
      expect(await first).toBe("done")
      expect(sizes()).toEqual([0, 0])
    }
  )

  it.each(["git_commit", "git_push"])("keeps the permit while a %s dialog can mutate", async operation => {
    const { approvals, create } = createHarness()
    const { ask, broker } = approvals([{ webContents: { id: 1, send: vi.fn() } }])
    const pending = deferred()
    broker.subscribePending(() => pending.resolve())
    const gate = create("queue")
    const dialog = gate.wrapToolCall(request("execute"), () =>
      ask({ id: "git", operation, tool_call: { name: "workflow", id: "call" } })
    )
    await pending.promise
    const handler = vi.fn(async () => "ok")
    const peer = gate.wrapToolCall(request("grep"), handler)
    await new Promise<void>(resolve => setImmediate(resolve))
    expect(handler).not.toHaveBeenCalled()
    broker.get("git")!.resolve({ type: "reject", tool_call_id: "call" })
    await dialog
    expect(await peer).toBe("ok")
  })

  it("allows peer read_file and grep during a trusted question only", async () => {
    const { create } = createHarness()
    const tool = {}
    admission.userInputTools.add(tool)
    const answer = deferred()
    const asking = create("thread").wrapToolCall({ ...request("request_user_input"), tool } as ToolRequest, async () => {
      await answer.promise
      return "ok"
    })
    try {
      for (const name of ["read_file", "grep"]) {
        expect(await create("thread").wrapToolCall(request(name), async () => "ok")).toBe("ok")
      }
    } finally {
      answer.resolve()
      await asking
    }
  })

  it("keeps a fourth legitimate task queued beyond the tool lock deadline", async () => {
    const gate = createHarness().create("thread")
    const release = deferred()
    vi.useFakeTimers()
    try {
      const held = Array.from({ length: 3 }, () =>
        gate.wrapToolCall(request("task"), async () => {
          await release.promise
          return "ok"
        })
      )
      const next = vi.fn(async () => "ready")
      const queued = gate.wrapToolCall(request("task"), next)
      await vi.advanceTimersByTimeAsync(admission.TOOL_QUEUE_WAIT_MS + 1)
      expect(next).not.toHaveBeenCalled()
      release.resolve()
      await Promise.all(held)
      expect(await queued).toBe("ready")
    } finally {
      release.resolve()
      vi.useRealTimers()
    }
  })

  it.each(["read_file", "grep", "execute", "request_user_input"])("returns a %s queue receipt without starting stale work", async name => {
    const { create, sizes } = createHarness()
    const release = deferred()
    const held = create("thread").wrapToolCall(request("execute"), async () => {
      await release.promise
      return "ok"
    })
    const handler = vi.fn(async () => "late")
    vi.useFakeTimers()
    try {
      const queued = create("thread").wrapToolCall(request(name), handler)
      await vi.advanceTimersByTimeAsync(admission.TOOL_QUEUE_WAIT_MS)
      expect(await queued).toMatchObject({ status: "error", tool_call_id: name, name })
      expect(sizes()).toEqual([1, 0])
    } finally {
      release.resolve()
      await held
      vi.useRealTimers()
    }
    expect(handler).not.toHaveBeenCalled()
    expect(sizes()).toEqual([0, 0])
  })

  it("lets a task child acquire its parent's queue without holding a parent read lock", async () => {
    const { create } = createHarness()
    const parent = create("shared-thread")
    const child = create("shared-thread")
    await expect(
      parent.wrapToolCall(request("task"), () =>
        child.wrapToolCall(request("execute"), async () => "child finished")
      )
    ).resolves.toBe("child finished")
  })

  it("allows file handlers to progress while a sibling awaits approval", async () => {
    const { create } = createHarness()
    const middleware = create("files")
    const started = deferred()
    const approval = deferred()
    const first = middleware.wrapToolCall(request("edit_file"), async () => {
      started.resolve()
      await approval.promise
      return "approved"
    })
    await started.promise
    try {
      await expect(
        create("files").wrapToolCall(request("write_file"), async () => "written")
      ).resolves.toBe("written")
    } finally {
      approval.resolve()
      await first
    }
  })

  it("keeps unknown shell mutations exclusive against shared file tools", async () => {
    const { create } = createHarness()
    const started = deferred()
    const release = deferred()
    let executing = false
    const command = create("shell").wrapToolCall(request("execute"), async () => {
      executing = true
      started.resolve()
      await release.promise
      executing = false
      return "done"
    })
    await started.promise
    const file = create("shell").wrapToolCall(request("edit_file"), async () => {
      expect(executing).toBe(false)
      return "edited"
    })
    release.resolve()
    await Promise.all([command, file])
  })

  it("cancels a queued execute immediately and lets a new turn read the same thread", async () => {
    const { create } = createHarness()
    const turn = create("thread")
    const controller = new AbortController()
    const started = deferred()
    const release = deferred()
    const running = turn.wrapToolCall(request("execute", controller.signal), async () => {
      started.resolve()
      await release.promise
      return "first execute settled"
    })
    await started.promise

    const queuedHandler = vi.fn(async () => "must not execute")
    const queued = turn.wrapToolCall(request("execute", controller.signal), queuedHandler)
    const canceled = expect(queued).rejects.toMatchObject({ name: "AbortError" })
    controller.abort()
    await canceled
    expect(queuedHandler).not.toHaveBeenCalled()

    // A new turn creates another middleware, but must retain the original lock
    // until its still-running holder has finished settling after cancellation.
    const readStarted = deferred()
    const nextHandler = vi.fn(async () => {
      readStarted.resolve()
      return "file contents"
    })
    const next = create("thread").wrapToolCall(request("read_file"), nextHandler)
    await Promise.resolve()
    expect(nextHandler).not.toHaveBeenCalled()
    release.resolve()
    await running
    await readStarted.promise
    await expect(next).resolves.toBe("file contents")
    expect(queuedHandler).not.toHaveBeenCalled()
  })

  it("removes a canceled shared waiter without blocking subsequent readers", async () => {
    const { create } = createHarness()
    const middleware = create("thread")
    const started = deferred()
    const release = deferred()
    const writer = middleware.wrapToolCall(request("execute"), async () => {
      started.resolve()
      await release.promise
      return "written"
    })
    await started.promise

    const controller = new AbortController()
    const handler = vi.fn(async () => "stale read")
    const queued = middleware.wrapToolCall(request("read_file", controller.signal), handler)
    const canceled = expect(queued).rejects.toMatchObject({ name: "AbortError" })
    controller.abort()
    await canceled
    release.resolve()
    await writer
    await expect(
      create("thread").wrapToolCall(request("read_file"), async () => "fresh read")
    ).resolves.toBe("fresh read")
    expect(handler).not.toHaveBeenCalled()
  })

  it("cancels a queued task before a subagent slot becomes available", async () => {
    const { create, sizes } = createHarness()
    const middleware = create("thread")
    const started = [deferred(), deferred(), deferred()]
    const release = deferred()
    const running = started.map((entry) =>
      middleware.wrapToolCall(request("task"), async () => {
        entry.resolve()
        await release.promise
        return "subagent finished"
      })
    )
    await Promise.all(started.map((entry) => entry.promise))

    const controller = new AbortController()
    const handler = vi.fn(async () => "must not launch")
    const queued = middleware.wrapToolCall(request("task", controller.signal), handler)
    const canceled = expect(queued).rejects.toMatchObject({ name: "AbortError" })
    controller.abort()
    await canceled
    expect(handler).not.toHaveBeenCalled()

    release.resolve()
    await Promise.all(running)
    expect(sizes()).toEqual([0, 0])
    await expect(
      create("thread").wrapToolCall(request("task"), async () => "new subagent")
    ).resolves.toBe("new subagent")
    expect(handler).not.toHaveBeenCalled()
  })

  it.each(["execute", "read_file", "task"])(
    "rechecks cancellation after an immediately granted %s lock before dispatch",
    async (toolName) => {
      const { create } = createHarness()
      const controller = new AbortController()
      const handler = vi.fn(async () => "must not dispatch")
      const pending = create("thread").wrapToolCall(request(toolName, controller.signal), handler)
      const canceled = expect(pending).rejects.toMatchObject({ name: "AbortError" })
      controller.abort()
      await canceled
      expect(handler).not.toHaveBeenCalled()
      await expect(
        create("thread").wrapToolCall(request("execute"), async () => "lock released")
      ).resolves.toBe("lock released")
    }
  )

  it.each(["execute", "read_file", "task", "workflow"])(
    "does not dispatch an already canceled %s request, including fast paths",
    async (toolName) => {
      const { create, activeWorkflows } = createHarness()
      activeWorkflows.add("thread")
      const controller = new AbortController()
      controller.abort()
      const handler = vi.fn(async () => "must not dispatch")
      await expect(
        create("thread").wrapToolCall(request(toolName, controller.signal), handler)
      ).rejects.toMatchObject({ name: "AbortError" })
      expect(handler).not.toHaveBeenCalled()
    }
  )

  it("releases the lock when the tool handler fails", async () => {
    const { create, sizes } = createHarness()
    await expect(
      create("thread").wrapToolCall(request("execute"), async () => {
        throw new Error("execute failed")
      })
    ).rejects.toThrow("execute failed")
    expect(sizes()).toEqual([0, 0])
    await expect(
      create("thread").wrapToolCall(request("read_file"), async () => "read works")
    ).resolves.toBe("read works")
  })
})
