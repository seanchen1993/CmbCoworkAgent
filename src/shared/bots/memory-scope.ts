import { botTaskGroupId, type BotMemory, type BotTask } from "./contracts"

export type BotMemoryScope = { kind: "private" | "shared" } | { kind: "group"; groupId: string }

/** Supplied by the host from the conversation, never selected by a model. */
export interface BotMemoryContext {
  groupId?: string
}

export function botMemoryContext(task: BotTask): BotMemoryContext {
  const source = task.mockSource
  if (source && (!source.personal || task.threadId.startsWith("im-peer-")))
    return { groupId: source.transport === "im" ? source.bindingId : `mock-${source.bindingId}` }
  const groupId = botTaskGroupId(task)
  if (groupId) return { groupId }
  return task.projectId ? { groupId: `project:${task.projectId}` } : {}
}

export function botMemoryVisible(
  memory: Pick<BotMemory, "scope">,
  context: BotMemoryContext
): boolean {
  const scope = memory.scope ?? { kind: "private" }
  return (
    scope.kind === "shared" ||
    (context.groupId
      ? scope.kind === "group" && scope.groupId === context.groupId
      : scope.kind === "private")
  )
}

/** Only memories owned by this audience may be used as automatic update targets. */
export function botMemoryOwnedBy(memory: Pick<BotMemory, "scope">, groupId?: string): boolean {
  const scope = memory.scope
  return groupId ? scope?.kind === "group" && scope.groupId === groupId : (scope?.kind ?? "private") === "private"
}

export function botMemoryScopeLabel(scope?: BotMemoryScope): string {
  if (scope?.kind === "group") return scope.groupId.startsWith("project:") ? "项目内" : "群内"
  return scope?.kind === "shared" ? "Bot 共享" : "仅私聊"
}
