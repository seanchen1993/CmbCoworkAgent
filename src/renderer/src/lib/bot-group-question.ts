import type { UserInputRequest } from "@/types"
import { botGroupTaskThread, botTaskGroupId, type BotTask } from "../../../shared/bots/contracts"

/** Several inbox receipts can share one member's Runtime; show its current activity once. */
export function botGroupActiveTasks(groupId: string, tasks: readonly BotTask[]): BotTask[] {
  const priority: Partial<Record<BotTask["state"], number>> = {
    queued: 1,
    running: 2,
    waiting_user: 3
  }
  const members = new Map<string, BotTask>()
  for (const task of tasks) {
    // Consumed inputs are inbox receipts, not independently stoppable runs.
    // Select the physical execution rather than one of its consumed inputs.
    if (task.injectedInto || (task.origin.kind === "bot" && task.origin.feedbackForTaskId)) continue
    const rank = priority[task.state] ?? 0
    if (botTaskGroupId(task) !== groupId || !rank) continue
    const key = task.origin.collaborationExecution ? task.threadId : task.botId
    const previous = members.get(key)
    if (rank > (previous ? (priority[previous.state] ?? 0) : 0)) members.set(key, task)
  }
  return [...members.values()]
}

/** A room may answer only an actual pending request owned by its live member task. */
export function botGroupQuestion(
  groupId: string,
  task: BotTask,
  request: UserInputRequest | null
): UserInputRequest | null {
  return request &&
    botTaskGroupId(task) === groupId &&
    (task.state === "running" || task.state === "waiting_user") &&
    task.threadId === botGroupTaskThread(task) &&
    request.threadId === task.threadId && (!request.botTaskId || request.botTaskId === task.id)
    ? request
    : null
}
