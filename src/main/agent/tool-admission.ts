import { AsyncLocalStorage } from "node:async_hooks"
import type { ApprovalRequest } from "../types"
import { logSlowGrant, type AsyncRWLock } from "./async-lock"

export const TOOL_QUEUE_WAIT_MS = 90_000
export const userInputTools = new WeakSet<object>()

export class ToolQueueBusy extends Error {
  constructor(readonly stage: "tool" | "resume") {
    super(
      stage === "resume"
        ? "工具队列繁忙，等待交互后未能恢复执行。请先核实已有结果。"
        : "工具队列繁忙，本次调用未启动。请检查同会话中等待确认或运行中的任务。"
    )
  }
}

function admission(stage: ToolQueueBusy["stage"], owner?: AbortSignal) {
  const controller = new AbortController()
  const signal = owner ? AbortSignal.any([owner, controller.signal]) : controller.signal
  const started = performance.now()
  const expire = () => {
    if (signal.aborted) return
    controller.abort(new ToolQueueBusy(stage))
    console.warn("[ToolQueue] admission expired", {
      stage,
      waitedMs: Math.round(performance.now() - started)
    })
  }
  const timer = setTimeout(expire, TOOL_QUEUE_WAIT_MS)
  return {
    signal,
    clear: () => clearTimeout(timer),
    check() {
      if (performance.now() - started >= TOOL_QUEUE_WAIT_MS) expire()
      signal.throwIfAborted()
      logSlowGrant(stage, started)
    }
  }
}

type Permit = {
  active: boolean
  pinned?: boolean
  release?: () => void
  acquire: (stage: "tool" | "resume") => Promise<void>
}
const current = new AsyncLocalStorage<Permit | undefined>()

export async function runAdmittedTool<T>(
  lock: AsyncRWLock,
  mode: "read" | "write",
  operation: () => Promise<T>,
  signal?: AbortSignal,
  interactive = false
): Promise<T> {
  const permit: Permit = {
    active: true,
    async acquire(stage) {
      const wait = admission(stage, signal)
      try {
        const release = await lock.take(mode, wait.signal)
        try {
          wait.check()
          if (!permit.active) throw new ToolQueueBusy(stage)
          permit.release = release
        } catch (error) {
          release()
          throw error
        }
      } finally {
        wait.clear()
      }
    }
  }
  try {
    await permit.acquire("tool")
    signal?.throwIfAborted()
    return await current.run(interactive ? permit : undefined, operation)
  } finally {
    permit.active = false
    permit.release?.()
    permit.release = undefined
  }
}

/** Background continuations outlive their launching handler and cannot borrow its permit. */
export function runDetachedToolWork<T>(work: () => Promise<T>): Promise<T> {
  return current.run(undefined, work)
}

/** The Feature lease remains exclusive through any later shell approval in this call. */
export function retainToolPermitForHumanGate(): void {
  const permit = current.getStore()
  if (permit) permit.pinned = true
}

/** Git dialogs mutate state and saving a draft can outlive its tool invocation. */
export async function waitForToolApproval<T>(
  req: ApprovalRequest,
  decide: () => Promise<T>
): Promise<T> {
  const permit = current.getStore()
  if (!permit?.active || permit.pinned) return decide()
  const canYield =
    req.operation === "execute" ||
    req.operation === "write_file" ||
    req.operation === "edit_file" ||
    req.operation === "code_exec" ||
    (req.operation === undefined && req.tool_call?.name === "workflow")
  if (!canYield) return decide()
  if (!permit.release) throw new Error("Tool approval already pending")
  permit.release()
  permit.release = undefined
  const value = await current.run(undefined, decide)
  await permit.acquire("resume")
  return value
}
