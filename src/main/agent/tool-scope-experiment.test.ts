import { join } from "node:path"
import { setImmediate as flush } from "node:timers/promises"
import { ToolMessage } from "@langchain/core/messages"
import {
  createAgent,
  createMiddleware,
  FakeToolCallingModel,
  todoListMiddleware,
  tool
} from "langchain"
import { afterEach, describe, expect, it, vi } from "vitest"
import { z } from "zod"
import type { ApprovalRequest } from "../types"
import { AsyncRWLock } from "./async-lock"
import { withFileOperation } from "./file-operation-lock"
import {
  clearToolConcurrencyLocksForThread,
  createGradedToolConcurrencyMiddleware
} from "./runtime"
import * as admission from "./tool-admission"

const queueId = "scope-experiment"

afterEach(() => {
  vi.useRealTimers()
  vi.restoreAllMocks()
  clearToolConcurrencyLocksForThread(queueId)
})

const todo = "write_todos"
const read = "read_file"
const todos = [{ content: "one", status: "pending" }]
type Profile = "legacy" | "scoped" | "untrusted" | "substitute"

// Closed SDK fixture only. No dynamic tools, third-party hooks, subagents or checkpoint handoff.
// A real runtime with any unknown effects must stay entirely on the legacy route.
function graph(profile: Profile, batches: string[][], hold?: string) {
  const main = todoListMiddleware()
  const installed =
    profile === "substitute" || profile === "untrusted" ? todoListMiddleware() : main
  // A different assembly disables the whole scope. Separately simulate a late substitution.
  const gate = createGradedToolConcurrencyMiddleware(queueId, undefined, {
    localExclusiveTool:
      profile === "scoped" || profile === "substitute" ? main.tools?.[0] : undefined
  })
  const probe = (name: string) =>
    tool(() => "ok", { name, description: name, schema: z.object({}) })
  const reader = probe(read)
  const requested: string[] = []
  const entered: string[] = []
  const release = Promise.withResolvers<void>()
  const before = createMiddleware({
    name: "observeRequest",
    wrapToolCall(request, next) {
      requested.push(request.toolCall.name)
      return next(request)
    }
  })
  const after = createMiddleware({
    name: "observeEntry",
    async wrapToolCall(request, next) {
      entered.push(request.toolCall.name)
      if (request.toolCall.name === hold) await release.promise
      return next(request)
    }
  })
  const agent = createAgent({
    model: new FakeToolCallingModel({
      toolCalls: [
        ...batches.map((names, i) =>
          names.map((name, j) => ({
            name,
            id: `call-${i}-${j}`,
            args: name === todo ? { todos } : {}
          }))
        ),
        []
      ]
    }),
    tools: [
      reader,
      probe("opaque"),
      probe("code_exec"),
      probe("task"),
      admission.registerToolConcurrency(probe("query"), "shared"),
      admission.registerToolConcurrency(probe("isolated"), "independent")
    ],
    middleware: [installed, before, gate, after]
  })
  async function invoke() {
    const result = await agent.invoke({ messages: [{ role: "user", content: "test" }] })
    const receipts = result.messages.filter(ToolMessage.isInstance)
    expect(receipts.length).toBeGreaterThan(0)
    for (const receipt of receipts) expect(receipt.status).not.toBe("error")
    return result
  }
  return { agent, invoke, release: release.resolve, requested, entered }
}

