import { appendFileSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { DatabaseSync } from "node:sqlite"
import { runInNewContext } from "node:vm"
import { ToolMessage } from "@langchain/core/messages"
import { tool } from "@langchain/core/tools"
import { z } from "zod"
import ts from "typescript"
import { describe, expect, it, vi } from "vitest"
import { NativeSqliteAdapter } from "../db/native-sqlite-adapter"
import type { ApprovalRequest } from "../types"
import { withFileOperation } from "./file-operation-lock"
import { AsyncRWLock, AsyncSemaphore } from "./async-lock"
import { botToolPolicy, botToolSequence, registerBotTools } from "./bot-tool-admission"
import { isShellTaskMonitorToolName } from "./shell-task-monitor"
import * as admission from "./tool-admission"
import { DESIGN_CAPABILITY_TOOL_NAMES } from "./tools/design-capability-tools"
import { LocalBotHost, type BotRunPort } from "../bots/host"
import { BotStore } from "../bots/store"

type Request = {
  tool?: object
  toolCall: { name: string; id?: string; args?: unknown }
  runtime?: { signal?: AbortSignal }
}
type Middleware = {
  wrapToolCall(request: Request, handler: (request: Request) => Promise<unknown>): Promise<unknown>
}
type Gate = Middleware & {
  withBotFileAccess(operation: () => Promise<unknown>, signal?: AbortSignal): Promise<unknown>
  withFileLock(operation: () => Promise<unknown>): Promise<unknown>
  forQueue(queueId: string, workflowThreadId?: string): Middleware
}

// File tools now use LocalSandbox per-file locks (covered by resource-concurrency tests).
// Use code_exec for opaque mutations that still require the runtime writer gate.
// Execute the owning middleware and lock directly without booting the Electron/model runtime.
const runtime = ts.createSourceFile(
  "runtime.ts",
  readFileSync(new URL("./runtime.ts", import.meta.url), "utf8"),
  ts.ScriptTarget.Latest,
  true
)
const declarations = new Set([
  "EXCLUSIVE_TOOL_NAMES",
  "SHARED_TOOL_NAMES",
  "MAX_PARALLEL_TASK_SUBAGENTS",
  "isRecord",
  "executeCommandFromToolArgs",
  "classifyToolConcurrency",
  "duplicateWorkflowError",
  "AsyncRWLock",
  "AsyncSemaphore",
  "toolConcurrencyLocks",
  "taskConcurrencyLimiters",
  "ToolAdmissionPool",
  "runWorkspaceTool",
  "withToolFileWriteLock",
  "withBotFileAccess",
  "createGradedToolConcurrencyMiddleware"
])
const source = runtime.statements
  .filter((statement) => {
    if (ts.isVariableStatement(statement))
      return statement.declarationList.declarations.some(
        (declaration) =>
          ts.isIdentifier(declaration.name) && declarations.has(declaration.name.text)
      )
    return (
      (ts.isFunctionDeclaration(statement) || ts.isClassDeclaration(statement)) &&
      statement.name !== undefined &&
      declarations.has(statement.name.text)
    )
  })
  .map((statement) => statement.getText(runtime))
  .join("\n")
const workflowTool = ts.createSourceFile(
  "workflow/tool.ts",
  readFileSync(new URL("./workflow/tool.ts", import.meta.url), "utf8"),
  ts.ScriptTarget.Latest,
  true
)
const errorFormatter = workflowTool.statements.find(
  (statement) =>
    ts.isFunctionDeclaration(statement) && statement.name?.text === "formatActiveWorkflowError"
)!
const compiled = ts.transpileModule(
  `${errorFormatter.getText(workflowTool)}\n${source}\nglobalThis.createGate = createGradedToolConcurrencyMiddleware; globalThis.withFileLock = withToolFileWriteLock; globalThis.withBotFileAccess = withBotFileAccess;`,
  { compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS } }
).outputText

function createGate(
  userInputWithoutToolLock?: boolean,
  botBrowserToolsOwnFileLock?: boolean,
  options: {
    queueId?: string
    workflowThreadId?: string
    pendingWorkflowLaunchError?: (threadId: string) => string | undefined
    activeWorkflowThreadIds?: readonly string[]
    classifyCommandConcurrency?: () => "exclusive" | "parallel_safe"
  } = {}
): Gate {
  const queueId = options.queueId ?? "shared-test-workspace"
  const context = {
    console,
    exports: {},
    AsyncRWLock, AsyncSemaphore,
    ...admission,
    isShellTaskMonitorToolName,
    botToolPolicy,
    botToolSequence,
    DESIGN_CAPABILITY_TOOL_NAMES,
    createMiddleware: (config: Middleware) => config,
    ToolMessage,
    pendingWorkflowLaunchError: options.pendingWorkflowLaunchError ?? (() => undefined),
    workflowRunManager: {
      isActive: (threadId: string) => options.activeWorkflowThreadIds?.includes(threadId) ?? false,
      activeRunId: () => "wf_existing_run"
    },
    classifyCommandConcurrency:
      options.classifyCommandConcurrency ??
      (() => {
        throw new Error("Unexpected command in tool-lock test")
      }),
    createGate: undefined as
      | undefined
      | ((
          id: string,
          shellMonitors?: WeakSet<object>,
          options?: {
            userInputWithoutToolLock?: boolean
            botBrowserToolsOwnFileLock?: boolean
            workflowThreadId?: string
          }
        ) => Middleware),
    withBotFileAccess: undefined as undefined | ((id: string, operation: () => Promise<unknown>, signal?: AbortSignal) => Promise<unknown>),
    withFileLock: undefined as
      | undefined
      | ((id: string, operation: () => Promise<unknown>) => Promise<unknown>)
  }
  runInNewContext(compiled, context)
  const forQueue = (id: string, workflowThreadId?: string): Middleware =>
    context.createGate!(id, undefined, {
      userInputWithoutToolLock,
      botBrowserToolsOwnFileLock,
      workflowThreadId
    })
  return Object.assign(forQueue(queueId, options.workflowThreadId), {
    withBotFileAccess: (operation: () => Promise<unknown>, signal?: AbortSignal) => context.withBotFileAccess!(queueId, operation, signal),
    withFileLock: (operation: () => Promise<unknown>) => context.withFileLock!(queueId, operation),
    forQueue
  })
}

