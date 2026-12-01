import { AsyncLocalStorage } from "node:async_hooks"
import type { CommandShellSyntax } from "./exec-policy"

interface ShellExecutionPlan {
  readonly command: string
  readonly cwd: string
  readonly sandboxMode: string
  readonly shellSyntax: CommandShellSyntax
}

const executionPlans = new AsyncLocalStorage<{ plan: ShellExecutionPlan; consumed: boolean }>()

/** Only the approved raw invocation may consume this plan, once. Retries need a new plan. */
export function runWithShellExecutionPlan<T>(
  plan: ShellExecutionPlan,
  execute: () => Promise<T>
): Promise<T> {
  return executionPlans.run({ plan: Object.freeze({ ...plan }), consumed: false }, execute)
}

export function consumeShellExecutionPlan(
  command: string,
  cwd: string,
  sandboxMode: string,
  shellSyntax: CommandShellSyntax
): "absent" | "approved" | "changed" {
  const current = executionPlans.getStore()
  if (!current) return "absent"
  if (
    current.consumed ||
    current.plan.command !== command ||
    current.plan.cwd !== cwd ||
    current.plan.sandboxMode !== sandboxMode ||
    current.plan.shellSyntax !== shellSyntax
  )
    return "changed"
  current.consumed = true
  return "approved"
}