describe("runtime admission in isolated SDK graphs sharing a queue", () => {
  it.each([
    ["legacy", todo, "legacy", read, false],
    ["scoped", todo, "legacy", read, true],
    ["legacy", read, "scoped", todo, true],
    ["scoped", todo, "scoped", read, true],
    ["scoped", todo, "scoped", todo, true],
    ["scoped", read, "scoped", read, true],
    ["legacy", "opaque", "scoped", todo, false],
    ["legacy", "opaque", "scoped", read, false],
    ["scoped", read, "legacy", "opaque", false],
    ["legacy", "opaque", "scoped", "task", true],
    ["legacy", "opaque", "scoped", "isolated", true],
    ["scoped", todo, "legacy", "opaque", false],
    ["scoped", "code_exec", "scoped", todo, false],
    ["scoped", todo, "scoped", "code_exec", false],
    ["untrusted", todo, "scoped", read, false],
    ["substitute", todo, "scoped", read, false],
    ["scoped", todo, "legacy", "query", true],
    ["scoped", todo, "untrusted", todo, false]
  ] as const)("%s %s held, %s %s can enter = %s", async (a, held, b, peer, overlap) => {
    const first = graph(a, [[held]], held)
    const second = graph(b, [[peer]])
    const running = first.invoke()
    let pending: ReturnType<typeof second.invoke> | undefined
    try {
      await vi.waitFor(() => expect(first.entered).toEqual([held]))
      pending = second.invoke()
      await vi.waitFor(() => expect(second.requested).toEqual([peer]))
      await flush()
      expect(second.entered).toEqual(overlap ? [peer] : [])
    } finally {
      first.release()
      await Promise.all([running, pending])
    }
    expect(second.entered).toEqual([peer])
  })

  it("allows both shared calls into the same scope before either finishes", async () => {
    const test = graph("scoped", [[read, read]], read)
    const running = test.invoke()
    try {
      await vi.waitFor(() => expect(test.entered).toEqual([read, read]))
    } finally {
      test.release()
      await running
    }
  })

  it("preserves SDK rejection of duplicate todo updates before admission", async () => {
    const test = graph("scoped", [[todo, todo]])
    const result = await test.agent.invoke({ messages: [{ role: "user", content: "test" }] })
    expect(test.requested).toEqual([])
    expect(result.todos).toEqual([])
    expect(
      result.messages.filter(ToolMessage.isInstance).map((m) => [m.tool_call_id, m.status])
    ).toEqual([
      ["call-0-0", "error"],
      ["call-0-1", "error"]
    ])
  })

  it("conservatively shares the local lock when the same graph is reentered", async () => {
    // Two overlapping invocations consume two tool batches, then a final reply each.
    const test = graph("scoped", [[todo], [read], []], todo)
    const first = test.invoke()
    let second: ReturnType<typeof test.invoke> | undefined
    try {
      await vi.waitFor(() => expect(test.entered).toEqual([todo]))
      second = test.invoke()
      await vi.waitFor(() => expect(test.requested).toEqual([todo, read]))
      await flush()
      expect(test.entered).toEqual([todo])
    } finally {
      test.release()
      await Promise.all([first, second])
    }
    expect(test.entered).toEqual([todo, read])
  })

  it.each([todo, read, "query"])(
    "serializes %s with its sibling and admits the next batch",
    async (held) => {
      const peer = held === todo ? read : todo
      const test = graph("scoped", [[held, peer], [read]], held)
      const running = test.invoke()
      try {
        await vi.waitFor(() => expect(test.requested).toHaveLength(2))
        await flush()
        expect(test.entered).toEqual([held])
      } finally {
        test.release()
        await running
      }
      const result = await running
      expect(test.entered).toEqual([held, peer, read])
      expect(result.todos).toEqual(todos)
      expect(
        result.messages
          .filter(ToolMessage.isInstance)
          .map((m) => m.tool_call_id)
          .sort()
      ).toEqual(["call-0-0", "call-0-1", "call-1-0"])
    }
  )
})