function deferred() {
  let resolve!: () => void
  const promise = new Promise<void>((done) => {
    resolve = done
  })
  return { promise, resolve }
}
const turn = () => new Promise<void>((resolve) => setImmediate(resolve))
const request = (name: string, id = name, args?: unknown): Request => ({
  tool: registerBotTools([{ name }])[0],
  toolCall: { name, id, args }
})

describe("registered tools in a shared queue", () => {
  it("shares with readers across gates but excludes writers", async () => {
    const gate = createGate()
    const child = gate.forQueue("shared-test-workspace")
    const tool = admission.registerToolConcurrency({ name: "query" }, "shared")
    const release = deferred()
    const held = gate.wrapToolCall({ ...request(tool.name), tool }, () => release.promise)
    const read = vi.fn(async () => "read")
    const write = vi.fn(async () => "write")
    const reader = child.wrapToolCall(request("read_file"), read)
    const writer = child.wrapToolCall(request("code_exec"), write)
    try {
      await turn()
      expect(read).toHaveBeenCalledOnce()
      expect(write).not.toHaveBeenCalled()
    } finally {
      release.resolve()
      await Promise.all([held, reader, writer])
    }
    expect(write).toHaveBeenCalledOnce()
  })

  it("does not borrow task slots or the writer gate, even in the opposite direction", async () => {
    const gate = createGate()
    const tool = admission.registerToolConcurrency({ name: "query" }, "independent")
    const release = deferred()
    const hold = () => release.promise
    const tasks = Array.from({ length: 3 }, () => gate.wrapToolCall(request("task"), hold))
    const writer = vi.fn(hold)
    const query = vi.fn(hold)
    const firstQuery = vi.fn(hold)
    const first = gate.wrapToolCall({ ...request(tool.name), tool }, firstQuery)
    const write = gate.wrapToolCall(request("code_exec"), writer)
    const second = gate.wrapToolCall({ ...request(tool.name), tool }, query)
    try {
      await turn()
      expect(firstQuery).toHaveBeenCalledOnce()
      expect(writer).toHaveBeenCalledOnce()
      expect(query).toHaveBeenCalledOnce()
    } finally {
      release.resolve()
      await Promise.all([...tasks, first, write, second])
    }
  })

  it("isolates a nested independent handler from the interactive parent's permit", async () => {
    const gate = createGate()
    const tool = admission.registerToolConcurrency({ name: "query" }, "independent")
    const independent = { ...request(tool.name), tool }
    const release = deferred()
    const started = deferred()
    const outer = gate.wrapToolCall(request("code_exec"), () =>
      gate.wrapToolCall(independent, () =>
        admission.waitForToolApproval({ operation: "execute" } as ApprovalRequest, async () => {
          started.resolve()
          await release.promise
        })
      )
    )
    await started.promise
    const read = vi.fn(async () => "ready")
    const pending = gate.wrapToolCall(request("grep"), read)
    try {
      await turn()
      expect(read).not.toHaveBeenCalled()
    } finally {
      release.resolve()
      await Promise.all([outer, pending])
    }
    expect(read).toHaveBeenCalledOnce()
  })

  it("preserves capability checks for registered browser tools and their child gates", async () => {
    const gate = createGate(false, true)
    const child = gate.forQueue("shared-test-workspace")
    const [browser] = registerBotTools([{ name: "bot_browser" }])
    const tool = admission.registerToolConcurrency(browser, "independent")
    // A generic concurrency registration alone must not grant the Bot capability.
    const alias = admission.registerToolConcurrency({ name: tool.name }, "independent")
    const release = deferred()
    const writer = gate.withFileLock(() => release.promise)
    const action = (action: string) => ({ ...request(tool.name, action, { action }), tool })
    const valid = vi.fn(async () => "valid")
    const invalid = vi.fn(async () => "invalid")
    const allowed = child.wrapToolCall(action("observe"), valid)
    const blocked = child.wrapToolCall(action("unknown"), invalid)
    const untrusted = vi.fn(async () => "untrusted")
    const sameName = child.wrapToolCall({ ...action("observe"), tool: alias }, untrusted)
    try {
      await turn()
      expect(valid).toHaveBeenCalledOnce()
      expect(invalid).not.toHaveBeenCalled()
      expect(untrusted).not.toHaveBeenCalled()
    } finally {
      release.resolve()
      await Promise.all([writer, allowed, blocked, sameName])
    }
    expect(invalid).toHaveBeenCalledOnce()
    expect(untrusted).toHaveBeenCalledOnce()
  })

  it("keeps independent cancellation, handler errors and propagated busy receipts distinct", async () => {
    const gate = createGate()
    const tool = admission.registerToolConcurrency({ name: "query" }, "independent")
    const call = { ...request(tool.name), tool }
    const handler = vi.fn(async () => "cancelled")
    await expect(
      gate.wrapToolCall(
        {
          ...call,
          runtime: { signal: AbortSignal.abort() }
        },
        handler
      )
    ).rejects.toMatchObject({ name: "AbortError" })
    expect(handler).not.toHaveBeenCalled()
    const failure = new Error("handler failed")
    await expect(
      gate.wrapToolCall(call, async () => {
        throw failure
      })
    ).rejects.toBe(failure)
    const busy = await gate.wrapToolCall(call, async () => {
      throw new admission.ToolQueueBusy("tool")
    })
    expect(busy).toMatchObject({ status: "error", tool_call_id: tool.name })
    await expect(gate.wrapToolCall(request("code_exec"), async () => "ok")).resolves.toBe("ok")
  })
})

