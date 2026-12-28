import { afterEach, describe, expect, it, vi } from "vitest"
import type { ApprovalRequest } from "../types"
import { AsyncRWLock } from "./async-lock"
import {
  runAdmittedTool,
  TOOL_QUEUE_WAIT_MS,
  retainToolPermitForHumanGate,
  waitForToolApproval
} from "./tool-admission"
import { AsyncKeyedLock } from "../ipc/async-keyed-lock"

afterEach(() => {
  vi.useRealTimers()
})

describe("tool admission lifecycle", () => {
  it("reports a slow grant without counting time inside the tool", async () => {
    vi.useFakeTimers()
    const log = vi.spyOn(console, "warn").mockImplementation(() => {})
    const lock = new AsyncRWLock()
    const release = await lock.take("write")
    try {
      const task = runAdmittedTool(lock, "read", async () => {
        await vi.advanceTimersByTimeAsync(12_000)
      })
      await vi.advanceTimersByTimeAsync(5_100)
      release()
      await task
      expect(log.mock.calls).toEqual([["[Admission] slow grant", { stage: "tool", waitedMs: 5100 }]])
    } finally {
      release()
      log.mockRestore()
    }
  })

  const approval: ApprovalRequest = {
    id: "shell",
    operation: "execute",
    tool_call: { id: "call", name: "execute", args: {} },
    cwd: process.cwd(),
    safety_level: "needs_approval",
    allowed_decisions: ["approve", "reject"],
    allowed_approval_types: ["approve", "reject"]
  }

  it("keeps the Feature gate exclusive through a second shell approval", async () => {
    vi.useFakeTimers()
    const lock = new AsyncRWLock()
    const gate = Promise.withResolvers<void>()
    const shell = Promise.withResolvers<void>()
    const entered = Promise.withResolvers<void>()
    const waiting = Promise.withResolvers<void>()
    const phases: string[] = []
    const first = runAdmittedTool(lock, "write", async () => {
      retainToolPermitForHumanGate()
      entered.resolve()
      await gate.promise
      await waitForToolApproval(approval, () => {
        waiting.resolve()
        return shell.promise
      })
    }, undefined, true, phase => phases.push(phase))

    await entered.promise
    const conflict = vi.fn(async () => {})
    const canceled = new AbortController()
    const queued = runAdmittedTool(lock, "write", conflict, canceled.signal)
    await vi.advanceTimersByTimeAsync(1)
    expect(conflict).not.toHaveBeenCalled()
    canceled.abort()
    await expect(queued).rejects.toBe(canceled.signal.reason)
    gate.resolve()
    await waiting.promise
    const expired = expect(runAdmittedTool(lock, "write", conflict))
      .rejects.toMatchObject({ stage: "tool" })
    await vi.advanceTimersByTimeAsync(TOOL_QUEUE_WAIT_MS)
    await expired
    shell.resolve()
    await first
    expect(phases).toEqual(["awaiting_approval", "running"])
    await lock.write(async () => {})
    expect(conflict).not.toHaveBeenCalled()
  })

  it("never reports a rejected command as restarting, even when the observer fails", async () => {
    const lock = new AsyncRWLock()
    const phases: string[] = []
    const decision = { type: "reject", tool_call_id: "another-id" }
    const result = await runAdmittedTool(lock, "write",
      () => waitForToolApproval(approval, async () => decision),
      undefined, true, phase => {
        phases.push(phase)
        throw new Error("renderer unavailable")
      })
    expect(result).toBe(decision)
    expect(phases).toEqual(["awaiting_approval", "declined"])
    await lock.write(async () => {})
  })

  it("never mutates after resuming an approved call times out", async () => {
    vi.useFakeTimers()
    const lock = new AsyncRWLock()
    const entered = Promise.withResolvers<void>()
    const answer = Promise.withResolvers<string>()
    const phases: string[] = []
    const mutate = vi.fn()
    const run = runAdmittedTool(
      lock,
      "write",
      async () => {
        await waitForToolApproval(approval, () => {
          entered.resolve()
          return answer.promise
        })
        mutate()
      },
      undefined,
      true,
      phase => phases.push(phase)
    )
    await entered.promise
    const release = await lock.take("write")
    await vi.advanceTimersByTimeAsync(7 * 3600_000)
    answer.resolve("approved")
    const failure = expect(run).rejects.toMatchObject({ stage: "resume" })
    await vi.advanceTimersByTimeAsync(TOOL_QUEUE_WAIT_MS)
    await failure
    release()
    await lock.write(async () => {})
    expect(phases).toEqual(["awaiting_approval", "resuming"])
    expect(mutate).not.toHaveBeenCalled()
  })

  it("cancels immediately after grant without leaking a writer or running the handler", async () => {
    const lock = new AsyncRWLock()
    const controller = new AbortController()
    const handler = vi.fn()
    const run = runAdmittedTool(lock, "write", handler, controller.signal)
    controller.abort()
    await expect(run).rejects.toBe(controller.signal.reason)
    await lock.read(async () => {})
    expect(handler).not.toHaveBeenCalled()
  })

  it("removes a cancelled keyed waiter without letting a follower pass the holder", async () => {
    const lock = new AsyncKeyedLock({ maxWaitersTotal: 1 })
    const hold = Promise.withResolvers<void>()
    const first = lock.withKey("key", () => hold.promise)
    const controller = new AbortController()
    const skip = vi.fn()
    const queued = lock.withKey("key", skip, controller.signal)
    controller.abort()
    await expect(queued).rejects.toBe(controller.signal.reason)
    expect(lock.waitingCount).toBe(0)
    const next = vi.fn()
    const last = lock.withKey("key", next)
    await new Promise<void>((resolve) => setImmediate(resolve))
    expect(next).not.toHaveBeenCalled()
    hold.resolve()
    await Promise.all([first, last])
    expect(next).toHaveBeenCalledOnce()
    expect(skip).not.toHaveBeenCalled()
    expect(lock.has("key")).toBe(false)
  })
})