describe("one admission for both locks", () => {
  const approval: ApprovalRequest = {
    id: "approval",
    operation: "execute",
    tool_call: { id: "shell", name: "execute", args: {} },
    cwd: process.cwd(),
    safety_level: "needs_approval",
    allowed_decisions: ["approve", "reject"],
    allowed_approval_types: ["approve", "reject"]
  }
  const done = async () => "ok"

  it("rejects reusing the workspace queue as the local lock", () => {
    const queue = new AsyncRWLock()
    expect(() => admission.createScopedToolGate(queue, queue)).toThrow(/separate local lock/)
  })

  it("lets an old writer enter before a local waiter has joined the workspace queue", async () => {
    const queue = new AsyncRWLock()
    const local = new AsyncRWLock()
    const gate = admission.createScopedToolGate(local, queue)
    const release = await local.take("write")
    const reader = vi.fn(done)
    const pending = admission.runAdmittedTool(gate, "read", reader)
    try {
      await flush()
      await queue.write(async () => {
        release()
        await flush()
        expect(reader).not.toHaveBeenCalled()
      })
    } finally {
      release()
    }
    expect(await pending).toBe("ok")
  })

  it("releases both grants when cancelled before handler entry", async () => {
    const queue = new AsyncRWLock()
    const local = new AsyncRWLock()
    const gate = admission.createScopedToolGate(local, queue)
    const owner = new AbortController()
    const handler = vi.fn(done)
    const take = queue.take.bind(queue)
    vi.spyOn(queue, "take").mockImplementationOnce(async (mode, signal) => {
      const release = await take(mode, signal)
      owner.abort()
      return release
    })
    const pending = admission.runAdmittedTool(gate, "write", handler, owner.signal)
    await expect(pending).rejects.toMatchObject({ name: "AbortError" })
    expect(handler).not.toHaveBeenCalled()
    await local.write(done)
    await queue.write(done)
  })

  it("preserves actual per-file exclusion across scopes without blocking another path", async () => {
    const queue = new AsyncRWLock()
    const root = process.cwd()
    const file = (name: string) => join(root, "src", "main", "agent", name)
    const hold = Promise.withResolvers<void>()
    const entered = Promise.withResolvers<void>()
    const first = admission.runAdmittedTool(
      admission.createScopedToolGate(new AsyncRWLock(), queue),
      "read",
      () =>
        withFileOperation(root, file("async-lock.ts"), "write", async () => {
          entered.resolve()
          await hold.promise
        })
    )
    await entered.promise
    const reader = vi.fn(done)
    const another = vi.fn(done)
    const readFile = (name: string, callback: typeof reader) =>
      admission.runAdmittedTool(
        admission.createScopedToolGate(new AsyncRWLock(), queue),
        "read",
        () => withFileOperation(root, file(name), "read", callback)
      )
    const queued = vi.spyOn(AsyncRWLock.prototype, "read")
    const same = readFile("async-lock.ts", reader)
    try {
      await vi.waitFor(() => expect(queued).toHaveBeenCalled())
      expect(await readFile("tool-admission.ts", another)).toBe("ok")
      expect(another).toHaveBeenCalledOnce()
      expect(reader).not.toHaveBeenCalled()
    } finally {
      hold.resolve()
      await Promise.all([first, same])
    }
    expect(reader).toHaveBeenCalledOnce()
  })

  it.each(["abort", "timeout"])("shares the deadline across both waits on %s", async (reason) => {
    vi.useFakeTimers()
    const queue = new AsyncRWLock()
    const localLock = new AsyncRWLock()
    const gate = admission.createScopedToolGate(localLock, queue)
    // Hold only the local read side. Let the candidate spend half its budget here.
    const local = Promise.withResolvers<void>()
    const holder = localLock.read(() => local.promise)
    const release = await queue.take("write")
    const take = vi.spyOn(queue, "take")
    const owner = new AbortController()
    const work = vi.fn(done)
    const pending = admission.runAdmittedTool(gate, "write", work, owner.signal)
    try {
      await vi.advanceTimersByTimeAsync(admission.TOOL_QUEUE_WAIT_MS / 2)
      expect(take).not.toHaveBeenCalled()
      local.resolve()
      await vi.advanceTimersByTimeAsync(0)
      expect(take).toHaveBeenCalledOnce()
      if (reason === "abort") {
        owner.abort()
        await expect(pending).rejects.toBe(owner.signal.reason)
      } else {
        const failed = expect(pending).rejects.toMatchObject({ stage: "tool" })
        await vi.advanceTimersByTimeAsync(admission.TOOL_QUEUE_WAIT_MS / 2)
        await failed
      }
      await localLock.write(done)
    } finally {
      local.resolve()
      release()
      await holder
    }
    await queue.write(done)
    expect(work).not.toHaveBeenCalled()
  })

  it.each(["local", "workspace"])(
    "unblocks readers when a queued %s writer cancels",
    async (where) => {
      const queue = new AsyncRWLock()
      const localLock = new AsyncRWLock()
      const gate = admission.createScopedToolGate(localLock, queue)
      const release = await gate.take("read")
      const owner = new AbortController()
      const writer = vi.fn(done)
      const reader = vi.fn(done)
      const pending = admission.runAdmittedTool(
        where === "local" ? gate : queue,
        "write",
        writer,
        owner.signal
      )
      const next = admission.runAdmittedTool(gate, "read", reader)
      try {
        await flush()
        expect(reader).not.toHaveBeenCalled()
        owner.abort()
        await expect(pending).rejects.toBe(owner.signal.reason)
        expect(await next).toBe("ok")
      } finally {
        release()
      }
      await queue.write(done)
      expect(writer).not.toHaveBeenCalled()
    }
  )

  it.each(["approved", "expired", "cancelled"])(
    "yields both locks and reacquires before work: %s",
    async (result) => {
      vi.useFakeTimers()
      const queue = new AsyncRWLock()
      const localLock = new AsyncRWLock()
      const gate = admission.createScopedToolGate(localLock, queue)
      const owner = new AbortController()
      const waiting = Promise.withResolvers<void>()
      const decision = Promise.withResolvers<void>()
      const work = vi.fn()
      const pending = admission.runAdmittedTool(
        gate,
        "write",
        async () => {
          await admission.waitForToolApproval(approval, () => {
            waiting.resolve()
            return decision.promise
          })
          work()
        },
        owner.signal,
        true
      )
      await waiting.promise
      await admission.runAdmittedTool(gate, "write", done)
      const release = await queue.take("write")
      const localTake = vi.spyOn(localLock, "take")
      const queueTake = vi.spyOn(queue, "take")
      try {
        decision.resolve()
        await vi.advanceTimersByTimeAsync(0)
        expect(localTake).toHaveBeenCalledWith("write", expect.any(AbortSignal))
        expect(queueTake).toHaveBeenCalledWith("read", localTake.mock.calls[0][1])
        expect(work).not.toHaveBeenCalled()
        if (result === "expired") {
          const failed = expect(pending).rejects.toMatchObject({ stage: "resume" })
          await vi.advanceTimersByTimeAsync(admission.TOOL_QUEUE_WAIT_MS)
          await failed
        } else if (result === "cancelled") {
          owner.abort()
          await expect(pending).rejects.toBe(owner.signal.reason)
        } else {
          release()
          await pending
        }
      } finally {
        release()
      }
      await admission.runAdmittedTool(gate, "write", done)
      await queue.write(done)
      expect(work).toHaveBeenCalledTimes(result === "approved" ? 1 : 0)
    }
  )

  it.each(["Feature", "Git"])(
    "keeps both permits at a %s gate and releases on failure",
    async (kind) => {
      const queue = new AsyncRWLock()
      const localLock = new AsyncRWLock()
      const gate = admission.createScopedToolGate(localLock, queue)
      const checks = [vi.fn(done), vi.fn(done)]
      let followers: Promise<string>[] = []
      const pending = admission.runAdmittedTool(
        gate,
        "write",
        async () => {
          if (kind === "Feature") admission.retainToolPermitForHumanGate()
          const req =
            kind === "Feature" ? approval : { ...approval, operation: "git_commit" as const }
          await admission.waitForToolApproval(req, async () => {
            followers = [localLock.read(checks[0]), queue.write(checks[1])]
            await flush()
            for (const check of checks) expect(check).not.toHaveBeenCalled()
            throw new Error("decision failed")
          })
        },
        undefined,
        true
      )
      await expect(pending).rejects.toThrow("decision failed")
      expect(await Promise.all(followers)).toEqual(["ok", "ok"])
    }
  )
})