const humanWaits = [
  { name: "request_user_input", args: undefined },
  { name: "bot_work_delete", args: undefined },
  { name: "bot_thread_delete", args: undefined },
  { name: "bot_work_unlink", args: undefined },
  { name: "bot_request_browser_help", args: undefined },
  { name: "bot_browser", args: { action: "request_help" } }
]

describe("cancelled queued tools", () => {
  it.each(["edit_file", "read_file"])("does not enter an aborted %s or strand the next turn", async (name) => {
    const gate = createGate()
    const entered = deferred(), finish = deferred()
    const holder = gate.wrapToolCall(request("write_file", "holder"), async () => {
      entered.resolve()
      await finish.promise
    })
    await entered.promise
    const controller = new AbortController()
    const reason = new Error("Cancelled while waiting for the previous tool")
    const operation = vi.fn(async () => "done")
    // Use the installed tool wrapper: invoking it with an already-aborted
    // signal can leave its promise pending even when the operation returns.
    const wrapped = tool(operation, { name, description: "Queued cancellation regression", schema: z.object({}) })
    const handler = vi.fn(async () => wrapped.invoke({}, { signal: controller.signal }))
    let outcome: unknown = "pending"
    const queued = gate.wrapToolCall({ ...request(name, "queued"), runtime: { signal: controller.signal } }, handler)
      .then(value => { outcome = value }, error => { outcome = error })
    controller.abort(reason)
    finish.resolve()
    await holder
    await vi.waitFor(() => expect(outcome).toBe(reason), { timeout: 300 })
    await queued
    expect(handler).not.toHaveBeenCalled()
    expect(operation).not.toHaveBeenCalled()
    await expect(gate.wrapToolCall(request("bot_remember", "next-turn"), async () => "saved"))
      .resolves.toBe("saved")
  })
})

describe("Bot tool resource admission", () => {
  it("declares a policy for every Bot tool, including hidden and generated tools", () => {
    const names = new Set(["bot_skill_dispatch", "bot_work_complete", "bot_work_continue",
      "bot_return_files", "bot_deliver_files"])
    for (const file of ["tools", "work-tools", "group-delivery", "context-project", "group-chat-copy"]) {
      const text = readFileSync(new URL(`../bots/${file}.ts`, import.meta.url), "utf8")
      for (const match of text.matchAll(/name:\s*"(bot_\w+)"/g)) names.add(match[1])
    }
    expect([...names].filter(name => !botToolPolicy(name))).toEqual([])
    expect(botToolPolicy("bot_unknown")).toBeUndefined()
  })

  it("allows unrelated host calls under contention, retaining file and unknown tool exclusion", async () => {
    const gate = createGate(true, true)
    const held = deferred(), entered = deferred()
    const owner = gate.withFileLock(async () => { entered.resolve(); await held.promise })
    await entered.promise
    const pending: Promise<unknown>[] = []
    const blocked = vi.fn(async () => "blocked")
    let admitted = 0
    try {
      for (let i = 0; i < 100; i++) {
        const peer = gate.forQueue("shared-test-workspace", "chat-" + i)
        for (const name of ["bot_schedule", "bot_work_list", "bot_search_group_members", "bot_work_result_read"]) {
          pending.push(peer.wrapToolCall(request(name, name + i, { action: "save", id: "routine" }),
            async () => ++admitted))
        }
      }
      for (const name of ["bot_memory_get", "bot_delegate", "bot_set_reply_mentions", "bot_work_input",
        "bot_skill_dispatch", "bot_work_update", "bot_list_groups"]) {
        pending.push(gate.wrapToolCall(request(name), async () => ++admitted))
      }
      for (const call of [
        request("bot_deliver_files"),
        request("bot_return_files"),
        { ...request("bot_project_knowledge"), tool: { name: "bot_project_knowledge" } },
        request("bot_unknown"), { ...request("bot_schedule"), tool: { name: "bot_schedule" } },
        { ...request("bot_browser", "copy", { action: "observe" }), tool: { name: "bot_browser" } },
        { ...request("bot_work_list"), tool: request("bot_schedule").tool }
      ]) pending.push(gate.wrapToolCall(call, blocked))
      await turn()
      expect(admitted).toBe(407)
      expect(blocked).not.toHaveBeenCalled()
    } finally {
      held.resolve()
      await Promise.all([owner, ...pending])
    }
    expect(blocked).toHaveBeenCalledTimes(7)
  })

  it("lets a trusted catalog query proceed independently of the conversation workspace", async () => {
    const gate = createGate(true, true)
    const entered = deferred(),
      release = deferred()
    const held = gate.withFileLock(async () => {
      entered.resolve()
      await release.promise
    })
    await entered.promise
    const catalog = vi.fn(async () => "ok")
    const run = gate.wrapToolCall(
      request("bot_project_knowledge", "list", { action: "catalog" }),
      catalog
    )
    try {
      await turn()
      expect(catalog).toHaveBeenCalledOnce()
    } finally {
      release.resolve()
      await Promise.all([held, run])
    }
  })

  it("orders this run's delivery receipts while allowing other runs to copy files", async () => {
    const gate = createGate(true, true)
    const other = gate.forQueue("shared-test-workspace", "other")
    const entered = deferred(),
      release = deferred()
    const hold = gate.wrapToolCall(request("bot_deliver_files"), async () => {
      entered.resolve()
      await release.promise
    })
    await entered.promise
    const next = vi.fn(async () => "next")
    const copy = vi.fn(async () => "copy")
    const sibling = gate.wrapToolCall(request("bot_return_files"), next)
    const independent = other.wrapToolCall(request("bot_return_files"), copy)
    try {
      await turn()
      expect(copy).toHaveBeenCalledOnce()
      expect(next).not.toHaveBeenCalled()
    } finally {
      release.resolve()
      await Promise.all([hold, sibling, independent])
    }
    expect(next).toHaveBeenCalledOnce()
  })

  it("orders same-target changes and discards a cancelled waiter without delaying another target", async () => {
    const gate = createGate(true, true)
    const held = deferred(), events: string[] = []
    const ac = new AbortController()
    const save = (id: string, action: string, signal?: AbortSignal) => gate.wrapToolCall({
      ...request("bot_schedule", id + action, { id, action }), runtime: { signal }
    }, async () => {
      events.push(id + action)
      if (id === "a" && action === "save") await held.promise
    })
    const first = save("a", "save")
    const dropped = save("a", "remove", ac.signal).catch(error => error)
    const last = save("a", "remove")
    const peer = save("b", "save")
    ac.abort()
    try {
      await turn()
      expect(events).toEqual(["asave", "bsave"])
      expect(await dropped).toBe(ac.signal.reason)
    } finally {
      held.resolve()
      await Promise.all([first, last, peer])
    }
    expect(events).toEqual(["asave", "bsave", "aremove"])
  })

  it("keeps the shared file phase compatible with readers but excludes opaque writers", async () => {
    const gate = createGate(true, true)
    const done = deferred()
    const file = gate.withBotFileAccess(() => done.promise)
    const read = vi.fn(async () => "read")
    const write = vi.fn(async () => "write")
    const reader = gate.wrapToolCall(request("read_file"), read)
    const writer = gate.wrapToolCall(request("code_exec"), write)
    const ac = new AbortController()
    const cancelled = vi.fn(async () => "late")
    const waiting = gate.withBotFileAccess(cancelled, ac.signal).catch(error => error)
    ac.abort()
    try {
      await turn()
      expect(await waiting).toBe(ac.signal.reason)
      expect(read).toHaveBeenCalledOnce()
      expect(write).not.toHaveBeenCalled()
    } finally {
      done.resolve()
      await Promise.all([reader, file, writer])
    }
    expect(write).toHaveBeenCalledOnce()
    expect(cancelled).not.toHaveBeenCalled()
  })
})

