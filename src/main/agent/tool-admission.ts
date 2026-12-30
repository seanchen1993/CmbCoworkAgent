import { AsyncLocalStorage } from "node:async_hooks"
import type { ToolPhase } from "../../shared/tool-phase"
import type { ApprovalRequest } from "../types"
import { logSlowGrant, type AsyncRWLock } from "./async-lock"

export const TOOL_QUEUE_WAIT_MS = 90_000
export const userInputTools = new WeakSet<object>()

export type ToolConcurrencyPolicy = "shared" | "independent"

const registeredPolicies = new WeakMap<object, { name: string; policy: ToolConcurrencyPolicy }>()

/**
 * Opt a trusted, built-in tool instance out of the default exclusive fallback.
 * Register in its factory before dispatch. Never derive policy from tool metadata or input.
 * Existing runtime classifications and conditional exemptions take precedence.
 *
 * "shared" competes with writers. Never request a write on the same queue from its handler.
 * "independent" skips the tool queue. The entire chain (including hooks and rewritten args)
 * must be safe to overlap and must protect its own resources through actual completion.
 * Leave dynamic dispatch and tools with unknown side effects unregistered.
 */
export function registerToolConcurrency<T extends { name: string }>(
  tool: T,
  policy: ToolConcurrencyPolicy
): T {
  const name = tool?.name
  if (typeof name !== "string" || !name.trim()) throw new TypeError("Expected a named tool")
  if (policy !== "shared" && policy !== "independent") {
    throw new TypeError("Invalid tool concurrency policy")
  }
  const existing = registeredPolicies.get(tool)
  if (existing) {
    if (existing.name !== name || existing.policy !== policy) {
      throw new Error("Tool concurrency registration cannot be changed")
    }
  } else {
    registeredPolicies.set(tool, { name, policy })
  }
  return tool
}

export function getRegisteredToolConcurrency(
  tool: object | undefined,
  name: string
): ToolConcurrencyPolicy | undefined {
  if (!tool) return undefined
  const entry = registeredPolicies.get(tool)
  if (entry?.name === name && "name" in tool && tool.name === name) return entry.policy
  return undefined
}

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
  report?: (phase: ToolPhase) => void
  release?: () => void
  acquire: (stage: "tool" | "resume") => Promise<void>
}
const current = new AsyncLocalStorage<Permit | undefined>()

type ToolGate = Pick<AsyncRWLock, "take">

/**
 * Take the local permit first so waiting for a sibling never pins the shared queue.
 * Both acquisitions belong to one admission (including on approval resume). Never
 * upgrade or re-enter either lock from the handler.
 */
export function createScopedToolGate(local: AsyncRWLock, queue: AsyncRWLock): ToolGate {
  if (local === queue) throw new Error("Tool scope requires a separate local lock")
  return {
    async take(mode, signal) {
      const releaseLocal = await local.take(mode, signal)
      try {
        const releaseQueue = await queue.take("read", signal)
        return () => {
          releaseQueue()
          releaseLocal()
        }
      } catch (error) {
        releaseLocal()
        throw error
      }
    }
  }
}

export async function runAdmittedTool<T>(
  lock: ToolGate,
  mode: "read" | "write",
  operation: () => Promise<T>,
  signal?: AbortSignal,
  interactive = false,
  report?: (phase: ToolPhase) => void
): Promise<T> {
  const permit: Permit = {
    active: true,
    report: report && (phase => {
      if (!permit.active || signal?.aborted) return
      try { report(phase) } catch { /* An observer cannot veto or release a permit. */ }
    }),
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

function isDeclined(decision: unknown): boolean {
  return typeof decision === "object" && decision !== null &&
    "type" in decision && decision.type === "reject"
}

/** Git dialogs mutate state and saving a draft can outlive its tool invocation. */
export async function waitForToolApproval<T>(
  req: ApprovalRequest | { operation: "code_exec" },
  decide: () => Promise<T>
): Promise<T> {
  const permit = current.getStore()
  if (!permit?.active) return decide()
  const canYield =
    req.operation === "execute" ||
    req.operation === "write_file" ||
    req.operation === "edit_file" ||
    req.operation === "code_exec" ||
    (req.operation === undefined && req.tool_call?.name === "workflow")
  // Approval brokers may allocate their own call IDs. Attribute the wait to
  // the actual invoking tool, without changing the broker request or decision.
  if (permit.pinned || !canYield) {
    if (!permit.report) return decide()
    permit.report("awaiting_approval")
    const value = await decide()
    permit.report(isDeclined(value) ? "declined" : "running")
    return value
  }
  if (!permit.release) throw new Error("Tool approval already pending")
  permit.release()
  permit.release = undefined
  permit.report?.("awaiting_approval")
  const value = await current.run(undefined, decide)
  // Even a rejection reacquires the permit for cleanup. It cannot start the command.
  const declined = permit.report && isDeclined(value)
  permit.report?.(declined ? "declined" : "resuming")
  await permit.acquire("resume")
  if (!declined) permit.report?.("running")
  return value
}
