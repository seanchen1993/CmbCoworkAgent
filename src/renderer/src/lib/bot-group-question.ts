import type { UserInputRequest } from "@/types"
import {
  botGroupMemberThread,
  botGroupTaskThread,
  botTaskGroupId,
  isBotGroupMemberThread,
  type BotGroup,
  type BotTask
} from "../../../shared/bots/contracts"

type Room = Pick<BotGroup, "id" | "memberIds">

/** A command may outlive its launching task's entry in the recent snapshot. */
export function botGroupBackgroundMembers(
  group: Room, backgroundThreads: readonly string[], collaborationThreads: readonly string[]
) {
  return group.memberIds.flatMap(botId => {
    const owns = (threadId: string) => isBotGroupMemberThread(threadId, group.id, botId)
    const collaboration = collaborationThreads.find(owns)
    const threadId = collaboration ?? backgroundThreads.find(owns)
    return threadId ? [{ botId, threadId, collaborating: !!collaboration }] : []
  })
}

/** Keep independent executions alongside the member thread, without mixing in another room or a private task. */
export function botGroupThreadsById(
  groups: readonly Room[], tasks: readonly BotTask[], backgroundThreads: readonly string[] = [],
  collaborationThreads: readonly string[] = []
) {
  const result = new Map<string, Set<string>>()
  for (const group of groups) {
    const threads = new Set(group.memberIds.map(id => botGroupMemberThread(group.id, id)))
    for (const member of botGroupBackgroundMembers(group, backgroundThreads, collaborationThreads))
      threads.add(member.threadId)
    result.set(group.id, threads)
  }
  for (const task of tasks) {
    const id = botTaskGroupId(task)
    if (!id) continue
    const threads = result.get(id)
    if (threads?.has(botGroupMemberThread(id, task.botId)) && task.threadId === botGroupTaskThread(task))
      threads.add(task.threadId)
  }
  return result
}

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
    const key = task.threadId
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