describe("shared Bot workspaces", () => {
  it.each(["write_file", "code_exec"])("keeps Bot coordination responsive during a pending %s approval without unlocking workspace tools", async (tool) => {
    const gate = createGate(true)
    const entered = deferred(), finish = deferred()
    const owner = gate.wrapToolCall(request(tool), async () => {
      entered.resolve()
      await finish.promise
    })
    await entered.promise
    const mutation = vi.fn(async () => "sent")
    const queued = gate.wrapToolCall(request("bot_work_send"), mutation)
    try {
      for (const name of ["bot_work_list", "bot_work_read", "bot_work_search"]) {
        const observe = vi.fn(async () => "waiting_approval")
        const read = gate.wrapToolCall(request(name), observe)
        await turn()
        expect(observe).toHaveBeenCalledOnce()
        expect(await read).toBe("waiting_approval")
      }
      expect(mutation).toHaveBeenCalledOnce()
    } finally {
      finish.resolve()
      await Promise.all([owner, queued])
    }
    expect(mutation).toHaveBeenCalledOnce()
  })

  it("does not relax unknown or non-Bot tools' resource locking", async () => {
    const gate = createGate(false)
    const entered = deferred(), finish = deferred()
    const owner = gate.wrapToolCall(request("code_exec"), async () => { entered.resolve(); await finish.promise })
    await entered.promise
    const observe = vi.fn(async () => "done")
    const read = gate.wrapToolCall(request("bot_work_read"), observe)
    try {
      await turn()
      expect(observe).not.toHaveBeenCalled()
    } finally {
      finish.resolve()
      await Promise.all([owner, read])
    }
  })
  it("serializes writes across conversations sharing a directory while other directories proceed", async () => {
    const dir = mkdtempSync(join(tmpdir(), "bot-workspace-lock-"))
    const file = join(dir, "shared.txt")
    writeFileSync(file, "")
    const gate = createGate(),
      entered = deferred(),
      finish = deferred()
    const a = gate.forQueue(`workspace:${dir}`, "private-thread")
    const b = gate.forQueue(`workspace:${dir}`, "group-task-thread")
    const other = gate.forQueue(`workspace:${dir}/other`, "other-group-thread")
    const writer = a.wrapToolCall(request("code_exec", "a"), async () => {
      const before = readFileSync(file, "utf8")
      entered.resolve()
      await finish.promise
      writeFileSync(file, before + "A")
    })
    await entered.promise
    const next = vi.fn(async () => writeFileSync(file, readFileSync(file, "utf8") + "B"))
    const blocked = b.wrapToolCall(request("code_exec", "b"), next)
    try {
      await other.wrapToolCall(request("code_exec", "c"), async () =>
        writeFileSync(join(dir, "other.txt"), "C")
      )
      expect(next).not.toHaveBeenCalled()
      expect(readFileSync(join(dir, "other.txt"), "utf8")).toBe("C")
      finish.resolve()
      await Promise.all([writer, blocked])
      expect(readFileSync(file, "utf8")).toBe("AB")
    } finally {
      finish.resolve()
      await Promise.all([writer, blocked])
      rmSync(dir, { recursive: true, force: true })
    }
  })
})

describe("active workflow rejection", () => {
  it("blocks hooks when another workflow reaches approval while this launch is queued", async () => {
    const pendingWorkflowLaunchError = vi.fn<() => string | undefined>(() => undefined)
    const gate = createGate(false, false, { pendingWorkflowLaunchError })
    const held = Promise.withResolvers<void>()
    const writer = gate.withFileLock(() => held.promise)
    const hooks = vi.fn(async () => "should not run")
    const queued = gate.wrapToolCall(request("workflow", "queued"), hooks)
    expect(pendingWorkflowLaunchError).toHaveBeenCalledOnce()
    pendingWorkflowLaunchError.mockReturnValue("already pending")
    held.resolve()
    await writer
    expect(await queued).toMatchObject({ status: "error", tool_call_id: "queued" })
    expect(hooks).not.toHaveBeenCalled()
  })

  it.each([
    { queueId: "bot-private", workflowThreadId: "private-thread" },
    { queueId: "bot-group-room", workflowThreadId: "group-member-thread" },
    { queueId: "workspace:/existing-project", workflowThreadId: "work-thread" },
    { queueId: "ordinary-thread", workflowThreadId: undefined }
  ])(
    "rejects before hooks or tools while a shared queue writer is held ($queueId)",
    async ({ queueId, workflowThreadId }) => {
      const threadId = workflowThreadId ?? queueId
      const gate = createGate(false, false, {
        queueId,
        workflowThreadId,
        activeWorkflowThreadIds: [threadId]
      })
      const leaf = gate.forQueue(queueId, `${threadId}-leaf`)
      const entered = deferred(),
        finish = deferred()
      const writer = leaf.wrapToolCall(request("code_exec"), async () => {
        entered.resolve()
        await finish.promise
      })
      await entered.promise
      const downstream = vi.fn(async () => "must not execute hooks, Mods or the tool")
      const duplicate = gate.wrapToolCall(request("workflow", "duplicate-call"), downstream)
      try {
        await turn()
        expect(downstream).not.toHaveBeenCalled()
        const result = (await duplicate) as ToolMessage
        expect(ToolMessage.isInstance(result)).toBe(true)
        expect(result).toMatchObject({
          tool_call_id: "duplicate-call",
          name: "workflow",
          status: "error",
          content:
            "Tool execution failed: A dynamic workflow (wf_existing_run) is already running in this thread. Wait for its task-notification, or the user can cancel it from the workflow panel.\nPlease adjust your approach and try again if appropriate."
        })
        const laterWriter = vi.fn(async () => "later write")
        const later = leaf.wrapToolCall(request("code_exec", "later-writer"), laterWriter)
        await turn()
        expect(laterWriter).not.toHaveBeenCalled()
        finish.resolve()
        await later
        expect(laterWriter).toHaveBeenCalledOnce()
      } finally {
        finish.resolve()
        await Promise.all([writer, duplicate])
      }
    }
  )

  it("keeps an inactive thread's launch behind the shared queue writer", async () => {
    const gate = createGate(false, false, {
      queueId: "bot-group-room",
      workflowThreadId: "idle-member-thread",
      activeWorkflowThreadIds: ["bot-group-room", "other-member-thread"]
    })
    const leaf = gate.forQueue("bot-group-room", "other-member-thread-leaf")
    const entered = deferred(),
      finish = deferred()
    const writer = leaf.wrapToolCall(request("code_exec"), async () => {
      entered.resolve()
      await finish.promise
    })
    await entered.promise
    const launch = vi.fn(async () => "launched")
    const workflow = gate.wrapToolCall(request("workflow"), launch)
    try {
      await turn()
      expect(launch).not.toHaveBeenCalled()
    } finally {
      finish.resolve()
      await Promise.all([writer, workflow])
    }
    expect(launch).toHaveBeenCalledOnce()
  })

  it.each(["read_file", "write_file", "workflow-without-id"])(
    "keeps %s behind the writer even with an active workflow",
    async (name) => {
      const gate = createGate(false, false, {
        activeWorkflowThreadIds: ["shared-test-workspace"]
      })
      const entered = deferred(),
        finish = deferred()
      const writer = gate.wrapToolCall(request("code_exec", "holder"), async () => {
        entered.resolve()
        await finish.promise
      })
      await entered.promise
      const handler = vi.fn(async () => "normal locked path")
      const call =
        name === "workflow-without-id" ? { toolCall: { name: "workflow" } } : request(name)
      const pending = gate.wrapToolCall(call, handler)
      try {
        await turn()
        expect(handler).not.toHaveBeenCalled()
      } finally {
        finish.resolve()
        await Promise.all([writer, pending])
      }
      expect(handler).toHaveBeenCalledOnce()
    }
  )

  it("preserves cancellation instead of returning a duplicate error for an aborted request", async () => {
    const gate = createGate(false, false, {
      activeWorkflowThreadIds: ["shared-test-workspace"]
    })
    const controller = new AbortController()
    const reason = new Error("Stopped before duplicate rejection")
    controller.abort(reason)
    const handler = vi.fn(async () => "must not run")
    await expect(
      gate.wrapToolCall({ ...request("workflow"), runtime: { signal: controller.signal } }, handler)
    ).rejects.toBe(reason)
    expect(handler).not.toHaveBeenCalled()
  })
})

describe("shared-workspace user input", () => {
  it("allows another member to write while preserving the same member's tool serialization", async () => {
    const gate = createGate(true, true, {
      queueId: 'bot-group:["g","a"]',
      classifyCommandConcurrency: () => "exclusive"
    })
    const sameMember = gate.forQueue('bot-group:["g","a"]')
    const otherMember = gate.forQueue('bot-group:["g","b"]')
    const entered = deferred(),
      release = deferred()
    const longTask = gate.wrapToolCall(
      request("execute", "long-task", { command: "long command" }),
      async () => {
        entered.resolve()
        await release.promise
      }
    )
    await entered.promise
    const sameWrite = vi.fn(async () => "same")
    const otherWrite = vi.fn(async () => "other")
    const samePending = sameMember.wrapToolCall(request("code_exec", "same"), sameWrite)
    const otherPending = otherMember.wrapToolCall(request("code_exec", "other"), otherWrite)
    try {
      await turn()
      expect(otherWrite).toHaveBeenCalledOnce()
      expect(sameWrite).not.toHaveBeenCalled()
    } finally {
      release.resolve()
      await Promise.all([longTask, samePending, otherPending])
    }
    expect(sameWrite).toHaveBeenCalledOnce()
  })

  it("same-request members keep the existing shared writer lock during cancellation", async () => {
    const dir = mkdtempSync(join(tmpdir(), "cmb-parallel-room-lock-"))
    const file = join(dir, "result.txt")
    writeFileSync(file, "")
    const sqlite = new NativeSqliteAdapter(new DatabaseSync(":memory:"))
    const db = new BotStore(sqlite, () => 1000),
      gate = createGate(true),
      release = deferred()
    const a = db.create({ name: "Writer A", instructions: "", color: "#ea2845", modelRef: null })
    const b = db.create({ name: "Writer B", instructions: "", color: "#ea2845", modelRef: null })
    const group = db.saveGroup({ name: "Parallel lock", memberIds: [a.id, b.id] })
    const started: string[] = [],
      entered: string[] = []
    const runtime: BotRunPort = {
      onAvailable: () => () => {},
      acquire: (_bot, task) => ({
        release: () => undefined,
        execute: async (signal) => {
          started.push(task.id)
          const member = gate.forQueue(
            `bot-group:${JSON.stringify([group.id, task.botId])}`,
            task.threadId
          )
          await member.wrapToolCall(request("edit_file", task.id), () =>
            withFileOperation(
              dir,
              file,
              "write",
              async () => {
                entered.push(task.id)
                appendFileSync(file, `start:${task.id}\n`)
                if (entered.length === 1) await release.promise
                if (!signal.aborted) appendFileSync(file, `end:${task.id}\n`)
              },
              signal
            )
          )
          return { state: "completed", explicitGroupMessages: true }
        }
      })
    }
    const host = new LocalBotHost(db, runtime, Number.POSITIVE_INFINITY)
    try {
      host.sendGroup({
        groupId: group.id,
        requestId: "parallel",
        text: "Work in the shared room",
        targetBotIds: group.memberIds
      })
      await vi.waitFor(() => {
        expect(started).toHaveLength(2)
        expect(entered).toHaveLength(1)
      })
      host.cancel(entered[0])
      await turn()
      expect(entered).toHaveLength(1)
      release.resolve()
      await vi.waitFor(() => expect(host.hasActiveRuns()).toBe(false))
      expect(entered).toHaveLength(2)
      const lines = readFileSync(file, "utf8").trim().split("\n")
      expect(lines).toEqual([`start:${entered[0]}`, `start:${entered[1]}`, `end:${entered[1]}`])
      expect(db.getTask(entered[0]).state).toBe("cancelled")
      expect(db.getTask(entered[1]).state).toBe("completed")
    } finally {
      release.resolve()
      await host.stop()
      sqlite.close()
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it("releases a contested room file after member removal without losing the survivor's update", async () => {
    const directory = mkdtempSync(join(tmpdir(), "cmb-bot-room-lock-"))
    const file = join(directory, "result.txt"),
      protectedFile = join(directory, "existing.txt")
    writeFileSync(protectedFile, "EXISTING\n")
    const sqlite = new NativeSqliteAdapter(new DatabaseSync(":memory:"))
    const db = new BotStore(sqlite, () => 1000),
      gate = createGate(true),
      entered = deferred()
    const input = { name: "Writer", instructions: "", color: "#ea2845", modelRef: null }
    const a = db.create(input),
      b = db.create({ ...input, name: "Survivor" })
    const original = db.update({ ...a, label: "Preserve", expectedVersion: a.version })
    const group = db.saveGroup({ name: "Legal shared room", memberIds: [a.id, b.id] })
    let survivorWrites = 0
    const runtime: BotRunPort = {
      onAvailable: () => () => {},
      acquire: (bot, task) => ({
        release: () => undefined,
        execute: async (signal) => {
          const member = gate.forQueue(
            `bot-group:${JSON.stringify([group.id, bot.id])}`,
            task.threadId
          )
          await member.wrapToolCall(request("edit_file", task.id), () =>
            withFileOperation(
              directory,
              file,
              "write",
              async () => {
                if (bot.id === a.id) {
                  writeFileSync(file, "A_STARTED\n")
                  entered.resolve()
                  await new Promise<void>((resolve) =>
                    signal.addEventListener("abort", () => resolve(), { once: true })
                  )
                  if (!signal.aborted) appendFileSync(file, "A_LATE\n")
                } else {
                  expect(readFileSync(file, "utf8")).toBe("A_STARTED\n")
                  appendFileSync(file, "B_DONE\n")
                  survivorWrites++
                }
              },
              signal
            )
          )
          if (!signal.aborted) host.publishGroupMessage(task.id, "survivor-result", "B_DONE")
          return { state: "completed", explicitGroupMessages: true }
        }
      })
    }
    const host = new LocalBotHost(db, runtime)
    try {
      host.sendGroup({
        groupId: group.id,
        requestId: "contested-room-file",
        text: "Write only this room's result",
        targetBotIds: [a.id]
      })
      await entered.promise
      host.sendGroup({
        groupId: group.id,
        requestId: "contested-room-survivor",
        text: "Preserve the room's current record and append your result",
        targetBotIds: [b.id]
      })
      const roots = db.recentTasks(),
        removed = roots.find((task) => task.botId === a.id)!,
        survivor = roots.find((task) => task.botId === b.id)!
      // Public room turns now wait at admission, before reaching the unchanged file lock.
      await turn()
      expect(db.getTask(survivor.id).state).toBe("queued")
      expect(db.getTask(removed.id).state).toBe("running")
      expect(survivorWrites).toBe(0)
      expect(() => host.update({ ...original, name: "Stale", expectedVersion: a.version })).toThrow(
        "刷新"
      )
      expect(() =>
        host.update({ ...original, name: "Busy", expectedVersion: original.version })
      ).toThrow("停止")
      expect(db.getBot(a.id)).toEqual(original)
      const changed = host.saveGroup(
        { name: group.name, memberIds: [b.id] },
        { id: group.id, version: group.version }
      )
      expect(() => host.saveGroup({ name: "Stale", memberIds: [a.id, b.id] }, group)).toThrow()
      await vi.waitFor(() => expect(host.hasActiveRuns()).toBe(false))
      expect(db.getTask(removed.id).state).toBe("cancelled")
      expect(db.getTask(survivor.id)).toMatchObject({ state: "completed", error: null })
      expect(db.getGroup(group.id)).toEqual(changed)
      expect(db.getBot(a.id)).toEqual(original)
      expect(db.getBot(b.id)).toEqual(b)
      expect(survivorWrites).toBe(1)
      expect(readFileSync(file, "utf8")).toBe("A_STARTED\nB_DONE\n")
      expect(readFileSync(protectedFile, "utf8")).toBe("EXISTING\n")
      expect(db.recentTasks()).toHaveLength(2)
      expect(db.groupMessages(group.id).filter((message) => message.authorBotId)).toMatchObject([
        { authorBotId: b.id, text: "B_DONE" }
      ])
      expect(() => host.publishGroupMessage(removed.id, "late", "A_LATE")).toThrow()
    } finally {
      await host.stop()
      sqlite.close()
      rmSync(directory, { recursive: true, force: true })
    }
  })

  it.each([false, true])(
    "only lets explicit Bot room communication bypass a held writer with opt-in (%s)",
    async (enabled) => {
      const gate = createGate(enabled),
        finish = deferred()
      let sent = false,
        secondWrite = false
      const first = gate.wrapToolCall(request("code_exec", "first"), () => finish.promise)
      const message = gate.wrapToolCall(request("bot_send_message"), async () => {
        sent = true
      })
      const second = gate.wrapToolCall(request("code_exec", "second"), async () => {
        secondWrite = true
      })
      try {
        await turn()
        expect(sent).toBe(enabled)
        expect(secondWrite).toBe(false)
      } finally {
        finish.resolve()
        await Promise.all([first, message, second])
      }
      expect(sent).toBe(true)
      expect(secondWrite).toBe(true)
    }
  )

  it("lets an upload wait outside the file lock and serializes only its actual file phase", async () => {
    const gate = createGate(false, true)
    const returned = deferred(),
      attached = deferred(),
      finish = deferred()
    let peerRead = false,
      writerRan = false
    const upload = gate.wrapToolCall(
      request("bot_browser", "upload", { action: "upload" }),
      async () => {
        await returned.promise
        return gate.withFileLock(async () => {
          attached.resolve()
          await finish.promise
        })
      }
    )
    const read = gate.wrapToolCall(request("read_file"), async () => {
      peerRead = true
    })
    let write: Promise<unknown> | undefined
    try {
      await turn()
      expect(peerRead).toBe(true)
      returned.resolve()
      await attached.promise
      write = gate.wrapToolCall(request("code_exec"), async () => {
        writerRan = true
      })
      await turn()
      expect(writerRan).toBe(false)
    } finally {
      returned.resolve()
      finish.resolve()
      await Promise.all([upload, read, write])
    }
    expect(writerRan).toBe(true)
  })

  it.each([
    undefined,
    null,
    {},
    { action: null },
    { action: 1 },
    { action: "new-file-action" },
    { action: "observe_extra" },
    '{"action":"observe"}',
    [{ action: "observe" }]
  ])(
    "retains the lock for an unknown or malformed browser action %j even with the trusted option",
    async (args) => {
      const gate = createGate(false, true),
        finish = deferred()
      let read = false,
        write = false
      const browser = gate.wrapToolCall(
        request("bot_browser", "unknown", args),
        () => finish.promise
      )
      const peer = gate.wrapToolCall(request("read_file"), async () => {
        read = true
      })
      const writer = gate.wrapToolCall(request("code_exec"), async () => {
        write = true
      })
      try {
        await turn()
        expect(read).toBe(false)
        expect(write).toBe(false)
      } finally {
        finish.resolve()
        await Promise.all([browser, peer, writer])
      }
    }
  )
  it("allows the browser help alias with only the inherited Bot browser capability", async () => {
    const gate = createGate(false, true)
    const done = deferred()
    const help = gate.wrapToolCall(request("bot_request_browser_help"), () => done.promise)
    const handler = vi.fn(async () => "ok")
    const peer = gate.wrapToolCall(request("grep"), handler)
    try {
      await turn()
      expect(handler).toHaveBeenCalledOnce()
    } finally {
      done.resolve()
      await Promise.all([help, peer])
    }
  })
  it.each([
    "observe",
    "navigate",
    "click",
    "fill",
    "press",
    "scroll",
    "close",
    "dialog",
    "request_help",
    "hover",
    "drag",
    "select",
    "fill_form",
    "wait",
    "evaluate",
    "read_page",
    "read_wps_document",
    "back"
  ])(
    "allows peer file tools during a trusted Bot browser %s wait while serializing file writers",
    async (action) => {
      const gate = createGate(false, true)
      const returned = deferred(),
        written = deferred()
      let read = false,
        firstWrite = false,
        secondWrite = false
      const browser = gate.wrapToolCall(
        request("bot_browser", "browser", { action }),
        () => returned.promise
      )
      const peer = gate.wrapToolCall(request("read_file"), async () => {
        read = true
      })
      const writer = gate.wrapToolCall(request("code_exec", "first"), async () => {
        firstWrite = true
        await written.promise
      })
      const nextWriter = gate.wrapToolCall(request("code_exec", "second"), async () => {
        secondWrite = true
      })
      try {
        await turn()
        expect(read).toBe(true)
        expect(firstWrite).toBe(true)
        expect(secondWrite).toBe(false)
        written.resolve()
        await Promise.all([writer, nextWriter])
        expect(secondWrite).toBe(true)
      } finally {
        written.resolve()
        returned.resolve()
        await Promise.all([browser, peer, writer, nextWriter])
      }
    }
  )

  it.each(["hover", "drag", "select", "fill_form", "wait", "evaluate", "read_page", "read_wps_document", "back"])(
    "keeps browser %s behind the file gate without the trusted browser opt-in",
    async (action) => {
      for (const userInputWithoutToolLock of [false, true]) {
        const gate = createGate(userInputWithoutToolLock),
          returned = deferred()
        let read = false,
          write = false
        const browser = gate.wrapToolCall(
          request("bot_browser", "browser", { action }),
          () => returned.promise
        )
        const peer = gate.wrapToolCall(request("read_file"), async () => {
          read = true
        })
        const writer = gate.wrapToolCall(request("code_exec"), async () => {
          write = true
        })
        try {
          await turn()
          expect(read).toBe(false)
          expect(write).toBe(false)
        } finally {
          returned.resolve()
          await Promise.all([browser, peer, writer])
        }
        expect(read).toBe(true)
        expect(write).toBe(true)
      }
    }
  )
  it.each(humanWaits)(
    "lets a peer read during $name, but keeps file writers serialized",
    async ({ name, args }) => {
      const gate = createGate(true)
      const answer = deferred()
      const writer = deferred()
      let asking = false
      let peerRead = false
      let secondWriter = false
      const call = request(name, name, args)
      if (name === "request_user_input") admission.userInputTools.add(call.tool!)
      const question = gate.wrapToolCall(call, async () => {
        asking = true
        await answer.promise
      })
      const reading = gate.wrapToolCall(request("read_file"), async () => {
        peerRead = true
        return "peer-read"
      })
      const firstWrite = gate.wrapToolCall(request("code_exec", "first"), () => writer.promise)
      const nextWrite = gate.wrapToolCall(request("code_exec", "second"), async () => {
        secondWriter = true
      })
      try {
        await turn()
        expect(asking).toBe(true)
        expect(peerRead).toBe(true)
        expect(secondWriter).toBe(false)
        writer.resolve()
        await Promise.all([firstWrite, nextWrite])
        expect(secondWriter).toBe(true)
        await expect(reading).resolves.toBe("peer-read")
      } finally {
        writer.resolve()
        answer.resolve()
        await Promise.all([question, reading, firstWrite, nextWrite])
      }
    }
  )

  it.each(humanWaits)(
    "retains $name behavior unless the trusted host opts in",
    async ({ name, args }) => {
      const gate = createGate()
      const answer = deferred()
      let read = false
      const question = gate.wrapToolCall(request(name, name, args), () => answer.promise)
      const reading = gate.wrapToolCall(request("read_file"), async () => {
        read = true
      })
      try {
        await turn()
        expect(read).toBe(false)
      } finally {
        answer.resolve()
        await Promise.all([question, reading])
      }
      expect(read).toBe(true)
    }
  )

  it.each([
    { name: "bot_browser", args: undefined },
    { name: "bot_browser", args: { action: "observe" } },
    { name: "bot_browser", args: { action: "upload" } },
    { name: "bot_browser", args: { action: "request_help_extra" } },
    { name: "bot_browser", args: '{"action":"request_help"}' },
    { name: "bot_browser", args: [{ action: "request_help" }] },
    { name: "custom_tool", args: { action: "request_help" } },
    { name: "bot_request_browser_help_extra", args: undefined }
  ])("does not bypass unknown or file-capable $name ($args)", async ({ name, args }) => {
    const gate = createGate(true)
    const browser = deferred()
    let customRan = false
    const holding = gate.wrapToolCall(request(name, name, args), () => browser.promise)
    const custom = gate.wrapToolCall(request("custom_tool"), async () => {
      customRan = true
    })
    try {
      await turn()
      expect(customRan).toBe(false)
    } finally {
      browser.resolve()
      await Promise.all([holding, custom])
    }
    expect(customRan).toBe(true)
  })
})
